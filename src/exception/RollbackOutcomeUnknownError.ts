/**
 * Thrown when a rollback was started and its outcome is not proven: the answer was lost, its tracker failed or could not
 * be read, or the read-back does not show it. The rollback may have been applied, in part or in full, or still be
 * running. Check the record it names; do not start it again.
 */
export class RollbackOutcomeUnknownError extends Error {
    /** Compare against an error you were handed: `err?.code === RollbackOutcomeUnknownError.code`. */
    public static readonly code: string = "NEX_ROLLBACK_OUTCOME_UNKNOWN";
    /** The code as carried by an instance. */
    public readonly code: string = RollbackOutcomeUnknownError.code;
    /** The worker's `sys_execution_tracker` sys_id, when the instance gave one. */
    public readonly progressId?: string;
    /** Where to look: the table and sys_id whose state tells whether the rollback happened. */
    public readonly checkTable: string;
    public readonly checkSysId: string;

    public constructor(details: { problem: string; checkTable: string; checkSysId: string; progressId?: string }, options: { cause?: unknown } = {}) {
        super(`${details.problem} The rollback was started and may have been applied. Check ${details.checkTable} ${details.checkSysId}` +
            `${details.progressId ? ` and sys_execution_tracker ${details.progressId}` : ""}; do not run it again before you have.`,
            options.cause === undefined ? undefined : { cause: options.cause });
        this.name = new.target.name;
        this.checkTable = details.checkTable;
        this.checkSysId = details.checkSysId;
        if (details.progressId) this.progressId = details.progressId;
    }
}

/** Structural guard for {@link RollbackOutcomeUnknownError}; works across copies of this package. */
export function isRollbackOutcomeUnknownError(error: unknown): error is RollbackOutcomeUnknownError {
    return error instanceof RollbackOutcomeUnknownError || (error as { code?: unknown } | null | undefined)?.code === RollbackOutcomeUnknownError.code;
}
