import { FlowDefinitionReadResult, FlowVariableInsert, FlowVariableSpec } from "./FlowAuthoringModels";
import { newUiUniqueIdentifier } from "./FlowReadback";

/**
 * Flow variables (NSE-121): validate a caller's variable declarations, build the
 * `flowVariables.insert` entries a flowPatch carries, and check the definition read-back.
 * Everything here is pure; nothing sends a request.
 *
 * The provider can acknowledge a variable insert and still drop it, so a patch that inserts variables is only trusted after
 * {@link verifyFlowVariablesReadback} returns no problems. A patch on a flow that is not new must
 * run inside an acquired safe-edit lease (the caller's job).
 */

/** A flow variable type: the provider's `type` and its display label (`type_label`). */
export interface FlowVariableType {
    readonly type: string;
    readonly label: string;
}

function variableType(type: string, label: string): FlowVariableType {
    return Object.freeze({ type, label });
}

/**
 * The type aliases a caller may give, lower case, mapped to the provider `type` and `type_label`
 *.
 */
export const FLOW_VARIABLE_TYPES: Readonly<Record<string, FlowVariableType>> = Object.freeze({
    "string": variableType("string", "String"),
    "boolean": variableType("boolean", "True/False"),
    "true/false": variableType("boolean", "True/False"),
    "bool": variableType("boolean", "True/False"),
    "integer": variableType("integer", "Integer"),
    "int": variableType("integer", "Integer"),
    "decimal": variableType("decimal", "Decimal"),
    "float": variableType("float", "Floating Point Number"),
    "date": variableType("glide_date", "Date"),
    "glide_date": variableType("glide_date", "Date"),
    "date/time": variableType("glide_date_time", "Date/Time"),
    "datetime": variableType("glide_date_time", "Date/Time"),
    "glide_date_time": variableType("glide_date_time", "Date/Time"),
    "reference": variableType("reference", "Reference"),
    "choice": variableType("choice", "Choice"),
    "array.string": variableType("array.string", "Array.String"),
    "array.reference": variableType("array.reference", "Array.Reference"),
    "array.integer": variableType("array.integer", "Array.Integer"),
    "array.boolean": variableType("array.boolean", "Array.True/False"),
    "json": variableType("json", "JSON"),
    "html": variableType("html", "HTML")
});

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
    "name", "label", "type", "typeLabel", "order", "mandatory", "readonly", "uiUniqueIdentifier"
]);

/** The name rule: a letter or underscore, then letters, digits and underscores. */
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

/**
 * The name that would be stored for `name`: lower-cased, with every character outside `a-z`, `0-9`
 * and `_` removed. Validation refuses a name this changes.
 */
export function sanitizeFlowVariableName(name: string): string {
    return String(name).toLowerCase().replace(/[^a-z0-9_]/g, "");
}

/**
 * Check a list of variable declarations before anything is built or sent.
 *
 * Refuses: a value that is not an array of objects; any key other than `name`, `label`, `type`,
 * `typeLabel`, `order`, `mandatory`, `readonly`, `uiUniqueIdentifier`; a missing name, or one that
 * does not match `/^[A-Za-z_][A-Za-z0-9_]*$/`; a name that sanitizing would change (it is
 * not silently lower-cased); two names equal ignoring case; a blank `label`, `type` or
 * `typeLabel`; an `order` that is not a positive integer; a `mandatory` or `readonly` that is not a
 * boolean; a blank `uiUniqueIdentifier` or one containing `,` or `=` (it travels inside the
 * `key=value,` attributes string).
 *
 * @throws Error naming the first problem found
 */
