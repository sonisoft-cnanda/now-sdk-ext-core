import { gunzipSync } from "node:zlib";
import { ServiceNowInstance } from "../ServiceNowInstance";
import { SessionManager } from "../../comm/http/SessionManager";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { READ_ONLY } from "../../policy/PolicyTypes";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { isFlowSysId } from "./authoring/FlowAuthoringModels";

const FLOW_TABLE = "sys_hub_flow";
const FLOW_FIELDS = "sys_id,name,type,status,active,version,master_snapshot,latest_snapshot";
const TRIGGER_TABLES = ["sys_hub_trigger_instance_v2", "sys_hub_trigger_instance"] as const;
const TRIGGER_FIELDS = "sys_id,trigger_type,trigger_inputs";
const TRIGGER_LIMIT = 5;
const REGISTRATION_TABLE = "sys_flow_record_trigger";
const REGISTRATION_FIELDS = "sys_id,table,condition,active,on_insert,on_update,on_delete";
const REGISTRATION_LIMIT = 100;
const WFA_FLUENT_BASE_URI = "/api/now/wfa_fluent";
const ACTIVATE_PATH = "/activate_flows";
const IDE_PLUGINS = ["ServiceNow IDE Platform", "ServiceNow IDE Runtime Services"] as const;
/** Upper bound for a gzip+base64 value and for its decompressed JSON. */
const MAX_ENCODED_LENGTH = 4 * 1024 * 1024;
const MAX_DECODED_LENGTH = 8 * 1024 * 1024;
const TABLE_NAME_PATTERN = /^[a-z0-9_]{1,80}$/;

/**
 * One named check. `ok` false means the check proves something is wrong.
 * `informational` checks cannot prove anything about this flow (or could not be read)
 * and never make an overall result's `ok` false.
 */
export interface FlowCheck {
    name: string;
    ok: boolean;
    informational?: boolean;
    detail: string;
}

/** The flow's trigger instance as stored, with its decoded `trigger_inputs`. */
export interface StoredFlowTrigger {
    /** sys_id of the trigger instance row. */
    sysId: string;
    /** The table the row was read from (v2 first, v1 as fallback). */
    sourceTable: "sys_hub_trigger_instance_v2" | "sys_hub_trigger_instance";
    /** `trigger_type`, for example `record_create`, `scheduled`, `service_catalog`. */
    type: string;
    /** The `table` input; null when absent or empty (non-record triggers). */
    table: string | null;
    /** The `condition` input; empty string when absent or empty. */
    condition: string;
    runFlowIn?: string;
    runOnExtended?: string;
    runWhenUserSetting?: string;
    triggerStrategy?: string;
    /** Every decoded input as name to string value; empty when `trigger_inputs` could not be decoded. */
    inputs: Record<string, string>;
    /** False when `trigger_inputs` was present but could not be decoded into an input list. */
    inputsDecoded: boolean;
}

/** Result of {@link FlowHealth.getStatus}. */
export interface FlowStatusResult {
    flow: { sysId: string; name: string; type: string; triggerType?: string; table?: string };
    /** Conjunction of every non-informational check. */
    ok: boolean;
    checks: FlowCheck[];
}

/** Result of {@link FlowHealth.checkPublishReadiness}. */
export interface FlowPublishReadiness {
    /** Conjunction of every non-informational check. */
    ok: boolean;
    checks: FlowCheck[];
}

/**
 * Why a {@link FlowHealth} call failed.
 * - `invalid_input`: the flow sys_id is not 32 lowercase hex characters; nothing was sent.
 * - `not_found`: `sys_hub_flow` has no row with that sys_id.
 * - `read_failed`: a read the result depends on failed or answered a malformed reply.
 */
export type FlowHealthErrorCode = "invalid_input" | "not_found" | "read_failed";

/** A {@link FlowHealth} call could not produce a result. Policy refusals are never wrapped in this. */
export class FlowHealthError extends Error {
    public constructor(public readonly code: FlowHealthErrorCode, message: string, public readonly httpStatus?: number) {
        super(`Flow health: ${code}: ${message}`);
        this.name = "FlowHealthError";
    }
}

