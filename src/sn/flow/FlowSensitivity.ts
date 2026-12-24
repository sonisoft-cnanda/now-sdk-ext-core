import { REDACTED, isSecretKey } from "../../util/redact";
import { inputRawValue } from "./authoring/FlowReadback";

/**
 * Which values of a flow or custom action may hold a credential, decided from the field types of the
 * definition the caller already holds (never from a second read, which can be another revision).
 */

type Rec = Record<string, unknown>;

/** Matches every password field type and label: `password`, `password2`, "Password (2 Way Encrypted)". */
const PASSWORD_TYPE = /password/i;
const TYPE_KEYS = ["type", "internalType", "internal_type", "type_label", "typeLabel", "uiDisplayType", "uiDisplayTypeLabel"];
/** A value that is exactly one data pill: a reference to a value, not the value. */
const SINGLE_PILL = /^\{\{[^{}]+\}\}$/;
/** One `field=value` of an encoded template; `^` inside a value is doubled. */
const TEMPLATE_FIELD = /(^|\^)([A-Za-z_][A-Za-z0-9_.]*)=((?:[^^]|\^\^)*)/g;

function isRecord(value: unknown): value is Rec {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function scalar(value: unknown): string {
    if (isRecord(value)) return scalar(value["value"] ?? value["name"] ?? value["display_value"]);
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value).trim() : "";
}

/** The type names and labels a saved or new field carries, at its top level and in `parameter`. */
function fieldTypeNames(field: unknown): string[] {
    if (!isRecord(field)) return [];
    const layers = [field, isRecord(field["parameter"]) ? field["parameter"] : {}];
    return layers.flatMap(layer => TYPE_KEYS.map(key => scalar(layer[key]))).filter(Boolean);
}

/**
 * Whether a value of the field `name` may be a credential. `fields` are the definitions of the field that
 * apply (for a change, the saved one and the new one); `undefined` stands for one that is not known.
 * True for a password type, a credential-like name (`isSecretKey`), or a field without any type.
 */
export function isSensitiveFlowField(name: string, ...fields: unknown[]): boolean {
    if (isSecretKey(name)) return true;
    return fields.length === 0 || fields.some(field => {
        const types = fieldTypeNames(field);
        return types.length === 0 || types.some(type => PASSWORD_TYPE.test(type));
    });
}

/**
 * Whether a field map holds a value under a credential-like field name: an encoded `template_value`
 * (`user_password=...^short_description=...`, as Create Record and Update Record save it) or the object a
 * manifest writes for one. The input's own name and type (`values`, `template_value`) do not show it. Pure.
 */
export function holdsCredentialField(value: unknown): boolean {
    if (typeof value === "string") {
        return [...value.matchAll(TEMPLATE_FIELD)].some(([, , column, item]) => isSecretKey(column) && holdsValue(item));
    }
    return isRecord(value) && Object.entries(value).some(([key, item]) =>
        (isSecretKey(key) && holdsValue(item)) || (key === "value" && holdsCredentialField(item)));
}

/**
 * The names in `outputs` whose value may be a credential, by the declared output variables of the
 * definition that ran. An output the definition does not declare is sensitive. Pure.
 */
export function sensitiveOutputNames(outputs: Record<string, unknown> | null | undefined, declared: unknown): string[] {
    const variables = Array.isArray(declared) ? (declared as unknown[]).filter(isRecord) : [];
    return Object.keys(outputs ?? {}).filter(name => {
        const matches = variables.filter(variable => scalar(variable["name"]) === name || scalar(variable["element"]) === name);
        return isSensitiveFlowField(name, ...matches);
    });
}

/**
 * A copy of a test run's `outputs` with the value of every name in `sensitive` replaced by `mask`.
 * Without `sensitive` (its absence means nothing was classified) every value is replaced. Pure.
 *
 * @param outputs `ActionTestResult.outputs` or `FlowTestOutcome.outputs`
 * @param sensitive The result's `sensitiveOutputs`
 */
export function maskSensitiveOutputs(
    outputs: Record<string, unknown> | null | undefined,
    sensitive: readonly string[] | undefined,
    mask: string = REDACTED
): Record<string, unknown> | null {
    if (!outputs) return null;
    return Object.fromEntries(Object.entries(outputs).map(([name, value]) => [name, !sensitive || sensitive.includes(name) ? mask : value]));
}

/** Result of {@link maskSensitiveDefinition}. */
export interface MaskedFlowDefinition {
    /** A copy; the given definition is not modified. */
    definition: Record<string, unknown>;
    /** What was masked, for example `action 3 input "pin"`. Names only, never values. */
    masked: string[];
}

/** Whether there is something to mask: not empty, and not merely a reference to another value. */
function holdsValue(value: unknown): boolean {
    return value !== undefined && value !== null && value !== "" && !(typeof value === "string" && SINGLE_PILL.test(value.trim()));
}

