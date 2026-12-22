import { flowDesignParameter } from "./FlowDesignParameter";
import { inputRawValue } from "./FlowReadback";
import {
    FlowSimpleCondition,
    FlowSimpleConditionOperator,
    FlowTableDescriptor,
    FlowTriggerDefinition,
    FlowTriggerInputDefinition,
    FlowTriggerInputValue,
    FlowTriggerInsert,
    FlowTriggerOutputDefinition,
    FlowTriggerReadbackOptions,
    FlowTriggerSpec,
    FlowValueEnvelope,
    isFlowSysId
} from "./FlowAuthoringModels";

/**
 * Pure parts of trigger authoring: which trigger families are supported, how a definition's
 * declared inputs become the `inputs` of a `triggerInstances.insert`, how a trigger template's
 * stored values become them, the insert itself, and the read-back checks. Nothing here sends a
 * request; `FlowAuthoringManager` reads the definitions and sends the patch.
 */

// ================================================================
// Constants
// ================================================================

/** Table holding trigger definitions. */
export const TRIGGER_DEFINITION_TABLE = "sys_hub_trigger_definition";
/** Table holding the inputs trigger definitions declare. */
export const TRIGGER_INPUT_TABLE = "sys_hub_trigger_input";
/** Table holding the outputs trigger definitions declare. */
export const TRIGGER_OUTPUT_TABLE = "sys_hub_trigger_output";
/** Table holding trigger templates. */
export const TRIGGER_TEMPLATE_TABLE = "sys_hub_trigger_template";

/**
 * `sys_hub_trigger_input.name` is this prefix plus the owning definition's sys_id. It is the only
 * reliable relation: `model` is empty for most definitions and that a
 * `trigger_definition=` query is silently ignored.
 */
export const TRIGGER_INPUT_NAME_PREFIX = "var__m_sys_hub_trigger_input_";
/** Same relation for `sys_hub_trigger_output`. */
export const TRIGGER_OUTPUT_NAME_PREFIX = "var__m_sys_hub_trigger_output_";

/** The trigger families with a verified creation contract. */
export const SUPPORTED_TRIGGER_TYPES: ReadonlySet<string> = new Set([
    "record_create",
    "record_update",
    "record_create_or_update",
    "daily",
    "weekly",
    "monthly",
    "repeat",
    "run_once",
    "email",
    "knowledge_management",
    "service_catalog",
    "sla_task",
    "remote_table_query"
]);

/** Definitions that exist but are deliberately refused, with the reason. */
export const EXCLUDED_TRIGGER_TYPES: ReadonlyMap<string, string> = new Map([
    ["analytics", "the Proactive Analytics trigger definition is inactive on this instance"],
    ["rest", "the Trigger Rest definition has no resolvable trigger category"]
]);

/** The reason given for any other trigger type. */
export const UNVERIFIED_TRIGGER_REASON = "there is no verified creation contract for this trigger";

/** The built-in record trigger definitions. */
export const BUILTIN_RECORD_TRIGGER_DEFINITIONS: Readonly<Record<string, string>> = Object.freeze({
    record_create: "798916a0c31322002841b63b12d3ae7c",
    record_update: "bb695e60c31322002841b63b12d3aea5",
    record_create_or_update: "a45d9180c32222002841b63b12d3aea7"
});

/** Declared input names the `table` shortcut maps onto. */
export const TABLE_INPUT_NAMES: readonly string[] = Object.freeze(["table", "u_table", "target_table"]);
/** Declared input names the `condition` shortcut maps onto. */
export const CONDITION_INPUT_NAMES: readonly string[] = Object.freeze(["condition", "email_conditions", "business_calendar_condition"]);

/** The trigger insert's `metadata`: the instance derives `query_parse.predicates` from the condition itself. */
export const DEFAULT_TRIGGER_METADATA = "{}";

/** A single `<field><operator><value>` condition. */
/** Operators of the simple condition subset, longest first so `NOT LIKE` wins over `LIKE`. */
const SIMPLE_CONDITION_OPERATORS: readonly FlowSimpleConditionOperator[] =
    ["STARTSWITH", "ENDSWITH", "NOT LIKE", "ISNOTEMPTY", "ISEMPTY", "LIKE", "!=", "=", "IN"] as FlowSimpleConditionOperator[];