/**
 * Decode a gzip-compressed, base64-encoded JSON value, as ServiceNow stores
 * `sys_hub_trigger_instance_v2.trigger_inputs` and flow-logic values.
 *
 * Returns null unless the trimmed value starts with `H4sI` (the base64 form of the gzip
 * magic bytes), decompresses within 8 MiB and parses as JSON. Never throws.
 *
 * @param value The stored value, for example a `trigger_inputs` cell
 */
export function decodeGzipJson(value: string): unknown {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed.startsWith("H4sI") || trimmed.length > MAX_ENCODED_LENGTH) return null;
    try {
        const decoded = gunzipSync(Buffer.from(trimmed, "base64"), { maxOutputLength: MAX_DECODED_LENGTH }).toString("utf8");
        return JSON.parse(decoded) as unknown;
    } catch {
        return null;
    }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** Raw string of a Table API cell: a scalar, or `{value}` for references. */
function str(record: Record<string, unknown> | undefined, key: string): string {
    const value = record?.[key];
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    const nested = asRecord(value);
    return nested && typeof nested["value"] === "string" ? nested["value"] : "";
}

function statusOf(error: unknown): number | undefined {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const match = /(?:Status:|with status)\s*(\d{3})\b/i.exec(message);
    return match ? Number(match[1]) : undefined;
}

/** The decoded `[{name, value}]` list as a name to string map, or null when it is not such a list. */
function inputMap(raw: string): Record<string, string> | null {
    const trimmed = raw.trim();
    let decoded: unknown = null;
    if (trimmed.startsWith("H4sI")) {
        decoded = decodeGzipJson(trimmed);
    } else if (trimmed.startsWith("[") && trimmed.length <= MAX_DECODED_LENGTH) {
        try { decoded = JSON.parse(trimmed) as unknown; } catch { decoded = null; }
    }
    if (!Array.isArray(decoded)) return null;
    const values: Record<string, string> = {};
    for (const item of decoded as unknown[]) {
        const input = asRecord(item);
        const name = input?.["name"];
        if (typeof name !== "string" || !name) continue;
        const value = input["value"];
        values[name] = value === null || value === undefined
            ? ""
            : typeof value === "string" ? value
                : typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value);
    }
    return values;
}

function allOk(checks: FlowCheck[]): boolean {
    return checks.every(check => check.ok || check.informational === true);
}

/** Outcome of one bounded Table API read. */
interface Rows {
    ok: boolean;
    rows: Array<Record<string, unknown>>;
    status?: number;
    reason: string;
}

/**
 * Read-only health checks for Flow Designer flows: can this flow actually run, and can this
 * instance publish flows at all.
 *
 * Every request is a Table API GET declared `READ_ONLY`; no method sends a mutating request.
 * A policy refusal is rethrown unchanged.
 */
export class FlowHealth {
    private _instance: ServiceNowInstance;

    /** @param instance The instance to read from */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    /**
     * Read the flow's stored trigger instance.
     *
     * Sends, for `sys_hub_trigger_instance_v2` and then `sys_hub_trigger_instance`, one GET with
     * `flow=<id>`, fields `sys_id,trigger_type,trigger_inputs`, limit 5, and takes the first row
     * with a `trigger_type`. A table answering 400 (invalid table), 403 or 404 is skipped.
     * `trigger_inputs` is decoded with {@link decodeGzipJson} into a name to value map.
     *
     * @param flowSysId The flow's sys_id (32 lowercase hex characters)
     * @returns The trigger, or null when neither table holds one for this flow
     * @throws FlowHealthError `invalid_input` for a bad sys_id; `read_failed` when a read fails for another reason
     */
    public async getStoredTrigger(flowSysId: string): Promise<StoredFlowTrigger | null> {
        this._checkSysId(flowSysId);
        for (const table of TRIGGER_TABLES) {
            const read = await this._read(table, `flow=${flowSysId}`, TRIGGER_FIELDS, TRIGGER_LIMIT);
            if (!read.ok) {
                if (read.status === 400 || read.status === 403 || read.status === 404) continue;
                throw new FlowHealthError("read_failed", read.reason, read.status);
            }
            for (const row of read.rows) {
                const type = str(row, "trigger_type");
                if (!type) continue;
                const raw = str(row, "trigger_inputs");
                const decoded = raw ? inputMap(raw) : {};
                const inputs = decoded ?? {};
                const trigger: StoredFlowTrigger = {
                    sysId: str(row, "sys_id"),
                    sourceTable: table,
                    type,
                    table: inputs["table"] ? inputs["table"] : null,
                    condition: inputs["condition"] ?? "",
                    inputs,
                    inputsDecoded: decoded !== null
                };
                if (inputs["run_flow_in"]) trigger.runFlowIn = inputs["run_flow_in"];
                if (inputs["run_on_extended"]) trigger.runOnExtended = inputs["run_on_extended"];
                if (inputs["run_when_user_setting"]) trigger.runWhenUserSetting = inputs["run_when_user_setting"];
                if (inputs["trigger_strategy"]) trigger.triggerStrategy = inputs["trigger_strategy"];
                return trigger;
            }
        }
        return null;
    }

