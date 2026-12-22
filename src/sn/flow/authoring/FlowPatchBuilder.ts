import { toGraphQLInputObject, toGraphQLLiteral } from "../../../util/GraphQLLiteral";
import {
    FlowInsertedIdentity,
    FlowPatch,
    FlowPatchDocumentStyle,
    FlowPatchInsertedIdentities,
    isFlowSysId
} from "./FlowAuthoringModels";

/**
 * Pure construction of Flow Designer's `snFlowDesigner.flow(flowPatch: ...)` mutation document,
 * and pure extraction of the identities a patch acknowledgement reports.
 *
 * Nothing here sends a request; `FlowAuthoringManager.applyFlowPatch` sends the document.
 */

// ================================================================
// Errors
// ================================================================

/**
 * Why a patch was not sent or not applied.
 * - `invalid_patch`: the patch failed validation; nothing was sent.
 * - `lease_required`: no edit lease was given; nothing was sent.
 * - `lease_mismatch`: the lease is for a different flow than `patch.flowId`; nothing was sent.
 * - `lease_missing`: the instance refused the patch because the user does not hold the flow's
 *   safe-edit record (`... does not have safe edit record for flow with ID ...`). Nothing was saved.
 */
export type FlowPatchErrorCode = "invalid_patch" | "lease_required" | "lease_mismatch" | "lease_missing";

/**
 * Thrown for a patch that is refused before or by the instance for a reason the caller must act on
 * (see {@link FlowPatchErrorCode}). Test for it with {@link isFlowPatchError}, not `instanceof`:
 * two copies of this package can coexist in a consumer's `node_modules`.
 */
export class FlowPatchError extends Error {
    /** What went wrong; stable, for programmatic handling. */
    public readonly code: FlowPatchErrorCode;
    /** The flow the patch targeted, when known. */
    public readonly flowSysId?: string;
    /** The instance's error texts, for `lease_missing`. */
    public readonly messages: string[];

    public constructor(code: FlowPatchErrorCode, message: string, flowSysId?: string, messages: string[] = []) {
        super(message);
        this.name = "FlowPatchError";
        this.code = code;
        this.flowSysId = flowSysId;
        this.messages = messages;
    }
}

const FLOW_PATCH_ERROR_CODES: readonly string[] = ["invalid_patch", "lease_required", "lease_mismatch", "lease_missing"];

/** True for a {@link FlowPatchError} from any copy of this package (duck-typed on `name` and `code`). */
export function isFlowPatchError(error: unknown): error is FlowPatchError {
    if (!(error instanceof Error) || error.name !== "FlowPatchError") {
        return false;
    }
    const code: unknown = (error as unknown as Record<string, unknown>)["code"];
    return typeof code === "string" && FLOW_PATCH_ERROR_CODES.includes(code);
}

/** The text by which the instance reports a patch sent without the safe-edit lease (HTTP 200, `errors[]`). */
export const FLOW_LEASE_MISSING_MARKER = "does not have safe edit record";

// ================================================================
// Section metadata
// ================================================================

type SectionName = Exclude<keyof FlowPatch, "flowId">;

const SECTION_NAMES: readonly SectionName[] = [
    "triggerInstances", "inputs", "outputs", "actions", "flowLogics", "subflows", "flowVariables", "labelCache", "stages"
];

/** Flow patch mutation order, with `stages` appended. */
const CREATE_ORDER: readonly SectionName[] = SECTION_NAMES;

/** Flow update mutation order: flowVariables precedes flowLogics. */
const UPDATE_ORDER: readonly SectionName[] = [
    "triggerInstances", "inputs", "outputs", "actions", "flowVariables", "flowLogics", "subflows", "labelCache", "stages"
];

/** Which list kinds each section accepts. */
const SECTION_LISTS: Readonly<Record<SectionName, readonly ("insert" | "update" | "delete")[]>> = {
    triggerInstances: ["insert", "update"],
    inputs: ["insert", "update", "delete"],
    outputs: ["insert", "update", "delete"],
    actions: ["insert", "update", "delete"],
    flowLogics: ["insert", "update", "delete"],
    subflows: ["insert", "update", "delete"],
    flowVariables: ["insert"],
    labelCache: ["insert", "update"],
    stages: ["insert", "update"]
};

