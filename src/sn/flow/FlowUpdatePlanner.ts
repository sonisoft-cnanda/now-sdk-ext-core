import { isDeepStrictEqual } from "node:util";
import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { REDACTED, isSecretKey } from "../../util/redact";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { FlowAuthoringManager } from "./FlowAuthoringManager";
import { FlowUpdateError, FlowUpdater } from "./FlowUpdater";
import type { FlowChangeSet, FlowUpdateOptions, FlowUpdateResult, FlowUpdateTarget } from "./FlowUpdater";
import { exportDefinitionToManifest, logicKeyOf, pillsByOrder, trailingStepOrder } from "./FlowManifestExporter";
import type { FlowExportFlowHint, FlowExportStepRef, FlowManifestStepEntry } from "./FlowManifestExporter";
import type {
    FlowManifest,
    FlowManifestAction,
    FlowManifestErrorHandling,
    FlowManifestLogic,
    FlowManifestStage,
    FlowManifestSubflowStep,
    FlowManifestVariable
} from "./authoring/FlowManifest";
import { isFlowSysId } from "./authoring/FlowAuthoringModels";
import type {
    FlowActionDefinitionResult,
    FlowActionInsert,
    FlowActionUpdate,
    FlowDefinitionReadResult,
    FlowLabelCacheEntry,
    FlowLabelCachePlan,
    FlowLabelCachePlanOptions,
    FlowLogicInsert,
    FlowLogicSpec,
    FlowLogicUpdate,
    FlowPatch,
    FlowPillColumnReader,
    FlowPillSource,
    FlowPillUse,
    FlowStageInsert,
    FlowStageSpec,
    FlowStageUpdate,
    FlowStageUpdateSpec,
    FlowStepPlanEntry,
    FlowSubflowInputInsert,
    FlowSubflowOutputInsert,
    FlowSubflowStepInsert,
    FlowSubflowStepUpdate,
    FlowTableDescriptor,
    FlowTriggerInputUpdate,
    FlowTriggerUpdate,
    FlowValueEnvelope,
    FlowVariableInsert,
    FlowVariableSpec,
    ResolvedActionType,
    ResolvedSubflow,
    SubflowInputSpec,
    SubflowOutputSpec,
    SubflowStepSpec
} from "./authoring/FlowAuthoringModels";
import { actionInputParameter, buildActionInsert, buildTypedInputs, encodeTemplateValue, textInput } from "./authoring/FlowActionSteps";
import {
    CONDITION_INPUT_NAMES,
    DEFAULT_TRIGGER_METADATA,
    SUPPORTED_TRIGGER_TYPES,
    TABLE_INPUT_NAMES,
    parseSimpleCondition,
    triggerFamily
} from "./authoring/FlowTriggers";
import {
    FLOW_LOGIC_DEFINITIONS,
    applyTopLevelTryParent,
    buildFlowLogicUpdate,
    flowLogicDefinitionFor,
    planErrorHandling,
    planFlowLogicInserts,
    validateErrorHandling,
    validateStepPlan
} from "./authoring/FlowLogic";
import {
    actionPillSource,
    collectPatchPillUses,
    logicPillSource,
    pillSourcesFromDefinition,
    readLabelCache,
    rewriteStepPills
} from "./authoring/FlowDataPills";
import { buildFlowVariableInserts, resolveFlowVariableType } from "./authoring/FlowVariables";
import { buildStageInserts, buildStageUpdates, stageList } from "./authoring/FlowStages";
import { buildSubflowInputInserts, buildSubflowOutputInserts, planSubflowStep, subflowInputsForPills } from "./authoring/FlowSubflows";
import { flowDesignParameter } from "./authoring/FlowDesignParameter";
import { inputRawValue, leadingStepOrder, newUiUniqueIdentifier } from "./authoring/FlowReadback";
import { buildFlowPatchDocument, isFlowPatchError } from "./authoring/FlowPatchBuilder";
import { httpStatusFromRequestError, summarizeRequestError } from "./ProcessFlowResult";

/**
 * Turn an update manifest (a partial one, or a whole `FlowManifestExporter` export edited by hand) into
 * the minimal {@link FlowChangeSet} for an existing flow, with a preview (NSE-128).
 *
 * - {@link validateFlowUpdateManifest}: pure shape check; alias keys are normalised to one spelling.
 * - {@link reduceFlowManifest}: pure; exports the saved definition with the same exporter (NSE-136,
 *   `origins`) and keeps only what the manifest changes.
 * - {@link planFlowUpdate}: reduction, then the patch sections. Only inserts (action types, subflows,
 *   new data pills, stage templates) and a trigger table change read the instance, through a
 *   {@link FlowUpdatePlanReader}; everything else is pure.
 * - {@link FlowUpdatePlanner}: the same with `FlowAuthoringManager` as the reader.
 * - {@link FlowManifestUpdater} / {@link updateFlowFromManifest}: resolve, read, plan, then
 *   `FlowUpdater.apply` (or its preview).
 *
 * Every refusal is a `FlowUpdateError` `invalid_input` raised before `FlowUpdater.apply` is called; its
 * message ends with "Nothing was written."
 */

// ================================================================
// Types
// ================================================================

/** The trigger part of an update manifest: shortcuts and declared inputs of the saved trigger. */
export interface FlowUpdateTriggerSpec {
    /** Must be the saved family; a different family would replace the trigger instance and is refused. */
    type?: string;
    table?: string;
    /** One predicate of the simple subset (`parseSimpleCondition`). */
    condition?: string;
    inputs?: Record<string, string | number | boolean | null>;
}

/** A stage entry of an update manifest: `stageId` names a saved stage; without it the stage is new. */
export interface FlowUpdateStageSpec extends Partial<FlowManifestStage> {
    stageId?: string;
}

/** A logic entry of an update manifest; `order` may be left out only before reduction. */
export type FlowUpdateLogic = Omit<FlowManifestLogic, "order"> & { order?: number };

/**
 * An update manifest after {@link validateFlowUpdateManifest}: the update dialect with one spelling
 * per concept (`subflows`, `logic`, `flowVariables`, `deleteSteps`, `errorHandling`, `stageTemplate`).
 * On input the aliases `subFlows`, `flowLogics`, `variables`, `delete`, `deleteOrders`, `errorHandler`
 * and `stageSet` are accepted. `name`, `description`, `type` and `runAs` mark a whole-flow manifest and
 * must equal the saved values.
 */
export interface FlowUpdateManifest {
    name?: string;
    description?: string;
    type?: string;
    runAs?: string;
    scope?: string;
    trigger?: FlowUpdateTriggerSpec;
    actions?: FlowManifestAction[];
    logic?: FlowUpdateLogic[];
    subflows?: FlowManifestSubflowStep[];
    flowVariables?: FlowManifestVariable[];
    stages?: FlowUpdateStageSpec[];
    stageTemplate?: string;
    /** Steps to delete, by order, `uiUniqueIdentifier` or sys_id. */
    deleteSteps?: string[];
    errorHandling?: FlowManifestErrorHandling;
    inputs?: SubflowInputSpec[];
    outputs?: SubflowOutputSpec[];
    deleteInputs?: string[];
    deleteOutputs?: string[];
}

/** One planned change, for the preview. */
export interface FlowChange {
    component: "trigger" | "action" | "flowLogic" | "subflow" | "flowVariable" | "stage" | "input" | "output";
    order?: number | string;
    /** The step's name (or the stage's label). */
    type?: string;
    /** The input or field changed; `insert` / `delete` for a whole step. */
    input: string;
    /** The saved value. */
    before: unknown;
    after: unknown;
    /**
     * True when `before` or `after` may hold a credential: the saved field (step input, trigger input,
     * subflow input or output, flow variable) or the new field is of a password type (`password`,
     * `password2`, "Password (2 Way Encrypted)", ...), its name is credential-like (`isSecretKey`), or the
     * saved field's type cannot be determined. Absent on step-structure changes (`insert` / `delete` /
     * `order` / `parent` carrying ids or orders, stages) and on value changes known to be ordinary.
     *
     * Callers must not print `before` / `after` of a sensitive change; {@link maskSensitiveChanges}
     * replaces them.
     */
    sensitive?: boolean;
}

/**
 * Copies of `changes` with `before` and `after` replaced by `mask` on every sensitive change
 * ({@link FlowChange.sensitive}). Pure: the input array and its entries are not modified.
 *
 * @param changes Planned changes (`FlowUpdatePlan.changes`, a preview's or a result's `changes`)
 * @param mask The replacement value; default `[redacted]`
 */
export function maskSensitiveChanges(changes: FlowChange[], mask = REDACTED): FlowChange[] {
    return (changes ?? []).map(change => (change?.sensitive === true ? { ...change, before: mask, after: mask } : { ...change }));
}

/** Matches every password field type and label: `password`, `password2`, "Password (2 Way Encrypted)". */
const PASSWORD_TYPE = /password/i;

/** The type names and labels a saved or new field carries, at its top level and in `parameter`. */
function fieldTypeNames(field: unknown): string[] {
    if (!isRecord(field)) return [];
    const keys = ["type", "internalType", "internal_type", "type_label", "typeLabel", "uiDisplayType", "uiDisplayTypeLabel"];
    const layers = [field, isRecord(field["parameter"]) ? field["parameter"] : {}];
    return layers.flatMap(layer => keys.map(key => text(layer[key]).trim())).filter(Boolean);
}

/**
 * Whether a value change of `name` may carry a credential. `fields` are the saved field (first) and the
 * new field when there is one; `undefined` stands for a field that is not known. A field of a password
 * type, or a credential-like name, is sensitive; so is a field without any type (conservative).
 */
function valueSensitive(name: string, ...fields: unknown[]): boolean {
    if (isSecretKey(name)) return true;
    return fields.some(field => {
        const types = fieldTypeNames(field);
        return types.length === 0 || types.some(type => PASSWORD_TYPE.test(type));
    });
}

/** `change`, with `sensitive: true` when `sensitive` (absent otherwise). */
function valueChange(change: FlowChange, sensitive: boolean): FlowChange {
    return sensitive ? { ...change, sensitive: true } : change;
}

/** A saved step a whole-flow manifest did not mention: it is kept, never deleted. */
export interface FlowKeptStep {
    order: number;
    kind: "action" | "logic" | "subflow";
    name: string;
}

/** A saved logic block whose inputs or parent change in place. */
export interface FlowLogicEdit {
    uiUniqueIdentifier: string;
    order: number;
    type: string;
    inputs: Record<string, string | number | boolean | null>;
    /** The new enclosing block: an order or an identity. */
    parentOrder?: number | string;
}

/** A saved action or subflow step that a reduced manifest entry changes in place. */
export interface FlowStepEdit {
    kind: "action" | "subflow";
    uiUniqueIdentifier: string;
    order: number;
    /** The reduced entry (in `manifest.actions` / `manifest.subflows`). */
    entry: FlowManifestAction | FlowManifestSubflowStep;
    /** The entry names the step by a type or subflow this definition does not carry; the planner looks it up. */
    lookup: boolean;
}

/** Result of {@link reduceFlowManifest}. */
export interface FlowManifestReduction {
    /** What remains to write, in the update dialect (`scope` removed). */
    manifest: FlowUpdateManifest;
    logicEdits: FlowLogicEdit[];
    /** Entries of `manifest.actions` / `manifest.subflows` that change saved steps; the others are inserts. */
    stepEdits: FlowStepEdit[];
    /** Steps a whole-flow manifest left out. */
    keptSteps: FlowKeptStep[];
    /** Values a whole-flow manifest left out, for example `step 2 values` or `trigger run_on_extended`. */
    keptValues: string[];
    /** The manifest names the flow (`name` or `type`): a whole-flow manifest. */
    whole: boolean;
}

/** What {@link planFlowUpdate} returns. */
export interface FlowUpdatePlan {
    /** What `FlowUpdater.apply` takes. */
    changeSet: FlowChangeSet;
    /** `changeSet.patch`. */
    patch: FlowPatch;
    changes: FlowChange[];
    keptSteps: FlowKeptStep[];
    keptValues: string[];
    /** True when nothing differs: the patch holds only `flowId`. */
    unchanged: boolean;
    /** The reduced manifest (what differs), for display. */
    reduced: FlowUpdateManifest;
    warnings: string[];
}

/**
 * The reads the planner may need. `FlowAuthoringManager` implements all of them; a test can pass a stub.
 * Every method only reads.
 */
export interface FlowUpdatePlanReader {
    resolveActionType(nameOrSysId: string): Promise<ResolvedActionType>;
    readActionDefinition(actionTypeSysId: string, scope: string): Promise<FlowActionDefinitionResult>;
    resolveSubflow(nameOrSysId: string, callerScope: string): Promise<ResolvedSubflow>;
    resolveStageTemplate(nameTableOrSysId: string): Promise<FlowStageSpec[]>;
    readTableDescriptor(table: string): Promise<FlowTableDescriptor>;
    pillColumnReader(): FlowPillColumnReader;
    planLabelCache(uses: FlowPillUse[], sources: FlowPillSource[], options?: FlowLabelCachePlanOptions & { readColumn?: FlowPillColumnReader }): Promise<FlowLabelCachePlan>;
}

/** Options of {@link reduceFlowManifest}. */
export interface FlowManifestReduceOptions {
    /** `sys_hub_flow_variable` rows, for a flow whose definition carries no `flowVariables`. */
    flowVariableRows?: Array<Record<string, unknown>>;
    /** What else is known about the flow (its `sys_hub_flow` row). */
    flow?: FlowExportFlowHint;
}

/** Options of {@link planFlowUpdate}. */
export interface FlowUpdatePlanOptions extends FlowManifestReduceOptions {
    /** Default the definition's `id`. */
    flowSysId?: string;
    /** The flow's transaction scope; default the definition's `scope`. A manifest `scope` must equal it. */
    scope?: string;
    /** Needed only for inserts, a trigger table change, new data pills and a stage template. */
    reader?: FlowUpdatePlanReader;
    /** Identity allocator for new steps, stages and variables; default `crypto.randomUUID()`. */
    newId?: () => string;
}

/** Options of {@link FlowManifestUpdater.updateFlowFromManifest}. */
export interface FlowManifestUpdateOptions extends FlowUpdateOptions {
    newId?: () => string;
}

/** Result of {@link FlowManifestUpdater.updateFlowFromManifest}. */
export interface FlowManifestUpdateResult extends FlowUpdateResult {
    changes: FlowChange[];
    keptSteps: FlowKeptStep[];
    keptValues: string[];
    plan: FlowUpdatePlan;
}

type Rec = Record<string, unknown>;
type StepKind = "action" | "logic" | "subflow";

// ================================================================
// Small helpers
// ================================================================

const NOTHING_WRITTEN = "Nothing was written.";
const CONDITION_LOGIC: ReadonlySet<string> = new Set(["if", "else if", "do the following until"]);
const VALUE_LOGIC: ReadonlySet<string> = new Set(["set flow variables", "assign subflow outputs"]);
const LINKS: readonly string[] = ["parentOrder", "connectedToOrder"];
const TOP_LEVEL_TRY_ID = FLOW_LOGIC_DEFINITIONS["top level try"].id;
const TOP_LEVEL_CATCH_ID = FLOW_LOGIC_DEFINITIONS["top level catch"].id;

