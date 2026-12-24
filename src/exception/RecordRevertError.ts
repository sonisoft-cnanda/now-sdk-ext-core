/**
 * Why a revert did not happen, or is not proven.
 * - `outcome_unknown`: it was started and may have been applied, in part or in full. Look at the versions before trying again.
 * - every other reason: nothing was changed.
 */
export type RecordRevertReason = "no_versions" | "no_base" | "no_such_version" | "at_target" | "choice_row" | "deletes_record" | "hidden_row" | "changed_since_plan"
    | "refused_by_platform" | "outcome_unknown";

/** Thrown by `RecordVersionManager.planRevert` and `applyRevert`. Recognise it by `code`, and branch on `reason`. */
export class RecordRevertError extends Error {
    /** Compare against an error you were handed: `err?.code === RecordRevertError.code`. */
    public static readonly code: string = "NEX_RECORD_REVERT";
    /** The code as carried by an instance. */
    public readonly code: string = RecordRevertError.code;
    public readonly reason: RecordRevertReason;
    /** The script run, recorded for rollback, when one was started. */
    public readonly executionId?: string;

    public constructor(reason: RecordRevertReason, message: string, options: { executionId?: string; cause?: unknown } = {}) {
        const outcome = reason === "outcome_unknown" ? "The record may have been changed: look at its versions before trying again." : "Nothing was changed.";
        super(`${message} ${outcome}`, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = new.target.name;
        this.reason = reason;
        if (options.executionId) this.executionId = options.executionId;
    }
}

/** Structural guard for {@link RecordRevertError}; works across copies of this package. */
export function isRecordRevertError(error: unknown): error is RecordRevertError {
    return error instanceof RecordRevertError || (error as { code?: unknown } | null | undefined)?.code === RecordRevertError.code;
}
