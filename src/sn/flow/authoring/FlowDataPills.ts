import type {
    FlowActionInsert,
    FlowDefinitionReadResult,
    FlowLabelCacheEntry,
    FlowLabelCachePlan,
    FlowLabelCachePlanOptions,
    FlowLabelCacheReadEntry,
    FlowLogicInsert,
    FlowPatch,
    FlowPillBinding,
    FlowPillColumnReader,
    FlowPillRewriteContext,
    FlowPillSource,
    FlowPillUse,
    FlowSubflowStepInsert,
    FlowTriggerBuild
} from "./FlowAuthoringModels";
import { inputRawValue } from "./FlowReadback";

/**
 * Data pills (NSE-118): the `{{...}}` references a step input makes to earlier data, the label
 * cache entries Flow Designer draws them from, and the syntax check for flow logic conditions.
 *
 * Everything here is pure except `bindPill` / `planLabelCache`, which dot-walk through an injected
 * column reader (`FlowAuthoringManager.pillColumnReader` reads `sys_db_object` and `sys_dictionary`).
 * Nothing here sends a request by itself.
 *
 * Not supported: a pill that reads a flow variable. Flow Designer's wire name for it has not been
 * observed, so such a pill is refused rather than guessed.
 */

// No `{` inside a pill body: keeps the match linear on inputs like "{{{{{{".
const PILL = /\{\{([^{}]+)\}\}/g;

/** Catch and Top Level Catch expose the error status. */
const CATCH_PILLS: ReadonlyArray<Record<string, unknown>> = Object.freeze([
    { name: "__status__.message", parameter: { label: "Error Status➛Message", type: "string" } },
    { name: "__status__.code", parameter: { label: "Error Status➛Code", type: "integer" } }
]);

/** For Each exposes the current record. */
const FOR_EACH_PILLS: ReadonlyArray<Record<string, unknown>> = Object.freeze([
    { name: "item", parameter: { label: "Record", type: "reference" } }
]);

/** `sys_hub_flow_logic_definition` sys_ids. */
const TOP_LEVEL_CATCH_ID = "35d60003e6022010a5e40cdd1254dd23";
const CATCH_ID = "35d60003e6022010a5e40cdd1254dd21";
const FOR_EACH_ID = "098e1dc5c3e232002841b63b12d3ae33";

/** Logic blocks that expose pills, by definition id, with the name a saved block is known by. */
const LOGIC_PILLS: ReadonlyMap<string, { name: string; inputs: ReadonlyArray<Record<string, unknown>> }> = new Map([
    [TOP_LEVEL_CATCH_ID, { name: "Error Handler", inputs: CATCH_PILLS }],
    [CATCH_ID, { name: "Catch", inputs: CATCH_PILLS }],
    [FOR_EACH_ID, { name: "For Each", inputs: FOR_EACH_PILLS }]
]);

/** Step keys that would name a flow variable. Their wire form is unverified, so they are refused. */
const FLOW_VARIABLE_KEY = /^flow_?variables?$/i;

/** A column name in a dot-walk: also what keeps a segment from altering the dictionary query. */
const COLUMN_NAME = /^[A-Za-z0-9_]+$/;

const MAX_LISTED_PILLS = 20;

/**
 * A data pill that cannot be bound to a producing field. Thrown before any write; `available`
 * lists pills that do resolve (of the named step when the step exists, else of the whole flow).
 */
export class UnresolvedPillError extends Error {
    /** The pill as the caller wrote it (an identity key is quoted back as `step_<order>`). */
    public readonly pill: string;
    /** Why it does not resolve. */
    public readonly reason: string;
    /** Pills that do resolve, `{{...}}` form, deduplicated. */
    public readonly available: string[];

    public constructor(pill: string, reason: string, available: string[], flowId?: string) {
        const unique = [...new Set(available)];
        const known = unique.length ? `Pills that do: ${listPills(unique)}` : "This flow has no step or trigger output to use";
        super(`Data pill {{${pill}}} does not resolve${flowId ? ` in flow ${flowId}` : ""}: ${reason}. ${known}. No content write attempted.`);
        this.name = "UnresolvedPillError";
        this.pill = pill;
        this.reason = reason;
        this.available = unique;
    }
}

/** A step-name pill that matches more than one step. Thrown before any write; `alternatives` are the order-based pills. */
export class AmbiguousPillError extends Error {
    public readonly pill: string;
    public readonly alternatives: string[];

