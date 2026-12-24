import { ServiceNowInstance } from "../../ServiceNowInstance";
import { ProcessFlowRequest } from "../../../comm/http/ProcessFlowRequest";
import { TableAPIRequest } from "../../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../../policy/PolicyRefusal";
import {
    httpStatusFromRequestError,
    readProcessFlowError,
    readProcessFlowResult,
    summarizeRequestError
} from "../ProcessFlowResult";
import {
    FlowActionDefinitionResult,
    FlowActionInputSchemaEntry,
    FlowActionInputValue,
    FlowActionInsert,
    FlowActionInsertArgs,
    FlowActionTypeCandidate,
    FlowValueEnvelope,
    ResolvedActionType,
    exactMatchQueryProblem,
    isFlowSysId,
    isFlowTransactionScope
} from "./FlowAuthoringModels";
import { flowDesignParameter } from "./FlowDesignParameter";
import { newUiUniqueIdentifier } from "./FlowReadback";

/**
 * Action steps: resolve an action type, read its input schema, and turn a few supplied values into
 * the `actions.insert` entry a flowPatch carries. The builders are pure; only {@link resolveActionType}
 * and {@link readActionDefinition} send requests, and both are reads (GET).
 *
 * The insert built here is accepted by the instance for Log and the global Update Record unchanged
 * (Phase 0 spike); after the patch, verify it with `verifyInsertedIdentities` and `verifyStepReadback`.
 */

const ACTION_TYPE_TABLE = "sys_hub_action_type_definition";
const ACTION_TYPE_FIELDS = "sys_id,name,f_name,fName,internal_name,sys_scope,active,published,latest_snapshot";
/** At most 20 name matches are read. */
const ACTION_TYPE_NAME_LIMIT = 20;
const ANY_CASE_SYS_ID = /^[0-9a-fA-F]{32}$/;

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

/** A Table API cell's display value (display_value=all), else its raw value. */
function displayOf(value: unknown): string {
    if (isRecord(value) && typeof value["display_value"] === "string" && value["display_value"]) {
        return value["display_value"];
    }
    return stringValue(value);
}

function kindOf(value: unknown): string {
    return Array.isArray(value) ? "array" : typeof value;
}

/** The first non-empty of `name`, `f_name`, `fName`, `display_name`, `displayName`. */
function actionTypeName(row: Record<string, unknown>): string {
    for (const key of ["name", "f_name", "fName", "display_name", "displayName"]) {
        const value = stringValue(row[key]);
        if (value) return value;
    }
    return "";
}

function isFalse(value: unknown): boolean {
    return value === false || stringValue(value) === "false";
}

// ================================================================
// Resolve and read (GET only)
// ================================================================

/**
 * Resolve an action type by display name or sys_id to one published `sys_hub_action_type_definition` row.
 *
 * - A name sends `GET /api/now/table/sys_hub_action_type_definition` with
 *   `sysparm_query=name=<name>^ORf_name=<name>^active=true`, `sysparm_limit=20`, `sysparm_display_value=all`
 *   and the fields `sys_id,name,f_name,fName,internal_name,sys_scope,active,published,latest_snapshot`,
 *   then keeps the rows whose name equals `<name>` case-insensitively.
 * - A 32-character hex value sends the same read with `sysparm_query=sys_id=<id>`:
 *   the id is not trusted, the row must exist and pass the same checks.
 *
 * Verifies: exactly one match (none: `Published action type not found`; several: `candidates` lists each
 * one and nothing is guessed, because display names are not unique), and the match is not `active=false`
 * or `published=false`. The result's `sysId` is what a draft step carries; `latestSnapshot` is what a
 * published flow binds to.
 *
 * @throws Error for a blank name or one containing `*`, an encoded-query metacharacter or a control
 *   character (nothing is sent), or the policy refusal unchanged.
 */
