import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { ProcessFlowRequest } from "../../comm/http/ProcessFlowRequest";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { SessionManager } from "../../comm/http/SessionManager";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { SessionAuthError } from "../../auth/SessionAuthError";
import { StaleInstanceError } from "../../exception/StaleInstanceError";
import { checkRequirement } from "../../policy/Policy";
import { isPolicyRefusal, policyRefusal } from "../../policy/PolicyRefusal";
import { READ_ONLY, Requirement, Verb } from "../../policy/PolicyTypes";
import { updateName } from "../metadata/internal/MetadataUpdateNames";
import { isFlowSysId, isFlowTransactionScope } from "./authoring/FlowAuthoringModels";
import { FlowCaptureVerifier, FlowCaptureContext, DEFAULT_FLOW_CAPTURE_POLLS, DEFAULT_FLOW_CAPTURE_POLL_DELAY_MS } from "./FlowCaptureVerifier";
import { httpStatusFromRequestError, summarizeRequestError } from "./ProcessFlowResult";
import { sensitiveOutputNames } from "./FlowSensitivity";

/*
 * Custom actions (`sys_hub_action_type_definition`) authored as one full document through Flow
 * Designer's own ProcessFlow endpoints (no Table API definition updates): the Table API only inserts and deletes the parent row and reads
 * records; the definition itself is only ever written by `PUT /api/now/processflow/action/action_types/<id>`.
 *
 * Verification status: the read paths (step types, action metadata, step instances) are checked
 * against real instance answers (Phase 0 spike, wire.jsonl entries 3 and 4). Create, update, test and
 * delete are live-verified on dev528548 (test/integration/sn/flow/FlowExtras_IT.test.ts) with a Script
 * step action; other step types are not live-verified yet.
 */

const ACTION_TABLE = "sys_hub_action_type_definition";
const ACTION_FIELDS = "sys_id,name,sys_scope,latest_snapshot,master_snapshot";
const SCOPE_TABLE = "sys_scope";
const STEP_INSTANCE_TABLE = "sys_hub_step_instance";
const CONTEXT_TABLE = "sys_flow_context";
const RUNTIME_VALUE_TABLE = "sys_flow_runtime_value";
const UPDATE_XML_TABLE = "sys_update_xml";
const UPDATE_XML_FIELDS = "sys_id,name,action,update_set,sys_mod_count";
const CAPTURE_ACTION = "INSERT_OR_UPDATE";
const CAPTURE_ROW_LIMIT = 50;
const RUNTIME_VALUE_LIMIT = 1000;
const STEP_INSTANCE_LIMIT = 1000;
const MAX_POLLS = 100;
const MAX_POLL_DELAY_MS = 60000;
const TEST_POLL_MS = 500;

/** Default and largest `timeoutSeconds` of {@link ActionDesigner.testAction}. */
export const ACTION_TEST_DEFAULT_TIMEOUT_SECONDS = 60;
export const ACTION_TEST_MAX_TIMEOUT_SECONDS = 3600;

/** Reserved outputs every new action inherits, whose create-time defaults the verifier accepts. */
const INHERITED_RESERVED = ["__action_status__", "__dont_treat_as_error__"];
/** Top-level keys an update document must carry: it must be a full read document. */
const FULL_DOCUMENT_KEYS = ["scope", "name", "state", "master_snapshot", "latest_snapshot", "action_status_metadata"];
/** Top-level values the target owns; an update must send them unchanged. */
const TARGET_OWNED_KEYS = ["state", "master_snapshot", "latest_snapshot"];
const FAILED_TEST_STATES = new Set(["ERROR", "FAILED", "CANCELLED", "CANCELED", "TERMINATED"]);

const WRITE_EXECUTE: Requirement = Object.freeze({
    verbs: Object.freeze<Verb[]>(["write", "execute"]),
    target: "instance"
});

// ================================================================
// Types
// ================================================================

/** One input or output variable of an action or a step: named and typed; every other key is provider-defined. */
export interface ActionVariable {
    name: string;
    type: string;
    [key: string]: unknown;
}

/** One executable step of an action, as `step_instances` reads it and the definition PUT carries it. */
export interface ActionStep {
    /** Client id of the step, unique within the action. */
    cid: string;
    /** The step type, from the live step-type schema ({@link ActionDesigner.getStepTypes}). */
    step_type: unknown;
    inputs: ActionVariable[];
    outputs: ActionVariable[];
    extended_inputs: ActionVariable[];
    extended_outputs: ActionVariable[];
    [key: string]: unknown;
}

/** A full custom action definition: the action_types metadata plus its `steps`. */
export interface ActionDefinition {
    id?: string;
    scope?: string;
    name?: string;
    inputs: ActionVariable[];
    outputs: ActionVariable[];
    steps: ActionStep[];
    [key: string]: unknown;
}

/**
 * Why an action read, write, test or delete failed.
 * - `invalid_input`: an argument failed validation; nothing was sent.
 * - `action_not_found`: no `sys_hub_action_type_definition` row with that sys_id.
 * - `scope_unknown`: the record's `sys_scope` is not `global` or a sys_id (a display name, say), or no such `sys_scope` row.
 * - `scope_mismatch`: the caller's scope differs from the record's.
 * - `action_api_error`: a ProcessFlow or Table API call failed, or its envelope reported an error or no result.
 * - `action_identity_mismatch`: ProcessFlow answered a definition (or a PUT echo) of another id or scope.
 * - `action_definition_incomplete`: `step_instances` answered no steps array, or `step_types` no schemas.
 * - `definition_invalid`: the document breaks a structural rule; `detail.path` names the first one.
 * - `action_create_partial`: the parent row may exist or exists, but the definition was not proven (`detail.status`).
 * - `action_update_unverified`: the update PUT failed or was not proven; it may have landed.
 * - `action_verification_failed`: the read-back differs from what was saved; `detail.mismatches` lists the paths.
 * - `target_owned_changed`: an update changes `state`, a snapshot, the status metadata ids or a reserved output id.
 * - `not_full_document`: an update document lacks a key of the current definition; read it with `getDefinition` first.
 * - `action_delete_unverified`: after the delete the parent row was still readable, or absence could not be read.
 * - `action_test_dispatch_failed`: the test POST failed or did not answer errorCode 0 with a context id.
 * - `action_test_failed`: the context ended in a failure state, or carries an `error_message`.
 * - `action_test_timeout`: the wait ended before the context completed; the run was not cancelled.
 * - `action_test_read_failed`: the context could not be read, or is not the dispatched one.
 * - `action_test_outputs_missing`: COMPLETE, but a declared non-reserved output has no value.
 * - `action_test_outputs_invalid`: a runtime value row is of another context or type, or is not a JSON map.
 */
export type ActionDesignErrorCode = "invalid_input" | "action_not_found" | "scope_unknown" | "scope_mismatch"
    | "action_api_error" | "action_identity_mismatch" | "action_definition_incomplete" | "definition_invalid"
    | "action_create_partial" | "action_update_unverified" | "action_verification_failed" | "target_owned_changed"
    | "not_full_document" | "action_delete_unverified"
    | "action_test_dispatch_failed" | "action_test_failed" | "action_test_timeout"
    | "action_test_read_failed" | "action_test_outputs_missing" | "action_test_outputs_invalid";

/** Values that explain an {@link ActionDesignError}. Each is checked and bounded before it is kept. */
export interface ActionDesignErrorDetail {
    /** The action's sys_id (for a partial create: the created parent). */
    sysId?: string;
    scope?: string;
    /** The first violated path, for example `steps[1].extended_inputs[0].name`. */
    path?: string;
    /** The instance's error text, without any response body, at most 300 characters. */
    providerMessage?: string;
    /** HTTP status of the failed call, when known. */
    httpStatus?: number;
    /** What is known about a failed write. */
    status?: "unknown_parent" | "parent_created_definition_unverified" | "unverified";
    /** Mismatching paths (verification), or omitted keys (`not_full_document`). */
    mismatches?: string[];
    /** For `unknown_parent`: the name to look for before retrying. */
    name?: string;
    /** The test's `sys_flow_context` sys_id. */
    contextId?: string;
    /** The context's last state read (upper case). */
    state?: string;
    /** Declared outputs without a value (`action_test_outputs_missing`). */
    missing?: string[];
}

const MESSAGES: Record<ActionDesignErrorCode, string> = {
    invalid_input: "invalid input; nothing was sent",
    action_not_found: "the action record could not be found",
    scope_unknown: "the action's transaction scope is not a readable sys_scope sys_id or global",
    scope_mismatch: "the given scope differs from the action record's scope",
    action_api_error: "the instance rejected or did not answer the request",
    action_identity_mismatch: "Process Flow answered a definition of another action id or scope",
    action_definition_incomplete: "Process Flow answered no steps or no step-type schemas",
    definition_invalid: "the action definition breaks a structural rule",
    action_create_partial: "the action parent may exist, but its full definition is unverified; no automatic cleanup was performed",
    action_update_unverified: "the action update is unverified; the PUT may still have landed",
    action_verification_failed: "the persisted action definition differs from what was saved",
    target_owned_changed: "the update changes a value the target action owns",
    not_full_document: "the update is not a full read document; read the definition first",
    action_delete_unverified: "the action's absence after the delete was not confirmed",
    action_test_dispatch_failed: "the action test was not dispatched",
    action_test_failed: "the action test ended in a failure",
    action_test_timeout: "the action test did not complete in time; execution was not cancelled",
    action_test_read_failed: "the action test context could not be read",
    action_test_outputs_missing: "the action test completed without a value for a declared output",
    action_test_outputs_invalid: "the action test's runtime output records are invalid"
};

const WRITE_STATUSES = new Set(["unknown_parent", "parent_created_definition_unverified", "unverified"]);

function boundedList(values: unknown): string[] | undefined {
    if (!Array.isArray(values)) return undefined;
    const list = (values as unknown[]).filter((v): v is string => typeof v === "string").slice(0, 100).map(v => v.slice(0, 200));
    return list.length ? list : undefined;
}

