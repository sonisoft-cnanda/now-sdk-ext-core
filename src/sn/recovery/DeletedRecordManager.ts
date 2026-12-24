import { RollbackOutcomeUnknownError } from "../../exception/RollbackOutcomeUnknownError";
import { Logger } from "../../util/Logger";
import { sinceClause } from "../../util/TimeWindow";
import { exactMatchQueryProblem } from "../flow/authoring/FlowAuthoringModels";
import { SYS_ID, TABLE_NAME, TableReader, checkedLimit } from "../internal/TableReader";
import { RollbackWorkerClient } from "../rollback/internal/RollbackWorkerClient";
import type { ScriptRollbackOptions } from "../rollback/ScriptRollbackManager";
import { MarkerScriptRunner } from "../script/internal/MarkerScriptRunner";
import type { ServiceNowInstance } from "../ServiceNowInstance";
import type {
    DeletedRecordAuditEntry, DeletedRecordEntry, DeleteRecoveryState, ListDeletedOptions, ListDeletedResult, RelatedUndeletePlan, RelatedUndeleteResult,
    UndeleteOptions, UndeleteResult
} from "./DeletedRecordModels";

const MARKER = "NEX_UNDELETE:";
const CHUNK = 100;
const NOTHING_FOUND = "No deletion was found, which does not prove there was none: only admins can read sys_audit_delete, tables that are " +
    "not audited keep no entry, a restored record's entry is removed, and deletions are kept under the record's own class (incident, not task).";

interface UndeleteEnvelope {
    dispatched?: boolean;
    refusal?: string;
    error?: string;
}

/**
 * Finds deleted records and restores them, as the "Undelete Record" and "Undelete With Related" actions on Deleted
 * Records do. Both need the admin role.
 */
export class DeletedRecordManager {
    private readonly _logger: Logger = new Logger("DeletedRecordManager");
    private readonly _reader: TableReader;
    private readonly _worker: RollbackWorkerClient;

    /** @param _instance The instance the records were deleted on. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
        this._worker = new RollbackWorkerClient(_instance);
    }

    /** List deletions, newest first, with whether each record is back and whether its cascade can be restored. Reads only. */
    public async listDeleted(options: ListDeletedOptions = {}): Promise<ListDeletedResult> {
        const limit = checkedLimit(options.limit, 20, 200);
        if (options.table !== undefined && !TABLE_NAME.test(options.table)) throw new Error("table must be a table name");
        if (options.deletedBy !== undefined) {
            const problem = exactMatchQueryProblem(options.deletedBy);
            if (problem) throw new Error(`deletedBy is not usable: ${problem}`);
        }
        const query = [
            options.table && `tablename=${options.table}`, options.deletedBy && `sys_created_by=${options.deletedBy}`,
            options.since !== undefined && sinceClause(options.since), options.query, "ORDERBYDESCsys_created_on"
        ].filter(Boolean).join("^");
        const rows = await this._reader.rows("sys_audit_delete", query,
            "sys_id,tablename,documentkey,display_value,delete_recovery,sys_created_by,sys_created_on", { limit: limit + 1, noCount: true });
        const page = rows.slice(0, limit);
        if (page.some(row => !SYS_ID.test(row["sys_id"] ?? ""))) throw new Error("sys_audit_delete returned a row without a sys_id.");

        const [existing, recoveries] = [await this._existing(page), await this._recoveries(page.map(row => row["delete_recovery"]))];
        const records = page.map((row): DeletedRecordEntry => {
            const found = existing.get(row["tablename"]);
            return {
                auditDeleteSysId: row["sys_id"], table: row["tablename"] ?? "", sysId: row["documentkey"] ?? "", displayValue: row["display_value"] ?? "",
                deletedBy: row["sys_created_by"] ?? "", deletedOn: row["sys_created_on"] ?? "",
                back: found instanceof Set ? found.has(row["documentkey"]) : null,
                ...(found instanceof Set ? {} : { backError: found ?? "the entry names no usable table or sys_id" }),
                deleteRecovery: row["delete_recovery"] ? recoveries.get(row["delete_recovery"]) ?? null : null
            };
        });
        return { query, records, hasMore: rows.length > limit, ...(records.length ? {} : { visibility: NOTHING_FOUND }) };
    }

