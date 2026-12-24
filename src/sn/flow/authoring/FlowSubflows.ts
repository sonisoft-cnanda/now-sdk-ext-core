import { ServiceNowInstance } from "../../ServiceNowInstance";
import { TableAPIRequest } from "../../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../../policy/PolicyRefusal";
import { summarizeRequestError } from "../ProcessFlowResult";
import {
    FlowActionInputSchemaEntry,
    FlowActionInputValue,
    FlowDefinitionReadResult,
    FlowSubflowChoice,
    FlowSubflowInputInsert,
    FlowSubflowOutputInsert,
    FlowSubflowStepInsert,
    FlowSubflowStepInsertArgs,
    FlowSubflowStepPlan,
    FlowSubflowStepPlanArgs,
    ResolvedSubflow,
    SubflowInputSpec,
    SubflowOutputSpec,
    SubflowStepSpec,
    exactMatchQueryProblem,
    isFlowSysId,
    isFlowTransactionScope
} from "./FlowAuthoringModels";
import { buildTypedInputs } from "./FlowActionSteps";
import { subflowPillSource } from "./FlowDataPills";
import { newUiUniqueIdentifier } from "./FlowReadback";

/**
 * Subflows (NSE-120), both sides:
 *
 * - Defining one: the `inputs.insert` and `outputs.insert` entries of a subflow's creation patch
 *   ({@link buildSubflowInputInserts}, {@link buildSubflowOutputInserts}) and their read-back
 *   ({@link verifySubflowIOReadback}). The draft itself is created by `createFlowDraft` with `type: "subflow"`;
 *   a subflow has no trigger, and its outputs get their values from an Assign Subflow Outputs block (NSE-119).
 * - Calling one: resolve the callee ({@link resolveSubflow}, reads only) and build the `subflows.insert`
 *   step ({@link buildSubflowStepInsert}, {@link planSubflowStep}); verify it afterwards with
 *   `verifyInsertedIdentities` / `verifyStepReadback` (kind `subflow`, `changedInputs` from
 *   {@link subflowStepChangedInputs}).
 *
 * NOT LIVE-VERIFIED: no subflow was created in the Phase 0 spike, so these shapes are
 * golden-tested against recorded objects and mutation text for the same input, not against an
 * instance reply.
 *
 * Everything here is pure except {@link resolveSubflow}, which sends one Table API GET and reads the
 * callee's definition through the reader it is given. Writes go through `applyFlowPatch`.
 */

const SUBFLOW_TABLE = "sys_hub_flow";
const SUBFLOW_FIELDS = "sys_id,name,type,status,active,master_snapshot,latest_snapshot,sys_scope,scope";
const ANY_CASE_SYS_ID = /^[0-9a-fA-F]{32}$/;

/**
 * A subflow input or output name starts with a letter or
 * underscore and contains only letters, digits and underscores, so `{{subflow.<name>}}` is a valid pill.
 */
export const SUBFLOW_IO_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A subflow input or output type and its display label (`type_label`). */
export interface SubflowIOType {
    type: string;
    label: string;
}

/**
 * The types mapped explicitly. Any other type
 * is passed through lower-cased with a capitalized label (see {@link subflowIOType}).
 */
export const SUBFLOW_IO_TYPES: Readonly<Record<string, Readonly<SubflowIOType>>> = Object.freeze({
    string: Object.freeze({ type: "string", label: "String" }),
    integer: Object.freeze({ type: "integer", label: "Integer" }),
    boolean: Object.freeze({ type: "boolean", label: "True/False" }),
    choice: Object.freeze({ type: "choice", label: "Choice" }),
    reference: Object.freeze({ type: "reference", label: "Reference" })
});

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An object's `value`/`sys_id`/`name`/`display_value`, else the scalar as text. */
function stringValue(value: unknown): string {
    if (isRecord(value)) {
        const inner = value["value"] ?? value["sys_id"] ?? value["name"] ?? value["display_value"];
        return inner === undefined || inner === null ? "" : stringValue(inner);
    }
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
    return JSON.stringify(value) ?? "";
}

