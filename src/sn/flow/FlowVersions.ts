import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { ProcessFlowRequest } from "../../comm/http/ProcessFlowRequest";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { isFlowSysId, isFlowTransactionScope } from "./authoring/FlowAuthoringModels";
import {
    httpStatusFromRequestError,
    readProcessFlowError,
    readProcessFlowResult,
    summarizeRequestError
} from "./ProcessFlowResult";

const VERSION_TABLE = "sys_hub_flow_version";
const VERSION_FIELDS = "sys_id,flow,type,sys_created_on,sys_updated_on";
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const MAX_ANNOTATION_LENGTH = 255;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** The version types Flow Designer writes: after a save-as-you-go edit, an explicit save, and a publish. */
export type FlowVersionType = "Autosave" | "Save" | "Activate/Publish";

const VERSION_TYPES: readonly FlowVersionType[] = ["Autosave", "Save", "Activate/Publish"];

/** Options for {@link FlowVersions.createVerified}. */
export interface CreateFlowVersionOptions {
    /** The flow's sys_id (32 lowercase hex characters). */
    flowSysId: string;
    /** `global` or a sys_scope sys_id; never a display name. Sent as `sysparm_transaction_scope`. */
    scope: string;
    type: FlowVersionType;
    /** Default `''`. At most 255 characters, no control characters. */
    annotation?: string;
}

/** A `sys_hub_flow_version` row, raw values. */
export interface FlowVersionRecord {
    sysId: string;
    /** The flow's sys_id. */
    flow: string;
    /** Raw type value, for example `Autosave`, `Activate/Publish`, or `update` for the row the platform writes itself. */
    type: string;
    /** Raw `sys_created_on` (UTC, `yyyy-MM-dd HH:mm:ss`). */
    createdOn: string;
    /** Raw `sys_updated_on` (UTC). */
    updatedOn: string;
}

/** Options for {@link FlowVersions.list}. */
export interface ListFlowVersionsOptions {
    /** Newest rows to read, by `sys_updated_on`; 1 to 100, default 20. */
    limit?: number;
    /** Raw type values to leave out, for example `['update']`. */
    excludeTypes?: string[];
}

/** Result of {@link FlowVersions.createVerified}. */
export interface CreateFlowVersionResult {
    /** The new row, as read back from `sys_hub_flow_version` after the POST. */
    version: FlowVersionRecord;
    /** What the POST answered (`result`); `''` on current builds. */
    rawResponse: unknown;
}

/**
 * Why a version could not be created or proven.
 * - `invalid_input`: an argument failed validation; nothing was sent.
 * - `evidence_unavailable`: a `sys_hub_flow_version` read failed or was malformed.
 * - `version_ambiguous`: more than one new row of the type, and the response named none.
 * - `version_not_read_back`: no new row of the type (or none with the response's id) was read back.
 * - `api_error`: the POST failed or its reply carried an error; `detail.candidates` lists new rows of the type, which may exist.
 */
export type FlowVersionErrorCode = "invalid_input" | "evidence_unavailable" | "version_ambiguous" | "version_not_read_back" | "api_error";

/** Values that explain a {@link FlowVersionError}. Each is checked before it is kept. */
export interface FlowVersionErrorDetail {
    flowSysId: string;
    type?: string;
    /** sys_ids of new rows of the requested type read back after the POST. */
    candidates?: string[];
    /** HTTP status of a failed POST, when known. */
    status?: number;
    /** The POST's error text, without any response body, at most 300 characters. */
    serverMessage?: string;
}

function safeDetail(detail?: FlowVersionErrorDetail): FlowVersionErrorDetail | undefined {
    if (!detail) return undefined;
    const safe: FlowVersionErrorDetail = { flowSysId: isFlowSysId(detail.flowSysId) ? detail.flowSysId : "" };
    if (detail.type && (VERSION_TYPES as readonly string[]).includes(detail.type)) safe.type = detail.type;
    if (detail.candidates) safe.candidates = detail.candidates.filter(id => isFlowSysId(id)).slice(0, 20);
    if (detail.status !== undefined && Number.isInteger(detail.status)) safe.status = detail.status;
    if (detail.serverMessage) safe.serverMessage = String(detail.serverMessage).slice(0, 300);
    return safe;
}

const MESSAGES: Record<FlowVersionErrorCode, string> = {
    invalid_input: "invalid input; nothing was sent",
    evidence_unavailable: "sys_hub_flow_version could not be read",
    version_ambiguous: "more than one new version row of the type; refusing to guess",
    version_not_read_back: "the new version row was not read back with an exact id",
    api_error: "the create_version call failed; a version row may still have been created"
};