function isRecord(value: unknown): value is Rec {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A cell's `value`, `sys_id` or `name`, else the scalar as a string. */
function text(value: unknown): string {
    if (isRecord(value)) return text(value["value"] ?? value["sys_id"] ?? value["name"]);
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return JSON.stringify(value) ?? "";
}

function numberList(value: unknown): number[] {
    return Array.isArray(value) ? (value as unknown[]).map(Number) : [];
}

function lower(value: unknown): string {
    return text(value).trim().toLowerCase();
}

function records(value: unknown): Rec[] {
    return Array.isArray(value) ? (value as unknown[]).filter(isRecord) : [];
}

function firstList(definition: Rec, keys: readonly string[]): Rec[] {
    for (const key of keys) {
        const list = records(definition[key]);
        if (list.length) return list;
    }
    return [];
}

function uiOf(step: Rec): string {
    return text(step["uiUniqueIdentifier"]) || text(step["ui_unique_identifier"]);
}

function idOf(step: Rec): string {
    return text(step["sysId"]) || text(step["id"]) || text(step["sys_id"]);
}

function envelope(value: string): FlowValueEnvelope {
    return { schemaless: false, schemalessValue: "", value };
}

function errorText(error: unknown): string {
    if (error instanceof Error) return error.message;
    return typeof error === "string" ? error : JSON.stringify(error) ?? "unknown error";
}

function withNothingWritten(message: string): string {
    const trimmed = message.trim();
    if (/nothing was written\.?$/i.test(trimmed)) return trimmed;
    return `${/[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`} ${NOTHING_WRITTEN}`;
}

/** A refusal: `FlowUpdateError` `invalid_input`, message ending in "Nothing was written." */
function refusal(message: string, flowSysId?: string): FlowUpdateError {
    const flow = flowSysId ? ` (flow ${flowSysId})` : "";
    return new FlowUpdateError("invalid_input", flowSysId ? { flowSysId } : {}, `Flow update${flow}: invalid_input: ${withNothingWritten(message)}`);
}

function refuse(message: string, flowSysId?: string): never {
    throw refusal(message, flowSysId);
}

const ACTION_KEYS = ["actionInstances", "actions"] as const;
const LOGIC_KEYS = ["flowLogicInstances", "flowLogics"] as const;
const SUBFLOW_KEYS = ["subFlowInstances", "subflows"] as const;

function stepsOfKind(definition: Rec, kind: StepKind): Rec[] {
    return firstList(definition, kind === "action" ? ACTION_KEYS : kind === "logic" ? LOGIC_KEYS : SUBFLOW_KEYS);
}

/** A raw definition in the normalized form the pill helpers take. */
function readResultOf(definition: Rec, without: ReadonlySet<string> = new Set()): FlowDefinitionReadResult {
    const keep = (steps: Rec[]): Rec[] => steps.filter(step => !without.has(uiOf(step)));
    return {
        success: true,
        definition,
        triggerInstances: firstList(definition, ["triggerInstances"]),
        actionInstances: keep(stepsOfKind(definition, "action")),
        flowLogicInstances: keep(stepsOfKind(definition, "logic")),
        subFlowInstances: keep(stepsOfKind(definition, "subflow")),
        flowVariables: firstList(definition, ["flowVariables"]),
        inputs: firstList(definition, ["inputs", "flowInputs"]),
        outputs: firstList(definition, ["outputs", "flowOutputs"]),
        stages: stageList(definition)
    };
}

// ================================================================
// Validation (pure)
// ================================================================

const UPDATE_KEYS: ReadonlySet<string> = new Set([
    "name", "description", "type", "runAs", "scope", "trigger", "actions", "subflows", "subFlows", "stages", "stageTemplate",
    "stageSet", "flowVariables", "variables", "flowLogics", "logic", "deleteSteps", "delete", "deleteOrders", "errorHandling",
    "errorHandler", "inputs", "outputs", "deleteInputs", "deleteOutputs"
]);
const EDITABLE_KEYS: readonly string[] = [
    "trigger", "actions", "subflows", "stages", "stageTemplate", "flowVariables", "logic", "deleteSteps", "errorHandling",
    "inputs", "outputs", "deleteInputs", "deleteOutputs"
];
const ALIASES: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["subflows", ["subflows", "subFlows"]],
    ["logic", ["logic", "flowLogics"]],
    ["flowVariables", ["flowVariables", "variables"]],
    ["deleteSteps", ["deleteSteps", "delete", "deleteOrders"]],
    ["errorHandling", ["errorHandling", "errorHandler"]],
    ["stageTemplate", ["stageTemplate", "stageSet"]]
];
const ACTION_ENTRY_KEYS: ReadonlySet<string> = new Set(["order", "type", "inputs", "parent", "parentOrder", "parentUiId"]);
const LOGIC_ENTRY_KEYS: ReadonlySet<string> = new Set([
    "order", "type", "name", "parent", "parentOrder", "parentUiId", "connectedTo", "connectedToOrder",
    "condition", "condition_name", "conditionName", "label", "values", "inputs"
]);
const SUBFLOW_ENTRY_KEYS: ReadonlySet<string> = new Set([
    "subflow", "subflowSysId", "inputs", "order", "parent", "parentOrder", "parentUiId", "comment", "waitForCompletion", "insert"
]);
const VARIABLE_ENTRY_KEYS: ReadonlySet<string> = new Set(["name", "label", "type", "type_label", "order", "mandatory", "readonly", "uiUniqueIdentifier"]);
const STAGE_ENTRY_KEYS: ReadonlySet<string> = new Set(["stageId", "label", "value", "order", "componentIndexes", "duration", "system", "states"]);
const TRIGGER_KEYS: ReadonlySet<string> = new Set(["type", "table", "condition", "inputs"]);

function isPositiveInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function nonBlank(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function isScalar(value: unknown): boolean {
    return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function linkOk(value: unknown): boolean {
    return nonBlank(value) || isPositiveInteger(value);
}

function checkLinks(entry: Rec, keys: readonly string[], where: string): void {
    for (const key of keys) {
        if (entry[key] !== undefined && !linkOk(entry[key])) refuse(`${where}: ${key} must be a positive integer order or a non-blank step identity`);
    }
}

function arrayOf(manifest: Rec, key: string): Rec[] | undefined {
    const value = manifest[key];
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) refuse(`Flow update ${key} must be an array`);
    return (value as unknown[]).map((entry, index) => {
        if (!isRecord(entry)) refuse(`Flow update ${key} entry ${index + 1} must be an object`);
        return entry;
    });
}

function validateLogicEntries(logic: Rec[], resolved: boolean, hasErrorHandling: boolean): void {
    const orders = new Set<number>();
    logic.forEach((entry, index) => {
        const where = `Logic ${index + 1}`;
        for (const key of Object.keys(entry)) {
            if (!LOGIC_ENTRY_KEYS.has(key)) refuse(`${where} field "${key}" is not supported; caller identities are not accepted`);
        }
        const typeless = !resolved && entry["order"] !== undefined && entry["type"] === undefined && entry["name"] === undefined;
        if (!(entry["order"] === undefined && !resolved)) {
            if (!isPositiveInteger(entry["order"]) || orders.has(entry["order"])) refuse(`${where}: order must be a unique positive integer`);
            orders.add(entry["order"]);
        }
        if (entry["type"] !== undefined && entry["name"] !== undefined && lower(entry["type"]) !== lower(entry["name"])) {
            refuse(`${where}: conflicting type and name ("${text(entry["type"])}" and "${text(entry["name"])}")`);
        }
        const key = lower(entry["type"] ?? entry["name"]);
        if (!typeless && !FLOW_LOGIC_DEFINITIONS[key]) refuse(`${where}: unsupported flow logic type "${text(entry["type"] ?? entry["name"])}"`);
        const labels = ["condition_name", "conditionName", "label"].filter(name => entry[name] !== undefined);
        if (labels.some(name => typeof entry[name] !== "string") || new Set(labels.map(name => entry[name])).size > 1) {
            refuse(`${where}: conflicting or malformed condition label aliases`);
        }
        if (!typeless && !CONDITION_LOGIC.has(key) && (entry["condition"] !== undefined || labels.length)) {
            refuse(`${where}: condition fields are supported only on If, Else If and Do the following until`);
        }
        if (!typeless && entry["values"] !== undefined && !VALUE_LOGIC.has(key)) {
            refuse(`${where}: values are supported only on Set Flow Variables and Assign Subflow Outputs`);
        }
        if (entry["values"] !== undefined && (!isRecord(entry["values"]) || Object.values(entry["values"]).some(value => typeof value !== "string"))) {
            refuse(`${where}: values must be an object of strings (literals or data pills)`);
        }
        const inputs = entry["inputs"];
        if (inputs !== undefined && (!isRecord(inputs) || Object.values(inputs).some(value => !isScalar(value)))) {
            refuse(`${where}: inputs must be an object of strings, numbers, booleans or null`);
        }
        if (entry["condition"] !== undefined && typeof entry["condition"] !== "string") refuse(`${where}: condition must be a string`);
        if (isRecord(inputs) && inputs["condition"] !== undefined && entry["condition"] !== undefined && text(inputs["condition"]) !== entry["condition"]) {
            refuse(`${where}: conflicting condition and inputs.condition values`);
        }
        if (isRecord(inputs) && inputs["condition_name"] !== undefined && labels.length && text(inputs["condition_name"]) !== entry[labels[0]]) {
            refuse(`${where}: conflicting condition label and inputs.condition_name values`);
        }
        if (resolved && hasErrorHandling && (key === "top level try" || key === "top level catch")) {
            refuse(`${where}: explicit top-level error blocks conflict with errorHandling`);
        }
        checkLinks(entry, ["parent", "parentOrder", "parentUiId", "connectedTo", "connectedToOrder"], where);
    });
}

function validateSubflowEntries(subflows: Rec[], resolved: boolean): void {
    subflows.forEach((entry, index) => {
        const where = `Subflow ${index + 1}`;
        for (const key of Object.keys(entry)) {
            if (!SUBFLOW_ENTRY_KEYS.has(key)) refuse(`${where} field "${key}" is not supported`);
        }
        const target = entry["subflow"] ?? entry["subflowSysId"];
        if (!(target === undefined && !resolved && entry["order"] !== undefined) && !nonBlank(target)) refuse(`${where} requires subflow (name or sys_id)`);
        if (entry["subflow"] !== undefined && entry["subflowSysId"] !== undefined && text(entry["subflow"]) !== text(entry["subflowSysId"])) {
            refuse(`${where}: conflicting subflow and subflowSysId values`);
        }
        if (entry["order"] !== undefined && !isPositiveInteger(entry["order"])) refuse(`${where} order must be a positive integer`);
        if (resolved && entry["order"] === undefined) refuse(`${where} requires a positive integer order`);
        if (entry["insert"] !== undefined && typeof entry["insert"] !== "boolean") refuse(`${where} insert must be a boolean`);
        if (entry["inputs"] !== undefined && !isRecord(entry["inputs"])) refuse(`${where} inputs must be an object`);
        if (entry["comment"] !== undefined && typeof entry["comment"] !== "string") refuse(`${where} comment must be a string`);
        if (entry["waitForCompletion"] !== undefined && typeof entry["waitForCompletion"] !== "boolean") refuse(`${where} waitForCompletion must be a boolean`);
        checkLinks(entry, ["parent", "parentOrder", "parentUiId"], where);
    });
}

function validateTrigger(trigger: unknown, resolved: boolean): void {
    if (!isRecord(trigger)) refuse("Flow update trigger must be an object");
    for (const key of Object.keys(trigger)) {
        if (!TRIGGER_KEYS.has(key)) refuse(`Flow update trigger field "${key}" is not supported (allowed: type, table, condition, inputs)`);
    }
    if (trigger["type"] !== undefined && !nonBlank(trigger["type"])) refuse("Flow update trigger type must be a non-empty string");
    if (resolved && trigger["type"] !== undefined && !SUPPORTED_TRIGGER_TYPES.has(text(trigger["type"]))) {
        refuse(`Unsupported trigger.type "${text(trigger["type"])}" in a flow update; supported families are ${[...SUPPORTED_TRIGGER_TYPES].join(", ")}`);
    }
    if (trigger["table"] !== undefined && !nonBlank(trigger["table"])) refuse("Flow update trigger table must be a non-empty string");
    if (trigger["condition"] !== undefined && typeof trigger["condition"] !== "string") refuse("Flow update trigger condition must be a string");
    const inputs = trigger["inputs"];
    if (inputs !== undefined) {
        if (!isRecord(inputs)) refuse("Flow update trigger inputs must be an object");
        if (!Object.keys(inputs).length) refuse("Flow update trigger inputs must contain at least one declared input");
        if (Object.values(inputs).some(value => !isScalar(value))) refuse("Flow update trigger input values must be scalars (string, number, boolean or null)");
        const conditionKeys = Object.keys(inputs).filter(key => CONDITION_INPUT_NAMES.includes(key));
        if (trigger["condition"] !== undefined && conditionKeys.length) {
            refuse(`Specify the trigger condition either as trigger.condition or trigger.inputs.${conditionKeys[0]}, not both`);
        }
        if (inputs["condition"] !== undefined && typeof inputs["condition"] !== "string") refuse("Flow update trigger.inputs.condition must be a string");
    }
    if (resolved) {
        if (trigger["table"] === undefined && trigger["condition"] === undefined && inputs === undefined) {
            refuse("Flow update trigger must specify table, condition and/or inputs");
        }
        for (const condition of [trigger["condition"], isRecord(inputs) ? inputs["condition"] : undefined]) {
            if (typeof condition === "string" && condition) {
                try {
                    parseSimpleCondition(condition);
                } catch (error) {
                    refuse(`Flow update trigger condition "${condition}" is outside the simple subset. ${errorText(error)}`);
                }
            }
        }
    }
}

function validateActions(actions: Rec[]): void {
    actions.forEach((action, index) => {
        const where = `Update action ${index + 1}`;
        for (const key of Object.keys(action)) {
            if (!ACTION_ENTRY_KEYS.has(key)) refuse(`${where} field "${key}" is not supported; caller-supplied identities are not accepted`);
        }
        checkLinks(action, ["parent", "parentOrder", "parentUiId"], where);
        if (action["order"] !== undefined && !isPositiveInteger(action["order"])) refuse(`${where} order must be a positive integer`);
        if (action["type"] !== undefined && !nonBlank(action["type"])) refuse(`${where} type must be a non-empty string`);
        if (action["order"] === undefined && action["type"] === undefined) refuse(`${where} needs the order of the step, or its name as type`);
        if (action["inputs"] !== undefined && !isRecord(action["inputs"])) refuse(`${where} inputs must be an object`);
    });
}

function stringList(value: unknown, key: string, allowNumbers: boolean): string[] {
    const items = Array.isArray(value) ? (value as unknown[]) : [value];
    if (!items.length || items.some(item => !(nonBlank(item) || (allowNumbers && isPositiveInteger(item))))) {
        refuse(`Flow update ${key} must be a non-empty ${allowNumbers ? "order, identity" : "string"} or a list of them`);
    }
    return items.map(item => text(item).trim());
}

/**
 * Check an update manifest's shape and normalise it. Pure; reads and sends nothing.
 *
 * Refuses: anything but an object; a key outside `name, description, type, runAs, scope, trigger, actions,
 * subflows, subFlows, stages, stageTemplate, stageSet, flowVariables, variables, flowLogics, logic,
 * deleteSteps, delete, deleteOrders, errorHandling, errorHandler, inputs, outputs, deleteInputs,
 * deleteOutputs`; two spellings of one concept; `trigger` keys other than `type, table, condition,
 * inputs`, non-scalar trigger input values, or a condition given both as `trigger.condition` and inside
 * `trigger.inputs`; action keys other than `order, type, inputs, parent, parentOrder, parentUiId`, an
 * action with neither order nor type; `inputs`/`outputs` entries without a name; blank
 * `deleteInputs`/`deleteOutputs`; more than one subflow entry with `insert: true`; both `stages` and a
 * stage template; an invalid `errorHandling`; a manifest with no editable key.
 *
 * With `resolved` (after {@link reduceFlowManifest}): every logic and subflow entry has an order; the
 * trigger names a supported family, has a change, and its condition is one predicate of the simple subset
 * (`parseSimpleCondition`); a subflow insertion is the only change.
 *
 * @returns The manifest with alias keys folded (`subflows`, `logic`, `flowVariables`, `deleteSteps` as
 *   strings, `errorHandling`, `stageTemplate`); step entries are kept as given.
 * @throws FlowUpdateError `invalid_input` naming the first problem.
 */
export function validateFlowUpdateManifest(manifest: unknown, options: { resolved?: boolean } = {}): FlowUpdateManifest {
    const resolved = options.resolved === true;
    if (!isRecord(manifest)) refuse("Flow update manifest must be a JSON object");
    for (const key of Object.keys(manifest)) {
        if (!UPDATE_KEYS.has(key)) {
            refuse(`Flow update field "${key}" is not supported; editable: trigger, actions, subflows, deleteSteps, flowVariables, logic, ` +
                "stages, stageTemplate, errorHandling, inputs, outputs, deleteInputs, deleteOutputs");
        }
    }
    const raw: Rec = { ...manifest };
    for (const [canonical, spellings] of ALIASES) {
        const given = spellings.filter(key => raw[key] !== undefined);
        if (given.length > 1) refuse(`Specify ${given.join(" or ")}, not both`);
        if (given.length === 1 && given[0] !== canonical) {
            raw[canonical] = raw[given[0]];
            delete raw[given[0]];
        }
    }
    for (const key of ["name", "description", "type", "runAs"]) {
        if (raw[key] !== undefined && typeof raw[key] !== "string") refuse(`Flow update ${key} must be a string`);
    }
    if (raw["scope"] !== undefined && !nonBlank(raw["scope"])) refuse("Flow update scope must not be empty");

    for (const field of ["inputs", "outputs"]) {
        const list = arrayOf(raw, field);
        list?.forEach((item, index) => {
            if (!nonBlank(item["name"])) refuse(`Flow update ${field} entry ${index + 1} requires a non-empty name`);
        });
    }
    for (const field of ["deleteInputs", "deleteOutputs"]) {
        if (raw[field] !== undefined) raw[field] = stringList(raw[field], field, false);
    }
    if (raw["deleteSteps"] !== undefined) raw["deleteSteps"] = stringList(raw["deleteSteps"], "deleteSteps", true);

    const hasErrorHandling = raw["errorHandling"] !== undefined;
    const logic = arrayOf(raw, "logic");
    if (logic) validateLogicEntries(logic, resolved, hasErrorHandling);
    const subflows = arrayOf(raw, "subflows");
    if (subflows) validateSubflowEntries(subflows, resolved);
    const variables = arrayOf(raw, "flowVariables");
    variables?.forEach((entry, index) => {
        for (const key of Object.keys(entry)) {
            if (!VARIABLE_ENTRY_KEYS.has(key)) refuse(`Flow variable ${index + 1} field "${key}" is not supported`);
        }
        if (!nonBlank(entry["name"] ?? entry["label"])) refuse(`Flow variable ${index + 1} requires a non-empty name`);
    });

    const inserting = (subflows ?? []).filter(entry => entry["insert"] === true);
    if (inserting.length > 1) {
        refuse("A flow update may insert one subflow in the middle of the flow at a time; split the insertions into separate updates");
    }
    if (inserting.length && resolved) {
        if ((subflows ?? []).length > 1) {
            refuse("A subflow insertion shifts existing step orders and cannot be combined with another subflow entry; send the insertion as its own update");
        }
        const conflicting = EDITABLE_KEYS.filter(key => key !== "subflows" && raw[key] !== undefined);
        if (conflicting.length) {
            refuse(`A subflow insertion shifts existing step orders and cannot be combined with ${conflicting.join(", ")} in one manifest; send the insertion as its own update`);
        }
    }

    if (raw["trigger"] !== undefined) validateTrigger(raw["trigger"], resolved);
    const actions = arrayOf(raw, "actions");
    if (actions) validateActions(actions);
    if (!EDITABLE_KEYS.some(key => raw[key] !== undefined)) {
        refuse("Flow update manifest must specify trigger, actions, logic, subflows, deleteSteps, flowVariables, stages, errorHandling, inputs or outputs");
    }
    const stages = arrayOf(raw, "stages");
    stages?.forEach((stage, index) => {
        for (const key of Object.keys(stage)) {
            if (!STAGE_ENTRY_KEYS.has(key)) refuse(`Stage ${index + 1} field "${key}" is not supported`);
        }
        if (stage["stageId"] === undefined && !nonBlank(stage["label"])) refuse(`Stage ${index + 1} needs a label (or the stageId of a saved stage)`);
    });
    if (raw["stageTemplate"] !== undefined && !nonBlank(raw["stageTemplate"])) refuse("Flow update stageTemplate must be a non-empty string");
    if (stages !== undefined && raw["stageTemplate"] !== undefined) {
        refuse("Flow update takes stages or a stage template, not both; rename the stage entries to change them");
    }
    if (hasErrorHandling) {
        try {
            validateErrorHandling(raw["errorHandling"]);
        } catch (error) {
            refuse(errorText(error));
        }
    }
    return raw;
}

// ================================================================
// Reduction (pure)
// ================================================================

interface SavedStep {
    step: Rec;
    kind: StepKind;
    ui: string;
    id: string;
    /** The trailing order (`2➛1` is 1), as exported. */
    order: number | null;
    names: string[];
}

function savedSteps(definition: Rec): SavedStep[] {
    const steps: SavedStep[] = [];
    const add = (kind: StepKind, names: (step: Rec) => unknown[]): void => {
        for (const step of stepsOfKind(definition, kind)) {
            steps.push({ step, kind, ui: uiOf(step), id: idOf(step), order: trailingStepOrder(step["order"]), names: names(step).map(text).filter(Boolean) });
        }
    };
    const nested = (step: Rec, key: string): Rec => (isRecord(step[key]) ? step[key] : {});
    add("action", step => [nested(step, "actionType")["name"], step["actionTypeName"], step["name"], step["internalName"],
        nested(step, "actionType")["internalName"], nested(step, "actionType")["internal_name"], step["actionTypeSysId"], step["action_type_sys_id"],
        nested(step, "actionType")["id"], nested(step, "actionType")["sysId"], nested(step, "actionType")["sys_id"]]);
    add("logic", step => [nested(step, "flowLogicDefinition")["name"], logicKeyOf(step)]);
    add("subflow", step => [nested(step, "subFlow")["name"], nested(step, "subflow")["name"], step["subflowName"], step["name"], step["subflowSysId"],
        nested(step, "subFlow")["id"], nested(step, "subflow")["sysId"]]);
    return steps.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/** One step entry as field names and values, whichever spelling it used. */
function entryFields(entry: unknown): Rec {
    if (!isRecord(entry)) return {};
    const skip = new Set(["order", "type", "name", "subflow", "subflowSysId", "insert", "inputs", "values", "condition_name", "conditionName",
        "label", "parent", "parentUiId", "parentOrder", "connectedTo", "connectedToOrder"]);
    const rest = Object.fromEntries(Object.entries(entry).filter(([key]) => !skip.has(key)));
    const inputs = isRecord(entry["inputs"]) ? entry["inputs"] : {};
    const values = isRecord(entry["values"]) ? entry["values"] : {};
    const spelled: Rec = {
        label: entry["label"] ?? entry["condition_name"] ?? entry["conditionName"] ?? inputs["condition_name"],
        parentOrder: entry["parentUiId"] ?? entry["parentOrder"] ?? entry["parent"],
        connectedToOrder: entry["connectedToOrder"] ?? entry["connectedTo"]
    };
    return { ...rest, ...inputs, ...values, ...Object.fromEntries(Object.entries(spelled).filter(([, value]) => value !== undefined)) };
}

function describeStep(entry: SavedStep): string {
    return `${entry.order ?? "?"} ${entry.names[0] || entry.kind}`;
}

/** The input field a value is compared and written as (type from `parameter.type`, else `type`). */
function fieldType(field: Rec | undefined): string {
    if (!field) return "";
    const parameter = isRecord(field["parameter"]) ? field["parameter"] : {};
    return lower(parameter["type"] ?? field["type"]);
}

/**
 * A value in the form both sides are compared in: booleans of a boolean-typed input as `1`/`0`, a
 * `template_value` object encoded (`field=value^...`, `^` doubled), other objects as JSON.
 */
function canonical(value: unknown, field?: Rec): string {
    if (value === undefined || value === null) return "";
    if (typeof value === "object") {
        if (fieldType(field) === "template_value" && isRecord(value)) {
            try {
                return encodeTemplateValue(value, "", text(field?.["name"])) ?? "";
            } catch {
                return JSON.stringify(value);
            }
        }
        return JSON.stringify(value);
    }
    return field ? textInput(value, field) : text(value);
}

/**
 * Reduce an update manifest to what differs from the saved flow. Pure: reads only its arguments.
 *
 * The saved definition is exported with `exportDefinitionToManifest` (its `origins` map ties each saved
 * step to its manifest entry), then each part of the manifest keeps only what differs:
 *
 * - `name`, `description`, `type`, `runAs` must equal the saved values (else refused) and are dropped;
 *   either of `name` / `type` marks a whole-flow manifest, whose omissions are reported, never deleted.
 * - Steps are matched by `order` within their kind, or by name when no order is given and one saved
 *   step has that name; an unknown order is a new step and needs its type. Values compare in the exported
 *   form: step pills by order (`{{step_2.x}}`) or identity, booleans of boolean inputs as `1`/`0`,
 *   `template_value` objects encoded with `^` doubled.
 * - A logic block's `values` group or `connectedTo` cannot change in place: refused with the replace
 *   instruction (list its order in `deleteSteps` and keep the entry).
 * - `deleteSteps` targets must exist; a deleted step whose order has a differing entry is a replacement;
 *   a step that stays must not keep using a deleted one (as a pill or as its parent).
 * - Flow variables can only be added (a matching one must be identical); stages may change `label`,
 *   `value`, `order`, `componentIndexes`, and when one is inserted every other saved stage is re-listed
 *   by `stageId` (an insert replaces the flow's stage list).
 * - A trigger `type` other than the saved family is refused (it would replace the trigger instance).
 *
 * @param definition The saved definition (`FlowUpdater.readDefinition`)
 * @param input A manifest ({@link validateFlowUpdateManifest} is applied)
 * @throws FlowUpdateError `invalid_input` for every refusal above.
 */
export function reduceFlowManifest(definition: Rec, input: unknown, options: FlowManifestReduceOptions = {}): FlowManifestReduction {
    if (!isRecord(definition)) refuse("The saved flow definition is required (FlowUpdater.readDefinition)");
    const validated = validateFlowUpdateManifest(input);
    const flowSysId = isFlowSysId(text(definition["id"])) ? text(definition["id"]) : undefined;
    const fail = (message: string): never => refuse(message, flowSysId);
    const origins = new Map<Rec, FlowManifestStepEntry>();
    const current: FlowManifest = exportDefinitionToManifest(definition, options.flow ?? {}, { origins, flowVariableRows: options.flowVariableRows }).manifest;
    const steps = savedSteps(definition);
    const stepRefs: FlowExportStepRef[] = steps.filter(entry => entry.order !== null && entry.ui).map(entry => ({ ui: entry.ui, order: entry.order }));
    const manifest: Rec = { ...validated };
    const logicEdits: FlowLogicEdit[] = [];
    const stepEdits: FlowStepEdit[] = [];
    const matched = new Map<string, Rec>();
    const keptValues: string[] = [];
    const whole = validated.name !== undefined || validated.type !== undefined;
    const deletes = new Set((validated.deleteSteps ?? []).map(String));
    const listed = steps.length ? `The flow's steps are ${steps.map(describeStep).join(", ")}` : "The flow has no steps";
    const currentRec = current as unknown as Rec;

    for (const key of ["name", "description", "type", "runAs"]) {
        if (manifest[key] === undefined) {
            if (whole && currentRec[key] !== undefined) keptValues.push(key);
            continue;
        }
        const saved = currentRec[key] ?? (key === "runAs" ? "user" : "");
        if (text(manifest[key]) !== text(saved)) {
            fail(`A flow update does not change a flow's ${key} (${JSON.stringify(saved)} to ${JSON.stringify(manifest[key])}); change it in Flow Designer, or leave ${key} as exported`);
        }
        delete manifest[key];
    }
    delete manifest["scope"];

    const isDeleted = (entry: SavedStep): boolean => [entry.order, entry.ui, entry.id].some(value => value !== null && value !== "" && deletes.has(String(value)));
    const deleted = steps.filter(isDeleted);
    const unknown = [...deletes].filter(target => !steps.some(entry => [entry.order, entry.ui, entry.id].some(value => value !== null && value !== "" && String(value) === target)));
    if (unknown.length) fail(`This flow has no step ${unknown.join(", ")} to delete. ${listed}`);
    const hasPillOf = (value: unknown, entry: SavedStep): boolean => {
        const raw = typeof value === "string" ? value : JSON.stringify(value) ?? "";
        return (entry.order !== null && raw.includes(`{{step_${entry.order}.`)) || (entry.ui !== "" && raw.includes(`{{${entry.ui}.`));
    };
    const usesDeleted = (value: unknown): SavedStep | undefined => deleted.find(entry => hasPillOf(value, entry));
    const linksDeleted = (order: unknown): SavedStep | undefined => deleted.find(entry => order !== undefined && order !== null && entry.order !== null && String(entry.order) === text(order));

    const listsOf = (kind: StepKind): Rec[] => records(manifest[kind === "action" ? "actions" : kind === "logic" ? "logic" : "subflows"]);
    const replaced = new Set<SavedStep>();
    const uses = (entry: SavedStep, target: SavedStep): boolean => Object.entries(entryFields(origins.get(entry.step)))
        .some(([field, value]) => (LINKS.includes(field) ? text(value) === String(target.order) : hasPillOf(value, target)));
    for (let before = -1; before !== replaced.size;) {
        before = replaced.size;
        for (const entry of deleted) {
            for (const kind of ["action", "logic", "subflow"] as const) {
                for (const wanted of listsOf(kind)) {
                    if (wanted["insert"] !== true && wanted["order"] === entry.order
                        && (kind !== entry.kind || !isDeepStrictEqual(origins.get(entry.step), wanted) || [...replaced].some(target => target !== entry && uses(entry, target)))) {
                        replaced.add(entry);
                    }
                }
            }
        }
    }

    const pillForm = (value: string): string => pillsByOrder(value, stepRefs).replace(/\{\{(\d+)\./g, "{{step_$1.");
    const same = (wanted: unknown, saved: unknown, field?: Rec): boolean =>
        pillForm(canonical(wanted, field)) === pillForm(canonical(saved, field)) && !usesDeleted(saved);
    const changedValues = (wanted: unknown, saved: unknown, fieldOf: (name: string) => Rec | undefined = () => undefined, known?: string[]): Rec => {
        const savedValues = isRecord(saved) ? saved : {};
        return Object.fromEntries(Object.entries(isRecord(wanted) ? wanted : {})
            .filter(([name, value]) => (known && !known.includes(name)) || !same(value, savedValues[name], fieldOf(name))));
    };
    const find = (kind: StepKind, wanted: Rec, name: string | undefined, where: string): (SavedStep & { mismatch: boolean }) | undefined => {
        const named = (entry: SavedStep): boolean => name !== undefined && entry.names.some(candidate => lower(candidate) === lower(name));
        if (wanted["order"] === undefined) {
            const matches = steps.filter(entry => entry.kind === kind && named(entry));
            if (matches.length === 1) return { ...matches[0], mismatch: false };
            return fail(matches.length
                ? `${where} "${name}" is at orders ${matches.map(entry => entry.order).join(", ")}; give the order of the one to change`
                : `${where} "${name}" is not in this flow, and a new step needs an order. ${listed}`);
        }
        const atOrder = steps.filter(entry => entry.order === wanted["order"]);
        let found = atOrder.filter(entry => entry.kind === kind);
        if (found.length > 1) found = found.filter(entry => !matched.has(entry.ui) && isDeepStrictEqual(origins.get(entry.step), wanted)).slice(0, 1);
        if (!found.length && atOrder.filter(entry => entry.kind === kind).length > 1) {
            fail(`Order ${text(wanted["order"])} names ${atOrder.length} nested steps; change those in Flow Designer`);
        }
        if (!found.length && atOrder.length && !atOrder.every(isDeleted)) fail(`${where} is at order ${text(wanted["order"])}, which is ${describeStep(atOrder[0])}. ${listed}`);
        return found[0] ? { ...found[0], mismatch: name !== undefined && !named(found[0]) } : undefined;
    };
    const parentChange = (wanted: Rec, entry: SavedStep, saved: Rec): Rec => {
        const parent = wanted["parentUiId"] ?? wanted["parentOrder"] ?? wanted["parent"];
        if (parent === undefined) return {};
        if (linksDeleted(saved["parentOrder"])) return { parentOrder: parent };
        if (text(parent) === text(saved["parentOrder"]) || text(parent) === text(entry.step["parent"] ?? entry.step["parentUiId"])) return {};
        return { parentOrder: parent };
    };
    const wrongStep = (entry: SavedStep, wanted: Rec, where: string, name: unknown): never =>
        fail(`${where} says order ${text(wanted["order"])} is ${JSON.stringify(name)}, but it is ${describeStep(entry)}. ${listed}. To replace it, add ${text(wanted["order"])} to deleteSteps`);

    const reduce = (key: string, kind: StepKind, nameOf: (wanted: Rec) => string | undefined,
        diff: (wanted: Rec, entry: SavedStep & { mismatch: boolean }, saved: Rec, where: string) => Rec | null): void => {
        if (!Array.isArray(manifest[key])) return;
        const rest: Rec[] = [];
        for (const [index, wanted] of records(manifest[key]).entries()) {
            const where = `${kind === "action" ? "Action" : kind === "logic" ? "Logic" : "Subflow"} ${index + 1}`;
            const name = nameOf(wanted);
            const entry = wanted["insert"] === true ? undefined : find(kind, wanted, name, where);
            if (!entry) {
                if (name === undefined) {
                    fail(`${where} is at order ${text(wanted["order"])}, which no step has, and a new step needs its ${kind === "subflow" ? "subflow" : "type"}. ${listed}`);
                }
                rest.push(wanted);
                continue;
            }
            if (matched.has(entry.ui)) fail(`Order ${text(entry.order)} is given twice; combine its changes in one entry`);
            matched.set(entry.ui, wanted);
            const saved = (origins.get(entry.step) ?? {}) as Rec;
            if (isDeleted(entry)) {
                const original = steps.find(step => step.ui === entry.ui);
                if (wanted["order"] === undefined || replaced.has(original)) {
                    rest.push({ order: entry.order, ...(name === undefined ? { [kind === "subflow" ? "subflow" : "type"]: entry.names[0] } : {}), ...wanted });
                }
                continue;
            }
            if (whole) {
                const given = entryFields(wanted);
                keptValues.push(...Object.keys(entryFields(saved)).filter(field => !Object.hasOwn(given, field)).map(field => `step ${text(entry.order)} ${field}`));
            }
            const change = diff({ order: entry.order, ...wanted }, entry, saved, where);
            if (change) rest.push(change);
        }
        if (rest.length) manifest[key] = rest;
        else delete manifest[key];
    };

    reduce("actions", "action", wanted => (wanted["type"] === undefined ? undefined : text(wanted["type"])), (wanted, entry, saved) => {
        const fields = new Map(records(entry.step["inputs"]).map(field => [text(field["name"]), field]));
        const inputs = changedValues(wanted["inputs"], saved["inputs"], name => fields.get(name), [...fields.keys()]);
        const parent = parentChange(wanted, entry, saved);
        if (!Object.keys(inputs).length && !Object.keys(parent).length && !entry.mismatch) return null;
        const change: Rec = { order: entry.order, type: wanted["type"] ?? entry.names[0], inputs, ...parent };
        stepEdits.push({ kind: "action", uiUniqueIdentifier: entry.ui, order: entry.order, entry: change, lookup: entry.mismatch });
        return change;
    });

    reduce("logic", "logic", wanted => (wanted["type"] ?? wanted["name"]) === undefined ? undefined : text(wanted["type"] ?? wanted["name"]), (wanted, entry, saved, where) => {
        if (entry.mismatch) wrongStep(entry, wanted, where, wanted["type"] ?? wanted["name"]);
        const label = wanted["condition_name"] ?? wanted["conditionName"] ?? wanted["label"];
        const wantedInputs: Rec = {
            ...(isRecord(wanted["inputs"]) ? wanted["inputs"] : {}),
            ...(wanted["condition"] === undefined ? {} : { condition: wanted["condition"] }),
            ...(label === undefined ? {} : { condition_name: label })
        };
        const key = logicKeyOf(entry.step) ?? "";
        const savedInputs = CONDITION_LOGIC.has(key) ? { condition: saved["condition"], condition_name: saved["label"] } : saved["inputs"];
        const fields = records(entry.step["inputs"]);
        const inputs = changedValues(wantedInputs, savedInputs, name => fields.find(field => field["name"] === name));
        const parent = parentChange(wanted, entry, saved);
        const connected = wanted["connectedToOrder"] ?? wanted["connectedTo"];
        const wantedValues = wanted["values"];
        const savedValues = isRecord(saved["values"]) ? saved["values"] : {};
        const changed = [
            isRecord(wantedValues) && (Object.keys(changedValues(wantedValues, savedValues)).length
                || Object.keys(savedValues).some(name => !Object.hasOwn(wantedValues, name))) ? "values" : "",
            connected !== undefined && (linksDeleted(saved["connectedToOrder"])
                || (text(connected) !== text(saved["connectedToOrder"]) && text(connected) !== text(entry.step["connectedTo"]))) ? "connection" : ""
        ].filter(Boolean);
        if (!Object.keys(inputs).length && !Object.keys(parent).length && !changed.length) return null;
        if (changed.length) {
            fail(`${where} changes the ${changed.join(" and ")} of ${describeStep(entry)}, which a flow update cannot do in place. ` +
                `Replace the step by adding ${text(entry.order)} to deleteSteps and keeping this entry`);
        }
        for (const [name, value] of Object.entries(inputs)) {
            if (!isScalar(value)) fail(`${where} input ${name} must be a string, number, boolean or null`);
        }
        logicEdits.push({
            uiUniqueIdentifier: entry.ui,
            order: entry.order,
            type: entry.names[0] ?? key,
            inputs: inputs as Record<string, string | number | boolean | null>,
            ...(parent["parentOrder"] !== undefined ? { parentOrder: parent["parentOrder"] as number | string } : {})
        });
        return null;
    });

    reduce("subflows", "subflow", wanted => (wanted["subflow"] ?? wanted["subflowSysId"]) === undefined ? undefined : text(wanted["subflow"] ?? wanted["subflowSysId"]),
        (wanted, entry, saved, where) => {
            const target = wanted["subflow"] ?? wanted["subflowSysId"];
            const sysIdLike = (value: unknown): boolean => /^[0-9a-f]{32}$/i.test(text(value));
            const lookup = entry.mismatch && [target, entry.names.find(name => !sysIdLike(name)) ?? entry.names[0]].some(sysIdLike);
            if (entry.mismatch && !lookup) wrongStep(entry, wanted, where, target);
            const fields = records(entry.step["inputs"]);
            const inputs = changedValues(wanted["inputs"], saved["inputs"], name => fields.find(field => field["name"] === name), fields.map(field => text(field["name"])));
            const rest: Rec = {
                ...parentChange(wanted, entry, saved),
                ...(wanted["comment"] !== undefined && wanted["comment"] !== text(entry.step["comment"]) ? { comment: wanted["comment"] } : {}),
                ...(wanted["waitForCompletion"] !== undefined && text(wanted["waitForCompletion"]) !== text(saved["waitForCompletion"] ?? entry.step["waitForCompletion"]) ? { waitForCompletion: wanted["waitForCompletion"] } : {})
            };
            if (!Object.keys(inputs).length && !Object.keys(rest).length && !lookup) return null;
            const change: Rec = { order: entry.order, subflow: target ?? entry.names[0], inputs, ...rest };
            stepEdits.push({ kind: "subflow", uiUniqueIdentifier: entry.ui, order: entry.order, entry: change, lookup });
            return change;
        });

    // Trigger: shortcuts and inputs compared with the saved raw values.
    const savedTrigger = records(definition["triggerInstances"])[0];
    const savedTriggerValues: Rec = {};
    for (const field of records(savedTrigger?.["inputs"])) {
        const name = text(field["name"]);
        if (name) savedTriggerValues[name] = text(inputRawValue(field));
    }
    for (const name of CONDITION_INPUT_NAMES) {
        if (typeof savedTriggerValues[name] === "string") savedTriggerValues[name] = text(savedTriggerValues[name]).replace(/\^EQ$/, "");
    }
    const tableName = Object.keys(savedTriggerValues).find(name => TABLE_INPUT_NAMES.includes(name));
    const conditionName = Object.keys(savedTriggerValues).find(name => CONDITION_INPUT_NAMES.includes(name));
    if (whole && current.trigger) {
        const exported: Rec = { ...current.trigger, ...(current.trigger.inputs ?? {}) };
        const given: Rec = isRecord(manifest["trigger"]) ? { ...manifest["trigger"], ...(isRecord(manifest["trigger"]["inputs"]) ? manifest["trigger"]["inputs"] : {}) } : {};
        keptValues.push(...Object.keys(exported).filter(key => !["type", "inputs"].includes(key) && !Object.hasOwn(given, key)).map(key => `trigger ${key}`));
    }
    if (isRecord(manifest["trigger"])) {
        const { type, inputs, ...shortcuts } = manifest["trigger"];
        const saved: Rec = { ...savedTriggerValues, table: tableName ? savedTriggerValues[tableName] : undefined, condition: conditionName ? savedTriggerValues[conditionName] : undefined };
        const changed = changedValues(shortcuts, saved);
        const changedInputs = changedValues(inputs, saved, () => undefined, Object.keys(savedTriggerValues));
        if (Object.keys(changedInputs).length) changed["inputs"] = changedInputs;
        const savedFamily = savedTrigger ? triggerFamily(savedTrigger) : "";
        if (type !== undefined && text(type) !== savedFamily) {
            fail(`Trigger family "${text(type)}" does not match the saved "${savedFamily || "unknown"}" trigger; a family change would replace the trigger ` +
                "instance and is not supported. Edit inputs within the saved family, or create a new flow");
        }
        if (Object.keys(changed).length) manifest["trigger"] = changed;
        else delete manifest["trigger"];
    }

    // Named parts a whole-flow manifest no longer lists.
    const leftOut = (kind: string, savedList: Rec[], wantedList: unknown, names: string[], removed: string[] = []): void => {
        if (!whole) return;
        const wanted = records(wantedList);
        keptValues.push(...savedList
            .filter(saved => !wanted.some(entry => names.some(key => entry[key] !== undefined && lower(entry[key]) === lower(saved[key]))) && !removed.includes(text(saved["name"])))
            .map(saved => `${kind} ${text(saved["name"] ?? saved["label"])}`));
    };
    leftOut("flow variable", (current.flowVariables ?? []) as unknown as Rec[], manifest["flowVariables"], ["name", "label", "uiUniqueIdentifier"]);
    leftOut("stage", stageList(definition).filter(stage => text(stage["label"])).map(stage => ({ stageId: text(stage["stageId"]), value: text(stage["value"]), label: text(stage["label"]) })),
        manifest["stages"], ["stageId", "value", "label"]);
    leftOut("input", (current.inputs ?? []) as unknown as Rec[], manifest["inputs"], ["name"], validated.deleteInputs ?? []);
    leftOut("output", (current.outputs ?? []) as unknown as Rec[], manifest["outputs"], ["name"], validated.deleteOutputs ?? []);

    if (Array.isArray(manifest["flowVariables"])) {
        const savedVariables = (current.flowVariables ?? []) as unknown as Rec[];
        const added = records(manifest["flowVariables"]).filter(wanted => {
            const name = lower(wanted["name"] ?? wanted["label"]);
            const saved = savedVariables.find(candidate => lower(candidate["name"]) === name
                || (wanted["uiUniqueIdentifier"] !== undefined && text(candidate["uiUniqueIdentifier"]) === text(wanted["uiUniqueIdentifier"])));
            if (!saved) return true;
            const fallback = (key: string): unknown => {
                if (key === "mandatory" || key === "readonly") return false;
                if (key === "type_label") return resolveFlowVariableType(text(saved["type"]) || undefined).label;
                if (key === "label") return saved["name"];
                return undefined;
            };
            const changed = Object.keys(wanted).filter(key => text(wanted[key]) !== text(saved[key] ?? fallback(key)));
            if (changed.length) {
                fail(`Flow variable "${text(saved["name"])}" already exists, and a flow update does not change its ${changed.join(", ")}; change it in Flow Designer, ` +
                    "or give a new variable its own name and no uiUniqueIdentifier");
            }
            return false;
        });
        if (added.length) manifest["flowVariables"] = added;
        else delete manifest["flowVariables"];
    }

    for (const key of ["inputs", "outputs"]) {
        if (!Array.isArray(manifest[key])) continue;
        const raw = firstList(definition, key === "inputs" ? ["inputs", "flowInputs"] : ["outputs", "flowOutputs"]);
        const exported = (currentRec[key] ?? []) as Rec[];
        const changed = records(manifest[key]).filter(wanted => {
            const saved: Rec = { mandatory: false, ...raw.find(field => field["name"] === wanted["name"]), ...exported.find(field => field["name"] === wanted["name"]) };
            return saved["name"] === undefined || Object.entries(wanted).some(([name, value]) => (value && typeof value === "object"
                ? JSON.stringify(value) !== JSON.stringify(saved[name]) : text(value) !== text(saved[name])));
        });
        if (changed.length) manifest[key] = changed;
        else delete manifest[key];
    }

    if (Array.isArray(manifest["stages"])) {
        const saved = stageList(definition);
        const used = new Set<Rec>();
        const planned = records(manifest["stages"]).map((wanted): { wanted: Rec; inserted: boolean; changed: boolean; stage?: Rec } => {
            const stage = saved.find(candidate => (wanted["stageId"] !== undefined
                ? text(candidate["stageId"]) === text(wanted["stageId"])
                : !used.has(candidate) && (wanted["value"] !== undefined ? text(candidate["value"]) === text(wanted["value"]) : text(candidate["label"]) === text(wanted["label"]))));
            if (!stage) {
                if (wanted["stageId"] !== undefined) fail(`This flow has no stage ${text(wanted["stageId"])}; omit stageId to insert a new stage`);
                return { wanted, inserted: true, changed: false, stage: undefined };
            }
            used.add(stage);
            const fixed = Object.keys(wanted).find(key => !["stageId", "label", "value", "order", "componentIndexes", "system"].includes(key)
                && JSON.stringify(wanted[key]) !== JSON.stringify(stage[key]));
            if (fixed) fail(`A flow update does not change the ${fixed} of stage "${text(stage["label"])}"; change it in Flow Designer`);
            const changed = Object.fromEntries(["label", "value", "order", "componentIndexes"]
                .filter(key => wanted[key] !== undefined && JSON.stringify(key === "componentIndexes" ? numberList(stage[key]) : text(stage[key]))
                    !== JSON.stringify(key === "componentIndexes" ? wanted[key] : text(wanted[key])))
                .map(key => [key, wanted[key]]));
            return { wanted: { stageId: text(stage["stageId"]), ...changed }, stage, inserted: false, changed: Object.keys(changed).length > 0 };
        });
        const inserting = planned.some(entry => entry.inserted);
        const rest = planned.filter(entry => entry.inserted || entry.changed || inserting)
            .map(entry => (entry.inserted || entry.changed ? entry.wanted : { ...entry.wanted, label: text(entry.stage?.["label"]) }));
        if (rest.length) manifest["stages"] = rest;
        else delete manifest["stages"];
    }

    // A step that stays must not go on using one that goes, whether the manifest lists it or not.
    for (const entry of steps.filter(step => !isDeleted(step))) {
        const given = entryFields(matched.get(entry.ui));
        for (const [field, value] of Object.entries(entryFields(origins.get(entry.step)))) {
            const gone = LINKS.includes(field) ? linksDeleted(value) : usesDeleted(value);
            if (gone && !Object.hasOwn(given, field)) {
                fail(`Step ${describeStep(entry)} uses step ${describeStep(gone)}, which deleteSteps removes. ` +
                    (LINKS.includes(field)
                        ? `Give step ${text(entry.order)} another ${field}, which must be a logic step (a flow update cannot move a step out to the top level)`
                        : `Give step ${text(entry.order)} a new ${field}`) + ", or delete it too");
            }
        }
    }
    const keptSteps: FlowKeptStep[] = whole
        ? steps.filter(entry => origins.has(entry.step) && !matched.has(entry.ui) && !isDeleted(entry) && entry.order !== null)
            .map(entry => ({ order: entry.order, kind: entry.kind, name: entry.names[0] || "" }))
        : [];
    return { manifest, logicEdits, stepEdits, keptSteps, keptValues, whole };
}

// ================================================================
// Planning
// ================================================================

interface NewAction {
    entry: Rec;
    order: number;
    ui: string;
    resolved?: ResolvedActionType;
    definition?: FlowActionDefinitionResult;
    name: string;
}

interface NewSubflow {
    entry: Rec;
    order: number;
    ui: string;
    resolved?: ResolvedSubflow;
}

/** Fold `parentUiId` / `parentOrder` / `parent` into a plan link: an order (number) or an identity. */
function linkOf(entry: Rec, keys: readonly string[] = ["parentUiId", "parentOrder", "parent"]): { order?: number; uiId?: string } {
    for (const key of keys) {
        const value = entry[key];
        if (value === undefined) continue;
        if (isPositiveInteger(value)) return { order: value };
        const raw = text(value).trim();
        if (/^[1-9]\d*$/.test(raw)) return { order: Number(raw) };
        if (raw) return { uiId: raw };
    }
    return {};
}

function logicSpecOf(entry: Rec): FlowLogicSpec {
    const spec: FlowLogicSpec = { order: entry["order"] as number, type: text(entry["type"] ?? entry["name"]).trim() };
    const parent = linkOf(entry);
    if (parent.order !== undefined) spec.parentOrder = parent.order;
    if (parent.uiId !== undefined) spec.parentUiId = parent.uiId;
    const connection = linkOf(entry, ["connectedTo", "connectedToOrder"]);
    if (connection.order !== undefined) spec.connectedToOrder = connection.order;
    if (connection.uiId !== undefined) spec.connectedTo = connection.uiId;
    if (entry["condition"] !== undefined) spec.condition = entry["condition"] as string;
    const label = entry["condition_name"] ?? entry["conditionName"] ?? entry["label"];
    if (label !== undefined) spec.label = label as string;
    if (entry["values"] !== undefined) spec.values = entry["values"] as Record<string, string>;
    if (entry["inputs"] !== undefined) spec.inputs = entry["inputs"] as Record<string, string | number | boolean | null>;
    return spec;
}

/** Shift a saved order's leading component up by one. */
function shiftedOrder(order: string): string {
    const parts = order.split("➛");
    parts[0] = String(Number(parts[0]) + 1);
    return parts.join("➛");
}

class UpdatePlanBuilder {
    private readonly _changes: FlowChange[] = [];
    private readonly _warnings: string[] = [];
    private readonly _triggerUpdates: FlowTriggerUpdate[] = [];
    private readonly _actionInserts: FlowActionInsert[] = [];
    private readonly _actionUpdates: FlowActionUpdate[] = [];
    private readonly _actionDeletes: string[] = [];
    private readonly _logicInserts: FlowLogicInsert[] = [];
    private readonly _logicUpdates: FlowLogicUpdate[] = [];
    private readonly _logicDeletes: string[] = [];
    private readonly _subflowInserts: FlowSubflowStepInsert[] = [];
    private readonly _subflowUpdates: FlowSubflowStepUpdate[] = [];
    private readonly _subflowDeletes: string[] = [];
    private readonly _variableInserts: FlowVariableInsert[] = [];
    private readonly _stageInserts: FlowStageInsert[] = [];
    private readonly _stageUpdates: FlowStageUpdate[] = [];
    private readonly _inputInserts: FlowSubflowInputInsert[] = [];
    private readonly _inputUpdates: Rec[] = [];
    private readonly _inputDeletes: string[] = [];
    private readonly _outputInserts: FlowSubflowOutputInsert[] = [];
    private readonly _outputUpdates: Rec[] = [];
    private readonly _outputDeletes: string[] = [];
    private readonly _labelCacheInserts: FlowLabelCacheEntry[] = [];
    private readonly _labelCacheUpdates: FlowLabelCacheEntry[] = [];
    private readonly _subflowSupplied: Record<string, string[]> = {};
    private readonly _saved: SavedStep[];
    private readonly _deleted = new Set<string>();
    /** Every step the flow will have, by identity: what links resolve against and the final check runs on. */
    private readonly _entries = new Map<string, FlowStepPlanEntry>();
    private readonly _newActions: NewAction[] = [];
    private readonly _newSubflows: NewSubflow[] = [];
    private _newLogic: FlowLogicSpec[] = [];
    private _sources: FlowPillSource[] = [];
    private _registered: string[] = [];
    private _shiftedFrom: number | undefined;

    public constructor(
        private readonly _definition: Rec,
        private readonly _manifest: FlowUpdateManifest,
        private readonly _reduction: FlowManifestReduction,
        private readonly _flowSysId: string,
        private readonly _scope: string,
        private readonly _newId: () => string,
        private readonly _reader: FlowUpdatePlanReader | undefined
    ) {
        this._saved = savedSteps(_definition);
    }

    public async build(): Promise<{ changeSet: FlowChangeSet; changes: FlowChange[]; warnings: string[] }> {
        this._planDeletes();
        await this._planTrigger();
        this._registerSteps();
        await this._resolveNewSteps();
        this._buildPillSources();
        this._planLinks();
        await this._planStepEdits();
        this._buildLogicUpdates();
        this._buildLogicInserts();
        this._buildActionInserts();
        this._buildSubflowInserts();
        await this._planErrorHandling();
        this._finalCheck();
        this._planVariables();
        await this._planStages();
        this._planSubflowIO();
        await this._planLabelCache();
        return { changeSet: this._changeSet(), changes: this._changes, warnings: this._warnings };
    }

    private _refuse(message: string): never {
        return refuse(message, this._flowSysId);
    }

    private _needReader(what: string): FlowUpdatePlanReader {
        if (!this._reader) this._refuse(`${what} reads the instance; plan with a reader (FlowUpdatePlanner) to do it`);
        return this._reader;
    }

    private _survivors(): SavedStep[] {
        return this._saved.filter(entry => !this._deleted.has(entry.ui));
    }

    // ---------------------------------------------------------------- deletes

    private _planDeletes(): void {
        const targets = new Set((this._manifest.deleteSteps ?? []).map(String));
        if (!targets.size) return;
        for (const entry of this._saved) {
            const rawOrder = text(entry.step["order"]);
            if (![rawOrder, entry.order === null ? "" : String(entry.order), entry.ui, entry.id].some(value => value && targets.has(value))) continue;
            const id = entry.id || entry.ui;
            this._deleted.add(entry.ui);
            (entry.kind === "action" ? this._actionDeletes : entry.kind === "logic" ? this._logicDeletes : this._subflowDeletes).push(id);
            this._changes.push({ component: entry.kind === "logic" ? "flowLogic" : entry.kind, order: entry.order ?? rawOrder, type: entry.names[0] ?? "", input: "delete", before: id, after: null });
        }
    }

    // ---------------------------------------------------------------- trigger

    private async _planTrigger(): Promise<void> {
        const wanted = this._manifest.trigger;
        if (!wanted) return;
        const triggers = records(this._definition["triggerInstances"]);
        if (triggers.length !== 1) this._refuse("The saved flow must have exactly one trigger for a trigger update");
        const saved = triggers[0];
        const family = triggerFamily(saved);
        if (wanted.type !== undefined && wanted.type !== family) {
            this._refuse(`Trigger family "${wanted.type}" does not match the saved "${family || "unknown"}" trigger; a family change would replace the trigger instance and is not supported`);
        }
        const inputs = records(saved["inputs"]);
        const byName = new Map(inputs.map(input => [text(input["name"]), input]));
        const tableInput = inputs.find(input => TABLE_INPUT_NAMES.includes(text(input["name"])));
        const conditionInput = inputs.find(input => CONDITION_INPUT_NAMES.includes(text(input["name"])));
        const requested = new Map<string, { value: string; displayValue: string; displayField?: string }>();
        if (wanted.table !== undefined) {
            if (!tableInput) this._refuse(`The saved "${family || "unknown"}" trigger declares no table input; use inputs with one of its declared names`);
            const descriptor = await this._needReader(`Changing the trigger table to ${wanted.table}`).readTableDescriptor(wanted.table);
            requested.set(text(tableInput["name"]), { value: wanted.table, displayValue: descriptor?.label || wanted.table, displayField: descriptor?.displayField ?? "" });
        }
        if (wanted.condition !== undefined) {
            if (!conditionInput) this._refuse(`The saved "${family || "unknown"}" trigger declares no condition input; use inputs with one of its declared names`);
            requested.set(text(conditionInput["name"]), { value: wanted.condition, displayValue: wanted.condition });
        }
        for (const [name, value] of Object.entries(wanted.inputs ?? {})) {
            if (!byName.has(name)) {
                this._refuse(`Trigger input "${name}" is not part of the saved trigger; declared inputs: ${[...byName.keys()].join(", ") || "(none)"}`);
            }
            const raw = value === null ? "" : String(value);
            requested.set(name, { value: raw, displayValue: raw });
        }
        const conditionName = conditionInput ? text(conditionInput["name"]) : "";
        const conditionChanged = conditionName !== "" && requested.has(conditionName);
        if (conditionChanged) {
            try {
                parseSimpleCondition(requested.get(conditionName).value);
            } catch (error) {
                this._refuse(errorText(error));
            }
        }
        const id = text(saved["id"]) || text(saved["sysId"]) || text(saved["sys_id"]) || text(saved["triggerId"]);
        if (!id) this._refuse("The saved trigger has no usable identity");
        const updateInputs: FlowTriggerInputUpdate[] = inputs.filter(input => requested.has(text(input["name"]))).map(input => {
            const name = text(input["name"]);
            const change = requested.get(name);
            const entry: FlowTriggerInputUpdate = {
                ...(text(input["id"]) ? { id: text(input["id"]) } : {}),
                name,
                displayField: change.displayField ?? text(input["displayField"]),
                scriptActive: input["scriptActive"] === true,
                value: envelope(change.value),
                displayValue: envelope(change.displayValue)
            };
            if (isRecord(input["parameter"])) entry.parameter = flowDesignParameter(input["parameter"]);
            this._changes.push(valueChange({ component: "trigger", input: name, before: inputRawValue(input), after: change.value }, valueSensitive(name, input)));
            return entry;
        });
        const update: FlowTriggerUpdate = { id, inputs: updateInputs };
        if (conditionChanged && conditionName === "condition") {
            // The instance re-derives the predicate metadata from the condition (live-verified).
            update.metadata = DEFAULT_TRIGGER_METADATA;
        } else if (saved["metadata"] !== undefined && saved["metadata"] !== null) {
            update.metadata = typeof saved["metadata"] === "string" ? saved["metadata"] : JSON.stringify(saved["metadata"]);
        }
        this._triggerUpdates.push(update);
    }

    // ---------------------------------------------------------------- steps

    /** Survivors and new steps registered by identity; orders checked; a subflow insertion shifts the steps after it. */
    private _registerSteps(): void {
        const edits = new Set<unknown>(this._reduction.stepEdits.map(edit => edit.entry));
        const insertAt = (this._manifest.subflows ?? []).find(entry => entry.insert === true)?.order;
        if (insertAt !== undefined) this._shiftFrom(insertAt);
        const trailingCounts = new Map<string, number>();
        for (const entry of this._survivors()) {
            const trailing = entry.order === null ? "" : String(entry.order);
            trailingCounts.set(trailing, (trailingCounts.get(trailing) ?? 0) + 1);
        }
        for (const entry of this._survivors()) {
            const raw = this._orderOf(entry);
            const trailing = /➛/.test(raw) ? raw.split("➛").pop() : raw;
            // A nested step is addressed by its trailing order when no other step shares it.
            const order = /➛/.test(raw) && trailingCounts.get(trailing) === 1 && insertAt === undefined ? trailing : raw;
            const planEntry: FlowStepPlanEntry = { kind: entry.kind, order, uiUniqueIdentifier: entry.ui };
            const parent = text(entry.step["parentUiId"]) || text(entry.step["parent"]);
            if (parent) {
                planEntry.parent = parent;
                planEntry.parentUiId = parent;
            }
            if (entry.kind === "logic") {
                planEntry.definitionId = text(entry.step["definitionId"]) || text(isRecord(entry.step["flowLogicDefinition"]) ? entry.step["flowLogicDefinition"]["id"] : "");
                const connectedTo = text(entry.step["connectedTo"]);
                if (connectedTo) planEntry.connectedTo = connectedTo;
            }
            this._entries.set(entry.ui, planEntry);
        }
        const taken = new Map<string, string>([...this._entries.values()].map(entry => [entry.order, `the saved ${entry.kind} step`]));
        const claim = (order: number, what: string): void => {
            const holder = taken.get(String(order));
            if (holder) this._refuse(`Ambiguous step order ${order}: used by ${holder} and ${what}; orders are shared by actions, logic and subflow steps`);
            taken.set(String(order), what);
        };
        for (const entry of records(this._manifest.logic)) {
            claim(entry["order"] as number, `new logic block ${text(entry["type"] ?? entry["name"])}`);
            this._newLogic.push(logicSpecOf(entry));
        }
        for (const entry of records(this._manifest.actions)) {
            if (edits.has(entry)) continue;
            if (!isPositiveInteger(entry["order"])) this._refuse(`New action ${text(entry["type"])} needs an order`);
            claim(entry["order"], `new action ${text(entry["type"])}`);
            this._newActions.push({ entry, order: entry["order"], ui: "", name: text(entry["type"]) });
        }
        for (const entry of records(this._manifest.subflows)) {
            if (edits.has(entry)) continue;
            claim(entry["order"] as number, `new subflow step ${text(entry["subflow"] ?? entry["subflowSysId"])}`);
            this._newSubflows.push({ entry, order: entry["order"] as number, ui: "" });
        }
        // Identities in this order: logic, actions, subflow steps.
        const logicIds: Record<string, string> = {};
        for (const spec of this._newLogic) logicIds[String(spec.order)] = this._newId();
        this._logicIds = logicIds;
        for (const action of this._newActions) action.ui = this._newId();
        for (const step of this._newSubflows) step.ui = this._newId();
    }

    private _logicIds: Record<string, string> = {};
    private readonly _orders = new Map<string, string>();

    /** The saved step's order after any shift. */
    private _orderOf(entry: SavedStep): string {
        return this._orders.get(entry.ui) ?? text(entry.step["order"]);
    }

    private _shiftFrom(target: number): void {
        this._shiftedFrom = target;
        for (const entry of this._survivors()) {
            const raw = text(entry.step["order"]);
            const parts = raw.split("➛");
            if (!parts.every(part => /^\d+$/.test(part)) || Number(parts[0]) < target) continue;
            const next = shiftedOrder(raw);
            this._orders.set(entry.ui, next);
            if (entry.kind === "action") this._actionUpdates.push({ uiUniqueIdentifier: entry.ui, type: "action", order: next });
            else if (entry.kind === "logic") this._logicUpdates.push({ uiUniqueIdentifier: entry.ui, type: "flowlogic", order: next });
            else {
                if (!entry.id) this._refuse(`The saved subflow step at order ${raw} has no identity to renumber`);
                this._subflowUpdates.push({ id: entry.id, uiUniqueIdentifier: entry.ui, type: "subflow", order: next });
            }
            this._changes.push({ component: entry.kind === "logic" ? "flowLogic" : entry.kind, order: raw, type: entry.names[0] ?? "", input: "order", before: raw, after: next });
        }
    }

    private async _resolveNewSteps(): Promise<void> {
        for (const action of this._newActions) {
            const reader = this._needReader(`Inserting the action ${action.name} at order ${action.order}`);
            const resolved = await reader.resolveActionType(action.name);
            if (!resolved?.success || !resolved.sysId) {
                this._refuse(`Action at order ${action.order}: ${resolved?.errorMessage ?? `action type ${action.name} could not be resolved`}`);
            }
            const definition = await reader.readActionDefinition(resolved.sysId, this._scope);
            if (!definition?.success || !definition.schema) {
                this._refuse(`Action at order ${action.order}: ${definition?.errorMessage ?? `action type ${action.name} has no readable definition`}`);
            }
            action.resolved = resolved;
            action.definition = definition;
            action.name = definition.name || resolved.name || action.name;
        }
        for (const step of this._newSubflows) {
            const target = text(step.entry["subflow"] ?? step.entry["subflowSysId"]);
            const resolved = await this._needReader(`Inserting a call to subflow ${target}`).resolveSubflow(target, this._scope);
            if (!resolved.published) {
                this._warnings.push(`Subflow "${resolved.name}" (${resolved.sysId}) is not published; the step at order ${step.order} binds to its working row.`);
            }
            step.resolved = resolved;
        }
    }

    /** Saved steps (without deleted ones, orders after any shift) and new steps, for rewriting data pills. */
    private _buildPillSources(): void {
        const saved = pillSourcesFromDefinition(readResultOf(this._definition, this._deleted)).map(source => {
            if (source.kind === "trigger" || !source.uiUniqueIdentifier) return source;
            const entry = this._entries.get(source.uiUniqueIdentifier);
            return entry ? { ...source, order: entry.order } : source;
        });
        const pending: FlowPillSource[] = [
            ...this._newActions.map(action => ({
                kind: "action" as const, name: action.name, order: String(action.order), uiUniqueIdentifier: action.ui,
                inputs: [], outputs: records(action.definition?.outputs), aliases: [action.name, text(action.entry["type"])]
            })),
            ...this._newSubflows.map(step => ({
                kind: "subflow" as const, name: step.resolved?.name ?? "", order: String(step.order), uiUniqueIdentifier: step.ui,
                inputs: [], outputs: records(step.resolved?.outputs), aliases: [step.resolved?.name ?? "", text(step.entry["subflow"] ?? step.entry["subflowSysId"])]
            })),
            ...this._newLogic.map(spec => {
                const name = flowLogicDefinitionFor(spec.type)?.name ?? spec.type;
                return { kind: "logic" as const, name, order: String(spec.order), uiUniqueIdentifier: this._logicIds[String(spec.order)], inputs: [], outputs: [], aliases: [name] };
            })
        ];
        this._sources = [...saved, ...pending];
        this._registered = readLabelCache(this._definition).map(entry => entry.name);
    }

    private _rewrite(value: unknown, catchUiId?: string): unknown {
        const deleted = [...this._deleted];
        const check = (current: unknown): void => {
            const raw = typeof current === "string" ? current : isRecord(current) || Array.isArray(current) ? JSON.stringify(current) : "";
            const gone = deleted.find(ui => raw.includes(`{{${ui}.`));
            if (gone) this._refuse(`A value uses the deleted step ${gone}: ${raw}`);
        };
        check(value);
        return rewriteStepPills(value, { sources: this._sources, registered: this._registered, ...(catchUiId ? { catchUiId } : {}) });
    }

    private _rewriteText(value: string): string {
        const rewritten = this._rewrite(value);
        return typeof rewritten === "string" ? rewritten : JSON.stringify(rewritten) ?? "";
    }

    /** Resolve every parent link (new steps and moved saved steps) with the new logic blocks; the plan check runs here. */
    private _planLinks(): FlowStepPlanEntry[] {
        const others: FlowStepPlanEntry[] = [];
        const moved = new Map<string, { order?: number; uiId?: string }>();
        for (const edit of this._reduction.stepEdits) {
            const link = linkOf(edit.entry as unknown as Rec, ["parentOrder"]);
            if (link.order !== undefined || link.uiId !== undefined) moved.set(edit.uiUniqueIdentifier, link);
        }
        for (const edit of this._reduction.logicEdits) {
            if (edit.parentOrder !== undefined) moved.set(edit.uiUniqueIdentifier, linkOf({ parentOrder: edit.parentOrder }, ["parentOrder"]));
        }
        for (const [ui, entry] of this._entries) {
            const copy: FlowStepPlanEntry = { ...entry };
            const link = moved.get(ui);
            if (link) {
                delete copy.parent;
                delete copy.parentUiId;
                if (link.order !== undefined) copy.parentOrder = link.order;
                else copy.parentUiId = link.uiId;
            }
            others.push(copy);
        }
        const add = (kind: "action" | "subflow", order: number, ui: string, entry: Rec): void => {
            const planEntry: FlowStepPlanEntry = { kind, order: String(order), uiUniqueIdentifier: ui };
            const link = linkOf(entry);
            if (link.order !== undefined) planEntry.parentOrder = link.order;
            if (link.uiId !== undefined) planEntry.parentUiId = link.uiId;
            others.push(planEntry);
        };
        for (const action of this._newActions) add("action", action.order, action.ui, action.entry);
        for (const step of this._newSubflows) add("subflow", step.order, step.ui, step.entry);
        const plan = planFlowLogicInserts({
            flowSysId: this._flowSysId,
            specs: this._newLogic,
            steps: others,
            uiIds: this._logicIds,
            newId: this._newId,
            resolveValue: (value: string) => this._rewriteText(value),
            hasErrorHandling: this._manifest.errorHandling !== undefined
        });
        for (const entry of plan.steps) this._entries.set(entry.uiUniqueIdentifier, entry);
        this._pendingLogicInserts = plan.inserts;
        return plan.steps;
    }

    private _pendingLogicInserts: FlowLogicInsert[] = [];

    private _parentOf(ui: string): string {
        const entry = this._entries.get(ui);
        return entry?.parentUiId || entry?.parent || "";
    }

    private _savedStep(ui: string): SavedStep | undefined {
        return this._saved.find(entry => entry.ui === ui);
    }

    // ---------------------------------------------------------------- step edits

    private async _planStepEdits(): Promise<void> {
        for (const edit of this._reduction.stepEdits) {
            const saved = this._savedStep(edit.uiUniqueIdentifier);
            if (edit.kind === "action") await this._actionUpdate(edit, saved);
            else await this._subflowUpdate(edit, saved);
        }
    }

    private async _actionUpdate(edit: FlowStepEdit, saved: SavedStep): Promise<void> {
        const entry = edit.entry as unknown as Rec;
        const type = text(entry["type"]);
        const name = saved.names[0] ?? type;
        if (edit.lookup) {
            const resolved = await this._needReader(`Checking that order ${edit.order} is the action ${type}`).resolveActionType(type);
            const typeId = text(saved.step["actionTypeSysId"]) || text(saved.step["action_type_sys_id"]);
            if (!resolved?.success || ![resolved.sysId, resolved.latestSnapshot].includes(typeId)) {
                this._refuse(`Action at order ${edit.order} is ${name}, not ${type}. To replace it, add ${edit.order} to deleteSteps`);
            }
        }
        const fields = new Map(records(saved.step["inputs"]).map(field => [text(field["name"]), field]));
        const update: FlowActionUpdate = { uiUniqueIdentifier: saved.ui, type: "action" };
        for (const [input, value] of Object.entries(isRecord(entry["inputs"]) ? entry["inputs"] : {})) {
            const field = fields.get(input);
            if (!field) {
                this._refuse(`Action at order ${edit.order} (${name}) has no input "${input}" in the saved flow; refusing to add an input. ` +
                    `It has ${[...fields.keys()].join(", ") || "none"}`);
            }
            let normalized: string;
            try {
                if (fieldType(field) === "template_value") normalized = encodeTemplateValue(value ?? "", name, input) ?? "";
                else if (value !== null && typeof value === "object") throw new Error(`Action ${name} input "${input}" must be a scalar value`);
                else normalized = textInput(value ?? "", field);
            } catch (error) {
                this._refuse(errorText(error));
            }
            const after = this._rewriteText(normalized);
            (update.inputs ??= []).push({ name: input, value: envelope(after) });
            this._changes.push(valueChange({ component: "action", order: edit.order, type: name, input, before: inputRawValue(field), after }, valueSensitive(input, field)));
        }
        if (entry["parentOrder"] !== undefined) {
            const parent = this._parentOf(saved.ui);
            update.parent = parent;
            update.parentUiId = parent;
            this._changes.push({ component: "action", order: edit.order, type: name, input: "parent", before: text(saved.step["parent"] ?? saved.step["parentUiId"]), after: parent });
        }
        if (!update.inputs && update.parent === undefined) return;
        this._mergeActionUpdate(update);
    }

    private _mergeActionUpdate(update: FlowActionUpdate): void {
        const prior = this._actionUpdates.find(candidate => candidate.uiUniqueIdentifier === update.uiUniqueIdentifier);
        if (!prior) {
            this._actionUpdates.push(update);
            return;
        }
        for (const key of ["parent", "parentUiId", "order"] as const) {
            if (prior[key] !== undefined && update[key] !== undefined && prior[key] !== update[key]) this._refuse(`Conflicting action ${key} requests for ${update.uiUniqueIdentifier}`);
            if (update[key] !== undefined) prior[key] = update[key];
        }
        for (const input of update.inputs ?? []) {
            const existing = (prior.inputs ?? []).find(candidate => candidate.name === input.name);
            if (existing && !isDeepStrictEqual(existing, input)) this._refuse(`Conflicting action input ${input.name} requests for ${update.uiUniqueIdentifier}`);
            if (!existing) (prior.inputs ??= []).push(input);
        }
    }

    private async _subflowUpdate(edit: FlowStepEdit, saved: SavedStep): Promise<void> {
        const entry = edit.entry as unknown as Rec;
        const target = text(entry["subflow"] ?? entry["subflowSysId"]);
        const savedName = saved.names.find(name => !/^[0-9a-f]{32}$/i.test(name)) ?? saved.names[0] ?? "";
        if (edit.lookup) {
            const wanted = await this._needReader(`Checking that order ${edit.order} calls ${target}`).resolveSubflow(target, this._scope);
            const savedIds = [saved.step["subflowSysId"], isRecord(saved.step["subFlow"]) ? saved.step["subFlow"]["id"] : "",
                isRecord(saved.step["subflow"]) ? saved.step["subflow"]["sysId"] : ""].map(text).filter(Boolean);
            if (!savedIds.includes(wanted.sysId) && !savedIds.includes(wanted.subflowSysId) && wanted.name !== savedName) {
                this._refuse(`The subflow step at order ${edit.order} calls ${savedName || savedIds[0]}, not ${wanted.name}. To replace it, add ${edit.order} to deleteSteps`);
            }
        }
        const inputs = isRecord(entry["inputs"]) ? entry["inputs"] : {};
        const moved = entry["parentOrder"] !== undefined;
        if (!Object.keys(inputs).length && !moved && entry["comment"] === undefined && entry["waitForCompletion"] === undefined) return;
        const fields = records(saved.step["inputs"]);
        const absent = Object.keys(inputs).filter(name => !fields.some(field => field["name"] === name));
        if (absent.length) {
            this._refuse(`The subflow step at order ${edit.order} has no input ${absent.join(", ")}; it has ${fields.map(field => text(field["name"])).join(", ") || "none"}`);
        }
        const updateInputs = fields.map(field => {
            const name = text(field["name"]);
            const value = Object.hasOwn(inputs, name) ? this._rewriteText(textInput(inputs[name] ?? "", field)) : text(inputRawValue(field));
            return {
                id: text(field["id"]) || name,
                name,
                children: Array.isArray(field["children"]) ? field["children"] : [],
                displayField: text(field["displayField"] ?? field["display_field"]),
                scriptActive: field["scriptActive"] === true,
                ...(field["parameter"] !== undefined ? { parameter: actionInputParameter(field) } : {}),
                value: envelope(value),
                displayValue: envelope(value)
            };
        });
        const parent = moved ? this._parentOf(saved.ui) : text(saved.step["parentUiId"]) || text(saved.step["parent"]);
        const update: FlowSubflowStepUpdate = {
            id: saved.id,
            subflowSysId: text(saved.step["subflowSysId"]),
            flowSysId: this._flowSysId,
            generationSource: text(saved.step["generationSource"]),
            type: "subflow",
            order: this._orderOf(saved),
            parent,
            uiUniqueIdentifier: saved.ui,
            parentUiId: parent,
            comment: entry["comment"] !== undefined ? text(entry["comment"]) : text(saved.step["comment"]),
            inputs: updateInputs
        };
        if (entry["waitForCompletion"] !== undefined) update.waitForCompletion = { name: "wait_for_completion", value: String(Boolean(entry["waitForCompletion"])) };
        const name = savedName || target;
        const before: Array<[string, string, string]> = [
            ["parent", text(saved.step["parent"] ?? saved.step["parentUiId"]), parent],
            ["comment", text(saved.step["comment"]), update.comment],
            ["waitForCompletion", text(saved.step["waitForCompletion"]), entry["waitForCompletion"] === undefined ? text(saved.step["waitForCompletion"]) : String(Boolean(entry["waitForCompletion"]))]
        ];
        for (const [input, from, to] of before) {
            if (from !== to) this._changes.push({ component: "subflow", order: edit.order, type: name, input, before: from, after: to });
        }
        for (const input of Object.keys(inputs)) {
            const field = fields.find(candidate => candidate["name"] === input);
            this._changes.push(valueChange({ component: "subflow", order: edit.order, type: name, input, before: inputRawValue(field), after: updateInputs.find(candidate => candidate.name === input)?.value.value },
                valueSensitive(input, field)));
        }
        this._subflowUpdates.push(update);
        this._subflowSupplied[saved.ui] = Object.keys(inputs);
    }

    private _buildLogicUpdates(): void {
        for (const edit of this._reduction.logicEdits) {
            const saved = this._savedStep(edit.uiUniqueIdentifier);
            const update = buildFlowLogicUpdate({
                step: saved.step,
                ...(Object.keys(edit.inputs).length ? { inputs: edit.inputs } : {}),
                ...(edit.parentOrder !== undefined ? { parentUiId: this._parentOf(saved.ui) } : {}),
                resolveValue: (value: string) => this._rewriteText(value)
            });
            for (const input of update.inputs ?? []) {
                const field = records(saved.step["inputs"]).find(candidate => candidate["name"] === input.name);
                this._changes.push(valueChange({ component: "flowLogic", order: edit.order, type: edit.type, input: input.name, before: inputRawValue(field), after: input.value.value },
                    valueSensitive(input.name, field)));
            }
            if (update.parent !== undefined) {
                this._changes.push({ component: "flowLogic", order: edit.order, type: edit.type, input: "parent", before: text(saved.step["parent"] ?? saved.step["parentUiId"]), after: update.parent });
            }
            this._logicUpdates.push(update);
        }
    }

    // ---------------------------------------------------------------- inserts

    private _buildLogicInserts(): void {
        for (const insert of this._pendingLogicInserts) {
            this._logicInserts.push(insert);
            this._changes.push({ component: "flowLogic", order: insert.order, type: insert.flowLogicDefinition.name, input: "insert", before: null, after: { uiUniqueIdentifier: insert.uiUniqueIdentifier, parent: insert.parent } });
        }
    }

    private _buildActionInserts(): void {
        for (const action of this._newActions) {
            const supplied = isRecord(action.entry["inputs"]) ? action.entry["inputs"] : {};
            let insert: FlowActionInsert;
            try {
                insert = buildActionInsert({
                    flowSysId: this._flowSysId,
                    actionTypeSysId: action.resolved.sysId,
                    order: action.order,
                    uiUniqueIdentifier: action.ui,
                    parentUiId: this._parentOf(action.ui),
                    metadata: action.definition.metadata,
                    inputs: buildTypedInputs(action.name, this._rewrite(supplied) as Rec, action.definition.schema)
                });
            } catch (error) {
                if (error instanceof FlowUpdateError) throw error;
                this._refuse(`Action at order ${action.order}: ${errorText(error)}`);
            }
            this._actionInserts.push(insert);
            const byName = new Map(insert.inputs.map(input => [input.name, input.value.value]));
            if (!Object.keys(supplied).length) {
                this._changes.push({ component: "action", order: action.order, type: action.name, input: "insert", before: null, after: { parent: insert.parent } });
            }
            for (const input of Object.keys(supplied)) {
                const field = insert.inputs.find(candidate => candidate.name === input);
                this._changes.push(valueChange({ component: "action", order: action.order, type: action.name, input, before: null, after: byName.get(input) }, valueSensitive(input, field)));
            }
        }
    }

    private _buildSubflowInserts(): void {
        for (const step of this._newSubflows) {
            const entry = step.entry;
            const spec: SubflowStepSpec = { subflow: text(entry["subflow"] ?? entry["subflowSysId"]), order: step.order, inputs: this._rewrite(entry["inputs"] ?? {}) as Rec };
            if (entry["comment"] !== undefined) spec.comment = entry["comment"] as string;
            if (entry["waitForCompletion"] !== undefined) spec.waitForCompletion = entry["waitForCompletion"] as boolean;
            const planned = planSubflowStep({
                flowSysId: this._flowSysId,
                spec,
                subflow: step.resolved,
                order: step.order,
                parentUiId: this._parentOf(step.ui),
                uiUniqueIdentifier: step.ui
            });
            this._subflowInserts.push(planned.insert);
            this._subflowSupplied[step.ui] = planned.suppliedInputs;
            const byName = new Map(planned.insert.inputs.map(input => [text(input["name"]), inputRawValue(input)]));
            if (!planned.suppliedInputs.length) {
                this._changes.push({ component: "subflow", order: step.order, type: step.resolved.name, input: "insert", before: null, after: { parent: planned.insert.parent } });
            }
            for (const input of planned.suppliedInputs) {
                const field = planned.insert.inputs.find(candidate => text(candidate["name"]) === input);
                this._changes.push(valueChange({ component: "subflow", order: step.order, type: step.resolved.name, input, before: null, after: byName.get(input) }, valueSensitive(input, field)));
            }
        }
    }

    // ---------------------------------------------------------------- error handling

    private async _planErrorHandling(): Promise<void> {
        const errorHandling = this._manifest.errorHandling;
        if (errorHandling === undefined) return;
        const existing = [...this._entries.values()].filter(entry => entry.definitionId === TOP_LEVEL_TRY_ID || entry.definitionId === TOP_LEVEL_CATCH_ID);
        if (existing.length) {
            this._refuse("The flow already has a top-level error handler; change its actions as steps (by order) instead of errorHandling");
        }
        const handler = planErrorHandling({ flowSysId: this._flowSysId, steps: [...this._entries.values()], newId: this._newId });
        applyTopLevelTryParent(this._logicInserts, handler);
        applyTopLevelTryParent(this._actionInserts, handler);
        applyTopLevelTryParent(this._subflowInserts, handler);
        const reparent = new Set(handler.reparent);
        for (const entry of this._survivors()) {
            if (!reparent.has(entry.ui)) continue;
            const tryUi = handler.tryUiId;
            if (entry.kind === "action") {
                this._mergeActionUpdate({ uiUniqueIdentifier: entry.ui, type: "action", parent: tryUi, parentUiId: tryUi });
            } else if (entry.kind === "logic") {
                const prior = this._logicUpdates.find(update => update.uiUniqueIdentifier === entry.ui);
                if (prior) Object.assign(prior, { parent: tryUi, parentUiId: tryUi });
                else this._logicUpdates.push({ uiUniqueIdentifier: entry.ui, type: "flowlogic", parent: tryUi, parentUiId: tryUi });
            } else {
                const prior = this._subflowUpdates.find(update => update.uiUniqueIdentifier === entry.ui);
                if (prior) Object.assign(prior, { parent: tryUi, parentUiId: tryUi });
                else this._subflowUpdates.push({ id: entry.id, uiUniqueIdentifier: entry.ui, type: "subflow", parent: tryUi, parentUiId: tryUi });
            }
            this._changes.push({ component: entry.kind === "logic" ? "flowLogic" : entry.kind, order: entry.order ?? "", type: entry.names[0] ?? "", input: "parent", before: "", after: tryUi });
        }
        for (const entry of this._entries.values()) {
            if (reparent.has(entry.uiUniqueIdentifier) && !entry.parentUiId && !entry.parent) {
                entry.parent = handler.tryUiId;
                entry.parentUiId = handler.tryUiId;
            }
        }
        this._logicInserts.push(handler.tryInsert, handler.catchInsert);
        for (const insert of [handler.tryInsert, handler.catchInsert]) {
            this._entries.set(insert.uiUniqueIdentifier, {
                kind: "logic", order: insert.order, uiUniqueIdentifier: insert.uiUniqueIdentifier, parent: "", parentUiId: "",
                definitionId: insert.definitionId, ...(insert.connectedTo ? { connectedTo: insert.connectedTo } : {})
            });
            this._changes.push({ component: "flowLogic", order: insert.order, type: insert.flowLogicDefinition.name, input: "insert", before: null, after: { uiUniqueIdentifier: insert.uiUniqueIdentifier } });
        }
        this._sources.push(logicPillSource(handler.tryInsert), logicPillSource(handler.catchInsert));
        for (const [index, errorAction] of (errorHandling.actions ?? []).entries()) {
            const reader = this._needReader(`Error handling action ${index + 1} (${errorAction.type})`);
            const resolved = await reader.resolveActionType(errorAction.type);
            if (!resolved?.success || !resolved.sysId) this._refuse(`Error handling action ${index + 1}: ${resolved?.errorMessage ?? `action type ${errorAction.type} could not be resolved`}`);
            const definition = await reader.readActionDefinition(resolved.sysId, this._scope);
            if (!definition?.success || !definition.schema) this._refuse(`Error handling action ${index + 1}: ${definition?.errorMessage ?? "no readable definition"}`);
            const name = definition.name || resolved.name || errorAction.type;
            const insert = buildActionInsert({
                flowSysId: this._flowSysId,
                actionTypeSysId: resolved.sysId,
                order: handler.firstErrorOrder + index,
                uiUniqueIdentifier: this._newId(),
                parentUiId: handler.catchUiId,
                metadata: definition.metadata,
                inputs: buildTypedInputs(errorAction.type, this._rewrite(errorAction.inputs ?? {}, handler.catchUiId) as Rec, definition.schema)
            });
            this._actionInserts.push(insert);
            this._entries.set(insert.uiUniqueIdentifier, { kind: "action", order: insert.order, uiUniqueIdentifier: insert.uiUniqueIdentifier, parent: insert.parent, parentUiId: insert.parentUiId });
            this._sources.push(actionPillSource(insert, { name, outputs: definition.outputs }, [errorAction.type]));
            this._changes.push({ component: "action", order: insert.order, type: name, input: "insert", before: null, after: { parent: insert.parent } });
        }
    }

    /** Unique orders and identities, consistent parents, no cycle, Try/Catch pairs. */
    private _finalCheck(): void {
        if (!this._hasStepChanges()) return;
        validateStepPlan([...this._entries.values()]);
    }

    private _hasStepChanges(): boolean {
        return [this._actionInserts, this._actionUpdates, this._actionDeletes, this._logicInserts, this._logicUpdates, this._logicDeletes,
            this._subflowInserts, this._subflowUpdates, this._subflowDeletes].some(list => list.length > 0);
    }

    // ---------------------------------------------------------------- variables, stages, subflow I/O

    private _planVariables(): void {
        const added = this._manifest.flowVariables ?? [];
        if (!added.length) return;
        const specs: FlowVariableSpec[] = added.map(entry => {
            const spec: FlowVariableSpec = { name: text(entry.name ?? entry.label).trim() };
            if (entry.label !== undefined) spec.label = entry.label;
            if (entry.type !== undefined) spec.type = entry.type;
            if (entry.type_label !== undefined) spec.typeLabel = entry.type_label;
            if (entry.order !== undefined) spec.order = entry.order;
            if (entry.mandatory !== undefined) spec.mandatory = entry.mandatory;
            if (entry.readonly !== undefined) spec.readonly = entry.readonly;
            if (entry.uiUniqueIdentifier !== undefined) spec.uiUniqueIdentifier = entry.uiUniqueIdentifier;
            return spec;
        });
        const existingCount = records(this._definition["flowVariables"]).length;
        for (const insert of buildFlowVariableInserts(specs, { existingCount, newId: this._newId })) {
            this._variableInserts.push(insert);
            this._changes.push(valueChange({ component: "flowVariable", input: insert.name, before: null, after: { label: insert.label, type: insert.type, order: insert.order } },
                valueSensitive(insert.name, insert)));
        }
    }

    private async _planStages(): Promise<void> {
        const saved = stageList(this._definition);
        const savedById = new Map(saved.map(stage => [text(stage["stageId"]) || text(stage["stage_id"]), stage]));
        let insertSpecs: FlowStageSpec[] = [];
        const updateSpecs: FlowStageUpdateSpec[] = [];
        for (const stage of this._manifest.stages ?? []) {
            if (stage.stageId !== undefined) {
                const spec: FlowStageUpdateSpec = { stageId: stage.stageId };
                for (const key of ["label", "value", "order", "componentIndexes"] as const) {
                    if (stage[key] !== undefined) (spec as unknown as Rec)[key] = stage[key];
                }
                updateSpecs.push(spec);
            } else {
                const rest: Rec = { ...stage };
                delete rest["stageId"];
                insertSpecs.push(rest as unknown as FlowStageSpec);
            }
        }
        if (this._manifest.stageTemplate !== undefined) {
            insertSpecs = await this._needReader(`Applying the stage template ${this._manifest.stageTemplate}`).resolveStageTemplate(this._manifest.stageTemplate);
        }
        if (!insertSpecs.length && !updateSpecs.length) return;
        const named = new Set(updateSpecs.map(spec => spec.stageId));
        const unlisted = saved.filter(stage => !named.has(text(stage["stageId"]) || text(stage["stage_id"])));
        if (insertSpecs.length && unlisted.length) {
            this._refuse(`The flow already has ${unlisted.length} stage(s) (${unlisted.map(stage => text(stage["label"])).filter(Boolean).join(", ")}); ` +
                "inserting stages replaces the flow's stage list. Name every existing stage with its stageId so it is kept");
        }
        const orders = new Set<number>();
        for (const entry of this._entries.values()) {
            const order = leadingStepOrder(entry.order);
            if (order !== null) orders.add(order);
        }
        for (const spec of [...insertSpecs, ...updateSpecs]) {
            for (const value of spec.componentIndexes ?? []) {
                if (value !== 0 && !orders.has(value)) {
                    this._refuse(`Stage "${text(spec.label ?? savedById.get((spec as FlowStageUpdateSpec).stageId ?? "")?.["label"])}" names step order ${value}, ` +
                        `which is not a step of the flow (steps: ${[...orders].sort((a, b) => a - b).join(", ") || "none"})`);
                }
            }
        }
        for (const update of buildStageUpdates(updateSpecs)) {
            const before = savedById.get(update.stageId) ?? {};
            for (const [field, after] of Object.entries(update)) {
                if (field === "stageId" || JSON.stringify(after) === JSON.stringify(field === "componentIndexes" ? numberList(before[field]) : before[field])) continue;
                this._changes.push({ component: "stage", type: text(before["label"]), input: field, before: before[field], after });
            }
            this._stageUpdates.push(update);
        }
        for (const insert of insertSpecs.length ? buildStageInserts(insertSpecs, this._flowSysId, this._newId) : []) {
            this._stageInserts.push(insert);
            this._changes.push({ component: "stage", type: insert.label, input: "insert", before: null, after: { order: insert.order, componentIndexes: insert.componentIndexes } });
        }
    }

    private _planSubflowIO(): void {
        for (const kind of ["inputs", "outputs"] as const) {
            const saved = firstList(this._definition, kind === "inputs" ? ["inputs", "flowInputs"] : ["outputs", "flowOutputs"]);
            const component = kind === "inputs" ? "input" : "output";
            const fresh: Array<SubflowInputSpec & SubflowOutputSpec> = [];
            for (const wanted of (this._manifest[kind] ?? []) as Array<SubflowInputSpec & SubflowOutputSpec>) {
                const existing = saved.find(field => field["name"] === wanted.name);
                if (!existing) {
                    fresh.push({ ...wanted, order: wanted.order ?? saved.length + fresh.length + 1 });
                    continue;
                }
                const updated = this._ioUpdate(kind, wanted, existing, saved.indexOf(existing));
                (kind === "inputs" ? this._inputUpdates : this._outputUpdates).push(updated);
                // A retype keeps the saved default (`_ioUpdate`), so the saved type decides as much as the new one.
                this._changes.push(valueChange({ component, input: wanted.name, before: existing["defaultValue"] ?? existing["default_value"] ?? null, after: updated["defaultValue"] },
                    valueSensitive(wanted.name, existing, updated)));
            }
            if (fresh.length) {
                const inserts = kind === "inputs" ? buildSubflowInputInserts(fresh, this._newId) : buildSubflowOutputInserts(fresh, this._newId);
                for (const insert of inserts) {
                    if (kind === "inputs") this._inputInserts.push(insert as FlowSubflowInputInsert);
                    else this._outputInserts.push(insert as FlowSubflowOutputInsert);
                    this._changes.push(valueChange({ component, input: insert.name, before: null, after: insert.defaultValue || insert.type }, valueSensitive(insert.name, insert)));
                }
            }
            for (const target of (kind === "inputs" ? this._manifest.deleteInputs : this._manifest.deleteOutputs) ?? []) {
                const existing = saved.find(field => text(field["name"]) === target || text(field["id"] ?? field["sysId"]) === target);
                if (!existing) this._refuse(`The flow has no subflow ${component} "${target}" to delete`);
                const id = text(existing["id"] ?? existing["sysId"]);
                if (!id) this._refuse(`Subflow ${component} "${target}" has no id to delete`);
                (kind === "inputs" ? this._inputDeletes : this._outputDeletes).push(id);
                this._changes.push({ component, input: text(existing["name"]), before: id, after: null });
            }
        }
    }

    /** The full update object for a saved subflow input or output. */
    private _ioUpdate(kind: "inputs" | "outputs", wanted: SubflowInputSpec & SubflowOutputSpec, existing: Rec, index: number): Rec {
        const pick = (key: string, fallback: unknown): unknown => (wanted as unknown as Rec)[key] ?? existing[key] ?? fallback;
        const defaultValue = wanted.defaultValue !== undefined ? String(wanted.defaultValue) : text(existing["defaultValue"] ?? existing["default_value"]);
        const updated: Rec = {
            id: existing["id"],
            label: pick("label", wanted.name),
            name: existing["name"],
            type: pick("type", "string"),
            type_label: pick("type_label", "String"),
            order: pick("order", index + 1)
        };
        if (kind === "inputs") updated["mandatory"] = wanted.mandatory !== undefined ? Boolean(wanted.mandatory) : Boolean(existing["mandatory"]);
        Object.assign(updated, {
            readonly: wanted.readonly !== undefined ? Boolean(wanted.readonly) : Boolean(existing["readonly"]),
            reference: pick("reference", ""),
            reference_display: pick("reference_display", ""),
            ref_qual: pick("ref_qual", "")
        });
        if (kind === "outputs") updated["choiceOption"] = existing["choiceOption"] ?? "";
        Object.assign(updated, { table: pick("table", ""), defaultValue, attributes: existing["attributes"] ?? "" });
        if (kind === "outputs") {
            Object.assign(updated, {
                uiDisplayType: wanted.type ?? existing["uiDisplayType"] ?? existing["type"] ?? "string",
                uiDisplayTypeLabel: (wanted as unknown as Rec)["type_label"] ?? existing["uiDisplayTypeLabel"] ?? existing["type_label"] ?? "String",
                value: wanted.defaultValue !== undefined ? String(wanted.defaultValue) : text(existing["value"] ?? existing["defaultValue"])
            });
        } else if (existing["choiceOption"] !== undefined || wanted.choices !== undefined) {
            Object.assign(updated, {
                choiceOption: existing["choiceOption"] ?? "3",
                hint: pick("hint", ""),
                maxsize: pick("maxsize", 32),
                columnName: existing["columnName"] ?? ""
            });
            if (Array.isArray(wanted.choices)) {
                const choices = wanted.choices.map((choice, position) => (typeof choice === "string"
                    ? { label: choice, order: position + 1, value: choice }
                    : { label: choice.label ?? choice.value, order: choice.order ?? position + 1, value: choice.value }));
                Object.assign(updated, { choices, defaultChoices: choices });
            } else if (existing["choices"] !== undefined) {
                Object.assign(updated, { choices: existing["choices"], defaultChoices: existing["defaultChoices"] ?? existing["choices"] });
            }
        }
        return updated;
    }

    // ---------------------------------------------------------------- data pills

    /**
     * Label cache entries for the pills the patch's steps use. A use the saved cache already records is
     * skipped; a pill the cache has with a label gets the live-verified update `{name, usedInstances}`
     * listing the new uses; a new pill (or one saved without a label) is bound on the instance
     * (`planLabelCache`).
     */
    private async _planLabelCache(): Promise<void> {
        const uses = collectPatchPillUses({
            flowId: this._flowSysId,
            actions: { insert: this._actionInserts, update: this._actionUpdates },
            flowLogics: { insert: this._logicInserts, update: this._logicUpdates },
            subflows: { insert: this._subflowInserts, update: this._subflowUpdates }
        }).filter(use => {
            const supplied = this._subflowSupplied[use.uiUniqueIdentifier];
            const isSubflowUpdate = this._subflowUpdates.some(update => update.uiUniqueIdentifier === use.uiUniqueIdentifier);
            return !isSubflowUpdate || (supplied ?? []).includes(use.inputName);
        });
        if (!uses.length) return;
        const existing = readLabelCache(this._definition);
        const fresh = uses.filter(use => {
            const saved = existing.find(entry => entry.name === use.name);
            return !(saved?.usedInstances[use.uiUniqueIdentifier] ?? []).includes(use.inputName);
        });
        const known: FlowPillUse[] = [];
        const unbound: FlowPillUse[] = [];
        for (const use of fresh) {
            const saved = existing.find(entry => entry.name === use.name);
            (saved?.label ? known : unbound).push(use);
        }
        const byName = new Map<string, FlowLabelCacheEntry>();
        for (const use of known) {
            const entry = byName.get(use.name) ?? { name: use.name, usedInstances: [] };
            if (!entry.usedInstances.some(instance => instance.uiUniqueIdentifier === use.uiUniqueIdentifier && instance.inputName === use.inputName)) {
                entry.usedInstances.push({ uiUniqueIdentifier: use.uiUniqueIdentifier, inputName: use.inputName });
            }
            byName.set(use.name, entry);
        }
        this._labelCacheUpdates.push(...byName.values());
        if (!unbound.length) return;
        const reader = this._needReader(`Binding the data pill ${unbound[0].name}`);
        const pending: FlowPillSource[] = [
            ...this._actionInserts.map(insert => {
                const action = this._newActions.find(candidate => candidate.ui === insert.uiUniqueIdentifier);
                return action ? actionPillSource(insert, { name: action.name, outputs: action.definition.outputs }, [text(action.entry["type"])]) : undefined;
            }).filter((source): source is FlowPillSource => source !== undefined),
            ...this._subflowInserts.map(insert => {
                const step = this._newSubflows.find(candidate => candidate.ui === insert.uiUniqueIdentifier);
                return step ? this._sources.find(source => source.uiUniqueIdentifier === insert.uiUniqueIdentifier) : undefined;
            }).filter((source): source is FlowPillSource => source !== undefined)
        ];
        const sources = [
            ...pillSourcesFromDefinition(readResultOf(this._definition, this._deleted), pending),
            ...this._logicInserts.map(insert => logicPillSource(insert)),
            ...this._sources.filter(source => source.kind === "action" && !pending.some(candidate => candidate.uiUniqueIdentifier === source.uiUniqueIdentifier)
                && !stepsOfKind(this._definition, "action").some(step => uiOf(step) === source.uiUniqueIdentifier))
        ];
        const plan = await reader.planLabelCache(unbound, sources, {
            existing,
            readColumn: reader.pillColumnReader(),
            subflowInputs: subflowInputsForPills(this._inputInserts, firstList(this._definition, ["inputs", "flowInputs"]))
        });
        this._labelCacheInserts.push(...plan.insert);
        this._labelCacheUpdates.push(...plan.update);
    }

    // ---------------------------------------------------------------- the patch

    private _changeSet(): FlowChangeSet {
        const patch: FlowPatch = { flowId: this._flowSysId };
        const section = <I, U, D>(insert: I[], update: U[], remove: D[]): { insert?: I[]; update?: U[]; delete?: D[] } | undefined => {
            if (!insert.length && !update.length && !remove.length) return undefined;
            return { ...(insert.length ? { insert } : {}), ...(update.length ? { update } : {}), ...(remove.length ? { delete: remove } : {}) };
        };
        const set = <K extends keyof FlowPatch>(key: K, value: FlowPatch[K] | undefined): void => {
            if (value !== undefined) patch[key] = value;
        };
        set("triggerInstances", section([], this._triggerUpdates, [] as never[]));
        set("inputs", section(this._inputInserts, this._inputUpdates, this._inputDeletes));
        set("outputs", section(this._outputInserts, this._outputUpdates, this._outputDeletes));
        set("actions", section(this._actionInserts, this._actionUpdates, this._actionDeletes));
        set("flowLogics", section(this._logicInserts, this._logicUpdates, this._logicDeletes));
        set("subflows", section(this._subflowInserts, this._subflowUpdates, this._subflowDeletes));
        set("flowVariables", section(this._variableInserts, [] as never[], [] as never[]));
        set("labelCache", section(this._labelCacheInserts, this._labelCacheUpdates, [] as never[]));
        set("stages", section(this._stageInserts, this._stageUpdates, [] as never[]));
        const changeSet: FlowChangeSet = { patch };
        const supplied = Object.fromEntries(Object.entries(this._subflowSupplied)
            .filter(([ui]) => this._subflowInserts.some(insert => insert.uiUniqueIdentifier === ui) || this._subflowUpdates.some(update => update.uiUniqueIdentifier === ui)));
        if (Object.keys(supplied).length) changeSet.subflowSuppliedInputs = supplied;
        if (this._shiftedFrom !== undefined) {
            this._warnings.push(`Steps at order ${this._shiftedFrom} and after move up by one to make room for the subflow step.`);
        }
        return changeSet;
    }
}

function isEmptyPatch(patch: FlowPatch): boolean {
    return Object.keys(patch).every(key => key === "flowId");
}

/**
 * Plan an update of an existing flow from an update manifest (the planning
 * half). Sends nothing itself; reads only
 * through `options.reader`, and only for inserts, a trigger table change, a new data pill and a stage
 * template (a plan that needs a read without a reader is refused).
 *
 * In order: {@link validateFlowUpdateManifest}; the manifest `scope` must be the flow's;
 * {@link reduceFlowManifest} (an unchanged export stops here with `unchanged: true`); the resolved
 * validation; then the patch sections:
 *
 * - deletes by order, identity or sys_id (`actions|flowLogics|subflows.delete`, saved sys_ids);
 * - the trigger update `{id, metadata, inputs}` listing only the changed inputs, each
 *   `{id?, name, displayField, scriptActive, parameter: flowDesignParameter(saved.parameter), value, displayValue}`;
 *   a changed `condition` sends `metadata: DEFAULT_TRIGGER_METADATA` (the instance re-derives the
 *   predicate), a table change takes `displayField` and the label from `readTableDescriptor`;
 * - action updates `{uiUniqueIdentifier, type: 'action', inputs: [{name, value: envelope}]}` with only the
 *   changed inputs (a name the saved step does not have is refused: "refusing to add an input"), plus
 *   `parent`/`parentUiId` when moved; logic updates (`buildFlowLogicUpdate`); subflow step updates
 *   (the full step, `subflowSuppliedInputs` naming the changed inputs);
 * - inserts through the step builders (`buildActionInsert`/`buildTypedInputs`, `planFlowLogicInserts`,
 *   `planSubflowStep`), with step pills rewritten to identities (`rewriteStepPills`); a subflow step with
 *   `insert: true` shifts every saved step at or after its order up by one (order updates);
 * - `errorHandling` on a flow without one (`planErrorHandling`; saved top-level steps move under the Try);
 * - flow variables (`buildFlowVariableInserts`), stages (`buildStageUpdates`, `buildStageInserts`; an
 *   insert must name every saved stage), subflow inputs and outputs;
 * - the label cache: for a pill the saved cache has with a label, `{name, usedInstances: [new uses]}` in
 *   `labelCache.update`; a new pill is bound (`planLabelCache`).
 *
 * Before returning, the final plan (saved steps that survive, updates applied, inserts) is checked with
 * `validateStepPlan`: unique orders and identities, parent aliases agreeing, no parent cycle, each Catch
 * connected to a Try of its kind (Catch `35d60003e6022010a5e40cdd1254dd21` to Try
 * `07223332de022010ec58424b73829721`, Top Level Catch `35d60003e6022010a5e40cdd1254dd23` to Top Level Try
 * `e9060aa2c3013010ace8b740ad40dd51`) as siblings, each Try paired once; and the patch document is built
 * once (`buildFlowPatchDocument`, style `update`).
 *
 * @param definition The saved definition (`FlowUpdater.readDefinition`)
 * @throws FlowUpdateError `invalid_input` for any refusal (message ends "Nothing was written."); a policy
 *   refusal from a read unchanged.
 */
export async function planFlowUpdate(definition: Rec, manifest: unknown, options: FlowUpdatePlanOptions = {}): Promise<FlowUpdatePlan> {
    if (!isRecord(definition)) refuse("The saved flow definition is required (FlowUpdater.readDefinition)");
    const flowSysId = options.flowSysId ?? text(definition["id"]);
    if (!isFlowSysId(flowSysId)) refuse("The flow sys_id must be 32 lowercase hex characters (the definition's id)");
    try {
        const validated = validateFlowUpdateManifest(manifest);
        const scope = options.scope ?? (text(definition["scope"]) || "global");
        if (validated.scope !== undefined && ![scope, text(definition["scope"])].includes(validated.scope)) {
            refuse(`The update manifest names scope ${validated.scope}, but the flow is in ${scope}`, flowSysId);
        }
        const reduction = reduceFlowManifest(definition, validated, options);
        const base = { keptSteps: reduction.keptSteps, keptValues: reduction.keptValues, reduced: reduction.manifest };
        const unchangedPlan = (warnings: string[] = []): FlowUpdatePlan => {
            const patch: FlowPatch = { flowId: flowSysId };
            return { changeSet: { patch }, patch, changes: [], unchanged: true, warnings, ...base };
        };
        const differs = Object.keys(reduction.manifest).length > 0;
        if (!differs && !reduction.logicEdits.length) return unchangedPlan();
        const resolved = differs ? validateFlowUpdateManifest(reduction.manifest, { resolved: true }) : reduction.manifest;
        if (reduction.logicEdits.length && (resolved.subflows ?? []).some(entry => entry.insert === true)) {
            refuse("A subflow insertion shifts existing step orders and cannot be combined with logic changes in one manifest; send the insertion as its own update", flowSysId);
        }
        const builder = new UpdatePlanBuilder(definition, resolved, reduction, flowSysId, scope, options.newId ?? newUiUniqueIdentifier, options.reader);
        const built = await builder.build();
        const patch = built.changeSet.patch;
        if (isEmptyPatch(patch)) return unchangedPlan(built.warnings);
        buildFlowPatchDocument(patch, { style: "update" });
        return { changeSet: built.changeSet, patch, changes: built.changes, unchanged: false, warnings: built.warnings, ...base };
    } catch (error) {
        if (isPolicyRefusal(error) || error instanceof FlowUpdateError) throw error;
        if (isFlowPatchError(error)) throw refusal(error.message, flowSysId);
        throw refusal(errorText(error), flowSysId);
    }
}

// ================================================================
// Instance-backed planner and the convenience updater
// ================================================================

const VARIABLE_TABLE = "sys_hub_flow_variable";
const VARIABLE_FIELDS = "sys_id,name,element,label,internal_type,order,mandatory,read_only,attributes";

/**
 * Plans an update with `FlowAuthoringManager` as the reader (action types, action definitions, subflows,
 * table descriptors, data pill columns, stage templates). Every request is a read.
 */
export class FlowUpdatePlanner {
    private _instance: ServiceNowInstance;
    private _authoring: FlowAuthoringManager;
    private _logger: Logger = new Logger("FlowUpdatePlanner");

    /** @param instance The instance to read from. Sends nothing. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
        this._authoring = new FlowAuthoringManager(instance);
    }

    /**
     * Plan an update of `target` (see {@link planFlowUpdate}). The manifest's shape is checked before
     * anything is read. When the manifest lists flow variables and the definition carries none (an older
     * flow), sends `GET /api/now/table/sys_hub_flow_variable` (`model=<flow>^ORDERBYorder`, limit 500) and
     * compares against those rows.
     *
     * @param definition The definition `FlowUpdater.readDefinition(target)` returned
     * @throws FlowUpdateError `invalid_input` for any refusal, `record_unreadable` when the variable read
     *   fails; a policy refusal unchanged. Nothing is written.
     */
    public async plan(target: FlowUpdateTarget, definition: Rec, manifest: unknown, options: { newId?: () => string } = {}): Promise<FlowUpdatePlan> {
        const validated = validateFlowUpdateManifest(manifest);
        let flowVariableRows: Rec[] | undefined;
        if (validated.flowVariables?.length && !records(definition?.["flowVariables"]).length) {
            flowVariableRows = await this._readVariables(target.sysId);
        }
        const plan = await planFlowUpdate(definition, validated, {
            flowSysId: target.sysId,
            scope: target.scope,
            reader: this._authoring,
            newId: options.newId,
            flowVariableRows,
            flow: { sysId: target.sysId, name: target.name, type: target.type, scope: target.scope, active: target.active, status: target.status }
        });
        this._logger.info(`Planned update of flow ${target.sysId}: ${plan.unchanged ? "unchanged" : `${plan.changes.length} change(s)`}`);
        return plan;
    }

    private async _readVariables(flowSysId: string): Promise<Rec[]> {
        let response: IHttpResponse<unknown>;
        try {
            response = await new TableAPIRequest(this._instance).get<unknown>(VARIABLE_TABLE, {
                sysparm_query: `model=${flowSysId}^ORDERBYorder`,
                sysparm_limit: "500",
                sysparm_fields: VARIABLE_FIELDS,
                sysparm_display_value: "false",
                sysparm_exclude_reference_link: "true"
            }, true);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const status = httpStatusFromRequestError(error);
            throw new FlowUpdateError("record_unreadable", { flowSysId, cause: error },
                `Flow update (flow ${flowSysId}): record_unreadable: reading ${VARIABLE_TABLE} failed${status ? ` (HTTP ${status})` : ""}: ${summarizeRequestError(error)}. ${NOTHING_WRITTEN}`);
        }
        const body = isRecord(response?.bodyObject) ? response.bodyObject : isRecord(response?.data) ? response.data : undefined;
        const rows = body?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows)) {
            throw new FlowUpdateError("record_unreadable", { flowSysId },
                `Flow update (flow ${flowSysId}): record_unreadable: ${VARIABLE_TABLE} answered ${response?.status ?? "nothing"} or a malformed result. ${NOTHING_WRITTEN}`);
        }
        return records(rows);
    }
}