function kindOf(value: unknown): string {
    return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function nonBlank(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

/**
 * The type and label a subflow input or output is saved with: the type
 * lower-cased and trimmed (default `string`); `string`, `integer`, `boolean`, `choice` and `reference`
 * get the labels of {@link SUBFLOW_IO_TYPES}, any other type its own name capitalized. Pure.
 */
export function subflowIOType(type?: string): SubflowIOType {
    const normalized = String(type || "string").toLowerCase().trim();
    const known = SUBFLOW_IO_TYPES[normalized];
    if (known) return { type: known.type, label: known.label };
    return { type: normalized, label: normalized.charAt(0).toUpperCase() + normalized.slice(1) };
}

/** The `attributes` string a subflow input or output carries: its client identity, with a trailing comma. */
function ioAttributes(uiUniqueId: string): string {
    return `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=${uiUniqueId},`;
}

// ================================================================
// Validation
// ================================================================

const INPUT_KEYS: ReadonlySet<string> = new Set([
    "name", "label", "type", "order", "mandatory", "readonly", "reference", "reference_display", "ref_qual", "table",
    "defaultValue", "choices", "hint", "maxsize"
]);
const OUTPUT_KEYS: ReadonlySet<string> = new Set([
    "name", "label", "type", "order", "readonly", "reference", "reference_display", "ref_qual", "table", "defaultValue"
]);

function validateCommonIO(spec: unknown, where: string, allowed: ReadonlySet<string>, seen: Set<string>): Record<string, unknown> {
    if (!isRecord(spec)) {
        throw new Error(`${where} must be an object.`);
    }
    for (const key of Object.keys(spec)) {
        if (!allowed.has(key)) throw new Error(`${where} field "${key}" is not supported.`);
    }
    const name = spec["name"];
    if (!nonBlank(name)) {
        throw new Error(`${where} requires a non-empty name.`);
    }
    if (!SUBFLOW_IO_NAME_PATTERN.test(name)) {
        throw new Error(`${where} name "${name}" must start with a letter or underscore and contain only letters, digits and underscores.`);
    }
    if (seen.has(name)) {
        throw new Error(`${where} name "${name}" is used more than once.`);
    }
    seen.add(name);
    for (const key of ["label", "type", "reference", "reference_display", "ref_qual", "table"]) {
        if (spec[key] !== undefined && typeof spec[key] !== "string") {
            throw new Error(`${where} ${key} must be a string, got ${kindOf(spec[key])}.`);
        }
    }
    if (spec["order"] !== undefined && !isPositiveInteger(spec["order"])) {
        throw new Error(`${where} order must be a positive integer.`);
    }
    if (spec["readonly"] !== undefined && typeof spec["readonly"] !== "boolean") {
        throw new Error(`${where} readonly must be a boolean.`);
    }
    const defaultValue = spec["defaultValue"];
    if (defaultValue !== undefined && !["string", "number", "boolean"].includes(typeof defaultValue)) {
        throw new Error(`${where} defaultValue must be a string, number or boolean, got ${kindOf(defaultValue)}.`);
    }
    if (subflowIOType(spec["type"] as string).type === "reference" && !nonBlank(spec["reference"])) {
        throw new Error(`${where} "${name}" is a reference and needs reference (the table it points to).`);
    }
    return spec;
}

/**
 * Check subflow input specs before anything is built. Pure.
 *
 * Each entry is an object with a non-empty `name`, and: no keys other
 * than those of {@link SubflowInputSpec}; names match {@link SUBFLOW_IO_NAME_PATTERN} and are unique in
 * the list; `order` and `maxsize` are positive integers; booleans are booleans; `defaultValue` is a
 * scalar; a `reference` input names its table in `reference`; a `choice` input has at least one choice,
 * each a non-empty string or `{value, label?, order?}` with a non-empty string value, values unique.
 *
 * @throws Error naming the first offending entry (`Subflow input <n>`).
 */
export function validateSubflowInputSpecs(specs: SubflowInputSpec[]): void {
    if (!Array.isArray(specs)) {
        throw new Error("Subflow inputs must be an array.");
    }
    const seen = new Set<string>();
    specs.forEach((raw: unknown, index) => {
        const where = `Subflow input ${index + 1}`;
        const spec = validateCommonIO(raw, where, INPUT_KEYS, seen);
        if (spec["mandatory"] !== undefined && typeof spec["mandatory"] !== "boolean") {
            throw new Error(`${where} mandatory must be a boolean.`);
        }
        if (spec["hint"] !== undefined && typeof spec["hint"] !== "string") {
            throw new Error(`${where} hint must be a string.`);
        }
        if (spec["maxsize"] !== undefined && !isPositiveInteger(spec["maxsize"])) {
            throw new Error(`${where} maxsize must be a positive integer.`);
        }
        const choices = spec["choices"];
        const isChoice = subflowIOType(spec["type"] as string).type === "choice";
        if (choices !== undefined && !Array.isArray(choices)) {
            throw new Error(`${where} choices must be an array.`);
        }
        if (isChoice && (!Array.isArray(choices) || choices.length === 0)) {
            throw new Error(`${where} "${stringValue(spec["name"])}" is a choice and needs at least one choice.`);
        }
        if (Array.isArray(choices)) {
            if (!isChoice && choices.length) {
                throw new Error(`${where} has choices but its type is not choice.`);
            }
            const values = new Set<string>();
            (choices as unknown[]).forEach((choice, choiceIndex) => {
                const at = `${where} choice ${choiceIndex + 1}`;
                let value: unknown = choice;
                if (isRecord(choice)) {
                    for (const key of Object.keys(choice)) {
                        if (!["label", "value", "order"].includes(key)) throw new Error(`${at} field "${key}" is not supported.`);
                    }
                    if (choice["label"] !== undefined && typeof choice["label"] !== "string") throw new Error(`${at} label must be a string.`);
                    if (choice["order"] !== undefined && !isPositiveInteger(choice["order"])) throw new Error(`${at} order must be a positive integer.`);
                    value = choice["value"];
                }
                if (!nonBlank(value)) {
                    throw new Error(`${at} must be a non-empty string or an object with a non-empty string value.`);
                }
                if (values.has(value)) throw new Error(`${at} value "${value}" is used more than once.`);
                values.add(value);
            });
        }
    });
}

/**
 * Check subflow output specs before anything is built. Pure. Same rules as
 * {@link validateSubflowInputSpecs} for the keys an output has ({@link SubflowOutputSpec}).
 *
 * @throws Error naming the first offending entry (`Subflow output <n>`).
 */
export function validateSubflowOutputSpecs(specs: SubflowOutputSpec[]): void {
    if (!Array.isArray(specs)) {
        throw new Error("Subflow outputs must be an array.");
    }
    const seen = new Set<string>();
    specs.forEach((raw: unknown, index) => {
        validateCommonIO(raw, `Subflow output ${index + 1}`, OUTPUT_KEYS, seen);
    });
}

// ================================================================
// Input and output inserts (pure)
// ================================================================

function defaultText(value: string | number | boolean | undefined): string {
    return value !== undefined ? String(value) : "";
}

function choiceEntries(choices: SubflowInputSpec["choices"]): FlowSubflowChoice[] {
    return choices.map((choice, index) => typeof choice === "string"
        ? { label: choice, order: index + 1, value: choice }
        : { label: choice.label || choice.value, order: choice.order ?? index + 1, value: choice.value });
}

/**
 * Build a subflow's `inputs.insert` entries. Pure; nothing is sent.
 *
 * Each entry has these thirteen keys, in this order: `label` (default the name), `name`, `type`,
 * `type_label` ({@link subflowIOType}), `order` (default the 1-based position), `mandatory`, `readonly`,
 * `reference`, `reference_display`, `ref_qual`, `table` (default `""`), `defaultValue` (stringified,
 * default `""`) and `attributes` (`sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=<new id>,`).
 * A `choice` input then adds `id` (the same new id), `hint` (default `""`), `maxsize` (default 32),
 * `choiceOption: "3"`, `columnName: ""`, `choices` and `defaultChoices` (the same list, each choice
 * `{label, order, value}`; a string choice `s` at position `n` becomes `{label: s, order: n, value: s}`),
 * and, when no default was given, `defaultValue` becomes the first choice's value.
 *
 * Shape golden-tested only, not against a live instance.
 *
 * @param newId Makes each input's client identity; default `crypto.randomUUID()`.
 * @throws Error from {@link validateSubflowInputSpecs}.
 */
export function buildSubflowInputInserts(specs: SubflowInputSpec[], newId: () => string = newUiUniqueIdentifier): FlowSubflowInputInsert[] {
    validateSubflowInputSpecs(specs);
    return specs.map((spec, index) => {
        const uid = newId();
        const meta = subflowIOType(spec.type);
        const entry: FlowSubflowInputInsert = {
            label: spec.label || spec.name,
            name: spec.name,
            type: meta.type,
            type_label: meta.label,
            order: spec.order ?? index + 1,
            mandatory: Boolean(spec.mandatory),
            readonly: Boolean(spec.readonly),
            reference: spec.reference || "",
            reference_display: spec.reference_display || "",
            ref_qual: spec.ref_qual || "",
            table: spec.table || "",
            defaultValue: defaultText(spec.defaultValue),
            attributes: ioAttributes(uid)
        };
        if (meta.type === "choice" && Array.isArray(spec.choices) && spec.choices.length) {
            const choices = choiceEntries(spec.choices);
            entry.id = uid;
            entry.hint = spec.hint || "";
            entry.maxsize = spec.maxsize ?? 32;
            entry.choiceOption = "3";
            entry.columnName = "";
            entry.choices = choices;
            entry.defaultChoices = choices.map(choice => ({ ...choice }));
            if (!entry.defaultValue) entry.defaultValue = choices[0].value;
        }
        return entry;
    });
}

/**
 * Build a subflow's `outputs.insert` entries. Pure; nothing is sent.
 *
 * Each entry has these sixteen keys, in this order: `label` (default the name), `name`, `type`,
 * `type_label`, `order` (default the 1-based position), `readonly`, `reference`, `reference_display`,
 * `ref_qual`, `choiceOption: ""`, `table`, `defaultValue` (stringified, default `""`), `attributes` (as
 * for inputs, with a new id), `uiDisplayType` (the type), `uiDisplayTypeLabel` (the type label) and
 * `value` (the default value).
 *
 * Shape golden-tested only, not against a live instance.
 *
 * @param newId Makes each output's client identity; default `crypto.randomUUID()`.
 * @throws Error from {@link validateSubflowOutputSpecs}.
 */
export function buildSubflowOutputInserts(specs: SubflowOutputSpec[], newId: () => string = newUiUniqueIdentifier): FlowSubflowOutputInsert[] {
    validateSubflowOutputSpecs(specs);
    return specs.map((spec, index) => {
        const uid = newId();
        const meta = subflowIOType(spec.type);
        const defaultValue = defaultText(spec.defaultValue);
        return {
            label: spec.label || spec.name,
            name: spec.name,
            type: meta.type,
            type_label: meta.label,
            order: spec.order ?? index + 1,
            readonly: Boolean(spec.readonly),
            reference: spec.reference || "",
            reference_display: spec.reference_display || "",
            ref_qual: spec.ref_qual || "",
            choiceOption: "",
            table: spec.table || "",
            defaultValue,
            attributes: ioAttributes(uid),
            uiDisplayType: meta.type,
            uiDisplayTypeLabel: meta.label,
            value: defaultValue
        };
    });
}

/**
 * The client identity an input or output insert carries in `attributes` (`uiUniqueId=<id>`): what the
 * patch acknowledges as `uiUniqueIdentifier`. `""` when absent. Pure.
 */
export function subflowIOUiUniqueId(insert: { attributes?: unknown }): string {
    const attributes = typeof insert?.attributes === "string" ? insert.attributes : "";
    for (const pair of attributes.split(",")) {
        const separator = pair.indexOf("=");
        if (separator > 0 && pair.slice(0, separator).trim() === "uiUniqueId") return pair.slice(separator + 1).trim();
    }
    return "";
}

/**
 * The subflow's own inputs as the pill resolver reads them (`planLabelCache` option `subflowInputs`):
 * the saved inputs followed by those being inserted in the same patch, each `{name, label, type, reference}`.
 * An inserted input replaces a saved one of the same name. This is how `{{subflow.<input>}}` pills
 * resolve inside the patch that inserts the input. Pure.
 */
export function subflowInputsForPills(
    inserts: FlowSubflowInputInsert[],
    saved: Array<Record<string, unknown>> = []
): Array<Record<string, unknown>> {
    const pending = new Set(inserts.map(insert => insert.name));
    const fields: Array<Record<string, unknown>> = [];
    for (const input of saved) {
        const name = stringValue(input?.["name"]);
        if (!name || pending.has(name)) continue;
        fields.push({ name, label: stringValue(input["label"]), type: stringValue(input["type"]), reference: stringValue(input["reference"]) });
    }
    for (const insert of inserts) {
        fields.push({ name: insert.name, label: insert.label, type: insert.type, reference: insert.reference });
    }
    return fields;
}

function savedNames(definition: FlowDefinitionReadResult, normalized: Record<string, unknown>[] | undefined, rawKeys: string[]): Set<string> {
    const names = new Set<string>();
    const lists: unknown[] = [normalized, ...rawKeys.map(key => definition.definition?.[key])];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const entry of list as unknown[]) {
            const name = isRecord(entry) ? stringValue(entry["name"]) : "";
            if (name) names.add(name);
        }
    }
    return names;
}

