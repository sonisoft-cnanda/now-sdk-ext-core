import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { FlowDefinitionReadResult, FlowPatchResult } from "./FlowAuthoringModels";
import { FLOW_DESIGN_PARAMETER_FIELDS } from "./FlowDesignParameter";

/**
 * Pure checks that compare what a flowPatch asked for with what the instance acknowledged and
 * what the flow definition reads back. Each returns a list of problems (empty means verified)
 * rather than throwing, so a caller can aggregate them. Nothing here sends a request.
 *
 * Read-back is mandatory after a patch: the provider can acknowledge an insert and drop it
 * (observed for flow variables).
 */

/** The kind of flow step a check is about. */
export type FlowStepKind = "action" | "logic" | "subflow";

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An object's `value`/`sys_id`/`name`/`display_value`, else the scalar as text. */
function stringOf(value: unknown): string {
    if (isRecord(value)) {
        const inner = value["value"] ?? value["sys_id"] ?? value["name"] ?? value["display_value"];
        return inner === undefined || inner === null ? "" : stringOf(inner);
    }
    if (value === undefined || value === null) {
        return "";
    }
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
        return String(value);
    }
    return JSON.stringify(value) ?? "";
}

function firstId(record: Record<string, unknown>, keys: readonly string[]): string {
    for (const key of keys) {
        const value = stringOf(record[key]);
        if (value) return value;
    }
    return "";
}

function uiIdOf(step: Record<string, unknown>): string {
    return stringOf(step["uiUniqueIdentifier"]) || stringOf(step["ui_unique_identifier"]);
}

function savedSteps(definition: FlowDefinitionReadResult, kind: FlowStepKind): Record<string, unknown>[] | undefined {
    if (kind === "action") return definition.actionInstances;
    if (kind === "subflow") return definition.subFlowInstances;
    return definition.flowLogicInstances;
}

function insertedSection(kind: FlowStepKind): "actions" | "subflows" | "flowLogics" {
    if (kind === "action") return "actions";
    if (kind === "subflow") return "subflows";
    return "flowLogics";
}

function quote(value: unknown): string {
    const text = JSON.stringify(value) ?? "undefined";
    return text.length > 120 ? `${text.substring(0, 120)}…` : text;
}

/**
 * The raw value of a step or trigger input, saved or requested: `input.value.value`, else
 * `input.value`, else `input.displayValue.value`, else `input.displayValue`, else `null`
 *. The read side unwraps the
 * `{schemaless, schemalessValue, value}` envelope; the write side sends it, so compare this.
 */
export function inputRawValue(input: unknown): unknown {
    if (!isRecord(input)) {
        return null;
    }
    const value = input["value"];
    const displayValue = input["displayValue"];
    const pick = (candidate: unknown): unknown => (isRecord(candidate) ? candidate["value"] : undefined);
    return pick(value) ?? value ?? pick(displayValue) ?? displayValue ?? null;
}

/**
 * The leading step order of a saved or requested order: `3` for `"3"`, `2` for the nested
 * `"2➛1"`. `null` when the order is empty or any part is not digits.
 */
export function leadingStepOrder(order: unknown): number | null {
    const raw = (order === undefined || order === null ? "" : stringOf(order)).trim();
    if (!raw) {
        return null;
    }
    const parts = raw.split("➛");
    if (parts.some(part => !/^\d+$/.test(part))) {
        return null;
    }
    const leading = Number(parts[0]);
    return Number.isSafeInteger(leading) ? leading : null;
}

/** A new client-side step identity (`crypto.randomUUID()`), as Flow Designer generates them. */
export function newUiUniqueIdentifier(): string {
    return randomUUID();
}

/**
 * Check that each requested step was acknowledged once and saved once under its
 * `uiUniqueIdentifier`, and that the saved step's id (`sysId`, `sys_id` or `id`) equals the
 * acknowledged `sysId`.
 *
 * @param result The patch result whose `inserted` lists are checked (`actions`, `flowLogics` or `subflows` by `kind`)
 * @param definition A definition read after the patch
 * @param expected The step inserts that were sent
 * @param kind Which step list to compare
 * @returns One message per problem; empty when every step is verified
 */
