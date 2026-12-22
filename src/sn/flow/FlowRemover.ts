import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { AggregateQuery } from "../aggregate/AggregateQuery";
import { WorkingSetManager } from "../updateset/WorkingSetManager";
import { FlowSafeEdit, FlowSafeEditStatus } from "./FlowSafeEdit";
import { isFlowSysId } from "./authoring/FlowAuthoringModels";
import { httpStatusFromRequestError, summarizeRequestError } from "./ProcessFlowResult";

const FLOW_TABLE = "sys_hub_flow";
const SNAPSHOT_TABLE = "sys_hub_flow_snapshot";
/** Snapshot rows read per pass; a flow has one per publish at most in practice. */
const MAX_SNAPSHOT_READ = 50;

// ================================================================
// Types
// ================================================================

/** Options for {@link FlowRemover.delete}. */
export interface DeleteFlowOptions {
    /** The flow's sys_id: exactly 32 lowercase hex characters. Names are not accepted. */
    flowSysId: string;
    /** Delete an active flow. Default false: an active flow is refused (`flow_active`). */
    allowActive?: boolean;
    /**
     * After the flow is confirmed gone, delete the `sys_hub_flow_snapshot` rows whose
     * `parent_flow` still names it, by exact sys_id. Default true.
     */
    removeSnapshots?: boolean;
}

/**
 * Rows a flow owns, by table. `null` when the count could not be read.
 * Counted through the aggregate API (`GET /api/now/stats/<table>?sysparm_count=true`).
 */
export interface FlowOwnedCounts {
    /** `sys_hub_flow_version` with `flow=<id>`. */
    versions: number | null;
    /** `sys_hub_trigger_instance_v2` with `flow=<id>`. */
    triggerInstances: number | null;
    /** `sys_hub_action_instance_v2` with `flow=<id>`. */
    actionInstances: number | null;
    /** `sys_hub_flow_logic_instance_v2` with `flow=<id>`. */
    logicInstances: number | null;
    /** `sys_hub_flow_stage` with `flow=<id>`. */
    stages: number | null;
    /** `sys_hub_flow_variable` with `model=<id>` (flow variables hang off `model`, not `flow`). */
    variables: number | null;
    /** `sys_hub_flow_snapshot` with `parent_flow=<id>` (the platform's cascade leaves these). */
    snapshots: number | null;
}

/** Table and reference field counted for each {@link FlowOwnedCounts} key. */
export const FLOW_INVENTORY_TABLES: Readonly<Record<keyof FlowOwnedCounts, { readonly table: string; readonly field: string }>> =
    Object.freeze({
        versions: Object.freeze({ table: "sys_hub_flow_version", field: "flow" }),
        triggerInstances: Object.freeze({ table: "sys_hub_trigger_instance_v2", field: "flow" }),
        actionInstances: Object.freeze({ table: "sys_hub_action_instance_v2", field: "flow" }),
        logicInstances: Object.freeze({ table: "sys_hub_flow_logic_instance_v2", field: "flow" }),
        stages: Object.freeze({ table: "sys_hub_flow_stage", field: "flow" }),
        variables: Object.freeze({ table: "sys_hub_flow_variable", field: "model" }),
        snapshots: Object.freeze({ table: SNAPSHOT_TABLE, field: "parent_flow" })
    });

/** The `sys_hub_flow` row as read before the delete. */
export interface DeletedFlowSummary {
    sysId: string;
    name: string;
    /** True when the row's `active` was `true` at read time. */
    active: boolean;
    /** Raw `status`, for example `draft` or `published`. */
    status: string;
    /** Raw `sys_scope`: `global` or an application sys_id. */
    scope: string;
    /** Display value of `sys_scope`, when the read returned one. */
    scopeName: string;
}

/** What happened to the `sys_hub_flow_snapshot` rows left behind by the delete. */
export interface FlowSnapshotCleanup {
    /** False when `removeSnapshots` was false; nothing was read or deleted. */
    attempted: boolean;
    /** Snapshot sys_ids found with `parent_flow=<id>` after the flow was gone. */
    found: string[];
    /** Sys_ids whose DELETE returned without an error. */
    deleted: string[];
    /** Sys_ids whose DELETE failed, with a summary of the error (no response body). */
    failed: Array<{ sysId: string; error: string }>;
    /** Sys_ids still present on the read-back after the deletes; null when that read failed. */
    remaining: string[] | null;
}