/** Sections whose entries are flow steps (unique `uiUniqueIdentifier`, string `order`). */
const STEP_SECTIONS: ReadonlySet<SectionName> = new Set<SectionName>(["actions", "flowLogics", "subflows"]);

/**
 * Key order of each insert, as the editor builds it. Listed keys are written first in this order, any
 * other keys after them in their own order; `undefined` values are omitted.
 */
const INSERT_KEY_ORDER: Readonly<Partial<Record<SectionName, readonly string[]>>> = {
    triggerInstances: ["flowSysId", "name", "type", "triggerType", "triggerDefinitionId", "publishedVersion", "metadata", "inputs"],
    actions: ["actionTypeSysId", "flowSysId", "generationSource", "type", "order", "parent", "uiUniqueIdentifier", "parentUiId", "metadata", "inputs"],
    flowLogics: ["order", "uiUniqueIdentifier", "parent", "parentUiId", "connectedTo", "metadata", "flowSysId", "generationSource",
        "definitionId", "type", "inputs", "outputsToAssign", "flowVariables", "flowLogicDefinition"],
    subflows: ["subflowSysId", "flowSysId", "generationSource", "type", "order", "parent", "uiUniqueIdentifier", "parentUiId",
        "comment", "inputs", "waitForCompletion"],
    flowVariables: ["label", "name", "type", "type_label", "order", "mandatory", "readonly", "attributes", "uiDisplayType", "uiDisplayTypeLabel"],
    // label cache entry construction
    labelCache: ["name", "usedInstances", "label", "type", "base_type"],
    // without `system`
    stages: ["stageId", "label", "value", "type", "duration", "ancestorArrPos", "flow", "alwaysShow", "order", "componentIndexes", "states"]
};

const STEP_INSERTS = "inserts { sysId uiUniqueIdentifier }";

// ================================================================
// Helpers
// ================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(message: string, flowSysId?: string): FlowPatchError {
    return new FlowPatchError("invalid_patch", `Invalid flow patch: ${message}.`, flowSysId);
}

function nonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

/** Copy `entry` with `order` keys first; omit undefined values. */
function orderKeys(entry: Record<string, unknown>, order: readonly string[] | undefined): Record<string, unknown> {
    if (!order) {
        return entry;
    }
    const out: Record<string, unknown> = {};
    for (const key of order) {
        if (entry[key] !== undefined) out[key] = entry[key];
    }
    for (const [key, value] of Object.entries(entry)) {
        if (!(key in out) && value !== undefined) out[key] = value;
    }
    return out;
}

/** Copy of an insert as it is sent: canonical key order, section-specific drops. */
function normalizeInsert(section: SectionName, entry: Record<string, unknown>): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...entry };
    if (section === "stages") {
        // The instance refuses `system` on a stage (spike, dev528548): never send it.
        delete copy["system"];
    }
    if (section === "triggerInstances" && !copy["publishedVersion"]) {
        delete copy["publishedVersion"];
    }
    if (section === "flowLogics" && Array.isArray(copy["flowVariables"]) && (copy["flowVariables"] as unknown[]).length === 0) {
        delete copy["flowVariables"];
    }
    return orderKeys(copy, INSERT_KEY_ORDER[section]);
}

function normalizeUpdate(section: SectionName, entry: Record<string, unknown>): Record<string, unknown> {
    if (section !== "stages" || !("system" in entry)) {
        return entry;
    }
    const copy: Record<string, unknown> = { ...entry };
    delete copy["system"];
    return copy;
}

interface PreparedSection {
    insert: Record<string, unknown>[];
    update: Record<string, unknown>[];
    delete: string[];
}

function listOf(section: SectionName, kind: string, value: unknown, flowId: string): unknown[] {
    if (value === undefined || value === null) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw invalid(`${section}.${kind} must be an array`, flowId);
    }
    return value as unknown[];
}

