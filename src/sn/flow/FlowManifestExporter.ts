import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { FlowAuthoringManager } from "./FlowAuthoringManager";
import { httpStatusFromRequestError, summarizeRequestError } from "./ProcessFlowResult";
import { isFlowSysId, isFlowTransactionScope } from "./authoring/FlowAuthoringModels";
import type { FlowDefinitionReadResult, FlowTriggerSpec, SubflowInputSpec, SubflowOutputSpec } from "./authoring/FlowAuthoringModels";
import type {
    FlowManifest,
    FlowManifestAction,
    FlowManifestLogic,
    FlowManifestStage,
    FlowManifestSubflowStep,
    FlowManifestVariable
} from "./authoring/FlowManifest";
import { FLOW_LOGIC_DEFINITIONS } from "./authoring/FlowLogic";
import { SUPPORTED_TRIGGER_TYPES, parseSimpleCondition } from "./authoring/FlowTriggers";
import { resolveFlowVariableType, sanitizeFlowVariableName } from "./authoring/FlowVariables";
import { DEFAULT_STAGE_DURATION, DEFAULT_STAGE_STATES, stageList, stageStatesList } from "./authoring/FlowStages";
import { subflowIOType } from "./authoring/FlowSubflows";
import { encodeTemplateValue } from "./authoring/FlowActionSteps";
import { inputRawValue } from "./authoring/FlowReadback";
import { maskSensitiveDefinition } from "./FlowSensitivity";

/**
 * Export a saved flow or subflow as a replayable {@link FlowManifest} (NSE-136): the document
 * `FlowAuthoringManager.createFlowFromManifest` takes, so an export can be copied
 * to another instance, kept in source control, or edited and fed back.
 *
 * - {@link exportDefinitionToManifest} (alias {@link exportFlowDefinition}): pure; a ProcessFlow
 *   definition in, a manifest plus `unsupported` and `warnings` out. The single exporter the update
 *   planner (NSE-128) uses, through its `origins` option.
 * - {@link toCreateManifest}: a trailing Top Level Try / Catch becomes `errorHandling`.
 * - {@link FlowManifestExporter.export}: reads the definition and exports it.
 *
 * Nothing the exporter cannot replay is dropped silently: it is listed in `unsupported` and `warnings`.
 */

// ================================================================
// Types
// ================================================================

/** A construct the export wrote but creation refuses, or left out because it cannot be described. */
export interface FlowExportUnsupported {
    kind: "trigger" | "action" | "logic" | "subflow";
    /** The step order, `null` when the saved order is unreadable; absent for a trigger. */
    order?: number | null;
    /** The enclosing step's order, when known. */
    parentOrder?: number;
    type: string;
    name: string;
    id: string;
    reason: string;
}

/** The exported flow's identity. */
export interface FlowExportFlow {
    sysId: string;
    name: string;
    type: "flow" | "subflow";
    scope: string;
    active: boolean;
    status: string;
}

/** What {@link exportDefinitionToManifest} returns. */
export interface FlowDefinitionExport {
    flow: FlowExportFlow;
    manifest: FlowManifest;
    unsupported: FlowExportUnsupported[];
    warnings: string[];
    /** With `maskSensitive`: what was replaced (names, never values). */
    masked?: string[];
}

/** A manifest step entry an export produced. */
export type FlowManifestStepEntry = FlowManifestAction | FlowManifestLogic | FlowManifestSubflowStep;

/**
 * How an action's `type` is written.
 * - `sysId` (default): the action type's sys_id (`actionTypeSysId`). Always resolves to exactly one
 *   definition, so a replay never fails on a name several scopes share (Update Record does).
 * - `name`: the action type's display name, else its internal name, else its sys_id.
 */
export type FlowExportActionTypeIdentity = "sysId" | "name";

/** What the caller knows about the flow beyond its definition (the `sys_hub_flow` row). */
export interface FlowExportFlowHint {
    sysId?: string;
    name?: string;
    type?: string;
    active?: boolean;
    status?: string;
    scope?: string;
}

/** Options of {@link exportDefinitionToManifest}. */
export interface ExportFlowDefinitionOptions {
    /**
     * `sys_hub_flow_variable` rows (raw values or `{display_value, value}` cells), used only when the
     * definition carries no `flowVariables`.
     */
    flowVariableRows?: Array<Record<string, unknown>>;
    /** Filled with the manifest entry each saved step produced (the saved step object is the key). */
    origins?: Map<Record<string, unknown>, FlowManifestStepEntry>;
    /** Default `sysId`. */
    actionTypeBy?: FlowExportActionTypeIdentity;
    /**
     * Replace every value that may be a credential by `[redacted]` (`maskSensitiveDefinition`, decided from
     * this definition's own field types) and list them in `masked`. The manifest then has to be completed
     * before it is replayed. Not together with `origins`, whose keys are the caller's step objects. Default false.
     */
    maskSensitive?: boolean;
}

/** Options of {@link FlowManifestExporter.export}. */
export interface FlowExportOptions {
    /**
     * The flow's transaction scope (`global` or a sys_scope sys_id). Default: the `sys_scope` of its
     * `sys_hub_flow` row, else `global`.
     */
    scope?: string;
    /** Default `sysId`; see {@link FlowExportActionTypeIdentity}. */
    actionTypeBy?: FlowExportActionTypeIdentity;
    /** Replace values that may be credentials; see {@link ExportFlowDefinitionOptions.maskSensitive}. Default false. */
    maskSensitive?: boolean;
}

/** Why {@link FlowManifestExporter.export} could not export. */
export type FlowExportFailureReason = "not_found" | "permission_denied" | "unreadable";