/** Result of {@link FlowRemover.delete}. Returned only when the flow is confirmed absent. */
export interface DeleteFlowResult {
    /** Always true: every failure before the flow is confirmed gone throws {@link FlowDeleteError}. */
    success: true;
    flow: DeletedFlowSummary;
    /** Owned rows counted before the delete. */
    owned: FlowOwnedCounts;
    /** Owned rows counted after the delete and the snapshot cleanup. */
    remaining: FlowOwnedCounts;
    /** True when any `remaining` count is above zero. A `null` count does not set it; see `warnings`. */
    orphaned: boolean;
    snapshots: FlowSnapshotCleanup;
    /** True when the caller's own Flow Designer edit session was released before the delete. */
    releasedOwnEditSession: boolean;
    /**
     * sys_id of the caller's current update set (read before the delete), where the platform
     * records the delete as a `DELETE` row. Not verified. Null when it could not be read.
     */
    updateSetSysId: string | null;
    /** HTTP status of a DELETE that reported a failure although the row is gone. */
    httpStatus?: number;
    /** Problems that do not undo the delete: unreadable counts, snapshot cleanup failures, and so on. */
    warnings: string[];
}

/**
 * Why {@link FlowRemover.delete} refused or failed.
 * - `invalid_input`: the sys_id is not 32 lowercase hex characters. Nothing was sent.
 * - `read_failed`: the flow row or its edit-session status could not be read. Nothing was changed.
 * - `flow_not_found`: no `sys_hub_flow` row with that sys_id. Nothing was changed.
 * - `flow_active`: the flow is active and `allowActive` was not set. Nothing was changed.
 * - `session_exists`: another user has the flow open in Flow Designer. Nothing was changed.
 * - `release_failed`: releasing the caller's own edit session failed. The flow was not deleted.
 * - `scope_refused`: the instance answered 403 and the row is still there; the flow belongs to
 *   another application scope (`detail.scope`). Nothing was deleted.
 * - `delete_failed`: the DELETE failed with another error and the row is still there.
 * - `still_present`: the DELETE returned but the row is still there.
 * - `unconfirmed`: the read-back after the DELETE failed; the flow may or may not be gone.
 */
export type FlowDeleteErrorCode =
    | "invalid_input"
    | "read_failed"
    | "flow_not_found"
    | "flow_active"
    | "session_exists"
    | "release_failed"
    | "scope_refused"
    | "delete_failed"
    | "still_present"
    | "unconfirmed";

/** Facts carried by a {@link FlowDeleteError}. */
export interface FlowDeleteErrorDetail {
    /** The flow's raw `sys_scope`, when it was read (always set for `scope_refused`). */
    scope?: string;
    /** Display name of the flow's scope, when it was read. */
    scopeName?: string;
    /** HTTP status of the failed request, when the request layer reported one. */
    httpStatus?: number;
    /** For `session_exists`: the user holding the edit session. */
    currentEditor?: string;
    /** Owned rows counted before the delete, when the delete was attempted. */
    owned?: FlowOwnedCounts;
    /** The underlying error. */
    cause?: unknown;
}

/** Typed failure from {@link FlowRemover.delete}. Policy refusals are never wrapped in it. */
export class FlowDeleteError extends Error {
    /** What went wrong; see {@link FlowDeleteErrorCode}. */
    public readonly code: FlowDeleteErrorCode;
    /** The flow the call was about (as given, even when invalid). */
    public readonly flowSysId: string;
    /** Extra facts (scope, HTTP status, editor, counts). */
    public readonly detail: FlowDeleteErrorDetail;

    public constructor(code: FlowDeleteErrorCode, flowSysId: string, message: string, detail: FlowDeleteErrorDetail = {}) {
        super(message, detail.cause === undefined ? undefined : { cause: detail.cause });
        this.name = "FlowDeleteError";
        this.code = code;
        this.flowSysId = flowSysId;
        const copy: FlowDeleteErrorDetail = { ...detail };
        delete copy.cause;
        this.detail = copy;
    }
}