function validateInsert(section: SectionName, entry: unknown, index: number, flowId: string): Record<string, unknown> {
    const where = `${section}.insert[${index}]`;
    if (!isRecord(entry)) {
        throw invalid(`${where} must be an object`, flowId);
    }
    if (entry["flowSysId"] !== undefined && entry["flowSysId"] !== flowId) {
        throw invalid(`${where}.flowSysId must equal flowId ${flowId}`, flowId);
    }
    if (section === "stages" && entry["flow"] !== undefined && entry["flow"] !== flowId) {
        throw invalid(`${where}.flow must equal flowId ${flowId}`, flowId);
    }
    if (STEP_SECTIONS.has(section)) {
        if (!nonEmptyString(entry["uiUniqueIdentifier"])) {
            throw invalid(`${where} needs a non-empty uiUniqueIdentifier`, flowId);
        }
        if (!nonEmptyString(entry["order"])) {
            throw invalid(`${where}.order must be a non-empty string (the instance rejects a number)`, flowId);
        }
    }
    if (section === "stages" && !nonEmptyString(entry["stageId"])) {
        throw invalid(`${where} needs a non-empty stageId`, flowId);
    }
    if (section === "labelCache" && !nonEmptyString(entry["name"])) {
        throw invalid(`${where} needs a non-empty name`, flowId);
    }
    return entry;
}

function validateUpdate(section: SectionName, entry: unknown, index: number, flowId: string): Record<string, unknown> {
    const where = `${section}.update[${index}]`;
    if (!isRecord(entry)) {
        throw invalid(`${where} must be an object`, flowId);
    }
    if (entry["flowSysId"] !== undefined && entry["flowSysId"] !== flowId) {
        throw invalid(`${where}.flowSysId must equal flowId ${flowId}`, flowId);
    }
    if (STEP_SECTIONS.has(section)) {
        if (!nonEmptyString(entry["uiUniqueIdentifier"])) {
            throw invalid(`${where} needs a non-empty uiUniqueIdentifier`, flowId);
        }
        if (entry["order"] !== undefined && !nonEmptyString(entry["order"])) {
            throw invalid(`${where}.order must be a non-empty string (the instance rejects a number)`, flowId);
        }
    }
    if ((section === "triggerInstances" || section === "subflows") && !nonEmptyString(entry["id"])) {
        throw invalid(`${where} needs the saved entry's id`, flowId);
    }
    if (section === "stages" && !nonEmptyString(entry["stageId"])) {
        throw invalid(`${where} needs a non-empty stageId`, flowId);
    }
    if (section === "labelCache" && !nonEmptyString(entry["name"])) {
        throw invalid(`${where} needs a non-empty name`, flowId);
    }
    return entry;
}

function prepareSection(section: SectionName, value: unknown, flowId: string): PreparedSection | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (!isRecord(value)) {
        throw invalid(`${section} must be an object with insert, update or delete lists`, flowId);
    }
    const allowed = SECTION_LISTS[section];
    for (const key of Object.keys(value)) {
        if (!(allowed as readonly string[]).includes(key)) {
            throw invalid(`${section} does not accept "${key}" (allowed: ${allowed.join(", ")})`, flowId);
        }
    }
    const inserts = listOf(section, "insert", value["insert"], flowId)
        .map((entry, index) => normalizeInsert(section, validateInsert(section, entry, index, flowId)));
    const updates = listOf(section, "update", value["update"], flowId)
        .map((entry, index) => normalizeUpdate(section, validateUpdate(section, entry, index, flowId)));
    const deletes = listOf(section, "delete", value["delete"], flowId).map((entry, index) => {
        if (!nonEmptyString(entry)) {
            throw invalid(`${section}.delete[${index}] must be a non-empty string id`, flowId);
        }
        return entry;
    });
    if (inserts.length === 0 && updates.length === 0 && deletes.length === 0) {
        return undefined;
    }
    return { insert: inserts, update: updates, delete: deletes };
}

/** Validate the patch and return its non-empty sections. Throws `FlowPatchError('invalid_patch')`. */
function preparePatch(patch: FlowPatch): Map<SectionName, PreparedSection> {
    if (!isRecord(patch)) {
        throw invalid("the patch must be an object");
    }
    const flowId: unknown = patch.flowId;
    if (!isFlowSysId(flowId)) {
        throw invalid("flowId must be a 32-character lowercase hex sys_id");
    }
    for (const key of Object.keys(patch)) {
        if (key !== "flowId" && !(SECTION_NAMES as readonly string[]).includes(key)) {
            throw invalid(`unknown section "${key}"`, flowId);
        }
    }
    const sections = new Map<SectionName, PreparedSection>();
    for (const name of SECTION_NAMES) {
        const prepared = prepareSection(name, (patch as unknown as Record<string, unknown>)[name], flowId);
        if (prepared) sections.set(name, prepared);
    }
    if (sections.size === 0) {
        throw invalid("it has no section with an insert, update or delete", flowId);
    }
    return sections;
}