/**
 * Split `<field><operator><term>` the way a lazy `^(field)(op)([^,^]*)$` would, without a backtracking
 * regex: the shortest field followed by an operator wins. Linear in the condition's length for each
 * operator, so a long crafted condition cannot make it slow.
 */
function splitSimpleCondition(condition: string): { field: string; operator: FlowSimpleConditionOperator; term: string } | null {
    const fieldMatch = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(condition);
    if (!fieldMatch) return null;
    const longestField = fieldMatch[0].length;
    for (let end = 1; end <= longestField; end++) {
        const rest = condition.slice(end);
        for (const operator of SIMPLE_CONDITION_OPERATORS) {
            if (!rest.startsWith(operator)) continue;
            const term = rest.slice(operator.length);
            if (term.includes(",") || term.includes("^")) continue;
            return { field: condition.slice(0, end), operator, term };
        }
    }
    return null;
}

const SPEC_KEYS: readonly string[] = ["type", "template", "table", "condition", "inputs"];

/** sys_hub_trigger_output.internal_type labels mapped to machine types. */
const OUTPUT_TYPE_BY_INTERNAL: ReadonlyMap<string, string> = new Map([
    ["string", "string"],
    ["string (full utf-8)", "string_full_utf8"],
    ["reference", "reference"],
    ["table name", "table_name"],
    ["document id", "document_id"],
    ["date/time", "glide_date_time"],
    ["date", "glide_date"],
    ["integer", "integer"],
    ["decimal", "decimal"],
    ["floating point number", "float"],
    ["true/false", "boolean"],
    ["choice", "choice"],
    ["glide list", "glide_list"],
    ["glide duration", "glide_duration"],
    ["html", "html"],
    ["url", "url"],
    ["email", "email"],
    ["array.object", "array.object"],
    ["json", "json"]
]);

// ================================================================
// Cell helpers (Table API rows read with sysparm_display_value=all)
// ================================================================

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function scalarText(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return "";
}

/** The raw value of a cell: `value`, else `sys_id`, else `name` of a `{display_value, value}` pair, else the scalar. */
export function cellRaw(value: unknown): string {
    const record = asRecord(value);
    if (record) {
        for (const key of ["value", "sys_id", "name"]) {
            if (record[key] !== undefined && record[key] !== null) return scalarText(record[key]);
        }
        return "";
    }
    return scalarText(value);
}

/** The display value of a cell: `display_value`, else `value`, else the scalar. */
export function cellDisplay(value: unknown): string {
    const record = asRecord(value);
    if (record) {
        const display = record["display_value"];
        if (display !== undefined && display !== null) return scalarText(display);
        return scalarText(record["value"]);
    }
    return scalarText(value);
}

function cellBoolean(value: unknown): boolean {
    return cellRaw(value).toLowerCase() === "true";
}

function cellNumber(value: unknown): number {
    const raw = cellRaw(value);
    if (raw.trim() === "") return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
}

/** A value that may be a `{display_value, value}` cell, an `{id}`/`{sys_id}` object or a scalar, as text. */
function looseText(value: unknown): string {
    const record = asRecord(value);
    if (record) {
        for (const key of ["value", "sys_id", "id", "display_value"]) {
            const text = scalarText(record[key]);
            if (text) return text;
        }
        return "";
    }
    return scalarText(value);
}

function envelope(value: string): FlowValueEnvelope {
    return { schemaless: false, schemalessValue: "", value };
}

// ================================================================
// Spec and condition checks
// ================================================================

/**
 * Parse a trigger condition into its single predicate.
 *
 * Accepted: a field name (letter or underscore first, then letters, digits, underscores, dots),
 * one operator from `STARTSWITH`, `ENDSWITH`, `NOT LIKE`, `LIKE`, `ISNOTEMPTY`, `ISEMPTY`, `!=`, `=`,
 * `IN`, and a term with no comma or caret. The shortest field that is followed by an operator wins,
 * so an operator spelled inside the term (`short_descriptionSTARTSWITHINC`) stays in the term.
 *
 * @returns `null` for an empty condition
 * @throws Error for anything else (an "unsupported encoded-query condition subset")
 */
