import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { isPolicyRefusal, policyRefusal } from "../../policy/PolicyRefusal";
import { checkRequirement } from "../../policy/Policy";
import { FlowAuthoringManager } from "./FlowAuthoringManager";
import { FlowSafeEdit, FlowSafeEditError } from "./FlowSafeEdit";
import type { FlowEditLease, FlowSafeEditStatus } from "./FlowSafeEdit";
import { FlowVersions } from "./FlowVersions";
import type { FlowVersionRecord } from "./FlowVersions";
import { FlowCaptureVerifier } from "./FlowCaptureVerifier";
import type { FlowCaptureContext, FlowCaptureReport } from "./FlowCaptureVerifier";
import { buildFlowPatchDocument, extractInsertedIdentities, isFlowPatchError } from "./authoring/FlowPatchBuilder";
import {
    exactMatchQueryProblem,
    isFlowSysId,
    isFlowTransactionScope
} from "./authoring/FlowAuthoringModels";
import type {
    FlowDefinitionReadResult,
    FlowLabelCacheEntry,
    FlowPatch,
    FlowPatchInsertedIdentities,
    FlowPatchResult,
    FlowStageUpdate,
    FlowStepPlanEntry,
    FlowTriggerUpdate
} from "./authoring/FlowAuthoringModels";
import {
    dropBlankTypeLabel,
    inputRawValue,
    maskInputValues,
    sortInputsByName,
    stripPredicateMetadata,
    verifyInsertedIdentities,
    verifyStepReadback,
    withComparableAttributes,
    withoutQueryParse
} from "./authoring/FlowReadback";
import type { FlowStepKind } from "./authoring/FlowReadback";
import { validateStepPlan, verifyLogicPreserved } from "./authoring/FlowLogic";
import { readLabelCache } from "./authoring/FlowDataPills";
import { verifyFlowVariablesReadback } from "./authoring/FlowVariables";
import { stageList, verifyStagesPlaced } from "./authoring/FlowStages";
import { verifySubflowIOReadback } from "./authoring/FlowSubflows";
import { parseSimpleCondition, predicateMetadataMatches } from "./authoring/FlowTriggers";
import { httpStatusFromRequestError, summarizeRequestError } from "./ProcessFlowResult";

const FLOW_TABLE = "sys_hub_flow";
const FLOW_RECORD_FIELDS = "sys_id,name,sys_scope,scope,active,status,type,sys_updated_on,master_snapshot,latest_snapshot,version_record,version";
const DEFAULT_ANNOTATION = "nex flow update";
const MAX_ANNOTATION_LENGTH = 255;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const NOTHING_WRITTEN = "Nothing was locked or written.";
const FLOW_SYS_ID = /^[0-9a-f]{32}$/;

// ================================================================
// Types
// ================================================================

/** A `sys_hub_flow` row resolved for an update, raw values. */
export interface FlowUpdateTarget {
    sysId: string;
    name: string;
    /** `sys_scope` (else `scope`): `global` or an application sys_id. */
    scope: string;
    type: "flow" | "subflow";
    active: boolean;
    /** Lower-cased `status`, for example `draft` or `published`; `unknown` when empty. */
    status: string;
    /** True only when `active` is not true and `status` is `draft`. */
    draft: boolean;
    /** Raw `sys_updated_on` (UTC, `yyyy-MM-dd HH:mm:ss`). */
    updatedOn: string;
    masterSnapshot: string;
    latestSnapshot: string;
    versionRecord: string;
}

/**
 * The last stage an update completed, reported on `update_incomplete`:
 * `validated` (nothing sent yet, or the patch was sent and its outcome is unknown),
 * `patch_acknowledged`, `definition_verified`, `autosave_verified`, `runtime_verified` (published flows, NSE-129).
 */
export type FlowUpdateStage = "validated" | "patch_acknowledged" | "definition_verified" | "autosave_verified" | "runtime_verified";

/** What happened to the Flow Designer edit lock. */
export type FlowUpdateLockState = "not_acquired" | "released" | "release_failed" | "uncertain";

/**
 * A planned change set for an existing flow: one flowPatch (sent with the `update` document style) plus
 * what the read-back needs to know that the patch itself does not say.
 */
export interface FlowChangeSet {
    /** The patch. `flowId` must be the target's sys_id. An empty patch is `unchanged`. */
    patch: FlowPatch;
    /**
     * For subflow steps inserted or updated: per `uiUniqueIdentifier`, the input names the caller supplied.
     * The other inputs were filled from the callee's schema and the instance may default them differently,
     * so only these are compared. Omit a step to compare all its inputs.
     */
    subflowSuppliedInputs?: Record<string, string[]>;
}

/** Options for {@link FlowUpdater.apply}. */
export interface FlowUpdateOptions {
    /** Return the plan without locking or writing. */
    preview?: boolean;
    /** Default true: refuse unless the capture context is aligned (`FlowCaptureVerifier.resolveContext`). */
    requireCaptureContext?: boolean;
    /** Capture reads after the save; 1 to 100, default 14. */
    capturePolls?: number;
    /** Wait between capture reads in ms; 0 to 60000, default 1500. */
    capturePollDelayMs?: number;
    /** Annotation of the Autosave version; default `'nex flow update'`; at most 255 characters, no control characters. */
    annotation?: string;
    /** Injected in unit tests so no test waits on the clock (passed to `FlowCaptureVerifier.verify`). */
    sleep?: (ms: number) => Promise<void>;
    /**
     * Default false: a non-draft target (active, status other than `draft`, or a `master_snapshot`) is refused
     * with `flow_published`. True takes the guarded published path (NSE-129): the definition must report
     * `security.can_write === true` (`not_writable`), the record must have a `master_snapshot`
     * (`no_published_baseline`), the runtime state is read before the lock and compared after the Autosave
     * (`runtime_changed`), and the safe-edit status is read after the release (`lease_still_present`).
     * The edit never publishes; the published snapshot keeps running until the next publish.
     */
    allowPublished?: boolean;
}

/**
 * The runtime state of a published flow: what decides whether and what it runs.
 * Read by {@link readFlowRuntimeState}; compared by {@link compareFlowRuntime}.
 */
export interface FlowRuntimeState {
    /** Raw `sys_hub_flow` values. `active` is the raw text (`true`/`false`), `status` as stored. */
    record: { active: string; status: string; masterSnapshot: string; latestSnapshot: string; versionRecord: string };
    /** The definition read through the target's `master_snapshot`, as a SHA-256 hex digest of `JSON.stringify` of it as returned. */
    publishedDefinition: { snapshotSysId: string; sha256: string };
    /** Version rows other than Autosave, sorted by sys_id. */
    versionRows: Array<{ sysId: string; type: string; createdOn: string }>;
}

/** What {@link compareFlowRuntime} found. */
export interface FlowRuntimeComparison {
    /** Hard differences: any entry means the running flow may have changed. */
    differences: Array<{ field: string; before: unknown; after: unknown }>;
    /** The two accepted design-time moves of a published flow's save, reported. */
    designTimeChanges: Array<{ field: "status" | "version_record"; before: string; after: string; reason: string }>;
}

/** Result of {@link FlowUpdater.apply}. Failures are thrown as {@link FlowUpdateError}. */
export interface FlowUpdateResult {
    flow: { sysId: string; name: string; status: string; active: boolean };
    preview: boolean;
    unchanged: boolean;
    /** The verified Autosave row. Null for a preview or an unchanged plan. */
    version: FlowVersionRecord | null;
    /** The definition read back after the patch (only after a write). */
    definition?: Record<string, unknown>;
    /** Identities the patch acknowledged inserting (only after a write). */
    inserted?: FlowPatchInsertedIdentities;
    /** The update set resolved before the write, when `requireCaptureContext` was not false. */
    captureContext?: FlowCaptureContext;
    /** Capture of the Autosave in that set, verified after the lock was released. */
    capture?: FlowCaptureReport;
    /** The mutation document that is (or, for a preview, would be) sent. Never logged. */
    patchDocument?: string;
    lock: "not_acquired" | "released";
    warnings: string[];
    /**
     * Published path only (`allowPublished`, non-draft target): the runtime state read before the lock and
     * after the Autosave, proven equal apart from the reported design-time changes.
     */
    runtime?: { before: FlowRuntimeState; after: FlowRuntimeState; verified: true; designTimeChanges: FlowRuntimeComparison["designTimeChanges"] };
}

/** One read-back problem: the component it is about, and what differs. */
export interface FlowReadbackProblem {
    /** For example `actions[5c0b...].inputs.approval_reason` or `triggerInstances (omitted)`. */
    path: string;
    message: string;
}

/**
 * Why an update was refused or did not complete.
 * - `invalid_input`: a bad identifier, option or change set; nothing was sent.
 * - `flow_not_found` / `flow_ambiguous`: zero rows, or two rows for the identifier.
 * - `record_unreadable`: the `sys_hub_flow` read failed or was malformed.
 * - `flow_published`: the flow is active, not a draft, or has a published snapshot; the published path is NSE-129.
 * - `scope_unknown`: the record names no usable transaction scope.
 * - `scope_mismatch`: the definition came back with another scope.
 * - `definition_unreadable`: the ProcessFlow read failed or had no `updated` timestamp.
 * - `definition_stale`: a draft's definition `updated` differs from the record's `sys_updated_on` after two reads.
 * - `capture_context_refused`: the update-set context could not be proven; nothing was locked or written.
 * - `lock_refused`: the edit lock could not be acquired (an edit session exists, or the acquire was denied or uncertain).
 * - `patch_rejected`: the instance refused the patch (GraphQL errors, HTTP 4xx, no safe-edit record); nothing was saved.
 * - `readback_mismatch`: `verifyFlowReadback` found a difference (as `cause` of `update_incomplete` inside `apply`).
 * - `update_incomplete`: a failure after the patch was sent; changes may already be persisted. Never retried or rolled back.
 * - `not_writable`: published path; the definition does not report `security.can_write === true`. Nothing was locked or written.
 * - `no_published_baseline`: published path; the record has no `master_snapshot`. Nothing was locked or written.
 * - `runtime_changed`: published path; after the Autosave the runtime state differs from the baseline. The edit is saved;
 *   nothing is rolled back, published, deactivated or retried.
 * - `lease_still_present`: published path; the edit was saved and verified but the safe-edit status still shows a session
 *   after the release. The result is not returned.
 */
export type FlowUpdateErrorCode = "invalid_input" | "flow_not_found" | "flow_ambiguous" | "record_unreadable" | "flow_published"
    | "scope_unknown" | "scope_mismatch" | "definition_unreadable" | "definition_stale" | "capture_context_refused"
    | "lock_refused" | "patch_rejected" | "readback_mismatch" | "update_incomplete"
    | "not_writable" | "no_published_baseline" | "runtime_changed" | "lease_still_present";

