import type { CicdFollowOptions } from "../internal/CicdClient";
import type { UpdateSetXmlInspection } from "./UpdateSetXml";

/** Options for the operations that are followed until they end. */
export type PromotionOptions = Pick<CicdFollowOptions, "timeoutMs" | "signal" | "onProgress">;

/** A Retrieved Update Set (`sys_remote_update_set`). */
export interface RetrievedUpdateSet {
    sysId: string;
    name: string;
    /** `loaded`, `previewed` or `committed`. */
    state: string;
    /** The set on the source instance. */
    remoteSysId: string;
    /** The local update set a commit made. */
    localUpdateSet: string | null;
    application: string;
}

/** An instance that update sets are retrieved from (`sys_update_set_source`). Credentials are never read. */
export interface UpdateSetSource {
    sysId: string;
    name: string;
    /** Without user info. */
    url: string;
    type: string;
    active: boolean;
}

/** One preview problem. */
export interface PreviewProblem {
    sysId: string;
    /** `error` or `warning`. */
    type: string;
    description: string;
    /** Empty until it is decided: then `ignored` (accepted), `skipped` or `skip_collision`. */
    status: string;
    decided: boolean;
    /** The update it is about; null for a problem of the whole set. */
    update: { sysId: string; name: string } | null;
    missing: { table: string; sysId: string } | null;
}

/** The problems of a set. */
export interface PreviewProblems {
    problems: PreviewProblem[];
    undecided: number;
    /** True when there are more than were read. */
    truncated: boolean;
}

/** One update of a set. */
export interface RetrievedUpdate {
    sysId: string;
    /** Update name, for example `sys_script_<sys_id>`. */
    name: string;
    /** For example "Business Rule". */
    type: string;
    targetName: string;
    /** `INSERT_OR_UPDATE` or `DELETE`. */
    action: string;
    /** What a commit does with it, as far as the preview says: `commit`, `skip`, `skip_collision`, or null before a preview. */
    proposedAction: string | null;
}

/** What a commit would apply. */
export interface RetrievedContents {
    set: RetrievedUpdateSet;
    /** Up to 2000. */
    updates: RetrievedUpdate[];
    /** Updates by type and action, without those that are skipped. */
    summary: Array<{ type: string; action: string; count: number }>;
    /** Updates that a commit leaves out. */
    skipped: number;
    /** True when there are more than were read. */
    truncated: boolean;
}

/** Result of `preview`. */
export interface PreviewResult extends PreviewProblems {
    set: RetrievedUpdateSet;
    /** Whether it can be committed now. */
    clean: boolean;
}

/** Result of `loadFromXml`. */
export interface LoadUpdateSetResult {
    set: RetrievedUpdateSet;
    inspection: UpdateSetXmlInspection;
    /** The set was on the instance already; nothing was sent. */
    alreadyLoaded: boolean;
    /** The upload failed, but the set is there all the same. */
    recoveredAfterError: boolean;
    /** Every update is there with the name and action of the file. */
    membersVerified: boolean;
}

/** `accept`: apply the update in spite of the problem. `skip`: leave the update out and keep what the instance has. */
export type ProblemDecision = "accept" | "skip";

/** What deciding a problem would do. */
export interface ProblemDecisionPlan {
    set: RetrievedUpdateSet;
    problem: PreviewProblem;
    decision: ProblemDecision;
    /** In words, for a person to agree with. */
    effect: string;
    /** It was decided this way before; nothing is left to do. */
    alreadyDecided: boolean;
    /** Other problems of the same update. */
    sameUpdate: PreviewProblem[];
    /** The instance's own form action that would run. */
    action: { sysId: string; name: string; sha256: string } | null;
}

/** A decision that was read back. */
export interface ProblemDecisionResult extends PreviewProblems {
    problem: PreviewProblem;
    decision: ProblemDecision;
    /** What a commit will do with the update: `commit`, `skip` or `skip_collision`. */
    proposedAction: string;
}

/**
 * `outcome_unknown`: something was started and may have been applied, or may still be running. Look at the set before
 * trying again. Every other reason: nothing was changed by this call, except where the message says otherwise.
 */
export type PromotionErrorReason = "invalid_xml" | "batch_not_supported" | "not_found" | "ambiguous" | "source_inactive" | "wrong_state" | "undecided_problems"
    | "identity_conflict" | "update_exists" | "forbidden" | "unavailable" | "rejected" | "failed" | "load_failed" | "load_mismatch" | "not_decidable" | "decided_otherwise"
    | "changed_since_plan" | "not_recorded" | "outcome_unknown";

/** Thrown by `RetrievedUpdateSetManager`. Recognise it by `code`, and branch on `reason`. */
export class UpdateSetPromotionError extends Error {
    /** Compare against an error you were handed: `err?.code === UpdateSetPromotionError.code`. */
    public static readonly code: string = "NEX_UPDATE_SET_PROMOTION";
    /** The code as carried by an instance. */
    public readonly code: string = UpdateSetPromotionError.code;
    public readonly reason: PromotionErrorReason;
    /** The set to look at. */
    public readonly setSysId?: string;
    /** The operation's `sys_execution_tracker` sys_id, when there is one. */
    public readonly progressId?: string;

    public constructor(reason: PromotionErrorReason, message: string, options: { setSysId?: string; progressId?: string; cause?: unknown } = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = new.target.name;
        this.reason = reason;
        if (options.setSysId) this.setSysId = options.setSysId;
        if (options.progressId) this.progressId = options.progressId;
    }
}

/** Structural guard for {@link UpdateSetPromotionError}; works across copies of this package. */
export function isUpdateSetPromotionError(error: unknown): error is UpdateSetPromotionError {
    return error instanceof UpdateSetPromotionError || (error as { code?: unknown } | null | undefined)?.code === UpdateSetPromotionError.code;
}