function safeDetail(detail?: ActionDesignErrorDetail): ActionDesignErrorDetail | undefined {
    if (!detail) return undefined;
    const safe: ActionDesignErrorDetail = {};
    if (isFlowSysId(detail.sysId)) safe.sysId = detail.sysId;
    if (isFlowTransactionScope(detail.scope)) safe.scope = detail.scope;
    if (typeof detail.path === "string" && detail.path) safe.path = detail.path.slice(0, 200);
    if (detail.providerMessage) safe.providerMessage = String(detail.providerMessage).slice(0, 300);
    if (detail.httpStatus !== undefined && Number.isInteger(detail.httpStatus)) safe.httpStatus = detail.httpStatus;
    if (detail.status !== undefined && WRITE_STATUSES.has(detail.status)) safe.status = detail.status;
    const mismatches = boundedList(detail.mismatches);
    if (mismatches) safe.mismatches = mismatches;
    if (typeof detail.name === "string" && detail.name) safe.name = detail.name.slice(0, 255);
    if (isFlowSysId(detail.contextId)) safe.contextId = detail.contextId;
    if (typeof detail.state === "string" && detail.state) safe.state = detail.state.slice(0, 40);
    const missing = boundedList(detail.missing);
    if (missing) safe.missing = missing;
    return Object.keys(safe).length ? safe : undefined;
}

/** An action read, write, test or delete that was refused or could not be proven. Messages carry codes, never caller values. */
export class ActionDesignError extends Error {
    public readonly detail?: ActionDesignErrorDetail;

    public constructor(public readonly code: ActionDesignErrorCode, detail?: ActionDesignErrorDetail, cause?: unknown) {
        super(`Action designer: ${code}: ${MESSAGES[code]}`, cause === undefined ? undefined : { cause });
        this.name = "ActionDesignError";
        this.detail = safeDetail(detail);
    }
}

/** Polling of the update-set capture check after a save. */
export interface ActionCaptureOptions {
    /** Reads of `sys_update_xml`; 1 to 100, default 14 (as `FlowCaptureVerifier`). */
    polls?: number;
    /** Wait between reads in ms; 0 to 60000, default 1500. */
    pollDelayMs?: number;
    /** Injected in unit tests so no test waits on the clock. */
    sleep?: (ms: number) => Promise<void>;
}

/** Options of {@link ActionDesigner.createAction} and {@link ActionDesigner.updateAction}. */
export interface ActionWriteOptions {
    /**
     * Default true: resolve the capture context (`FlowCaptureVerifier.resolveContext`) before the first
     * write and report the capture of the save as `capture`.
     */
    verifyCapture?: boolean;
    capture?: ActionCaptureOptions;
}

/** Options of {@link ActionDesigner.updateAction}. */
export interface ActionUpdateOptions extends ActionWriteOptions {
    /** The action's transaction scope; must equal the record's `sys_scope` when given. */
    scope?: string;
}

/** One `sys_update_xml` row named after the action, raw values. */
export interface ActionCaptureRow {
    sysId: string;
    name: string;
    action: string;
    updateSet: string;
    modCount: string;
}

/**
 * Update-set capture of an action save (`sys_update_xml` name `sys_hub_action_type_definition_<id>`).
 * - `captured`: a row with that name is new or modified since just before the PUT, is INSERT_OR_UPDATE, and is in the intended set.
 * - `misrouted`: a new or modified row exists only outside the intended set (or with another action).
 * - `missing`: no new or modified row after every poll.
 * - `unavailable`: `sys_update_xml` could not be read; see `reason`.
 */
export interface ActionCaptureReport {
    status: "captured" | "misrouted" | "missing" | "unavailable";
    updateName: string;
    updateSetSysId: string;
    attempts: number;
    /** The rows that prove capture (only when `captured`). */
    records: ActionCaptureRow[];
    /** New or modified rows outside the intended set. */
    elsewhere?: ActionCaptureRow[];
    reason?: string;
    /** One sentence for a human, for every status but `captured`. */
    diagnosis?: string;
}

/** Result of {@link ActionDesigner.createAction} and {@link ActionDesigner.updateAction}: returned only after the read-back matched. */
export interface ActionSaveResult {
    sysId: string;
    scope: string;
    /** `persisted_after_timeout`: the PUT got no answer, but the one read-back matches what was sent. */
    status: "verified" | "persisted_after_timeout";
    /** False when the PUT had no HTTP answer (see `status`). */
    httpWriteConfirmed: boolean;
    /** The definition as read back after the save. */
    definition: ActionDefinition;
    /** The update set the save was meant to be captured in (with `verifyCapture`). */
    captureContext?: FlowCaptureContext;
    /** Capture of the save (with `verifyCapture`). A status other than `captured` is a warning, not a failure. */
    capture?: ActionCaptureReport;
    /** Things that did not fail the save but need attention. */
    warnings: string[];
}

/** Options of {@link ActionDesigner.testAction}. */
export interface TestActionOptions {
    actionSysId: string;
    /** Input values by input name; sent as `outputMap` (the endpoint's name for them). */
    inputs: Record<string, unknown>;
    /** The action's transaction scope; must equal the record's `sys_scope` when given. */
    scope?: string;
    /** Test this definition instead of the saved one. */
    definition?: ActionDefinition;
    /** Default false: return after the dispatch. */
    wait?: boolean;
    /** With `wait`: greater than 0 and at most 3600; default 60. */
    timeoutSeconds?: number;
    /** Default true. */
    runOnThread?: boolean;
    /** Default false. */
    tracingEnabled?: boolean;
}

/** Result of {@link ActionDesigner.testAction}. */
export interface ActionTestResult {
    contextId: string;
    status: "dispatched" | "complete";
    /** `DISPATCHED` without `wait`, else the context's state (`COMPLETE`). */
    state: string;
    /** The runtime outputs that have a value, by name; `null` without `wait`. */
    outputs: Record<string, { value: unknown; displayValue?: unknown; hasValue: boolean }> | null;
    /**
     * Names in `outputs` whose value may be a credential, by the output types of the definition that was
     * sent to run (`sensitiveOutputNames`). Set whenever `outputs` is; mask with `maskSensitiveOutputs`.
     */
    sensitiveOutputs?: string[];
}

/** Result of {@link ActionDesigner.deleteAction}. */
export interface ActionDeleteResult {
    sysId: string;
    scope: string;
    /** True: a read after the delete found no row with the sys_id. */
    deleted: true;
    /**
     * `sys_hub_step_instance` rows still pointing at the action or at one of its snapshots after the
     * delete. Empty when the platform removed them with the parent.
     */
    stepInstancesRemaining: string[];
    /** False when the step instances could not be read: an empty `stepInstancesRemaining` then proves nothing. */
    stepInstancesChecked: boolean;
    warnings: string[];
}

/** Injected time sources, for tests (AGENTS.md rule 6). */
export interface ActionDesignerClock {
    /** Resolves after `ms` milliseconds. Default `setTimeout`. */
    sleep?: (ms: number) => Promise<void>;
    /** Current time in milliseconds. Default `Date.now`. */
    now?: () => number;
}

// ================================================================
// Small helpers
// ================================================================

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return asRecord(value) !== undefined;
}

/** A `{value}` cell's value, else the scalar as text ("" for anything else). */
function cell(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    const record = asRecord(value);
    if (record && typeof record["value"] === "string") return record["value"];
    return "";
}

function successCode(value: unknown): boolean {
    return value === 0 || value === "0";
}