export function validateFlowVariableSpecs(specs: FlowVariableSpec[]): void {
    if (!Array.isArray(specs)) {
        throw new Error("Flow variables must be an array.");
    }
    const names = new Set<string>();
    (specs as unknown[]).forEach((spec, index) => {
        const where = `Flow variable ${index + 1}`;
        if (!isRecord(spec)) {
            throw new Error(`${where} must be an object.`);
        }
        for (const key of Object.keys(spec)) {
            if (!ALLOWED_KEYS.has(key)) {
                const hint = key === "type_label" ? " (use typeLabel)" : "";
                throw new Error(`${where} field "${key}" is unsupported${hint}.`);
            }
        }
        const name = spec["name"];
        if (!nonEmptyString(name)) {
            throw new Error(`${where} requires a non-empty name.`);
        }
        if (!NAME_PATTERN.test(name)) {
            throw new Error(`${where} name "${name}" must start with a letter or underscore and contain only letters, digits and underscores.`);
        }
        if (sanitizeFlowVariableName(name) !== name) {
            throw new Error(`${where} name "${name}" would be stored as "${sanitizeFlowVariableName(name)}"; ` +
                "give the name in lower case so the stored name is the one you use.");
        }
        const key = name.toLowerCase();
        if (names.has(key)) {
            throw new Error(`Duplicate flow variable name "${name}".`);
        }
        names.add(key);
        for (const field of ["label", "type", "typeLabel"]) {
            if (spec[field] !== undefined && !nonEmptyString(spec[field])) {
                throw new Error(`${where} ${field} must be a non-empty string.`);
            }
        }
        const order = spec["order"];
        if (order !== undefined && (!Number.isInteger(order) || (order as number) < 1)) {
            throw new Error(`${where} order must be a positive integer.`);
        }
        for (const flag of ["mandatory", "readonly"]) {
            if (spec[flag] !== undefined && typeof spec[flag] !== "boolean") {
                throw new Error(`${where} ${flag} must be a boolean.`);
            }
        }
        const identity = spec["uiUniqueIdentifier"];
        if (identity !== undefined && (!nonEmptyString(identity) || /[,=]/.test(identity))) {
            throw new Error(`${where} uiUniqueIdentifier must be a non-empty string without "," or "=".`);
        }
    });
}

/** The provider type and label for a caller's `type` (default `string`); unknown types pass through lower-cased. */
export function resolveFlowVariableType(type?: string, typeLabel?: string): FlowVariableType {
    const raw = String(type || "string").trim().toLowerCase();
    const mapped = FLOW_VARIABLE_TYPES[raw];
    if (mapped) {
        return typeLabel ? variableType(mapped.type, typeLabel) : mapped;
    }
    return variableType(raw, typeLabel || (raw.charAt(0).toUpperCase() + raw.slice(1)));
}

/**
 * Build the `flowVariables.insert` entries for `specs`. Validates first with {@link validateFlowVariableSpecs}.
 *
 * Each entry has exactly ten keys, in this order: `label` (default the name), `name`, `type`,
 * `type_label`, `order` (default `existingCount` plus the 1-based position), `mandatory`,
 * `readonly`, `attributes` (`sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=<identity>,`; the
 * identity is the spec's `uiUniqueIdentifier`, else `newId()`, else a new UUID), `uiDisplayType`
 * (the type) and `uiDisplayTypeLabel` (the type label). Sends nothing.
 *
 * @throws Error when a spec is invalid or `existingCount` is not a non-negative integer
 */
export function buildFlowVariableInserts(
    specs: FlowVariableSpec[],
    options: { existingCount?: number; newId?: () => string } = {}
): FlowVariableInsert[] {
    validateFlowVariableSpecs(specs);
    const existingCount = options.existingCount ?? 0;
    if (!Number.isInteger(existingCount) || existingCount < 0) {
        throw new Error("existingCount must be a non-negative integer.");
    }
    const newId = options.newId ?? newUiUniqueIdentifier;
    return specs.map((spec, index) => {
        const resolved = resolveFlowVariableType(spec.type, spec.typeLabel);
        const identity = spec.uiUniqueIdentifier ?? newId();
        if (!nonEmptyString(identity) || /[,=]/.test(identity)) {
            throw new Error(`Flow variable ${index + 1} identity must be a non-empty string without "," or "=".`);
        }
        return {
            label: spec.label ?? spec.name,
            name: spec.name,
            type: resolved.type,
            type_label: resolved.label,
            order: spec.order ?? existingCount + index + 1,
            mandatory: Boolean(spec.mandatory),
            readonly: Boolean(spec.readonly),
            attributes: `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=${identity},`,
            uiDisplayType: resolved.type,
            uiDisplayTypeLabel: resolved.label
        };
    });
}