/**
 * Updates a flow from an update manifest: resolve, read, plan, then `FlowUpdater.apply`.
 */
export class FlowManifestUpdater {
    private _updater: FlowUpdater;
    private _planner: FlowUpdatePlanner;

    /** @param instance The instance every call is sent to. Sends nothing. */
    public constructor(instance: ServiceNowInstance) {
        this._updater = new FlowUpdater(instance);
        this._planner = new FlowUpdatePlanner(instance);
    }

    /**
     * Update a flow from a partial manifest or a whole export.
     *
     * In order: {@link validateFlowUpdateManifest} (nothing is sent for a malformed manifest);
     * `FlowUpdater.resolveTarget(identifier)` (exact sys_id or name); `FlowUpdater.readDefinition`;
     * {@link FlowUpdatePlanner.plan} (reads only). An unchanged plan returns `unchanged: true` without
     * calling `apply` (no lock, no write, no version). Otherwise `FlowUpdater.apply(target, definition,
     * plan.changeSet, options)`: with `preview` it returns the document without locking or writing;
     * otherwise it writes under the edit lock and proves the result by read-back, Autosave and capture
     * (see `FlowUpdater.apply`; a published flow is refused there unless NSE-129's path allows it).
     *
     * @returns The apply result plus `changes`, `keptSteps`, `keptValues` and the `plan`
     * @throws FlowUpdateError from the resolve, read, plan or apply; a policy refusal unchanged.
     */
    public async updateFlowFromManifest(identifier: string, manifest: unknown, options: FlowManifestUpdateOptions = {}): Promise<FlowManifestUpdateResult> {
        const validated = validateFlowUpdateManifest(manifest);
        const target = await this._updater.resolveTarget(identifier);
        const definition = await this._updater.readDefinition(target);
        const plan = await this._planner.plan(target, definition, validated, { newId: options.newId });
        const extra = { changes: plan.changes, keptSteps: plan.keptSteps, keptValues: plan.keptValues, plan };
        if (plan.unchanged) {
            return {
                flow: { sysId: target.sysId, name: target.name, status: target.status, active: target.active },
                preview: Boolean(options.preview),
                unchanged: true,
                version: null,
                lock: "not_acquired",
                warnings: [...plan.warnings],
                ...extra
            };
        }
        const applyOptions: FlowUpdateOptions = { ...options };
        delete (applyOptions as FlowManifestUpdateOptions).newId;
        const result = await this._updater.apply(target, definition, plan.changeSet, applyOptions);
        return { ...result, warnings: [...plan.warnings, ...result.warnings], ...extra };
    }
}

/** Convenience over {@link FlowManifestUpdater.updateFlowFromManifest}. */
export function updateFlowFromManifest(
    instance: ServiceNowInstance,
    identifier: string,
    manifest: unknown,
    options: FlowManifestUpdateOptions = {}
): Promise<FlowManifestUpdateResult> {
    return new FlowManifestUpdater(instance).updateFlowFromManifest(identifier, manifest, options);
}