function hasOwn(value: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(value, key) as boolean;
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function errorText(value: unknown): string | undefined {
    if (typeof value === "string" && value.trim()) return value.trim();
    const message = asRecord(value)?.["message"];
    return typeof message === "string" && message.trim() ? message.trim() : undefined;
}

function responseBody(response: IHttpResponse<unknown> | null | undefined): Record<string, unknown> | undefined {
    return asRecord(response?.bodyObject) ?? asRecord(response?.data);
}

/**
 * Failure rules for every ProcessFlow answer: `error`, `result.error` or a `result.errorCode`
 * other than 0/"0" is a failure carrying `result.errorMessage`; a null or missing `result` is a failure.
 */
function processFlowResult(response: IHttpResponse<unknown> | null | undefined, sysId?: string, scope?: string): unknown {
    const body = responseBody(response);
    const result = body?.["result"];
    const record = asRecord(result);
    if (body?.["error"] || record?.["error"] || (record && record["errorCode"] !== undefined && !successCode(record["errorCode"]))) {
        throw new ActionDesignError("action_api_error", {
            sysId, scope,
            providerMessage: errorText(record?.["errorMessage"]) ?? errorText(body?.["error"]) ?? errorText(record?.["error"]) ?? "Process Flow request failed"
        });
    }
    if (result === undefined || result === null) {
        throw new ActionDesignError("action_api_error", { sysId, scope, providerMessage: "Process Flow returned no result" });
    }
    return result;
}

/**
 * Whether a failed PUT may still have landed. Core's request layer has no timeout of its own: every
 * fetch failure (a socket or headers timeout, a reset, DNS) is thrown by the SDK's `makeRequest` as
 * `Encountered an error while accessing resource: <host>. Could be a network issue or an invalid URL`,
 * with no HTTP status. That, any other error without a status, and a gateway answer (502, 503, 504) are
 * ambiguous. A status from the instance (4xx, 500), a 401 session failure and a stale-instance refusal
 * (raised before sending) are not.
 */
function isAmbiguousWriteFailure(error: unknown): boolean {
    if (isPolicyRefusal(error) || error instanceof SessionAuthError || error instanceof StaleInstanceError) return false;
    const status = httpStatusFromRequestError(error);
    return status === undefined || status === 502 || status === 503 || status === 504;
}

// ================================================================
// Validation (pure)
// ================================================================

function invalid(path: string, sysId?: string, scope?: string): never {
    throw new ActionDesignError("definition_invalid", { path, sysId, scope });
}

function validateVariables(list: unknown[], path: string): void {
    const names = new Set<string>();
    list.forEach((variable, index) => {
        const record = asRecord(variable);
        if (!record) invalid(`${path}[${index}]`);
        if (typeof record["name"] !== "string" || !record["name"]) invalid(`${path}[${index}].name`);
        if (typeof record["type"] !== "string" || !record["type"]) invalid(`${path}[${index}].type`);
        if (names.has(record["name"])) invalid(`${path}[${index}].name`);
        names.add(record["name"]);
    });
}

/**
 * Check a full custom action definition before any write. Pure; sends nothing.
 *
 * Rules, checked in this order; the first one broken is thrown with its `path`:
 * - an object with explicit `inputs`, `outputs` and `steps` arrays;
 * - every input and output an object with a non-empty string `name` and `type`, names unique per list;
 * - at least one step;
 * - with `expected.sysId`, `definition.id` equals it; with `expected.scope`, a `definition.scope` that is set equals it;
 * - every step an object with a non-empty string `cid` and a `step_type`, and explicit arrays `inputs`, `outputs`,
 *   `extended_inputs`, `extended_outputs`, each of named, typed, uniquely named variables;
 * - with `expected.sysId`, a step `action` that is set equals it;
 * - step `cid` values unique.
 *
 * @throws ActionDesignError `definition_invalid` with `detail.path` (for example `steps[1].extended_inputs[0].name`).
 */
export function validateActionDefinition(definition: unknown, expected?: { sysId?: string; scope?: string }): asserts definition is ActionDefinition {
    const record = asRecord(definition);
    if (!record) invalid("");
    for (const key of ["inputs", "outputs", "steps"]) {
        if (!Array.isArray(record[key])) invalid(key);
    }
    validateVariables(record["inputs"] as unknown[], "inputs");
    validateVariables(record["outputs"] as unknown[], "outputs");
    const steps = record["steps"] as unknown[];
    if (!steps.length) invalid("steps");
    if (expected?.sysId !== undefined && record["id"] !== expected.sysId) invalid("id");
    if (expected?.scope !== undefined && record["scope"] !== undefined && record["scope"] !== expected.scope) invalid("scope");
    const cids = new Set<string>();
    steps.forEach((value, index) => {
        const step = asRecord(value);
        const path = `steps[${index}]`;
        if (!step) invalid(path);
        if (typeof step["cid"] !== "string" || !step["cid"]) invalid(`${path}.cid`);
        if (!step["step_type"]) invalid(`${path}.step_type`);
        for (const key of ["inputs", "outputs", "extended_inputs", "extended_outputs"]) {
            if (!Array.isArray(step[key])) invalid(`${path}.${key}`);
            validateVariables(step[key] as unknown[], `${path}.${key}`);
        }
        if (expected?.sysId !== undefined && step["action"] && step["action"] !== expected.sysId) invalid(`${path}.action`);
        if (cids.has(step["cid"])) invalid(`${path}.cid`);
        cids.add(step["cid"]);
    });
}

// ================================================================
// Verification (pure): executable intent rather than server-assigned ids
// ================================================================

const VARIABLE_FIELDS = ["name", "type", "value", "defaultValue", "mandatory", "reference", "data_structure", "scriptActive",
    "script", "scriptAsJsonString", "children", "complexObjectValue", "maxsize", "ref_qual", "choices", "defaultChoices",
    "choiceOption", "table", "dependent_on", "sys_class_name", "extended", "local", "dynamic"];
/** Only these attribute keys are UI/generated metadata, not schema constraints. */
const UI_ATTRIBUTES = new Set(["uiUniqueId", "uiTypeLabel", "uiType", "element_mapping_provider"]);
const STATUS_FACET_KEYS = ["uiTypeLabel", "read_only", "hint", "uiType", "default_value", "label", "action_error_output",
    "mandatory", "order", "max_length", "uiUniqueId", "co_type_name", "element_mapping_provider"];
const STATUS_TYPE = "FlowDesigner:FDACTIONSTATUS";

/** Every key of `expected` (recursively) must be in `actual`; UI ids and display caches of named variables are skipped. */
function subset(expected: unknown, actual: unknown, path: string, mismatches: string[]): void {
    if (Array.isArray(expected)) {
        if (!Array.isArray(actual) || expected.length !== actual.length) { mismatches.push(path); return; }
        (expected as unknown[]).forEach((value, index) => subset(value, (actual as unknown[])[index], `${path}[${index}]`, mismatches));
    } else if (isObject(expected)) {
        const found = asRecord(actual);
        if (!found) { mismatches.push(path); return; }
        for (const [key, value] of Object.entries(expected)) {
            if (key === "uiUniqueId" || (typeof expected["name"] === "string" && ["id", "displayValue", "display_value"].includes(key))) continue;
            subset(value, found[key], `${path}.${key}`, mismatches);
        }
    } else if (expected !== actual) {
        mismatches.push(path);
    }
}

/** Object keys sorted, so equality ignores key order. */
function semantic(value: unknown): unknown {
    if (Array.isArray(value)) return (value as unknown[]).map(semantic);
    const record = asRecord(value);
    if (record) return Object.fromEntries(Object.keys(record).sort().map(key => [key, semantic(record[key])]));
    return value;
}

function equalIntent(expected: unknown, actual: unknown): boolean {
    return JSON.stringify(semantic(expected)) === JSON.stringify(semantic(actual));
}

/**
 * The "no value" equivalence: Process Flow materializes empty defaults, so an empty
 * string, null, undefined and an empty object are one value (null); `mandatory` and `scriptActive` default
 * to false; `children` compare as their own intents. Non-empty mappings and scripts never disappear.
 */
function noValueNormalized(variable: Record<string, unknown>, field: string): unknown {
    const value = variable[field];
    if (field === "children") {
        if (Array.isArray(value)) return (value as unknown[]).map(child => variableIntent(asRecord(child) ?? {}));
        return value === undefined || value === null ? [] : value;
    }
    if (field === "mandatory" || field === "scriptActive") return value ?? false;
    const record = asRecord(value);
    if (value === undefined || value === null || value === "" || (record && Object.keys(record).length === 0)) return null;
    return value;
}

/** The UI-attribute exclusion: `attributes` without the keys in {@link UI_ATTRIBUTES}. */
function schemaAttributes(variable: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(asRecord(variable["attributes"]) ?? {}).filter(([key]) => !UI_ATTRIBUTES.has(key)));
}

/** The compared fields of one variable. */
function variableIntent(variable: Record<string, unknown>): Record<string, unknown> {
    return {
        ...Object.fromEntries(VARIABLE_FIELDS.map(field => [field, noValueNormalized(variable, field)])),
        attributes: schemaAttributes(variable)
    };
}

/**
 * Process Flow may read a persisted reference back as `{"display": "...", "value": "<sys_id>"}`. Accept
 * only that exact two-key wrapper, with a string `display`, and only when it names the authored sys_id.
 */
function wrappedReferenceValue(intent: Record<string, unknown>, persisted: Record<string, unknown>): boolean {
    if (intent["type"] !== "reference" || typeof intent["value"] !== "string" || typeof persisted["value"] !== "string") return false;
    if (!persisted["value"].startsWith("{")) return false;
    let wrapper: unknown;
    try {
        wrapper = JSON.parse(persisted["value"]) as unknown;
    } catch {
        return false;
    }
    const record = asRecord(wrapper);
    if (!record || Object.keys(record).length !== 2) return false;
    if (!hasOwn(record, "display") || !hasOwn(record, "value")) return false;
    return typeof record["display"] === "string" && record["value"] === intent["value"];
}

/** A `SimpleMapFacet` of the empty FDACTIONSTATUS schema. */
function emptyStatusFacet(facet: unknown, size: number, type: string): boolean {
    const record = asRecord(facet);
    if (!record || !equalIntent(Object.keys(record), ["SimpleMapFacet"]) || typeof record["SimpleMapFacet"] !== "string") return false;
    const fields = asRecord(JSON.parse(record["SimpleMapFacet"]) as unknown);
    if (!fields) return false;
    return Object.keys(fields).every(key => STATUS_FACET_KEYS.includes(key)) && fields["mandatory"] === "false" &&
        fields["default_value"] === "" && fields["max_length"] === String(size) && fields["uiType"] === type &&
        fields["action_error_output"] === "true";
}

/** The fresh `__action_status__` value becomes a serialized EMPTY code/message object of FDACTIONSTATUS on the first PUT. */
function isEmptyStatusValue(text: unknown): boolean {
    if (typeof text !== "string") return false;
    try {
        const value = asRecord(JSON.parse(text) as unknown);
        if (!value) return false;
        const schemas = asRecord(value["complexObjectSchema"]);
        const schema = asRecord(schemas?.[STATUS_TYPE]);
        const empty = { code: { $cv: { $c: "java.lang.String", $v: "" } }, message: { $cv: { $c: "java.lang.String", $v: "" } } };
        const defaultSchema = equalIntent(Object.keys(schemas ?? {}).sort(), [STATUS_TYPE, `${STATUS_TYPE}.$type_facets`]) &&
            equalIntent(Object.keys(schema ?? {}).sort(), ["code", "code.$field_facets", "message", "message.$field_facets"]) &&
            emptyStatusFacet(schema?.["code.$field_facets"], 40, "integer") &&
            emptyStatusFacet(schema?.["message.$field_facets"], 4000, "string") &&
            emptyStatusFacet(schemas?.[`${STATUS_TYPE}.$type_facets`], 65000, "object");
        return equalIntent(Object.keys(value).sort(), ["complexObject", "complexObjectSchema", "serializationFormat", "version"]) &&
            value["version"] === "1.0" && value["serializationFormat"] === "JSON" && defaultSchema &&
            schema?.["code"] === "Integer" && schema?.["message"] === "String" && equalIntent(value["complexObject"], empty);
    } catch {
        // Non-default values remain mismatches.
        return false;
    }
}

/** A status node without ids, display caches and a null `complexObjectAsJson`. */
function statusIntent(node: unknown): unknown {
    const record = asRecord(node);
    if (!record) return node;
    return Object.fromEntries(Object.entries(record)
        .filter(([key, value]) => !["id", "displayValue", "displayField"].includes(key) && !(key === "complexObjectAsJson" && value === null))
        .map(([key, value]) => [key,
            key === "parameter" && value ? variableIntent(asRecord(value) ?? {})
                : key === "children" && Array.isArray(value) ? (value as unknown[]).map(statusIntent) : value]));
}

/**
 * Create-time defaults accepted only for inherited reserved outputs.
 * - `script: null` (not script-active) read back as `{}`;
 * - `__dont_treat_as_error__` (boolean, false) `maxsize` 0 read back as 40;
 * - `__action_status__` (object, empty value, no complex value) read back as the serialized empty FDACTIONSTATUS
 *   object, then `maxsize` 0 as 65000, and its complex value as the empty status object tree.
 * Any other value remains a mismatch.
 */