export function parseSimpleCondition(condition: string | null | undefined): FlowSimpleCondition | null {
    if (condition === undefined || condition === null || condition === "") {
        return null;
    }
    if (typeof condition !== "string") {
        throw new Error("Trigger condition must be a string.");
    }
    const match = splitSimpleCondition(condition);
    if (!match) {
        throw new Error("Trigger condition uses an unsupported encoded-query condition subset: " +
            "it must be one predicate (field, one of STARTSWITH ENDSWITH NOT LIKE LIKE ISNOTEMPTY ISEMPTY != = IN, " +
            "and a term without a comma or caret).");
    }
    return match;
}

/**
 * Check a trigger spec before anything is read or sent: an object with only `type`, `template`,
 * `table`, `condition` and `inputs`; exactly one of `type` (a supported family; `analytics` and `rest`
 * are refused with their reasons) or `template` (a non-empty string); `table` a non-empty string;
 * `condition` a string that passes {@link parseSimpleCondition} when not empty; `inputs` an object of
 * strings, numbers, booleans or null.
 *
 * @throws Error describing the first problem
 */
export function validateTriggerSpec(spec: FlowTriggerSpec): void {
    const record = asRecord(spec);
    if (!record) {
        throw new Error("Trigger spec must be an object.");
    }
    for (const key of Object.keys(record)) {
        if (!SPEC_KEYS.includes(key)) {
            throw new Error(`Trigger spec field "${key}" is unsupported (allowed: ${SPEC_KEYS.join(", ")}).`);
        }
    }
    const hasType = record["type"] !== undefined;
    const hasTemplate = record["template"] !== undefined;
    if (hasType && hasTemplate) {
        throw new Error("Trigger spec takes either template or type, not both.");
    }
    if (!hasType && !hasTemplate) {
        throw new Error("Trigger spec needs a type or a template.");
    }
    if (hasTemplate && (typeof record["template"] !== "string" || record["template"].trim().length === 0)) {
        throw new Error("Trigger template must be a non-empty string.");
    }
    if (hasType) {
        assertSupportedTriggerType(record["type"]);
    }
    if (record["table"] !== undefined && (typeof record["table"] !== "string" || record["table"].trim().length === 0)) {
        throw new Error("Trigger table must be a non-empty string.");
    }
    if (record["condition"] !== undefined) {
        if (typeof record["condition"] !== "string") {
            throw new Error("Trigger condition must be a string.");
        }
        parseSimpleCondition(record["condition"]);
    }
    if (record["inputs"] !== undefined) {
        const inputs = asRecord(record["inputs"]);
        if (!inputs) {
            throw new Error("Trigger inputs must be an object.");
        }
        for (const [name, value] of Object.entries(inputs)) {
            assertScalar(name, value);
        }
    }
}

/**
 * Refuse a trigger type without a verified creation contract.
 * @throws Error naming the reason (`analytics`, `rest`) or listing the supported families
 */
export function assertSupportedTriggerType(type: unknown): asserts type is string {
    const name = typeof type === "string" ? type : scalarText(type) || "(not a string)";
    if (typeof type === "string" && SUPPORTED_TRIGGER_TYPES.has(type)) {
        return;
    }
    const reason = EXCLUDED_TRIGGER_TYPES.get(name);
    if (reason) {
        throw new Error(`Trigger type "${name}" is not supported: ${reason}.`);
    }
    throw new Error(`Trigger type "${name}" is not supported: ${UNVERIFIED_TRIGGER_REASON}. ` +
        `Supported: ${[...SUPPORTED_TRIGGER_TYPES].join(", ")}.`);
}

function assertScalar(name: string, value: unknown): void {
    if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) {
        return;
    }
    throw new Error(`Trigger input "${name}" must be a string, a finite number, a boolean or null.`);
}

function scalarString(value: unknown): string {
    return scalarText(value);
}

// ================================================================
// Definition rows
// ================================================================