/**
 * Check that a subflow's inserted inputs and outputs were saved:
 * each input name must appear in the definition's `inputs` or `flowInputs`, each output name in its
 * `outputs` or `flowOutputs`. Only names are compared. Pure.
 *
 * @param definition The subflow's definition read after the patch (`readFlowDefinition`)
 * @returns One message per problem; empty when every name is found
 */
export function verifySubflowIOReadback(
    definition: FlowDefinitionReadResult,
    inputs: Array<{ name: string }>,
    outputs: Array<{ name: string }>
): string[] {
    if (!inputs.length && !outputs.length) {
        return [];
    }
    if (!definition?.success) {
        return ["The subflow inputs and outputs could not be verified: the definition was not read back."];
    }
    const problems: string[] = [];
    const inputNames = savedNames(definition, definition.inputs, ["inputs", "flowInputs"]);
    for (const input of inputs) {
        if (!inputNames.has(input.name)) problems.push(`Subflow input "${input.name}" was not saved.`);
    }
    const outputNames = savedNames(definition, definition.outputs, ["outputs", "flowOutputs"]);
    for (const output of outputs) {
        if (!outputNames.has(output.name)) problems.push(`Subflow output "${output.name}" was not saved.`);
    }
    return problems;
}

// ================================================================
// Calling a subflow: the callee's schema (pure)
// ================================================================