    /**
     * Report whether a flow can actually run.
     *
     * Sends a GET on `sys_hub_flow` (`sys_id=<id>`), then for a flow (not a subflow) the reads of
     * {@link getStoredTrigger}, and for a record trigger with a table one GET on
     * `sys_flow_record_trigger` with `table=<table>`, limit 100.
     *
     * Checks: `Published` (`master_snapshot` set), `Engine version` (`version` is 2), `Active`
     * (the flow record is the liveness gate), `Trigger` (exactly one stored trigger; non-record
     * triggers end the checks as ok; a record trigger needs a table), `Trigger condition (this flow)`
     * (the trigger's own `condition` input is not an empty string, which never fires; Flow Designer
     * writes `^EQ` for no condition). `sys_flow_record_trigger` has no column linking a row to its
     * flow, so `Table registrations`, `Trigger registered` and `Trigger condition` are informational.
     *
     * @param flowSysId The flow's sys_id (32 lowercase hex characters)
     * @throws FlowHealthError `invalid_input`, `not_found`, or `read_failed` when the flow or trigger read fails
     */
    public async getStatus(flowSysId: string): Promise<FlowStatusResult> {
        this._checkSysId(flowSysId);
        const read = await this._read(FLOW_TABLE, `sys_id=${flowSysId}`, FLOW_FIELDS, 1);
        if (!read.ok) throw new FlowHealthError("read_failed", read.reason, read.status);
        const flowRow = read.rows[0];
        if (!flowRow) throw new FlowHealthError("not_found", `no sys_hub_flow row with sys_id ${flowSysId}`);

        const name = str(flowRow, "name");
        const type = str(flowRow, "type");
        const checks: FlowCheck[] = [];
        const flow: FlowStatusResult["flow"] = { sysId: flowSysId, name, type };
        const done = (): FlowStatusResult => ({ flow, ok: allOk(checks), checks });

        const snapshot = str(flowRow, "master_snapshot");
        const status = str(flowRow, "status");
        checks.push({
            name: "Published",
            ok: Boolean(snapshot),
            detail: snapshot
                ? `snapshot ${snapshot}${status ? ` (status ${status})` : ""}`
                : "never published -- the flow is inert"
        });

        // version selects which generation of tables the publisher reads; at 1 publish fails with
        // the misleading "No Trigger instance found in the flow definition".
        const version = str(flowRow, "version");
        checks.push({
            name: "Engine version",
            ok: version === "2",
            detail: version === "2" ? "version 2" : `version ${version || "unset"} -- publish will fail misleadingly; expected 2`
        });

        // The flow record is the liveness gate: deactivating a flow leaves sys_flow_record_trigger.active = 1 behind.
        const active = str(flowRow, "active") === "true";
        checks.push({ name: "Active", ok: active, detail: active ? "active" : "inactive -- will not run" });

        if (type === "subflow") {
            checks.push({ name: "Trigger", ok: true, detail: "subflow -- invoked, no trigger expected" });
            return done();
        }

        const trigger = await this.getStoredTrigger(flowSysId);
        if (!trigger) {
            checks.push({ name: "Trigger", ok: false, detail: "no trigger instance found -- a flow needs exactly one" });
            return done();
        }
        flow.triggerType = trigger.type;

        // Scheduled and application triggers (service_catalog, inbound_email, sla_task,
        // knowledge_management, ...) register no sys_flow_record_trigger row.
        if (!trigger.type.startsWith("record_")) {
            checks.push({
                name: "Trigger",
                ok: true,
                detail: `${trigger.type} -- not a record trigger, no sys_flow_record_trigger registration expected`
            });
            return done();
        }

        if (!trigger.table) {
            checks.push({
                name: "Trigger",
                ok: false,
                detail: trigger.inputsDecoded
                    ? `${trigger.type} trigger has no table set`
                    : `${trigger.type} trigger has no readable table: trigger_inputs could not be decoded`
            });
            return done();
        }
        const table = trigger.table;
        flow.table = table;
        checks.push({ name: "Trigger", ok: true, detail: `${trigger.type} on ${table} (${trigger.sourceTable} ${trigger.sysId})` });

        // The flow's own stored condition is attributable to this flow, unlike the table-wide rows below.
        if (!("condition" in trigger.inputs)) {
            checks.push({
                name: "Trigger condition (this flow)",
                ok: true,
                informational: true,
                detail: "the stored trigger has no condition input to check"
            });
        } else if (trigger.condition.trim() === "") {
            checks.push({
                name: "Trigger condition (this flow)",
                ok: false,
                detail: "the trigger's condition is an empty string, which is never matched and never fires; expected ^EQ for no condition"
            });
        } else {
            checks.push({
                name: "Trigger condition (this flow)",
                ok: true,
                detail: trigger.condition === "^EQ" ? "^EQ (no condition: runs for every record)" : "condition set"
            });
        }

        if (!TABLE_NAME_PATTERN.test(table)) {
            checks.push({
                name: "Table registrations",
                ok: true,
                informational: true,
                detail: `not checked -- trigger table "${table}" is not a plain table name`
            });
            return done();
        }

        const regs = await this._read(REGISTRATION_TABLE, `table=${table}`, REGISTRATION_FIELDS, REGISTRATION_LIMIT);
        if (!regs.ok) {
            checks.push({
                name: "Table registrations",
                ok: true,
                informational: true,
                detail: `not checked -- ${regs.reason}`
            });
            return done();
        }
        const count = regs.rows.length;
        const scope = `${table} (table-wide -- registrations cannot be attributed to a single flow)`;
        checks.push({
            name: "Table registrations",
            ok: true,
            informational: true,
            detail: count ? `${count} registration(s) on ${scope}` : `no registration on ${table}`
        });
        checks.push({
            name: "Trigger registered",
            ok: true,
            informational: true,
            detail: count
                ? `cannot verify registration for this flow: ${count} registration(s) found on ${scope}`
                : `cannot verify registration for this flow: no registration on ${table}`
        });
        if (count) {
            const empty = regs.rows.filter(row => !str(row, "condition")).length;
            checks.push({
                name: "Trigger condition",
                ok: true,
                informational: true,
                detail: empty === 0
                    ? `all ${count} registration(s) on ${table} have a condition set`
                    : `${empty} of ${count} registration(s) on ${scope} have an empty condition -- those never fire (expected ^EQ for no condition)`
            });
        }
        return done();
    }