/** The machine type for a `sys_hub_trigger_output.internal_type` label. */
export function flowOutputType(internalType: unknown): string {
    const key = cellDisplay(internalType).trim().toLowerCase();
    return OUTPUT_TYPE_BY_INTERNAL.get(key) ?? key.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * A `sys_hub_trigger_input` row (read with `sysparm_display_value=all`) as a declared input
 *. The `parameter` keys, in order: `id`, `label`, `name`, `type` (raw
 * `internal_type`), `hint`, `order`, `extended: false`, `mandatory`, `readonly`, `maxsize`,
 * `children: []`, `reference` (display value when set), `reference_display`, `ref_qual`,
 * `choiceOption` (raw `choice`), `table`, `columnName`, `defaultValue` (raw), `use_dependent`,
 * `dependent_on`, `show_ref_finder: false`, `local: false`, `attributes` (raw string).
 */
export function triggerInputFromRow(row: Record<string, unknown>): FlowTriggerInputDefinition {
    const name = cellRaw(row["element"]);
    const parameter: Record<string, unknown> = {
        id: cellRaw(row["sys_id"]),
        label: cellDisplay(row["label"]) || cellDisplay(row["column_label"]) || name,
        name,
        type: cellRaw(row["internal_type"]),
        hint: cellDisplay(row["hint"]),
        order: cellNumber(row["order"]),
        extended: false,
        mandatory: cellBoolean(row["mandatory"]),
        readonly: cellBoolean(row["read_only"]),
        maxsize: cellNumber(row["max_length"]),
        children: [],
        reference: cellRaw(row["reference"]) ? cellDisplay(row["reference"]) : "",
        reference_display: "",
        ref_qual: "",
        choiceOption: cellRaw(row["choice"]),
        table: "",
        columnName: "",
        defaultValue: cellRaw(row["default_value"]),
        use_dependent: cellBoolean(row["use_dependent_field"]),
        dependent_on: cellRaw(row["dependent_on_field"]),
        show_ref_finder: false,
        local: false,
        attributes: cellRaw(row["attributes"])
    };
    return {
        id: parameter["id"] as string,
        name,
        label: parameter["label"] as string,
        type: parameter["type"] as string,
        mandatory: parameter["mandatory"] as boolean,
        order: parameter["order"] as number,
        defaultValue: parameter["defaultValue"] as string,
        reference: parameter["reference"] as string,
        parameter
    };
}

/** A `sys_hub_trigger_output` row (display_value=all) as a declared output. */
export function triggerOutputFromRow(row: Record<string, unknown>): FlowTriggerOutputDefinition {
    const name = cellRaw(row["element"]);
    const parameter = {
        id: cellRaw(row["sys_id"]),
        name,
        label: cellDisplay(row["label"]) || cellDisplay(row["column_label"]) || name,
        type: flowOutputType(row["internal_type"]),
        maxsize: cellNumber(row["max_length"]),
        reference: cellRaw(row["reference"]) ? cellDisplay(row["reference"]) : ""
    };
    return {
        id: parameter.id,
        name,
        label: parameter.label,
        type: parameter.type,
        order: cellNumber(row["order"]),
        reference: parameter.reference,
        referenceTable: cellRaw(row["reference"]),
        parameter
    };
}

/** The declared input the `table` shortcut drives, or `undefined`. */
export function tableInputFor(declared: readonly FlowTriggerInputDefinition[]): FlowTriggerInputDefinition | undefined {
    return declared.find(input => TABLE_INPUT_NAMES.includes(input.name));
}

/** The declared input the `condition` shortcut drives, or `undefined`. */
export function conditionInputFor(declared: readonly FlowTriggerInputDefinition[]): FlowTriggerInputDefinition | undefined {
    return declared.find(input => CONDITION_INPUT_NAMES.includes(input.name));
}

// ================================================================
// Inputs and insert
// ================================================================

/**
 * Turn a definition's declared inputs plus the caller's values into the insert's `inputs`
 *. Pure.
 *
 * Every declared input is written, in declared order: the supplied value, else the declared default.
 * Every value is sent as a string. For a table input (`table`, `u_table`, `target_table`) with a
 * descriptor, `value` is the table name, `displayValue` the table label and `displayField` the
 * table's display column. `parameter` is the declared block narrowed with `flowDesignParameter`.
 *
 * @param declared The definition's inputs (`readTriggerInputDefinitions`)
 * @param supplied Values by declared name (strings, numbers, booleans or null)
 * @param table The descriptor of the table the table input names, when there is one
 * @throws Error when a supplied name is not declared, a value is not a scalar, a mandatory input
 *   resolves to empty, a declared input has no row id, or `table` names a different table than the
 *   table input's value.
 */
export function buildTriggerInputs(
    declared: readonly FlowTriggerInputDefinition[],
    supplied: Record<string, unknown> = {},
    table: FlowTableDescriptor | null = null
): FlowTriggerInputValue[] {
    const names = new Set(declared.map(input => input.name));
    for (const [name, value] of Object.entries(supplied ?? {})) {
        if (!names.has(name)) {
            throw new Error(`Trigger input "${name}" is not declared by this trigger definition.`);
        }
        assertScalar(name, value);
    }
    return declared.map(input => {
        if (!input.id || !asRecord(input.parameter) || !input.parameter["id"]) {
            throw new Error(`Trigger input "${input.name}" is missing its provider identity; refusing to invent one.`);
        }
        const value = Object.hasOwn(supplied, input.name) ? supplied[input.name] : input.defaultValue;
        const resolved = scalarString(value);
        if (resolved === "" && input.mandatory) {
            throw new Error(`Trigger input "${input.name}" (${input.label || input.type}) is required.`);
        }
        const isTable = table !== null && table !== undefined && TABLE_INPUT_NAMES.includes(input.name);
        if (isTable && resolved !== "" && resolved !== table.table) {
            throw new Error(`Trigger input "${input.name}" names table "${resolved}" but the table descriptor is for "${table.table}".`);
        }
        return {
            name: input.name,
            value: envelope(isTable ? table.table : resolved),
            displayValue: envelope(isTable ? table.label : resolved),
            displayField: isTable ? table.displayField || "" : "",
            scriptActive: false,
            label: input.label,
            internalType: input.type,
            fromTemplate: false,
            order: input.order,
            valueSysId: "",
            mandatory: input.mandatory === true,
            parameter: flowDesignParameter(input.parameter)
        };
    });
}

/** `value.value`, else `value`, as a string, for a template entry's value or display value. */
function templateValue(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const record = asRecord(value);
    if (record) {
        return record["value"] === undefined || record["value"] === null ? undefined : scalarString(record["value"]);
    }
    return scalarString(value);
}

/**
 * Turn a trigger template's stored `triggerValues` into the insert's `inputs`
 *. Pure.
 *
 * Each entry keeps its order and becomes `name`, `value` and `displayValue` (envelopes; an override
 * sets both to the override), `displayField`, `scriptActive`, `label` (else the name), `internalType`
 * (`internalType`, else `type`, else `string`), `fromTemplate: true`, `order` (the entry's, else its
 * 1-based position), `valueSysId`, `mandatory`, and `parameter` (narrowed) only when the entry has one.
 *
 * @param triggerValues The template's `triggerValues`
 * @param overrides Values by entry name; a name the template does not carry is refused
 * @throws Error for an entry without a name, an override for an unknown name, or a non-scalar override
 */
export function buildTemplateTriggerInputs(
    triggerValues: readonly Record<string, unknown>[],
    overrides: Record<string, unknown> = {}
): FlowTriggerInputValue[] {
    const entries = (triggerValues ?? []).map((entry, index) => {
        const record = asRecord(entry);
        const name = record ? looseText(record["name"]) : "";
        if (!record || !name) {
            throw new Error(`Trigger template value ${index + 1} has no name.`);
        }
        return { record, name };
    });
    const names = new Set(entries.map(entry => entry.name));
    for (const [name, value] of Object.entries(overrides ?? {})) {
        if (!names.has(name)) {
            throw new Error(`Trigger template has no input "${name}" to override.`);
        }
        assertScalar(name, value);
    }
    return entries.map(({ record, name }, index) => {
        const hasOverride = Object.hasOwn(overrides, name);
        const rawValue = hasOverride ? scalarString(overrides[name]) : templateValue(record["value"]) ?? "";
        const rawDisplay = hasOverride ? scalarString(overrides[name]) : templateValue(record["displayValue"]) ?? rawValue;
        const order = typeof record["order"] === "number" && Number.isFinite(record["order"]) ? record["order"] : index + 1;
        const input: FlowTriggerInputValue = {
            name,
            value: envelope(rawValue),
            displayValue: envelope(rawDisplay),
            displayField: looseText(record["displayField"]),
            scriptActive: record["scriptActive"] === true,
            label: looseText(record["label"]) || name,
            internalType: looseText(record["internalType"]) || looseText(record["type"]) || "string",
            fromTemplate: true,
            order,
            valueSysId: looseText(record["valueSysId"]),
            mandatory: record["mandatory"] === true
        };
        if (asRecord(record["parameter"])) {
            input.parameter = flowDesignParameter(record["parameter"]);
        }
        return input;
    });
}

/**
 * The `triggerInstances.insert` entry. Pure.
 *
 * Keys in this order: `flowSysId`, `name`, `type`, `triggerType`, `triggerDefinitionId`,
 * `publishedVersion` (only for a template), `metadata` (always the string `{}`: the instance derives
 * the predicate tree from the condition input), `inputs`.
 *
 * @throws Error when `flowSysId` or `definition.sysId` is not a 32-character lowercase hex sys_id,
 *   the definition has no `type`, a template has no `publishedVersion`, or `inputs` is not an array.
 */
export function buildTriggerInsert(
    flowSysId: string,
    definition: FlowTriggerDefinition,
    inputs: FlowTriggerInputValue[]
): FlowTriggerInsert {
    if (!isFlowSysId(flowSysId)) {
        throw new Error("Trigger insert requires the flow's 32-character lowercase hex sys_id.");
    }
    if (!definition || !isFlowSysId(definition.sysId) || typeof definition.type !== "string" || !definition.type) {
        throw new Error("Trigger insert requires a resolved trigger definition (sys_id and type).");
    }
    if (definition.isTemplate && !definition.publishedVersion) {
        throw new Error("Trigger template insert requires the template's publishedTriggerId.");
    }
    if (!Array.isArray(inputs)) {
        throw new Error("Trigger insert inputs must be an array.");
    }
    const insert: FlowTriggerInsert = {
        flowSysId,
        name: definition.name ?? "",
        type: definition.type,
        triggerType: definition.triggerType ?? "",
        triggerDefinitionId: definition.sysId,
        metadata: DEFAULT_TRIGGER_METADATA,
        inputs
    };
    if (definition.isTemplate && definition.publishedVersion) {
        return {
            flowSysId: insert.flowSysId,
            name: insert.name,
            type: insert.type,
            triggerType: insert.triggerType,
            triggerDefinitionId: insert.triggerDefinitionId,
            publishedVersion: definition.publishedVersion,
            metadata: insert.metadata,
            inputs: insert.inputs
        };
    }
    return insert;
}

// ================================================================
// Read-back
// ================================================================

function parsedObject(value: unknown): Record<string, unknown> | undefined {
    const record = asRecord(value);
    if (record) return record;
    if (typeof value !== "string" || value.trim().length === 0) return undefined;
    try {
        return asRecord(JSON.parse(value) as unknown);
    } catch {
        return undefined;
    }
}

function familyValue(value: unknown): string {
    if (value === null || value === undefined) return "";
    const record = asRecord(value);
    if (record) {
        for (const key of ["value", "display_value", "sys_id"]) {
            const nested = familyValue(record[key]);
            if (nested) return nested;
        }
        return "";
    }
    return scalarText(value).trim();
}

/**
 * The family of a saved trigger instance: the first non-empty of `type`,
 * `trigger_type`, `metadata.type`, `metadata.trigger_type`, `triggerType`, `metadata.triggerType`.
 * `type` is authoritative; the rest cover older saved triggers that kept the family elsewhere
 * (`triggerType` is normally the picker category, for example `Record`). `''` when none is set.
 */
export function triggerFamily(source: unknown): string {
    const record = asRecord(source);
    if (!record) return "";
    const metadata = parsedObject(record["metadata"]);
    const candidates = [
        record["type"], record["trigger_type"], metadata?.["type"], metadata?.["trigger_type"],
        record["triggerType"], metadata?.["triggerType"]
    ];
    for (const candidate of candidates) {
        const family = familyValue(candidate);
        if (family) return family;
    }
    return "";
}

/**
 * True when the saved trigger `metadata` carries the condition's predicate: some object with `type` `comparison` (any case) whose `field` and
 * `operator` equal the requested ones and whose `value` (else `term`) equals the requested term.
 * The instance stores the whole encoded condition in `term` and the extracted term in `value`.
 * Always true for an empty condition.
 *
 * @throws Error when the condition does not parse ({@link parseSimpleCondition})
 */
export function predicateMetadataMatches(metadata: unknown, condition: string | null | undefined): boolean {
    const expected = parseSimpleCondition(condition);
    if (!expected) return true;
    const root: unknown = typeof metadata === "string" ? parsedObject(metadata) ?? safeParseArray(metadata) : metadata;
    const seen = new Set<unknown>();
    const stack: unknown[] = [root];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current === null || typeof current !== "object" || seen.has(current)) continue;
        seen.add(current);
        if (Array.isArray(current)) {
            stack.push(...(current as unknown[]));
            continue;
        }
        const record = current as Record<string, unknown>;
        if (scalarText(record["type"]).toLowerCase() === "comparison") {
            const term = record["value"] !== undefined && record["value"] !== null ? record["value"] : record["term"];
            if (scalarText(record["field"]) === expected.field && scalarText(record["operator"]) === expected.operator &&
                scalarText(term) === expected.term) {
                return true;
            }
        }
        stack.push(...Object.values(record));
    }
    return false;
}