function recordsAt(definition: Record<string, unknown>, keys: string[]): Record<string, unknown>[] {
    for (const key of keys) {
        const list = definition?.[key];
        if (Array.isArray(list)) return (list as unknown[]).filter(isRecord);
    }
    return [];
}

/**
 * A callee's input schema for `buildTypedInputs`: its `flowInputs`, else `inputs`, `[]` when neither is a list. Every entry keeps all its keys; `name` and
 * `type` (default `string`) are normalized to strings. Unlike an action schema, `default` is not filled
 * from `defaultValue`: an omitted optional subflow input is written as `""` and lets the instance default
 * it. Pure.
 */
export function subflowInputSchema(definition: Record<string, unknown>): FlowActionInputSchemaEntry[] {
    return recordsAt(definition, ["flowInputs", "inputs"]).map(field => ({
        ...field,
        name: stringValue(field["name"]),
        type: stringValue(field["type"]) || "string"
    }));
}

/** A callee's outputs (its data pills for later steps): `flowOutputs`, else `outputs`, else `[]`. Pure. */
export function subflowOutputDefinitions(definition: Record<string, unknown>): Record<string, unknown>[] {
    return recordsAt(definition, ["flowOutputs", "outputs"]);
}

// ================================================================
// Resolve (GET only)
// ================================================================