/** Facts carried by a {@link FlowUpdateError}. */
export interface FlowUpdateErrorDetail {
    flowSysId?: string;
    /** For `update_incomplete` (and `patch_rejected`): the last completed stage. */
    stage?: FlowUpdateStage;
    /** The first read-back problem's component. */
    path?: string;
    /** Every read-back problem found. */
    problems?: FlowReadbackProblem[];
    /** What happened to the edit lock; default `not_acquired`. */
    lock?: FlowUpdateLockState;
    cause?: unknown;
}

const MESSAGES: Record<FlowUpdateErrorCode, string> = {
    invalid_input: "invalid input; nothing was sent",
    flow_not_found: "no flow matches the identifier",
    flow_ambiguous: "the identifier matches more than one flow; use the exact sys_id",
    record_unreadable: "the sys_hub_flow record could not be read",
    flow_published: "the flow is published or active; this engine edits drafts only",
    scope_unknown: "the flow has no usable transaction scope",
    scope_mismatch: "the definition was returned for another scope",
    definition_unreadable: "the flow definition could not be read",
    definition_stale: "the definition is stale relative to its record; no edit session or content write was attempted",
    capture_context_refused: "the update-set capture context could not be established; refused before any content write",
    lock_refused: "the Flow Designer edit lock could not be acquired; no content write was attempted",
    patch_rejected: "the instance rejected the patch; nothing was saved",
    readback_mismatch: "the definition read back after the patch differs from what was requested",
    update_incomplete: "the update did not complete",
    not_writable: "the flow definition does not report write access (security.can_write); no edit session, content write or Autosave was attempted",
    no_published_baseline: "the flow is published or active but has no master_snapshot; refusing to edit without a published-definition baseline",
    runtime_changed: "the flow was edited but its published runtime state changed. Do not republish, retry, unpublish or deactivate; " +
        "inspect the published snapshot, the version rows and the active/status pointers. No rollback, publish or execution was attempted",
    lease_still_present: "the update was saved but the Flow Designer edit session is still present after the release; " +
        "inspect and close it before further edits. No rollback or unpublish was attempted"
};

/** A flow update that was refused or did not complete. Policy refusals are never wrapped in it. */
export class FlowUpdateError extends Error {
    public readonly code: FlowUpdateErrorCode;
    public readonly flowSysId?: string;
    public readonly stage?: FlowUpdateStage;
    public readonly path?: string;
    public readonly problems?: FlowReadbackProblem[];
    public readonly lock: FlowUpdateLockState;

    /**
     * @param message Optional full message; by default the code's text, the flow, the stage and the
     *   cause's message. `update_incomplete` always says that changes may already be persisted.
     */
    public constructor(code: FlowUpdateErrorCode, detail: FlowUpdateErrorDetail = {}, message?: string) {
        super(message ?? FlowUpdateError._message(code, detail), detail.cause === undefined ? undefined : { cause: detail.cause });
        this.name = "FlowUpdateError";
        this.code = code;
        if (detail.flowSysId) this.flowSysId = detail.flowSysId;
        if (detail.stage) this.stage = detail.stage;
        if (detail.path) this.path = detail.path;
        if (detail.problems) this.problems = detail.problems;
        this.lock = detail.lock ?? "not_acquired";
    }

    private static _message(code: FlowUpdateErrorCode, detail: FlowUpdateErrorDetail): string {
        const flow = detail.flowSysId ? ` (flow ${detail.flowSysId})` : "";
        let text = `Flow update${flow}: ${code}: ${MESSAGES[code]}`;
        if (code === "update_incomplete") {
            text += `; last completed stage: ${detail.stage ?? "validated"}. Changes may already be persisted; inspect this exact ` +
                "flow before retrying. No retry, rollback, publish or execution was attempted";
        }
        if (detail.path) text += ` [${detail.path}]`;
        if (detail.cause !== undefined) text += `. ${errorText(detail.cause)}`;
        return text;
    }
}

/** Copy of an update error with the lock state set. */
function withLock(error: FlowUpdateError, lock: FlowUpdateLockState, extra = ""): FlowUpdateError {
    return new FlowUpdateError(error.code, {
        flowSysId: error.flowSysId, stage: error.stage, path: error.path, problems: error.problems, lock,
        cause: (error as Error & { cause?: unknown }).cause
    }, extra ? `${error.message} ${extra}` : error.message);
}

// ================================================================
// Small helpers
// ================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorText(error: unknown): string {
    if (error instanceof Error) return error.message;
    return typeof error === "string" ? error : JSON.stringify(error) ?? "unknown error";
}

/** A scalar or `{value}` cell as text. */
function text(value: unknown): string {
    if (isRecord(value)) {
        const inner = value["value"] ?? value["sys_id"] ?? value["display_value"];
        return inner === undefined || inner === null ? "" : text(inner);
    }
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return JSON.stringify(value) ?? "";
}

function records(value: unknown): Record<string, unknown>[] {
    return Array.isArray(value) ? (value as unknown[]).filter(isRecord) : [];
}

function firstList(definition: Record<string, unknown>, keys: readonly string[]): Record<string, unknown>[] {
    for (const key of keys) {
        if (Array.isArray(definition[key])) return records(definition[key]);
    }
    return [];
}

function uiIdOf(step: Record<string, unknown>): string {
    return text(step["uiUniqueIdentifier"]) || text(step["ui_unique_identifier"]);
}

function savedIdOf(step: Record<string, unknown>): string {
    return text(step["sysId"]) || text(step["id"]) || text(step["sys_id"]);
}

function inputsOf(step: Record<string, unknown>): Record<string, unknown>[] {
    return records(step["inputs"] ?? step["inputValues"]);
}

function clone<T>(value: T): T {
    return value === undefined || value === null ? value : JSON.parse(JSON.stringify(value)) as T;
}

const ACTION_KEYS = ["actionInstances", "actions"] as const;
const LOGIC_KEYS = ["flowLogicInstances", "flowLogics"] as const;
const SUBFLOW_KEYS = ["subFlowInstances", "subflows"] as const;

/** A raw definition in the normalized form the authoring read-back checks take. */
function readResultOf(definition: Record<string, unknown>): FlowDefinitionReadResult {
    return {
        success: true,
        definition,
        triggerInstances: firstList(definition, ["triggerInstances"]),
        actionInstances: firstList(definition, ACTION_KEYS),
        flowLogicInstances: firstList(definition, LOGIC_KEYS),
        subFlowInstances: firstList(definition, SUBFLOW_KEYS),
        flowVariables: firstList(definition, ["flowVariables"]),
        inputs: firstList(definition, ["inputs", "flowInputs"]),
        outputs: firstList(definition, ["outputs", "flowOutputs"]),
        stages: stageList(definition)
    };
}

interface Sections {
    triggerUpdates: FlowTriggerUpdate[];
    triggerInserts: unknown[];
    actionInserts: Array<Record<string, unknown> & { uiUniqueIdentifier: string }>;
    actionUpdates: Array<Record<string, unknown> & { uiUniqueIdentifier: string }>;
    actionDeletes: string[];
    logicInserts: Array<Record<string, unknown> & { uiUniqueIdentifier: string }>;
    logicUpdates: Array<Record<string, unknown> & { uiUniqueIdentifier: string }>;
    logicDeletes: string[];
    subflowInserts: Array<Record<string, unknown> & { uiUniqueIdentifier: string }>;
    subflowUpdates: Array<Record<string, unknown> & { uiUniqueIdentifier: string }>;
    subflowDeletes: string[];
    variableInserts: unknown[];
    inputInserts: Array<{ name: string }>;
    inputUpdates: unknown[];
    inputDeletes: string[];
    outputInserts: Array<{ name: string }>;
    outputUpdates: unknown[];
    outputDeletes: string[];
    labelCache: FlowLabelCacheEntry[];
    stageInserts: Array<Record<string, unknown>>;
    stageUpdates: FlowStageUpdate[];
}

function list<T>(value: unknown): T[] {
    return Array.isArray(value) ? (value as T[]) : [];
}

function sectionsOf(patch: FlowPatch): Sections {
    const p = (patch ?? {}) as FlowPatch;
    return {
        triggerUpdates: list(p.triggerInstances?.update),
        triggerInserts: list(p.triggerInstances?.insert),
        actionInserts: list(p.actions?.insert),
        actionUpdates: list(p.actions?.update),
        actionDeletes: list(p.actions?.delete),
        logicInserts: list(p.flowLogics?.insert),
        logicUpdates: list(p.flowLogics?.update),
        logicDeletes: list(p.flowLogics?.delete),
        subflowInserts: list(p.subflows?.insert),
        subflowUpdates: list(p.subflows?.update),
        subflowDeletes: list(p.subflows?.delete),
        variableInserts: list(p.flowVariables?.insert),
        inputInserts: list(p.inputs?.insert),
        inputUpdates: list(p.inputs?.update),
        inputDeletes: list(p.inputs?.delete),
        outputInserts: list(p.outputs?.insert),
        outputUpdates: list(p.outputs?.update),
        outputDeletes: list(p.outputs?.delete),
        labelCache: [...list<FlowLabelCacheEntry>(p.labelCache?.insert), ...list<FlowLabelCacheEntry>(p.labelCache?.update)],
        stageInserts: list(p.stages?.insert),
        stageUpdates: list(p.stages?.update)
    };
}

/** True when no section of the patch holds an entry (shape problems are left to the document builder). */
function isEmptyPatch(patch: FlowPatch): boolean {
    for (const [key, section] of Object.entries(patch ?? {})) {
        if (key === "flowId" || section === undefined || section === null) continue;
        if (!isRecord(section)) return false;
        for (const value of Object.values(section)) {
            if (!Array.isArray(value) || value.length > 0) return false;
        }
    }
    return true;
}

function toChangeSet(changes: FlowChangeSet | FlowPatch): FlowChangeSet {
    if (isRecord(changes) && "patch" in changes && isRecord((changes as FlowChangeSet).patch)) {
        return changes as FlowChangeSet;
    }
    return { patch: changes as FlowPatch };
}

function suppliedInputMap(changes: FlowChangeSet): Map<string, Set<string>> | undefined {
    const supplied = changes.subflowSuppliedInputs;
    if (!isRecord(supplied)) return undefined;
    const map = new Map<string, Set<string>>();
    for (const [uiId, names] of Object.entries(supplied)) {
        if (Array.isArray(names)) map.set(uiId, new Set(names.map(String)));
    }
    return map;
}

// ================================================================
// Read-back verification (pure)
// ================================================================