function safeParseArray(value: string): unknown {
    try {
        return JSON.parse(value) as unknown;
    } catch {
        return undefined;
    }
}

function savedInputs(trigger: Record<string, unknown>): Record<string, unknown>[] {
    const list = Array.isArray(trigger["inputs"]) ? trigger["inputs"] : Array.isArray(trigger["inputValues"]) ? trigger["inputValues"] : [];
    return (list as unknown[]).filter((entry): entry is Record<string, unknown> => asRecord(entry) !== undefined);
}

function rawText(value: unknown): string {
    return value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : scalarText(value);
}

/**
 * Check a trigger insert against the flow definition read after the patch. Pure.
 *
 * Problems reported: not exactly one saved trigger instance; its id (`sysId`, `sys_id`, `id` or
 * `triggerId`) differs from the acknowledged `insertedSysId`; its `triggerDefinitionId` differs; a
 * saved `publishedVersion` differs from a requested one; its family ({@link triggerFamily}) differs
 * from the requested `type`; a sent input is missing or its raw value differs; the condition's
 * predicate is not in the saved `metadata` (skipped for a template unless `options.condition` is set).
 *
 * @param savedTriggers `triggerInstances` from `readFlowDefinition`
 * @param expected The insert that was sent
 * @param insertedSysId The trigger `sysId` the patch acknowledged
 * @returns One message per problem; empty when verified
 */