export async function resolveActionType(instance: ServiceNowInstance, nameOrSysId: string): Promise<ResolvedActionType> {
    const requested = typeof nameOrSysId === "string" ? nameOrSysId.trim() : "";
    const bySysId = ANY_CASE_SYS_ID.test(requested);
    if (!bySysId) {
        const problem = exactMatchQueryProblem(nameOrSysId);
        if (problem) {
            throw new Error(`Refusing to look up an action type by name: ${problem}.`);
        }
    }
    const sysId = bySysId ? requested.toLowerCase() : "";
    const query = bySysId ? `sys_id=${sysId}` : `name=${requested}^ORf_name=${requested}^active=true`;

    let response: IHttpResponse<unknown>;
    try {
        response = await new TableAPIRequest(instance).get<unknown>(ACTION_TYPE_TABLE, {
            sysparm_query: query,
            sysparm_limit: String(bySysId ? 2 : ACTION_TYPE_NAME_LIMIT),
            sysparm_display_value: "all",
            sysparm_fields: ACTION_TYPE_FIELDS,
            sysparm_exclude_reference_link: "true"
        }, true);
    } catch (error) {
        if (isPolicyRefusal(error)) throw error;
        const failure: ResolvedActionType = {
            success: false,
            errorMessage: `Reading action type ${requested} failed: ${summarizeRequestError(error)}`
        };
        const httpStatus = httpStatusFromRequestError(error);
        if (httpStatus !== undefined) failure.httpStatus = httpStatus;
        return failure;
    }

    const body = isRecord(response?.bodyObject) ? response.bodyObject : isRecord(response?.data) ? response.data : undefined;
    const rows = body?.["result"];
    if (!response || response.status !== 200 || !Array.isArray(rows)) {
        return { success: false, errorMessage: `Unexpected Table API reply reading ${ACTION_TYPE_TABLE} (status ${response?.status ?? "unknown"}).` };
    }
    const records = (rows as unknown[]).filter(isRecord);
    const matches = bySysId
        ? records.filter(row => stringValue(row["sys_id"]).toLowerCase() === sysId)
        : records.filter(row => actionTypeName(row).toLowerCase() === requested.toLowerCase());

    if (matches.length === 0) {
        return {
            success: false,
            errorMessage: bySysId ? `Action type not found: ${sysId}` : `Published action type not found: ${requested}`
        };
    }
    if (matches.length > 1) {
        const candidates: FlowActionTypeCandidate[] = matches.map(row => ({
            sysId: stringValue(row["sys_id"]),
            internalName: stringValue(row["internal_name"]),
            scope: displayOf(row["sys_scope"])
        }));
        const listed = candidates.map(candidate => {
            const detail = [candidate.internalName, candidate.scope && `scope ${candidate.scope}`].filter(Boolean).join(", ");
            return `${candidate.sysId}${detail ? ` (${detail})` : ""}`;
        });
        return {
            success: false,
            candidates,
            errorMessage: `Action type is ambiguous: ${requested} names ${matches.length} action types. ` +
                `Give one of these sys_ids instead: ${listed.join("; ")}.`
        };
    }

    const row = matches[0];
    if (isFalse(row["active"]) || isFalse(row["published"])) {
        return { success: false, errorMessage: `Action type is not published: ${requested}` };
    }
    const resolvedId = stringValue(row["sys_id"]);
    if (!isFlowSysId(resolvedId)) {
        return { success: false, errorMessage: `Action type ${requested} has no valid sys_id in the Table API reply.` };
    }
    return {
        success: true,
        sysId: resolvedId,
        name: actionTypeName(row),
        internalName: stringValue(row["internal_name"]),
        scope: stringValue(row["sys_scope"]),
        latestSnapshot: stringValue(row["latest_snapshot"])
    };
}

/** Deep walk for arrays under `inputs`, `inputSchema`, `parameters`, `fields`. */
function walkSchemaFields(definition: Record<string, unknown>): Record<string, unknown>[] {
    const found: Record<string, unknown>[] = [];
    const seen = new Set<unknown>();
    const visit = (value: unknown): void => {
        if (value === null || typeof value !== "object" || seen.has(value)) return;
        seen.add(value);
        if (Array.isArray(value)) {
            for (const item of value as unknown[]) visit(item);
            return;
        }
        const record = value as Record<string, unknown>;
        for (const key of ["inputs", "inputSchema", "parameters", "fields"]) {
            const list = record[key];
            if (Array.isArray(list)) found.push(...(list as unknown[]).filter(isRecord));
        }
        for (const child of Object.values(record)) visit(child);
    };
    visit(definition);
    return found;
}

/**
 * The input schema of an action definition, in order: the top-level `inputs` array when present,
 * else a deep walk (arrays under `inputs`, `inputSchema`, `parameters` or `fields`). Each entry's
 * name is its `name`, `key`, `element` or `parameter`; later duplicates of a name are dropped. Every
 * entry keeps all its keys, with `name` and `type` (default `string`) normalized and `default` set from
 * `default`, else `defaultValue`. Pure.
 */
export function actionInputSchema(definition: Record<string, unknown>): FlowActionInputSchemaEntry[] {
    const topLevel = definition["inputs"];
    const fields = Array.isArray(topLevel) ? (topLevel as unknown[]).filter(isRecord) : walkSchemaFields(definition);
    const entries: FlowActionInputSchemaEntry[] = [];
    const seen = new Set<string>();
    for (const field of fields) {
        const name = stringValue(field["name"] || field["key"] || field["element"] || field["parameter"]);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        entries.push({
            ...field,
            name,
            type: stringValue(field["type"] || field["inputType"] || field["valueType"] || "string") || "string",
            default: field["default"] ?? field["defaultValue"]
        });
    }
    return entries;
}

