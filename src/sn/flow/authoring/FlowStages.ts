import { IServiceNowInstance } from "../../IServiceNowInstance";
import { TableAPIRequest } from "../../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../../policy/PolicyRefusal";
import { summarizeRequestError } from "../ProcessFlowResult";
import {
    FlowDefinitionReadResult,
    FlowStageInsert,
    FlowStageSpec,
    FlowStageState,
    FlowStageStatesInput,
    FlowStageUpdate,
    FlowStageUpdateSpec,
    exactMatchQueryProblem,
    isFlowSysId
} from "./FlowAuthoringModels";
import { leadingStepOrder, newUiUniqueIdentifier } from "./FlowReadback";

/**
 * Flow stages (NSE-122): validate stage declarations, build the `stages.insert` / `stages.update`
 * entries, check that stage placement names existing steps, verify the read-back, and resolve a
 * stage set template. Everything is pure except {@link resolveStageTemplate}, which only reads.
 *
 * Stage placement is a second patch on a flow whose steps already exist (`componentIndexes` name
 * step orders). Send it with `applyFlowPatch(patch, { style: "stages" })` inside an acquired
 * safe-edit lease: without one the instance refuses it with `does not have safe edit record`
 * (Phase 0 spike, dev528548). That lease is the caller's job.
 *
 * A stage insert never carries `system`: the instance refuses it
 * (`contains a field not in 'global_snFlowDesigner_FlowStage': 'system'`).
 */

/** A stage's default duration. */
export const DEFAULT_STAGE_DURATION = "1970-01-01 00:00:00";

/** The five states every stage is sent with, in the list form Flow Designer sends on insert. */
export const DEFAULT_STAGE_STATES: ReadonlyArray<Readonly<FlowStageState>> = Object.freeze([
    Object.freeze({ label: "Pending - has not started", name: "pending" }),
    Object.freeze({ label: "In progress", name: "in_progress" }),
    Object.freeze({ label: "Skipped", name: "skipped" }),
    Object.freeze({ label: "Completed", name: "complete" }),
    Object.freeze({ label: "Error", name: "error" })
]);

/** A stage's UUID as accepted on update. */
export const STAGE_ID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;

const INSERT_KEYS: ReadonlySet<string> = new Set(["label", "value", "order", "system", "componentIndexes", "duration", "states"]);
const UPDATE_KEYS: ReadonlySet<string> = new Set(["stageId", "label", "value", "order", "componentIndexes"]);
const UPDATE_CHANGES = ["label", "value", "order", "componentIndexes"] as const;

const STAGE_SET_TABLE = "stage_set";
const STAGE_SET_TABLE_TABLE = "stage_set_table";
const STAGE_SET_ENTRY_TABLE = "stage_set_entry";
/** How many partial matches are read to list them when a template name is ambiguous. */
const LIKE_MATCH_LIMIT = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

/** An object's `value`/`sys_id`/`name`/`display_value`, else the scalar as text. */
function stringOf(value: unknown): string {
    if (isRecord(value)) {
        const inner = value["value"] ?? value["sys_id"] ?? value["name"] ?? value["display_value"];
        return inner === undefined || inner === null ? "" : stringOf(inner);
    }
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
    return JSON.stringify(value) ?? "";
}

function isNonNegativeInteger(value: unknown): value is number {
    return Number.isInteger(value) && (value as number) >= 0;
}

/**
 * A stage's machine value derived from its label: trimmed, lower-cased, each run of characters
 * outside `a-z` and `0-9` replaced by one `_`, leading and trailing `_` removed
 *.
 */
export function stageValueFromLabel(label: string): string {
    const value = String(label).trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
    // Trim leading and trailing "_" without a regex anchored at the end (linear on long "_" runs).
    let start = 0;
    let end = value.length;
    while (start < end && value[start] === "_") start++;
    while (end > start && value[end - 1] === "_") end--;
    return value.slice(start, end);
}

/**
 * Stages as a list, whichever shape the definition uses: the ProcessFlow read returns `stages` as an object keyed by
 * stageId; a definition built in code may hold an array. Non-object entries are dropped.
 */
export function stageList(definition: Record<string, unknown>): Record<string, unknown>[] {
    const stages = isRecord(definition) ? definition["stages"] : undefined;
    const values: unknown[] = Array.isArray(stages) ? stages : isRecord(stages) ? Object.values(stages) : [];
    return values.filter(isRecord);
}