export function verifyInsertedIdentities(
    result: FlowPatchResult,
    definition: FlowDefinitionReadResult,
    expected: Array<{ uiUniqueIdentifier: string }>,
    kind: FlowStepKind
): string[] {
    if (!expected.length) {
        return [];
    }
    const problems: string[] = [];
    const inserted = result?.inserted?.[insertedSection(kind)] ?? [];
    const saved = definition?.success ? savedSteps(definition, kind) : undefined;
    if (!saved) {
        return [`The ${kind} steps could not be verified: the flow definition was not read back.`];
    }
    for (const step of expected) {
        const uiId = step.uiUniqueIdentifier;
        const acknowledged = inserted.filter(entry => entry.uiUniqueIdentifier === uiId);
        const persisted = saved.filter(entry => uiIdOf(entry) === uiId);
        if (acknowledged.length !== 1) {
            problems.push(`${kind} ${uiId}: acknowledged ${acknowledged.length} times by the patch, expected once.`);
        }
        if (persisted.length !== 1) {
            problems.push(`${kind} ${uiId}: saved ${persisted.length} times in the definition, expected once.`);
        }
        if (acknowledged.length === 1 && persisted.length === 1) {
            const savedId = firstId(persisted[0], ["sysId", "sys_id", "id"]);
            if (savedId !== acknowledged[0].sysId) {
                problems.push(`${kind} ${uiId}: saved id ${savedId || "(none)"} differs from the acknowledged sysId ${acknowledged[0].sysId}.`);
            }
        }
    }
    return problems;
}

/** Every requested member equals the saved one; extra saved members are allowed. */
function requestedContentMatches(actual: unknown, expected: unknown): boolean {
    if (Array.isArray(expected)) {
        return Array.isArray(actual) && actual.length === expected.length
            && expected.every((value: unknown, index) => requestedContentMatches((actual as unknown[])[index], value));
    }
    if (isRecord(expected)) {
        return isRecord(actual) && Object.entries(expected).every(([key, value]) => requestedContentMatches(actual[key], value));
    }
    return isDeepStrictEqual(actual, expected);
}

/** `parameter.attributes` as a sorted `key=value` set: the read side returns a map and may reorder it. */
function comparableAttributes(attributes: unknown): unknown {
    if (isRecord(attributes)) {
        return Object.entries(attributes).map(([key, value]) => `${key}=${stringOf(value)}`).sort().join(",");
    }
    if (typeof attributes === "string") {
        return attributes.split(",").filter(Boolean).sort().join(",");
    }
    return attributes;
}

/**
 * The parameter narrowed to {@link FLOW_DESIGN_PARAMETER_FIELDS} (the keys
 * that can be sent, so only they are compared), null members dropped, `attributes` as a sorted set.
 */
function comparableParameter(parameter: unknown, dropId: boolean): unknown {
    if (!isRecord(parameter)) {
        return parameter;
    }
    const copy: Record<string, unknown> = {};
    for (const key of FLOW_DESIGN_PARAMETER_FIELDS) {
        const value = parameter[key];
        if (value !== null && value !== undefined) copy[key] = value;
    }
    if ("attributes" in copy) copy["attributes"] = comparableAttributes(copy["attributes"]);
    if (dropId) delete copy["id"];
    return copy;
}

function inputList(step: Record<string, unknown>): Record<string, unknown>[] {
    const list = step["inputs"] ?? step["inputValues"];
    return Array.isArray(list) ? (list as unknown[]).filter(isRecord) : [];
}

function scalarField(step: Record<string, unknown>, key: string): unknown {
    switch (key) {
        case "actionTypeSysId": {
            const actionType = step["actionType"];
            return step["actionTypeSysId"] || step["action_type_sys_id"]
                || (isRecord(actionType) ? actionType["sys_id"] || actionType["sysId"] : undefined);
        }
        case "parentUiId":
            return step["parentUiId"] ?? step["parent"] ?? step["parentUiUniqueIdentifier"] ?? step["parent_ui_id"];
        default:
            return step[key];
    }
}

const COMPARED_FIELDS = ["order", "parent", "parentUiId", "connectedTo", "definitionId", "actionTypeSysId", "subflowSysId"] as const;

