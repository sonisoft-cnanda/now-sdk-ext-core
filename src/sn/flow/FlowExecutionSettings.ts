import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { SessionManager } from "../../comm/http/SessionManager";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { MetadataReader } from "../metadata/internal/MetadataReader";
import { isFlowSysId } from "./authoring/FlowAuthoringModels";
import { httpStatusFromRequestError, summarizeRequestError } from "./ProcessFlowResult";

const SETTING_TABLE = "sys_flow_execution_setting";
const SETTING_FIELDS = "sys_id,source,source_type,reporting,logging";

/** `sys_flow_execution_setting.reporting`: what a run keeps. BASIC keeps states and durations; FULL and TRACE also keep step input and output values. */
export type FlowReportingLevel = "OFF" | "BASIC" | "FULL" | "TRACE";
/** `sys_flow_execution_setting.logging`. */
export type FlowLoggingLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

const REPORTING_LEVELS: readonly FlowReportingLevel[] = ["OFF", "BASIC", "FULL", "TRACE"];
const LOGGING_LEVELS: readonly FlowLoggingLevel[] = ["DEBUG", "INFO", "WARN", "ERROR"];

/** The flow, subflow or action whose setting row is read or written. */
export interface FlowSettingTarget {
    /** sys_id of the `sys_hub_flow` (flow or subflow) or `sys_hub_action_type_definition` row; 32 lowercase hex characters. */
    sysId: string;
    /** `action` selects `source_type=sys_hub_action_type_definition`; `flow` and `subflow` select `sys_hub_flow`. Not checked against the record. */
    kind: "flow" | "subflow" | "action";
}

/** The source's one `sys_flow_execution_setting` row, raw values. An empty level leaves the instance-wide property in force. */
export interface FlowExecutionSetting {
    sysId: string;
    /** `''` when unset: `com.snc.process_flow.reporting.level` applies. */
    reporting: FlowReportingLevel | "";
    logging: FlowLoggingLevel | "";
}

/** Options for {@link FlowExecutionSettings.set}. Levels are case-insensitive and stored upper-case. */
export interface SetFlowSettingsOptions {
    reporting?: FlowReportingLevel;
    logging?: FlowLoggingLevel;
    /** Default false: preview only, nothing is written. */
    write?: boolean;
}

/** Result of {@link FlowExecutionSettings.set}. Never claims update-set capture: whether this table is captured is not established. */
export interface FlowSettingsResult {
    target: FlowSettingTarget;
    /** The row before any write, or null when the source has none. */
    before: FlowExecutionSetting | null;
    /** Requested fields whose current value differs; only these are (or would be) written. */
    changes: { reporting?: FlowReportingLevel; logging?: FlowLoggingLevel };
    written: boolean;
    /** null when nothing was written; otherwise whether the read-back shows every changed field at its requested value. */
    verified: boolean | null;
    /** The row as read back after a write; null when nothing was written or the read-back failed. */
    after: FlowExecutionSetting | null;
    /** Why the read-back failed. The write happened. */
    verificationError?: string;
    /** The parent-flow note (subflow or action), the FULL/TRACE advisory, and the preview hint. */
    notes: string[];
}

/**
 * Why a settings call failed.
 * - `invalid_input`: a bad sys_id, kind or level; nothing was sent.
 * - `duplicate_setting`: more than one row exists for the source; nothing was written.
 * - `evidence_unavailable`: the read failed, was malformed, named another source, or held a level outside the choice list.
 * - `write_failed`: the PUT or POST failed or answered without the row; the row may or may not have changed.
 */
export type FlowSettingsErrorCode = "invalid_input" | "duplicate_setting" | "evidence_unavailable" | "write_failed";

const MESSAGES: Record<FlowSettingsErrorCode, string> = {
    invalid_input: "invalid input; nothing was sent",
    duplicate_setting: `more than one ${SETTING_TABLE} row exists for the source; remove the extra one in Workflow Studio first. Nothing was written`,
    evidence_unavailable: `${SETTING_TABLE} could not be read`,
    write_failed: `the ${SETTING_TABLE} write failed; read the row before retrying`
};

/** A settings call was refused or failed. Messages carry the code and ids only. */
export class FlowSettingsError extends Error {
    /** The HTTP status of a failed request, when known. */
    public readonly status?: number;