    /**
     * The newest deletion of one record. Reads only.
     *
     * @param table The record's own class
     * @throws Error when there is none this user can read, or the record exists
     */
    public async findDeleted(table: string, sysId: string): Promise<DeletedRecordAuditEntry> {
        if (!TABLE_NAME.test(table)) throw new Error("table must be a table name");
        if (!SYS_ID.test(sysId)) throw new Error("sysId must be a 32-character lowercase sys_id");
        // First: the platform removes a deletion's entry when it restores the record, so "no entry" would hide the reason.
        if (await this._reader.exists(table, sysId)) throw new Error(`${table} ${sysId} already exists. Nothing was changed.`);
        const [row] = await this._reader.rows("sys_audit_delete", `tablename=${table}^documentkey=${sysId}^ORDERBYDESCsys_created_on`,
            "sys_id,tablename,documentkey,display_value,sys_created_on,sys_created_by,delete_recovery,payload", { limit: 1, noCount: true });
        if (!row) throw new Error(`No deletion of ${table} ${sysId} was found. ${NOTHING_FOUND}`);
        if (!SYS_ID.test(row["sys_id"] ?? "") || row["tablename"] !== table || row["documentkey"] !== sysId) throw new Error("sys_audit_delete answered about another record.");
        return {
            sysId: row["sys_id"], table, documentKey: sysId, displayValue: row["display_value"] ?? "", deletedOn: row["sys_created_on"] ?? "",
            deletedBy: row["sys_created_by"] ?? "", deleteRecoverySysId: row["delete_recovery"] || null,
            // The payload itself is not returned: it holds every field of the record, credentials included.
            scope: /<sys_scope(?:\s[^>]*)?>([^<]*)<\/sys_scope>/.exec(row["payload"] ?? "")?.[1] || null
        };
    }

    /**
     * Restore a deleted record, with its sys_id. It is an insert, so business rules run. Attachments, records the delete
     * cascaded to and references it cleared are not restored; see {@link undeleteWithRelated}. Never retried.
     * Needs `execute` and `write`.
     *
     * @param entry From {@link findDeleted}
     * @throws Error when it is refused and nothing was changed; `RollbackOutcomeUnknownError` when it ran but is not proven;
     *         `ScriptStoppedError` when stopped
     */
    public async undelete(entry: DeletedRecordAuditEntry, options: UndeleteOptions = {}): Promise<UndeleteResult> {
        const { table, documentKey } = entry;
        this._checkIds(table, documentKey, entry.sysId);
        const literal = (value: string): string => MarkerScriptRunner.literal(value);
        const script = `(function () {
  var out = { dispatched: false };
  var entry = new GlideRecord('sys_audit_delete'), record = new GlideRecord(${literal(table)});
  if (!gs.hasRole('admin')) out.refusal = 'the admin role is required';
  else if (!record.isValid()) out.refusal = 'the table does not exist';
  else if (record.get(${literal(documentKey)})) out.refusal = 'the record already exists';
  else if (!entry.get(${literal(entry.sysId)}) || entry.getValue('tablename') != ${literal(table)} || entry.getValue('documentkey') != ${literal(documentKey)}) out.refusal = 'the deletion entry changed or cannot be read';
  else {
    out.dispatched = true;
    try { new GlideAuditDelete().undelete(${literal(entry.sysId)}); } catch (e) { out.error = String(e && e.message ? e.message : e); }
  }
  gs.print(${literal(MARKER)} + JSON.stringify(out));
})();`;
        this._logger.info(`Restoring ${table} ${documentKey}`);
        const run = await new MarkerScriptRunner(this._instance).run<UndeleteEnvelope>({
            script, marker: MARKER, declaredVerbs: ["write"], timeoutMs: options.timeoutMs ?? 240_000, signal: options.signal
        });
        const answer = run.status === "ok" ? run.envelope : undefined;
        if (answer?.refusal) throw new Error(`${table} ${documentKey} was not restored: ${answer.refusal}. Nothing was changed.`);
        // The script cannot tell whether the undelete worked, so only the read-back decides.
        const unproven = (problem: string, cause?: unknown): RollbackOutcomeUnknownError =>
            new RollbackOutcomeUnknownError({ problem, checkTable: table, checkSysId: documentKey }, { cause });
        let back: boolean;
        try {
            back = await this._reader.exists(table, documentKey);
        } catch (error) {
            throw unproven(`The restore of ${table} ${documentKey} ran but the record could not be read back.`, error);
        }
        if (!back) {
            const why = answer?.error ?? run.raw.platformError;
            throw unproven((answer ? `${table} ${documentKey} is not there after the restore ran` : `The restore of ${table} ${documentKey} gave no readable answer`) + `${why ? ` (${why})` : ""}.`);
        }
        return {
            restored: true, table, sysId: documentKey, displayValue: entry.displayValue, auditDeleteSysId: entry.sysId, deletedOn: entry.deletedOn,
            deletedBy: entry.deletedBy, executionId: run.executionId ?? null
        };
    }