function lifecycleDefault(variable: Record<string, unknown>, found: Record<string, unknown>): Record<string, unknown> {
    const normalized: Record<string, unknown> = { ...variable };
    if (!variable["scriptActive"] && variable["script"] === null && equalIntent(found["script"], {})) normalized["script"] = {};
    if (variable["name"] === "__dont_treat_as_error__" && variable["type"] === "boolean" && variable["value"] === false &&
        !variable["scriptActive"] && variable["maxsize"] === 0 && found["maxsize"] === 40) normalized["maxsize"] = 40;
    if (variable["name"] !== "__action_status__" || variable["type"] !== "object" || variable["value"] !== "" ||
        variable["complexObjectValue"] !== null || variable["scriptActive"]) return normalized;
    if (isEmptyStatusValue(found["value"])) normalized["value"] = found["value"];
    if (normalized["value"] === found["value"] && variable["maxsize"] === 0 && found["maxsize"] === 65000) normalized["maxsize"] = 65000;
    const children = Array.isArray(variable["children"]) ? (variable["children"] as unknown[]) : [];
    const emptyObject = {
        name: variable["name"], value: null, scriptActive: false, script: null, scriptAsJsonString: null, parameter: null,
        children: children.map(child => ({
            name: asRecord(child)?.["name"], value: null, scriptActive: false, script: null, scriptAsJsonString: null,
            children: null, parameter: child
        }))
    };
    if (equalIntent(statusIntent(emptyObject), statusIntent(found["complexObjectValue"]))) normalized["complexObjectValue"] = found["complexObjectValue"];
    return normalized;
}

/**
 * Two strings that both hold the same JSON object or array. The platform re-serializes JSON-valued
 * inputs: the Script step's `application` default `{"display":"ALL", "value":"..."}` reads back as
 * `{"display":"ALL","value":"..."}` (dev528548).
 */
function sameJsonText(expected: unknown, actual: unknown): boolean {
    if (typeof expected !== "string" || typeof actual !== "string" || expected === actual) return false;
    const parse = (text: string): unknown => {
        const trimmed = text.trim();
        if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
        try { return JSON.parse(trimmed) as unknown; } catch { return undefined; }
    };
    const a = parse(expected);
    const b = parse(actual);
    return a !== undefined && b !== undefined && equalIntent(a, b);
}

function compareVariables(expected: unknown, actual: unknown, path: string, mismatches: string[], inherited?: ReadonlySet<string>): void {
    const wanted = Array.isArray(expected) ? (expected as unknown[]) : [];
    if (!Array.isArray(actual) || wanted.length !== actual.length) { mismatches.push(`${path}.length`); return; }
    const persistedList = (actual as unknown[]).map(entry => asRecord(entry) ?? {});
    for (const entry of wanted) {
        const variable = asRecord(entry) ?? {};
        const name = cell(variable["name"]);
        const found = persistedList.find(v => v["name"] === variable["name"]);
        if (!found) { mismatches.push(`${path}.${name}`); continue; }
        const intent = variableIntent(inherited?.has(name) ? lifecycleDefault(variable, found) : variable);
        const persisted = variableIntent(found);
        for (const field of [...VARIABLE_FIELDS, "attributes"]) {
            if (field === "value" && wrappedReferenceValue(intent, persisted)) continue;
            if (field === "value" && sameJsonText(intent[field], persisted[field])) continue;
            if (!equalIntent(intent[field], persisted[field])) mismatches.push(`${path}.${name}.${field}`);
        }
    }
}

/**
 * Compare a saved definition with what was read back, by executable intent rather than server-assigned
 * ids. Pure; sends nothing. Returns the mismatching paths, empty when they agree.
 *
 * - Top level, only keys `expected` has: `id, scope, name, description, internal_name, state, master_snapshot, latest_snapshot`.
 * - `action_status_metadata.sysId` and `.actionTypeId` equal; on create an empty `sysId` may become a sys_id
 *   (the first PUT allocates the status row), and must be one.
 * - Inputs and outputs: same count, matched by name, compared on the variable field list plus `attributes` without
 *   UI keys, with the "no value" equivalence and the reference wrapper; on update every reserved (`__`) output's
 *   `id` must be unchanged.
 * - Steps: same count, matched by `cid`; `cid, action, step_type, step_type_id, order, error_handling_type,
 *   quiescence` equal; the four variable lists compared as above.
 *
 * @param options.inheritedReserved Create mode: the reserved outputs inherited from the fresh parent, whose
 *   create-time defaults are accepted. Absent means update mode.
 */
export function verifyActionDefinition(expected: ActionDefinition, actual: ActionDefinition, options?: { inheritedReserved?: ReadonlySet<string> }): string[] {
    const mismatches: string[] = [];
    const wanted = asRecord(expected) ?? {};
    const found = asRecord(actual) ?? {};
    const inherited = options?.inheritedReserved;
    const creating = inherited !== undefined;
    for (const key of ["id", "scope", "name", "description", "internal_name", "state", "master_snapshot", "latest_snapshot"]) {
        if (hasOwn(wanted, key)) subset(wanted[key], found[key], key, mismatches);
    }
    for (const key of ["sysId", "actionTypeId"]) {
        const before = asRecord(wanted["action_status_metadata"])?.[key];
        const after = asRecord(found["action_status_metadata"])?.[key];
        // The first create PUT allocates the status row; later updates must retain it.
        const allocated = key === "sysId" && creating && (before === "" || before === null || before === undefined) &&
            typeof after === "string" && /^[a-fA-F0-9]{32}$/.test(after);
        if (!allocated && (before !== after || (key === "sysId" && creating && !before))) mismatches.push(`action_status_metadata.${key}`);
    }
    compareVariables(wanted["inputs"], found["inputs"], "inputs", mismatches);
    compareVariables(wanted["outputs"], found["outputs"], "outputs", mismatches, inherited);
    const wantedOutputs = Array.isArray(wanted["outputs"]) ? (wanted["outputs"] as unknown[]).map(o => asRecord(o) ?? {}) : [];
    const foundOutputs = Array.isArray(found["outputs"]) ? (found["outputs"] as unknown[]).map(o => asRecord(o) ?? {}) : [];
    if (!creating) {
        for (const output of wantedOutputs.filter(o => cell(o["name"]).startsWith("__"))) {
            if (foundOutputs.find(o => o["name"] === output["name"])?.["id"] !== output["id"]) mismatches.push(`outputs.${cell(output["name"])}.id`);
        }
    }
    const wantedSteps = Array.isArray(wanted["steps"]) ? (wanted["steps"] as unknown[]).map(s => asRecord(s) ?? {}) : [];
    const foundSteps = Array.isArray(found["steps"]) ? (found["steps"] as unknown[]).map(s => asRecord(s) ?? {}) : [];
    if (foundSteps.length !== wantedSteps.length || !Array.isArray(found["steps"])) mismatches.push("steps.length");
    for (const step of wantedSteps) {
        const cid = cell(step["cid"]);
        const persisted = foundSteps.find(s => s["cid"] === step["cid"]);
        if (!persisted) { mismatches.push(`steps.${cid}`); continue; }
        for (const key of ["cid", "action", "step_type", "step_type_id", "order", "error_handling_type", "quiescence"]) {
            // A step saved without error_handling_type is given the platform default (EVAL_ERRORS on
            // dev528548); only a value the caller chose has to survive.
            if (key === "error_handling_type" && (step[key] === undefined || step[key] === null || step[key] === "")) continue;
            if (!equalIntent(step[key] ?? null, persisted[key] ?? null)) mismatches.push(`steps.${cid}.${key}`);
        }
        for (const key of ["inputs", "outputs", "extended_inputs", "extended_outputs"]) {
            compareVariables(step[key], persisted[key], `steps.${cid}.${key}`, mismatches);
        }
    }
    return mismatches;
}

// ================================================================
// ActionDesigner
// ================================================================

interface ActionRecord {
    sysId: string;
    scope: string;
    latestSnapshot: string;
    masterSnapshot: string;
}

interface RowsRead {
    ok: boolean;
    rows: Array<Record<string, unknown>>;
    httpStatus?: number;
    reason: string;
}

interface CapturePlan {
    context: FlowCaptureContext;
    polls: number;
    pollDelayMs: number;
    sleep: (ms: number) => Promise<void>;
}

/**
 * Reads, validates, creates, updates, test-runs and deletes custom Flow Designer actions
 * (`sys_hub_action_type_definition`) as one full definition.
 *
 * Every request goes to `/api/now/processflow/action/...` with `sysparm_transaction_scope=<scope>`, except
 * Table API reads, the parent insert on create and the parent delete. The definition PUT and the test POST
 * need `write` and `execute` (floor rules in `policy/internal/Classify.ts`): an action carries script steps,
 * and a test runs them. Both are checked before anything is written, so a refused create leaves no parent.
 * A policy refusal is always rethrown unchanged.
 *
 * `FlowManager.getActionDefinition` and `FlowManager.executeAction` are unaffected.
 *
 * Verification status: reads, and create, update, test and delete of a Script-step action, are verified
 * on dev528548 (FlowExtras_IT). A step reads an action input as `{{action.<name>}}`.
 */
export class ActionDesigner {
    private _logger: Logger = new Logger("ActionDesigner");
    private _instance: ServiceNowInstance;
    private _sleep: (ms: number) => Promise<void>;
    private _now: () => number;

    /**
     * @param instance The instance every call is sent to.
     * @param clock Time sources for the test wait; for unit tests.
     */
    public constructor(instance: ServiceNowInstance, clock?: ActionDesignerClock) {
        this._instance = instance;
        this._sleep = clock?.sleep ?? defaultSleep;
        this._now = clock?.now ?? (() => Date.now());
    }

    // ------------------------------------------------------------
    // Reads (NSE-133)
    // ------------------------------------------------------------

    /**
     * The action's transaction scope, from its record. Reads only.
     *
     * Sends `GET /api/now/table/sys_hub_action_type_definition?sysparm_query=sys_id=<id>` (raw values), then
     * `GET /api/now/table/sys_scope?sysparm_query=sys_id=<scope>`. The record's raw `sys_scope` must be `global`
     * or a 32-character sys_id (a display name such as `Global` is `scope_unknown`), must equal `expected` when
     * given, and the scope row must exist.
     *
     * @throws ActionDesignError `invalid_input`, `action_not_found`, `scope_unknown`, `scope_mismatch`,
     *   `action_api_error` (a read failed); a policy refusal unchanged.
     */
    public async resolveScope(actionSysId: string, expected?: string): Promise<string> {
        return (await this._resolveRecord(actionSysId, expected)).scope;
    }