function renderSection(name: SectionName, section: PreparedSection): string {
    const parts: string[] = [];
    if (section.insert.length) parts.push(`insert: [${section.insert.map(entry => toGraphQLInputObject(entry)).join(", ")}]`);
    if (section.update.length) parts.push(`update: [${section.update.map(entry => toGraphQLInputObject(entry)).join(", ")}]`);
    if (section.delete.length) parts.push(`delete: [${section.delete.map(id => toGraphQLLiteral(id)).join(", ")}]`);
    return `${name}: {${parts.join(", ")}}`;
}

/** Selection for the `create` style: what each present section can report back. */
function createSelections(sections: Map<SectionName, PreparedSection>): string[] {
    const selections: string[] = [];
    for (const name of CREATE_ORDER) {
        const section = sections.get(name);
        if (!section) continue;
        const hasInserts = section.insert.length > 0;
        const hasUpdates = section.update.length > 0;
        const parts: string[] = [];
        switch (name) {
            case "triggerInstances":
                if (hasInserts) parts.push("inserts { sysId }");
                if (hasInserts || hasUpdates) parts.push("updates");
                break;
            case "inputs":
            case "outputs":
            case "actions":
            case "subflows":
                if (hasInserts) parts.push(STEP_INSERTS);
                if (hasUpdates) parts.push("updates");
                break;
            case "flowLogics":
            case "flowVariables":
                if (hasInserts) parts.push(STEP_INSERTS);
                break;
            case "stages":
                if (hasInserts) parts.push("inserts { sysId }");
                break;
            default:
                break;
        }
        if (parts.length) selections.push(`${name} { ${parts.join(" ")} }`);
    }
    return selections.length ? selections : ["id"];
}

/** Selection of the flow update mutation, plus trigger inserts. */
function updateSelections(sections: Map<SectionName, PreparedSection>): string[] {
    const has = (name: SectionName, kind: keyof PreparedSection): boolean => (sections.get(name)?.[kind].length ?? 0) > 0;
    const selections: string[] = [];
    selections.push(has("triggerInstances", "insert") ? "triggerInstances { inserts { sysId } updates }" : "triggerInstances { updates }");
    selections.push(has("actions", "insert") ? `actions { ${STEP_INSERTS} updates }` : "actions { updates }");
    if (has("flowLogics", "insert")) selections.push(`flowLogics { ${STEP_INSERTS} }`);
    if (has("subflows", "insert")) selections.push(`subflows { ${STEP_INSERTS} updates }`);
    else if (has("subflows", "update")) selections.push("subflows { updates }");
    if (has("flowVariables", "insert")) selections.push(`flowVariables { ${STEP_INSERTS} }`);
    if (has("inputs", "insert") || has("inputs", "update")) selections.push(`inputs { ${STEP_INSERTS} updates }`);
    if (has("outputs", "insert") || has("outputs", "update")) selections.push(`outputs { ${STEP_INSERTS} updates }`);
    selections.push("stages { inserts { sysId } }");
    return selections;
}

// ================================================================
// Public API
// ================================================================

/**
 * Build the `snFlowDesigner.flow(flowPatch: ...)` mutation document for a patch. Pure; sends nothing.
 *
 * The document is one line, values inlined with `toGraphQLInputObject`:
 * `mutation { global { snFlowDesigner { flow(flowPatch: {flowId: "<id>", <sections>}) { <selections> } } } }`.
 * Within a section the lists are written `insert`, `update`, `delete`; empty lists and sections are
 * omitted. Section order and selection set follow `options.style` (see {@link FlowPatchDocumentStyle});
 * for the same input the output equals the editor's matching mutation byte for byte, except that a
 * stage entry never carries `system` (the instance rejects it, so it is dropped here).
 *
 * Inserts are written with their keys in a fixed order (unlisted keys after them); a trigger insert
 * without `publishedVersion` and a logic insert with an empty `flowVariables` omit that key.
 *
 * Verifies before building, and throws `FlowPatchError` with code `invalid_patch` when: `flowId` is
 * not a 32-character lowercase hex sys_id; a section or list name is unknown or not supported by the
 * section; an insert's `flowSysId` (or a stage's `flow`) differs from `flowId`; a step insert
 * (actions, flowLogics, subflows) lacks a non-empty `uiUniqueIdentifier` or a non-empty string
 * `order`; a step update lacks `uiUniqueIdentifier` or has a non-string `order`; a trigger or
 * subflow update lacks `id`; a stage lacks `stageId`; a label cache entry lacks `name`; a delete
 * entry is not a non-empty string; the patch has no section with content; or style `stages` is
 * given a section other than `stages`.
 */