    public constructor(pill: string, alternatives: string[]) {
        super(`Data pill {{${pill}}} names ${alternatives.length} steps. Use the order of the one you mean: ${alternatives.join(" or ")}. No content write attempted.`);
        this.name = "AmbiguousPillError";
        this.pill = pill;
        this.alternatives = alternatives;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An object's `value`/`sys_id`/`name`/`display_value`, else the scalar as text. */
function stringOf(value: unknown): string {
    if (isRecord(value)) {
        const inner = value["value"] ?? value["sys_id"] ?? value["name"] ?? value["display_value"];
        return inner === undefined || inner === null ? "" : stringOf(inner);
    }
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
    return "";
}

function records(value: unknown): Array<Record<string, unknown>> {
    return Array.isArray(value) ? (value as unknown[]).filter(isRecord) : [];
}

/** `{{a}}, {{b}}, ...` with at most 20 names, then `(+N more)`. */
function listPills(pills: string[]): string {
    return pills.length > MAX_LISTED_PILLS
        ? `${pills.slice(0, MAX_LISTED_PILLS).join(", ")} (+${pills.length - MAX_LISTED_PILLS} more)`
        : pills.join(", ");
}

/** `Create Record` and `Create_Record` compare equal: lower case, runs of spaces and underscores as one `_`. */
function nameKey(name: string): string {
    return name.trim().toLowerCase().replace(/[\s_]+/g, "_");
}

/** Whether `key` is `<name>_<digits>`. */
function keyNames(key: string, name: string): boolean {
    return name.length > 0 && key.startsWith(`${name}_`) && /^\d+$/.test(key.slice(name.length + 1));
}

/** The `table_name` or `table` input's value, when it is a plain table name. */
function recordTable(inputs: Array<Record<string, unknown>>): string {
    for (const name of ["table_name", "table"]) {
        const input = inputs.find(entry => stringOf(entry["name"]) === name);
        const value = input ? inputRawValue(input) : undefined;
        if (typeof value === "string" && /^\w+$/.test(value)) return value;
    }
    return "";
}

/** The list a For Each goes through, as `<step>.<field>`. */
function listedPill(inputs: Array<Record<string, unknown>>): string {
    for (const input of inputs) {
        const value = inputRawValue(input);
        const match = typeof value === "string" ? /^\{\{([^{}.]+\.[^{}.]+)\}\}$/.exec(value) : null;
        if (match) return match[1];
    }
    return "";
}

// ---------------------------------------------------------------- syntax

/**
 * Every pill in a value, without braces and trimmed, in first-seen order and deduplicated.
 * Strings are scanned; arrays and objects are walked (values only).
 */
export function findPills(value: unknown): string[] {
    const found: string[] = [];
    const walk = (current: unknown): void => {
        if (typeof current === "string") {
            for (const match of current.matchAll(PILL)) {
                const name = match[1].trim();
                if (name && !found.includes(name)) found.push(name);
            }
        } else if (Array.isArray(current)) {
            (current as unknown[]).forEach(walk);
        } else if (isRecord(current)) {
            Object.values(current).forEach(walk);
        }
    };
    walk(value);
    return found;
}

/** Replace every `{{...}}` in `value`; `replace` gets the trimmed pill and the whole match. */
export function replacePills(value: string, replace: (pill: string, match: string) => string): string {
    return String(value).replace(PILL, (match: string, body: string) => replace(body.trim(), match));
}

/**
 * Rewrite the friendly step names a manifest may use into the identity form Flow Designer
 * resolves (`{{<uiUniqueIdentifier>.<field>}}`), before any payload is built:
 *
 * - `{{error.message}}` / `{{error.code}}`, when `catchUiId` is set: `{{<catch>.__status__.message|code}}`.
 * - `{{step_4.f}}` or `{{4.f}}`: the non-trigger source with order 4 (action, then logic, then subflow);
 *   none throws `UnresolvedPillError` listing the pills that resolve.
 * - A registered pill, or a key `<trigger name>_<digits>`: left as written.
 * - `{{Create Record_1.f}}` / `{{Create_Record_1.f}}`: matched against each non-trigger source's
 *   `aliases`; one match is rewritten, several throw `AmbiguousPillError`, none leaves it as written
 *   (binding then fails).
 *
 * Strings are rewritten; arrays and objects are walked and copied; other values pass through.
 */
export function rewriteStepPills(value: unknown, context: FlowPillRewriteContext): unknown {
    const steps = context.sources.filter(source => source.kind !== "trigger");
    const registered = new Set(context.registered ?? []);
    const triggerNames = context.triggerNames
        ?? context.sources.filter(source => source.kind === "trigger").map(source => source.name);
    const rank: Record<string, number> = { action: 0, logic: 1, subflow: 2 };

    const rewrite = (text: string): string => replacePills(text, (pill, match) => {
        let current = pill;
        if (context.catchUiId && (current === "error.message" || current === "error.code")) {
            current = `${context.catchUiId}.__status__.${current.slice("error.".length)}`;
            return `{{${current}}}`;
        }
        const parts = /^([^.]+)\.(.+)$/s.exec(current);
        if (!parts) return match;
        const [, key, field] = parts;
        const order = /^(?:step_)?(\d+)$/.exec(key)?.[1];
        if (order !== undefined) {
            const target = steps
                .filter(step => step.order === order && step.uiUniqueIdentifier)
                .sort((a, b) => rank[a.kind] - rank[b.kind])[0];
            if (!target) {
                throw new UnresolvedPillError(current, `no step has order ${order}`, context.sources.flatMap(sourcePills));
            }
            return `{{${target.uiUniqueIdentifier}.${field}}}`;
        }
        if (registered.has(current) || triggerNames.some(name => keyNames(key, name))) return `{{${current}}}`;
        const nameMatch = /^(.+)_\d+$/.exec(key)?.[1];
        const named = nameMatch
            ? steps.filter(step => step.aliases.some(alias => alias && nameKey(alias) === nameKey(nameMatch)))
            : [];
        if (named.length > 1) {
            throw new AmbiguousPillError(current, named.map(step => `{{step_${step.order}.${field}}}`));
        }
        return named.length === 1 && named[0].uiUniqueIdentifier ? `{{${named[0].uiUniqueIdentifier}.${field}}}` : `{{${current}}}`;
    });

    const walk = (current: unknown): unknown => {
        if (typeof current === "string") return rewrite(current);
        if (Array.isArray(current)) return (current as unknown[]).map(walk);
        if (isRecord(current)) return Object.fromEntries(Object.entries(current).map(([key, item]) => [key, walk(item)]));
        return current;
    };
    return walk(value);
}

/**
 * Check a flow logic condition (If, Else If, Do the following until) as written, before pill
 * rewriting. Flow Designer stores a condition as parts
 * `{{pill}}<operator><value>` joined by `^` or `^OR`; anything else saves and never matches, and
 * any other operator stops the flow with "not a valid conditional expression".
 *
 * Allowed operators: `=`, `!=`, `<`, `>`, `<=`, `>=`, `LIKE`, `NOT LIKE`, `ISEMPTY`, `ISNOTEMPTY`.
 *
 * @returns `null` when the condition is empty or valid, else a message naming the first bad part.
 */
export function validateFlowCondition(condition: string): string | null {
    if (!condition) return null;
    const text = String(condition);
    const parts = text.replace(/\^\^/g, "").split(/\^(?:NQ|OR|EQ$)?/).filter(Boolean);
    const partPattern = /^\{\{[^{}]+\}\}(?:!=|<=|>=|=(?!=)|<|>|(?:NOT )?LIKE|IS(?:NOT)?EMPTY)/;
    const bad = parts.find(part => !partPattern.test(part) || /\s(?:&&|\|\|)\s*!?\{\{/.test(part));
    if (parts.length && bad === undefined) return null;
    const at = bad && bad !== text ? ` at ${JSON.stringify(bad)}` : "";
    return `Condition ${JSON.stringify(text)} will not resolve${at}. Write each part as a data pill followed directly by =, !=, <, >, <=, >=, ` +
        "LIKE, NOT LIKE, ISEMPTY or ISNOTEMPTY, such as {{step_1.record}}ISNOTEMPTY or {{Created_1.current.priority}}=1, and join parts with ^ or ^OR.";
}

// ---------------------------------------------------------------- uses

/** The pills in `value` recorded against the consuming step and input. */
export function collectPillUses(value: unknown, uiUniqueIdentifier: string, inputName: string): FlowPillUse[] {
    return findPills(value).map(name => ({ name, uiUniqueIdentifier, inputName }));
}

/**
 * Every pill use in a patch's step sections, in this order: flow logic inserts and
 * updates (`inputs`, then `outputsToAssign` and `flowVariables` by assigned name), action inserts and
 * updates, then subflow step inserts and updates. Trigger inputs carry no pills. Values are read with
 * `inputRawValue`, so the `displayValue` copy is not counted twice.
 */
export function collectPatchPillUses(patch: Partial<FlowPatch>): FlowPillUse[] {
    const uses: FlowPillUse[] = [];
    const steps = (section: { insert?: unknown[]; update?: unknown[] } | undefined): Array<Record<string, unknown>> =>
        [...records(section?.insert), ...records(section?.update)];
    const collect = (step: Record<string, unknown>, keys: string[]): void => {
        const uiId = stringOf(step["uiUniqueIdentifier"]);
        for (const key of keys) {
            for (const input of records(step[key])) {
                uses.push(...collectPillUses(inputRawValue(input), uiId, stringOf(input["name"])));
            }
        }
    };
    for (const step of steps(patch.flowLogics)) collect(step, ["inputs", "outputsToAssign", "flowVariables"]);
    for (const step of steps(patch.actions)) collect(step, ["inputs"]);
    for (const step of steps(patch.subflows)) collect(step, ["inputs"]);
    return uses;
}

// ---------------------------------------------------------------- sources

/** The pills a source offers, `{{...}}` form; `__` outputs are hidden unless `__status__`. */
export function sourcePills(source: FlowPillSource): string[] {
    const key = source.kind === "trigger" ? `${source.name}_1`
        : /^\d+$/.test(source.order) ? `step_${source.order}` : source.uiUniqueIdentifier;
    const fields = source.outputs.length ? source.outputs
        : [...LOGIC_PILLS.values()].some(logic => logic.name === source.name) ? source.inputs : [];
    return fields.map(field => stringOf(field["name"]))
        .filter(name => name && (!name.startsWith("__") || name.startsWith("__status__")))
        .map(name => `{{${key}.${name}}}`);
}

function source(
    kind: FlowPillSource["kind"],
    step: Record<string, unknown>,
    fields: { name: string; inputs: Array<Record<string, unknown>>; outputs: Array<Record<string, unknown>>; aliases: string[]; itemsPill?: string; table?: string }
): FlowPillSource {
    const result: FlowPillSource = {
        kind,
        name: fields.name,
        order: stringOf(step["order"]) || "1",
        uiUniqueIdentifier: stringOf(step["uiUniqueIdentifier"]) || stringOf(step["ui_unique_identifier"]),
        inputs: fields.inputs,
        outputs: fields.outputs,
        aliases: [...new Set(fields.aliases.filter(alias => alias.length > 0))]
    };
    const table = fields.table || recordTable(records(step["inputs"]).length ? records(step["inputs"]) : fields.inputs);
    if (table) result.table = table;
    if (fields.itemsPill) result.itemsPill = fields.itemsPill;
    return result;
}

/**
 * The saved triggers and steps of a read-back definition as pill sources, in this order: triggers,
 * actions (`outputs` plus `actionType.outputs`), subflow steps (`outputs`, else `subFlow.outputs`),
 * then `pending` (steps of the same patch), then logic blocks (Catch / Error Handler expose
 * `__status__.*`, For Each `item`).
 *
 * @param definition A `FlowAuthoringManager.readFlowDefinition` result
 * @param pending Sources for the trigger and steps being inserted in the same patch
 */
export function pillSourcesFromDefinition(definition: FlowDefinitionReadResult, pending: FlowPillSource[] = []): FlowPillSource[] {
    const triggers = (definition.triggerInstances ?? []).map(step => source("trigger", step, {
        name: stringOf(step["name"]),
        inputs: records(step["inputs"]),
        outputs: records(step["outputs"]),
        aliases: [stringOf(step["name"])]
    }));
    const actions = (definition.actionInstances ?? []).map(step => source("action", step, {
        name: stringOf(step["name"]),
        inputs: records(step["inputs"]),
        outputs: [...records(step["outputs"]), ...records(isRecord(step["actionType"]) ? step["actionType"]["outputs"] : undefined)],
        aliases: [stringOf(step["name"]), stringOf(step["internalName"])]
    }));
    const subflows = (definition.subFlowInstances ?? []).map(step => {
        const called = isRecord(step["subFlow"]) ? step["subFlow"] : {};
        const outputs = records(step["outputs"]);
        return source("subflow", step, {
            name: stringOf(called["name"]) || stringOf(step["name"]),
            inputs: records(step["inputs"]),
            outputs: outputs.length ? outputs : records(called["outputs"]),
            aliases: [stringOf(step["name"]), stringOf(step["internalName"]), stringOf(called["name"])]
        });
    });
    const logic = (definition.flowLogicInstances ?? []).map(step => {
        const pills = LOGIC_PILLS.get(stringOf(step["definitionId"]));
        const itemsPill = listedPill(records(step["inputs"]));
        return source("logic", step, {
            name: pills?.name ?? stringOf(step["name"]),
            inputs: pills ? pills.inputs.map(entry => ({ ...entry })) : [],
            outputs: [],
            aliases: [stringOf(step["name"]), stringOf(step["internalName"]), pills?.name ?? ""],
            itemsPill,
            table: ""
        });
    });
    return [...triggers, ...actions, ...subflows, ...pending, ...logic];
}

/**
 * The source for a trigger being inserted: its name, the outputs of its definition (from
 * `FlowAuthoringManager.buildTrigger`) and the table of its `table_name` / `table` input. A pending
 * trigger offers its outputs only.
 */
export function triggerPillSource(build: Pick<FlowTriggerBuild, "insert" | "outputs">): FlowPillSource {
    const outputs: Array<Record<string, unknown>> = build.outputs.map(output => ({ ...output }));
    return source("trigger", {}, {
        name: build.insert.name,
        inputs: [],
        outputs,
        aliases: [build.insert.name],
        table: recordTable(build.insert.inputs.map(input => ({ ...input })))
    });
}

/**
 * The source for an action step being inserted.
 *
 * @param insert The `actions.insert` entry (its inputs are the step's input pills)
 * @param action The action type's display name and its outputs (`readActionDefinition`)
 * @param aliases Further names a manifest may use for the step (the manifest `type`)
 */
export function actionPillSource(
    insert: FlowActionInsert,
    action: { name: string; outputs?: Array<Record<string, unknown>> },
    aliases: string[] = []
): FlowPillSource {
    const step = insert as unknown as Record<string, unknown>;
    return source("action", step, {
        name: action.name,
        inputs: records(step["inputs"]),
        outputs: records(action.outputs),
        aliases: [action.name, ...aliases]
    });
}

/**
 * The source for a flow logic block being inserted. Catch and Top Level Catch are named `Catch` and
 * expose `__status__.*`; For Each exposes `item`, dot-walking from its list pill's table; other
 * blocks expose nothing but can still be named by order or identity.
 */
export function logicPillSource(insert: FlowLogicInsert, aliases: string[] = []): FlowPillSource {
    const step = insert as unknown as Record<string, unknown>;
    const definitionId = insert.definitionId;
    const isCatch = definitionId === CATCH_ID || definitionId === TOP_LEVEL_CATCH_ID;
    const isForEach = definitionId === FOR_EACH_ID;
    const name = isCatch ? "Catch" : insert.flowLogicDefinition?.name ?? "";
    return source("logic", step, {
        name,
        inputs: isCatch ? CATCH_PILLS.map(entry => ({ ...entry })) : isForEach ? FOR_EACH_PILLS.map(entry => ({ ...entry })) : [],
        outputs: [],
        aliases: [name, ...aliases],
        itemsPill: isForEach ? listedPill(records(step["inputs"])) : "",
        table: ""
    });
}

/**
 * The source for a subflow step being inserted.
 *
 * @param subflow The called subflow's name and its outputs (`flowOutputs` / `outputs` of its definition)
 */
export function subflowPillSource(
    insert: FlowSubflowStepInsert,
    subflow: { name: string; outputs?: Array<Record<string, unknown>> },
    aliases: string[] = []
): FlowPillSource {
    const step = insert as unknown as Record<string, unknown>;
    return source("subflow", step, {
        name: subflow.name,
        inputs: [],
        outputs: records(subflow.outputs),
        aliases: [subflow.name, ...aliases]
    });
}

// ---------------------------------------------------------------- binding

function fieldOf(fields: Array<Record<string, unknown>>, name: string): FlowPillBinding | null {
    const field = fields.find(entry => stringOf(entry["name"]) === name);
    if (!field) return null;
    const parameter = isRecord(field["parameter"]) ? field["parameter"] : {};
    return {
        label: stringOf(parameter["label"]) || stringOf(field["label"]) || stringOf(parameter["name"]) || stringOf(field["name"]),
        type: stringOf(parameter["type"]) || stringOf(field["type"]),
        // `referenceTable` (raw table name) first: trigger outputs keep the reference's display value in
        // `reference`, as Flow Designer does, and a dot-walk must resolve against the table itself.
        table: stringOf(field["referenceTable"]) || stringOf(field["reference"]) || stringOf(parameter["reference"])
    };
}

function available(sources: FlowPillSource[], subflowInputs: Array<Record<string, unknown>>): string[] {
    return [
        ...sources.flatMap(sourcePills),
        ...subflowInputs.map(input => stringOf(input["name"])).filter(Boolean).map(name => `{{subflow.${name}}}`)
    ];
}

/**
 * Bind a pill (already in identity form, no braces) to its producing field, without dot-walking
 *:
 *
 * - `subflow.<input>[.<rest>]`: the subflow input; label `Input - <label>` plus `➛<rest>`, type the
 *   input's (default `string`).
 * - Otherwise the first source whose `<name>_<digits>` or identity equals the key; the field is looked
 *   up in its inputs, then its outputs. Label `Trigger - <name>➛<field>` or `<order> - <name>➛<field>`.
 *   The table is the field's reference; for For Each `item` the table of its list pill; for a
 *   `document_id` or `records` field the source's table.
 * - `__status__.<x>` after the key is taken whole as the field.
 *
 * @throws UnresolvedPillError when nothing matches (listing pills that resolve), or when the key names
 *   a flow variable (its wire name is unverified; see the NSE-118 open question).
 */
export function resolvePillBinding(pill: string, sources: FlowPillSource[], subflowInputs: Array<Record<string, unknown>> = []): FlowPillBinding {
    const separator = pill.indexOf(".");
    const stepKey = separator > 0 ? pill.slice(0, separator) : pill;
    const remainder = separator > 0 ? pill.slice(separator + 1) : "";
    const fieldName = remainder.startsWith("__status__.") ? remainder : remainder.split(".")[0];

    if (FLOW_VARIABLE_KEY.test(stepKey)) {
        throw new UnresolvedPillError(pill,
            `"${stepKey}" would read a flow variable, and the data pill name Flow Designer uses for a flow variable is not verified, ` +
            "so core does not write one (NSE-118 open question). Assign the value through a step output instead",
            available(sources, subflowInputs));
    }

    if (stepKey === "subflow") {
        const match = subflowInputs.find(input => stringOf(input["name"]) === fieldName);
        if (!match) {
            throw new UnresolvedPillError(pill, `the subflow has no input "${fieldName}"`, available(sources, subflowInputs));
        }
        const baseLabel = stringOf(match["label"]) || stringOf(match["name"]) || fieldName;
        const suffix = remainder.includes(".") ? `➛${remainder.slice(fieldName.length + 1)}` : "";
        return { label: `Input - ${baseLabel}${suffix}`, type: stringOf(match["type"]) || "string", table: stringOf(match["reference"]) };
    }

    let named: FlowPillSource | undefined;
    for (const step of sources) {
        if (!keyNames(stepKey, step.name) && !(step.uiUniqueIdentifier && stepKey === step.uiUniqueIdentifier)) continue;
        named ??= step;
        const field = fieldOf(step.inputs, fieldName) ?? fieldOf(step.outputs, fieldName);
        if (!field) continue;
        const prefix = step.kind === "trigger" ? `Trigger - ${step.name}` : `${step.order} - ${step.name}`;
        let table = field.table;
        if (!table && step.itemsPill) {
            table = resolvePillBinding(step.itemsPill, sources, subflowInputs).table;
        } else if (!table && (field.type === "document_id" || field.type === "records")) {
            table = step.table ?? "";
        }
        return { label: `${prefix}➛${field.label}`, type: field.type, table };
    }
    if (named) {
        const quoted = named.kind !== "trigger" && /^\d+$/.test(named.order) ? pill.replace(/^[^.]+/, `step_${named.order}`) : pill;
        const what = named.kind === "trigger" ? `the ${named.name} trigger` : `step ${named.order} (${named.name})`;
        throw new UnresolvedPillError(quoted, `${what} has no output "${fieldName}"`, sourcePills(named));
    }
    throw new UnresolvedPillError(pill, `no step or trigger is called "${stepKey}"`, available(sources, subflowInputs));
}

/**
 * Bind a pill and dot-walk its remaining segments. Each segment after the field
 * (none for a `__status__` pill) is read with `readColumn` against the current table: the label gains
 * `➛<column label>`, the type becomes `choice` for a choice column (`1` or `3`) else its internal
 * type, and the walk continues on the column's reference.
 *
 * An If compares by the type its pill is saved with, and a record (`document_id`) equals no field
 * value, so a record field's pill takes the field's own type. When a column cannot be found the pill
 * is saved as `string` if the base type was `document_id` or `reference`, else with the base type.
 *
 * @throws UnresolvedPillError as `resolvePillBinding`, or for a segment that is not a column name
 *   (nothing is read for it).
 */
export async function bindPill(
    pill: string,
    sources: FlowPillSource[],
    readColumn: FlowPillColumnReader,
    subflowInputs: Array<Record<string, unknown>> = []
): Promise<{ label: string; type: string }> {
    const isSubflow = pill.startsWith("subflow.");
    const path = pill.includes(".__status__.") ? [] : pill.split(".").slice(2);
    const bad = path.find(segment => !COLUMN_NAME.test(segment));
    if (bad !== undefined) {
        throw new UnresolvedPillError(pill, `"${bad}" is not a column name`, available(sources, subflowInputs));
    }
    // A subflow input's label carries the raw rest; walk from the input's own label instead.
    const binding = resolvePillBinding(isSubflow ? pill.split(".").slice(0, 2).join(".") : pill, sources, subflowInputs);
    let { label, type, table } = binding;
    for (let index = 0; index < path.length; index += 1) {
        const column = table ? await readColumn(table, path[index]) : null;
        if (!column) {
            if (isSubflow) label += `➛${path.slice(index).join(".")}`;
            return { label, type: /^(document_id|reference)$/.test(binding.type) ? "string" : binding.type };
        }
        label += `➛${column.label || path[index]}`;
        type = column.choice === "1" || column.choice === "3" ? "choice" : column.internalType;
        table = column.reference;
    }
    return { label, type };
}

// ---------------------------------------------------------------- label cache

function labelCacheEntry(name: string, label: string, type: string, baseType: string, usedInstances: Record<string, string[]>): FlowLabelCacheEntry {
    const entry: FlowLabelCacheEntry = {
        name,
        usedInstances: Object.entries(usedInstances)
            .flatMap(([uiUniqueIdentifier, inputNames]) => inputNames.map(inputName => ({ uiUniqueIdentifier, inputName })))
    };
    if (label) entry.label = label;
    if (type) entry.type = type;
    if (baseType) entry.base_type = baseType;
    return entry;
}

function mergeUses(into: Record<string, string[]>, uiUniqueIdentifier: string, inputName: string): void {
    if (!uiUniqueIdentifier || !inputName) return;
    const names = (into[uiUniqueIdentifier] ??= []);
    if (!names.includes(inputName)) names.push(inputName);
}

function usesByPill(uses: FlowPillUse[]): Map<string, Record<string, string[]>> {
    const byPill = new Map<string, Record<string, string[]>>();
    for (const use of uses) {
        if (!byPill.has(use.name)) byPill.set(use.name, {});
        mergeUses(byPill.get(use.name), use.uiUniqueIdentifier, use.inputName);
    }
    return byPill;
}

/**
 * One `labelCache` entry per distinct pill, in first-use order:
 * `{name, usedInstances: [{uiUniqueIdentifier, inputName}], label?, type?, base_type?}`. `usedInstances`
 * is the list form: the stored map is keyed by UUID, and an unquoted UUID key is not valid GraphQL.
 * A pill used in several inputs gets one pair per use, without duplicates. `label`, `type` and
 * `base_type` (the same value as `type`) are present only when non-empty.
 */
export function buildLabelCacheEntries(uses: FlowPillUse[], bindings: Map<string, { label: string; type: string }>): FlowLabelCacheEntry[] {
    return [...usesByPill(uses)].map(([name, instances]) => {
        const binding = bindings.get(name);
        return labelCacheEntry(name, binding?.label ?? "", binding?.type ?? "", binding?.type ?? "", instances);
    });
}

/**
 * Plan the `labelCache` section for the pills a patch uses (create and update paths). Every
 * new pill is bound (with dot-walking) before anything is returned, so an unresolved pill throws
 * before any write. A pill already in `existing` becomes an update with its uses merged; its saved
 * label and type are kept, and a missing label is repaired (a missing type, or a dot-walked pill
 * saved as `document_id`, is re-bound when it resolves).
 *
 * @throws UnresolvedPillError for a new pill, or a saved one without a label, that does not resolve.
 */
export async function planLabelCache(
    uses: FlowPillUse[],
    sources: FlowPillSource[],
    readColumn: FlowPillColumnReader,
    options: FlowLabelCachePlanOptions = {}
): Promise<FlowLabelCachePlan> {
    const plan: FlowLabelCachePlan = { insert: [], update: [] };
    const subflowInputs = options.subflowInputs ?? [];
    for (const [name, instances] of usesByPill(uses)) {
        const existing = (options.existing ?? []).find(entry => entry.name === name);
        let binding: { label: string; type: string } | null = null;
        if (!existing?.label) {
            binding = await bindPill(name, sources, readColumn, subflowInputs);
        } else if (!existing.type || (existing.type === "document_id" && name.split(".").length > 2)) {
            try {
                binding = await bindPill(name, sources, readColumn, subflowInputs);
            } catch {
                binding = null;
            }
        }
        if (existing) {
            const merged: Record<string, string[]> = {};
            for (const [uiId, inputNames] of Object.entries(existing.usedInstances)) for (const inputName of inputNames) mergeUses(merged, uiId, inputName);
            for (const [uiId, inputNames] of Object.entries(instances)) for (const inputName of inputNames) mergeUses(merged, uiId, inputName);
            const savedType = existing.type === "document_id" ? "" : existing.type;
            plan.update.push(labelCacheEntry(
                name,
                existing.label || binding?.label || "",
                savedType || binding?.type || existing.type,
                (savedType && existing.baseType) || binding?.type || existing.type,
                merged
            ));
        } else {
            plan.insert.push(labelCacheEntry(name, binding.label, binding.type, binding.type, instances));
        }
    }
    return plan;
}

function normalizeUsedInstances(used: unknown): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    if (Array.isArray(used)) {
        for (const entry of used as unknown[]) {
            if (isRecord(entry)) mergeUses(out, stringOf(entry["uiUniqueIdentifier"]), stringOf(entry["inputName"]));
        }
    } else if (isRecord(used)) {
        for (const [uiId, names] of Object.entries(used)) {
            for (const name of Array.isArray(names) ? (names as unknown[]) : [names]) mergeUses(out, uiId, stringOf(name));
        }
    }
    return out;
}

/**
 * The flow's label cache, normalized. Reads `labelCacheAsJsonString` (a JSON
 * string: the field the ProcessFlow read actually carries), else `label_cache`, else `labelCache`
 * (so a `FlowDefinitionReadResult`, whose `labelCache` is already parsed, works too). Each entry
 * becomes `{name, label, type, baseType, usedInstances}` with `usedInstances` a map of identity to
 * input names, from either the stored map or the list form. Entries without a name are dropped;
 * unparseable JSON gives `[]`.
 */
export function readLabelCache(definition: Record<string, unknown> | FlowDefinitionReadResult): FlowLabelCacheReadEntry[] {
    const holder = definition as Record<string, unknown>;
    const raw = holder?.["labelCacheAsJsonString"] ?? holder?.["label_cache"] ?? holder?.["labelCache"];
    let entries: unknown = raw;
    if (typeof raw === "string") {
        try {
            entries = raw.trim() ? JSON.parse(raw) as unknown : [];
        } catch {
            entries = [];
        }
    }
    return records(entries)
        .map(entry => ({
            name: stringOf(entry["name"]),
            label: stringOf(entry["label"]),
            type: stringOf(entry["type"]),
            baseType: stringOf(entry["base_type"]) || stringOf(entry["baseType"]),
            usedInstances: normalizeUsedInstances(entry["usedInstances"])
        }))
        .filter(entry => entry.name.length > 0);
}

/**
 * After a patch that inserted or updated label cache entries: each must read back with the same name
 * and a non-empty label (an entry with a name and no label draws nothing on the canvas).
 *
 * @param definition A definition read after the patch (`readFlowDefinition` result or the raw definition)
 * @returns Problems; empty means verified.
 */
export function verifyLabelCacheReadback(
    definition: Record<string, unknown> | FlowDefinitionReadResult,
    expected: FlowLabelCacheEntry[]
): string[] {
    const saved = readLabelCache(definition);
    const problems: string[] = [];
    for (const entry of expected) {
        const match = saved.find(candidate => candidate.name === entry.name);
        if (!match) problems.push(`Label cache entry ${entry.name} was not saved.`);
        else if (!match.label) problems.push(`Label cache entry ${entry.name} was saved without a label.`);
    }
    return problems;
}