    /** {@link resolveScope}, returning the whole record read. */
    private async _resolveRecord(actionSysId: string, expected?: string): Promise<ActionRecord> {
        if (!isFlowSysId(actionSysId)) throw new ActionDesignError("invalid_input", { path: "actionSysId" });
        if (expected !== undefined && !isFlowTransactionScope(expected)) throw new ActionDesignError("invalid_input", { sysId: actionSysId, path: "scope" });
        const record = await this._readActionRecord(actionSysId);
        if (!record) throw new ActionDesignError("action_not_found", { sysId: actionSysId });
        if (!isFlowTransactionScope(record.scope)) throw new ActionDesignError("scope_unknown", { sysId: actionSysId });
        if (expected !== undefined && expected !== record.scope) {
            throw new ActionDesignError("scope_mismatch", { sysId: actionSysId, scope: record.scope });
        }
        await this._assertScopeExists(record.scope, actionSysId);
        return record;
    }

    /**
     * The live step-type schemas of a transaction scope: what a custom action's steps are built from.
     *
     * Sends `GET /api/now/processflow/action/step_types?sysparm_transaction_scope=<scope>`. `result` may be the
     * array, or carry it as `step_types` or `stepTypes`; all three are returned as one array.
     *
     * @param scope `global` or a sys_scope sys_id.
     * @throws ActionDesignError `invalid_input`, `action_api_error` (failed call or envelope error),
     *   `action_definition_incomplete` (no non-empty array of schema objects); a policy refusal unchanged.
     */
    public async getStepTypes(scope: string): Promise<Array<Record<string, unknown>>> {
        if (!isFlowTransactionScope(scope)) throw new ActionDesignError("invalid_input", { path: "scope" });
        const result = await this._processFlowGet("action/step_types", {}, scope);
        const record = asRecord(result);
        const types: unknown = Array.isArray(result) ? result : record?.["step_types"] ?? record?.["stepTypes"];
        if (!Array.isArray(types) || types.length === 0 || !(types as unknown[]).every(isObject)) {
            throw new ActionDesignError("action_definition_incomplete", { scope, path: "step_types" });
        }
        return types as Array<Record<string, unknown>>;
    }

    /**
     * Read a full action definition: metadata plus steps. Reads only.
     *
     * Without `scope`, resolves it first ({@link resolveScope}). Sends
     * `GET /api/now/processflow/action/action_types/<id>?sysparm_transaction_scope=<scope>` (its `result.id`
     * and `result.scope` must equal the request: `action_identity_mismatch`), then
     * `GET .../action_types/<id>/step_instances?sysparm_transaction_scope=<scope>` (`result` is the steps
     * array or carries it as `steps`: `action_definition_incomplete` otherwise). Returns `{...metadata, steps}`.
     * Unlike `FlowManager.getActionDefinition` it throws typed errors and enforces the identity check.
     *
     * @throws ActionDesignError as {@link resolveScope}, `action_api_error`, `action_identity_mismatch`,
     *   `action_definition_incomplete`; a policy refusal unchanged.
     */
    public async getDefinition(actionSysId: string, scope?: string): Promise<ActionDefinition> {
        if (!isFlowSysId(actionSysId)) throw new ActionDesignError("invalid_input", { path: "actionSysId" });
        if (scope !== undefined && !isFlowTransactionScope(scope)) throw new ActionDesignError("invalid_input", { sysId: actionSysId, path: "scope" });
        const resolved = scope ?? await this.resolveScope(actionSysId);
        const metadata = await this._metadata(actionSysId, resolved);
        const result = await this._processFlowGet("action/action_types/{action_sys_id}/step_instances", { action_sys_id: actionSysId }, resolved);
        const steps: unknown = Array.isArray(result) ? result : asRecord(result)?.["steps"];
        if (!Array.isArray(steps)) {
            throw new ActionDesignError("action_definition_incomplete", { sysId: actionSysId, scope: resolved, path: "steps" });
        }
        return { ...metadata, steps: steps as ActionStep[] } as ActionDefinition;
    }

    // ------------------------------------------------------------
    // Writes (NSE-134)
    // ------------------------------------------------------------

    /**
     * Create a custom action from a full source definition. Never sends the PUT twice
     * and never deletes what it created.
     *
     * 1. {@link validateActionDefinition} with the scope; every step must have a blank `step_id` and `action`
     *    (no reused persisted steps); the name is `name` or `displayName`. Checks write and execute.
     * 2. `GET /api/now/table/sys_scope?sysparm_query=sys_id=<scope>`: the scope must exist. With `verifyCapture`
     *    (default), `FlowCaptureVerifier.resolveContext` (reads only; its `FlowCaptureError` is thrown unchanged).
     * 3. `POST /api/now/table/sys_hub_action_type_definition?sysparm_transaction_scope=<scope>` with
     *    `{name, description, sys_scope}` (+ `internal_name` when given). A failure or an answer without a
     *    sys_id is `action_create_partial` with `status: 'unknown_parent'`: look for actions with that name first.
     * 4. {@link resolveScope} of the new row (must be the requested scope), then the fresh definition the
     *    platform generated (`GET .../action_types/<id>`).
     * 5. The full definition: the fresh one with `name`, `displayName`, `description`, the source `inputs`,
     *    `outputs` = the fresh reserved `__` outputs followed by the source outputs not starting with `__`,
     *    `steps` = the source steps each with `action: <id>`; validated again with the id and scope.
     * 6. The save: `PUT /api/now/processflow/action/action_types/<id>?sysparm_transaction_scope=<scope>` with the
     *    full definition, sent once. A PUT without an HTTP answer (timeout, network, 502/503/504) is reconciled
     *    by one read-back and never retried. Then always {@link getDefinition} and
     *    {@link verifyActionDefinition} in create mode; a PUT answer that carries `inputs`, `outputs` and `steps`
     *    is verified too and must name the same id and scope.
     * 7. With `verifyCapture`, `sys_update_xml` rows named `sys_hub_action_type_definition_<id>` are read just
     *    before the PUT and polled after it (see {@link ActionCaptureReport}). On create the parent insert's own
     *    capture may land after that first read and count.
     *
     * Any failure after step 3 is `action_create_partial` with the sys_id, `status:
     * 'parent_created_definition_unverified'` and `mismatches` when the read-back differed. The parent row is
     * left in place: delete it explicitly ({@link deleteAction}).
     *
     * Live-verified on dev528548 with a Script-step action (FlowExtras_IT).
     *
     * @throws ActionDesignError as above, `invalid_input`, `definition_invalid`, `scope_unknown`; FlowCaptureError
     *   from step 2; a policy refusal unchanged.
     */
    public async createAction(scope: string, definition: ActionDefinition, options?: ActionWriteOptions): Promise<ActionSaveResult> {
        if (!isFlowTransactionScope(scope)) throw new ActionDesignError("invalid_input", { path: "scope" });
        validateActionDefinition(definition, { scope });
        definition.steps.forEach((step, index) => {
            for (const key of ["step_id", "action"]) {
                const value = step[key];
                if (value !== undefined && value !== null && value !== "") invalid(`steps[${index}].${key}`, undefined, scope);
            }
        });
        const nameValue = definition.name || definition["displayName"];
        if (typeof nameValue !== "string" || !nameValue.trim()) invalid("name", undefined, scope);
        const name = nameValue;
        const capturePlanOptions = this._captureOptions(options);
        this._assertPermitted();

        await this._assertScopeExists(scope);
        const capture = capturePlanOptions ? await this._capturePlan(capturePlanOptions) : undefined;

        const description = typeof definition["description"] === "string" ? definition["description"] : "";
        const parentData: Record<string, unknown> = { name, description, sys_scope: scope };
        if (definition["internal_name"] !== undefined) parentData["internal_name"] = definition["internal_name"];

        let parentResponse: IHttpResponse<unknown>;
        try {
            parentResponse = await new TableAPIRequest(this._instance).post<unknown>(ACTION_TABLE, { sysparm_transaction_scope: scope }, parentData);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            this._logger.error("Action parent insert failed; the parent may exist");
            throw new ActionDesignError("action_create_partial", {
                scope, name, status: "unknown_parent",
                httpStatus: httpStatusFromRequestError(error), providerMessage: summarizeRequestError(error)
            }, error);
        }
        const sysId = cell(asRecord(responseBody(parentResponse)?.["result"])?.["sys_id"]);
        if (!sysId) {
            throw new ActionDesignError("action_create_partial", { scope, name, status: "unknown_parent", providerMessage: "the parent insert answered no sys_id" });
        }

        try {
            if (!isFlowSysId(sysId)) throw new ActionDesignError("action_api_error", { scope, providerMessage: "the parent insert answered an invalid sys_id" });
            await this.resolveScope(sysId, scope);
            const fresh = await this._metadata(sysId, scope);
            const freshOutputs = Array.isArray(fresh["outputs"]) ? (fresh["outputs"] as unknown[]).map(o => asRecord(o) ?? {}) : [];
            // Keep this parent's lifecycle and status objects and its reserved output ids.
            const reserved = freshOutputs.filter(o => cell(o["name"]).startsWith("__"));
            const full: ActionDefinition = {
                ...fresh,
                name,
                displayName: name,
                description,
                inputs: definition.inputs,
                outputs: [...reserved as ActionVariable[], ...definition.outputs.filter(o => !o.name.startsWith("__"))],
                steps: definition.steps.map(step => ({ ...step, action: sysId }))
            };
            if (definition["internal_name"] !== undefined) full["internal_name"] = definition["internal_name"];
            validateActionDefinition(full, { sysId, scope });
            const inherited = new Set(reserved.map(o => cell(o["name"])).filter(n => INHERITED_RESERVED.includes(n)));
            const result = await this._save(sysId, scope, full, capture, inherited);
            this._logger.info(`Created action ${sysId} in scope ${scope}: ${result.status}`);
            return result;
        } catch (error) {
            if (isPolicyRefusal(error)) {
                this._logger.error(`Action parent ${sysId} exists; its definition was refused by policy and was not saved`);
                throw error;
            }
            const detail = error instanceof ActionDesignError ? error.detail : undefined;
            this._logger.error(`Action parent ${sysId} exists; its full definition is unverified. No automatic cleanup was performed.`);
            throw new ActionDesignError("action_create_partial", {
                sysId, scope, status: "parent_created_definition_unverified",
                mismatches: detail?.mismatches, httpStatus: detail?.httpStatus,
                providerMessage: error instanceof ActionDesignError
                    ? [error.code, detail?.path, detail?.providerMessage].filter(Boolean).join(": ")
                    : summarizeRequestError(error)
            }, error);
        }
    }