/**
 * A copy of a ProcessFlow definition in which every value {@link isSensitiveFlowField} says may be a
 * credential is replaced by `mask`: trigger, action, flow logic and subflow step inputs, assigned flow
 * variables and subflow outputs (typed by their declaration when the assignment has no type), and subflow
 * input and output defaults. In a `template_value` (`field=value^...`) only credential-named fields are.
 *
 * Kept: empty values, a value that is exactly one data pill, a trigger's untyped `table` and `condition`,
 * and a logic block's untyped `condition`, `condition_name` and `label`. Text inside other values
 * (scripts, URLs, descriptions, comments) is not searched. Pure.
 *
 * @param variableRows `sys_hub_flow_variable` rows, when the definition carries no `flowVariables`
 */
export function maskSensitiveDefinition(definition: Record<string, unknown>, mask: string = REDACTED, variableRows: Rec[] = []): MaskedFlowDefinition {
    const copy = structuredClone(definition);
    const masked: string[] = [];
    const list = (holder: Rec, ...keys: string[]): Rec[] =>
        keys.flatMap(key => (Array.isArray(holder[key]) ? (holder[key] as unknown[]).filter(isRecord) : []));
    const declaredIn = (rows: Rec[]) => (name: string): Rec | undefined =>
        rows.find(row => scalar(row["element"]) === name) ?? rows.find(row => scalar(row["name"]) === name);

    const maskInputs = (holder: Rec, key: string, where: string, plain: readonly string[] = [], declared?: (name: string) => Rec | undefined): void => {
        const inputs = holder[key];
        if (isRecord(inputs)) {
            // A name -> value map carries no types at all.
            for (const [name, value] of Object.entries(inputs)) {
                const field = declared?.(name);
                const raw = isRecord(value) ? inputRawValue(value) : value;
                if (!holdsValue(raw) || (plain.includes(name) && !field) || !isSensitiveFlowField(name, field)) continue;
                inputs[name] = mask;
                masked.push(`${where} "${name}"`);
            }
            return;
        }
        for (const input of list(holder, key)) {
            const name = scalar(input["name"]) || scalar(input["label"]);
            const raw = inputRawValue(input);
            if (!holdsValue(raw)) continue;
            const typed = fieldTypeNames(input).length > 0;
            const field = typed ? input : declared?.(name);
            if (!typed && !field && plain.includes(name)) continue;
            if (isSensitiveFlowField(name, field)) {
                input["value"] = mask;
                input["displayValue"] = mask;
                masked.push(`${where} "${name}"`);
            } else if (typeof raw === "string" && fieldTypeNames(input).includes("template_value")) {
                let hit = false;
                const safe = raw.replace(TEMPLATE_FIELD, (match: string, lead: string, column: string, value: string) => {
                    if (!isSecretKey(column) || !holdsValue(value)) return match;
                    hit = true;
                    masked.push(`${where} "${name}" field "${column}"`);
                    return `${lead}${column}=${mask}`;
                });
                if (hit) {
                    input["value"] = safe;
                    input["displayValue"] = safe;
                }
            }
        }
    };
    const at = (step: Rec): string => scalar(step["order"]) || "?";

    const variables = declaredIn([...list(copy, "flowVariables"), ...variableRows]);
    const outputs = declaredIn(list(copy, "outputs", "flowOutputs"));
    for (const trigger of list(copy, "triggerInstances")) maskInputs(trigger, "inputs", "trigger input", ["table", "condition"]);
    for (const step of list(copy, "actionInstances", "actions")) maskInputs(step, "inputs", `action ${at(step)} input`);
    for (const step of list(copy, "subFlowInstances", "subflows")) maskInputs(step, "inputs", `subflow step ${at(step)} input`);
    for (const step of list(copy, "flowLogicInstances", "flowLogics")) {
        maskInputs(step, "inputs", `logic ${at(step)} input`, ["condition", "condition_name", "label"], name => variables(name) ?? outputs(name));
        maskInputs(step, "flowVariables", `logic ${at(step)} variable`, [], variables);
        maskInputs(step, "outputsToAssign", `logic ${at(step)} output`, [], outputs);
    }
    for (const [kind, ...keys] of [["input", "inputs", "flowInputs"], ["output", "outputs", "flowOutputs"]]) {
        for (const field of list(copy, ...keys)) {
            const name = scalar(field["name"]) || scalar(field["element"]);
            if (!isSensitiveFlowField(name, field)) continue;
            let hit = false;
            for (const key of ["defaultValue", "default_value"]) {
                if (!holdsValue(field[key])) continue;
                field[key] = mask;
                hit = true;
            }
            if (hit) masked.push(`subflow ${kind} "${name}" default`);
        }
    }
    return { definition: copy, masked };
}