class Problems {
    public readonly list: FlowReadbackProblem[] = [];

    public add(path: string, message: string): void {
        this.list.push({ path, message });
    }

    /** Messages from an authoring check; `pathFor` names the component of each. */
    public addAll(messages: string[], pathFor: (message: string) => string): void {
        for (const message of messages) this.add(pathFor(message), message);
    }
}

/** Keys of two objects whose values differ (deep, key-order insensitive). */
function differingKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].filter(key => !isDeepStrictEqual(before[key], after[key])).sort();
}

/**
 * Inputs compared by name: masked when changed (value and display value checked elsewhere), attributes as
 * a sorted set. Reports the count, missing and unexpected names, and each differing input. When nothing in
 * the step changed (`changed` empty), the input order must also be unchanged: only a changed step's inputs
 * may come back reordered.
 */
function compareInputs(
    problems: Problems,
    path: string,
    before: Record<string, unknown>[],
    after: Record<string, unknown>[],
    changed: Set<string>,
    prepareChanged: (input: Record<string, unknown>) => Record<string, unknown> = maskInputValues
): void {
    const prepare = (input: Record<string, unknown>): Record<string, unknown> =>
        withComparableAttributes(changed.has(text(input["name"])) ? prepareChanged(input) : input);
    const beforeSorted = sortInputsByName(before).map(prepare);
    const afterSorted = sortInputsByName(after).map(prepare);
    if (!changed.size) {
        const names = (inputs: Record<string, unknown>[]): string[] => records(inputs).map(input => text(input["name"]));
        if (!isDeepStrictEqual(names(before), names(after)) && beforeSorted.length === afterSorted.length) {
            problems.add(`${path}.inputs`, `${path} inputs read back in another order, although the patch did not change the step.`);
        }
    }
    if (beforeSorted.length !== afterSorted.length) {
        problems.add(`${path}.inputs`, `${path} has ${afterSorted.length} inputs after the patch, ${beforeSorted.length} before.`);
    }
    const afterByName = new Map<string, Record<string, unknown>[]>();
    for (const input of afterSorted) {
        const name = text(input["name"]);
        afterByName.set(name, [...(afterByName.get(name) ?? []), input]);
    }
    const seen = new Set<string>();
    for (const input of beforeSorted) {
        const name = text(input["name"]);
        seen.add(name);
        const matches = afterByName.get(name) ?? [];
        if (matches.length !== 1) {
            problems.add(`${path}.inputs.${name}`, `${path} input ${name} reads back ${matches.length} times, expected once.`);
            continue;
        }
        if (!isDeepStrictEqual(input, matches[0])) {
            const keys = differingKeys(input, matches[0]);
            problems.add(`${path}.inputs.${name}`, `${path} input ${name} changed in ${keys.join(", ") || "its content"}, which the patch did not set.`);
        }
    }
    for (const name of afterByName.keys()) {
        if (!seen.has(name)) problems.add(`${path}.inputs.${name}`, `${path} gained input ${name}, which the patch did not add.`);
    }
}

function stepPath(kind: FlowStepKind, uiId: string): string {
    return `${kind === "action" ? "actions" : kind === "subflow" ? "subflows" : "flowLogics"}[${uiId}]`;
}

/** Requested content of inserted and updated steps, one step at a time so each problem has a path. */
function verifyRequested(
    problems: Problems,
    after: FlowDefinitionReadResult,
    steps: Array<Record<string, unknown>>,
    kind: FlowStepKind,
    changedInputs?: Map<string, Set<string>>
): void {
    for (const step of steps) {
        const uiId = text(step["uiUniqueIdentifier"]);
        const path = stepPath(kind, uiId);
        problems.addAll(verifyStepReadback(after, [step], kind, changedInputs ? { changedInputs } : {}), message => {
            const input = /: input (\S+) /.exec(message);
            return input ? `${path}.inputs.${input[1]}` : path;
        });
    }
}

/** Mask the changed action inputs, keyed by identity instead of array position. */
function verifyActionsPreserved(problems: Problems, before: FlowDefinitionReadResult, after: FlowDefinitionReadResult, s: Sections): void {
    const inserted = new Set(s.actionInserts.map(step => step.uiUniqueIdentifier));
    const deleted = new Set(s.actionDeletes);
    const updates = new Map(s.actionUpdates.map(update => [update.uiUniqueIdentifier, update]));
    const survivors = (before.actionInstances ?? []).filter(step => !deleted.has(uiIdOf(step)) && !deleted.has(savedIdOf(step)));
    const remaining = new Map<string, Record<string, unknown>>();
    for (const step of after.actionInstances ?? []) {
        if (!inserted.has(uiIdOf(step))) remaining.set(uiIdOf(step), step);
    }
    for (const step of survivors) {
        const uiId = uiIdOf(step);
        const path = `actions[${uiId}]`;
        const readBack = remaining.get(uiId);
        remaining.delete(uiId);
        if (!readBack) {
            problems.add(path, `Action ${uiId} is missing after the patch${updates.has(uiId) ? "" : ", which did not delete it"}.`);
            continue;
        }
        const update = updates.get(uiId);
        const changed = new Set(list<{ name: string }>(update?.["inputs"]).map(input => text(input.name)));
        const mask = (source: Record<string, unknown>): Record<string, unknown> => {
            const copy = clone(source);
            delete copy["inputs"];
            delete copy["inputValues"];
            if (update && (update["parent"] !== undefined || update["parentUiId"] !== undefined)) {
                delete copy["parent"];
                delete copy["parentUiId"];
            }
            if (update && update["order"] !== undefined) delete copy["order"];
            // A changed condition also changes the predicates the instance parses from it.
            const conditionChanged = inputsOf(source).some(input => changed.has(text(input["name"]))
                && text(isRecord(input["parameter"]) ? input["parameter"]["type"] : input["type"]) === "conditions");
            if (conditionChanged) copy["metadata"] = withoutQueryParse(copy["metadata"]);
            return copy;
        };
        const beforeFields = mask(step);
        const afterFields = mask(readBack);
        if (!isDeepStrictEqual(beforeFields, afterFields)) {
            problems.add(path, `Action ${uiId} changed in ${differingKeys(beforeFields, afterFields).join(", ")}, which the patch did not set.`);
        }
        compareInputs(problems, path, inputsOf(step), inputsOf(readBack), changed);
    }
    for (const uiId of remaining.keys()) {
        problems.add(`actions[${uiId}]`, `Action ${uiId} appeared after the patch, which did not insert it.`);
    }
}

/** Untouched subflow steps stay identical; deleted ones are gone. */
function verifySubflowsPreserved(problems: Problems, before: FlowDefinitionReadResult, after: FlowDefinitionReadResult, s: Sections): void {
    const touched = new Set([...s.subflowInserts, ...s.subflowUpdates].map(step => step.uiUniqueIdentifier));
    const deleted = new Set(s.subflowDeletes);
    const afterByUi = new Map((after.subFlowInstances ?? []).map(step => [uiIdOf(step), step]));
    for (const step of before.subFlowInstances ?? []) {
        const uiId = uiIdOf(step);
        const isDeleted = deleted.has(uiId) || deleted.has(savedIdOf(step));
        const readBack = afterByUi.get(uiId);
        if (isDeleted) {
            if (readBack) problems.add(`subflows[${uiId}]`, `Subflow step ${uiId} is still present after its delete.`);
            continue;
        }
        if (touched.has(uiId)) continue;
        if (!readBack || !isDeepStrictEqual(step, readBack)) {
            problems.add(`subflows[${uiId}]`, `Subflow step ${uiId} changed, which the patch did not touch.`);
        }
    }
}

/** Trigger preservation for the one updated trigger. */
function verifyTriggerUpdate(problems: Problems, before: FlowDefinitionReadResult, after: FlowDefinitionReadResult, update: FlowTriggerUpdate): void {
    const path = `triggerInstances[${update.id}]`;
    const beforeTrigger = (before.triggerInstances ?? []).find(trigger => ["sysId", "sys_id", "id", "triggerId"].some(key => text(trigger[key]) === update.id));
    const afterTriggers = after.triggerInstances ?? [];
    const afterTrigger = afterTriggers.find(trigger => ["sysId", "sys_id", "id", "triggerId"].some(key => text(trigger[key]) === update.id));
    if (!beforeTrigger) {
        problems.add(path, `The updated trigger ${update.id} is not in the definition read before the patch.`);
        return;
    }
    if (!afterTrigger || afterTriggers.length !== (before.triggerInstances ?? []).length) {
        problems.add(path, `The updated trigger ${update.id} was not read back after the patch, or the trigger count changed.`);
        return;
    }
    const others = (trigger: Record<string, unknown>): Record<string, unknown> => {
        const copy = { ...trigger };
        delete copy["inputs"];
        delete copy["inputValues"];
        delete copy["metadata"];
        return copy;
    };
    if (!isDeepStrictEqual(others(beforeTrigger), others(afterTrigger))) {
        problems.add(path, `The trigger changed in ${differingKeys(others(beforeTrigger), others(afterTrigger)).join(", ")}, which the patch did not set.`);
    }
    const requested = new Set(update.inputs.map(input => input.name));
    compareInputs(problems, path, inputsOf(beforeTrigger), inputsOf(afterTrigger), requested, input => {
        const masked = maskInputValues(input);
        delete masked["displayField"];
        return dropBlankTypeLabel(masked);
    });
    for (const input of update.inputs) {
        const saved = inputsOf(afterTrigger).find(entry => entry["name"] === input.name);
        if (!saved || text(inputRawValue(saved)) !== text(inputRawValue(input))) {
            problems.add(`${path}.inputs.${input.name}`,
                `Trigger input ${input.name} reads back as ${JSON.stringify(saved ? inputRawValue(saved) : null)}, requested ${JSON.stringify(inputRawValue(input))}.`);
        }
    }
    const condition = update.inputs.find(input => input.name === "condition");
    if (condition) {
        const value = text(inputRawValue(condition));
        let matches: boolean;
        try {
            matches = predicateMetadataMatches(afterTrigger["metadata"], value);
        } catch {
            matches = false;
        }
        if (!matches) {
            problems.add(`${path}.metadata`, "The trigger's predicate metadata does not hold the requested field, operator and term.");
        }
        if (!isDeepStrictEqual(stripPredicateMetadata(beforeTrigger["metadata"]), stripPredicateMetadata(afterTrigger["metadata"]))) {
            problems.add(`${path}.metadata`, "The trigger metadata changed outside its predicates.");
        }
    } else if (!isDeepStrictEqual(parseLoose(beforeTrigger["metadata"]), parseLoose(afterTrigger["metadata"]))) {
        problems.add(`${path}.metadata`, "The trigger metadata changed although its condition was not.");
    }
}