/** Result of {@link FlowManifestExporter.export}. */
export interface FlowExportResult {
    success: boolean;
    /** Present on success. */
    flow?: FlowExportFlow;
    /** Present on success. */
    manifest?: FlowManifest;
    unsupported: FlowExportUnsupported[];
    warnings: string[];
    /** With `maskSensitive`: what was replaced (names, never values). */
    masked?: string[];
    /** Where the definition came from: the ProcessFlow read, or the newest `sys_hub_flow_version.payload`. */
    source?: "processflow" | "version_payload";
    failureReason?: FlowExportFailureReason;
    httpStatus?: number;
    errorMessage?: string;
}

// ================================================================
// Value helpers (pure)
// ================================================================

const RECORD_TRIGGER_TYPES: ReadonlySet<string> = new Set(["record_create", "record_update", "record_create_or_update"]);
const CONDITION_LOGIC: ReadonlySet<string> = new Set(["if", "else if", "do the following until"]);
const VALUE_LOGIC: ReadonlySet<string> = new Set(["set flow variables", "assign subflow outputs"]);
const TEMPLATE_KEY = /^[A-Za-z_][A-Za-z0-9_.]*$/;

const LOGIC_BY_ID = new Map<string, string>();
const LOGIC_BY_TYPE = new Map<string, string>();
const LOGIC_BY_NAME = new Map<string, string>();
for (const [key, row] of Object.entries(FLOW_LOGIC_DEFINITIONS)) {
    if (row.id) LOGIC_BY_ID.set(row.id.toLowerCase(), key);
    if (row.type) LOGIC_BY_TYPE.set(row.type.toUpperCase(), key);
    if (row.name) LOGIC_BY_NAME.set(row.name.toLowerCase(), key);
    LOGIC_BY_NAME.set(key, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A cell's `value`, `sys_id`, `sysId`, `name`, `display_value` or `displayValue`, else the scalar. */
function text(value: unknown): string {
    if (value === null || value === undefined) return "";
    if (isRecord(value)) {
        for (const key of ["value", "sys_id", "sysId", "name", "display_value", "displayValue"]) {
            const inner = value[key];
            if (inner !== undefined && inner !== null) return text(inner);
        }
        return "";
    }
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
    return "";
}

function truthy(value: unknown): boolean {
    if (value === true) return true;
    const raw = text(value).trim().toLowerCase();
    return raw === "true" || raw === "1" || raw === "yes";
}

function firstText(...values: unknown[]): string {
    for (const value of values) {
        const found = text(value).trim();
        if (found) return found;
    }
    return "";
}

function records(value: unknown): Array<Record<string, unknown>> {
    return Array.isArray(value) ? (value as unknown[]).filter(isRecord) : [];
}

/** The first of `keys` that holds a non-empty list. */
function listOf(definition: Record<string, unknown>, keys: readonly string[]): Array<Record<string, unknown>> {
    for (const key of keys) {
        const list = records(definition[key]);
        if (list.length) return list;
    }
    return [];
}

/** `attributes` as a map: the read-back returns an object, table rows a comma-joined `key=value` string. */
function attributesOf(value: unknown): Record<string, string> {
    const result: Record<string, string> = {};
    if (isRecord(value) && !("value" in value) && !("display_value" in value)) {
        for (const [key, item] of Object.entries(value)) result[key] = text(item);
        return result;
    }
    for (const part of text(value).split(",")) {
        const separator = part.indexOf("=");
        if (separator <= 0) continue;
        const key = part.slice(0, separator).trim();
        if (key) result[key] = part.slice(separator + 1).trim();
    }
    return result;
}

/**
 * A saved step order as a manifest order: the trailing integer after the last `➛` (`2➛1` is 1).
 * `null` for an empty, zero or unreadable order. Pure.
 */
export function trailingStepOrder(value: unknown): number | null {
    if (typeof value === "number" && Number.isSafeInteger(value)) return value > 0 ? value : null;
    const raw = text(value).trim();
    if (!raw) return null;
    const tail = raw.includes("➛") ? raw.split("➛").pop() : raw;
    const parsed = Number.parseInt(tail, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** A saved step's identity and manifest order. */
export interface FlowExportStepRef {
    ui: string;
    order: number;
}

/**
 * Rewrite identity pills to order pills: `{{<uiUniqueIdentifier>.` becomes
 * `{{step_<order>.` when exactly one step has that order. A pill naming no known step (a trigger, a flow
 * variable, a subflow input) or a step whose order another nested step shares is left as written. Pure.
 */
export function pillsByOrder(value: string, steps: readonly FlowExportStepRef[]): string {
    return String(value).replace(/\{\{([^{}.]+)\./g, (match: string, ui: string) => {
        const order = steps.find(step => step.ui === ui)?.order;
        return order && steps.filter(step => step.order === order).length === 1 ? `{{step_${order}.` : match;
    });
}

function logicDefinitionOf(step: Record<string, unknown>): Record<string, unknown> {
    return [step["logicDefinition"], step["flowLogicDefinition"]].find(isRecord) ?? {};
}

/**
 * The {@link FLOW_LOGIC_DEFINITIONS} key of a saved logic block: by definition id
 * (`flowLogicDefinition.id`, else `definitionId`), then definition type (`IF`, `ELSE`, ...), then name.
 * `null` for a block the table does not know. Pure.
 */
export function logicKeyOf(step: Record<string, unknown>): string | null {
    const row = logicDefinitionOf(step);
    const id = firstText(row["id"], row["sysId"], row["sys_id"], step["definitionId"], step["logicDefinitionId"], step["logic_definition"]).toLowerCase();
    if (id && LOGIC_BY_ID.has(id)) return LOGIC_BY_ID.get(id);
    const type = firstText(row["type"], step["type"]).toUpperCase();
    if (type && LOGIC_BY_TYPE.has(type)) return LOGIC_BY_TYPE.get(type);
    const name = firstText(row["name"], step["name"], step["label"]).toLowerCase();
    if (name && LOGIC_BY_NAME.has(name)) return LOGIC_BY_NAME.get(name);
    return null;
}

/**
 * Decode a saved `template_value` (`field=value^other=value`, `^` inside a value doubled) into the flat
 * object `encodeTemplateValue` writes. `undefined` when the text is not exactly that encoding (an encoded
 * query with operators, `^EQ`, a repeated field): the caller keeps the string.
 */
function decodeTemplateValue(encoded: string): Record<string, string> | undefined {
    if (!encoded) return undefined;
    const parts: string[] = [];
    let current = "";
    for (let index = 0; index < encoded.length; index++) {
        const char = encoded[index];
        if (char !== "^") {
            current += char;
        } else if (encoded[index + 1] === "^") {
            current += "^";
            index++;
        } else {
            parts.push(current);
            current = "";
        }
    }
    parts.push(current);
    const result: Record<string, string> = {};
    for (const part of parts) {
        const separator = part.indexOf("=");
        if (separator <= 0) return undefined;
        const key = part.slice(0, separator);
        if (!TEMPLATE_KEY.test(key) || Object.hasOwn(result, key)) return undefined;
        result[key] = part.slice(separator + 1);
    }
    try {
        return encodeTemplateValue(result, "export", "template") === encoded ? result : undefined;
    } catch {
        return undefined;
    }
}

/** Name to raw value, empty values skipped, objects unwrapped. */
function inputsMap(rawInputs: unknown): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    if (Array.isArray(rawInputs)) {
        for (const item of records(rawInputs)) {
            const name = firstText(item["name"], item["label"]);
            if (!name) continue;
            const value = inputRawValue(item);
            if (value === undefined || value === null || value === "") continue;
            result[name] = typeof value === "object" ? text(value) : value;
        }
    } else if (isRecord(rawInputs)) {
        for (const [key, value] of Object.entries(rawInputs)) {
            if (value === undefined || value === null || value === "") continue;
            result[key] = typeof value === "object" ? text(value) : value;
        }
    }
    return result;
}

function parameterType(input: Record<string, unknown>): string {
    const parameter = isRecord(input["parameter"]) ? input["parameter"] : {};
    return text(parameter["type"] ?? input["type"]).toLowerCase();
}

function mapStrings(value: unknown, rewrite: (value: string) => string): unknown {
    if (typeof value === "string") return rewrite(value);
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, rewrite)]));
    return value;
}

// ================================================================
// The exporter (pure)
// ================================================================

/** Trigger: the first trigger instance, record shortcuts lifted, inputs left at their declared default omitted. */
function exportTrigger(
    definition: Record<string, unknown>,
    unsupported: FlowExportUnsupported[],
    warnings: string[]
): FlowTriggerSpec | undefined {
    const trigger = listOf(definition, ["triggerInstances"])[0];
    if (!trigger) {
        const reason = "Flow has no trigger instance in the definition";
        unsupported.push({ kind: "trigger", type: "missing", name: "missing", id: "", reason });
        warnings.push(reason);
        return undefined;
    }
    const row = isRecord(trigger["triggerDefinition"]) ? trigger["triggerDefinition"] : {};
    const type = firstText(row["type"], trigger["type"], trigger["trigger_type"], trigger["triggerDefinitionType"]).toLowerCase();
    const values: Record<string, string | number | boolean | null> = {};
    for (const input of records(trigger["inputs"])) {
        const name = firstText(input["name"]);
        const raw = inputRawValue(input);
        if (!name || raw === undefined || raw === null || raw === "") continue;
        const value = typeof raw === "object" ? text(raw) : raw as string | number | boolean;
        const parameter = isRecord(input["parameter"]) ? input["parameter"] : {};
        const declaredDefault = text(parameter["defaultValue"]);
        // Creation writes every declared input, the default when none is given: an input at its default replays unchanged.
        if (declaredDefault !== "" && text(value) === declaredDefault && name !== "table" && name !== "condition") continue;
        values[name] = value;
    }
    const id = firstText(trigger["id"], trigger["sysId"], trigger["sys_id"]);
    if (!SUPPORTED_TRIGGER_TYPES.has(type)) {
        const reason = `Trigger type "${type || "unknown"}" is not supported by createFlowFromManifest`;
        unsupported.push({ kind: "trigger", type: type || "unknown", name: firstText(row["name"], trigger["name"]) || type || "unknown", id, reason });
        warnings.push(reason);
        return { type: type || "unknown", ...(Object.keys(values).length ? { inputs: values } : {}) };
    }
    const spec: FlowTriggerSpec = { type };
    if (RECORD_TRIGGER_TYPES.has(type)) {
        const { table, condition, ...rest } = values;
        if (table !== undefined) spec.table = text(table);
        // Flow Designer closes a condition with ^EQ; creation takes the bare predicate.
        const bare = condition === undefined ? "" : text(condition).replace(/\^EQ$/, "");
        if (bare) {
            spec.condition = bare;
            try {
                parseSimpleCondition(bare);
            } catch {
                const reason = `Trigger condition "${bare}" is not a single predicate; createFlowFromManifest refuses it`;
                unsupported.push({ kind: "trigger", type, name: firstText(row["name"], trigger["name"]) || type, id, reason });
                warnings.push(reason);
            }
        }
        if (Object.keys(rest).length) spec.inputs = rest;
    } else if (Object.keys(values).length) {
        spec.inputs = values;
    }
    return spec;
}

function exportSubflowInputs(items: Array<Record<string, unknown>>, kind: "input" | "output", warnings: string[]): Array<SubflowInputSpec | SubflowOutputSpec> {
    const sorted = [...items].sort((a, b) => (Number(text(a["order"])) || 0) - (Number(text(b["order"])) || 0));
    const out: Array<SubflowInputSpec | SubflowOutputSpec> = [];
    for (const item of sorted) {
        const name = firstText(item["name"], item["element"]);
        if (!name) continue;
        const entry: SubflowInputSpec = { name };
        const label = firstText(item["label"]);
        if (label && label !== name) entry.label = label;
        const type = firstText(item["type"], item["internal_type"]);
        const meta = subflowIOType(type);
        if (type && meta.type !== "string") entry.type = meta.type;
        if (kind === "input" && truthy(item["mandatory"])) entry.mandatory = true;
        if (truthy(item["readonly"] ?? item["read_only"])) entry.readonly = true;
        const reference = firstText(item["reference"]);
        if (reference) entry.reference = reference;
        if (meta.type === "reference" && !reference) warnings.push(`Subflow ${kind} "${name}" is a reference with no table; give it reference before replaying.`);
        const defaultValue = item["defaultValue"] ?? item["default_value"];
        if (defaultValue !== undefined && defaultValue !== null && defaultValue !== "") {
            entry.defaultValue = typeof defaultValue === "object" ? text(defaultValue) : defaultValue as string | number | boolean;
        }
        if (kind === "input" && meta.type === "choice") {
            const choices = records(item["choices"]).map(choice => ({ value: firstText(choice["value"]), label: firstText(choice["label"]) }))
                .filter(choice => choice.value)
                .map(choice => (choice.label && choice.label !== choice.value ? choice : { value: choice.value }));
            if (choices.length) entry.choices = choices;
            else warnings.push(`Subflow input "${name}" is a choice with no readable choices; add choices before replaying.`);
        }
        out.push(entry);
    }
    return out;
}

function exportVariables(variables: Array<Record<string, unknown>>, warnings: string[]): FlowManifestVariable[] {
    const out: FlowManifestVariable[] = [];
    for (const variable of variables) {
        // ProcessFlow carries the variable's name; sys_hub_flow_variable rows carry the model back-reference in
        // `name` and the real name in `element`.
        const refName = text(variable["name"]).trim();
        const element = text(variable["element"]).trim();
        const label = text(variable["label"]).trim();
        const name = element
            || (/^var__m_/.test(refName) ? sanitizeFlowVariableName(label || refName).replace(/^(\d)/, "_$1") : refName)
            || sanitizeFlowVariableName(label);
        if (!name) continue;
        if (sanitizeFlowVariableName(name) !== name) {
            warnings.push(`Flow variable "${name}" has a name creation refuses (it must be lower case a-z, 0-9, _).`);
        }
        const entry: FlowManifestVariable = { name };
        if (label && label !== name) entry.label = label;
        const attributes = attributesOf(variable["attributes"]);
        const type = firstText(variable["type"], attributes["uiType"], variable["internal_type"]);
        if (type) entry.type = type;
        const typeLabel = firstText(variable["type_label"], attributes["uiTypeLabel"]);
        if (typeLabel && typeLabel !== resolveFlowVariableType(type || undefined).label) entry.type_label = typeLabel;
        const order = trailingStepOrder(variable["order"]);
        if (order !== null) entry.order = order;
        if (truthy(variable["mandatory"])) entry.mandatory = true;
        if (truthy(variable["readonly"] ?? variable["read_only"])) entry.readonly = true;
        const uiId = firstText(variable["uiUniqueIdentifier"], variable["ui_unique_identifier"], attributes["uiUniqueId"]);
        if (uiId) entry.uiUniqueIdentifier = uiId;
        out.push(entry);
    }
    return out;
}

function exportStages(definition: Record<string, unknown>, warnings: string[]): FlowManifestStage[] {
    const defaults = DEFAULT_STAGE_STATES.map(state => `${state.name}=${state.label}`).sort().join("|");
    const out: FlowManifestStage[] = [];
    const stages = stageList(definition).sort((a, b) => (Number(text(a["order"])) || 0) - (Number(text(b["order"])) || 0));
    for (const stage of stages) {
        const label = firstText(stage["label"], stage["name"]);
        if (!label) continue;
        const entry: FlowManifestStage = { label };
        const value = firstText(stage["value"]);
        if (value) entry.value = value;
        const order = Number.parseInt(text(stage["order"]), 10);
        if (Number.isSafeInteger(order) && order >= 0) entry.order = order;
        if (Array.isArray(stage["componentIndexes"]) && stage["componentIndexes"].length) {
            entry.componentIndexes = (stage["componentIndexes"] as unknown[]).map(Number).filter(Number.isInteger);
        }
        const duration = text(stage["duration"]);
        if (duration && duration !== DEFAULT_STAGE_DURATION) entry.duration = duration;
        const states = stage["states"];
        if (states !== undefined && (isRecord(states) || Array.isArray(states))) {
            try {
                const saved = stageStatesList(states as Parameters<typeof stageStatesList>[0]).map(state => `${state.name}=${state.label}`).sort().join("|");
                if (saved !== defaults) warnings.push(`Stage "${label}" has custom states; creation sends the default states.`);
            } catch {
                warnings.push(`Stage "${label}" has unreadable states; creation sends the default states.`);
            }
        }
        out.push(entry);
    }
    return out;
}

/**
 * Export a flow or subflow definition as a replayable manifest. Pure: reads only its arguments.
 *
 * Header: `name`, `description` (when not empty), `scope` (the definition's `scope`, else `sys_scope`,
 * else `flow.scope`, else `global`), `type` (`flow` or `subflow`), `runAs` when it is `user` or `system`.
 * A subflow gets `inputs` and `outputs`; a flow its first trigger instance as `trigger`: for the record
 * types `table` and `condition` are lifted (a closing `^EQ` removed) and the other inputs go to `inputs`,
 * leaving out empty values and those equal to the input's declared default (creation writes the default).
 * A trigger type creation does not support is written and reported; no trigger is reported as `missing`.
 *
 * Steps (actions, logic, subflow calls): `order` is the trailing integer of the saved order
 * ({@link trailingStepOrder}); `parentOrder` and `connectedToOrder` the orders of the steps whose
 * identities `parent` and `connectedTo` name. Actions: `type` per `options.actionTypeBy` and `inputs`,
 * a `template_value` input decoded into its field object when it is exactly that encoding. Logic: the
 * {@link FLOW_LOGIC_DEFINITIONS} key ({@link logicKeyOf}); `label` and `condition` for If, Else If and
 * Do the following until; `values` for Set Flow Variables and Assign Subflow Outputs; scalar `inputs`
 * otherwise. An unknown block is reported and left out. Subflow calls: the subflow's name (else its
 * sys_id), `inputs`, `comment`, `waitForCompletion`. In every string, identity pills become
 * `{{step_<order>.…}}` where the order names one step ({@link pillsByOrder}).
 *
 * Stages: `label`, `value`, `order`, `componentIndexes`, `duration` when not the default. Flow variables:
 * the definition's, else `options.flowVariableRows` (their `element` and `attributes` preferred).
 *
 * Warnings (not failures): orders several steps share (creation refuses the manifest until they are
 * renumbered), a parent that is not in the definition, custom stage states, variable or I/O problems.
 *
 * @param definition The ProcessFlow definition (`result.data`, or a `sys_hub_flow_version` payload)
 * @param flow What else is known about the flow (its `sys_hub_flow` row)
 */
export function exportDefinitionToManifest(
    definition: Record<string, unknown>,
    flow: FlowExportFlowHint = {},
    options: ExportFlowDefinitionOptions = {}
): FlowDefinitionExport {
    if (options.maskSensitive && options.origins) throw new Error("maskSensitive cannot be combined with origins.");
    const saved = isRecord(definition) ? definition : {};
    const masking = options.maskSensitive ? maskSensitiveDefinition(saved, undefined, records(options.flowVariableRows)) : undefined;
    const payload = masking?.definition ?? saved;
    const unsupported: FlowExportUnsupported[] = [];
    const warnings: string[] = [];
    const origins = options.origins;
    const actionTypeBy = options.actionTypeBy ?? "sysId";

    const name = firstText(payload["name"], flow.name);
    const description = firstText(payload["description"]);
    const scope = firstText(payload["scope"], payload["sys_scope"], flow.scope) || "global";
    const flowType: "flow" | "subflow" = firstText(payload["type"], flow.type).toLowerCase() === "subflow" ? "subflow" : "flow";
    const runAs = text(payload["runAs"]);

    const manifest: FlowManifest = { name, scope, type: flowType };
    if (description) manifest.description = description;
    if (runAs === "user" || runAs === "system") manifest.runAs = runAs;

    if (flowType === "subflow") {
        const inputs = exportSubflowInputs(listOf(payload, ["inputs", "flowInputs"]), "input", warnings);
        const outputs = exportSubflowInputs(listOf(payload, ["outputs", "flowOutputs"]), "output", warnings);
        if (inputs.length) manifest.inputs = inputs;
        if (outputs.length) manifest.outputs = outputs;
    } else {
        const trigger = exportTrigger(payload, unsupported, warnings);
        if (trigger) manifest.trigger = trigger;
    }

    const rawActions = listOf(payload, ["actionInstances", "actions"]);
    const rawLogic = listOf(payload, ["flowLogicInstances", "flowLogics"]);
    const rawSubflows = listOf(payload, ["subFlowInstances", "subflows"]);

    const steps: FlowExportStepRef[] = [];
    const orderOf = new Map<string, number>();
    for (const step of [...rawActions, ...rawLogic, ...rawSubflows]) {
        const order = trailingStepOrder(step["order"]);
        const ui = firstText(step["uiUniqueIdentifier"], step["ui_unique_identifier"], step["id"], step["sysId"]);
        if (order !== null && ui) {
            orderOf.set(ui, order);
            steps.push({ ui, order });
        }
    }
    const shared = [...new Set(steps.map(step => step.order))].filter(order => steps.filter(step => step.order === order).length > 1);
    for (const order of shared) {
        warnings.push(`Order ${order} is shared by ${steps.filter(step => step.order === order).length} nested steps; ` +
            "their identity pills are kept and createFlowFromManifest refuses the manifest until each step has its own order.");
    }

    const parentOrderOf = (step: Record<string, unknown>, where: string): number | null => {
        const parent = firstText(step["parentUiId"], step["parent_ui_id"], step["parent"]);
        if (!parent) return null;
        if (orderOf.has(parent)) return orderOf.get(parent);
        warnings.push(`${where} names parent ${parent}, which is not a step of this definition; it is exported at the top level.`);
        return null;
    };
    const rewrite = (value: string): string => pillsByOrder(value, steps);
    const stepInputs = (rawInputs: unknown, decodeTemplates = false): Record<string, unknown> => {
        const values = inputsMap(rawInputs);
        if (decodeTemplates && Array.isArray(rawInputs)) {
            for (const input of records(rawInputs)) {
                const inputName = firstText(input["name"]);
                const value = values[inputName];
                if (typeof value === "string" && parameterType(input) === "template_value") {
                    const decoded = decodeTemplateValue(value);
                    if (decoded) values[inputName] = decoded;
                }
            }
        }
        return mapStrings(values, rewrite) as Record<string, unknown>;
    };

    // Actions
    const actions: FlowManifestAction[] = [];
    for (const action of rawActions) {
        const order = trailingStepOrder(action["order"]);
        const actionType = isRecord(action["actionType"]) ? action["actionType"] : {};
        const bySysId = firstText(action["actionTypeSysId"], actionType["sysId"], actionType["sys_id"], actionType["id"]);
        const byName = firstText(actionType["name"], action["actionTypeName"], action["name"], actionType["internalName"], actionType["internal_name"]);
        const type = actionTypeBy === "sysId" ? bySysId || byName : byName || bySysId;
        if (!type) {
            const reason = `Action at order ${order ?? "unknown"} has no resolvable action type`;
            unsupported.push({ kind: "action", order, type: "", name: "", id: firstText(action["id"], action["sysId"], action["uiUniqueIdentifier"]), reason });
            warnings.push(reason);
            continue;
        }
        const entry: FlowManifestAction = { type };
        if (order !== null) entry.order = order;
        const parentOrder = parentOrderOf(action, `Action at order ${order ?? "unknown"}`);
        if (parentOrder !== null) entry.parentOrder = parentOrder;
        const inputs = stepInputs(action["inputs"], true);
        if (Object.keys(inputs).length) entry.inputs = inputs;
        origins?.set(action, entry);
        actions.push(entry);
    }
    actions.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    manifest.actions = actions;

    // Flow logic
    const logic: FlowManifestLogic[] = [];
    for (const block of rawLogic) {
        const order = trailingStepOrder(block["order"]);
        const key = logicKeyOf(block);
        const where = `Flow logic at order ${order ?? "unknown"}`;
        const parentOrder = parentOrderOf(block, where);
        if (!key) {
            const row = logicDefinitionOf(block);
            const rawName = firstText(row["name"], block["name"], block["label"]);
            const rawType = firstText(row["type"], block["type"]);
            const rawId = firstText(row["id"], row["sysId"], block["definitionId"], block["logicDefinitionId"]);
            const ui = firstText(block["uiUniqueIdentifier"]);
            const nested = [...rawActions, ...rawLogic, ...rawSubflows].filter(step => ui && firstText(step["parentUiId"], step["parent"]) === ui).length;
            const reason = `Flow logic "${rawName || rawType || rawId || "unknown"}" at order ${order ?? "unknown"} is not supported by createFlowFromManifest` +
                (nested ? `; the ${nested} step(s) inside it keep parentOrder ${order ?? "unknown"}` : "");
            unsupported.push({ kind: "logic", order, ...(parentOrder !== null ? { parentOrder } : {}), type: rawType || "unknown", name: rawName || rawType || "unknown", id: rawId, reason });
            warnings.push(reason);
            continue;
        }
        // `order` is required for logic; a Top Level Try (saved at order 0) is written without one and only
        // toCreateManifest can replay it.
        const entry = { type: key } as FlowManifestLogic;
        if (order !== null) entry.order = order;
        if (parentOrder !== null) entry.parentOrder = parentOrder;
        const connectedTo = firstText(block["connectedTo"], block["connected_to"]);
        if (connectedTo && orderOf.has(connectedTo)) entry.connectedToOrder = orderOf.get(connectedTo);
        const inputs = stepInputs(block["inputs"]);
        if (CONDITION_LOGIC.has(key)) {
            const label = text(inputs["condition_name"] ?? inputs["label"] ?? firstText(block["condition_name"], block["label"]));
            if (label) entry.label = label;
            const condition = text(inputs["condition"] ?? firstText(block["condition"]));
            if (condition) entry.condition = condition;
        } else if (VALUE_LOGIC.has(key)) {
            const assigned = stepInputs(key === "set flow variables" ? block["flowVariables"] : block["outputsToAssign"]);
            const values: Record<string, string> = {};
            for (const [field, value] of Object.entries({ ...inputs, ...assigned })) values[field] = text(value);
            if (Object.keys(values).length) entry.values = values;
        } else {
            const scalars: Record<string, string | number | boolean | null> = {};
            for (const [field, value] of Object.entries(inputs)) {
                if (value === null || ["string", "number", "boolean"].includes(typeof value)) scalars[field] = value as string | number | boolean | null;
            }
            if (Object.keys(scalars).length) entry.inputs = scalars;
        }
        origins?.set(block, entry);
        logic.push(entry);
    }
    logic.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (logic.length) manifest.logic = logic;

    // Subflow calls
    const subflows: FlowManifestSubflowStep[] = [];
    for (const call of rawSubflows) {
        const order = trailingStepOrder(call["order"]);
        const subflow = isRecord(call["subflow"]) ? call["subflow"] : isRecord(call["subFlow"]) ? call["subFlow"] : {};
        const byName = firstText(subflow["name"], call["subflowName"], call["name"]);
        const target = byName || firstText(subflow["sysId"], subflow["id"], call["subflowSysId"]);
        if (!target) {
            const reason = `Subflow call at order ${order ?? "unknown"} has no resolvable target subflow`;
            unsupported.push({ kind: "subflow", order, type: "subflow", name: "", id: firstText(call["id"], call["sysId"], call["uiUniqueIdentifier"]), reason });
            warnings.push(reason);
            continue;
        }
        if (!byName) {
            warnings.push(`Subflow call at order ${order ?? "unknown"} names its subflow only by sys_id ${target}, which may be a snapshot; replace it with the subflow's name or sys_hub_flow sys_id if the replay cannot find it.`);
        }
        const entry: FlowManifestSubflowStep = { subflow: target };
        if (order !== null) entry.order = order;
        const parentOrder = parentOrderOf(call, `Subflow call at order ${order ?? "unknown"}`);
        if (parentOrder !== null) entry.parentOrder = parentOrder;
        const inputs = stepInputs(call["inputs"]);
        if (Object.keys(inputs).length) entry.inputs = inputs;
        const comment = text(call["comment"]);
        if (comment) entry.comment = comment;
        const wait = call["waitForCompletion"];
        if (typeof wait === "boolean") entry.waitForCompletion = wait;
        else if (isRecord(wait) && text(wait["value"])) entry.waitForCompletion = truthy(wait["value"]);
        origins?.set(call, entry);
        subflows.push(entry);
    }
    subflows.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (subflows.length) manifest.subflows = subflows;

    const stages = exportStages(payload, warnings);
    if (stages.length) manifest.stages = stages;

    const savedVariables = listOf(payload, ["flowVariables"]);
    const variables = exportVariables(savedVariables.length ? savedVariables : records(options.flowVariableRows), warnings);
    if (variables.length) manifest.flowVariables = variables;

    return {
        flow: {
            sysId: firstText(flow.sysId, payload["id"], payload["sys_id"]),
            name,
            type: flowType,
            scope,
            active: flow.active ?? truthy(payload["active"]),
            status: firstText(payload["status"], flow.status)
        },
        manifest,
        unsupported,
        warnings,
        ...(masking ? { masked: masking.masked } : {})
    };
}

/** The story's name for {@link exportDefinitionToManifest}; same function. */
export const exportFlowDefinition: typeof exportDefinitionToManifest = exportDefinitionToManifest;

/** The manifest inside an export result, or the value itself. */
function unwrapExport(input: FlowManifest | FlowDefinitionExport | FlowExportResult): FlowManifest {
    const body = input as unknown as Record<string, unknown>;
    return isRecord(body?.["flow"]) && isRecord(body["manifest"]) ? body["manifest"] as unknown as FlowManifest : input as FlowManifest;
}

/**
 * Turn an export into a create manifest. An
 * export writes a flow's error handler as its saved blocks (`top level try`, `top level catch`); a create
 * manifest takes it as `errorHandling: {actions: [{type, inputs}]}`. Converted only when both blocks are
 * present, there is no `errorHandling` yet, the catch is enabled (`enabled` absent, `1` or `true`), holds
 * only actions, comes right after every other step and its actions are numbered consecutively after it;
 * otherwise the manifest is returned unchanged. Pure; accepts a manifest or a whole export result.
 */
export function toCreateManifest(input: FlowManifest | FlowDefinitionExport | FlowExportResult): FlowManifest {
    const manifest = unwrapExport(input);
    const logic = Array.isArray(manifest?.logic) ? manifest.logic : [];
    const block = (type: string): FlowManifestLogic | undefined => logic.find(entry => text(entry?.type ?? entry?.name).trim().toLowerCase() === type);
    const outer = block("top level try");
    const handler = block("top level catch");
    if (!outer || !handler || manifest.errorHandling || !/^(1|true)$/i.test(text(handler.inputs?.["enabled"] ?? true))) return manifest;
    const inside = (entry: { parentOrder?: number | string }): boolean => entry.parentOrder !== undefined && Number(entry.parentOrder) === handler.order;
    const rest = logic.filter(entry => entry !== outer && entry !== handler);
    const allActions = manifest.actions ?? [];
    const handled = allActions.filter(inside).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const calls = manifest.subflows ?? manifest.subFlows ?? [];
    const others = [...allActions.filter(entry => !inside(entry)), ...rest, ...calls];
    if ([...rest, ...calls].some(inside)
        || handler.order !== Math.max(0, ...others.map(entry => entry.order ?? 0)) + 1
        || handled.some((entry, index) => entry.order !== handler.order + 1 + index)) {
        return manifest;
    }
    const copy: FlowManifest = { ...manifest };
    delete copy.logic;
    copy.actions = allActions.filter(entry => !inside(entry));
    if (rest.length) copy.logic = rest;
    copy.errorHandling = { actions: handled.map(({ type, inputs }) => (inputs === undefined ? { type } : { type, inputs })) };
    return copy;
}

/** The export as text: the manifest as indented JSON, then the warnings. Pure. */
export function formatFlowExport(result: Pick<FlowDefinitionExport, "manifest" | "warnings">): string {
    const lines = [JSON.stringify(result.manifest, null, 2)];
    if (result.warnings?.length) {
        lines.push("", "Warnings:", ...result.warnings.map(warning => `  - ${warning}`));
    }
    return lines.join("\n");
}

// ================================================================
// The reader
// ================================================================

const FLOW_TABLE = "sys_hub_flow";
const FLOW_FIELDS = "sys_id,name,type,active,status,sys_scope";
const VERSION_TABLE = "sys_hub_flow_version";
const VARIABLE_TABLE = "sys_hub_flow_variable";
const VARIABLE_FIELDS = "sys_id,name,element,label,internal_type,order,mandatory,read_only,attributes";
const MAX_VARIABLES = 500;

interface RowsRead {
    ok: boolean;
    rows: Array<Record<string, unknown>>;
    status?: number;
    reason: string;
}

function isPermissionStatus(status: number | undefined): boolean {
    return status === 401 || status === 403;
}

/** A version payload as a definition: the parsed object, or its `data` / `result.data`. */
function payloadDefinition(payload: string): Record<string, unknown> | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(payload);
    } catch {
        return undefined;
    }
    const candidates = [parsed, isRecord(parsed) ? parsed["data"] : undefined,
        isRecord(parsed) && isRecord(parsed["result"]) ? parsed["result"]["data"] : undefined];
    return candidates.find((candidate): candidate is Record<string, unknown> => isRecord(candidate)
        && ["triggerInstances", "actionInstances", "flowLogicInstances", "subFlowInstances", "name"].some(key => key in candidate));
}