/** A flow version call that was refused or could not be proven. Messages carry codes, never caller values. */
export class FlowVersionError extends Error {
    public readonly detail?: FlowVersionErrorDetail;

    public constructor(public readonly code: FlowVersionErrorCode, detail?: FlowVersionErrorDetail, cause?: unknown) {
        super(`Flow version: ${code}: ${MESSAGES[code]}`, cause === undefined ? undefined : { cause });
        this.name = "FlowVersionError";
        this.detail = safeDetail(detail);
    }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** Raw value of a `sysparm_display_value=all` cell (`{display_value, value}`), or a scalar string. */
function rawCell(value: unknown): string | undefined {
    if (typeof value === "string") return value;
    const record = asRecord(value);
    if (record && typeof record["value"] === "string") return record["value"];
    return undefined;
}

/** An id in `result.result` or `result`, under `sys_id`, `sysId` or `id`. */
function responseVersionId(result: unknown): string {
    const holder = asRecord(asRecord(result)?.["result"]) ?? asRecord(result);
    if (!holder) return "";
    for (const key of ["sys_id", "sysId", "id"]) {
        const value = rawCell(holder[key]);
        if (value) return value;
    }
    return "";
}

/**
 * Create a `sys_hub_flow_version` row through Flow Designer's versioning endpoint and
 * prove by read-back which row the call created.
 */
export class FlowVersions {
    private _logger: Logger = new Logger("FlowVersions");
    private _instance: ServiceNowInstance;

    /** @param instance The instance every call is sent to. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    /**
     * The flow's newest version rows.
     *
     * Sends `GET /api/now/table/sys_hub_flow_version` with
     * `sysparm_query=flow=<id>^ORDERBYDESCsys_updated_on`, `sysparm_limit=<limit>`,
     * `sysparm_display_value=all` and fields `sys_id,flow,type,sys_created_on,sys_updated_on`,
     * and returns raw values. Rows whose `flow` is not the flow are dropped.
     *
     * @throws FlowVersionError `invalid_input`, or `evidence_unavailable` when the read fails or is
     *   malformed (not a 200, not an array, more rows than asked, a row without a sys_id or a raw
     *   value); a policy refusal unchanged.
     */
    public async list(flowSysId: string, options: ListFlowVersionsOptions = {}): Promise<FlowVersionRecord[]> {
        if (!isFlowSysId(flowSysId)) {
            throw new FlowVersionError("invalid_input", { flowSysId });
        }
        const limit = options.limit ?? DEFAULT_LIST_LIMIT;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
            throw new FlowVersionError("invalid_input", { flowSysId });
        }
        if (options.excludeTypes !== undefined &&
            (!Array.isArray(options.excludeTypes) || options.excludeTypes.some(type => typeof type !== "string"))) {
            throw new FlowVersionError("invalid_input", { flowSysId });
        }
        const excluded = new Set(options.excludeTypes ?? []);
        const rows = await this._readVersions(flowSysId, limit);
        return rows.filter(row => !excluded.has(row.type));
    }