    public constructor(public readonly code: FlowSettingsErrorCode, public readonly sourceSysId?: string, detail?: { status?: number; cause?: unknown }) {
        super(`Flow settings: ${code}: ${MESSAGES[code]}${isFlowSysId(sourceSysId) ? ` (source ${sourceSysId})` : ""}`,
            detail?.cause === undefined ? undefined : { cause: detail.cause });
        this.name = "FlowSettingsError";
        if (detail?.status !== undefined) this.status = detail.status;
    }
}

function sourceType(target: FlowSettingTarget): string {
    return target.kind === "action" ? "sys_hub_action_type_definition" : "sys_hub_flow";
}

function normalizeLevel<T extends string>(value: unknown, levels: readonly T[]): T | undefined {
    if (typeof value !== "string") return undefined;
    const upper = value.trim().toUpperCase();
    return (levels as readonly string[]).includes(upper) ? (upper as T) : undefined;
}

function describeChanges(changes: FlowSettingsResult["changes"], before: FlowExecutionSetting | null): string {
    return Object.entries(changes).map(([field, level]) => {
        const from = (before?.[field as "reporting" | "logging"]) || "not set";
        return `${field} ${from} -> ${String(level)}`;
    }).join(", ");
}

/**
 * Reads and sets a flow's, subflow's or action's reporting and logging levels: its one
 * `sys_flow_execution_setting` row (`source` = the record's sys_id, `source_type` = its table),
 * which overrides the instance-wide properties for that source, as Workflow Studio's settings do.
 *
 * Writes go through the Table API with no `sysparm_transaction_scope`. The table's application
 * scope, whether a cross-scope write needs a transaction scope, and whether a row is captured in
 * an update set were not observed live yet; nothing here claims capture. Known limit: a
 * level cannot be cleared back to the instance-wide value.
 */
export class FlowExecutionSettings {
    private _logger: Logger = new Logger("FlowExecutionSettings");
    private _instance: ServiceNowInstance;

    /** @param instance The instance every call is sent to. Sends nothing. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    /**
     * The source's setting row, or null when it has none.
     *
     * Sends `GET /api/now/table/sys_flow_execution_setting` (read-only, through `MetadataReader`) with
     * `sysparm_query=source=<id>^source_type=<table>`, fields `sys_id,source,source_type,reporting,logging`,
     * raw values. Verifies every row names this source and table and holds a known level or `''`.
     *
     * @throws FlowSettingsError `invalid_input` (nothing sent), `duplicate_setting` (two or more rows),
     *   `evidence_unavailable`; a policy refusal unchanged.
     */
    public async get(target: FlowSettingTarget): Promise<FlowExecutionSetting | null> {
        this._validateTarget(target);
        return this._read(target);
    }

    /**
     * Preview or write the requested levels, then read the row back.
     *
     * Validates the target and levels (case-insensitive, stored upper-case), reads the row as
     * {@link get} does, and computes `changes`: the requested fields whose current value differs.
     * Without `write: true`, or with no change, nothing is written (`written: false, verified: null`).
     * Otherwise sends exactly one write, never retried: `PUT /api/now/table/sys_flow_execution_setting/<row>`
     * with only the changed fields, or, with no row, `POST /api/now/table/sys_flow_execution_setting`
     * with `{source, source_type, ...changes}`. Then reads the row again: `verified` is true when every
     * changed field has the requested value. A failed read-back is `verified: false` with
     * `verificationError`, not an exception: the write happened.
     *
     * @throws FlowSettingsError `invalid_input` (nothing sent), `duplicate_setting` (nothing written),
     *   `evidence_unavailable` (the first read; nothing written), `write_failed`; a policy refusal unchanged.
     */
    public async set(target: FlowSettingTarget, options: SetFlowSettingsOptions): Promise<FlowSettingsResult> {
        this._validateTarget(target);
        const requested = this._validateOptions(target, options);
        const write = options.write === true;

        const before = await this._read(target);
        const changes: FlowSettingsResult["changes"] = {};
        if (requested.reporting && before?.reporting !== requested.reporting) changes.reporting = requested.reporting;
        if (requested.logging && before?.logging !== requested.logging) changes.logging = requested.logging;
        const pending = Object.keys(changes).length > 0;

        const notes: string[] = [];
        if (target.kind === "subflow" || target.kind === "action") {
            notes.push(`When this ${target.kind} runs from a flow, the parent flow's setting applies.`);
        }
        if (changes.reporting === "FULL" || changes.reporting === "TRACE") {
            notes.push("Full and Trace keep every step input and output value. ServiceNow advises them for debugging on " +
                "non-production instances only; lower the level again when done.");
        }
        const resultTarget: FlowSettingTarget = { sysId: target.sysId, kind: target.kind };

        if (!write || !pending) {
            if (pending) notes.push(`Preview only; nothing was written. Call set again with write: true to apply ${describeChanges(changes, before)}.`);
            else if (requested.reporting || requested.logging) notes.push("Already at the requested levels; nothing was written.");
            return { target: resultTarget, before, changes, written: false, verified: null, after: null, notes };
        }

        await this._write(target, before, changes);
        this._logger.info(`Wrote ${describeChanges(changes, before)} for ${target.kind} ${target.sysId}`);

        let after: FlowExecutionSetting | null = null;
        let verificationError: string | undefined;
        try {
            after = await this._read(target);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            verificationError = error instanceof Error ? error.message : String(error);
        }
        const verified = after !== null &&
            (changes.reporting === undefined || after.reporting === changes.reporting) &&
            (changes.logging === undefined || after.logging === changes.logging);
        if (!verified) {
            this._logger.warn(`The ${SETTING_TABLE} write for ${target.sysId} was not confirmed by the read-back`);
        }
        return {
            target: resultTarget, before, changes, written: true, verified, after, notes,
            ...(verificationError !== undefined ? { verificationError } : {})
        };
    }