/** Metadata as a parsed value (text parsed, empty as `{}`), nothing removed. */
function parseLoose(metadata: unknown): unknown {
    if (typeof metadata === "string") {
        if (!metadata.trim()) return {};
        try {
            return JSON.parse(metadata) as unknown;
        } catch {
            return metadata;
        }
    }
    return metadata === undefined || metadata === null ? {} : metadata;
}

function verifyStages(problems: Problems, before: FlowDefinitionReadResult, after: FlowDefinitionReadResult, s: Sections, rawBefore: Record<string, unknown>, rawAfter: Record<string, unknown>): void {
    if (!s.stageInserts.length && !s.stageUpdates.length) {
        if (!isDeepStrictEqual(rawBefore["stages"], rawAfter["stages"])) problems.add("stages (omitted)", "The stages changed, which the patch did not touch.");
        return;
    }
    const requested = new Set([...s.stageInserts.map(stage => text(stage["stageId"])), ...s.stageUpdates.map(stage => stage.stageId)]);
    const untouched = (stages: Record<string, unknown>[] | undefined): Record<string, unknown>[] =>
        (stages ?? []).filter(stage => !requested.has(text(stage["stageId"]) || text(stage["stage_id"])));
    if (!isDeepStrictEqual(untouched(before.stages), untouched(after.stages))) {
        problems.add("stages (omitted)", "A stage the patch did not name changed.");
    }
    problems.addAll(verifyStagesPlaced(after, s.stageInserts as never), () => "stages (inserted)");
    for (const update of s.stageUpdates) {
        const saved = (after.stages ?? []).find(stage => (text(stage["stageId"]) || text(stage["stage_id"])) === update.stageId);
        const path = `stages[${update.stageId}]`;
        if (!saved) {
            problems.add(path, `Stage ${update.stageId} was not read back after its update.`);
            continue;
        }
        for (const key of ["label", "value", "order"] as const) {
            if (update[key] !== undefined && text(saved[key]) !== String(update[key])) {
                problems.add(path, `Stage ${update.stageId} ${key} reads back as ${JSON.stringify(text(saved[key]))}, requested ${JSON.stringify(String(update[key]))}.`);
            }
        }
        if (update.componentIndexes !== undefined) {
            const savedIndexes = list<unknown>(saved["componentIndexes"]).map(text).sort();
            const sent = update.componentIndexes.map(String).sort();
            if (!isDeepStrictEqual(savedIndexes, sent)) {
                problems.add(path, `Stage ${update.stageId} is placed on [${savedIndexes.join(", ")}], requested [${sent.join(", ")}].`);
            }
        }
    }
}

/**
 * Check a definition read back after an update patch against the definition read before it and the
 * change set. Pure; sends nothing. Throws {@link FlowUpdateError} `readback_mismatch` with every problem in
 * `problems` and the first one's component in `path`; returns normally when verified.
 *
 * The four groups:
 *
 * 1. Inserted identity: each inserted action, logic block and subflow step is acknowledged once in
 *    `response` and saved once under its `uiUniqueIdentifier` with the acknowledged sys_id
 *    (`verifyInsertedIdentities`); inserted flow variables, subflow inputs and outputs are present,
 *    deleted subflow inputs and outputs are absent.
 * 2. Requested content: each inserted or updated step reads back as requested (`verifyStepReadback`:
 *    `order`, `parent`, `parentUiId`, `connectedTo`, `definitionId`, `actionTypeSysId`, `subflowSysId`,
 *    and each requested input by raw value); the updated trigger's requested inputs by raw value; a
 *    changed trigger `condition` must appear in the derived predicate metadata (field, operator, and
 *    `value` before `term`); stage inserts and updates as sent.
 * 3. Preservation: every section the patch does not touch (`triggerInstances`, `subFlowInstances`,
 *    `inputs`/`flowInputs`, `outputs`/`flowOutputs`, `flowVariables`, `flowLogicInstances`, `stages`) is
 *    deep-equal to the definition before. Actions are compared by identity, after removing inserted and
 *    deleted ones and masking only the changed inputs' values, a changed `order` and a changed `parent`;
 *    logic blocks likewise (`verifyLogicPreserved`); an updated trigger keeps its input count, every
 *    input it was not asked to change, and all its other fields.
 * 4. Data pills: every label-cache entry inserted or updated reads back with a non-empty label.
 *
 * Tolerances, each limited to the one field it names (see the helpers in `FlowReadback`): inputs are
 * compared by name in any order (`sortInputsByName`); a changed input's display value is never compared
 * (`maskInputValues`, raw value instead); `parameter.attributes` is compared as a sorted `key=value` set
 * (`withComparableAttributes`); for an action whose `conditions` input changed, `metadata.query_parse` is
 * ignored (`withoutQueryParse`); for a trigger whose `condition` changed, only metadata `predicates` may
 * differ (`stripPredicateMetadata`); for a changed trigger input, a `parameter.type_label` of `''` where
 * none was before is accepted (`dropBlankTypeLabel`) and `displayField` is not compared; a subflow step
 * compares only the inputs named in `subflowSuppliedInputs`, and never `parameter.id`.
 *
 * @param before The definition (`result.data`) read before the patch
 * @param after The definition read after the patch
 * @param changes The change set that was sent (or its bare patch)
 * @param response The GraphQL body the patch was answered with (for acknowledged insert identities)
 */
export function verifyFlowReadback(
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    changes: FlowChangeSet | FlowPatch,
    response: unknown
): void {
    const changeSet = toChangeSet(changes);
    const flowSysId = isFlowSysId(changeSet.patch?.flowId) ? changeSet.patch.flowId : undefined;
    if (!isRecord(before) || !isRecord(after)) {
        throw new FlowUpdateError("readback_mismatch", { flowSysId, path: "definition", problems: [{ path: "definition", message: "A definition is missing." }] });
    }
    const s = sectionsOf(changeSet.patch);
    const beforeRead = readResultOf(before);
    const afterRead = readResultOf(after);
    const problems = new Problems();
    const patchResult: FlowPatchResult = { success: true, outcome: "saved", inserted: extractInsertedIdentities(response) };

    // 1. Inserted identity
    const identity = (kind: FlowStepKind, inserts: Array<{ uiUniqueIdentifier: string }>): void =>
        problems.addAll(verifyInsertedIdentities(patchResult, afterRead, inserts, kind), message => {
            const uiId = inserts.find(insert => message.includes(insert.uiUniqueIdentifier))?.uiUniqueIdentifier ?? "";
            return `${stepPath(kind, uiId)} (inserted)`;
        });
    identity("action", s.actionInserts);
    identity("logic", s.logicInserts);
    identity("subflow", s.subflowInserts);
    problems.addAll(verifyFlowVariablesReadback(afterRead, s.variableInserts as never), () => "flowVariables (inserted)");
    problems.addAll(verifySubflowIOReadback(afterRead, s.inputInserts, s.outputInserts), message =>
        message.startsWith("Subflow output") ? "outputs (inserted)" : "inputs (inserted)");
    for (const [kind, deletes, saved] of [["inputs", s.inputDeletes, afterRead.inputs], ["outputs", s.outputDeletes, afterRead.outputs]] as const) {
        for (const id of deletes) {
            if ((saved ?? []).some(entry => text(entry["id"]) === id || text(entry["sysId"]) === id)) {
                problems.add(`${kind}[${id}]`, `Subflow ${kind === "inputs" ? "input" : "output"} ${id} is still present after its delete.`);
            }
        }
    }

    // 2. Requested content
    verifyRequested(problems, afterRead, [...s.actionInserts, ...s.actionUpdates], "action");
    verifyRequested(problems, afterRead, [...s.logicInserts, ...s.logicUpdates], "logic");
    verifyRequested(problems, afterRead, [...s.subflowInserts, ...s.subflowUpdates], "subflow", suppliedInputMap(changeSet));

    // 3. Preservation
    const untouched: Array<[string, readonly string[], boolean]> = [
        ["subFlowInstances", ["subFlowInstances", "subflows"], !s.subflowInserts.length && !s.subflowUpdates.length && !s.subflowDeletes.length],
        ["inputs", ["inputs", "flowInputs"], !s.inputInserts.length && !s.inputUpdates.length && !s.inputDeletes.length],
        ["outputs", ["outputs", "flowOutputs"], !s.outputInserts.length && !s.outputUpdates.length && !s.outputDeletes.length],
        ["flowVariables", ["flowVariables"], !s.variableInserts.length],
        ["flowLogicInstances", ["flowLogicInstances", "flowLogics"], !s.logicInserts.length && !s.logicUpdates.length && !s.logicDeletes.length],
        ["triggerInstances", ["triggerInstances"], !s.triggerUpdates.length && !s.triggerInserts.length]
    ];
    for (const [name, keys, check] of untouched) {
        if (check && keys.some(key => !isDeepStrictEqual(before[key], after[key]))) {
            problems.add(`${name} (omitted)`, `${name} changed, which the patch did not touch.`);
        }
    }
    if (s.subflowInserts.length || s.subflowUpdates.length || s.subflowDeletes.length) {
        verifySubflowsPreserved(problems, beforeRead, afterRead, s);
    }
    problems.addAll(verifyLogicPreserved(beforeRead, afterRead, s.logicInserts, s.logicUpdates as never, s.logicDeletes), () => "flowLogicInstances");
    verifyActionsPreserved(problems, beforeRead, afterRead, s);
    for (const update of s.triggerUpdates) verifyTriggerUpdate(problems, beforeRead, afterRead, update);
    verifyStages(problems, beforeRead, afterRead, s, before, after);

    // 4. Data pills
    if (s.labelCache.length) {
        const saved = readLabelCache(after);
        for (const entry of s.labelCache) {
            const match = saved.find(candidate => candidate.name === entry.name);
            if (!match) problems.add(`labelCache[${entry.name}]`, `Data pill ${entry.name} is not in the label cache; the reference would render blank.`);
            else if (!match.label) problems.add(`labelCache[${entry.name}]`, `Data pill ${entry.name} was saved without a label; the reference would render blank.`);
        }
    }

    if (problems.list.length) {
        const first = problems.list[0];
        throw new FlowUpdateError("readback_mismatch", { flowSysId, path: first.path, problems: problems.list },
            `Flow update${flowSysId ? ` (flow ${flowSysId})` : ""}: readback_mismatch [${first.path}]: ` +
            problems.list.map(problem => problem.message).join(" "));
    }
}

// ================================================================
// Change-set checks before anything is sent (pure)
// ================================================================