export function verifyTriggerReadback(
    savedTriggers: readonly Record<string, unknown>[],
    expected: FlowTriggerInsert,
    insertedSysId: string,
    options: FlowTriggerReadbackOptions = {}
): string[] {
    const problems: string[] = [];
    const triggers: readonly Record<string, unknown>[] = Array.isArray(savedTriggers) ? savedTriggers : [];
    if (triggers.length !== 1) {
        problems.push(`The flow read back ${triggers.length} trigger instances; expected one.`);
        return problems;
    }
    const saved = triggers[0];
    if (!insertedSysId) {
        problems.push("The trigger insert was not acknowledged with a sysId.");
    } else {
        const savedId = ["sysId", "sys_id", "id", "triggerId"].map(key => looseText(saved[key])).find(Boolean) ?? "";
        if (savedId !== insertedSysId) {
            problems.push(`The saved trigger's id ${savedId || "(none)"} differs from the acknowledged ${insertedSysId}.`);
        }
    }
    const savedDefinition = looseText(saved["triggerDefinitionId"]) || looseText(saved["trigger_definition_id"]);
    if (savedDefinition !== expected.triggerDefinitionId) {
        problems.push(`The saved trigger's definition ${savedDefinition || "(none)"} differs from the requested ${expected.triggerDefinitionId}.`);
    }
    if (expected.publishedVersion) {
        const savedVersion = looseText(saved["publishedVersion"]) || looseText(saved["published_version"]);
        if (savedVersion && savedVersion !== expected.publishedVersion) {
            problems.push(`The saved trigger's publishedVersion ${savedVersion} differs from the requested ${expected.publishedVersion}.`);
        }
    }
    const family = triggerFamily(saved);
    if (family !== expected.type) {
        problems.push(`The saved trigger's type ${family || "(none)"} differs from the requested ${expected.type}.`);
    }
    const inputs = savedInputs(saved);
    for (const sent of expected.inputs ?? []) {
        const actual = inputs.find(input => input["name"] === sent.name);
        if (!actual) {
            problems.push(`The saved trigger has no input "${sent.name}".`);
            continue;
        }
        const want = rawText(inputRawValue(sent));
        const got = rawText(inputRawValue(actual));
        if (want !== got) {
            problems.push(`The saved trigger input "${sent.name}" is "${got}", not the requested "${want}".`);
        }
    }
    if (!options.isTemplate || options.condition !== undefined) {
        if (!predicateMetadataMatches(saved["metadata"], options.condition ?? "")) {
            problems.push("The saved trigger's predicate metadata does not match the requested field, operator and term.");
        }
    }
    return problems;
}