function statesProblem(states: unknown): string | undefined {
    if (Array.isArray(states)) {
        if (!states.length) return "must not be empty";
        const bad = (states as unknown[]).some(state => !isRecord(state) || !nonEmptyString(state["label"]) || !nonEmptyString(state["name"]));
        return bad ? "list entries must be {label, name} with non-empty strings" : undefined;
    }
    if (isRecord(states)) {
        const entries = Object.entries(states);
        if (!entries.length) return "must not be empty";
        return entries.some(([, label]) => !nonEmptyString(label)) ? "map values must be non-empty labels" : undefined;
    }
    return "must be a list of {label, name} or a map of name to label";
}

/**
 * The list form of a stage's states. The map form (`{name: label}`, as the read-back returns it)
 * becomes `[{label, name}]`, the default states' names first in their default order, then the
 * rest in the map's order. Returns new objects; `undefined` gives the default states.
 */
export function stageStatesList(states?: FlowStageStatesInput): FlowStageState[] {
    if (states === undefined) {
        return DEFAULT_STAGE_STATES.map(state => ({ label: state.label, name: state.name }));
    }
    if (Array.isArray(states)) {
        return states.map(state => ({ label: state.label, name: state.name }));
    }
    const known = DEFAULT_STAGE_STATES.map(state => state.name).filter(name => name in states);
    const rest = Object.keys(states).filter(name => !known.includes(name));
    return [...known, ...rest].map(name => ({ label: states[name], name }));
}

/**
 * Check stage declarations before anything is built or sent (insert side).
 *
 * Refuses: a value that is not an array of objects; any key other than `label`, `value`, `order`,
 * `system`, `componentIndexes`, `duration`, `states` (`stageId` is refused: it is allocated here,
 * and naming one belongs to an update); a missing or blank label; a blank value; an `order` that is
 * not a non-negative integer; a non-boolean `system`; `componentIndexes` that is not a list of
 * non-negative integers; a non-string `duration`; `states` that is neither a non-empty
 * `[{label, name}]` list nor a non-empty `{name: label}` map (both are accepted; the list is sent).
 *
 * @throws Error naming the first problem found
 */
export function validateStageSpecs(specs: FlowStageSpec[]): void {
    if (!Array.isArray(specs)) {
        throw new Error("Flow stages must be an array.");
    }
    (specs as unknown[]).forEach((spec, index) => {
        const where = `Stage ${index + 1}`;
        if (!isRecord(spec)) {
            throw new Error(`${where} must be an object.`);
        }
        for (const key of Object.keys(spec)) {
            if (key === "stageId") {
                throw new Error(`${where} stageId is only accepted when updating an existing stage; omit it to insert.`);
            }
            if (!INSERT_KEYS.has(key)) {
                throw new Error(`${where} field "${key}" is unsupported.`);
            }
        }
        if (!nonEmptyString(spec["label"])) {
            throw new Error(`${where} requires a non-empty label.`);
        }
        if (spec["value"] !== undefined && !nonEmptyString(spec["value"])) {
            throw new Error(`${where} value must be a non-empty string.`);
        }
        if (spec["value"] === undefined && !stageValueFromLabel(spec["label"])) {
            throw new Error(`${where} label "${spec["label"]}" gives an empty value; supply value.`);
        }
        if (spec["order"] !== undefined && !isNonNegativeInteger(spec["order"])) {
            throw new Error(`${where} order must be a non-negative integer.`);
        }
        if (spec["system"] !== undefined && typeof spec["system"] !== "boolean") {
            throw new Error(`${where} system must be a boolean.`);
        }
        checkComponentIndexes(where, spec["componentIndexes"]);
        if (spec["duration"] !== undefined && typeof spec["duration"] !== "string") {
            throw new Error(`${where} duration must be a string.`);
        }
        if (spec["states"] !== undefined) {
            const problem = statesProblem(spec["states"]);
            if (problem) throw new Error(`${where} states ${problem}.`);
        }
    });
}

function checkComponentIndexes(where: string, value: unknown): void {
    if (value === undefined) return;
    if (!Array.isArray(value) || (value as unknown[]).some(item => !isNonNegativeInteger(item))) {
        throw new Error(`${where} componentIndexes must be a list of flow-step orders (non-negative integers; 0 is before the first step).`);
    }
}