    /**
     * Update a custom action with a full read document. Never sends the PUT twice.
     *
     * 1. {@link validateActionDefinition} with the id (and the given scope); checks write and execute;
     *    {@link resolveScope}; validates again with the record's scope.
     * 2. The document must be a full read document: `scope`, `name`, `state`, `master_snapshot`,
     *    `latest_snapshot`, `action_status_metadata`, and every top-level key {@link getDefinition} reads now
     *    (`not_full_document`, omitted keys in `mismatches`). So table fields cannot erase lifecycle defaults.
     * 3. Target-owned values must be unchanged: `state`, `master_snapshot`, `latest_snapshot`,
     *    `action_status_metadata.sysId` and `.actionTypeId`, and the set and `id` of the reserved `__` outputs
     *    (`target_owned_changed`). Nothing has been written yet.
     * 4. With `verifyCapture` (default), `FlowCaptureVerifier.resolveContext`; then the save exactly as in
     *    {@link createAction} step 6, verified in update mode (reserved output ids must stay).
     *
     * A failed or unproven save is `action_verification_failed` (with `mismatches`) or `action_update_unverified`,
     * both with `status: 'unverified'`: the PUT may have landed. After a PUT without an answer, `providerMessage`
     * carries the write failure and the read-back result together.
     *
     * Live-verified on dev528548 with a Script-step action (FlowExtras_IT).
     *
     * @throws ActionDesignError as above, `invalid_input`, `definition_invalid`; FlowCaptureError; a policy refusal unchanged.
     */
    public async updateAction(actionSysId: string, definition: ActionDefinition, options?: ActionUpdateOptions): Promise<ActionSaveResult> {
        if (!isFlowSysId(actionSysId)) throw new ActionDesignError("invalid_input", { path: "actionSysId" });
        if (options?.scope !== undefined && !isFlowTransactionScope(options.scope)) throw new ActionDesignError("invalid_input", { sysId: actionSysId, path: "scope" });
        validateActionDefinition(definition, { sysId: actionSysId, scope: options?.scope });
        const capturePlanOptions = this._captureOptions(options);
        this._assertPermitted();

        const scope = await this.resolveScope(actionSysId, options?.scope);
        validateActionDefinition(definition, { sysId: actionSysId, scope });
        for (const key of FULL_DOCUMENT_KEYS) {
            if (!hasOwn(definition, key)) throw new ActionDesignError("not_full_document", { sysId: actionSysId, scope, path: key, mismatches: [key] });
        }
        const current = await this.getDefinition(actionSysId, scope);
        const omitted = Object.keys(current).filter(key => !hasOwn(definition, key));
        if (omitted.length) {
            throw new ActionDesignError("not_full_document", { sysId: actionSysId, scope, path: omitted[0], mismatches: omitted });
        }
        for (const key of TARGET_OWNED_KEYS) {
            if (definition[key] !== current[key]) throw new ActionDesignError("target_owned_changed", { sysId: actionSysId, scope, path: key });
        }
        for (const key of ["sysId", "actionTypeId"]) {
            if (asRecord(definition["action_status_metadata"])?.[key] !== asRecord(current["action_status_metadata"])?.[key]) {
                throw new ActionDesignError("target_owned_changed", { sysId: actionSysId, scope, path: `action_status_metadata.${key}` });
            }
        }
        const currentReserved = current.outputs.map(o => asRecord(o) ?? {}).filter(o => cell(o["name"]).startsWith("__"));
        const suppliedReserved = definition.outputs.filter(o => o.name.startsWith("__"));
        const changedReserved = currentReserved.find(o => {
            const supplied = suppliedReserved.find(v => v.name === o["name"]);
            return !supplied || supplied["id"] !== o["id"];
        });
        if (currentReserved.length !== suppliedReserved.length || changedReserved) {
            throw new ActionDesignError("target_owned_changed", {
                sysId: actionSysId, scope, path: changedReserved ? `outputs.${cell(changedReserved["name"])}.id` : "outputs"
            });
        }

        const capture = capturePlanOptions ? await this._capturePlan(capturePlanOptions) : undefined;
        try {
            const result = await this._save(actionSysId, scope, definition, capture);
            this._logger.info(`Updated action ${actionSysId}: ${result.status}`);
            return result;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const detail = error instanceof ActionDesignError ? error.detail : undefined;
            const code = error instanceof ActionDesignError && error.code === "action_verification_failed"
                ? "action_verification_failed" : "action_update_unverified";
            this._logger.error(`Action ${actionSysId} update is unverified`);
            throw new ActionDesignError(code, {
                sysId: actionSysId, scope, status: "unverified",
                mismatches: detail?.mismatches, httpStatus: detail?.httpStatus,
                providerMessage: error instanceof ActionDesignError
                    ? [error.code, detail?.providerMessage].filter(Boolean).join(": ")
                    : summarizeRequestError(error)
            }, error);
        }
    }

    /**
     * Delete a custom action's parent row and prove it is gone, plus a step-instance check.
     *
     * Sends {@link resolveScope}'s reads (which also read the record's `latest_snapshot` and `master_snapshot`),
     * `DELETE /api/now/table/sys_hub_action_type_definition/<id>`, then
     * `GET /api/now/table/sys_hub_action_type_definition?sysparm_query=sys_id=<id>` (must answer no row; a 403 or
     * any failed read is not taken as deletion) and `GET /api/now/table/sys_hub_step_instance?sysparm_query=actionIN<id>,<snapshots>`,
     * reported as `stepInstancesRemaining`. A DELETE that failed is still followed by the absence read: a row
     * that is gone is a deletion, with a warning.
     *
     * Live-verified on dev528548: deleting the action left no step instances (they go with the parent).
     *
     * @throws ActionDesignError as {@link resolveScope}, `action_delete_unverified`; a policy refusal unchanged.
     */
    public async deleteAction(actionSysId: string, options?: { scope?: string }): Promise<ActionDeleteResult> {
        if (!isFlowSysId(actionSysId)) throw new ActionDesignError("invalid_input", { path: "actionSysId" });
        const record = await this._resolveRecord(actionSysId, options?.scope);
        const scope = record.scope;
        const owners = [actionSysId, record.latestSnapshot, record.masterSnapshot].filter((id): id is string => isFlowSysId(id));
        const warnings: string[] = [];
        let deleteError: unknown;
        try {
            await new TableAPIRequest(this._instance).delete<unknown>(ACTION_TABLE, actionSysId);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            deleteError = error;
        }
        const after = await this._rows(ACTION_TABLE, `sys_id=${actionSysId}`, "sys_id", 1);
        if (!after.ok || after.rows.length) {
            throw new ActionDesignError("action_delete_unverified", {
                sysId: actionSysId, scope, httpStatus: deleteError !== undefined ? httpStatusFromRequestError(deleteError) : after.httpStatus,
                providerMessage: after.ok ? "the action row is still readable" : after.reason
            }, deleteError);
        }
        if (deleteError !== undefined) {
            warnings.push(`The DELETE failed (${summarizeRequestError(deleteError)}), but the action row is gone.`);
        }
        const steps = await this._rows(STEP_INSTANCE_TABLE, `actionIN${[...new Set(owners)].join(",")}`, "sys_id,action", STEP_INSTANCE_LIMIT);
        const stepInstancesRemaining = steps.ok ? steps.rows.map(row => cell(row["sys_id"])).filter(Boolean) : [];
        if (!steps.ok) warnings.push(`Step instances could not be checked: ${steps.reason}.`);
        else if (stepInstancesRemaining.length) warnings.push(`${stepInstancesRemaining.length} step instance(s) of the action remain.`);
        this._logger.info(`Deleted action ${actionSysId}`);
        return { sysId: actionSysId, scope, deleted: true, stepInstancesRemaining, stepInstancesChecked: steps.ok, warnings };
    }

    // ------------------------------------------------------------
    // Test (NSE-135)
    // ------------------------------------------------------------

    /**
     * Test-run a custom action the way Flow Designer's Test button does, and with `wait` read its real
     * outputs. **The test really executes the action's steps**: scripts run, records change.
     *
     * 1. Validates the options (`inputs` an object; `timeoutSeconds` greater than 0 and at most 3600), checks
     *    write and execute, {@link resolveScope}, and uses `definition` or {@link getDefinition}; validated with
     *    the id and scope.
     * 2. `POST /api/now/processflow/action/action_types/<id>/test?sysparm_transaction_scope=<scope>` with
     *    `{action: <definition>, outputMap: <inputs>, runOnThread, tracingEnabled}`. `result.errorCode` must be
     *    0 with an empty `errorMessage`, and `result.data` the context sys_id (`action_test_dispatch_failed`).
     * 3. Without `wait`: `{contextId, status: 'dispatched', state: 'DISPATCHED', outputs: null}`.
     * 4. With `wait`, every 500 ms until the deadline: `GET /api/now/table/sys_flow_context/<context>` (its
     *    `sys_id` must be the context). A non-empty `error_message` (even on COMPLETE) or a state in ERROR,
     *    FAILED, CANCELLED, CANCELED, TERMINATED is `action_test_failed`. On COMPLETE, `error_message` must be in
     *    the record; then `GET /api/now/table/sys_flow_runtime_value?sysparm_query=context=<context>^type=output`:
     *    every row of this context and type `output`, its `value` a JSON map of name to `{value, displayValue,
     *    hasValue}` (`action_test_outputs_invalid`), merged; every declared output not starting with `__` must
     *    have `hasValue: true` and a `value` (`action_test_outputs_missing`).
     * 5. The deadline is `action_test_timeout` with the context id and last state. Nothing is cancelled.
     *
     * Core's request layer cannot bound a single read by the time left; a slow read can overrun the
     * deadline by its own duration.
     *
     * Live-verified on dev528548 with a Script-step action (FlowExtras_IT).
     *
     * @throws ActionDesignError with the codes above (with `contextId` once dispatched), `invalid_input`,
     *   `definition_invalid`; a policy refusal unchanged (never turned into `action_test_dispatch_failed`).
     */
    public async testAction(options: TestActionOptions): Promise<ActionTestResult> {
        const actionSysId = options?.actionSysId;
        if (!options || !isFlowSysId(actionSysId)) throw new ActionDesignError("invalid_input", { path: "actionSysId" });
        if (!isObject(options.inputs)) throw new ActionDesignError("invalid_input", { sysId: actionSysId, path: "inputs" });
        if (options.scope !== undefined && !isFlowTransactionScope(options.scope)) throw new ActionDesignError("invalid_input", { sysId: actionSysId, path: "scope" });
        const timeout = options.timeoutSeconds ?? ACTION_TEST_DEFAULT_TIMEOUT_SECONDS;
        if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0 || timeout > ACTION_TEST_MAX_TIMEOUT_SECONDS) {
            throw new ActionDesignError("invalid_input", { sysId: actionSysId, path: "timeoutSeconds" });
        }
        for (const key of ["wait", "runOnThread", "tracingEnabled"] as const) {
            if (options[key] !== undefined && typeof options[key] !== "boolean") throw new ActionDesignError("invalid_input", { sysId: actionSysId, path: key });
        }
        if (options.definition !== undefined) validateActionDefinition(options.definition, { sysId: actionSysId, scope: options.scope });
        this._assertPermitted();