function stepsOf(definition: Record<string, unknown>, kind: FlowStepKind): Record<string, unknown>[] {
    return firstList(definition, kind === "action" ? ACTION_KEYS : kind === "subflow" ? SUBFLOW_KEYS : LOGIC_KEYS);
}

/** Problems that make the change set impossible to apply in place to `before`; empty when it can be sent. */
function changeSetProblems(before: Record<string, unknown>, changes: FlowChangeSet): string[] {
    const problems: string[] = [];
    const s = sectionsOf(changes.patch);
    const saved: Record<FlowStepKind, Record<string, unknown>[]> = {
        action: stepsOf(before, "action"), logic: stepsOf(before, "logic"), subflow: stepsOf(before, "subflow")
    };
    const allUiIds = new Set([...saved.action, ...saved.logic, ...saved.subflow].map(uiIdOf).filter(Boolean));
    const check = (kind: FlowStepKind, inserts: Array<{ uiUniqueIdentifier: string }>, updates: Array<Record<string, unknown> & { uiUniqueIdentifier: string }>, deletes: string[]): void => {
        for (const insert of inserts) {
            if (allUiIds.has(insert.uiUniqueIdentifier)) problems.push(`The ${kind} insert ${insert.uiUniqueIdentifier} reuses an identity the flow already has.`);
        }
        for (const update of updates) {
            const step = saved[kind].find(entry => uiIdOf(entry) === update.uiUniqueIdentifier);
            if (!step) {
                problems.push(`The ${kind} update ${update.uiUniqueIdentifier} names no saved ${kind} step.`);
                continue;
            }
            if (kind === "subflow" && update["id"] !== undefined && text(update["id"]) !== savedIdOf(step)) {
                problems.push(`The subflow update ${update.uiUniqueIdentifier} carries id ${text(update["id"])}, not the saved ${savedIdOf(step)}.`);
            }
            if (kind !== "subflow") {
                const names = new Set(inputsOf(step).map(input => text(input["name"])));
                for (const input of list<{ name: string }>(update["inputs"])) {
                    if (!names.has(text(input?.name))) problems.push(`The ${kind} update ${update.uiUniqueIdentifier} sets input "${text(input?.name)}", which the saved step does not have; refusing to add an input.`);
                }
            }
        }
        for (const id of deletes) {
            if (!saved[kind].some(step => savedIdOf(step) === id || uiIdOf(step) === id)) problems.push(`The ${kind} delete ${id} names no saved ${kind} step.`);
        }
    };
    check("action", s.actionInserts, s.actionUpdates, s.actionDeletes);
    check("logic", s.logicInserts, s.logicUpdates, s.logicDeletes);
    check("subflow", s.subflowInserts, s.subflowUpdates, s.subflowDeletes);

    const triggers = firstList(before, ["triggerInstances"]);
    if (s.triggerInserts.length) problems.push("A trigger insert would replace the saved trigger; an update edits the saved trigger in place.");
    for (const update of s.triggerUpdates) {
        const trigger = triggers.length === 1 ? triggers[0] : undefined;
        if (!trigger || !["sysId", "sys_id", "id", "triggerId"].some(key => text(trigger[key]) === update.id)) {
            problems.push(`The trigger update ${text(update.id)} is not the flow's one saved trigger.`);
            continue;
        }
        const names = new Set(inputsOf(trigger).map(input => text(input["name"])));
        for (const input of list<{ name: string }>(update.inputs)) {
            if (!names.has(text(input?.name))) problems.push(`Trigger input "${text(input?.name)}" is not part of the saved trigger.`);
        }
        const condition = list<{ name: string }>(update.inputs).find(input => input?.name === "condition");
        if (condition) {
            try {
                parseSimpleCondition(text(inputRawValue(condition)));
            } catch (error) {
                problems.push(`${errorText(error)} Its derived predicate could not be verified after the write.`);
            }
        }
    }

    const savedStages = new Set(stageList(before).map(stage => text(stage["stageId"]) || text(stage["stage_id"])));
    for (const stage of s.stageInserts) {
        if (savedStages.has(text(stage["stageId"]))) problems.push(`The stage insert ${text(stage["stageId"])} reuses a saved stageId.`);
    }
    for (const stage of s.stageUpdates) {
        if (!savedStages.has(stage.stageId)) problems.push(`The stage update ${stage.stageId} names no saved stage.`);
    }

    // The whole-plan check (validateFinalStepPlan) when the step structure changes.
    const structural = s.actionInserts.length + s.logicInserts.length + s.subflowInserts.length + s.actionDeletes.length
        + s.logicDeletes.length + s.subflowDeletes.length > 0
        || [...s.actionUpdates, ...s.logicUpdates, ...s.subflowUpdates]
            .some(update => update["order"] !== undefined || update["parent"] !== undefined || update["parentUiId"] !== undefined);
    if (!problems.length && structural) {
        const entries: FlowStepPlanEntry[] = [];
        const add = (kind: FlowStepKind, steps: Record<string, unknown>[], updates: Array<Record<string, unknown> & { uiUniqueIdentifier: string }>, deletes: string[], inserts: Record<string, unknown>[]): void => {
            for (const step of steps) {
                if (deletes.includes(savedIdOf(step)) || deletes.includes(uiIdOf(step))) continue;
                const merged = { ...step, ...(updates.find(update => update.uiUniqueIdentifier === uiIdOf(step)) ?? {}) };
                entries.push(planEntry(kind, merged));
            }
            for (const insert of inserts) entries.push(planEntry(kind, insert));
        };
        add("action", saved.action, s.actionUpdates, s.actionDeletes, s.actionInserts);
        add("logic", saved.logic, s.logicUpdates, s.logicDeletes, s.logicInserts);
        add("subflow", saved.subflow, s.subflowUpdates, s.subflowDeletes, s.subflowInserts);
        try {
            validateStepPlan(entries);
        } catch (error) {
            problems.push(errorText(error));
        }
    }
    return problems;
}

function planEntry(kind: FlowStepKind, step: Record<string, unknown>): FlowStepPlanEntry {
    const entry: FlowStepPlanEntry = { kind, order: text(step["order"]), uiUniqueIdentifier: uiIdOf(step) };
    const parent = text(step["parent"]);
    const parentUiId = text(step["parentUiId"]);
    if (parent) entry.parent = parent;
    if (parentUiId) entry.parentUiId = parentUiId;
    if (kind === "logic") {
        entry.definitionId = text(step["definitionId"]);
        const connectedTo = text(step["connectedTo"]);
        if (connectedTo) entry.connectedTo = connectedTo;
    }
    return entry;
}

// ================================================================
// Published runtime state (NSE-129)
// ================================================================

const RUNTIME_RECORD_FIELDS = "sys_id,active,status,master_snapshot,latest_snapshot,version_record";
const RUNTIME_VERSION_LIMIT = 50;
const AUTOSAVE_TYPE = "Autosave";

interface RuntimeReaders {
    instance: ServiceNowInstance;
    authoring: Pick<FlowAuthoringManager, "readFlowDefinition">;
    versions: Pick<FlowVersions, "list">;
}

async function readRuntime(readers: RuntimeReaders, target: FlowUpdateTarget): Promise<FlowRuntimeState> {
    if (!isRecord(target) || !isFlowSysId(target.sysId) || !isFlowTransactionScope(target.scope)) {
        throw new FlowUpdateError("invalid_input", {}, "Flow runtime: invalid_input: the target must be a resolved FlowUpdateTarget (resolveTarget). Nothing was sent.");
    }
    const flowSysId = target.sysId;
    const snapshotSysId = target.masterSnapshot ?? "";
    if (!isFlowSysId(snapshotSysId)) {
        throw new FlowUpdateError("no_published_baseline", { flowSysId });
    }

    // 1. The record pointers.
    let response: IHttpResponse<unknown>;
    try {
        response = await new TableAPIRequest(readers.instance).get<unknown>(FLOW_TABLE, {
            sysparm_query: `sys_id=${flowSysId}`,
            sysparm_limit: "1",
            sysparm_display_value: "all",
            sysparm_fields: RUNTIME_RECORD_FIELDS,
            sysparm_exclude_reference_link: "true"
        }, true);
    } catch (error) {
        if (isPolicyRefusal(error)) throw error;
        throw new FlowUpdateError("record_unreadable", { flowSysId, cause: error },
            `Flow runtime (flow ${flowSysId}): record_unreadable: the sys_hub_flow read failed: ${summarizeRequestError(error)}; cannot verify the published state.`);
    }
    const body = isRecord(response?.bodyObject) ? response.bodyObject : isRecord(response?.data) ? response.data : undefined;
    const rows: unknown = body?.["result"];
    const row: Record<string, unknown> | undefined = Array.isArray(rows) && rows.length === 1 && isRecord(rows[0]) ? rows[0] : undefined;
    if (!response || response.status !== 200 || !row || text(row["sys_id"]) !== flowSysId) {
        throw new FlowUpdateError("record_unreadable", { flowSysId },
            `Flow runtime (flow ${flowSysId}): record_unreadable: the sys_hub_flow read did not return exactly this one row; cannot verify the published state.`);
    }
    const record = {
        active: text(row["active"]),
        status: text(row["status"]),
        masterSnapshot: text(row["master_snapshot"]),
        latestSnapshot: text(row["latest_snapshot"]),
        versionRecord: text(row["version_record"])
    };

    // 2. The published definition, through the snapshot id the target was resolved with.
    let read: FlowDefinitionReadResult;
    try {
        read = await readers.authoring.readFlowDefinition(snapshotSysId, target.scope);
    } catch (error) {
        if (isPolicyRefusal(error)) throw error;
        throw new FlowUpdateError("definition_unreadable", { flowSysId, cause: error });
    }
    if (!read?.success || !isRecord(read.definition)) {
        throw new FlowUpdateError("definition_unreadable", { flowSysId, cause: new Error(read?.errorMessage ?? "no definition") },
            `Flow runtime (flow ${flowSysId}): definition_unreadable: published snapshot ${snapshotSysId} was unreadable; ` +
            `refusing to compare the published runtime state. ${read?.errorMessage ?? ""}`.trim());
    }
    const sha256 = createHash("sha256").update(JSON.stringify(read.definition)).digest("hex");

    // 3. The version rows other than Autosave.
    let versions: FlowVersionRecord[];
    try {
        versions = await readers.versions.list(flowSysId, { limit: RUNTIME_VERSION_LIMIT, excludeTypes: [AUTOSAVE_TYPE] });
    } catch (error) {
        if (isPolicyRefusal(error)) throw error;
        throw new FlowUpdateError("record_unreadable", { flowSysId, cause: error },
            `Flow runtime (flow ${flowSysId}): record_unreadable: the sys_hub_flow_version read failed: ${errorText(error)}`);
    }
    const versionRows = versions
        .filter(version => version.type !== AUTOSAVE_TYPE)
        .map(version => ({ sysId: version.sysId, type: version.type, createdOn: version.createdOn }))
        .sort((left, right) => left.sysId.localeCompare(right.sysId));

    return { record, publishedDefinition: { snapshotSysId, sha256 }, versionRows };
}