// ================================================================
// Helpers
// ================================================================

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** Raw value of a Table API cell: `value` of a display_value=all cell, or the scalar itself. */
function rawCell(value: unknown): string {
    const record = asRecord(value);
    if (record) {
        const inner = record["value"];
        return typeof inner === "string" ? inner : "";
    }
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return "";
}

/** Display value of a display_value=all cell, else the raw value. */
function displayCell(value: unknown): string {
    const record = asRecord(value);
    if (record && typeof record["display_value"] === "string") return record["display_value"];
    return rawCell(value);
}

const INVENTORY_KEYS = Object.keys(FLOW_INVENTORY_TABLES) as Array<keyof FlowOwnedCounts>;

// ================================================================
// FlowRemover
// ================================================================

/**
 * Deletes a Flow Designer flow by exact sys_id, with an inventory of the rows it owned
 * before and after, and removes the `sys_hub_flow_snapshot` rows the platform leaves behind.
 *
 * An active flow is refused unless the caller allows it,
 * and a flow another user has open in Flow Designer is refused. Name resolution is the
 * caller's job. Policy refusals are always rethrown unchanged.
 */
export class FlowRemover {
    private _logger: Logger = new Logger("FlowRemover");
    private _instance: ServiceNowInstance;

    /** @param instance The instance every call is sent to. Sends nothing. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    /**
     * Count the rows `flowSysId` owns in each table of {@link FLOW_INVENTORY_TABLES}.
     *
     * Sends one `GET /api/now/stats/<table>?sysparm_count=true&sysparm_query=<field>=<id>` per
     * table (seven). A count that fails is `null`; only a policy refusal is thrown.
     *
     * @throws Error for an invalid sys_id (nothing is sent), or the policy refusal unchanged.
     */
    public async countOwned(flowSysId: string): Promise<FlowOwnedCounts> {
        this._assertSysId(flowSysId);
        const aggregate = new AggregateQuery(this._instance);
        const counts = {} as FlowOwnedCounts;
        for (const key of INVENTORY_KEYS) {
            const { table, field } = FLOW_INVENTORY_TABLES[key];
            try {
                counts[key] = await aggregate.count({ table, query: `${field}=${flowSysId}` });
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                this._logger.warn(`Counting ${table} for flow ${flowSysId} failed: ${summarizeRequestError(error)}`);
                counts[key] = null;
            }
        }
        return counts;
    }