/** Reads a flow definition (`FlowAuthoringManager.readFlowDefinition`). */
export type SubflowDefinitionReader = (flowSysId: string, scope: string) => Promise<FlowDefinitionReadResult>;

/**
 * Resolve a subflow to call, by name or sys_id.
 *
 * Sends `GET /api/now/table/sys_hub_flow` with `sysparm_query=sys_id=<id>` (32 hex characters, any case)
 * or `name=<name>^type=subflow`, `sysparm_limit=2`, `sysparm_display_value=all`,
 * `sysparm_fields=sys_id,name,type,status,active,master_snapshot,latest_snapshot,sys_scope,scope` and
 * `sysparm_exclude_reference_link=true`; then reads the callee's definition with `readDefinition` in the
 * callee's own scope (`sys_scope`, else `scope`, else `callerScope`).
 *
 * Verifies: exactly one row (none: `was not found`; two: `matched multiple records`), whose `type` is
 * `subflow` and whose sys_id is valid, and that the definition read succeeds. `subflowSysId` is the row's
 * `master_snapshot` when set, else its sys_id; `published` says which (an unpublished subflow binds the
 * step to the working row, so a caller may want to warn). `inputSchema` is {@link subflowInputSchema} and
 * `outputs` {@link subflowOutputDefinitions} of the definition.
 *
 * @param callerScope The calling flow's scope (`global` or an application sys_id): the fallback scope.
 * @param readDefinition Reads the callee's definition; the manager passes its `readFlowDefinition`.
 * @throws Error for a blank identifier or one with `*`, an encoded-query metacharacter or a control
 *   character, or an invalid `callerScope` (nothing is sent); for a failed read, no row, two rows, a
 *   non-subflow row or a failed definition read; the policy refusal unchanged.
 */