/**
 * Check stage changes. Refuses: a value that is not an array
 * of objects; any key other than `stageId`, `label`, `value`, `order`, `componentIndexes`; a
 * `stageId` that does not match `/^[0-9a-fA-F-]{32,36}$/`; an entry that changes none of `label`,
 * `value`, `order`, `componentIndexes`; a blank label or value; an `order` that is not a
 * non-negative integer; `componentIndexes` that is not a list of non-negative integers.
 *
 * @throws Error naming the first problem found
 */
export function validateStageUpdateSpecs(specs: FlowStageUpdateSpec[]): void {
    if (!Array.isArray(specs)) {
        throw new Error("Flow stage updates must be an array.");
    }
    (specs as unknown[]).forEach((spec, index) => {
        const where = `Stage update ${index + 1}`;
        if (!isRecord(spec)) {
            throw new Error(`${where} must be an object.`);
        }
        for (const key of Object.keys(spec)) {
            if (!UPDATE_KEYS.has(key)) {
                throw new Error(`${where} field "${key}" is unsupported.`);
            }
        }
        if (typeof spec["stageId"] !== "string" || !STAGE_ID_PATTERN.test(spec["stageId"])) {
            throw new Error(`${where} stageId must be the stage UUID.`);
        }
        if (!UPDATE_CHANGES.some(key => spec[key] !== undefined)) {
            throw new Error(`${where} must change label, value, order or componentIndexes.`);
        }
        if (spec["label"] !== undefined && !nonEmptyString(spec["label"])) {
            throw new Error(`${where} label must be a non-empty string.`);
        }
        if (spec["value"] !== undefined && !nonEmptyString(spec["value"])) {
            throw new Error(`${where} value must be a non-empty string.`);
        }
        if (spec["order"] !== undefined && !isNonNegativeInteger(spec["order"])) {
            throw new Error(`${where} order must be a non-negative integer.`);
        }
        checkComponentIndexes(where, spec["componentIndexes"]);
    });
}

/**
 * Build the `stages.insert` entries (without `system`). Validates first with {@link validateStageSpecs}.
 *
 * Each entry has eleven keys, in this order: `stageId` (`newId()`, else a new UUID), `label`
 * (trimmed), `value` (given, else {@link stageValueFromLabel}), `type: "standard"`, `duration`
 * (given, else `1970-01-01 00:00:00`), `ancestorArrPos: "0"`, `flow` (the flow sys_id),
 * `alwaysShow: true`, `order` (given, else the spec's position from 0), `componentIndexes` (given,
 * else `[]`) and `states` (always the list form; default {@link DEFAULT_STAGE_STATES}). Entries
 * are sorted by order (stable). A spec's `system` is never sent. Sends nothing.
 *
 * @throws Error when a spec is invalid or `flowSysId` is not a 32-character lowercase hex sys_id
 */
export function buildStageInserts(specs: FlowStageSpec[], flowSysId: string, newId: () => string = newUiUniqueIdentifier): FlowStageInsert[] {
    validateStageSpecs(specs);
    if (!isFlowSysId(flowSysId)) {
        throw new Error(`Stage inserts need the flow's sys_id (32 lowercase hex characters); got ${JSON.stringify(flowSysId)}.`);
    }
    return specs
        .map((spec, index) => ({ spec, index, order: spec.order ?? index }))
        .sort((a, b) => a.order - b.order || a.index - b.index)
        .map(({ spec, order }) => {
            const stageId = newId();
            if (!nonEmptyString(stageId)) {
                throw new Error("The stage id factory returned an empty id.");
            }
            return {
                stageId,
                label: spec.label.trim(),
                value: spec.value ?? stageValueFromLabel(spec.label),
                type: "standard",
                duration: spec.duration ?? DEFAULT_STAGE_DURATION,
                ancestorArrPos: "0",
                flow: flowSysId,
                alwaysShow: true,
                order,
                componentIndexes: [...(spec.componentIndexes ?? [])],
                states: stageStatesList(spec.states)
            };
        });
}

/**
 * Build the `stages.update` entries:
 * `stageId` plus only the fields the spec changes (`label` trimmed). Validates first with
 * {@link validateStageUpdateSpecs}. Sends nothing; send inside an acquired safe-edit lease.
 *
 * @throws Error when a spec is invalid
 */
