import { XMLParser } from "fast-xml-parser";
import { SessionManager } from "../../../comm/http/SessionManager";
import { TableAPIRequest } from "../../../comm/http/TableAPIRequest";
import { RollbackOutcomeUnknownError } from "../../../exception/RollbackOutcomeUnknownError";
import { isPolicyRefusal } from "../../../policy/PolicyRefusal";
import { AggregateQuery } from "../../aggregate/AggregateQuery";
import type { ServiceNowInstance } from "../../ServiceNowInstance";

/** What to roll back: a rollback context, or the delete an audit row records. */
export type RollbackWorkerParam = { sysparm_ajax_processor_context_id: string } | { sysparm_ajax_processor_audit_delete_id: string };

/** Options of a rollback run. */
export interface RollbackWorkerOptions {
    /** How long to follow the worker, 1000 to 3600000 ms. Default 120000. It carries on by itself after that. */
    timeoutMs?: number;
    /** Default 2000. */
    pollIntervalMs?: number;
    /** Stop following. The worker is not stopped. */
    signal?: AbortSignal;
    /** For tests. */
    sleep?: (ms: number) => Promise<void>;
    /** For tests. */
    now?: () => number;
}

/** Operations a rollback context recorded, by table. */
export interface RollbackOperationCount {
    table: string;
    /** `insert`, `update` or `delete`, as recorded. */
    operation: string;
    count: number;
}

export const SYS_ID = /^[0-9a-f]{32}$/;
const TRACKER_STATES: Readonly<Record<string, "pending" | "running" | "successful" | "failed" | "cancelled">> = {
    "0": "pending", "1": "running", "2": "successful", "3": "failed", "4": "cancelled",
    pending: "pending", running: "running", successful: "successful", failed: "failed", cancelled: "cancelled"
};

/** The platform's rollback worker (`AJAXRollbackWorker`), which its own "Rollback" UI actions start. It has no REST API. */
export class RollbackWorkerClient {
    private readonly _table: TableAPIRequest;

    public constructor(private readonly _instance: ServiceNowInstance) {
        this._table = new TableAPIRequest(_instance);
    }

    /** Rows of a bounded Table API read, raw values. */
    public async rows(table: string, query: string, fields: string, limit = 2): Promise<Array<Record<string, string>>> {
        const response = await this._table.get<{ result?: Array<Record<string, string>> }>(table, {
            sysparm_query: query, sysparm_fields: fields, sysparm_limit: limit, sysparm_display_value: "false", sysparm_exclude_reference_link: "true"
        }, true);
        const result = response?.status === 200 ? response.bodyObject?.result : undefined;
        if (!Array.isArray(result)) throw new Error(`Could not read ${table} (status ${response?.status ?? "unknown"}).`);
        return result;
    }

    /** The processor checks nothing itself, so this does what the UI action's condition does. Throws without admin. */
    public async requireAdmin(): Promise<void> {
        const rows = await this.rows("sys_user_has_role", "user=javascript:gs.getUserID()^role.name=admin^state=active", "sys_id", 1);
        if (!rows.length) throw new Error("A rollback needs the admin role. Nothing was changed.");
    }

    /** Recorded operations by table and operation. Throws when a group cannot be read, rather than show too few. */
    public async countOperations(sequenceQuery: string): Promise<RollbackOperationCount[]> {
        const { groups } = await new AggregateQuery(this._instance).groupBy({
            table: "sys_rollback_sequence", query: sequenceQuery, count: true, groupBy: ["target_class_name", "operation"]
        });
        return groups.map(group => {
            const value = (field: string): string => String(group.groupby_fields?.find(entry => entry.field === field)?.value ?? "");
            const entry = { table: value("target_class_name"), operation: value("operation"), count: Number(group.stats?.count) };
            if (!entry.table || !entry.operation || !Number.isInteger(entry.count) || entry.count < 1) throw new Error("The recorded operations could not be read completely.");
            return entry;
        }).sort((a, b) => a.table.localeCompare(b.table) || a.operation.localeCompare(b.operation));
    }

    /**
     * Start the worker once and follow it. Nothing is retried.
     *
     * @param check The record whose state shows whether the rollback happened, for the error
     * @returns The tracker's sys_id, once it reports success. That is not proof: read the records back.
     * @throws A policy refusal, when nothing was sent; otherwise RollbackOutcomeUnknownError for every failure from here on
     */
    public async start(param: RollbackWorkerParam, check: { table: string; sysId: string }, options: RollbackWorkerOptions = {}): Promise<string> {
        const { timeoutMs = 120_000, pollIntervalMs = 2000, signal, now = Date.now } = options;
        const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) throw new Error("timeoutMs must be a whole number from 1000 to 3600000");
        if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 0) throw new Error("pollIntervalMs must be a whole number, 0 or more");
        if (signal?.aborted) throw new Error("The signal was already aborted. Nothing was changed.");
        const unknown = (problem: string, cause?: unknown, tracker?: string): RollbackOutcomeUnknownError =>
            new RollbackOutcomeUnknownError({ problem, checkTable: check.table, checkSysId: check.sysId, progressId: tracker }, { cause });

        let progressId: string;
        try {
            const response = await SessionManager.getInstance().getRequest(this._instance).post<string>({
                method: "POST", path: "/xmlhttp.do", headers: null, query: null, body: null, responseFormat: "text",
                fields: { sysparm_processor: "AJAXRollbackWorker", sysparm_name: "start", ...param }
            });
            const parsed = new XMLParser({ ignoreAttributes: false }).parse(String(response?.data ?? "")) as { xml?: { "@_answer"?: unknown } };
            const answer = parsed?.xml?.["@_answer"];
            progressId = typeof answer === "string" ? answer : "";
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw unknown("The request that starts the rollback got no usable answer.", error);
        }
        if (!SYS_ID.test(progressId)) throw unknown("The instance did not name the rollback's progress record.");

        const deadline = now() + timeoutMs;
        for (;;) {
            let row: Record<string, string> | undefined;
            try {
                // No row yet is normal: the processor can answer before its tracker can be read.
                [row] = await this.rows("sys_execution_tracker", `sys_id=${progressId}`, "sys_id,state,message", 1);
            } catch (error) {
                throw unknown("The rollback's progress could not be read.", error, progressId);
            }
            const state = TRACKER_STATES[String(row?.["state"] ?? "").trim().toLowerCase()];
            if (row && !state) throw unknown(`The rollback's progress record has an unknown state "${row["state"]}".`, undefined, progressId);
            if (state === "successful") return progressId;
            if (state === "failed" || state === "cancelled") throw unknown(`The rollback worker ${state}${row["message"] ? `: ${row["message"]}` : "."}`, undefined, progressId);
            if (signal?.aborted) throw unknown("Following the rollback was interrupted; the worker carries on.", undefined, progressId);
            if (now() >= deadline) throw unknown(`The rollback did not finish in ${timeoutMs} ms; the worker carries on.`, undefined, progressId);
            await sleep(pollIntervalMs);
        }
    }
}