export async function resolveSubflow(
    instance: ServiceNowInstance,
    nameOrSysId: string,
    callerScope: string,
    readDefinition: SubflowDefinitionReader
): Promise<ResolvedSubflow> {
    const requested = typeof nameOrSysId === "string" ? nameOrSysId.trim() : "";
    if (!requested) {
        throw new Error("Refusing to look up a subflow: the identifier must not be blank.");
    }
    const bySysId = ANY_CASE_SYS_ID.test(requested);
    if (!bySysId) {
        const problem = exactMatchQueryProblem(requested);
        if (problem) throw new Error(`Refusing to look up a subflow by name: ${problem}.`);
    }
    if (!isFlowTransactionScope(callerScope)) {
        throw new Error("Caller scope must be 'global' or a 32-character lowercase hex sys_scope sys_id, not a display name.");
    }
    const query = bySysId ? `sys_id=${requested.toLowerCase()}` : `name=${requested}^type=subflow`;

    let response: IHttpResponse<unknown>;
    try {
        response = await new TableAPIRequest(instance).get<unknown>(SUBFLOW_TABLE, {
            sysparm_query: query,
            sysparm_limit: "2",
            sysparm_display_value: "all",
            sysparm_fields: SUBFLOW_FIELDS,
            sysparm_exclude_reference_link: "true"
        }, true);
    } catch (error) {
        if (isPolicyRefusal(error)) throw error;
        throw new Error(`Reading subflow ${requested} failed: ${summarizeRequestError(error)}`);
    }
    const body = isRecord(response?.bodyObject) ? response.bodyObject : isRecord(response?.data) ? response.data : undefined;
    const rows = body?.["result"];
    if (!response || response.status !== 200 || !Array.isArray(rows)) {
        throw new Error(`Unexpected Table API reply reading ${SUBFLOW_TABLE} (status ${response?.status ?? "unknown"}).`);
    }
    const records = (rows as unknown[]).filter(isRecord);
    if (records.length === 0) {
        throw new Error(`Subflow "${requested}" was not found.`);
    }
    if (records.length > 1) {
        throw new Error(`Subflow "${requested}" matched multiple records; specify its exact sys_id.`);
    }
    const row = records[0];
    const type = stringValue(row["type"]);
    if (type.toLowerCase() !== "subflow") {
        throw new Error(`Record "${requested}" is a ${type || "non-subflow"}, not a subflow.`);
    }
    const sysId = stringValue(row["sys_id"]);
    if (!isFlowSysId(sysId)) {
        throw new Error(`Subflow ${requested} has no valid sys_id in the Table API reply.`);
    }
    const masterSnapshot = stringValue(row["master_snapshot"]);
    const scope = stringValue(row["sys_scope"]) || stringValue(row["scope"]) || callerScope;
    if (!isFlowTransactionScope(scope)) {
        throw new Error(`Subflow ${sysId} has scope ${JSON.stringify(scope)}, which is not 'global' or a sys_scope sys_id.`);
    }
    const read = await readDefinition(sysId, scope);
    if (!read?.success || !isRecord(read.definition)) {
        throw new Error(`Reading the definition of subflow ${sysId} failed: ${read?.errorMessage ?? "no definition returned"}`);
    }
    return {
        sysId,
        subflowSysId: masterSnapshot || sysId,
        name: stringValue(row["name"]) || requested,
        scope,
        inputSchema: subflowInputSchema(read.definition),
        outputs: subflowOutputDefinitions(read.definition),
        published: Boolean(masterSnapshot)
    };
}

// ================================================================
// The subflow step (pure)
// ================================================================

const STEP_KEYS: ReadonlySet<string> = new Set(["subflow", "order", "inputs", "parentOrder", "parentUiId", "comment", "waitForCompletion"]);

/**
 * Check subflow step specs, for the keys core accepts (the manifest layer maps the aliases
 * `subflowSysId`, `parent`, `subFlows` and the update-only `insert` onto these). Pure.
 *
 * Verifies: each entry is an object with only {@link SubflowStepSpec} keys; `subflow` is a non-blank
 * string; `order` and `parentOrder` are positive integers; `parentUiId` is a non-blank string; `inputs` a
 * plain object; `comment` a string; `waitForCompletion` a boolean; no two entries share an order.
 *
 * @throws Error naming the first offending entry (`Subflow step <n>`).
 */
