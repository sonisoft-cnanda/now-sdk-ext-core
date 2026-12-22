import { ServiceNowInstance } from "../ServiceNowInstance";
import { SessionManager } from "../../comm/http/SessionManager";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { READ_ONLY } from "../../policy/PolicyTypes";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";

const FIELDS = {
    sys_flow_context: "sys_id,name,flow,snapshot,state,error_state,error_message,reporting,run_time,sys_created_on,source_table,source_record,is_test_run,attributes",
    sys_hub_flow: "sys_id,name,latest_snapshot",
    sys_hub_action_type_definition: "sys_id,name,latest_snapshot",
    sys_flow_log: "sys_id,context,level,action,message,sys_created_on",
    sys_hub_action_instance_v2: "sys_id,action_type,order,comment",
    sys_hub_step_instance: "sys_id,label,order,step_type"
} as const;
type ReportTable = keyof typeof FIELDS;

const LIST_FIELDS = "sys_id,name,flow,state,sys_created_on,run_time,source_record,error_message";
/** Error rows shown; one more is read to detect that more exist. */
const LOG_LIMIT = 20;
/** `sys_flow_log.level` choices: -1 Debug, 0 Information, 1 Warning, 2 Error. */
const ERROR_LEVEL = "2";
/** The instance default of `com.snc.process_flow.reporting.serialized.val_size_limit`. */
export const FLOW_LOG_MESSAGE_LIMIT = 16384;
/** Distinct instance ids looked up from the failed rows' paths, at most. */
const MAX_PATH_IDS = 200;
/** BASIC keeps runtime states and durations only; FULL and TRACE also keep input and output values. */
const VALUES_KEPT: Record<string, boolean> = { OFF: false, BASIC: false, FULL: true, TRACE: true };
/** States of an unfinished run. */
export const UNFINISHED_FLOW_STATES = ["QUEUED", "IN_PROGRESS", "CONTINUE_SYNC", "WAITING", "PAUSED", "PAUSED_IN_DEBUG"] as const;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 1000;
const SYS_ID = /^[0-9a-f]{32}$/i;
const PATH_ID = /[0-9a-f]{32}/gi;

/** Result of {@link FlowExecutionReporter.getFlowExecutionReport}. */
export interface FlowExecutionReportResult {
    success: boolean;
    errorMessage?: string;
    execution?: {
        sysId: string;
        name: string;
        kind: "flow" | "action";
        /** Raw state, for example `COMPLETE`, `ERROR`, `CANCELLED`. */
        state: string;
        errorMessage: string | null;
        /** Raw `sys_created_on`, UTC (`YYYY-MM-DD HH:MM:SS`). */
        startedUtc: string;
        ageSeconds: number | null;
        /** Which clock the age is measured against: the instance's (response `Date` header) or this machine's. */
        clock: "instance" | "local";
        /** Raw `run_time`, milliseconds. */
        runTimeMs: number | null;
        sourceTable: string | null;
        sourceRecord: string | null;
        isTestRun: boolean;
    };
    version?: {
        /** `sys_hub_flow`, or `sys_hub_action_type_definition` for an action test run. */
        definitionTable: string;
        definitionSysId: string | null;
        snapshot: string | null;
        latestSnapshot: string | null;
        /** Whether the run used the definition's latest snapshot; null when either side is unreadable. */
        isLatest: boolean | null;
    };
    stepData?: {
        /** Reporting level of the run, upper case (`OFF`, `BASIC`, `FULL`, `TRACE`); null when not recorded. */
        reporting: string | null;
        /** Step states were recorded (any level but `OFF`). */
        recorded: boolean;
        /** Step inputs and outputs were recorded (`FULL`, `TRACE`); null for an unknown level. */
        valuesRecorded: boolean | null;
    };
    failedSteps?: Array<{
        logSysId: string;
        /** The log row's `action` path: the run's name, then instance sys_ids from the outside in. */
        path: string;
        /** Every 32-hex id in the path, in order. */
        instances: string[];
        action: { sysId: string; order: string; name: string; comment: string } | null;
        step: { sysId: string; order: string; name: string; stepType: string } | null;
        message: string;
        truncated: boolean;
    }>;
    log?: {
        /** Error rows read (at most 20). */
        count: number;
        hasMore: boolean;
        /** False when `sys_flow_log` could not be read; an empty read never proves none were logged. */
        readable: boolean;
        /** Error rows whose path names no instance (engine errors). */
        otherErrors: Array<{ logSysId: string; path: string; message: string; truncated: boolean }>;
        note?: string;
    };
}