        const scope = await this.resolveScope(actionSysId, options.scope);
        const definition = options.definition ?? await this.getDefinition(actionSysId, scope);
        validateActionDefinition(definition, { sysId: actionSysId, scope });

        let response: IHttpResponse<unknown>;
        try {
            response = await new ProcessFlowRequest(this._instance).post<unknown>(
                "action/action_types/{action_sys_id}/test",
                { action_sys_id: actionSysId },
                { sysparm_transaction_scope: scope },
                {
                    action: definition,
                    outputMap: options.inputs,
                    runOnThread: options.runOnThread ?? true,
                    tracingEnabled: options.tracingEnabled ?? false
                },
                undefined,
                true
            );
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new ActionDesignError("action_test_dispatch_failed", {
                sysId: actionSysId, scope, httpStatus: httpStatusFromRequestError(error), providerMessage: summarizeRequestError(error)
            }, error);
        }
        const body = responseBody(response);
        const result = asRecord(body?.["result"]);
        const message = errorText(result?.["errorMessage"]);
        if (!result || body?.["error"] || result["error"] || !successCode(result["errorCode"]) || message) {
            throw new ActionDesignError("action_test_dispatch_failed", {
                sysId: actionSysId, scope,
                providerMessage: message ?? errorText(body?.["error"]) ?? errorText(result?.["error"]) ?? "Test dispatch did not return errorCode 0"
            });
        }
        const contextId = typeof result["data"] === "string" ? result["data"] : "";
        if (!isFlowSysId(contextId)) {
            throw new ActionDesignError("action_test_dispatch_failed", { sysId: actionSysId, scope, providerMessage: "Test dispatch answered no context sys_id" });
        }
        this._logger.info(`Dispatched test of action ${actionSysId}: context ${contextId}`);
        if (!options.wait) return { contextId, status: "dispatched", state: "DISPATCHED", outputs: null };

