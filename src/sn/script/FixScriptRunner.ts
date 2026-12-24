import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { BackgroundScriptExecutor } from "../BackgroundScriptExecutor";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** A stored fix script and how it would run. */
export interface FixScriptPlan {
    sysId: string;
    name: string;
    /** sys_id of its application, or `global`. */
    scope: string;
    /** The record's "Record for rollback" flag, which the run follows. */
    recordForRollback: boolean;
    /** The record's "Unloadable" flag. It does not affect the run: customizations are captured in your current update set. */
    unloadable: boolean;
    script: string;
    /** When the record was last updated, UTC. */
    updatedOn: string;
}

/** Options of {@link FixScriptRunner.run}. */
export interface FixScriptRunOptions {
    /** Cancel the script on the instance after this long, 1000 to 14400000 ms. Default 240000. */
    timeoutMs?: number;
    /** Cancel the script on the instance when aborted. */
    signal?: AbortSignal;
}

/** Result of {@link FixScriptRunner.run}. */
export interface FixScriptRunResult extends FixScriptPlan {
    output: string[];
    /** For `ScriptRollbackManager`, when `recordForRollback`. */
    executionHistoryId: string | null;
    /** Set when the script failed or did not compile. That does not throw: what it wrote before failing stays. */
    platformError: string | null;
    /** The platform ended the script before it finished (a quota). What it wrote before that stays. */
    cancelledByPlatform: boolean;
    warnings: string[];
}

const DEFAULT_TIMEOUT_MS = 240_000;
const LOAD_BALANCER_MS = 300_000;

/**
 * Runs a stored fix script (`sys_script_fix`) now, in its own scope and with its own rollback setting, through
 * Scripts - Background. This is not the platform's Run Fix Script worker: no progress worker and no fix script log is
 * made, and the run shows only in the script execution history. A fix that needs more than about four minutes belongs in
 * Run Fix Script with "Proceed in Background".
 */
export class FixScriptRunner {
    /** @param instance The instance that holds the fix script and runs it. */
    public constructor(private readonly _instance: ServiceNowInstance) {}

    /**
     * Read a fix script. Runs nothing.
     *
     * @param identifier Its sys_id or exact name
     * @throws Error when none or more than one matches, or it has no script
     */
    public async plan(identifier: string): Promise<FixScriptPlan> {
        const id = typeof identifier === "string" ? identifier.trim() : "";
        // The name goes into an encoded query: these would widen it, or run as a script in it.
        if (!id || /[\^=\p{Cc}]/u.test(id) || /javascript\s*:/i.test(id)) throw new Error("Pass a fix script's sys_id, or its exact name without ^, = or javascript:");
        const response = await new TableAPIRequest(this._instance).get<{ result?: Array<Record<string, string>> }>("sys_script_fix", {
            sysparm_query: `${/^[0-9a-f]{32}$/.test(id) ? "sys_id" : "name"}=${id}`, sysparm_limit: 2,
            sysparm_fields: "sys_id,name,script,sys_scope,record_for_rollback,unloadable,sys_updated_on",
            sysparm_display_value: "false", sysparm_exclude_reference_link: "true"
        });
        const rows = response?.status === 200 ? response.bodyObject?.result : undefined;
        if (!Array.isArray(rows)) throw new Error(`Could not read fix scripts (status ${response?.status ?? "unknown"}).`);
        if (!rows.length) throw new Error(`No fix script has the sys_id or name "${id}".`);
        if (rows.length > 1) throw new Error(`More than one fix script is named "${id}" (${rows.map(row => row["sys_id"]).join(", ")}, ...); pass a sys_id.`);
        const [row] = rows;
        if (!row["script"]?.trim()) throw new Error(`Fix script "${row["name"]}" has no script to run.`);
        return {
            sysId: row["sys_id"], name: row["name"], scope: row["sys_scope"] || "global", script: row["script"], updatedOn: row["sys_updated_on"] ?? "",
            recordForRollback: row["record_for_rollback"] === "true", unloadable: row["unloadable"] === "true"
        };
    }

    /**
     * Run a planned fix script, unchanged, once. Needs `execute`, and `write` when the script writes.
     *
     * @throws `ScriptScopeError` when scripts cannot run in its scope (a store application); `ScriptStoppedError` when it
     *         was stopped by the timeout or the signal
     */
    public async run(plan: FixScriptPlan, options: FixScriptRunOptions = {}): Promise<FixScriptRunResult> {
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const result = await new BackgroundScriptExecutor(this._instance, plan.scope).executeScript(plan.script, plan.scope, this._instance, {
            recordForRollback: plan.recordForRollback, quotaManagedTransaction: true, timeoutMs, signal: options.signal
        });
        return {
            ...plan, output: result.consoleResult, executionHistoryId: result.executionHistoryId, platformError: result.platformError,
            cancelledByPlatform: result.cancelledByPlatform,
            warnings: timeoutMs > LOAD_BALANCER_MS ? ["ServiceNow's load balancers drop a request after about five minutes, so a longer script can run on without its result."] : []
        };
    }
}