/** Input of {@link FlowExecutionReporter.listFlowExecutions}. */
export interface ListFlowExecutionsOptions {
    /** Only runs whose `source_record` is this sys_id. */
    sourceRecord?: string;
    /** Only runs of this flow (`flow` sys_id). */
    flowSysId?: string;
    /** Only unfinished runs ({@link UNFINISHED_FLOW_STATES}). */
    activeOnly?: boolean;
    /** Rows to return, 1 to 1000; default 50. */
    limit?: number;
}

/** One run listed by {@link FlowExecutionReporter.listFlowExecutions}. */
export interface FlowExecutionListItem {
    sysId: string;
    name: string;
    /** Raw state. */
    state: string;
    /** Raw `sys_created_on`, UTC. */
    createdUtc: string;
    runTimeMs: number | null;
    sourceRecord: string | null;
    errorMessage: string | null;
}

/** Result of {@link FlowExecutionReporter.listFlowExecutions}. */
export interface ListFlowExecutionsResult {
    success: boolean;
    errorMessage?: string;
    executions: FlowExecutionListItem[];
    hasMore: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** Raw value of a cell read with `sysparm_display_value=all`. Joins use this, never the display value. */
function raw(row: Record<string, unknown> | undefined, key: string): string {
    const value = row?.[key];
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    const nested = asRecord(value);
    const inner = nested?.["value"];
    return typeof inner === "string" ? inner : typeof inner === "number" || typeof inner === "boolean" ? String(inner) : "";
}

/** Display value of a cell read with `sysparm_display_value=all` (presentation only), else the raw value. */
function text(row: Record<string, unknown> | undefined, key: string): string {
    const nested = asRecord(row?.[key]);
    const display = nested?.["display_value"];
    return typeof display === "string" && display ? display : raw(row, key);
}

function millis(value: string): number | null {
    return /^\d+$/.test(value) ? Number(value) : null;
}

function statusOf(error: unknown): number | undefined {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const match = /(?:Status:|with status)\s*(\d{3})\b/i.exec(message);
    return match ? Number(match[1]) : undefined;
}

function headerDate(headers: unknown): Date | null {
    const record = asRecord(headers);
    if (!record) return null;
    const key = Object.keys(record).find(name => name.toLowerCase() === "date");
    const value = key ? record[key] : undefined;
    if (typeof value !== "string" || !value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function parseAttributes(value: string): Record<string, unknown> {
    if (!value) return {};
    try {
        return asRecord(JSON.parse(value) as unknown) ?? {};
    } catch {
        return {};
    }
}

/** Same checks and messages as `FlowManager`'s private `_validateContextId`. */
function validateContextId(contextId: string): string {
    if (!contextId || typeof contextId !== "string" || contextId.trim().length === 0) {
        throw new Error("Context ID is required");
    }
    if (!SYS_ID.test(contextId.trim())) {
        throw new Error(`Invalid context ID format: "${contextId}". Expected a 32-character hex sys_id.`);
    }
    return contextId.trim().toLowerCase();
}

interface Rows {
    ok: boolean;
    rows: Array<Record<string, unknown>>;
    headers?: unknown;
    status?: number;
    reason: string;
}

class IdentityError extends Error {}

/** Every 32-hex id in a log path, lower case, in order. */
function pathIds(path: string): string[] {
    const found: string[] = path.match(PATH_ID) ?? [];
    return found.map(value => value.toLowerCase());
}

/**
 * Read-only report of one flow run (`sys_flow_context`): its state, whether it ran the definition's
 * latest snapshot, what step data its reporting level kept, and which step failed.
 *
 * Every request is a Table API GET declared `READ_ONLY` with `sysparm_display_value=all`; raw values
 * are used for every join and every joined row's identity is checked. A policy refusal is rethrown
 * unchanged; any other failure is a result with `success: false`.
 */
export class FlowExecutionReporter {
    private _instance: ServiceNowInstance;

    /** @param instance The instance to read from */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    /**
     * Report one flow run.
     *
     * Sends, all GETs on the Table API:
     * 1. `sys_flow_context` (`sys_id=<id>`, limit 1); the response `Date` header is the instance clock for the age;
     * 2. the definition (`sys_hub_flow`, or `sys_hub_action_type_definition` when `attributes.type` is `ACTION`)
     *    by the raw `flow` id, fields `sys_id,name,latest_snapshot`; unreadable gives `isLatest: null`;
     * 3. `sys_flow_log` with `context=<id>^level=2^ORDERBYorder^ORDERBYsys_id`, limit 21 (20 shown);
     * 4. when the error rows' `action` paths name instance ids, `sys_hub_action_instance_v2` and
     *    `sys_hub_step_instance` with `sys_idIN<ids>`. The failing action is the last path id that is an
     *    action instance; the failing step is the last that is a step instance.
     *
     * Verifies: the context row is the requested one, every log row belongs to the context (else the
     * report fails), and every definition and instance row has a requested sys_id.
     *
     * @param contextId The run's `sys_flow_context` sys_id
     * @throws Error for an invalid context id (nothing is sent), or the policy refusal unchanged
     */
    public async getFlowExecutionReport(contextId: string): Promise<FlowExecutionReportResult> {
        const id = validateContextId(contextId);
        try {
            return await this._report(id);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const message = error instanceof Error ? error.message : String(error);
            return { success: false, errorMessage: message };
        }
    }

    /**
     * List flow runs, newest first.
     *
     * Sends one GET on `sys_flow_context` with `source_record=<id>`, `flow=<id>` and, for `activeOnly`,
     * `stateINQUEUED,IN_PROGRESS,CONTINUE_SYNC,WAITING,PAUSED,PAUSED_IN_DEBUG`, then `ORDERBYDESCsys_created_on`,
     * limit `limit + 1` (the extra row sets `hasMore`). Every returned row is checked against the filters.
     *
     * @throws Error for an invalid sys_id or limit (nothing is sent), or the policy refusal unchanged
     */
    public async listFlowExecutions(options: ListFlowExecutionsOptions = {}): Promise<ListFlowExecutionsResult> {
        const sourceRecord = options.sourceRecord === undefined ? undefined : this._sysId(options.sourceRecord, "sourceRecord");
        const flowSysId = options.flowSysId === undefined ? undefined : this._sysId(options.flowSysId, "flowSysId");
        const limit = options.limit ?? DEFAULT_LIST_LIMIT;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
            throw new Error(`Limit must be an integer from 1 to ${MAX_LIST_LIMIT}`);
        }
        const parts: string[] = [];
        if (sourceRecord) parts.push(`source_record=${sourceRecord}`);
        if (flowSysId) parts.push(`flow=${flowSysId}`);
        if (options.activeOnly) parts.push(`stateIN${UNFINISHED_FLOW_STATES.join(",")}`);
        parts.push("ORDERBYDESCsys_created_on");
        const read = await this._read("sys_flow_context", parts.join("^"), LIST_FIELDS, limit + 1);
        if (!read.ok) return { success: false, errorMessage: read.reason, executions: [], hasMore: false };
        const unfinished = new Set<string>(UNFINISHED_FLOW_STATES);
        const foreign = read.rows.find(row => (sourceRecord && raw(row, "source_record") !== sourceRecord)
            || (flowSysId && raw(row, "flow") !== flowSysId)
            || (options.activeOnly && !unfinished.has(raw(row, "state"))));
        if (foreign) {
            return { success: false, errorMessage: "sys_flow_context returned a row outside the requested filter", executions: [], hasMore: false };
        }
        const executions = read.rows.slice(0, limit).map(row => ({
            sysId: raw(row, "sys_id"),
            name: text(row, "name"),
            state: raw(row, "state"),
            createdUtc: raw(row, "sys_created_on"),
            runTimeMs: millis(raw(row, "run_time")),
            sourceRecord: raw(row, "source_record") || null,
            errorMessage: raw(row, "error_message") || null
        }));
        return { success: true, executions, hasMore: read.rows.length > limit };
    }

    private _sysId(value: string, name: string): string {
        if (typeof value !== "string" || !SYS_ID.test(value.trim())) {
            throw new Error(`${name} must be a 32-character hex sys_id`);
        }
        return value.trim().toLowerCase();
    }

    private async _report(id: string): Promise<FlowExecutionReportResult> {
        const contextRead = await this._read("sys_flow_context", `sys_id=${id}`, FIELDS.sys_flow_context, 1);
        if (!contextRead.ok) return { success: false, errorMessage: contextRead.reason };
        const context = contextRead.rows[0];
        if (!context) return { success: false, errorMessage: `Flow execution not found: no sys_flow_context row with sys_id ${id}` };
        if (raw(context, "sys_id").toLowerCase() !== id) throw new IdentityError("sys_flow_context returned a different record identity");

        const instanceNow = headerDate(contextRead.headers);
        const now = instanceNow ?? new Date();
        const started = raw(context, "sys_created_on");
        const startedAt = Date.parse(`${started.replace(" ", "T")}Z`);
        const attributes = parseAttributes(raw(context, "attributes"));
        const isAction = attributes["type"] === "ACTION";
        const definitionTable: ReportTable = isAction ? "sys_hub_action_type_definition" : "sys_hub_flow";
        const definitionId = raw(context, "flow").toLowerCase();

        const [definitionRead, logRead] = await Promise.all([
            SYS_ID.test(definitionId)
                ? this._byIds(definitionTable, [definitionId])
                : Promise.resolve<Map<string, Record<string, unknown>> | null>(null),
            this._read("sys_flow_log", `context=${id}^level=${ERROR_LEVEL}^ORDERBYorder^ORDERBYsys_id`, FIELDS.sys_flow_log, LOG_LIMIT + 1)
        ]);
        if (logRead.ok && logRead.rows.some(row => raw(row, "context").toLowerCase() !== id)) {
            throw new IdentityError("sys_flow_log returned rows of another context; the report was not built");
        }

        const definition = definitionRead?.get(definitionId);
        const snapshot = raw(context, "snapshot") || null;
        const latestSnapshot = definition ? raw(definition, "latest_snapshot") || null : null;

        const records = (logRead.ok ? logRead.rows : []).slice(0, LOG_LIMIT).map(row => {
            const message = raw(row, "message");
            return {
                logSysId: raw(row, "sys_id"),
                path: raw(row, "action"),
                message: message.slice(0, FLOW_LOG_MESSAGE_LIMIT),
                truncated: message.length > FLOW_LOG_MESSAGE_LIMIT
            };
        });
        const withIds = records.map(record => ({ record, ids: pathIds(record.path) }));
        const failing = withIds.filter(item => item.ids.length > 0);
        const ids = [...new Set(failing.flatMap(item => item.ids))].slice(0, MAX_PATH_IDS);
        let note: string | undefined;
        let actions = new Map<string, Record<string, unknown>>();
        let steps = new Map<string, Record<string, unknown>>();
        if (ids.length) {
            const [actionRows, stepRows] = await Promise.all([
                this._byIds("sys_hub_action_instance_v2", ids),
                this._byIds("sys_hub_step_instance", ids)
            ]);
            if (actionRows) actions = actionRows;
            if (stepRows) steps = stepRows;
            if (!actionRows || !stepRows) note = "action or step instances could not be read; failed steps are not fully attributed";
        }
        if (!logRead.ok) note = `sys_flow_log could not be read (${logRead.reason}); this does not prove no errors were logged`;
        else if (!records.length) note = "no Error rows in sys_flow_log were readable for this run; an empty read does not prove none were logged";

        const reportingValue = (typeof attributes["reporting"] === "string" && attributes["reporting"]) || raw(context, "reporting");
        const reporting = reportingValue ? reportingValue.toUpperCase() : null;
        const valuesRecorded = reporting && reporting in VALUES_KEPT ? VALUES_KEPT[reporting] : null;

        const lastOf = (path: string[], map: Map<string, Record<string, unknown>>): Record<string, unknown> | undefined => {
            for (let index = path.length - 1; index >= 0; index--) {
                const row = map.get(path[index]);
                if (row) return row;
            }
            return undefined;
        };

        return {
            success: true,
            execution: {
                sysId: id,
                name: text(context, "name"),
                kind: isAction ? "action" : "flow",
                state: raw(context, "state"),
                errorMessage: raw(context, "error_message") || null,
                startedUtc: started,
                ageSeconds: Number.isNaN(startedAt) ? null : Math.max(0, Math.round((now.getTime() - startedAt) / 1000)),
                clock: instanceNow ? "instance" : "local",
                runTimeMs: millis(raw(context, "run_time")),
                sourceTable: raw(context, "source_table") || null,
                sourceRecord: raw(context, "source_record") || null,
                isTestRun: raw(context, "is_test_run") === "true"
            },
            version: {
                definitionTable,
                definitionSysId: SYS_ID.test(definitionId) ? definitionId : null,
                snapshot,
                latestSnapshot,
                isLatest: definition && snapshot && latestSnapshot ? snapshot === latestSnapshot : null
            },
            stepData: { reporting, recorded: Boolean(reporting) && reporting !== "OFF", valuesRecorded },
            failedSteps: failing.map(({ record, ids: path }) => {
                const action = lastOf(path, actions);
                const step = lastOf(path, steps);
                return {
                    logSysId: record.logSysId,
                    path: record.path,
                    instances: path,
                    action: action ? { sysId: raw(action, "sys_id"), order: raw(action, "order"), name: text(action, "action_type").trim(), comment: raw(action, "comment") } : null,
                    step: step ? { sysId: raw(step, "sys_id"), order: raw(step, "order"), name: text(step, "label").trim(), stepType: text(step, "step_type") } : null,
                    message: record.message,
                    truncated: record.truncated
                };
            }),
            log: {
                count: records.length,
                hasMore: logRead.ok && logRead.rows.length > LOG_LIMIT,
                readable: logRead.ok,
                otherErrors: withIds.filter(item => item.ids.length === 0).map(item => item.record),
                ...(note ? { note } : {})
            }
        };
    }

    /** Rows by `sys_idIN<ids>`, keyed by raw sys_id; null when unreadable. Throws on a foreign row. */
    private async _byIds(table: ReportTable, ids: string[]): Promise<Map<string, Record<string, unknown>> | null> {
        const read = await this._read(table, `sys_idIN${ids.join(",")}`, FIELDS[table], ids.length);
        if (!read.ok) return null;
        const map = new Map<string, Record<string, unknown>>();
        for (const row of read.rows) {
            const sysId = raw(row, "sys_id").toLowerCase();
            if (!ids.includes(sysId)) throw new IdentityError(`${table} returned a different record identity`);
            map.set(sysId, row);
        }
        return map;
    }

    /** One bounded, read-only Table API GET with `sysparm_display_value=all`. Never throws except for a policy refusal. */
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
                    sysparm_display_value: "all",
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
        return { ok: true, rows: records, headers: response.headers, reason: "" };
    }
}