    private _validateTarget(target: FlowSettingTarget): void {
        if (!target || !isFlowSysId(target.sysId) || !["flow", "subflow", "action"].includes(target.kind)) {
            throw new FlowSettingsError("invalid_input");
        }
    }

    private _validateOptions(target: FlowSettingTarget, options: SetFlowSettingsOptions): SetFlowSettingsOptions {
        if (!options || typeof options !== "object") throw new FlowSettingsError("invalid_input", target.sysId);
        const requested: SetFlowSettingsOptions = {};
        if (options.reporting !== undefined) {
            requested.reporting = normalizeLevel(options.reporting, REPORTING_LEVELS);
            if (!requested.reporting) throw new FlowSettingsError("invalid_input", target.sysId);
        }
        if (options.logging !== undefined) {
            requested.logging = normalizeLevel(options.logging, LOGGING_LEVELS);
            if (!requested.logging) throw new FlowSettingsError("invalid_input", target.sysId);
        }
        if (options.write !== undefined && typeof options.write !== "boolean") throw new FlowSettingsError("invalid_input", target.sysId);
        return requested;
    }

    private async _read(target: FlowSettingTarget): Promise<FlowExecutionSetting | null> {
        const table = sourceType(target);
        let rows: Record<string, string>[];
        try {
            rows = await new MetadataReader(SessionManager.getInstance().getRequest(this._instance))
                .rows(SETTING_TABLE, `source=${target.sysId}^source_type=${table}`, SETTING_FIELDS);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowSettingsError("evidence_unavailable", target.sysId, { status: httpStatusFromRequestError(error), cause: error });
        }
        if (rows.some(row => row["source"] !== target.sysId || row["source_type"] !== table)) {
            throw new FlowSettingsError("evidence_unavailable", target.sysId);
        }
        if (rows.length > 1) {
            throw new FlowSettingsError("duplicate_setting", target.sysId);
        }
        if (!rows.length) return null;
        const row = rows[0];
        const reporting = row["reporting"] === "" ? "" : normalizeLevel(row["reporting"], REPORTING_LEVELS);
        const logging = row["logging"] === "" ? "" : normalizeLevel(row["logging"], LOGGING_LEVELS);
        if (!isFlowSysId(row["sys_id"]) || reporting === undefined || logging === undefined) {
            throw new FlowSettingsError("evidence_unavailable", target.sysId);
        }
        return { sysId: row["sys_id"], reporting, logging };
    }

    private async _write(target: FlowSettingTarget, before: FlowExecutionSetting | null, changes: FlowSettingsResult["changes"]): Promise<void> {
        const table = new TableAPIRequest(this._instance);
        let response: IHttpResponse<unknown>;
        try {
            response = before
                ? await table.put<unknown>(SETTING_TABLE, before.sysId, { ...changes })
                : await table.post<unknown>(SETTING_TABLE, {}, { source: target.sysId, source_type: sourceType(target), ...changes });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            this._logger.error(`The ${SETTING_TABLE} write for ${target.sysId} failed: ${summarizeRequestError(error)}`);
            throw new FlowSettingsError("write_failed", target.sysId, { status: httpStatusFromRequestError(error), cause: error });
        }
        if (!response || response.status < 200 || response.status > 299) {
            throw new FlowSettingsError("write_failed", target.sysId, { status: response?.status });
        }
    }
}