/**
 * Check that each requested step reads back as requested:
 *
 * - the step is saved exactly once under its `uiUniqueIdentifier` and has an id;
 * - `order`, `parent`, `parentUiId` (saved as `parentUiId`, `parent`, `parentUiUniqueIdentifier`
 *   or `parent_ui_id`), `connectedTo`, `definitionId`, `actionTypeSysId` and `subflowSysId`, when
 *   requested, equal the saved values as strings;
 * - a requested `flowVariables` list (Set Flow Variables) is contained in the saved one;
 * - each requested input is saved once by name with the same raw value ({@link inputRawValue}),
 *   the same envelope when the saved value is still an envelope, and the same other members.
 *   `parameter` is compared only on the keys in `FLOW_DESIGN_PARAMETER_FIELDS` (what can be sent);
 *   `parameter.attributes` is compared as a sorted `key=value` set, null members of `parameter`
 *   are ignored, and for subflow steps `parameter.id` is ignored (the saved one names the subflow's
 *   snapshot). `displayValue` is not compared: the read side derives display labels.
 *
 * @param options.changedInputs Per step `uiUniqueIdentifier`, the input names the caller actually
 *   set; other inputs of that step are not compared (the instance may default them differently).
 * @returns One message per problem; empty when every step is verified
 */
export function verifyStepReadback(
    definition: FlowDefinitionReadResult,
    expected: Array<Record<string, unknown>>,
    kind: FlowStepKind,
    options: { changedInputs?: Map<string, Set<string>> } = {}
): string[] {
    if (!expected.length) {
        return [];
    }
    const saved = definition?.success ? savedSteps(definition, kind) : undefined;
    if (!saved) {
        return [`The ${kind} steps could not be verified: the flow definition was not read back.`];
    }
    const problems: string[] = [];
    for (const step of expected) {
        const uiId = stringOf(step["uiUniqueIdentifier"]);
        const matches = saved.filter(entry => uiIdOf(entry) === uiId);
        if (matches.length !== 1) {
            problems.push(`${kind} ${uiId}: saved ${matches.length} times in the definition, expected once.`);
            continue;
        }
        const actual = matches[0];
        if (!firstId(actual, ["sysId", "id", "sys_id"])) {
            problems.push(`${kind} ${uiId}: the saved step has no id.`);
        }
        for (const key of COMPARED_FIELDS) {
            if (step[key] === undefined) continue;
            const savedValue = stringOf(scalarField(actual, key));
            const requested = stringOf(step[key]);
            if (savedValue !== requested) {
                problems.push(`${kind} ${uiId}: ${key} is ${quote(savedValue)}, requested ${quote(requested)}.`);
            }
        }
        if (step["flowVariables"] !== undefined && !requestedContentMatches(actual["flowVariables"], step["flowVariables"])) {
            problems.push(`${kind} ${uiId}: flow variable assignments differ from the request.`);
        }
        const requestedInputs = options.changedInputs?.get(uiId);
        const inputs = Array.isArray(step["inputs"]) ? (step["inputs"] as unknown[]).filter(isRecord) : [];
        for (const input of inputs) {
            const name = stringOf(input["name"]);
            if (requestedInputs && !requestedInputs.has(name)) continue;
            const found = inputList(actual).filter(entry => entry["name"] === input["name"]);
            if (found.length !== 1) {
                problems.push(`${kind} ${uiId}: input ${name} saved ${found.length} times, expected once.`);
                continue;
            }
            const savedInput = found[0];
            const savedRaw = inputRawValue(savedInput);
            const requestedRaw = inputRawValue(input);
            if (!isDeepStrictEqual(savedRaw, requestedRaw)) {
                problems.push(`${kind} ${uiId}: input ${name} is ${quote(savedRaw)}, requested ${quote(requestedRaw)}.`);
                continue;
            }
            const savedValue = savedInput["value"];
            if (isRecord(savedValue) && "schemaless" in savedValue && !requestedContentMatches(savedValue, input["value"])) {
                problems.push(`${kind} ${uiId}: input ${name} value envelope differs from the request.`);
                continue;
            }
            const metadata: Record<string, unknown> = { ...input };
            delete metadata["value"];
            delete metadata["displayValue"];
            const comparable: Record<string, unknown> = { ...savedInput };
            if (metadata["parameter"] !== undefined) {
                metadata["parameter"] = comparableParameter(metadata["parameter"], kind === "subflow");
                comparable["parameter"] = comparableParameter(comparable["parameter"], kind === "subflow");
            }
            if (!requestedContentMatches(comparable, metadata)) {
                problems.push(`${kind} ${uiId}: input ${name} metadata differs from the request.`);
            }
        }
    }
    return problems;
}