    /**
     * Delete a flow by exact sys_id and prove it is gone.
     *
     * In order:
     * 1. Reads `sys_hub_flow` with `sys_id=<id>` (`sys_id,name,status,active,sys_scope`,
     *    display_value=all). `flow_not_found` when absent; `flow_active` when active and
     *    `allowActive` is not set.
     * 2. Reads the Flow Designer edit-session status (`FlowSafeEdit.readStatus`, a read).
     *    `session_exists` when another user is `currentEditor`. When the caller holds its own
     *    session (`canUserEdit:true`, no editor), releases it with `FlowSafeEdit.releaseOwn`.
     * 3. Counts owned rows ({@link countOwned}) and reads the current update set
     *    (`WorkingSetManager.getWorkingSet`); the delete is captured there as a `DELETE` row
     *    (seen live in FlowAuthoring_IT; not re-checked by this method).
     * 4. Sends `DELETE /api/now/table/sys_hub_flow/<id>` without a transaction scope (the spike
     *    deleted global flows, draft and published and active, that way), then reads
     *    `sys_hub_flow` with `sys_id=<id>`. A row still present is `scope_refused` after a 403
     *    (the platform only deletes flows in the session's application scope), `delete_failed`
     *    after another error, `still_present` otherwise; a failed read-back is `unconfirmed`.
     * 5. With `removeSnapshots` (default true): reads `sys_hub_flow_snapshot` with
     *    `parent_flow=<id>`, sends `DELETE /api/now/table/sys_hub_flow_snapshot/<sys_id>` for
     *    each, and reads them back. Failures here are warnings: the flow is already gone.
     * 6. Counts owned rows again; `orphaned` is true when any count is above zero.
     *
     * Deleting a flow in a scoped application was not tested live.
     *
     * @throws FlowDeleteError (see {@link FlowDeleteErrorCode}), or the policy refusal unchanged.
     */
    public async delete(options: DeleteFlowOptions): Promise<DeleteFlowResult> {
        const flowSysId = options?.flowSysId;
        this._assertSysId(flowSysId);
        const removeSnapshots = options.removeSnapshots ?? true;
        const warnings: string[] = [];

        const flow = await this._readFlow(flowSysId);
        if (flow.active && options.allowActive !== true) {
            throw new FlowDeleteError("flow_active", flowSysId,
                `Flow "${flow.name}" (${flowSysId}) is active. Deleting it stops it from running; pass allowActive: true to delete it anyway. ` +
                "Nothing was changed.",
                { scope: flow.scope, scopeName: flow.scopeName });
        }

        const releasedOwnEditSession = await this._clearEditSession(flowSysId, flow);

        const owned = await this.countOwned(flowSysId);
        this._warnUnreadable(owned, "before", warnings);
        const updateSetSysId = await this._currentUpdateSet(warnings);

        this._logger.info(`Deleting flow ${flowSysId} ("${flow.name}", scope ${flow.scope})`);
        const httpStatus = await this._deleteFlowRow(flowSysId, flow, owned, warnings);

        const snapshots = removeSnapshots
            ? await this._removeSnapshots(flowSysId, warnings)
            : { attempted: false, found: [], deleted: [], failed: [], remaining: null };

        const remaining = await this.countOwned(flowSysId);
        this._warnUnreadable(remaining, "after", warnings);
        const orphaned = INVENTORY_KEYS.some(key => (remaining[key] ?? 0) > 0);
        if (orphaned) {
            const left = INVENTORY_KEYS
                .filter(key => (remaining[key] ?? 0) > 0)
                .map(key => `${remaining[key]} ${FLOW_INVENTORY_TABLES[key].table}`);
            warnings.push(`Rows still name the deleted flow: ${left.join(", ")}.`);
        }

        this._logger.info(`Deleted flow ${flowSysId}${orphaned ? " (orphaned rows remain)" : ""}`);
        const result: DeleteFlowResult = {
            success: true,
            flow,
            owned,
            remaining,
            orphaned,
            snapshots,
            releasedOwnEditSession,
            updateSetSysId,
            warnings
        };
        if (httpStatus !== undefined) result.httpStatus = httpStatus;
        return result;
    }

    // ================================================================
    // Internals
    // ================================================================

    private _assertSysId(flowSysId: unknown): asserts flowSysId is string {
        if (!isFlowSysId(flowSysId)) {
            throw new FlowDeleteError("invalid_input", typeof flowSysId === "string" ? flowSysId : "",
                "Flow sys_id must be a 32-character lowercase hex sys_id; names are not accepted. Nothing was sent.");
        }
    }

    private async _readFlow(flowSysId: string): Promise<DeletedFlowSummary> {
        let rows: Array<Record<string, unknown>>;
        try {
            rows = await this._readRows(FLOW_TABLE, `sys_id=${flowSysId}`, "sys_id,name,status,active,sys_scope", 1, "all");
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowDeleteError("read_failed", flowSysId,
                `Reading flow ${flowSysId} failed (${summarizeRequestError(error)}). Nothing was changed.`,
                { httpStatus: httpStatusFromRequestError(error), cause: error });
        }
        const row = rows[0];
        if (!row || rawCell(row["sys_id"]) !== flowSysId) {
            throw new FlowDeleteError("flow_not_found", flowSysId, `Flow ${flowSysId} was not found. Nothing was changed.`);
        }
        return {
            sysId: flowSysId,
            name: displayCell(row["name"]),
            active: rawCell(row["active"]) === "true",
            status: rawCell(row["status"]),
            scope: rawCell(row["sys_scope"]),
            scopeName: displayCell(row["sys_scope"])
        };
    }

