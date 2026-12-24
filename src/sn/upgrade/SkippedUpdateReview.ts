import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { isRecordRevertError } from "../../exception/RecordRevertError";
import { Logger } from "../../util/Logger";
import { SYS_ID, TABLE_NAME, TableReader, checkedLimit } from "../internal/TableReader";
import type { FieldPair } from "../internal/TableReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";
import { RecordVersionManager } from "../updateset/RecordVersionManager";
import type { ApplyRevertOptions } from "../updateset/RecordVersionManager";
import type { RevertPlan, RevertResult } from "../updateset/RecordVersionModels";

/** One customized file that an upgrade or application update skipped (`sys_upgrade_history_log`). */
export interface SkippedFinding {
    sysId: string;
    /** Update name of the file, for example `sys_script_<sys_id>`. */
    updateName: string;
    /** What the platform calls it. */
    name: string;
    type: string;
    /** `4` Skipped, `104` Skipped (second pass), `9` Skipped Error, `10` Skipped Manual Merge, `11` Skipped Apply Once. */
    disposition: string;
    dispositionLabel: string;
    /** `not_reviewed`, or empty, until it is reviewed. */
    resolution: string;
    /** The upgrade (`sys_upgrade_history`) that skipped it. */
    upgrade: { sysId: string; name: string };
    /** True when the skipped version differs from what the instance has. */
    changed: boolean;
    /** Counts the changes of the finding itself. */
    modCount: string;
}

/** A finding with what going back to the installed version would change. */
export interface SkippedReview {
    finding: SkippedFinding;
    /** The record; null when it is gone or cannot be told from the update name. */
    record: { table: string; sysId: string } | null;
    /** What a revert would change, from `RecordVersionManager.planRevert`; null when it cannot be reverted. */
    revert: RevertPlan | null;
    /** Why it cannot be reverted. */
    problem?: string;
}

/** A decision that was read back. */
export interface SkippedDecisionResult {
    finding: SkippedFinding;
    decision: "retain" | "revert";
    /** With `revert`: what was reverted. */
    reverted?: RevertResult;
}

/**
 * `outcome_unknown`: the finding may have been changed. `reverted_not_marked`: the file was reverted, but the finding does
 * not say so. Every other reason: nothing was changed.
 */
export type SkippedUpdateErrorReason = "not_found" | "already_reviewed" | "changed_since_review" | "not_revertable" | "reverted_not_marked" | "outcome_unknown";

/** Thrown by {@link SkippedUpdateReview}. Recognise it by `code`, and branch on `reason`. */
export class SkippedUpdateError extends Error {
    /** Compare against an error you were handed: `err?.code === SkippedUpdateError.code`. */
    public static readonly code: string = "NEX_SKIPPED_UPDATE";
    /** The code as carried by an instance. */
    public readonly code: string = SkippedUpdateError.code;
    public readonly reason: SkippedUpdateErrorReason;

    public constructor(reason: SkippedUpdateErrorReason, message: string, options: { cause?: unknown } = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = new.target.name;
        this.reason = reason;
    }
}

/** Structural guard for {@link SkippedUpdateError}; works across copies of this package. */
export function isSkippedUpdateError(error: unknown): error is SkippedUpdateError {
    return error instanceof SkippedUpdateError || (error as { code?: unknown } | null | undefined)?.code === SkippedUpdateError.code;
}

const LOG = "sys_upgrade_history_log";
const FIELDS = "sys_id,file_name,target_name,type,disposition,resolution_status,upgrade_history,changed,sys_mod_count";
const SKIPPED = "4,104,9,10,11";
const OPEN = ["", "not_reviewed"];

/**
 * Reviews what upgrades skipped because it was customized: lists the open findings, shows what going back to the installed
 * version would change, and records the decision to keep the customization or to revert it.
 */
export class SkippedUpdateReview {
    private readonly _logger: Logger = new Logger("SkippedUpdateReview");
    private readonly _reader: TableReader;
    private readonly _versions: RecordVersionManager;

    /** @param _instance The instance that was upgraded. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
        this._versions = new RecordVersionManager(_instance);
    }

    /**
     * Findings that nobody reviewed yet, newest upgrade first. Reads only.
     *
     * @param options.includeUnchanged Also those whose skipped version equals what the instance has
     */
    public async list(options: { limit?: number; includeUnchanged?: boolean } = {}): Promise<{ findings: SkippedFinding[]; hasMore: boolean }> {
        const limit = checkedLimit(options.limit, 50, 500);
        const rows = await this._reader.pairs(LOG,
            `dispositionIN${SKIPPED}^resolution_statusIN,not_reviewed${options.includeUnchanged ? "" : "^changed=true"}^ORDERBYDESCsys_created_on^ORDERBYsys_id`, FIELDS, { limit: limit + 1 });
        const findings = rows.map(toFinding);
        // A query term on a field the user may not read is dropped by the platform, which would list reviewed ones too.
        if (findings.some(finding => !isOpen(finding) || (!options.includeUnchanged && !finding.changed))) throw new Error(`${LOG} answered with findings that were not asked for; you may not read all its fields.`);
        return { findings: findings.slice(0, limit), hasMore: findings.length > limit };
    }

    /** One finding, with what a revert to the installed version would change. Reads only. */
    public async review(findingSysId: string): Promise<SkippedReview> {
        const finding = await this._finding(findingSysId);
        const record = await this._record(finding.updateName);
        if (!record) return { finding, record, revert: null, problem: "The file is not on the instance, or cannot be told from its update name." };
        try {
            return { finding, record, revert: await this._versions.planRevert(record.table, record.sysId) };
        } catch (error) {
            if (!isRecordRevertError(error)) throw error;
            return { finding, record, revert: null, problem: error.message };
        }
    }