    /**
     * What restoring a record together with everything its deletion cascaded to would revert. Reads only.
     *
     * @throws Error when the deletion recorded no cascade: only a delete by server-side script does (a background script,
     *         a business rule, a form or list), not one through the Table API; and the platform purges the recording after some days
     */
    public async previewUndeleteWithRelated(entry: DeletedRecordAuditEntry): Promise<RelatedUndeletePlan> {
        this._checkIds(entry.table, entry.documentKey, entry.sysId);
        const id = entry.deleteRecoverySysId;
        if (!id) throw new Error("This deletion recorded no cascade to restore: only a delete by server-side script does. Restore the record alone instead.");
        const recovery = (await this._recoveries([id])).get(id);
        if (!recovery?.found) throw new Error(`Delete recovery ${id} can no longer be read; the platform keeps them for some days only. Restore the record alone instead.`);
        const context = recovery.rollbackContext;
        if (!context) throw new Error(`The rollback context of delete recovery ${id} can no longer be read. Restore the record alone instead.`);
        const operations = await this._pending(context.sysId, entry.sysId);
        if (!operations.length) throw new Error("Nothing of this deletion is left to restore.");
        return {
            table: entry.table, sysId: entry.documentKey, displayValue: entry.displayValue, auditDeleteSysId: entry.sysId, deletedOn: entry.deletedOn, deletedBy: entry.deletedBy,
            deleteRecovery: { sysId: id, state: recovery.state ?? "" }, rollbackContext: context, operations, total: operations.reduce((sum, { count }) => sum + count, 0)
        };
    }

    /**
     * Restore a record together with everything its deletion cascaded to, with the platform's own worker, once. Success
     * needs the record read back and no recorded operation left pending. Needs `write`, not `execute`.
     *
     * @param plan From {@link previewUndeleteWithRelated}
     * @throws Error when it is refused before anything was started; `RollbackOutcomeUnknownError` for every failure after
     */
    public async undeleteWithRelated(plan: RelatedUndeletePlan, options: ScriptRollbackOptions = {}): Promise<RelatedUndeleteResult> {
        this._checkIds(plan.table, plan.sysId, plan.auditDeleteSysId, plan.deleteRecovery.sysId, plan.rollbackContext.sysId);
        const pending = await this._pending(plan.rollbackContext.sysId, plan.auditDeleteSysId);
        if (JSON.stringify(pending) !== JSON.stringify(plan.operations)) throw new Error("What is left to restore differs from the plan. Nothing was changed; preview again.");
        await this._worker.requireAdmin();
        const check = { table: "sys_delete_recovery", sysId: plan.deleteRecovery.sysId };
        this._logger.info(`Restoring ${plan.table} ${plan.sysId} with related records (${plan.total} operations)`);
        const progressId = await this._worker.start({ sysparm_ajax_processor_audit_delete_id: plan.auditDeleteSysId }, check, options);
        const unproven = (problem: string, cause?: unknown): RollbackOutcomeUnknownError =>
            new RollbackOutcomeUnknownError({ problem, checkTable: check.table, checkSysId: check.sysId, progressId }, { cause });
        let back: boolean, left: RelatedUndeletePlan["operations"];
        try {
            [back, left] = [await this._reader.exists(plan.table, plan.sysId), await this._pending(plan.rollbackContext.sysId, plan.auditDeleteSysId)];
        } catch (error) {
            throw unproven(`The worker finished but ${plan.table} ${plan.sysId} could not be checked.`, error);
        }
        if (!back) throw unproven(`The worker finished but ${plan.table} ${plan.sysId} is not there.`);
        if (left.length) {
            throw unproven(`${plan.table} ${plan.sysId} is back, but not everything its deletion cascaded to: ${left.map(o => `${o.table} ${o.operation} ${o.count}`).join(", ")} left.`);
        }
        return { ...plan, restored: true, progressId };
    }