    /**
     * Create a version row and return it as read back.
     *
     * 1. Reads the newest 20 version rows of the flow (as {@link list}).
     * 2. Sends exactly one `POST /api/now/processflow/versioning/create_version?sysparm_transaction_scope=<scope>`
     *    with `{"item_sys_id": <flow>, "type": <type>, "annotation": <annotation>, "favorite": false}`.
     *    It is never retried: a second POST creates a second row.
     * 3. Reads the rows again and keeps those of the flow, of the requested raw type, that were
     *    not in the first read. The row the platform writes itself (type `update`) is never a candidate.
     * 4. When the response names an id (current builds answer `{"result":""}`, so it does not),
     *    the verified row is the new row with that id; otherwise exactly one new row must exist.
     *
     * The type is compared against the raw value, not the display value.
     * On the builds seen they are equal for the three types written here.
     *
     * @throws FlowVersionError `invalid_input` (nothing sent), `evidence_unavailable`, `api_error`
     *   (the POST threw or its reply carried an error; the after-read still runs and new rows are
     *   in `detail.candidates`), `version_ambiguous` or `version_not_read_back`; a policy refusal unchanged.
     */
    public async createVerified(options: CreateFlowVersionOptions): Promise<CreateFlowVersionResult> {
        const { flowSysId, scope, type, annotation } = this._validateCreate(options);

        const before = await this._readVersions(flowSysId, DEFAULT_LIST_LIMIT);
        const beforeIds = new Set(before.map(row => row.sysId));

        let response: IHttpResponse<unknown> | undefined;
        let postError: unknown;
        try {
            response = await new ProcessFlowRequest(this._instance).post<unknown>(
                "versioning/create_version",
                {},
                { sysparm_transaction_scope: scope },
                { item_sys_id: flowSysId, type, annotation, favorite: false }
            );
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            postError = error;
        }

        const result = response ? readProcessFlowResult(response) : undefined;
        const apiError = response ? readProcessFlowError(result) : undefined;

        const after = await this._readVersions(flowSysId, DEFAULT_LIST_LIMIT);
        const created = after.filter(row => row.flow === flowSysId && row.type === type && !beforeIds.has(row.sysId));
        const candidates = created.map(row => row.sysId);

        if (postError !== undefined || apiError) {
            this._logger.error(`create_version failed for flow ${flowSysId}; ${candidates.length} new ${type} row(s) read back`);
            throw new FlowVersionError("api_error", {
                flowSysId,
                type,
                candidates,
                status: postError !== undefined ? httpStatusFromRequestError(postError) : undefined,
                serverMessage: postError !== undefined ? summarizeRequestError(postError) : apiError.errorMessage
            }, postError);
        }

        const responseId = responseVersionId(result);
        let verified: FlowVersionRecord | undefined;
        if (responseId) {
            verified = created.find(row => row.sysId === responseId);
        } else if (created.length > 1) {
            throw new FlowVersionError("version_ambiguous", { flowSysId, type, candidates });
        } else {
            verified = created[0];
        }
        if (!verified) {
            throw new FlowVersionError("version_not_read_back", { flowSysId, type, candidates });
        }

        this._logger.info(`Created ${type} version ${verified.sysId} for flow ${flowSysId}`);
        return { version: verified, rawResponse: result };
    }

    private _validateCreate(options: CreateFlowVersionOptions): Required<CreateFlowVersionOptions> {
        const flowSysId = options?.flowSysId;
        if (!options || !isFlowSysId(flowSysId)) {
            throw new FlowVersionError("invalid_input", { flowSysId: typeof flowSysId === "string" ? flowSysId : "" });
        }
        if (!isFlowTransactionScope(options.scope)) {
            throw new FlowVersionError("invalid_input", { flowSysId });
        }
        if (!(VERSION_TYPES as readonly unknown[]).includes(options.type)) {
            throw new FlowVersionError("invalid_input", { flowSysId });
        }
        const annotation = options.annotation ?? "";
        if (typeof annotation !== "string" || annotation.length > MAX_ANNOTATION_LENGTH || CONTROL_CHARACTERS.test(annotation)) {
            throw new FlowVersionError("invalid_input", { flowSysId, type: options.type });
        }
        return { flowSysId, scope: options.scope, type: options.type, annotation };
    }

    /** One bounded read of the newest version rows; fails closed on anything unexpected. */
    private async _readVersions(flowSysId: string, limit: number): Promise<FlowVersionRecord[]> {
        let response: IHttpResponse<unknown>;
        try {
            response = await new TableAPIRequest(this._instance).get<unknown>(VERSION_TABLE, {
                sysparm_query: `flow=${flowSysId}^ORDERBYDESCsys_updated_on`,
                sysparm_limit: String(limit),
                sysparm_display_value: "all",
                sysparm_fields: VERSION_FIELDS,
                sysparm_exclude_reference_link: "true"
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowVersionError("evidence_unavailable", { flowSysId, status: httpStatusFromRequestError(error) }, error);
        }
        const rows = asRecord(response?.bodyObject)?.["result"] ?? asRecord(response?.data)?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows) || rows.length > limit) {
            throw new FlowVersionError("evidence_unavailable", { flowSysId, status: response?.status });
        }
        const records: FlowVersionRecord[] = [];
        const seen = new Set<string>();
        for (const value of rows as unknown[]) {
            const row = asRecord(value);
            const sysId = rawCell(row?.["sys_id"]);
            const flow = rawCell(row?.["flow"]);
            const type = rawCell(row?.["type"]);
            const createdOn = rawCell(row?.["sys_created_on"]);
            const updatedOn = rawCell(row?.["sys_updated_on"]);
            if (!isFlowSysId(sysId) || seen.has(sysId) || flow === undefined || type === undefined ||
                createdOn === undefined || updatedOn === undefined) {
                throw new FlowVersionError("evidence_unavailable", { flowSysId });
            }
            seen.add(sysId);
            if (flow !== flowSysId) {
                continue;
            }
            records.push({ sysId, flow, type, createdOn, updatedOn });
        }
        return records;
    }
}