export function buildStageUpdates(specs: FlowStageUpdateSpec[]): FlowStageUpdate[] {
    validateStageUpdateSpecs(specs);
    return specs.map(spec => {
        const update: FlowStageUpdate = { stageId: spec.stageId };
        if (spec.label !== undefined) update.label = spec.label.trim();
        if (spec.value !== undefined) update.value = spec.value;
        if (spec.order !== undefined) update.order = spec.order;
        if (spec.componentIndexes !== undefined) update.componentIndexes = [...spec.componentIndexes];
        return update;
    });
}

/** Leading orders of every saved step (actions, flow logic, subflow calls) in a definition. */
export function existingStepOrders(definition: FlowDefinitionReadResult): Set<number> {
    const orders = new Set<number>();
    for (const list of [definition?.actionInstances, definition?.flowLogicInstances, definition?.subFlowInstances]) {
        for (const step of list ?? []) {
            const order = isRecord(step) ? leadingStepOrder(step["order"]) : null;
            if (order !== null) orders.add(order);
        }
    }
    return orders;
}

/**
 * Check, before a stage patch, that every `componentIndexes` value is 0 (before the first step) or
 * the leading order of a step that exists in `definition`. This enforces the ordering rule
 * before anything is sent. Pure.
 *
 * @param definition A definition read just before the stage patch
 * @param specs The stage inserts or updates about to be sent (only `componentIndexes` is read)
 * @returns One message per problem; empty when every placement names an existing step
 */
export function verifyStagePlacementTargets(
    definition: FlowDefinitionReadResult,
    specs: Array<{ label?: string; stageId?: string; componentIndexes?: number[] }>
): string[] {
    if (!definition?.success) {
        return [`Stage placement cannot be checked: ${definition?.errorMessage ?? "the definition could not be read"}.`];
    }
    const orders = existingStepOrders(definition);
    const problems: string[] = [];
    (specs ?? []).forEach((spec, index) => {
        const name = spec?.label ? `"${spec.label}"` : spec?.stageId ?? `${index + 1}`;
        for (const value of spec?.componentIndexes ?? []) {
            if (value !== 0 && !orders.has(value)) {
                problems.push(`Stage ${name} names step order ${value}, which is not an existing step` +
                    ` (existing: ${[...orders].sort((a, b) => a - b).join(", ") || "none"}).`);
            }
        }
    });
    return problems;
}

/**
 * Check that each inserted stage was saved as sent. Stages are read from `definition.stages`, else from the raw
 * `definition.definition` with {@link stageList} (the read returns a map keyed by stageId).
 *
 * Verifies: the read succeeded; each expected stage appears exactly once by `stageId` (or
 * `stage_id`); its `label` equals the sent label; its `value`, when saved, equals the sent value;
 * its `order` equals the sent order compared as strings; its `componentIndexes` equal the sent ones
 * compared as sorted lists of strings (the read returns numbers).
 *
 * @param definition A definition read after the stage patch
 * @param expected The stage inserts that were sent
 * @returns One message per problem; empty when every stage is verified
 */
export function verifyStagesPlaced(definition: FlowDefinitionReadResult, expected: FlowStageInsert[]): string[] {
    if (!expected?.length) {
        return [];
    }
    if (!definition?.success) {
        return [`Stage read-back failed: ${definition?.errorMessage ?? "the definition could not be read"}.`];
    }
    const saved = Array.isArray(definition.stages) ? definition.stages.filter(isRecord) : stageList(definition.definition ?? {});
    if (!saved.length) {
        return [`Stage read-back returned no stages after placing ${expected.length}.`];
    }
    const problems: string[] = [];
    for (const stage of expected) {
        const matches = saved.filter(entry => (stringOf(entry["stageId"]) || stringOf(entry["stage_id"])) === stage.stageId);
        if (matches.length !== 1) {
            problems.push(`Stage "${stage.label}" (${stage.stageId}) is ${matches.length ? "present more than once" : "absent"} in the read-back.`);
            continue;
        }
        const entry = matches[0];
        if (stringOf(entry["label"]) !== stage.label) {
            problems.push(`Stage ${stage.stageId} was saved with label "${stringOf(entry["label"])}", not "${stage.label}".`);
        }
        const savedValue = stringOf(entry["value"]);
        if (savedValue && savedValue !== stage.value) {
            problems.push(`Stage ${stage.stageId} was saved with value "${savedValue}", not "${stage.value}".`);
        }
        if (stringOf(entry["order"]) !== String(stage.order)) {
            problems.push(`Stage ${stage.stageId} was saved with order ${stringOf(entry["order"]) || "(none)"}, not ${stage.order}.`);
        }
        const savedIndexes = (Array.isArray(entry["componentIndexes"]) ? (entry["componentIndexes"] as unknown[]) : []).map(stringOf).sort();
        const sentIndexes = (stage.componentIndexes ?? []).map(String).sort();
        if (JSON.stringify(savedIndexes) !== JSON.stringify(sentIndexes)) {
            problems.push(`Stage ${stage.stageId} was saved on steps [${savedIndexes.join(", ")}], not [${sentIndexes.join(", ")}].`);
        }
    }
    return problems;
}