    /** Recorded operations of this delete, and of everything it cascaded to, that are not recovered. */
    private async _pending(contextId: string, auditId: string): Promise<RelatedUndeletePlan["operations"]> {
        return this._worker.countOperations(`context=${contextId}^audit_delete=${auditId}^ORaudit_delete_pathLIKE${auditId}^recovered!=true^ORrecoveredISEMPTY`);
    }

    /** Per table: the sys_ids that exist, or why that is not known. */
    private async _existing(rows: Array<Record<string, string>>): Promise<Map<string, Set<string> | string>> {
        const byTable = new Map<string, string[]>();
        for (const row of rows) {
            if (TABLE_NAME.test(row["tablename"] ?? "") && SYS_ID.test(row["documentkey"] ?? "")) byTable.set(row["tablename"], [...byTable.get(row["tablename"]) ?? [], row["documentkey"]]);
        }
        const existing = new Map<string, Set<string> | string>();
        for (const [table, ids] of byTable) {
            try {
                existing.set(table, new Set((await this._byIds(table, ids, "sys_id")).map(row => row["sys_id"])));
            } catch (error) {
                existing.set(table, error instanceof Error ? error.message : String(error));
            }
        }
        return existing;
    }

    private async _recoveries(ids: Array<string | undefined>): Promise<Map<string, DeleteRecoveryState>> {
        const wanted = [...new Set(ids.filter((id): id is string => SYS_ID.test(id ?? "")))];
        const recoveries = await this._byIds("sys_delete_recovery", wanted, "sys_id,state,rollback_context");
        const contexts = await this._byIds("sys_rollback_context", recoveries.map(row => row["rollback_context"]).filter(id => SYS_ID.test(id ?? "")), "sys_id,number,state");
        return new Map(wanted.map(id => {
            const row = recoveries.find(entry => entry["sys_id"] === id);
            const context = row && contexts.find(entry => entry["sys_id"] === row["rollback_context"]);
            return [id, {
                sysId: id, found: row !== undefined, state: row?.["state"] ?? null,
                rollbackContext: context ? { sysId: context["sys_id"], number: context["number"] ?? "", state: context["state"] ?? "" } : null,
                recoverable: context?.["state"] === "recorded" && row?.["state"] !== "recovered"
            }];
        }));
    }

    private async _byIds(table: string, ids: string[], fields: string): Promise<Array<Record<string, string>>> {
        const unique = [...new Set(ids)], rows: Array<Record<string, string>> = [];
        for (let i = 0; i < unique.length; i += CHUNK) {
            const chunk = unique.slice(i, i + CHUNK);
            rows.push(...await this._reader.rows(table, `sys_idIN${chunk.join(",")}`, fields, { limit: chunk.length, noCount: true }));
        }
        return rows;
    }

    /** These go into a script or a request that changes data, whatever the caller passed as the plan. */
    private _checkIds(table: string, ...ids: string[]): void {
        if (!TABLE_NAME.test(table)) throw new Error("table must be a table name. Nothing was changed.");
        if (!ids.every(id => SYS_ID.test(id))) throw new Error("A sys_id is not valid. Nothing was changed.");
    }
}