/**
 * Read an action type's definition and input schema.
 *
 * Sends `GET /api/now/processflow/action/action_types/<actionTypeSysId>?sysparm_transaction_scope=<scope>`.
 * The definition is `result`. Verifies that the envelope reports no error and that the schema
 * ({@link actionInputSchema}) is not empty (`Action type <id> returned no input schema`).
 *
 * @param scope The transaction scope of the flow the step goes into: `global` or an application sys_id.
 * @throws Error for an invalid sys_id or scope (nothing is sent), or the policy refusal unchanged.
 */
export async function readActionDefinition(
    instance: ServiceNowInstance,
    actionTypeSysId: string,
    scope: string
): Promise<FlowActionDefinitionResult> {
    if (!isFlowSysId(actionTypeSysId)) {
        throw new Error("Action type sys_id must be a 32-character lowercase hex sys_id.");
    }
    if (!isFlowTransactionScope(scope)) {
        throw new Error("Action definition scope must be 'global' or a 32-character lowercase hex sys_scope sys_id, not a display name.");
    }

    let response: IHttpResponse<unknown>;
    try {
        response = await new ProcessFlowRequest(instance).get<unknown>(
            "action/action_types/{action_type_sys_id}",
            { action_type_sys_id: actionTypeSysId },
            { sysparm_transaction_scope: scope },
            true
        );
    } catch (error) {
        if (isPolicyRefusal(error)) throw error;
        const failure: FlowActionDefinitionResult = {
            success: false,
            errorMessage: `Reading action type ${actionTypeSysId} failed: ${summarizeRequestError(error)}`
        };
        const httpStatus = httpStatusFromRequestError(error);
        if (httpStatus !== undefined) failure.httpStatus = httpStatus;
        return failure;
    }

    const result = readProcessFlowResult(response);
    const apiError = readProcessFlowError(result);
    if (apiError) {
        return { success: false, errorMessage: `ProcessFlow API rejected the read of action type ${actionTypeSysId}: ${apiError.errorMessage}` };
    }
    const definition = isRecord(result) ? result : undefined;
    if (!definition) {
        return { success: false, errorMessage: `The ProcessFlow read of action type ${actionTypeSysId} returned no definition.` };
    }
    const schema = actionInputSchema(definition);
    if (schema.length === 0) {
        return { success: false, definition, errorMessage: `Action type ${actionTypeSysId} returned no input schema` };
    }
    const outputs = Array.isArray(definition["outputs"]) ? (definition["outputs"] as unknown[]).filter(isRecord) : [];
    return {
        success: true,
        name: stringValue(definition["name"]) || stringValue(definition["displayName"]),
        schema,
        outputs,
        metadata: definition["metadata"],
        definition
    };
}

// ================================================================
// Input values (pure)
// ================================================================

/**
 * Encode a `template_value` input (field assignments such as Create Record's `values`).
 *
 * A string is taken as an encoded query and returned unchanged; `null`/`undefined` are returned as is.
 * A flat object becomes `key=value` pairs joined by `^`, with any `^` inside a value doubled and
 * `null`/`undefined` values written as empty. Pure.
 *
 * @throws Error for an empty object, a key that is empty or contains `=` or `^`, a nested value, or any
 *   other type (number, boolean, array).
 */
export function encodeTemplateValue(raw: unknown, actionType: string, fieldName: string): string | null | undefined {
    if (raw === null) return null;
    if (raw === undefined) return undefined;
    if (typeof raw === "string") return raw;
    if (isRecord(raw)) {
        const entries = Object.entries(raw);
        if (entries.length === 0) {
            throw new Error(`Action ${actionType} input "${fieldName}" (template_value) object must contain at least one field; ` +
                `supply an encoded-query string (e.g. "field=value^other=value") or a non-empty flat key-value object`);
        }
        return entries.map(([key, value]) => {
            if (!key || key.includes("=") || key.includes("^")) {
                throw new Error(`Action ${actionType} input "${fieldName}" (template_value) has invalid field name "${key}"`);
            }
            if (value !== null && value !== undefined && typeof value === "object") {
                throw new Error(`Action ${actionType} input "${fieldName}" (template_value) field "${key}" must be a scalar value, got ${kindOf(value)}`);
            }
            const encoded = value === null || value === undefined ? "" : stringValue(value).replace(/\^/g, "^^");
            return `${key}=${encoded}`;
        }).join("^");
    }
    throw new Error(`Action ${actionType} input "${fieldName}" (template_value) must be an encoded-query string ` +
        `(e.g. "field=value^other=value") or a flat key-value object; got ${kindOf(raw)}`);
}