    /**
     * Keep the customization, and mark the finding as reviewed. Needs `write`.
     *
     * @param review From {@link review}
     */
    public async retain(review: SkippedReview): Promise<SkippedDecisionResult> {
        await this._unchanged(review);
        this._logger.info(`Retaining ${review.finding.updateName}`);
        const finding = await this._mark(review.finding, { resolution_status: "reviewed_retained" }, "outcome_unknown");
        return { finding, decision: "retain" };
    }

    /**
     * Go back to the installed version, and mark the finding as reviewed and reverted, as the platform's own "Revert to base
     * system" does. The revert is captured in the current update set and recorded for rollback. Needs `execute` and `write`.
     *
     * @param review From {@link review}
     * @throws SkippedUpdateError, or RecordRevertError from the revert itself
     */
    public async revert(review: SkippedReview, options: ApplyRevertOptions = {}): Promise<SkippedDecisionResult> {
        if (!review.revert) throw new SkippedUpdateError("not_revertable", `${review.finding.updateName} cannot be reverted. ${review.problem ?? ""}`.trim());
        if (review.finding.disposition !== "4") throw new SkippedUpdateError("not_revertable", `Only a file that was skipped can be reverted here; this one is "${review.finding.dispositionLabel}". Nothing was changed.`);
        await this._unchanged(review);
        const reverted = await this._versions.applyRevert(review.revert, options);
        const finding = await this._mark(review.finding, { disposition: "5", resolution_status: "reviewed_reverted" }, "reverted_not_marked");
        return { finding, decision: "revert", reverted };
    }

    private async _finding(sysId: string): Promise<SkippedFinding> {
        if (!SYS_ID.test(sysId)) throw new Error("The finding must be given by its 32-character lowercase sys_id");
        const [row] = await this._reader.pairs(LOG, `sys_id=${sysId}`, FIELDS, { limit: 1 });
        if (row?.["sys_id"]?.value !== sysId) throw new SkippedUpdateError("not_found", `There is no finding ${sysId}, or you may not read it.`);
        const finding = toFinding(row);
        if (!SKIPPED.split(",").includes(finding.disposition)) throw new SkippedUpdateError("not_found", `${finding.updateName} was not skipped: it is "${finding.dispositionLabel}".`);
        return finding;
    }

    private async _unchanged({ finding }: SkippedReview): Promise<void> {
        const now = await this._finding(finding.sysId);
        if (!isOpen(now)) throw new SkippedUpdateError("already_reviewed", `The finding was reviewed already: "${now.resolution}". Nothing was changed.`);
        if (now.modCount !== finding.modCount || now.updateName !== finding.updateName || now.disposition !== finding.disposition) {
            throw new SkippedUpdateError("changed_since_review", "The finding changed since it was reviewed. Nothing was changed; review it again.");
        }
    }

    /** Write the decision and read it back. */
    private async _mark(finding: SkippedFinding, fields: Record<string, string>, reason: SkippedUpdateErrorReason): Promise<SkippedFinding> {
        const done = reason === "reverted_not_marked" ? `${finding.updateName} was reverted, but its finding ${finding.sysId} is not marked as reverted` : `The decision about finding ${finding.sysId} is not proven`;
        let failure: unknown, row: Record<string, FieldPair> | undefined;
        try {
            await new TableAPIRequest(this._instance).patch(LOG, finding.sysId, fields, true);
        } catch (error) {
            if (isPolicyRefusal(error) && reason !== "reverted_not_marked") throw error;
            failure = error;
        }
        try {
            [row] = await this._reader.pairs(LOG, `sys_id=${finding.sysId}`, FIELDS, { limit: 1 });
        } catch (error) {
            throw new SkippedUpdateError(reason, `${done}: it could not be read back.`, { cause: error });
        }
        const wrong = Object.entries(fields).find(([field, value]) => row?.[field]?.value !== value);
        if (!row || wrong) throw new SkippedUpdateError(reason, `${done}${wrong ? `: ${wrong[0]} is "${row?.[wrong[0]]?.value ?? ""}"` : ""}.`, { cause: failure });
        return toFinding(row);
    }

    private async _record(updateName: string): Promise<SkippedReview["record"]> {
        if (!/^[A-Za-z0-9_.$-]+$/.test(updateName)) return null;
        const rows = await this._reader.rows("sys_metadata", `sys_update_name=${updateName}`, "sys_id,sys_class_name,sys_update_name", { limit: 2 });
        const [row] = rows;
        return rows.length === 1 && row["sys_update_name"] === updateName && TABLE_NAME.test(row["sys_class_name"] ?? "") ? { table: row["sys_class_name"], sysId: row["sys_id"] } : null;
    }
}

function isOpen(finding: SkippedFinding): boolean {
    return SKIPPED.split(",").includes(finding.disposition) && OPEN.includes(finding.resolution);
}

function toFinding(row: Record<string, FieldPair>): SkippedFinding {
    const value = (field: string): string => row[field]?.value ?? "", label = (field: string): string => row[field]?.display_value ?? "";
    return {
        sysId: value("sys_id"), updateName: value("file_name"), name: value("target_name"), type: value("type"), disposition: value("disposition"), dispositionLabel: label("disposition"),
        resolution: value("resolution_status"), upgrade: { sysId: value("upgrade_history"), name: label("upgrade_history") }, changed: value("changed") === "true", modCount: value("sys_mod_count")
    };
}