    /**
     * Report whether this instance can publish flows at all.
     *
     * Sends three GETs: `sys_ws_definition` (`service_id=wfa_fluent`), `sys_ws_operation`
     * (`relative_path=/activate_flows`, scoped to the definition when one was found) and
     * `sys_plugins` (`nameSTARTSWITHServiceNow IDE`). The two endpoint checks are load-bearing: the
     * Now SDK swallows a missing endpoint at debug level, so an install can report success while
     * every deployed flow stays inert. `sys_plugins` is often blocked by an API-level ACL, so an
     * unreadable table (or one that shows no IDE rows) is an informational check.
     *
     * @throws FlowHealthError `read_failed` when `sys_ws_definition` or `sys_ws_operation` cannot be read
     */
    public async checkPublishReadiness(): Promise<FlowPublishReadiness> {
        const checks: FlowCheck[] = [];

        const defs = await this._read("sys_ws_definition", "service_id=wfa_fluent", "sys_id,name,base_uri,active", 5);
        if (!defs.ok) throw new FlowHealthError("read_failed", defs.reason, defs.status);
        const def = defs.rows.find(row => str(row, "active") === "true" && str(row, "base_uri") === WFA_FLUENT_BASE_URI);
        const anyDef = def ?? defs.rows[0];
        checks.push({
            name: "wfa_fluent REST API",
            ok: Boolean(def),
            detail: def
                ? `${str(def, "name")} at ${WFA_FLUENT_BASE_URI}`
                : anyDef
                    ? `${str(anyDef, "name")} at ${str(anyDef, "base_uri") || "no base URI"} is ${str(anyDef, "active") === "true" ? "active" : "inactive"}; expected an active definition at ${WFA_FLUENT_BASE_URI}`
                    : "not found"
        });

        const defId = def ? str(def, "sys_id") : "";
        const ops = await this._read("sys_ws_operation",
            defId ? `web_service_definition=${defId}^relative_path=${ACTIVATE_PATH}` : `relative_path=${ACTIVATE_PATH}`,
            "sys_id,name,http_method,relative_path,active,web_service_definition", 5);
        if (!ops.ok) throw new FlowHealthError("read_failed", ops.reason, ops.status);
        const op = ops.rows.find(row => str(row, "active") === "true"
            && str(row, "http_method").toUpperCase() === "POST"
            && str(row, "relative_path") === ACTIVATE_PATH
            && (!defId || !str(row, "web_service_definition") || str(row, "web_service_definition") === defId));
        checks.push({
            name: "POST /activate_flows operation",
            ok: Boolean(op),
            detail: op ? `${str(op, "http_method").toUpperCase()} ${ACTIVATE_PATH}` : "not found"
        });

        const plugins = await this._read("sys_plugins", "nameSTARTSWITHServiceNow IDE", "name,active", 20);
        if (!plugins.ok) {
            checks.push({
                name: "ServiceNow IDE plugins",
                ok: true,
                informational: true,
                detail: `not checked -- no read access to sys_plugins (${plugins.reason})`
            });
        } else if (plugins.rows.length === 0) {
            checks.push({
                name: "ServiceNow IDE plugins",
                ok: true,
                informational: true,
                detail: "not checked -- sys_plugins returned no ServiceNow IDE rows (an ACL may hide them)"
            });
        } else {
            for (const wanted of IDE_PLUGINS) {
                const plugin = plugins.rows.find(row => str(row, "name") === wanted);
                const pluginActive = Boolean(plugin) && str(plugin, "active") === "true";
                checks.push({
                    name: wanted,
                    ok: pluginActive,
                    detail: plugin ? (pluginActive ? "active" : "inactive") : "not found"
                });
            }
        }

        return { ok: allOk(checks), checks };
    }