/**
 * Reads a saved flow or subflow and exports it as a replayable manifest. Read-only: every request is a GET.
 */
export class FlowManifestExporter {
    private _instance: ServiceNowInstance;
    private _authoring: FlowAuthoringManager;
    private _logger: Logger = new Logger("FlowManifestExporter");

    /** @param instance The instance to read from. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
        this._authoring = new FlowAuthoringManager(instance);
    }

    /**
     * Export a flow or subflow.
     *
     * Sends, all GETs:
     * 1. Unless `options.scope` is given, `/api/now/table/sys_hub_flow` (`sys_id=<id>`, limit 2, raw values)
     *    for the name, type, active, status and `sys_scope` (an empty scope reads as `global`). No row is
     *    `not_found`; 401/403 is `permission_denied`; any other failure is a warning and `global` is tried.
     * 2. The ProcessFlow read (`FlowAuthoringManager.readFlowDefinition`). When the definition comes back in
     *    another scope than the one asked for, it is read once more in that scope.
     * 3. Only when that read fails with something other than 401/403 (not found, API error, no usable
     *    definition): `/api/now/table/sys_hub_flow_version` (`flow=<id>^ORDERBYDESCsys_updated_on`, limit 1)
     *    and its `payload` JSON is exported instead (`source: 'version_payload'`, with a warning). A 401/403
     *    is surfaced as `permission_denied`, never papered over.
     * 4. When the definition has no flow variables, `/api/now/table/sys_hub_flow_variable`
     *    (`model=<id>^ORDERBYorder`); a failure here is a warning.
     *
     * Then {@link exportDefinitionToManifest}. Verifies only what it reads; it writes nothing.
     *
     * @param flowSysId The flow's sys_id (32 lowercase hex characters)
     * @throws Error for an invalid sys_id or scope (nothing is sent); the policy refusal unchanged.
     */
    public async export(flowSysId: string, options: FlowExportOptions = {}): Promise<FlowExportResult> {
        if (!isFlowSysId(flowSysId)) {
            throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
        }
        if (options.scope !== undefined && !isFlowTransactionScope(options.scope)) {
            throw new Error("Flow scope must be 'global' or a 32-character lowercase hex sys_scope sys_id, not a display name.");
        }
        const warnings: string[] = [];
        const fail = (failureReason: FlowExportFailureReason, errorMessage: string, httpStatus?: number): FlowExportResult => ({
            success: false, unsupported: [], warnings, failureReason, errorMessage, ...(httpStatus !== undefined ? { httpStatus } : {})
        });

        const hint: FlowExportFlowHint = { sysId: flowSysId };
        let scope = options.scope;
        if (scope === undefined) {
            const read = await this._read(FLOW_TABLE, { sysparm_query: `sys_id=${flowSysId}`, sysparm_limit: "2", sysparm_fields: FLOW_FIELDS });
            if (read.ok) {
                const row = read.rows.find(candidate => text(candidate["sys_id"]) === flowSysId);
                if (!row) return fail("not_found", `No ${FLOW_TABLE} row has sys_id ${flowSysId}.`);
                hint.name = text(row["name"]);
                hint.type = text(row["type"]);
                hint.active = truthy(row["active"]);
                hint.status = text(row["status"]);
                const rowScope = text(row["sys_scope"]);
                scope = isFlowTransactionScope(rowScope) ? rowScope : "global";
            } else if (isPermissionStatus(read.status)) {
                return fail("permission_denied", read.reason, read.status);
            } else {
                warnings.push(`${read.reason}; reading the definition in scope global.`);
                scope = "global";
            }
        }

        let read: FlowDefinitionReadResult = await this._authoring.readFlowDefinition(flowSysId, scope);
        const returnedScope = text(read.definition?.["scope"]);
        if (!read.success && read.definition && returnedScope !== scope && isFlowTransactionScope(returnedScope)) {
            warnings.push(`The definition is in scope ${returnedScope}, not ${scope}; read it again in ${returnedScope}.`);
            scope = returnedScope;
            read = await this._authoring.readFlowDefinition(flowSysId, scope);
        }
        hint.scope = scope;

        let definition: Record<string, unknown>;
        let source: FlowExportResult["source"] = "processflow";
        if (read.success && isRecord(read.definition)) {
            definition = read.definition;
        } else if (isPermissionStatus(read.httpStatus)) {
            return fail("permission_denied", read.errorMessage ?? `Reading flow ${flowSysId} was refused.`, read.httpStatus);
        } else {
            const version = await this._read(VERSION_TABLE, {
                sysparm_query: `flow=${flowSysId}^ORDERBYDESCsys_updated_on`,
                sysparm_limit: "1",
                sysparm_fields: "sys_id,payload"
            });
            const row = version.ok ? version.rows[0] : undefined;
            const fromPayload = row ? payloadDefinition(text(row["payload"])) : undefined;
            if (!fromPayload) {
                const why = !version.ok ? version.reason : row ? `version ${text(row["sys_id"])} has no readable payload` : "the flow has no version rows";
                if (isPermissionStatus(version.status)) return fail("permission_denied", `${read.errorMessage}; ${why}`, version.status);
                const notFound = read.httpStatus === 404 && version.ok && !row;
                return fail(notFound ? "not_found" : "unreadable", `${read.errorMessage ?? "The ProcessFlow read failed"}; ${why}.`, read.httpStatus);
            }
            definition = fromPayload;
            source = "version_payload";
            warnings.push(`${read.errorMessage ?? "The ProcessFlow read failed"}; exported the payload of the newest ${VERSION_TABLE} ` +
                `row ${text(row["sys_id"])}, which can lag the working copy.`);
        }

        let flowVariableRows: Array<Record<string, unknown>> | undefined;
        if (!listOf(definition, ["flowVariables"]).length) {
            const variables = await this._read(VARIABLE_TABLE, {
                sysparm_query: `model=${flowSysId}^ORDERBYorder`,
                sysparm_limit: String(MAX_VARIABLES),
                sysparm_fields: VARIABLE_FIELDS
            });
            if (variables.ok) flowVariableRows = variables.rows;
            else warnings.push(`${variables.reason}; flow variables were not exported.`);
        }

        const exported = exportDefinitionToManifest(definition, hint, {
            flowVariableRows, actionTypeBy: options.actionTypeBy, maskSensitive: options.maskSensitive
        });
        this._logger.info(`Exported ${exported.flow.type} ${flowSysId} from ${source}: ${exported.unsupported.length} unsupported construct(s)`);
        return { success: true, ...exported, warnings: [...warnings, ...exported.warnings], source };
    }

    /** One bounded Table API read, raw values. Rethrows a policy refusal. */
    private async _read(table: string, query: Record<string, string>): Promise<RowsRead> {
        let response: IHttpResponse<unknown>;
        try {
            response = await new TableAPIRequest(this._instance).get<unknown>(table, {
                ...query,
                sysparm_display_value: "false",
                sysparm_exclude_reference_link: "true"
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const status = httpStatusFromRequestError(error);
            return { ok: false, rows: [], status, reason: `Reading ${table} failed: ${summarizeRequestError(error)}` };
        }
        const body = isRecord(response?.bodyObject) ? response.bodyObject : isRecord(response?.data) ? response.data : undefined;
        const rows = body?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows)) {
            return { ok: false, rows: [], status: response?.status, reason: `${table} answered ${response?.status ?? "nothing"} or a malformed result` };
        }
        return { ok: true, rows: records(rows), reason: "" };
    }
}