export function validateSubflowStepSpecs(specs: SubflowStepSpec[]): void {
    if (!Array.isArray(specs)) {
        throw new Error("Subflow steps must be an array.");
    }
    const orders = new Set<number>();
    specs.forEach((raw: unknown, index) => {
        const where = `Subflow step ${index + 1}`;
        if (!isRecord(raw)) throw new Error(`${where} must be an object.`);
        for (const key of Object.keys(raw)) {
            if (!STEP_KEYS.has(key)) throw new Error(`${where} field "${key}" is not supported.`);
        }
        if (!nonBlank(raw["subflow"])) throw new Error(`${where} requires subflow (name or sys_id).`);
        const order = raw["order"];
        if (order !== undefined) {
            if (!isPositiveInteger(order)) throw new Error(`${where} order must be a positive integer.`);
            if (orders.has(order)) throw new Error(`${where} order ${order} is used by another subflow step.`);
            orders.add(order);
        }
        if (raw["parentOrder"] !== undefined && !isPositiveInteger(raw["parentOrder"])) {
            throw new Error(`${where} parentOrder must be a positive integer.`);
        }
        if (raw["parentUiId"] !== undefined && !nonBlank(raw["parentUiId"])) {
            throw new Error(`${where} parentUiId must be a non-blank string.`);
        }
        if (raw["inputs"] !== undefined && !isRecord(raw["inputs"])) throw new Error(`${where} inputs must be an object.`);
        if (raw["comment"] !== undefined && typeof raw["comment"] !== "string") throw new Error(`${where} comment must be a string.`);
        if (raw["waitForCompletion"] !== undefined && typeof raw["waitForCompletion"] !== "boolean") {
            throw new Error(`${where} waitForCompletion must be a boolean.`);
        }
    });
}

/**
 * Give subflow steps without an order their creation order:
 * after every action and logic block, i.e. `precedingSteps + <1-based position in the list>`. Steps with
 * an order keep it. Returns new objects. Pure.
 *
 * @param precedingSteps The number of actions plus logic blocks in the same creation
 */
export function assignSubflowStepOrders<T extends { order?: number }>(specs: T[], precedingSteps: number): Array<T & { order: number }> {
    if (!Number.isSafeInteger(precedingSteps) || precedingSteps < 0) {
        throw new Error("precedingSteps must be a non-negative integer.");
    }
    return specs.map((spec, index) => ({ ...spec, order: spec.order ?? precedingSteps + index + 1 }));
}

/** A step order as the patch carries it: a positive integer, or a string of digits, as a string. */
function orderString(order: unknown): string {
    if (isPositiveInteger(order)) return String(order);
    if (typeof order === "string" && /^[1-9]\d*$/.test(order)) return order;
    throw new Error(`Subflow step order must be a positive integer or a string of digits; got ${JSON.stringify(order) ?? kindOf(order)}.`);
}

/**
 * Build one `subflows.insert` entry. Pure; nothing is sent.
 *
 * Keys, in order: `subflowSysId`, `flowSysId`, `generationSource: ""`, `type: "subflow"`, `order` (a
 * string), `parent`, `uiUniqueIdentifier`, `parentUiId` (`parent` equals `parentUiId`, default `""`),
 * `comment` (default `""`), `inputs`, and `waitForCompletion: {name: "wait_for_completion", value: "true"|"false"}`
 * only when `args.waitForCompletion` is set.
 *
 * Shape golden-tested only, not against a live instance.
 *
 * @throws Error for an invalid flow or subflow sys_id, an invalid order, a blank identity, a non-string
 *   parent or comment, a non-boolean `waitForCompletion`, or `inputs` that is not an array.
 */