export function buildFlowPatchDocument(patch: FlowPatch, options: { style?: FlowPatchDocumentStyle } = {}): string {
    const style: FlowPatchDocumentStyle = options.style ?? "create";
    if (style !== "create" && style !== "update" && style !== "stages") {
        throw invalid(`unknown document style "${String(style)}"`);
    }
    const sections = preparePatch(patch);
    const flowId = patch.flowId;
    if (style === "stages" && (sections.size !== 1 || !sections.has("stages"))) {
        throw invalid("style 'stages' sends only the stages section", flowId);
    }

    const order = style === "update" ? UPDATE_ORDER : CREATE_ORDER;
    const rendered = [`flowId: ${toGraphQLLiteral(flowId)}`];
    for (const name of order) {
        const section = sections.get(name);
        if (section) rendered.push(renderSection(name, section));
    }
    const selections = style === "stages"
        ? ["id", "stages { inserts { sysId } }"]
        : style === "update" ? updateSelections(sections) : createSelections(sections);
    return `mutation { global { snFlowDesigner { flow(flowPatch: {${rendered.join(", ")}}) { ${selections.join(" ")} } } } }`;
}

/** An `inserted` value with every section present and empty. */
export function emptyInsertedIdentities(): FlowPatchInsertedIdentities {
    return {
        triggerInstances: [], actions: [], flowLogics: [], subflows: [],
        flowVariables: [], inputs: [], outputs: [], stages: []
    };
}

const IDENTITY_SECTIONS: readonly (keyof FlowPatchInsertedIdentities)[] = [
    "triggerInstances", "actions", "flowLogics", "subflows", "flowVariables", "inputs", "outputs", "stages"
];

function identityOf(entry: unknown): FlowInsertedIdentity | undefined {
    if (!isRecord(entry)) {
        return undefined;
    }
    const sysId = [entry["sysId"], entry["sys_id"], entry["id"]].find(nonEmptyString);
    if (!sysId) {
        return undefined;
    }
    const identity: FlowInsertedIdentity = { sysId };
    if (nonEmptyString(entry["uiUniqueIdentifier"])) identity.uiUniqueIdentifier = entry["uiUniqueIdentifier"];
    return identity;
}

/**
 * The identities a flowPatch acknowledgement reports, per section (`<section>.inserts[]`). Pure.
 *
 * Reads `data.global.snFlowDesigner.flow` when present; otherwise walks the whole response
 * and takes the first `<section>: {inserts: [...]}` found for each section. An entry's id is
 * its `sysId` (else `sys_id`, else `id`); entries without one are skipped. Accepts the body as an
 * object or JSON text.
 */
export function extractInsertedIdentities(response: unknown): FlowPatchInsertedIdentities {
    let body: unknown = response;
    if (typeof body === "string") {
        try {
            body = JSON.parse(body) as unknown;
        } catch {
            return emptyInsertedIdentities();
        }
    }
    const data = isRecord(body) ? body["data"] : undefined;
    const global = isRecord(data) ? data["global"] : undefined;
    const designer = isRecord(global) ? global["snFlowDesigner"] : undefined;
    const flow = isRecord(designer) ? designer["flow"] : undefined;
    const root: unknown = isRecord(flow) ? flow : body;

    const result = emptyInsertedIdentities();
    const found = new Set<string>();
    const seen = new Set<unknown>();
    const stack: unknown[] = [root];
    while (stack.length > 0) {
        const current = stack.shift();
        if (current === null || typeof current !== "object" || seen.has(current)) continue;
        seen.add(current);
        if (Array.isArray(current)) {
            stack.unshift(...(current as unknown[]));
            continue;
        }
        const record = current as Record<string, unknown>;
        for (const section of IDENTITY_SECTIONS) {
            const value = record[section];
            if (found.has(section) || !isRecord(value) || !Array.isArray(value["inserts"])) continue;
            found.add(section);
            for (const entry of value["inserts"] as unknown[]) {
                const identity = identityOf(entry);
                if (identity) result[section].push(identity);
            }
        }
        stack.unshift(...Object.values(record));
    }
    return result;
}