// ================================================================
// Stage set templates (GET only)
// ================================================================

async function readRows(instance: IServiceNowInstance, table: string, query: Record<string, string>): Promise<Record<string, unknown>[]> {
    let response: IHttpResponse<unknown>;
    try {
        response = await new TableAPIRequest(instance).get<unknown>(table, query, true);
    } catch (error) {
        if (isPolicyRefusal(error)) throw error;
        throw new Error(`Reading ${table} failed: ${summarizeRequestError(error)}`);
    }
    const body = isRecord(response?.bodyObject) ? response.bodyObject : isRecord(response?.data) ? response.data : undefined;
    const rows = body?.["result"];
    if (!response || response.status !== 200 || !Array.isArray(rows)) {
        throw new Error(`Unexpected Table API reply reading ${table} (status ${response?.status ?? "unknown"}).`);
    }
    return (rows as unknown[]).filter(isRecord);
}

function distinct(values: string[]): string[] {
    return [...new Set(values.filter(Boolean))];
}

/** Find the stage set id for a name or table; exact matches first, `LIKE` only when nothing matches exactly. */
async function findStageSetId(instance: IServiceNowInstance, ident: string): Promise<string> {
    const byTable = await readRows(instance, STAGE_SET_TABLE_TABLE, {
        sysparm_query: `table=${ident}^ORset.name=${ident}`,
        sysparm_fields: "set,table",
        sysparm_limit: "2",
        sysparm_exclude_reference_link: "true"
    });
    const tableSets = distinct(byTable.map(row => stringOf(row["set"])));
    if (tableSets.length > 1) {
        throw new Error(`Stage template "${ident}" is ambiguous: it matches stage sets ${tableSets.join(", ")} in ${STAGE_SET_TABLE_TABLE}; pass a stage_set sys_id.`);
    }
    if (tableSets.length === 1) {
        return tableSets[0];
    }

    const byName = await readRows(instance, STAGE_SET_TABLE, {
        sysparm_query: `name=${ident}`,
        sysparm_fields: "sys_id,name",
        sysparm_limit: "2"
    });
    if (byName.length > 1) {
        throw new Error(`Stage template "${ident}" is ambiguous: ${byName.length} stage sets have that name ` +
            `(${byName.map(row => stringOf(row["sys_id"])).join(", ")}); pass a stage_set sys_id.`);
    }
    if (byName.length === 1) {
        return stringOf(byName[0]["sys_id"]);
    }

    const partial = await readRows(instance, STAGE_SET_TABLE, {
        sysparm_query: `nameLIKE${ident}^ORDERBYname`,
        sysparm_fields: "sys_id,name",
        sysparm_limit: String(LIKE_MATCH_LIMIT)
    });
    if (partial.length > 1) {
        const listed = partial.map(row => `${stringOf(row["name"])} (${stringOf(row["sys_id"])})`).join("; ");
        const more = partial.length >= LIKE_MATCH_LIMIT ? " and possibly more" : "";
        throw new Error(`Stage template "${ident}" matches no stage set exactly and several partially: ${listed}${more}. ` +
            "Pass the exact name or a stage_set sys_id.");
    }
    return partial.length === 1 ? stringOf(partial[0]["sys_id"]) : "";
}

function cellDisplayOrValue(cell: unknown): string {
    if (isRecord(cell)) {
        return stringOf(cell["display_value"]) || stringOf(cell["value"]);
    }
    return stringOf(cell);
}

function cellValueOrDisplay(cell: unknown): string {
    if (isRecord(cell)) {
        return stringOf(cell["value"]) || stringOf(cell["display_value"]);
    }
    return stringOf(cell);
}