// ================================================================
// NSE-127: read-back tolerances for an update of an existing flow
// ================================================================
//
// Each helper below implements exactly one difference that a read-back after an update is allowed to
// show. They are pure, return copies, and never
// widen beyond the one field they name.

function cloneJson<T>(value: T): T {
    return value === undefined || value === null ? value : JSON.parse(JSON.stringify(value)) as T;
}

/**
 * The inputs of a step or trigger sorted by `name`: the instance hands a changed step's inputs back in
 * another order. Non-object entries are
 * dropped; the entries themselves are not copied or changed.
 */
export function sortInputsByName(inputs: unknown): Record<string, unknown>[] {
    const list = Array.isArray(inputs) ? (inputs as unknown[]).filter(isRecord) : [];
    return [...list].sort((a, b) => stringOf(a["name"]).localeCompare(stringOf(b["name"])));
}

/**
 * A copy of an input with its value and display value blanked: an envelope's
 * `value` member becomes `null`, a bare `value` / `displayValue` becomes `null`. Used for the inputs a
 * patch changed, whose new value is checked separately against the request by raw value; the read side
 * derives display labels (`info` reads back as `Info`), so a changed input's display value is never compared.
 */
export function maskInputValues(input: Record<string, unknown>): Record<string, unknown> {
    const copy = cloneJson(input);
    for (const field of ["value", "displayValue"]) {
        const current = copy[field];
        if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, "value")) current["value"] = null;
        else if (Object.prototype.hasOwnProperty.call(copy, field)) copy[field] = null;
    }
    return copy;
}

/**
 * A copy of an input whose `parameter.attributes` is a sorted `key=value` set: the read side returns the
 * attributes as a map (and may reorder it) while the patch sends a comma-joined string. Only
 * `parameter.attributes` is rewritten; a different key or value still compares different.
 */
export function withComparableAttributes(input: Record<string, unknown>): Record<string, unknown> {
    const parameter = input["parameter"];
    if (!isRecord(parameter) || !("attributes" in parameter)) {
        return input;
    }
    return { ...input, parameter: { ...parameter, attributes: comparableAttributes(parameter["attributes"]) } };
}

/**
 * A copy of a changed trigger input without an empty `parameter.type_label`: live table
 * saves materialize an absent `type_label` as `''`. Only that one
 * field, and only when it is exactly `''`, is dropped.
 */
export function dropBlankTypeLabel(input: Record<string, unknown>): Record<string, unknown> {
    const parameter = input["parameter"];
    if (!isRecord(parameter) || parameter["type_label"] !== "") {
        return input;
    }
    const copy: Record<string, unknown> = { ...parameter };
    delete copy["type_label"];
    return { ...input, parameter: copy };
}

function parsedMetadata(metadata: unknown): unknown {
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

/**
 * Trigger metadata (object or JSON text) with every `predicates` member removed at any depth: when a trigger's condition changes, the instance re-derives
 * `query_parse.predicates`, and everything else in the metadata must stay identical. Empty or absent
 * metadata reads as `{}`; unparseable text is returned as it is.
 */
export function stripPredicateMetadata(metadata: unknown): unknown {
    const strip = (value: unknown): unknown => {
        if (Array.isArray(value)) return (value as unknown[]).map(strip);
        if (!isRecord(value)) return value;
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) {
            if (key !== "predicates") out[key] = strip(item);
        }
        return out;
    };
    return strip(parsedMetadata(metadata));
}

/**
 * Action step metadata (object or JSON text) without its top-level `query_parse`: a changed
 * `conditions` input changes the predicates the instance parses from it.
 * Empty or absent metadata reads as `{}`; unparseable text is returned as it is.
 */
export function withoutQueryParse(metadata: unknown): unknown {
    const parsed = parsedMetadata(metadata);
    if (!isRecord(parsed)) {
        return parsed;
    }
    const copy: Record<string, unknown> = { ...parsed };
    delete copy["query_parse"];
    return copy;
}