/**
 * Read a published flow's runtime state. Read only.
 *
 * Sends, in order:
 * 1. `GET /api/now/table/sys_hub_flow` with `sysparm_query=sys_id=<flow>`, `sysparm_limit=1`,
 *    `sysparm_display_value=all`, fields `sys_id,active,status,master_snapshot,latest_snapshot,version_record`;
 *    exactly that one row must come back (raw values are kept);
 * 2. `GET /api/now/processflow/flow/<target.masterSnapshot>?sysparm_transaction_scope=<scope>` (the published
 *    definition), reduced to a SHA-256 of `JSON.stringify` of the definition as returned (not canonicalised, so
 *    a reordering by the server is also reported);
 * 3. `GET /api/now/table/sys_hub_flow_version` with `flow=<flow>^ORDERBYDESCsys_updated_on`, limit 50
 *    (`FlowVersions.list`), keeping rows whose type is not `Autosave`, sorted by sys_id.
 *
 * The snapshot read uses the target's `masterSnapshot` as resolved, so a moved pointer shows in `record`.
 *
 * @throws FlowUpdateError `invalid_input` (not a resolved target), `no_published_baseline` (no `masterSnapshot`;
 *   nothing sent), `record_unreadable` (flow or version read), `definition_unreadable` (snapshot read); a policy
 *   refusal unchanged.
 */
export async function readFlowRuntimeState(instance: ServiceNowInstance, target: FlowUpdateTarget): Promise<FlowRuntimeState> {
    return readRuntime({ instance, authoring: new FlowAuthoringManager(instance), versions: new FlowVersions(instance) }, target);
}

/**
 * Compare two runtime states of a published flow. Pure.
 *
 * Hard differences: `active`, `master_snapshot`, `latest_snapshot`, the published definition (snapshot id and digest)
 * as `published_definition`, and the non-Autosave version rows as `version_rows`. Accepted and reported as design-time
 * changes, only in this exact shape: `status` moving from `published` to `draft` (platform checkout: the published flow
 * now has a draft working copy), and `version_record` moving to exactly `autosaveSysId`. Any other status or
 * `version_record` move is a hard difference.
 *
 * @param autosaveSysId The Autosave row this edit created; empty accepts no `version_record` move
 */
export function compareFlowRuntime(before: FlowRuntimeState, after: FlowRuntimeState, autosaveSysId: string): FlowRuntimeComparison {
    const differences: FlowRuntimeComparison["differences"] = [];
    const designTimeChanges: FlowRuntimeComparison["designTimeChanges"] = [];
    const pointers: Array<[string, "active" | "masterSnapshot" | "latestSnapshot"]> = [
        ["active", "active"], ["master_snapshot", "masterSnapshot"], ["latest_snapshot", "latestSnapshot"]
    ];
    for (const [field, key] of pointers) {
        if (before.record[key] !== after.record[key]) differences.push({ field, before: before.record[key], after: after.record[key] });
    }
    if (before.record.status !== after.record.status) {
        const entry = { field: "status" as const, before: before.record.status, after: after.record.status };
        if (before.record.status === "published" && after.record.status === "draft") {
            designTimeChanges.push({ ...entry, reason: "platform checkout: the published flow now has a draft working copy; the published snapshot still runs" });
        } else {
            differences.push(entry);
        }
    }
    if (before.record.versionRecord !== after.record.versionRecord) {
        const entry = { field: "version_record" as const, before: before.record.versionRecord, after: after.record.versionRecord };
        if (autosaveSysId && after.record.versionRecord === autosaveSysId) {
            designTimeChanges.push({ ...entry, reason: "pointer moved to this edit's Autosave version" });
        } else {
            differences.push(entry);
        }
    }
    if (!isDeepStrictEqual(before.publishedDefinition, after.publishedDefinition)) {
        differences.push({ field: "published_definition", before: before.publishedDefinition, after: after.publishedDefinition });
    }
    if (!isDeepStrictEqual(before.versionRows, after.versionRows)) {
        differences.push({ field: "version_rows", before: before.versionRows, after: after.versionRows });
    }
    return { differences, designTimeChanges };
}

/** True unless the target is an inactive draft without a published snapshot: the published path. */
function isPublishedTarget(target: FlowUpdateTarget): boolean {
    return !target.draft || target.active || target.status !== "draft" || Boolean(target.masterSnapshot);
}

// ================================================================
// The engine
// ================================================================

/**
 * Applies a planned change set to a draft flow under Flow Designer's edit lock and proves by read-back
 * that only the requested parts changed.
 *
 * Published or active flows are refused (`flow_published`) unless `FlowUpdateOptions.allowPublished` is true; then
 * the working definition is edited under the guards of the published path (NSE-129):
 * write permission, a published baseline, the runtime state proven unchanged after the Autosave, and no edit session left
 * after the release. The edit never publishes. The manifest reduction is NSE-128 (it produces the {@link FlowChangeSet}).
 *
 * Live-verified on dev528548 (test/integration/sn/flow/FlowEdit_IT.test.ts): the `update` document style
 * of `buildFlowPatchDocument` (byte-identical to the editor's update mutation) is accepted for action
 * input changes, trigger condition changes and step inserts. Also live-verified: a patch on an existing
 * flow needs an acquired lease (`FlowSafeEdit.withEdit` with the definition's `updated`), `create_version`
 * returns no id (the Autosave row is found by a before/after read), and the flow's single
 * `sys_update_xml` row names the Autosave within seconds of the save.
 */
export class FlowUpdater {
    private _logger: Logger = new Logger("FlowUpdater");
    private _instance: ServiceNowInstance;
    private _authoring: FlowAuthoringManager;
    private _safeEdit: FlowSafeEdit;
    private _versions: FlowVersions;
    private _capture: FlowCaptureVerifier;