/**
 * Resolve a stage set template to stage specs, with exact matching. Only reads (GET):
 *
 * 1. A 32-character hex identifier is taken as the `stage_set` sys_id; no lookup is sent.
 * 2. Otherwise: `GET /api/now/table/stage_set_table` with
 *    `sysparm_query=table=<ident>^ORset.name=<ident>`, limit 2; then `stage_set` with `name=<ident>`,
 *    limit 2; only when neither matches, `stage_set` with `nameLIKE<ident>^ORDERBYname`, limit 10.
 *    More than one set at any step is refused with the candidates listed; nothing is guessed.
 * 3. `GET /api/now/table/stage_set_entry` with `sysparm_query=set=<setId>`, `sysparm_display_value=all`.
 * 4. Each entry gives `label` from `name`, `value` from `value` (else derived from the label),
 *    `duration` from `ola` (else the default), and a sort key from `order` with non-digits
 *    stripped (`1,000` is 1000). Request Cancelled and Completed (by label, or value `complete` /
 *    `Request Cancelled`) are system stages: they come first, Request Cancelled first, then the
 *    rest by order; the returned `order` is the position from 0 and `componentIndexes` is `[]`.
 *
 * The specs are ready for {@link buildStageInserts} (`system` is informational and is never sent).
 *
 * @param instance The instance to read from
 * @param nameTableOrSysId A stage set name, a table the set is bound to, or a stage_set sys_id
 * @throws Error for a blank identifier or one containing `*`, an encoded-query metacharacter or a
 *   control character (nothing is sent); when no set or no entries are found; when the lookup is
 *   ambiguous; when a read fails. A policy refusal is rethrown unchanged.
 */
export async function resolveStageTemplate(instance: IServiceNowInstance, nameTableOrSysId: string): Promise<FlowStageSpec[]> {
    const ident = typeof nameTableOrSysId === "string" ? nameTableOrSysId.trim() : "";
    if (!ident) {
        throw new Error("Stage template identifier must not be empty.");
    }
    let setId: string;
    if (/^[0-9a-fA-F]{32}$/.test(ident)) {
        setId = ident.toLowerCase();
    } else {
        const problem = exactMatchQueryProblem(ident);
        if (problem) {
            throw new Error(`Refusing to look up stage template "${ident}": ${problem}. Pass a plain name, a table or a stage_set sys_id.`);
        }
        setId = await findStageSetId(instance, ident);
    }
    if (!setId) {
        throw new Error(`Stage template "${ident}" not found in ${STAGE_SET_TABLE} or ${STAGE_SET_TABLE_TABLE}.`);
    }
    if (!isFlowSysId(setId)) {
        throw new Error(`Stage template "${ident}" resolved to an invalid stage_set id ${JSON.stringify(setId)}.`);
    }

    const entries = await readRows(instance, STAGE_SET_ENTRY_TABLE, {
        sysparm_query: `set=${setId}`,
        sysparm_display_value: "all"
    });
    if (!entries.length) {
        throw new Error(`No stage entries found for stage template "${ident}" (${setId}).`);
    }

    const mapped = entries.map(entry => {
        const label = cellDisplayOrValue(entry["name"]);
        const value = cellDisplayOrValue(entry["value"]) || stageValueFromLabel(label);
        const duration = cellValueOrDisplay(entry["ola"]) || DEFAULT_STAGE_DURATION;
        const digits = cellValueOrDisplay(entry["order"]).replace(/[^0-9-]/g, "");
        const parsed = parseInt(digits, 10);
        const sortKey = Number.isFinite(parsed) ? parsed : 0;
        const cancelled = label === "Request Cancelled" || value === "Request Cancelled";
        const system = cancelled || label === "Completed" || value === "complete";
        return { label, value, duration, sortKey, system, cancelled };
    });
    const systemStages = mapped.filter(stage => stage.system)
        .sort((a, b) => Number(b.cancelled) - Number(a.cancelled) || a.sortKey - b.sortKey);
    const normalStages = mapped.filter(stage => !stage.system).sort((a, b) => a.sortKey - b.sortKey);

    return [...systemStages, ...normalStages].map((stage, index) => ({
        label: stage.label,
        value: stage.value,
        duration: stage.duration,
        order: index,
        system: stage.system,
        componentIndexes: []
    }));
}
