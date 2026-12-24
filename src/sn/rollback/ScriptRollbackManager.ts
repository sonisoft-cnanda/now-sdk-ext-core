import { RollbackOutcomeUnknownError } from "../../exception/RollbackOutcomeUnknownError";
import { Logger } from "../../util/Logger";
import type { ServiceNowInstance } from "../ServiceNowInstance";
import { RollbackWorkerClient, SYS_ID } from "./internal/RollbackWorkerClient";

/** Operations a rollback context recorded, by table. */
export interface ScriptRollbackOperation {
    table: string;
    /** `insert`, `update` or `delete`, as recorded. */
    operation: string;
    count: number;
}

/** What rolling back a script run would revert. */
export interface ScriptRollbackPlan {
    /** `sys_script_execution_history` sys_id. */
    executionId: string;
    /** When the script ran, UTC. */
    started: string;
    /** User name of who ran it; the user's sys_id when that cannot be read. */
    executedBy: string;
    script: string;
    rollbackContext: { sysId: string; number: string; state: string };
    operations: ScriptRollbackOperation[];
    /** Sum of `operations`. */
    total: number;
}

/** A rollback that is proven done: the worker succeeded and the context reads `rolled_back`. */
export interface ScriptRollbackResult extends ScriptRollbackPlan {
    /** `sys_execution_tracker` sys_id of the worker. */
    progressId: string;
    rolledBack: true;
}

/** Options of {@link ScriptRollbackManager.runRollback}. */
export interface ScriptRollbackOptions {
    /** How long to follow the rollback, 1000 to 3600000 ms. Default 120000. It carries on by itself after that. */
    timeoutMs?: number;
    /** Stop following. The rollback is not stopped. */
    signal?: AbortSignal;
    /** Milliseconds between progress reads. Default 2000. */
    pollIntervalMs?: number;
    /** For tests. */
    sleep?: (ms: number) => Promise<void>;
    /** For tests. */
    now?: () => number;
}

/**
 * Undoes a background script run that was recorded for rollback (`executeScript` with `recordForRollback`), as the
 * platform's "Rollback Script Execution" action does. Records that anything else has changed since are left as they are.
 */
export class ScriptRollbackManager {
    private readonly _logger: Logger = new Logger("ScriptRollbackManager");
    private readonly _worker: RollbackWorkerClient;

    /** @param instance The instance the script ran on. */
    public constructor(instance: ServiceNowInstance) {
        this._worker = new RollbackWorkerClient(instance);
    }

    /**
     * What a rollback would revert. Reads only.
     *
     * @param executionId The run's `executionHistoryId`
     * @throws Error when the run cannot be rolled back: not found, not recorded, wrote nothing, or already rolled back
     */
    public async previewRollback(executionId: string): Promise<ScriptRollbackPlan> {
        if (!SYS_ID.test(executionId)) throw new Error("executionId must be a 32-character lowercase sys_id");
        const [run] = await this._worker.rows("sys_script_execution_history", `sys_id=${executionId}`, "sys_id,script,executed_by,executed_by.user_name,started,rollback_context", 1);
        if (!run || run["sys_id"] !== executionId) throw new Error(`No script execution ${executionId} was found.`);
        const contextId = run["rollback_context"] ?? "";
        if (!contextId) throw new Error(`Execution ${executionId} has no rollback context: it was not recorded for rollback, or it wrote nothing.`);
        const context = await this._context(contextId);
        if (context.type !== "scripts_bg") throw new Error(`Rollback context ${contextId} is of type "${context.type}", not a background script's.`);
        if (context.state !== "recorded") {
            throw new Error(context.state === "rolled_back" ? `Execution ${executionId} was already rolled back.`
                : `Rollback context ${contextId} is in state "${context.state}"; only a recorded one can be rolled back.`);
        }
        const operations = await this._worker.countOperations(`context=${contextId}`);
        if (!operations.length) throw new Error(`Execution ${executionId} recorded no operations: there is nothing to roll back.`);
        return {
            executionId, started: run["started"] ?? "", executedBy: run["executed_by.user_name"] || run["executed_by"] || "", script: run["script"] ?? "",
            rollbackContext: { sysId: contextId, number: context.number, state: context.state }, operations,
            total: operations.reduce((sum, entry) => sum + entry.count, 0)
        };
    }

    /**
     * Roll the run back. Checks the plan and the admin role again, starts the platform's worker once, follows it, and reads
     * the context back. Needs `write`, not `execute`: it runs no caller code.
     *
     * @param plan From {@link previewRollback}
     * @throws Error when it is refused before anything was started; `RollbackOutcomeUnknownError` for every failure after
     */
    public async runRollback(plan: ScriptRollbackPlan, options: ScriptRollbackOptions = {}): Promise<ScriptRollbackResult> {
        const current = await this.previewRollback(plan.executionId);
        if (current.rollbackContext.sysId !== plan.rollbackContext?.sysId || JSON.stringify(current.operations) !== JSON.stringify(plan.operations)) {
            throw new Error("The recorded operations differ from the plan. Nothing was changed; preview again.");
        }
        await this._worker.requireAdmin();
        const { sysId } = current.rollbackContext;
        this._logger.info(`Rolling back script execution ${plan.executionId} (${current.total} operations)`);
        const progressId = await this._worker.start({ sysparm_ajax_processor_context_id: sysId }, { table: "sys_rollback_context", sysId }, options);
        const unproven = (problem: string, cause?: unknown): RollbackOutcomeUnknownError =>
            new RollbackOutcomeUnknownError({ problem, checkTable: "sys_rollback_context", checkSysId: sysId, progressId }, { cause });
        let after: { state: string };
        try {
            after = await this._context(sysId);
        } catch (error) {
            throw unproven("The worker finished but the rollback context could not be read back.", error);
        }
        if (after.state !== "rolled_back") throw unproven(`The worker finished but the rollback context is in state "${after.state}".`);
        return { ...current, rollbackContext: { ...current.rollbackContext, state: after.state }, progressId, rolledBack: true };
    }

    private async _context(sysId: string): Promise<{ number: string; state: string; type: string }> {
        if (!SYS_ID.test(sysId)) throw new Error("The rollback context reference is not a sys_id.");
        const [row] = await this._worker.rows("sys_rollback_context", `sys_id=${sysId}`, "sys_id,number,state,type", 1);
        if (!row || row["sys_id"] !== sysId) throw new Error(`Rollback context ${sysId} was not found.`);
        return { number: row["number"] ?? "", state: row["state"] ?? "", type: row["type"] ?? "" };
    }
}