    /** Refuse another editor's session; release the caller's own. Returns true when released. */
    private async _clearEditSession(flowSysId: string, flow: DeletedFlowSummary): Promise<boolean> {
        const safeEdit = new FlowSafeEdit(this._instance);
        let status: FlowSafeEditStatus;
        try {
            status = await safeEdit.readStatus(flowSysId);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowDeleteError("read_failed", flowSysId,
                `Reading the Flow Designer edit session of flow ${flowSysId} failed (${summarizeRequestError(error)}), ` +
                "so it is not known whether someone has it open. Nothing was changed.",
                { scope: flow.scope, scopeName: flow.scopeName, cause: error });
        }
        if (status.currentEditor) {
            throw new FlowDeleteError("session_exists", flowSysId,
                `${status.currentEditor} has flow "${flow.name}" (${flowSysId}) open in Flow Designer. ` +
                "Ask them to close it before deleting. Nothing was changed.",
                { scope: flow.scope, scopeName: flow.scopeName, currentEditor: status.currentEditor });
        }
        if (!status.canUserEdit) {
            return false;
        }
        try {
            await safeEdit.releaseOwn(flowSysId);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowDeleteError("release_failed", flowSysId,
                `Releasing your own Flow Designer edit session on flow ${flowSysId} failed (${summarizeRequestError(error)}). ` +
                "The flow was not deleted.",
                { scope: flow.scope, scopeName: flow.scopeName, cause: error });
        }
        this._logger.info(`Released own edit session on flow ${flowSysId} before deleting it`);
        return true;
    }

    private async _currentUpdateSet(warnings: string[]): Promise<string | null> {
        try {
            const workingSet = await new WorkingSetManager(this._instance).getWorkingSet();
            const updateSet = workingSet?.updateSet;
            if (isFlowSysId(updateSet)) return updateSet;
            warnings.push("The current update set could not be determined; the delete is captured in whichever set is current.");
            return null;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            warnings.push(`The current update set could not be read (${summarizeRequestError(error)}).`);
            return null;
        }
    }

    /**
     * Send the DELETE and read the row back. Returns the HTTP status of a DELETE that failed
     * although the row is gone; throws when the row is still there or the read-back fails.
     */
    private async _deleteFlowRow(
        flowSysId: string,
        flow: DeletedFlowSummary,
        owned: FlowOwnedCounts,
        warnings: string[]
    ): Promise<number | undefined> {
        let deleteError: unknown;
        let httpStatus: number | undefined;
        try {
            await new TableAPIRequest(this._instance).delete<unknown>(FLOW_TABLE, flowSysId);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            deleteError = error;
            httpStatus = httpStatusFromRequestError(error);
        }

        const scopeText = flow.scopeName && flow.scopeName !== flow.scope ? `"${flow.scopeName}" (${flow.scope})` : flow.scope || "unknown";
        const facts: FlowDeleteErrorDetail = { scope: flow.scope, scopeName: flow.scopeName, owned };
        if (httpStatus !== undefined) facts.httpStatus = httpStatus;
        if (deleteError !== undefined) facts.cause = deleteError;

        let present: boolean;
        try {
            present = (await this._readRows(FLOW_TABLE, `sys_id=${flowSysId}`, "sys_id", 1, "false")).length > 0;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const deleteText = deleteError === undefined ? "the DELETE returned" : `the DELETE failed (${summarizeRequestError(deleteError)})`;
            throw new FlowDeleteError("unconfirmed", flowSysId,
                `${deleteText}, but the read-back of flow ${flowSysId} failed (${summarizeRequestError(error)}); ` +
                "removal is not confirmed. Read sys_hub_flow before retrying.",
                facts);
        }

        if (present) {
            if (httpStatus === 403) {
                throw new FlowDeleteError("scope_refused", flowSysId,
                    `ServiceNow refused to delete flow "${flow.name}" (${flowSysId}) with HTTP 403. The platform only deletes flows ` +
                    `in the session's application scope, and this flow is in scope ${scopeText}. Switch the session's current ` +
                    "application to that scope, then retry. Nothing was deleted.",
                    facts);
            }
            if (deleteError !== undefined) {
                throw new FlowDeleteError("delete_failed", flowSysId,
                    `Deleting flow ${flowSysId} failed (${summarizeRequestError(deleteError)}) and the row is still there. Nothing was deleted.`,
                    facts);
            }
            throw new FlowDeleteError("still_present", flowSysId,
                `Flow ${flowSysId} is still present after the delete request; nothing is reported as removed.`,
                facts);
        }
        if (deleteError !== undefined) {
            warnings.push(`The DELETE reported a failure (${summarizeRequestError(deleteError)}) but the flow is absent on read-back.`);
        }
        return httpStatus;
    }