    private _checkSysId(flowSysId: string): void {
        if (!isFlowSysId(flowSysId)) {
            throw new FlowHealthError("invalid_input", "flow sys_id must be 32 lowercase hex characters; nothing was sent");
        }
    }

    /** One bounded, read-only Table API GET. Never throws except for a policy refusal. */
    private async _read(table: string, query: string, fields: string, limit: number): Promise<Rows> {
        let response: IHttpResponse<unknown>;
        try {
            response = await SessionManager.getInstance().getRequest(this._instance).get<unknown>({
                path: `/api/now/table/${table}`,
                method: "GET",
                headers: { Accept: "application/json" },
                body: null,
                requires: READ_ONLY,
                sensitive: true,
                query: {
                    sysparm_query: query,
                    sysparm_fields: fields,
                    sysparm_limit: String(limit),
                    sysparm_display_value: "false",
                    sysparm_exclude_reference_link: "true"
                }
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const status = statusOf(error);
            return { ok: false, rows: [], status, reason: status ? `${table} read failed with status ${status}` : `${table} read failed` };
        }
        const rows = asRecord(response?.bodyObject)?.["result"] ?? asRecord(response?.data)?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows) || rows.length > limit) {
            const status = response?.status;
            return { ok: false, rows: [], status: status === 200 ? undefined : status, reason: `${table} answered ${status ?? "nothing"} or a malformed result` };
        }
        const records: Array<Record<string, unknown>> = [];
        for (const row of rows as unknown[]) {
            const record = asRecord(row);
            if (!record) return { ok: false, rows: [], reason: `${table} answered a malformed row` };
            records.push(record);
        }
        return { ok: true, rows: records, reason: "" };
    }
}