export function buildSubflowStepInsert(args: FlowSubflowStepInsertArgs): FlowSubflowStepInsert {
    if (!isRecord(args)) {
        throw new Error("Subflow step arguments are required.");
    }
    if (!isFlowSysId(args.flowSysId)) {
        throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
    }
    if (!isFlowSysId(args.subflowSysId)) {
        throw new Error("Subflow sys_id must be a 32-character lowercase hex sys_id (the subflow's master_snapshot, else its sys_id).");
    }
    const order = orderString(args.order);
    if (!nonBlank(args.uiUniqueIdentifier)) {
        throw new Error("Subflow step uiUniqueIdentifier must be a non-blank string.");
    }
    const parent = args.parentUiId ?? "";
    if (typeof parent !== "string") {
        throw new Error("Subflow step parentUiId must be a string (the enclosing logic block's uiUniqueIdentifier, or '').");
    }
    const comment = args.comment ?? "";
    if (typeof comment !== "string") {
        throw new Error("Subflow step comment must be a string.");
    }
    if (args.waitForCompletion !== undefined && typeof args.waitForCompletion !== "boolean") {
        throw new Error("Subflow step waitForCompletion must be a boolean.");
    }
    if (!Array.isArray(args.inputs)) {
        throw new Error("Subflow step inputs must be an array built by buildTypedInputs.");
    }
    const insert: FlowSubflowStepInsert = {
        subflowSysId: args.subflowSysId,
        flowSysId: args.flowSysId,
        generationSource: "",
        type: "subflow",
        order,
        parent,
        uiUniqueIdentifier: args.uiUniqueIdentifier,
        parentUiId: parent,
        comment,
        inputs: args.inputs.map(input => ({ ...input }))
    };
    if (args.waitForCompletion !== undefined) {
        insert.waitForCompletion = { name: "wait_for_completion", value: String(args.waitForCompletion) };
    }
    return insert;
}

/**
 * A subflow step's `inputs`: the same routine as action inputs (`buildTypedInputs`) with the callee's
 * input schema, so undeclared names are refused, every declared input is written, mandatory inputs are
 * checked and values stringified. Pure.
 *
 * @param resolveValue Rewrites each supplied string value first (data pills, NSE-118); default unchanged.
 */
export function buildSubflowStepInputs(
    subflow: Pick<ResolvedSubflow, "name" | "inputSchema">,
    supplied: Record<string, unknown> | undefined,
    resolveValue?: (value: string) => string
): FlowActionInputValue[] {
    const values: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(supplied ?? {})) {
        values[name] = resolveValue && typeof value === "string" ? resolveValue(value) : value;
    }
    return buildTypedInputs(`subflow ${subflow.name}`, values, subflow.inputSchema);
}

/**
 * Plan one subflow step from a spec and its resolved callee: the insert, the names of the inputs the
 * caller supplied (only those are compared on read-back) and the step's pill source (its outputs are the
 * callee's outputs). Pure; the caller supplies the order (see {@link assignSubflowStepOrders}) and the
 * parent identity (a `parentOrder` is resolved by the step planner, NSE-119).
 *
 * @throws Error from {@link validateSubflowStepSpecs}, `buildTypedInputs` or {@link buildSubflowStepInsert}.
 */
export function planSubflowStep(args: FlowSubflowStepPlanArgs): FlowSubflowStepPlan {
    const { spec, subflow } = args;
    validateSubflowStepSpecs([spec]);
    const order = args.order ?? spec.order;
    const parentUiId = args.parentUiId ?? spec.parentUiId ?? "";
    const insert = buildSubflowStepInsert({
        flowSysId: args.flowSysId,
        subflowSysId: subflow.subflowSysId,
        order,
        uiUniqueIdentifier: args.uiUniqueIdentifier ?? (args.newId ?? newUiUniqueIdentifier)(),
        parentUiId,
        comment: spec.comment,
        waitForCompletion: spec.waitForCompletion,
        inputs: buildSubflowStepInputs(subflow, spec.inputs, args.resolveValue)
    });
    return {
        insert,
        suppliedInputs: Object.keys(spec.inputs ?? {}),
        pillSource: subflowPillSource(insert, { name: subflow.name, outputs: subflow.outputs })
    };
}

/**
 * The `changedInputs` option of `verifyStepReadback` for subflow steps: per step identity, the input
 * names the caller supplied. Only those are compared: the instance may normalize or default the omitted
 * optional inputs differently, which once reported a preservation failure after a write that had
 * succeeded. `verifyStepReadback` also ignores `parameter.id` for
 * kind `subflow` (the step binds to the snapshot, whose input ids differ). Pure.
 */
export function subflowStepChangedInputs(
    steps: Array<{ insert: Pick<FlowSubflowStepInsert, "uiUniqueIdentifier">; suppliedInputs: string[] }>
): Map<string, Set<string>> {
    return new Map(steps.map(step => [step.insert.uiUniqueIdentifier, new Set(step.suppliedInputs)]));
}