    private async _removeSnapshots(flowSysId: string, warnings: string[]): Promise<FlowSnapshotCleanup> {
        const cleanup: FlowSnapshotCleanup = { attempted: true, found: [], deleted: [], failed: [], remaining: null };
        try {
            cleanup.found = await this._snapshotIds(flowSysId);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            warnings.push(`Leftover ${SNAPSHOT_TABLE} rows could not be read (${summarizeRequestError(error)}); none were deleted.`);
            return cleanup;
        }
        if (cleanup.found.length >= MAX_SNAPSHOT_READ) {
            warnings.push(`${MAX_SNAPSHOT_READ} or more ${SNAPSHOT_TABLE} rows name the flow; only the first ${MAX_SNAPSHOT_READ} were deleted.`);
        }

        const table = new TableAPIRequest(this._instance);
        for (const sysId of cleanup.found) {
            try {
                await table.delete<unknown>(SNAPSHOT_TABLE, sysId);
                cleanup.deleted.push(sysId);
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                cleanup.failed.push({ sysId, error: summarizeRequestError(error) });
            }
        }
        if (cleanup.found.length === 0) {
            cleanup.remaining = [];
            return cleanup;
        }

        try {
            cleanup.remaining = await this._snapshotIds(flowSysId);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            warnings.push(`The ${SNAPSHOT_TABLE} read-back after the cleanup failed (${summarizeRequestError(error)}); removal is not confirmed.`);
            return cleanup;
        }
        if (cleanup.remaining.length > 0) {
            warnings.push(`${cleanup.remaining.length} ${SNAPSHOT_TABLE} row(s) still name the deleted flow: ${cleanup.remaining.join(", ")}.`);
        }
        return cleanup;
    }

    /** Snapshot sys_ids with `parent_flow=<id>`; ids that are not exact sys_ids are dropped. */
    private async _snapshotIds(flowSysId: string): Promise<string[]> {
        const rows = await this._readRows(SNAPSHOT_TABLE, `parent_flow=${flowSysId}`, "sys_id", MAX_SNAPSHOT_READ, "false");
        return rows.map(row => rawCell(row["sys_id"])).filter(id => isFlowSysId(id));
    }

    private _warnUnreadable(counts: FlowOwnedCounts, when: "before" | "after", warnings: string[]): void {
        const unreadable = INVENTORY_KEYS.filter(key => counts[key] === null).map(key => FLOW_INVENTORY_TABLES[key].table);
        if (unreadable.length > 0) {
            warnings.push(`Rows in ${unreadable.join(", ")} could not be counted ${when} the delete.`);
        }
    }

    /** Read rows through the Table API. Throws unless the reply is a 200 with at most `limit` objects. */
    private async _readRows(
        table: string,
        query: string,
        fields: string,
        limit: number,
        displayValue: "false" | "all"
    ): Promise<Array<Record<string, unknown>>> {
        const response = await new TableAPIRequest(this._instance).get<unknown>(table, {
            sysparm_query: query,
            sysparm_fields: fields,
            sysparm_limit: String(limit),
            sysparm_display_value: displayValue,
            sysparm_exclude_reference_link: "true"
        });
        const rows = asRecord(response?.bodyObject)?.["result"] ?? asRecord(response?.data)?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows) || rows.length > limit) {
            throw new Error(`Unexpected Table API reply reading ${table} (status ${response?.status ?? "unknown"}).`);
        }
        const records: Array<Record<string, unknown>> = [];
        for (const row of rows as unknown[]) {
            const record = asRecord(row);
            if (!record) throw new Error(`Unexpected Table API row reading ${table}.`);
            records.push(record);
        }
        return records;
    }
}
