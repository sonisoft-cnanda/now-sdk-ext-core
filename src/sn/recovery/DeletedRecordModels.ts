import type { ScriptRollbackOperation } from "../rollback/ScriptRollbackManager";

/** Options of `DeletedRecordManager.listDeleted`. */
export interface ListDeletedOptions {
    /** The record's own class (`incident`, not `task`): that is what deletions are kept under. */
    table?: string;
    /** User name of who deleted it. */
    deletedBy?: string;
    /** `30m`, `2h`, `7d`, or a UTC date or date-time. */
    since?: string;
    /** An extra encoded query on `sys_audit_delete`, appended as it is. */
    query?: string;
    /** 1 to 200, default 20. */
    limit?: number;
}

/** What a script delete recorded about its cascade. */
export interface DeleteRecoveryState {
    sysId: string;
    /** False when the recovery is no longer readable (the platform purges them after some days). */
    found: boolean;
    state: string | null;
    rollbackContext: { sysId: string; number: string; state: string } | null;
    /** Whether `previewUndeleteWithRelated` should find something to restore. */
    recoverable: boolean;
}

/** One deletion. */
export interface DeletedRecordEntry {
    /** `sys_audit_delete` sys_id. */
    auditDeleteSysId: string;
    table: string;
    sysId: string;
    displayValue: string;
    deletedBy: string;
    /** UTC. */
    deletedOn: string;
    /** True when a record with this sys_id exists again, false when not, null when its table could not be read. */
    back: boolean | null;
    backError?: string;
    /** Null when the deletion recorded none, as for a delete through the Table API. */
    deleteRecovery: DeleteRecoveryState | null;
}

/** Result of `DeletedRecordManager.listDeleted`. */
export interface ListDeletedResult {
    /** The encoded query that was used. */
    query: string;
    /** Newest first. */
    records: DeletedRecordEntry[];
    hasMore: boolean;
    /** Present when nothing was found: why that proves nothing. */
    visibility?: string;
}

/** The newest deletion of one record that does not exist now; from `DeletedRecordManager.findDeleted`. */
export interface DeletedRecordAuditEntry {
    /** `sys_audit_delete` sys_id. */
    sysId: string;
    table: string;
    documentKey: string;
    displayValue: string;
    /** UTC. */
    deletedOn: string;
    deletedBy: string;
    deleteRecoverySysId: string | null;
    /** The deleted record's application (`sys_scope`), null when it had none. */
    scope: string | null;
}

/** Options of `DeletedRecordManager.undelete`. */
export interface UndeleteOptions {
    /** Cancel the restore on the instance after this long, 1000 to 14400000 ms. Default 240000. */
    timeoutMs?: number;
    signal?: AbortSignal;
}

/** A restore that is proven: the record was read back. */
export interface UndeleteResult {
    restored: true;
    table: string;
    sysId: string;
    displayValue: string;
    auditDeleteSysId: string;
    deletedOn: string;
    deletedBy: string;
    executionId: string | null;
}

/** What restoring a record with everything its deletion cascaded to would revert. */
export interface RelatedUndeletePlan {
    table: string;
    sysId: string;
    displayValue: string;
    auditDeleteSysId: string;
    deletedOn: string;
    deletedBy: string;
    deleteRecovery: { sysId: string; state: string };
    rollbackContext: { sysId: string; number: string; state: string };
    /** Recorded operations that are not recovered yet: deletes, and the references they cleared. */
    operations: ScriptRollbackOperation[];
    total: number;
}

/** A restore with the cascade that is proven: the record is back and nothing is left pending. */
export interface RelatedUndeleteResult extends RelatedUndeletePlan {
    restored: true;
    /** `sys_execution_tracker` sys_id of the worker. */
    progressId: string;
}