        const expected = definition.outputs.map(o => o.name).filter(name => !name.startsWith("__"));
        const completed = await this._waitForTest(contextId, actionSysId, expected, this._now() + timeout * 1000);
        return { ...completed, sensitiveOutputs: sensitiveOutputNames(completed.outputs, definition.outputs) };
    }

    // ------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------

    private async _waitForTest(contextId: string, sysId: string, expected: string[], deadline: number): Promise<ActionTestResult> {
        let state = "UNKNOWN";
        const timedOut = (cause?: unknown) => new ActionDesignError("action_test_timeout", { sysId, contextId, state }, cause);
        const readFailed = (reason: string, httpStatus?: number) =>
            new ActionDesignError("action_test_read_failed", { sysId, contextId, state, providerMessage: reason, httpStatus });

        while (this._now() < deadline) {
            const read = await this._tableGet(`/api/now/table/${CONTEXT_TABLE}/${contextId}`, {
                sysparm_fields: "sys_id,state,error_message",
                sysparm_display_value: "false",
                sysparm_exclude_reference_link: "true"
            });
            if (!read.ok) {
                if (this._now() >= deadline) throw timedOut();
                throw readFailed(read.reason, read.httpStatus);
            }
            const record = asRecord(read.body?.["result"]);
            if (!record || cell(record["sys_id"]) !== contextId) throw readFailed(`${CONTEXT_TABLE} ${contextId} is missing or unreadable`);
            state = (cell(record["state"]) || "UNKNOWN").toUpperCase();
            const errorMessage = cell(record["error_message"]);
            if (errorMessage || FAILED_TEST_STATES.has(state)) {
                throw new ActionDesignError("action_test_failed", { sysId, contextId, state, providerMessage: errorMessage || "terminal failure" });
            }
            if (state === "COMPLETE") {
                if (!hasOwn(record, "error_message")) throw readFailed(`${CONTEXT_TABLE} ${contextId} is COMPLETE but error_message is unreadable`);
                return this._testOutputs(contextId, sysId, state, expected);
            }
            const remaining = deadline - this._now();
            if (remaining <= 0) break;
            await this._sleep(Math.min(TEST_POLL_MS, remaining));
        }
        throw timedOut();
    }

    private async _testOutputs(contextId: string, sysId: string, state: string, expected: string[]): Promise<ActionTestResult> {
        const read = await this._tableGet(`/api/now/table/${RUNTIME_VALUE_TABLE}`, {
            sysparm_query: `context=${contextId}^type=output`,
            sysparm_fields: "context,type,value",
            sysparm_display_value: "false",
            sysparm_exclude_reference_link: "true",
            sysparm_limit: String(RUNTIME_VALUE_LIMIT)
        });
        if (!read.ok) {
            throw new ActionDesignError("action_test_read_failed", { sysId, contextId, state, providerMessage: read.reason, httpStatus: read.httpStatus });
        }
        const rows = read.body?.["result"];
        if (!Array.isArray(rows)) {
            throw new ActionDesignError("action_test_outputs_missing", { sysId, contextId, state, providerMessage: `${RUNTIME_VALUE_TABLE} output records are missing` });
        }
        const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const value of rows as unknown[]) {
            const row = asRecord(value);
            if (!row || cell(row["context"]) !== contextId || cell(row["type"]) !== "output") {
                throw new ActionDesignError("action_test_outputs_invalid", { sysId, contextId, state, providerMessage: "a runtime value belongs to another context or type" });
            }
            let map: Record<string, unknown> | undefined;
            try {
                map = asRecord(JSON.parse(cell(row["value"])) as unknown);
            } catch {
                map = undefined;
            }
            if (!map) {
                throw new ActionDesignError("action_test_outputs_invalid", { sysId, contextId, state, providerMessage: "a runtime value is not a JSON map" });
            }
            Object.assign(values, map);
        }
        const valued = (name: string): Record<string, unknown> | undefined => {
            const entry = asRecord(values[name]);
            return entry && entry["hasValue"] === true && hasOwn(entry, "value") ? entry : undefined;
        };
        const missing = expected.filter(name => !valued(name));
        if (missing.length) {
            throw new ActionDesignError("action_test_outputs_missing", { sysId, contextId, state, missing });
        }
        const outputs: Record<string, { value: unknown; displayValue?: unknown; hasValue: boolean }> = {};
        for (const name of Object.keys(values)) {
            const entry = valued(name);
            if (entry) outputs[name] = { value: entry["value"], displayValue: entry["displayValue"], hasValue: true };
        }
        this._logger.info(`Action ${sysId} test ${contextId} completed`);
        return { contextId, status: "complete", state, outputs };
    }

    /** The save: one PUT, one read-back, verification, and the optional capture check. */
    private async _save(sysId: string, scope: string, definition: ActionDefinition, capture: CapturePlan | undefined,
        inherited?: ReadonlySet<string>): Promise<ActionSaveResult> {
        const name = updateName(ACTION_TABLE, sysId) ?? `${ACTION_TABLE}_${sysId}`;
        const before = capture ? await this._captureRows(name) : undefined;

        let writeError: unknown;
        let returned: unknown;
        try {
            const response = await new ProcessFlowRequest(this._instance).put<unknown>(
                "action/action_types/{action_sys_id}",
                { action_sys_id: sysId },
                { sysparm_transaction_scope: scope },
                definition,
                undefined,
                true
            );
            returned = processFlowResult(response, sysId, scope);
        } catch (error) {
            if (isPolicyRefusal(error) || error instanceof ActionDesignError) throw error;
            // A timeout is ambiguous: reconcile once through reads, NEVER retry the PUT.
            if (!isAmbiguousWriteFailure(error)) {
                throw new ActionDesignError("action_api_error", {
                    sysId, scope, httpStatus: httpStatusFromRequestError(error), providerMessage: summarizeRequestError(error)
                }, error);
            }
            writeError = error;
            this._logger.warn(`The definition PUT of action ${sysId} had no answer; reconciling with one read-back`);
        }

        let persisted: ActionDefinition;
        try {
            persisted = await this.getDefinition(sysId, scope);
            const mismatches = verifyActionDefinition(definition, persisted, { inheritedReserved: inherited });
            if (mismatches.length) throw new ActionDesignError("action_verification_failed", { sysId, scope, mismatches });
        } catch (error) {
            if (isPolicyRefusal(error) || writeError === undefined) throw error;
            // The PUT may still land, so a read-back that differs or fails must not read as a rejected write.
            const detail = error instanceof ActionDesignError ? error.detail : undefined;
            const readback = error instanceof ActionDesignError ? [error.code, detail?.providerMessage].filter(Boolean).join(": ") : summarizeRequestError(error);
            throw new ActionDesignError(error instanceof ActionDesignError ? error.code : "action_api_error", {
                sysId, scope, mismatches: detail?.mismatches, httpStatus: detail?.httpStatus,
                providerMessage: `${summarizeRequestError(writeError)} Readback: ${readback}`
            }, error);
        }

        const echo = asRecord(returned);
        if (echo?.["id"] !== undefined && echo["id"] !== sysId) {
            throw new ActionDesignError("action_identity_mismatch", { sysId, scope, path: "id", providerMessage: "PUT returned a different action id" });
        }
        if (echo?.["scope"] !== undefined && echo["scope"] !== scope) {
            throw new ActionDesignError("action_identity_mismatch", { sysId, scope, path: "scope", providerMessage: "PUT returned a different action scope" });
        }
        if (echo && Array.isArray(echo["inputs"]) && Array.isArray(echo["outputs"]) && Array.isArray(echo["steps"])) {
            const mismatches = verifyActionDefinition(definition, echo as ActionDefinition, { inheritedReserved: inherited });
            if (mismatches.length) {
                throw new ActionDesignError("action_verification_failed", { sysId, scope, mismatches: mismatches.map(path => `put.${path}`) });
            }
        }

        const warnings: string[] = [];
        if (writeError !== undefined) warnings.push("The PUT had no HTTP answer; the definition was proven by the read-back only.");
        const result: ActionSaveResult = {
            sysId, scope,
            status: writeError !== undefined ? "persisted_after_timeout" : "verified",
            httpWriteConfirmed: writeError === undefined,
            definition: persisted,
            warnings
        };
        if (capture) {
            result.captureContext = capture.context;
            result.capture = await this._verifyCapture(name, capture, before);
            if (result.capture.status !== "captured" && result.capture.diagnosis) warnings.push(result.capture.diagnosis);
        } else {
            warnings.push("Update-set capture was not checked (verifyCapture: false).");
        }
        return result;
    }

    private _captureOptions(options?: ActionWriteOptions): { polls: number; pollDelayMs: number; sleep: (ms: number) => Promise<void> } | undefined {
        if (options !== undefined && options !== null && !isObject(options)) throw new ActionDesignError("invalid_input", { path: "options" });
        if (options?.verifyCapture !== undefined && typeof options.verifyCapture !== "boolean") throw new ActionDesignError("invalid_input", { path: "verifyCapture" });
        if (options?.verifyCapture === false) return undefined;
        const polls = options?.capture?.polls ?? DEFAULT_FLOW_CAPTURE_POLLS;
        const pollDelayMs = options?.capture?.pollDelayMs ?? DEFAULT_FLOW_CAPTURE_POLL_DELAY_MS;
        const sleep = options?.capture?.sleep ?? defaultSleep;
        if (!Number.isSafeInteger(polls) || polls < 1 || polls > MAX_POLLS || !Number.isSafeInteger(pollDelayMs) ||
            pollDelayMs < 0 || pollDelayMs > MAX_POLL_DELAY_MS || typeof sleep !== "function") {
            throw new ActionDesignError("invalid_input", { path: "capture" });
        }
        return { polls, pollDelayMs, sleep };
    }

    private async _capturePlan(options: { polls: number; pollDelayMs: number; sleep: (ms: number) => Promise<void> }): Promise<CapturePlan> {
        const context = await new FlowCaptureVerifier(this._instance).resolveContext();
        return { context, ...options };
    }

    /** `sys_update_xml` rows named after the action; undefined when they cannot be read. */
    private async _captureRows(name: string): Promise<ActionCaptureRow[] | undefined> {
        const read = await this._rows(UPDATE_XML_TABLE, `name=${name}`, UPDATE_XML_FIELDS, CAPTURE_ROW_LIMIT);
        if (!read.ok) return undefined;
        const rows: ActionCaptureRow[] = [];
        for (const row of read.rows) {
            const entry: ActionCaptureRow = {
                sysId: cell(row["sys_id"]), name: cell(row["name"]), action: cell(row["action"]),
                updateSet: cell(row["update_set"]), modCount: cell(row["sys_mod_count"])
            };
            if (!isFlowSysId(entry.sysId) || entry.name !== name) return undefined;
            rows.push(entry);
        }
        return rows;
    }

    private async _verifyCapture(name: string, plan: CapturePlan, before: ActionCaptureRow[] | undefined): Promise<ActionCaptureReport> {
        const updateSetSysId = plan.context.intended.sysId;
        const base = { updateName: name, updateSetSysId };
        if (!before) {
            return { ...base, status: "unavailable", attempts: 0, records: [], reason: "sys_update_xml could not be read before the save",
                diagnosis: `The action was saved, but its capture in ${updateSetSysId} could not be verified: sys_update_xml was unreadable before the save.` };
        }
        const versions = new Map(before.map(row => [row.sysId, row.modCount]));
        for (let attempt = 1; attempt <= plan.polls; attempt++) {
            const rows = await this._captureRows(name);
            if (!rows) {
                return { ...base, status: "unavailable", attempts: attempt, records: [], reason: "sys_update_xml could not be read",
                    diagnosis: `The action was saved, but its capture in ${updateSetSysId} could not be verified: sys_update_xml was unreadable.` };
            }
            const changed = rows.filter(row => versions.get(row.sysId) !== row.modCount);
            const captured = changed.filter(row => row.updateSet === updateSetSysId && row.action === CAPTURE_ACTION);
            if (captured.length) return { ...base, status: "captured", attempts: attempt, records: captured };
            if (changed.length) {
                return { ...base, status: "misrouted", attempts: attempt, records: [], elsewhere: changed,
                    diagnosis: `The action was saved, but its update ${name} was captured outside ${updateSetSysId} (in ${[...new Set(changed.map(r => r.updateSet || "(none)"))].join(", ")}).` };
            }
            if (attempt < plan.polls && plan.pollDelayMs > 0) await plan.sleep(plan.pollDelayMs);
        }
        return { ...base, status: "missing", attempts: plan.polls, records: [],
            diagnosis: `The action was saved, but no new or modified ${name} row appeared in sys_update_xml after ${plan.polls} read(s).` };
    }

    /** Metadata with the identity check. */
    private async _metadata(sysId: string, scope: string): Promise<Record<string, unknown>> {
        const result = await this._processFlowGet("action/action_types/{action_sys_id}", { action_sys_id: sysId }, scope);
        const record = asRecord(result);
        if (!record || record["id"] !== sysId || record["scope"] !== scope) {
            throw new ActionDesignError("action_identity_mismatch", { sysId, scope, path: !record ? "" : record["id"] !== sysId ? "id" : "scope" });
        }
        return record;
    }

    private async _processFlowGet(template: string, vars: Record<string, string>, scope: string): Promise<unknown> {
        const sysId = vars["action_sys_id"];
        let response: IHttpResponse<unknown>;
        try {
            response = await new ProcessFlowRequest(this._instance).get<unknown>(template, vars, { sysparm_transaction_scope: scope }, true);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new ActionDesignError("action_api_error", {
                sysId, scope, httpStatus: httpStatusFromRequestError(error), providerMessage: summarizeRequestError(error)
            }, error);
        }
        return processFlowResult(response, sysId, scope);
    }

    private async _readActionRecord(sysId: string): Promise<ActionRecord | undefined> {
        const read = await this._rows(ACTION_TABLE, `sys_id=${sysId}`, ACTION_FIELDS, 2);
        if (!read.ok) {
            throw new ActionDesignError("action_api_error", { sysId, httpStatus: read.httpStatus, providerMessage: read.reason });
        }
        if (read.rows.length !== 1 || cell(read.rows[0]["sys_id"]) !== sysId) return undefined;
        const row = read.rows[0];
        return { sysId, scope: cell(row["sys_scope"]), latestSnapshot: cell(row["latest_snapshot"]), masterSnapshot: cell(row["master_snapshot"]) };
    }

    /** The `sys_scope` row exists and is readable. */
    private async _assertScopeExists(scope: string, sysId?: string): Promise<void> {
        const read = await this._rows(SCOPE_TABLE, `sys_id=${scope}`, "sys_id", 2);
        if (!read.ok) throw new ActionDesignError("action_api_error", { sysId, scope, httpStatus: read.httpStatus, providerMessage: read.reason });
        if (read.rows.length !== 1 || cell(read.rows[0]["sys_id"]) !== scope) throw new ActionDesignError("scope_unknown", { sysId, scope });
    }

    /** One bounded, read-only Table API query; never throws except for a policy refusal. */
    private async _rows(table: string, query: string, fields: string, limit: number): Promise<RowsRead> {
        const read = await this._tableGet(`/api/now/table/${table}`, {
            sysparm_query: query,
            sysparm_fields: fields,
            sysparm_limit: String(limit),
            sysparm_display_value: "false",
            sysparm_exclude_reference_link: "true"
        });
        if (!read.ok) return { ok: false, rows: [], httpStatus: read.httpStatus, reason: read.reason };
        const result = read.body?.["result"];
        if (!Array.isArray(result) || result.length > limit || !(result as unknown[]).every(isObject)) {
            return { ok: false, rows: [], reason: `${table} answered a malformed result` };
        }
        return { ok: true, rows: result as Array<Record<string, unknown>>, reason: "" };
    }

    /** One read-only Table API GET (marked sensitive: records can carry data); never throws except for a policy refusal. */
    private async _tableGet(path: string, query: Record<string, string>): Promise<{ ok: boolean; body?: Record<string, unknown>; httpStatus?: number; reason: string }> {
        const table = path.split("/")[4] ?? "table";
        let response: IHttpResponse<unknown>;
        try {
            response = await SessionManager.getInstance().getRequest(this._instance).get<unknown>({
                path,
                method: "GET",
                headers: { Accept: "application/json" },
                body: null,
                requires: READ_ONLY,
                sensitive: true,
                query
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const httpStatus = httpStatusFromRequestError(error);
            return { ok: false, httpStatus, reason: httpStatus ? `${table} read failed with status ${httpStatus}` : `${table} read failed` };
        }
        const body = responseBody(response);
        if (!response || (response.status !== undefined && response.status !== 200) || !body) {
            return { ok: false, httpStatus: response?.status, reason: `${table} answered ${response?.status ?? "nothing"} or no body` };
        }
        return { ok: true, body, reason: "" };
    }

    private _assertPermitted(): void {
        const decision = checkRequirement(WRITE_EXECUTE);
        if (!decision.allowed) {
            throw policyRefusal(decision);
        }
    }
}