function fieldType(field: { type?: unknown; parameter?: unknown }): string {
    const parameterType = isRecord(field?.parameter) ? field.parameter["type"] : undefined;
    return stringValue(parameterType || field?.type).toLowerCase();
}

/**
 * An input value as the text the patch carries: `String(value)`, except that a boolean-typed input
 * (`parameter.type`, else `type`) turns `true`/`false` (any case) into `1`/`0`, as the instance stores
 * them. Pure.
 */
export function textInput(value: unknown, field: { type?: unknown; parameter?: unknown }): string {
    const text = stringValue(value);
    if (fieldType(field) === "boolean") {
        const lower = text.toLowerCase();
        if (lower === "true") return "1";
        if (lower === "false") return "0";
    }
    return text;
}

function normalizeInputValue(supplied: unknown, field: FlowActionInputSchemaEntry, actionType: string): string | null | undefined {
    if (fieldType(field) === "template_value") {
        return encodeTemplateValue(supplied, actionType, field.name);
    }
    if (supplied === null) return null;
    if (supplied === undefined) return undefined;
    if (typeof supplied === "object") {
        throw new Error(`Action ${actionType} input "${field.name}" must be a scalar value, got ${kindOf(supplied)}`);
    }
    return textInput(supplied, field);
}

/**
 * The `parameter` block of an action input: the schema entry narrowed by `flowDesignParameter`
 * (allow-listed keys only, `attributes` as a string). When the entry has a nested `parameter`, that
 * block wins and the flat keys only fill what it leaves undefined or empty. Pure.
 */
export function actionInputParameter(field: Record<string, unknown>): Record<string, unknown> {
    if (field?.["parameter"] === undefined) return flowDesignParameter(field);
    const parameter = flowDesignParameter(field["parameter"]);
    const flat = flowDesignParameter(field);
    for (const [key, value] of Object.entries(flat)) {
        if (value === undefined || value === "") continue;
        if (parameter[key] === undefined || parameter[key] === "") parameter[key] = value;
    }
    return parameter;
}

function envelope(value: string): FlowValueEnvelope {
    return { schemaless: false, schemalessValue: "", value };
}

/**
 * Build an action step's `inputs`: one entry per declared input, in schema order, whether supplied or not.
 *
 * Each entry has exactly the keys `id, name, children, displayField, scriptActive, parameter, value,
 * displayValue` (`global_snFlowDesigner_ActionInstanceValue` accepts only these). The value is the
 * supplied value, else the schema default; `""` counts as supplied. A `template_value` input takes an
 * encoded-query string or a flat object ({@link encodeTemplateValue}); other inputs take scalars only
 * ({@link textInput}). `displayValue.value` is the entry's string `displayValue`/`display_value`, else
 * the value. `parameter` is {@link actionInputParameter}. Pure; nothing is sent.
 *
 * @param actionType The action type's name or id, for messages
 * @param supplied Input values by name; a plain object (`undefined` means none)
 * @param schema The declared inputs, from {@link readActionDefinition}
 * @throws Error for a supplied name the schema does not declare (`Unsupported input`), a schema entry
 *   without `id` or `name`, a `parameter` that is not a plain object, a missing value on a mandatory or
 *   required input (`Missing required input`), or a value of the wrong shape.
 */