    /** @param instance The instance every call is sent to. Sends nothing. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
        this._authoring = new FlowAuthoringManager(instance);
        this._safeEdit = new FlowSafeEdit(instance);
        this._versions = new FlowVersions(instance);
        this._capture = new FlowCaptureVerifier(instance);
    }

    /**
     * Resolve the flow to update by exact sys_id or exact name.
     *
     * Sends one `GET /api/now/table/sys_hub_flow` with `sysparm_query=sys_id=<id>` (for 32 lowercase hex
     * characters) or `name=<name>`, `sysparm_limit=2`, `sysparm_display_value=all`, fields
     * `sys_id,name,sys_scope,scope,active,status,type,sys_updated_on,master_snapshot,latest_snapshot,version_record,version`,
     * and reads raw values. A name is refused before sending when it is blank or contains `*`, an
     * encoded-query character (`\ ^ = < > ~ ! ,`), a control character (line breaks included) or
     * `javascript:`. Unlike `FlowManager`, it never takes the first of several rows.
     *
     * @throws FlowUpdateError `invalid_input`, `flow_not_found` (no row, or the row is not the exact
     *   match), `flow_ambiguous` (two rows), `record_unreadable`, `scope_unknown`; a policy refusal unchanged.
     */
    public async resolveTarget(identifier: string): Promise<FlowUpdateTarget> {
        if (typeof identifier !== "string" || !identifier.trim()) {
            throw new FlowUpdateError("invalid_input", {}, "Flow update: invalid_input: the flow identifier must be an exact sys_id or name.");
        }
        const exact: string = identifier;
        const bySysId = FLOW_SYS_ID.test(exact);
        if (!bySysId) {
            const problem = exactMatchQueryProblem(identifier) ?? (/javascript:/i.test(identifier) ? "it contains javascript:" : undefined);
            if (problem) {
                throw new FlowUpdateError("invalid_input", {}, `Flow update: invalid_input: refusing to look up a flow by name: ${problem}. Nothing was sent.`);
            }
        }
        let response: IHttpResponse<unknown>;
        try {
            response = await new TableAPIRequest(this._instance).get<unknown>(FLOW_TABLE, {
                sysparm_query: bySysId ? `sys_id=${exact}` : `name=${exact}`,
                sysparm_limit: "2",
                sysparm_display_value: "all",
                sysparm_fields: FLOW_RECORD_FIELDS,
                sysparm_exclude_reference_link: "true"
            }, true);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const status = httpStatusFromRequestError(error);
            throw new FlowUpdateError("record_unreadable", { cause: error },
                `Flow update: record_unreadable: the sys_hub_flow read failed${status ? ` (HTTP ${status})` : ""}: ${summarizeRequestError(error)}`);
        }
        const body = isRecord(response?.bodyObject) ? response.bodyObject : isRecord(response?.data) ? response.data : undefined;
        const rows: unknown = body?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows) || rows.length > 2 || !(rows as unknown[]).every(isRecord)) {
            throw new FlowUpdateError("record_unreadable", {}, "Flow update: record_unreadable: the sys_hub_flow read was not a 200 with a list of at most two rows.");
        }
        const found = rows as Record<string, unknown>[];
        if (found.length === 2) {
            throw new FlowUpdateError("flow_ambiguous", {}, `Flow update: flow_ambiguous: "${identifier}" matches more than one flow; use the exact sys_id. Nothing was sent.`);
        }
        const row = found[0];
        const sysId = row ? text(row["sys_id"]) : "";
        const name = row ? text(row["name"]) : "";
        if (!row || !isFlowSysId(sysId) || (bySysId ? sysId !== identifier : name !== identifier)) {
            throw new FlowUpdateError("flow_not_found", {}, `Flow update: flow_not_found: no flow has the exact ${bySysId ? "sys_id" : "name"} "${identifier}".`);
        }
        const scope = text(row["sys_scope"]) || text(row["scope"]);
        if (!isFlowTransactionScope(scope)) {
            throw new FlowUpdateError("scope_unknown", { flowSysId: sysId },
                `Flow update (flow ${sysId}): scope_unknown: the record names no transaction scope ('global' or an application sys_id). Nothing was sent.`);
        }
        const type = text(row["type"]);
        if (type !== "flow" && type !== "subflow") {
            throw new FlowUpdateError("invalid_input", { flowSysId: sysId }, `Flow update (flow ${sysId}): invalid_input: the record's type is "${type}", not flow or subflow.`);
        }
        const active = text(row["active"]).toLowerCase() === "true";
        const status = text(row["status"]).toLowerCase() || "unknown";
        return {
            sysId, name, scope, type, active, status,
            draft: !active && status === "draft",
            updatedOn: text(row["sys_updated_on"]),
            masterSnapshot: text(row["master_snapshot"]),
            latestSnapshot: text(row["latest_snapshot"]),
            versionRecord: text(row["version_record"])
        };
    }

    /**
     * Read the target's definition (`FlowAuthoringManager.readFlowDefinition`:
     * `GET /api/now/processflow/flow/<id>?sysparm_transaction_scope=<scope>`, definition at `result.data`)
     * and apply the two-read stale rule: when the definition's `updated` differs from the record's
     * `sys_updated_on`, it is read once more; for a draft a second difference is `definition_stale` (a legacy
     * read can expose the previous version's timestamp just after an Autosave, and the newer record
     * timestamp is never substituted). A non-draft keeps the second read (a publish moves the record, not
     * the definition). An empty `updatedOn` skips the comparison.
     *
     * @returns The definition as returned
     * @throws FlowUpdateError `definition_unreadable` (failed read, no definition, or no `updated`),
     *   `scope_mismatch`, `definition_stale`; a policy refusal unchanged.
     */
    public async readDefinition(target: FlowUpdateTarget): Promise<Record<string, unknown>> {
        let definition = await this._readOnce(target);
        if (target.updatedOn && text(definition["updated"]) !== target.updatedOn) {
            definition = await this._readOnce(target);
            if (target.draft && text(definition["updated"]) !== target.updatedOn) {
                throw new FlowUpdateError("definition_stale", { flowSysId: target.sysId },
                    `Flow update (flow ${target.sysId}): definition_stale: the definition reports updated ${JSON.stringify(text(definition["updated"]))} ` +
                    `but the record ${JSON.stringify(target.updatedOn)}, after two reads. No edit session or content write was attempted; read the flow again.`);
            }
        }
        return definition;
    }

    /**
     * Apply a change set to a draft flow and prove it by read-back. Never retries, rolls back, publishes or executes.
     *
     * In order, refusing before anything is locked or written: a non-draft target (active, status other
     * than `draft`, or a `master_snapshot`) is `flow_published` unless `allowPublished` is true; the patch's `flowId` must be the target and
     * `before.id` (when present) too; `before.updated` must be set (and equal `target.updatedOn` for a draft
     * whose record has one, else `definition_stale`); the change set must apply in place (updates name saved
     * steps and inputs, inserts use new identities, deletes name saved steps, a trigger update names the one
     * saved trigger and a `condition` within the simple subset, and when the step structure changes the
     * whole-plan check `validateStepPlan`); the document must build (`buildFlowPatchDocument`, style `update`).
     * An empty patch returns `unchanged: true` and a preview returns the document; neither sends anything.
     *
     * Published path (`allowPublished: true` and a non-draft target), in addition: before anything else is sent, the
     * definition must report `security.can_write === true` (`not_writable`, also for a preview) and the target must
     * have a `master_snapshot` (`no_published_baseline`); a definition `updated` older than the record's
     * `sys_updated_on` is accepted (a publish moves the record, not the definition; the lock checks the definition's
     * own `updated`). After the capture context and before the lock it reads the runtime baseline
     * ({@link readFlowRuntimeState}); inside the lock, after the Autosave, it reads it again and compares
     * ({@link compareFlowRuntime}): a hard difference is `runtime_changed` (stage `autosave_verified`, the edit is
     * saved, nothing is rolled back, published, deactivated or retried). After the release it reads the safe-edit
     * status once (`FlowSafeEdit.readStatus`); a session still present (or an unreadable status) is
     * `lease_still_present` and no result is returned. The result's `flow.status` and `flow.active` come from the
     * after-state, and `runtime` carries both states and the accepted design-time changes.
     *
     * Then: checks the write permission; resolves the capture context (`FlowCaptureVerifier.resolveContext`,
     * unless `requireCaptureContext` is false; `capture_context_refused`); and inside
     * `FlowSafeEdit.withEdit(flow, before.updated, ...)` (`lock_refused` when it cannot be acquired) sends the
     * ONE patch (`FlowAuthoringManager.applyFlowPatch`, style `update`; `patch_rejected` when refused), reads
     * the definition back and runs {@link verifyFlowReadback}, then creates a verified `Autosave` version
     * (`FlowVersions.createVerified`). The lock is always released by `withEdit`. After the release it
     * verifies capture of that version in the intended set (a status other than `captured` is a warning).
     *
     * Stages are inserted through the flowPatch `stages` section (as `placeStages` does, live-verified);
     * the separate `PUT /processflow/flow/<id>/stages` is not sent.
     *
     * @throws FlowUpdateError as above; any failure after the patch was sent is `update_incomplete` with the
     *   last completed `stage`, the original error as `cause`, and `lock` (`released`, or `release_failed`);
     *   a policy refusal unchanged.
     */
    public async apply(
        target: FlowUpdateTarget,
        before: Record<string, unknown>,
        changes: FlowChangeSet | FlowPatch,
        options: FlowUpdateOptions = {}
    ): Promise<FlowUpdateResult> {
        const changeSet = toChangeSet(changes);
        const { flowSysId, scope, annotation } = this._validateApply(target, before, changeSet, options);
        const published = isPublishedTarget(target);
        const flow = { sysId: flowSysId, name: target.name, status: target.status, active: target.active };
        const warnings: string[] = [];

        if (isEmptyPatch(changeSet.patch)) {
            return { flow, preview: Boolean(options.preview), unchanged: true, version: null, lock: "not_acquired", warnings };
        }
        let patchDocument: string;
        try {
            patchDocument = buildFlowPatchDocument(changeSet.patch, { style: "update" });
        } catch (error) {
            if (isFlowPatchError(error)) throw this._invalid(flowSysId, error.message);
            throw error;
        }
        const problems = changeSetProblems(before, changeSet);
        if (problems.length) {
            throw this._invalid(flowSysId, `${problems.join(" ")} ${NOTHING_WRITTEN}`);
        }
        if (options.preview) {
            return { flow, preview: true, unchanged: false, version: null, lock: "not_acquired", patchDocument, warnings };
        }

        const decision = checkRequirement({ verbs: ["write"], target: "instance" });
        if (!decision.allowed) throw policyRefusal(decision);

        let captureContext: FlowCaptureContext | undefined;
        if (options.requireCaptureContext === false) {
            warnings.push("Update-set capture was not checked (requireCaptureContext: false).");
        } else {
            try {
                captureContext = await this._capture.resolveContext();
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                throw new FlowUpdateError("capture_context_refused", { flowSysId, cause: error });
            }
        }

        // Baseline after the definition read (a legacy read can materialize a version row) and before the lock.
        const runtimeBefore = published ? await this._readRuntime(target) : undefined;

        let operationStarted = false;
        let outcome: { version: FlowVersionRecord; definition: Record<string, unknown>; inserted: FlowPatchInsertedIdentities };
        let runtime: FlowUpdateResult["runtime"];
        try {
            outcome = await this._safeEdit.withEdit(flowSysId, text(before["updated"]), async lease => {
                operationStarted = true;
                const saved = await this._underLock(lease, flowSysId, scope, before, changeSet, annotation);
                if (runtimeBefore) runtime = await this._verifyRuntime(target, runtimeBefore, saved.version);
                return saved;
            });
        } catch (error) {
            throw this._afterLockFailure(error, flowSysId, operationStarted);
        }
        this._logger.info(`Flow ${flowSysId} updated; Autosave ${outcome.version.sysId}`);

        if (runtime) {
            await this._assertLeaseAbsent(flowSysId, outcome.version.sysId);
            flow.status = runtime.after.record.status.toLowerCase() || target.status;
            flow.active = runtime.after.record.active.toLowerCase() === "true";
        }

        const result: FlowUpdateResult = {
            flow, preview: false, unchanged: false, version: outcome.version, definition: outcome.definition,
            inserted: outcome.inserted, lock: "released", patchDocument, warnings, ...(runtime ? { runtime } : {})
        };
        if (captureContext) {
            result.captureContext = captureContext;
            try {
                result.capture = await this._capture.verify({
                    flowSysId,
                    versionSysId: outcome.version.sysId,
                    updateSetSysId: captureContext.intended.sysId,
                    ...(options.capturePolls !== undefined ? { polls: options.capturePolls } : {}),
                    ...(options.capturePollDelayMs !== undefined ? { pollDelayMs: options.capturePollDelayMs } : {}),
                    ...(options.sleep ? { sleep: options.sleep } : {})
                });
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                throw new FlowUpdateError("update_incomplete", { flowSysId, stage: "autosave_verified", lock: "released", cause: error });
            }
            if (result.capture.status !== "captured") {
                warnings.push(result.capture.diagnosis ?? `Capture of Autosave ${outcome.version.sysId} is ${result.capture.status}.`);
            }
        }
        return result;
    }

    /** Inside the lock: patch, read back, verify, version. Every failure after sending is `update_incomplete`. */
    private async _underLock(
        lease: FlowEditLease,
        flowSysId: string,
        scope: string,
        before: Record<string, unknown>,
        changes: FlowChangeSet,
        annotation: string
    ): Promise<{ version: FlowVersionRecord; definition: Record<string, unknown>; inserted: FlowPatchInsertedIdentities }> {
        let stage: FlowUpdateStage = "validated";
        let sent: FlowPatchResult;
        try {
            sent = await this._authoring.applyFlowPatch(changes.patch, lease, { style: "update", operationLabel: "flow update patch" });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            if (isFlowPatchError(error)) {
                if (error.code === "lease_missing") {
                    throw new FlowUpdateError("patch_rejected", { flowSysId, stage, cause: error });
                }
                throw this._invalid(flowSysId, error.message);
            }
            throw new FlowUpdateError("update_incomplete", { flowSysId, stage, cause: error });
        }
        if (!sent.success) {
            const cause = new Error(sent.errorMessage ?? `The patch outcome is ${sent.outcome}.`);
            throw new FlowUpdateError(sent.outcome === "rejected" ? "patch_rejected" : "update_incomplete", { flowSysId, stage, cause });
        }
        stage = "patch_acknowledged";
        try {
            const read = await this._authoring.readFlowDefinition(flowSysId, scope);
            if (!read.success || !read.definition) {
                throw new FlowUpdateError("definition_unreadable", { flowSysId, cause: new Error(read.errorMessage ?? "no definition") });
            }
            verifyFlowReadback(before, read.definition, changes, sent.rawResponse);
            stage = "definition_verified";
            const versioned = await this._versions.createVerified({ flowSysId, scope, type: "Autosave", annotation });
            stage = "autosave_verified";
            return { version: versioned.version, definition: read.definition, inserted: sent.inserted };
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const inner = error instanceof FlowUpdateError ? error : undefined;
            throw new FlowUpdateError("update_incomplete", { flowSysId, stage, path: inner?.path, problems: inner?.problems, cause: error });
        }
    }

    /** The runtime state, read with this updater's collaborators. */
    private _readRuntime(target: FlowUpdateTarget): Promise<FlowRuntimeState> {
        return readRuntime({ instance: this._instance, authoring: this._authoring, versions: this._versions }, target);
    }

    /**
     * Inside the lock, after the Autosave: read the runtime again and compare. A failed read is `update_incomplete`
     * at `autosave_verified`; a hard difference is `runtime_changed` (the edit is saved; nothing is undone).
     */
    private async _verifyRuntime(target: FlowUpdateTarget, before: FlowRuntimeState, version: FlowVersionRecord): Promise<FlowUpdateResult["runtime"]> {
        const flowSysId = target.sysId;
        let after: FlowRuntimeState;
        try {
            after = await this._readRuntime(target);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowUpdateError("update_incomplete", { flowSysId, stage: "autosave_verified", cause: error });
        }
        const comparison = compareFlowRuntime(before, after, version.sysId);
        if (comparison.differences.length) {
            const problems = comparison.differences.map(difference => ({
                path: difference.field,
                message: `${difference.field} was ${JSON.stringify(difference.before)} before the edit and ${JSON.stringify(difference.after)} after it.`
            }));
            throw new FlowUpdateError("runtime_changed", { flowSysId, stage: "autosave_verified", path: problems[0].path, problems },
                `Flow update (flow ${flowSysId}): runtime_changed: the flow was edited (Autosave ${version.sysId}) but its published runtime state ` +
                `changed: ${problems.map(problem => problem.message).join(" ")} The edit may have altered runtime. Do not republish, retry, ` +
                `unpublish or deactivate; inspect published snapshot ${before.publishedDefinition.snapshotSysId}, the version rows and the ` +
                "active/status pointers in Flow Designer. No rollback, publish or execution was attempted.");
        }
        return { before, after, verified: true, designTimeChanges: comparison.designTimeChanges };
    }

    /** After the release of a published-path edit: the safe-edit status must show no session. */
    private async _assertLeaseAbsent(flowSysId: string, autosaveSysId: string): Promise<void> {
        let status: FlowSafeEditStatus | undefined;
        let readError: unknown;
        try {
            status = await this._safeEdit.readStatus(flowSysId);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            readError = error;
        }
        if (status && !status.canUserEdit && !status.currentEditor) return;
        const seen = status ? `canUserEdit=${String(status.canUserEdit)}, currentEditor=${JSON.stringify(status.currentEditor)}` : "unreadable";
        throw new FlowUpdateError("lease_still_present", {
            flowSysId, stage: "runtime_verified",
            lock: !status ? "uncertain" : status.canUserEdit ? "release_failed" : "released",
            ...(readError !== undefined ? { cause: readError } : {})
        }, `Flow update (flow ${flowSysId}): lease_still_present: the update was saved and verified (Autosave ${autosaveSysId}) but the ` +
            `safe-edit status after the release is ${seen}. Inspect and close the Flow Designer session before further edits ` +
            "(FlowSafeEdit.releaseOwn). No rollback or unpublish was attempted.");
    }

    /** Map what `withEdit` threw to the update's error, with the lock state. */
    private _afterLockFailure(error: unknown, flowSysId: string, operationStarted: boolean): unknown {
        if (isPolicyRefusal(error)) return error;
        if (error instanceof FlowSafeEditError) {
            if (error.code === "release_failed") {
                const note = "The edit lock release then failed; inspect the flow's edit session (FlowSafeEdit.releaseOwn).";
                if (error.operationError instanceof FlowUpdateError) return withLock(error.operationError, "release_failed", note);
                if (error.operationError !== undefined && isPolicyRefusal(error.operationError)) return error.operationError;
                return new FlowUpdateError("update_incomplete", { flowSysId, stage: "autosave_verified", lock: "release_failed", cause: error });
            }
            if (!operationStarted) {
                if (error.code === "stale") {
                    return new FlowUpdateError("definition_stale", { flowSysId, lock: "released", cause: error });
                }
                return new FlowUpdateError("lock_refused", { flowSysId, lock: error.code === "acquire_uncertain" ? "uncertain" : "not_acquired", cause: error });
            }
        }
        if (error instanceof FlowUpdateError) return withLock(error, "released");
        return new FlowUpdateError("update_incomplete", { flowSysId, stage: "validated", lock: "released", cause: error });
    }

    private async _readOnce(target: FlowUpdateTarget): Promise<Record<string, unknown>> {
        let read: FlowDefinitionReadResult;
        try {
            read = await this._authoring.readFlowDefinition(target.sysId, target.scope);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowUpdateError("invalid_input", { flowSysId: target?.sysId, cause: error });
        }
        if (!read.success) {
            const returnedScope = text(read.definition?.["scope"]);
            if (read.definition && returnedScope && returnedScope !== target.scope) {
                throw new FlowUpdateError("scope_mismatch", { flowSysId: target.sysId, cause: new Error(read.errorMessage) });
            }
            throw new FlowUpdateError("definition_unreadable", { flowSysId: target.sysId, cause: new Error(read.errorMessage ?? "no definition") });
        }
        if (!text(read.definition["updated"])) {
            throw new FlowUpdateError("definition_unreadable", { flowSysId: target.sysId, cause: new Error("the definition has no updated timestamp, which the edit lock needs") });
        }
        return read.definition;
    }

    private _validateApply(target: FlowUpdateTarget, before: Record<string, unknown>, changes: FlowChangeSet, options: FlowUpdateOptions): { flowSysId: string; scope: string; annotation: string } {
        if (!isRecord(target) || !isFlowSysId(target.sysId)) {
            throw this._invalid(undefined, "the target must be a resolved FlowUpdateTarget (resolveTarget).");
        }
        const flowSysId = target.sysId;
        const published = isPublishedTarget(target);
        if (published && options.allowPublished !== true) {
            const state = [target.active ? "active" : "inactive", `status=${target.status}`, ...(target.masterSnapshot ? [`master_snapshot=${target.masterSnapshot}`] : [])].join(", ");
            throw new FlowUpdateError("flow_published", { flowSysId },
                `Flow update (flow ${flowSysId}): flow_published: the flow is ${state}. This engine edits draft flows only; editing a published ` +
                `or active flow's working copy is the guarded published path (NSE-129, FlowUpdateOptions.allowPublished). ${NOTHING_WRITTEN}`);
        }
        if (!isFlowTransactionScope(target.scope)) {
            throw new FlowUpdateError("scope_unknown", { flowSysId });
        }
        if (!isRecord(before)) {
            throw this._invalid(flowSysId, "the definition read before the update is required (readDefinition).");
        }
        if (before["id"] !== undefined && text(before["id"]) !== flowSysId) {
            throw this._invalid(flowSysId, `the definition is of flow ${text(before["id"])}, not the target.`);
        }
        if (!isRecord(changes.patch) || changes.patch.flowId !== flowSysId) {
            throw this._invalid(flowSysId, "the patch's flowId must be the target's sys_id.");
        }
        const updated = text(before["updated"]);
        if (!updated || CONTROL_CHARACTERS.test(updated)) {
            throw new FlowUpdateError("definition_unreadable", { flowSysId, cause: new Error("the definition has no updated timestamp, which the edit lock needs") });
        }
        if (published) {
            this._assertPublishedEditable(target, before);
        } else if (target.updatedOn && updated !== target.updatedOn) {
            throw new FlowUpdateError("definition_stale", { flowSysId },
                `Flow update (flow ${flowSysId}): definition_stale: the definition reports updated ${JSON.stringify(updated)} but the record ` +
                `${JSON.stringify(target.updatedOn)}. Read it with readDefinition. ${NOTHING_WRITTEN}`);
        }
        const annotation = options.annotation ?? DEFAULT_ANNOTATION;
        if (typeof annotation !== "string" || annotation.length > MAX_ANNOTATION_LENGTH || CONTROL_CHARACTERS.test(annotation)) {
            throw this._invalid(flowSysId, "the annotation must be at most 255 characters without control characters.");
        }
        if (options.capturePolls !== undefined && (!Number.isSafeInteger(options.capturePolls) || options.capturePolls < 1 || options.capturePolls > 100)) {
            throw this._invalid(flowSysId, "capturePolls must be an integer from 1 to 100.");
        }
        if (options.capturePollDelayMs !== undefined && (!Number.isSafeInteger(options.capturePollDelayMs) || options.capturePollDelayMs < 0 || options.capturePollDelayMs > 60000)) {
            throw this._invalid(flowSysId, "capturePollDelayMs must be an integer from 0 to 60000.");
        }
        if (changes.subflowSuppliedInputs !== undefined && !isRecord(changes.subflowSuppliedInputs)) {
            throw this._invalid(flowSysId, "subflowSuppliedInputs must map step identities to input names.");
        }
        return { flowSysId, scope: target.scope, annotation };
    }

    /** Published path, before anything is sent: `security.can_write === true` and a `master_snapshot`. */
    private _assertPublishedEditable(target: FlowUpdateTarget, before: Record<string, unknown>): void {
        const flowSysId = target.sysId;
        const state = [target.active ? "active" : "inactive", `status=${target.status}`].join(", ");
        const security = before["security"];
        const canWrite = isRecord(security) ? security["can_write"] : undefined;
        if (canWrite !== true) {
            const reported = canWrite === false ? "security.can_write=false" : "no security.can_write";
            throw new FlowUpdateError("not_writable", { flowSysId },
                `Flow update (flow ${flowSysId}): not_writable: the flow is ${state} and its ProcessFlow definition reports ${reported}, so the ` +
                'provider would reject a content write with "Insufficient access level for operation [write]". This is a flow content-permission ' +
                "problem, not a published-flow limitation: no edit session, content write or Autosave was attempted. Use an account with write " +
                `access to the flow's application (${target.scope}). Published snapshots were not touched.`);
        }
        if (!isFlowSysId(target.masterSnapshot)) {
            throw new FlowUpdateError("no_published_baseline", { flowSysId },
                `Flow update (flow ${flowSysId}): no_published_baseline: the flow is ${state} but has no master_snapshot; refusing to edit ` +
                `without a published-definition baseline. ${NOTHING_WRITTEN}`);
        }
    }

    private _invalid(flowSysId: string | undefined, why: string): FlowUpdateError {
        return new FlowUpdateError("invalid_input", { flowSysId },
            `Flow update${flowSysId ? ` (flow ${flowSysId})` : ""}: invalid_input: ${why}${why.includes(NOTHING_WRITTEN) ? "" : ` ${NOTHING_WRITTEN}`}`);
    }
}