/** The `uiUniqueId` inside an insert's `attributes` string, or `''`. */
export function flowVariableIdentity(insert: Pick<FlowVariableInsert, "attributes">): string {
    const match = /(?:^|,)uiUniqueId=([^,]*)/.exec(insert?.attributes ?? "");
    return match ? match[1] : "";
}

/** The saved `attributes.uiUniqueId`: the read-back returns a map; a `key=value,` string is also read. */
function savedIdentity(attributes: unknown): string {
    if (isRecord(attributes)) {
        return stringOf(attributes["uiUniqueId"]);
    }
    if (typeof attributes === "string") {
        return flowVariableIdentity({ attributes });
    }
    return "";
}

/**
 * Names of `specs` that already exist on the flow, compared ignoring case. Use before a patch so
 * an existing variable is refused rather than duplicated. Pure.
 *
 * @param definition A definition read with `readFlowDefinition`
 * @returns The conflicting requested names (empty when none, or when the definition has no variables)
 */
export function existingFlowVariableConflicts(definition: FlowDefinitionReadResult, specs: FlowVariableSpec[]): string[] {
    const saved = new Set((definition?.flowVariables ?? []).map(variable => stringOf(variable?.["name"]).toLowerCase()).filter(Boolean));
    return (specs ?? []).map(spec => spec?.name).filter(name => typeof name === "string" && saved.has(name.toLowerCase()));
}

/**
 * Check that every requested variable persisted, plus an identity check.
 *
 * Verifies: the read succeeded and `flowVariables` is a list; each expected variable appears
 * exactly once by `name`; when the saved entry has a `type` or `label`, it equals the requested
 * one; when the saved entry has `attributes.uiUniqueId`, it equals the identity sent in
 * `attributes`. A clean acknowledgement does not prove the variable was saved: the provider can
 * drop it and still return SUCCESS.
 *
 * @param definition A definition read after the patch
 * @param expected The inserts that were sent
 * @returns One message per problem; empty when every variable is verified
 */
export function verifyFlowVariablesReadback(definition: FlowDefinitionReadResult, expected: FlowVariableInsert[]): string[] {
    if (!expected?.length) {
        return [];
    }
    if (!definition?.success) {
        return [`Flow variable read-back failed: ${definition?.errorMessage ?? "the definition could not be read"}.`];
    }
    const saved = definition.flowVariables;
    if (!Array.isArray(saved)) {
        return ["Flow variable read-back was not a list."];
    }
    const problems: string[] = [];
    for (const variable of expected) {
        const matches = saved.filter(entry => isRecord(entry) && stringOf(entry["name"]) === variable.name);
        if (matches.length === 0) {
            problems.push(`Flow variable "${variable.name}" was not persisted (absent from the read-back).`);
            continue;
        }
        if (matches.length > 1) {
            problems.push(`Flow variable "${variable.name}" appears ${matches.length} times in the read-back.`);
            continue;
        }
        const entry = matches[0];
        const savedType = stringOf(entry["type"]);
        if (savedType && savedType !== variable.type) {
            problems.push(`Flow variable "${variable.name}" was saved with type ${savedType}, not the requested ${variable.type}.`);
        }
        const savedLabel = stringOf(entry["label"]);
        if (savedLabel && savedLabel !== variable.label) {
            problems.push(`Flow variable "${variable.name}" was saved with label "${savedLabel}", not the requested "${variable.label}".`);
        }
        const sentIdentity = flowVariableIdentity(variable);
        const storedIdentity = savedIdentity(entry["attributes"]);
        if (sentIdentity && storedIdentity && sentIdentity !== storedIdentity) {
            problems.push(`Flow variable "${variable.name}" was saved with identity ${storedIdentity}, not the sent ${sentIdentity}.`);
        }
    }
    return problems;
}