export function buildTypedInputs(
    actionType: string,
    supplied: Record<string, unknown> | undefined,
    schema: FlowActionInputSchemaEntry[]
): FlowActionInputValue[] {
    const values = supplied ?? {};
    if (!isRecord(values)) {
        throw new Error(`Inputs for action ${actionType} must be a plain object keyed by input name.`);
    }
    if (!Array.isArray(schema)) {
        throw new Error(`Action ${actionType} has no input schema.`);
    }
    const allowed = new Set(schema.map(field => (isRecord(field) ? field.name : undefined)).filter(Boolean));
    for (const key of Object.keys(values)) {
        if (!allowed.has(key)) throw new Error(`Unsupported input "${key}" for action ${actionType}`);
    }
    return schema.map(field => {
        if (!isRecord(field) || !field.id || !field.name || typeof field.id !== "string" || typeof field.name !== "string") {
            const name = isRecord(field) && typeof field.name === "string" && field.name ? field.name : "unknown";
            throw new Error(`Action ${actionType} returned an incomplete input schema; refusing to invent input metadata for "${name}"`);
        }
        if (field.parameter !== undefined && !isRecord(field.parameter)) {
            throw new Error(`Action ${actionType} input "${field.name}" has a malformed parameter block; refusing to change it`);
        }
        const raw = Object.prototype.hasOwnProperty.call(values, field.name) ? values[field.name] : field.default;
        const normalized = normalizeInputValue(raw, field, actionType);
        const parameter = field.parameter ?? {};
        if ((normalized === undefined || normalized === null)
            && (field.mandatory === true || field["required"] === true || parameter["mandatory"] === true || parameter["required"] === true)) {
            throw new Error(`Missing required input "${field.name}" for action ${actionType}`);
        }
        const value = normalized ?? "";
        const declaredDisplay = field["displayValue"] ?? field["display_value"];
        const displayValue = typeof declaredDisplay === "string" ? declaredDisplay : value;
        return {
            id: field.id,
            name: field.name,
            children: Array.isArray(field["children"]) ? (field["children"] as unknown[]) : [],
            displayField: stringValue(field["displayField"] || field["display_field"] || ""),
            scriptActive: false,
            parameter: actionInputParameter(field),
            value: envelope(value),
            displayValue: envelope(displayValue)
        };
    });
}

// ================================================================
// The insert (pure)
// ================================================================

/** The metadata as JSON text: an object stringified, a JSON string re-stringified, anything else `{}`. */
function metadataString(metadata: unknown): string {
    if (!metadata) return "{}";
    if (typeof metadata === "object") return JSON.stringify(metadata) ?? "{}";
    if (typeof metadata === "string") {
        try {
            return JSON.stringify(JSON.parse(metadata) as unknown) ?? "{}";
        } catch {
            return "{}";
        }
    }
    return "{}";
}

/** A step order as the patch carries it: a positive integer, or a string of digits, as a string. */
function orderString(order: unknown): string {
    if (typeof order === "number" && Number.isSafeInteger(order) && order >= 1) return String(order);
    if (typeof order === "string" && /^[1-9]\d*$/.test(order)) return order;
    throw new Error(`Action step order must be a positive integer or a string of digits; got ${JSON.stringify(order) ?? kindOf(order)}.`);
}

/**
 * Build one `actions.insert` entry: the ten keys `actionTypeSysId, flowSysId, generationSource, type,
 * order, parent, uiUniqueIdentifier, parentUiId, metadata, inputs`, in that order. `order` is a string,
 * `parent` equals `parentUiId`, `generationSource` is `""`, `type` is `action`, and `metadata` is the
 * definition's metadata re-stringified (`"{}"` when absent). Pure; nothing is sent.
 *
 * Order uniqueness across the flow's actions, logic blocks and subflow steps, and that a parent is a
 * logic block that can contain steps, are the caller's to check: they need the rest of the flow.
 *
 * @param options.idFactory Makes the `uiUniqueIdentifier` when `args.uiUniqueIdentifier` is not given;
 *   default `crypto.randomUUID()`.
 * @throws Error for an invalid flow or action type sys_id, an invalid order, a blank identity or
 *   non-string parent, or `inputs` that is not an array.
 */
export function buildActionInsert(args: FlowActionInsertArgs, options: { idFactory?: () => string } = {}): FlowActionInsert {
    if (!isRecord(args)) {
        throw new Error("Action insert arguments are required.");
    }
    if (!isFlowSysId(args.flowSysId)) {
        throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
    }
    if (!isFlowSysId(args.actionTypeSysId)) {
        throw new Error("Action type sys_id must be a 32-character lowercase hex sys_id.");
    }
    const order = orderString(args.order);
    const parent = args.parentUiId ?? "";
    if (typeof parent !== "string") {
        throw new Error("Action step parentUiId must be a string (the enclosing logic block's uiUniqueIdentifier, or '').");
    }
    const uiUniqueIdentifier = args.uiUniqueIdentifier ?? (options.idFactory ?? newUiUniqueIdentifier)();
    if (typeof uiUniqueIdentifier !== "string" || uiUniqueIdentifier.trim().length === 0) {
        throw new Error("Action step uiUniqueIdentifier must be a non-blank string.");
    }
    if (!Array.isArray(args.inputs)) {
        throw new Error("Action step inputs must be an array built by buildTypedInputs.");
    }
    return {
        actionTypeSysId: args.actionTypeSysId,
        flowSysId: args.flowSysId,
        generationSource: "",
        type: "action",
        order,
        parent,
        uiUniqueIdentifier,
        parentUiId: parent,
        metadata: metadataString(args.metadata),
        inputs: args.inputs
    };
}
