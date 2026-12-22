import { ServiceNowInstance } from "../ServiceNowInstance";
import { BackgroundScriptExecutor, BackgroundScriptExecutionResult } from "../BackgroundScriptExecutor";
import { Logger } from "../../util/Logger";
import { ProcessFlowRequest } from "../../comm/http/ProcessFlowRequest";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { ServiceNowRequest } from "../../comm/http/ServiceNowRequest";
import { HTTPRequest } from "../../comm/http/HTTPRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { checkRequirement } from "../../policy/Policy";
import { isPolicyRefusal, policyRefusal } from "../../policy/PolicyRefusal";
import { Requirement, Verb } from "../../policy/PolicyTypes";
import { isFlowSysId, isFlowTransactionScope } from "./authoring/FlowAuthoringModels";
import { FlowAuthoringManager } from "./FlowAuthoringManager";
import { FlowVersions, FlowVersionError, FlowVersionRecord } from "./FlowVersions";
import { FlowSafeEdit } from "./FlowSafeEdit";
import { FlowCaptureVerifier, FlowCaptureContext, FlowCaptureReport } from "./FlowCaptureVerifier";
import {
    httpStatusFromRequestError,
    readProcessFlowData,
    readProcessFlowError,
    readProcessFlowResult,
    requestErrorBody,
    summarizeRequestError
} from "./ProcessFlowResult";

const FLOW_TABLE = "sys_hub_flow";
const FLOW_FIELDS = "sys_id,name,type,active,status,version,sys_scope,master_snapshot,latest_snapshot,version_record";
const ACTIVATE_PATH = "/api/now/wfa_fluent/activate_flows";
/** Instances without the activation endpoint answer HTTP 400 with this in the message. */
const MISSING_ENDPOINT = "does not represent any resource";
/** 200 all published, 207 partial, 422 all failed: each carries the per-artifact result body. */
const RESULT_STATUSES = new Set([200, 207, 422]);
const SCRIPT_MARKER = "NEX_PUBLISH_RESULT=";
const MAX_ARTIFACTS = 100;
const MAX_ANNOTATION_LENGTH = 255;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const PUBLISH_REQUIREMENT: Requirement = Object.freeze({
    verbs: Object.freeze<Verb[]>(["write", "execute"]),
    target: "instance"
});

/** Default annotations of the publish version row. */
export const FLOW_PUBLISH_ANNOTATION = "nex flow publish";
export const SUBFLOW_PUBLISH_ANNOTATION = "nex subflow publish";

/** Options for {@link FlowPublisher.publish}. */
export interface PublishFlowOptions {
    /** The flow's or subflow's sys_id (32 lowercase hex characters). */
    flowSysId: string;
    /** Annotation of the publish version row. Default `nex flow publish` / `nex subflow publish`; at most 255 characters, no control characters. */
    annotation?: string;
    /** Default true: resolve the capture context before the publish and verify capture of the publish version after it. */
    verifyCapture?: boolean;
    /** Polling of the capture check (see `FlowCaptureOptions`); `sleep` is for unit tests. */
    capture?: { polls?: number; pollDelayMs?: number; locateElsewhere?: boolean; sleep?: (ms: number) => Promise<void> };
}

/**
 * The caller's Flow Designer edit lease after a publish, read (never changed) with
 * `FlowSafeEdit.readStatus`. On the builds seen a publish leaves no lease (`absent`).
 */
export type FlowPublishLeaseStatus =
    | { status: "absent" }
    | { status: "held_by_caller"; warning: string }
    | { status: "held_by_other"; currentEditor: string; warning: string }
    | { status: "unconfirmed"; reason: string; warning: string };

/** Result of {@link FlowPublisher.publish}: returned only after every check below held. */
export interface PublishFlowResult {
    flowSysId: string;
    type: "flow" | "subflow";
    via: "processflow/snapshot" | "processflow/subflow";
    /** The transaction scope the definition was read and published in (`global` or a sys_scope sys_id). */
    scope: string;
    /** `sys_hub_flow.active`, read back after the publish. */
    active: true;
    /** `sys_hub_flow.master_snapshot`, read back after the publish; never empty. */
    masterSnapshot: string;
    /** `sys_hub_flow.status` read back (`published` on the builds seen). */
    status: string;
    /** `sys_hub_flow.version_record` read back; the publish version on the builds seen. */
    versionRecord: string;
    /** The verified `Activate/Publish` version row. */
    version: FlowVersionRecord;
    /** State of the caller's safe-edit lease after the publish. */
    lease: FlowPublishLeaseStatus;
    /** The update set the publish was meant to be captured in (with `verifyCapture`). */
    captureContext?: FlowCaptureContext;
    /** Capture of the publish version (with `verifyCapture`). A status other than `captured` is a warning. */
    capture?: FlowCaptureReport;
    /** What the publish POST answered (`result`). */
    rawResponse: unknown;
    /** Things that did not fail the publish but need attention. */
    warnings: string[];
}

/** Options for {@link FlowPublisher.activateArtifacts}. At least one sys_id in total, at most 100. */
export interface ActivateArtifactsOptions {
    flowSysIds?: string[];
    actionSysIds?: string[];
    /**
     * Default false. When true, and only when the endpoint answers that it does not exist,
     * publish through `FlowDesignerUtils.publishAll` in a background script (needs execute).
     */
    allowScriptFallback?: boolean;
}

/** One artifact's outcome in {@link ActivateArtifactsResult}. */
export interface ActivateArtifactResultEntry {
    sysId: string;
    name?: string;
    success: boolean;
    message?: string;
    errorMessage?: string;
    /** The entry as the instance answered it. */
    raw: Record<string, unknown>;
}

/** Result of {@link FlowPublisher.activateArtifacts}. HTTP 207 and 422 are results, not errors. */
export interface ActivateArtifactsResult {
    via: "wfa_fluent" | "FlowDesignerUtils";
    /** HTTP status of the activation call (absent for the script fallback). */
    httpStatus?: number;
    summary: { total: number; succeeded: number; failed: number };
    results: ActivateArtifactResultEntry[];
}

/**
 * Why a publish or activation failed.
 * - `invalid_input`: an option failed validation; nothing was sent.
 * - `flow_not_found`: no `sys_hub_flow` row with that sys_id (or the read failed).
 * - `scope_unknown`: neither the record nor the definition names a transaction scope.
 * - `scope_mismatch`: the definition's scope differs from the record's.
 * - `engine_version_unsupported`: `sys_hub_flow.version` is not `2`; the publisher would read the empty v1 tables.
 * - `definition_unreadable`: the definition read failed, or its type is not `flow` or `subflow`.
 * - `publish_rejected`: the publish or activation call answered an error (HTTP 4xx, `errors`, `errorMessage`).
 * - `publish_outcome_unknown`: the publish POST failed without an answer (timeout, 5xx, network); the flow may be published.
 * - `version_not_verified`: the flow was published, but no `Activate/Publish` version row was proven.
 * - `not_active_after_publish`: the record read back is not `active=true`, or has no `master_snapshot`.
 * - `endpoint_missing`: the activation endpoint does not exist, and the script fallback was not allowed.
 * - `malformed_result`: the activation answer or the fallback script's output has an unexpected shape.
 */
export type FlowPublishErrorCode = "invalid_input" | "flow_not_found" | "scope_unknown" | "scope_mismatch" |
    "engine_version_unsupported" | "definition_unreadable" | "publish_rejected" | "publish_outcome_unknown" |
    "version_not_verified" | "not_active_after_publish" | "endpoint_missing" | "malformed_result";

/** Values that explain a {@link FlowPublishError}. Each is checked before it is kept. */
export interface FlowPublishErrorDetail {
    flowSysId?: string;
    /** HTTP status of the failed call, when known. */
    status?: number;
    /** The instance's error text, without any response body, at most 300 characters. */
    providerMessage?: string;
}

const MESSAGES: Record<FlowPublishErrorCode, string> = {
    invalid_input: "invalid input; nothing was sent",
    flow_not_found: "the flow record could not be read",
    scope_unknown: "the flow has no transaction scope; refusing to publish",
    scope_mismatch: "the flow definition's scope differs from the record's; refusing to publish",
    engine_version_unsupported: "the flow's engine version is not 2; publishing would fail misleadingly",
    definition_unreadable: "the flow definition could not be read",
    publish_rejected: "the instance rejected the publish",
    publish_outcome_unknown: "the publish call failed without an answer; the flow may have been published",
    version_not_verified: "the flow was published, but the Activate/Publish version row was not proven",
    not_active_after_publish: "the publish did not persist active=true with a master snapshot",
    endpoint_missing: "the activation endpoint does not exist on this instance and the script fallback was not allowed",
    malformed_result: "the activation answer has an unexpected shape"
};

function safeDetail(detail?: FlowPublishErrorDetail): FlowPublishErrorDetail | undefined {
    if (!detail) return undefined;
    const safe: FlowPublishErrorDetail = {};
    if (isFlowSysId(detail.flowSysId)) safe.flowSysId = detail.flowSysId;
    if (detail.status !== undefined && Number.isInteger(detail.status)) safe.status = detail.status;
    if (detail.providerMessage) safe.providerMessage = String(detail.providerMessage).slice(0, 300);
    return Object.keys(safe).length ? safe : undefined;
}

/** A publish or activation that was refused or could not be proven. Messages carry codes, never caller values. */
export class FlowPublishError extends Error {
    public readonly detail?: FlowPublishErrorDetail;

    public constructor(public readonly code: FlowPublishErrorCode, detail?: FlowPublishErrorDetail, cause?: unknown) {
        super(`Flow publish: ${code}: ${MESSAGES[code]}`, cause === undefined ? undefined : { cause });
        this.name = "FlowPublishError";
        this.detail = safeDetail(detail);
    }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** A raw Table API cell (`sysparm_display_value=false`), a `{value}` cell, or a scalar. */
function cell(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    const record = asRecord(value);
    if (record && typeof record["value"] === "string") return record["value"];
    return "";
}

function optionalString(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The missing-endpoint message lives at `result.error.message`, `error.message` or `message`. */
function providerMessage(body: unknown): string | undefined {
    const record = asRecord(body);
    const candidates = [
        asRecord(asRecord(record?.["result"])?.["error"])?.["message"],
        asRecord(record?.["error"])?.["message"],
        record?.["message"]
    ];
    return candidates.find((value): value is string => typeof value === "string" && value.length > 0);
}

function isNonNegativeInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** HTML entities the background-script output encodes (as `WorkingSetManager` decodes them). */
function decodeScriptLine(text: string): string {
    return String(text ?? "").replace(/<BR\/?>/gi, "").replace(/&quot;/g, "\"").replace(/&#39;/g, "'")
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
}

interface FlowRow {
    sysId: string;
    type: string;
    active: string;
    status: string;
    version: string;
    scope: string;
    masterSnapshot: string;
    latestSnapshot: string;
    versionRecord: string;
}

/**
 * Publishes flows and subflows the way Flow Designer's Activate button does, and activates
 * flows and custom actions through the Workflow Automation Fluent endpoint.
 *
 * Every write here also needs `execute`: publishing arms a trigger that runs server-side logic
 * after the request (the floor rules in `policy/internal/Classify.ts` say the same at the wire).
 * `FlowManager.publishFlow` remains the background-script path (`sn_fd.FlowAPI.publish`).
 */
export class FlowPublisher {
    private _logger: Logger = new Logger("FlowPublisher");
    private _instance: ServiceNowInstance;

    /** @param instance The instance every call is sent to. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    /**
     * Publish one flow or subflow and prove it is active.
     *
     * Sends, in order:
     * 1. `GET /api/now/table/sys_hub_flow?sysparm_query=sys_id=<id>` (raw values). Refuses a missing row
     *    (`flow_not_found`) and `version` other than `2` (`engine_version_unsupported`). The scope is `sys_scope`.
     * 2. Only when the record has no scope: `GET /api/now/processflow/flow/<id>` without a scope, for the
     *    definition's `scope` (`scope_unknown` when that is empty too).
     * 3. `GET /api/now/processflow/flow/<id>?sysparm_transaction_scope=<scope>` (`FlowAuthoringManager.readFlowDefinition`).
     *    A definition scope that differs is `scope_mismatch`. The type is the definition's, else the record's.
     * 4. With `verifyCapture` (default): `FlowCaptureVerifier.resolveContext` (reads only); its
     *    `FlowCaptureError` is thrown unchanged, before anything is written.
     * 5. The definition exactly as read, as the body of `POST /api/now/processflow/flow/<id>/snapshot`
     *    (flow, no query) or `POST /api/now/processflow/flow/<id>/subflow?sysparm_transaction_scope=<scope>`
     *    (subflow). A top-level `errors` array, an envelope error or an HTTP 4xx is `publish_rejected`;
     *    a 5xx, timeout or network failure is `publish_outcome_unknown`. Never retried.
     * 6. `FlowVersions.createVerified` with type `Activate/Publish` (`version_not_verified` on failure;
     *    the flow is already published then).
     * 7. The record again: `active` must be `true` and `master_snapshot` non-empty, and equal to the
     *    POST's `masterSnapshotId` when it named one (`not_active_after_publish` otherwise).
     *    A `version_record` other than the new version is a warning.
     * 8. `FlowSafeEdit.readStatus` (a read; no lease is taken or released), reported as `lease`.
     * 9. With `verifyCapture`: `FlowCaptureVerifier.verify` with the publish version.
     *
     * @throws FlowPublishError with a code above; FlowCaptureError from step 4; a policy refusal
     *   unchanged (checked for write and execute before anything is sent).
     */
    public async publish(options: PublishFlowOptions): Promise<PublishFlowResult> {
        const flowSysId = options?.flowSysId;
        if (!options || !isFlowSysId(flowSysId)) {
            throw new FlowPublishError("invalid_input");
        }
        const annotation = options.annotation;
        if (annotation !== undefined && (typeof annotation !== "string" || annotation.length > MAX_ANNOTATION_LENGTH ||
            CONTROL_CHARACTERS.test(annotation))) {
            throw new FlowPublishError("invalid_input", { flowSysId });
        }
        const verifyCapture = options.verifyCapture !== false;
        this._assertPermitted();

        const record = await this._readFlow(flowSysId);
        if (record.version !== "2") {
            throw new FlowPublishError("engine_version_unsupported", { flowSysId });
        }

        const scope = record.scope || await this._definitionScope(flowSysId);
        if (!isFlowTransactionScope(scope)) {
            throw new FlowPublishError("scope_unknown", { flowSysId });
        }

        const read = await new FlowAuthoringManager(this._instance).readFlowDefinition(flowSysId, scope);
        const definition = read.definition;
        const definitionScope = definition ? cell(definition["scope"]) : "";
        if (definition && definitionScope && definitionScope !== scope) {
            throw new FlowPublishError("scope_mismatch", { flowSysId });
        }
        if (!read.success || !definition) {
            throw new FlowPublishError("definition_unreadable", { flowSysId, status: read.httpStatus });
        }
        const type = (cell(definition["type"]) || record.type).toLowerCase();
        if (type !== "flow" && type !== "subflow") {
            throw new FlowPublishError("definition_unreadable", { flowSysId, providerMessage: `unsupported type ${type || "(empty)"}` });
        }
        const isSubflow = type === "subflow";

        let captureContext: FlowCaptureContext | undefined;
        if (verifyCapture) {
            captureContext = await new FlowCaptureVerifier(this._instance).resolveContext();
        }

        const rawResponse = await this._postPublish(flowSysId, scope, isSubflow, definition);
        const reportedSnapshot = cell(readProcessFlowData(rawResponse)?.["masterSnapshotId"]);

        let version: FlowVersionRecord;
        try {
            version = (await new FlowVersions(this._instance).createVerified({
                flowSysId,
                scope,
                type: "Activate/Publish",
                annotation: annotation ?? (isSubflow ? SUBFLOW_PUBLISH_ANNOTATION : FLOW_PUBLISH_ANNOTATION)
            })).version;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const detail = error instanceof FlowVersionError ? error.detail : undefined;
            this._logger.error(`Flow ${flowSysId} was published but its Activate/Publish version was not proven`);
            throw new FlowPublishError("version_not_verified", {
                flowSysId,
                status: detail?.status,
                providerMessage: error instanceof FlowVersionError ? error.code : summarizeRequestError(error)
            }, error);
        }

        const after = await this._readFlow(flowSysId);
        if (after.active !== "true" || !after.masterSnapshot || (reportedSnapshot && after.masterSnapshot !== reportedSnapshot)) {
            throw new FlowPublishError("not_active_after_publish", {
                flowSysId,
                providerMessage: `active=${after.active || "(empty)"}, master_snapshot=${after.masterSnapshot || "(empty)"}`
            });
        }

        const warnings: string[] = [];
        if (after.versionRecord !== version.sysId) {
            warnings.push(`sys_hub_flow.version_record is ${after.versionRecord || "(empty)"}, not the publish version ${version.sysId}.`);
        }
        const lease = await this._leaseStatus(flowSysId);
        if ("warning" in lease) warnings.push(lease.warning);

        let capture: FlowCaptureReport | undefined;
        if (captureContext) {
            capture = await new FlowCaptureVerifier(this._instance).verify({
                ...(options.capture ?? {}),
                flowSysId,
                versionSysId: version.sysId,
                // A publish is captured with the new master snapshot; the captured version_record keeps the
                // previous save's id (see FlowCaptureOptions.masterSnapshotSysId).
                masterSnapshotSysId: after.masterSnapshot,
                updateSetSysId: captureContext.intended.sysId
            });
            if (capture.status !== "captured" && capture.diagnosis) warnings.push(capture.diagnosis);
        } else {
            warnings.push("Update-set capture was not checked (verifyCapture: false).");
        }

        this._logger.info(`Published ${type} ${flowSysId}: snapshot ${after.masterSnapshot}, version ${version.sysId}`);
        const result: PublishFlowResult = {
            flowSysId,
            type: isSubflow ? "subflow" : "flow",
            via: isSubflow ? "processflow/subflow" : "processflow/snapshot",
            scope,
            active: true,
            masterSnapshot: after.masterSnapshot,
            status: after.status,
            versionRecord: after.versionRecord,
            version,
            lease,
            rawResponse,
            warnings
        };
        if (captureContext) result.captureContext = captureContext;
        if (capture) result.capture = capture;
        return result;
    }

    /**
     * Activate (publish) flows and custom actions in one call.
     *
     * Sends `POST /api/now/wfa_fluent/activate_flows` with
     * `{"flows":[{"sys_id":<id>,"active":"true","state":""}...],"actions":[...]}`. HTTP 200 (all
     * published), 207 (partial) and 422 (all failed) carry `{"result":{"summary":{total,succeeded,failed},
     * "results":[...]}}` and are returned as results; core's request layer throws on 422, so the
     * status and body are recovered from its error. Each entry is a success when its `status` is `success`.
     *
     * When the instance answers that the endpoint does not exist (`does not represent any resource`)
     * and `allowScriptFallback` is true, runs this as a background script in scope `global`, with the
     * ids embedded through `JSON.stringify` (`\u2028`, `\u2029`, `<`, `>` escaped):
     * `new FlowDesignerUtils().publishAll({flows, actions})`, printing `NEX_PUBLISH_RESULT=<json>`. The
     * output must hold an `items` array and an integer `successCount` from 0 to `items.length`.
     *
     * @throws FlowPublishError `invalid_input` (nothing sent), `endpoint_missing` (fallback not allowed),
     *   `publish_rejected` (any other failure), `malformed_result`; a policy refusal unchanged, including
     *   one of the fallback script.
     */
    public async activateArtifacts(options: ActivateArtifactsOptions): Promise<ActivateArtifactsResult> {
        const flows = options?.flowSysIds ?? [];
        const actions = options?.actionSysIds ?? [];
        if (!options || !Array.isArray(flows) || !Array.isArray(actions) ||
            flows.length + actions.length === 0 || flows.length + actions.length > MAX_ARTIFACTS ||
            ![...flows, ...actions].every(id => isFlowSysId(id))) {
            throw new FlowPublishError("invalid_input");
        }
        this._assertPermitted();

        const body = {
            flows: flows.map(sys_id => ({ sys_id, active: "true", state: "" })),
            actions: actions.map(sys_id => ({ sys_id, active: "true", state: "" }))
        };
        let status: number | undefined;
        let answer: unknown;
        try {
            const request: HTTPRequest = {
                path: ACTIVATE_PATH,
                method: "post",
                headers: { "Content-Type": "application/json", "Accept": "application/json" },
                query: null,
                body: null,
                json: body,
                requires: PUBLISH_REQUIREMENT
            };
            const response: IHttpResponse<unknown> = await new ServiceNowRequest(this._instance).executeRequest<unknown>(request);
            status = response?.status;
            answer = response?.bodyObject ?? response?.data;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            status = httpStatusFromRequestError(error);
            answer = requestErrorBody(error);
            const message = providerMessage(answer);
            if (!(status !== undefined && RESULT_STATUSES.has(status) && asRecord(answer)?.["result"] !== undefined)) {
                if (message && message.includes(MISSING_ENDPOINT)) {
                    if (!options.allowScriptFallback) {
                        throw new FlowPublishError("endpoint_missing", { status, providerMessage: message });
                    }
                    this._logger.warn("wfa_fluent/activate_flows is missing; publishing through FlowDesignerUtils.publishAll");
                    return this._activateViaScript(body);
                }
                throw new FlowPublishError("publish_rejected", { status, providerMessage: message ?? summarizeRequestError(error) }, error);
            }
        }

        if (status === undefined || !RESULT_STATUSES.has(status)) {
            throw new FlowPublishError("malformed_result", { status });
        }
        return this._readActivation(answer, status);
    }

    private _readActivation(answer: unknown, status: number): ActivateArtifactsResult {
        const result = asRecord(asRecord(answer)?.["result"]);
        const summary = asRecord(result?.["summary"]);
        const results = result?.["results"];
        if (!summary || !Array.isArray(results) || !isNonNegativeInteger(summary["total"]) ||
            !isNonNegativeInteger(summary["succeeded"]) || !isNonNegativeInteger(summary["failed"])) {
            throw new FlowPublishError("malformed_result", { status });
        }
        const entries: ActivateArtifactResultEntry[] = [];
        for (const value of results as unknown[]) {
            const raw = asRecord(value);
            if (!raw) throw new FlowPublishError("malformed_result", { status });
            entries.push(this._entry(raw, raw["status"] === "success"));
        }
        return {
            via: "wfa_fluent",
            httpStatus: status,
            summary: { total: summary["total"], succeeded: summary["succeeded"], failed: summary["failed"] },
            results: entries
        };
    }

    private _entry(raw: Record<string, unknown>, success: boolean): ActivateArtifactResultEntry {
        const entry: ActivateArtifactResultEntry = {
            sysId: cell(raw["sys_id"]) || cell(raw["sysId"]) || cell(raw["id"]),
            success,
            raw
        };
        const name = optionalString(raw["flow_name"]) ?? optionalString(raw["name"]);
        if (name) entry.name = name;
        const message = optionalString(raw["message"]);
        if (message) entry.message = message;
        const errorMessage = optionalString(raw["errorMessage"]);
        if (errorMessage) entry.errorMessage = errorMessage;
        return entry;
    }

    /** Activate through a background script, with parameter embedding and a marker. */
    private async _activateViaScript(params: { flows: unknown[]; actions: unknown[] }): Promise<ActivateArtifactsResult> {
        const literal = JSON.stringify(params).replace(/[\u2028\u2029<>]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
        const script = `(function () {
    var P = ${literal};
    var helper = new FlowDesignerUtils();
    var result = helper.publishAll({ flows: P.flows, actions: P.actions });
    gs.print('${SCRIPT_MARKER}' + JSON.stringify(result));
})();`;
        let output: BackgroundScriptExecutionResult;
        try {
            output = await new BackgroundScriptExecutor(this._instance, "global").executeScript(script, "global", this._instance);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const cause = error instanceof Error ? error.cause : undefined;
            if (isPolicyRefusal(cause)) throw cause;
            throw new FlowPublishError("publish_rejected", { providerMessage: summarizeRequestError(error) }, error);
        }
        const lines = [...(output?.scriptResults ?? []).map(line => line.line), ...(output?.consoleResult ?? [])];
        const line = lines.map(decodeScriptLine).find(text => text.includes(SCRIPT_MARKER));
        if (!line) {
            throw new FlowPublishError("malformed_result", {
                providerMessage: "the fallback printed no result; check that the ServiceNow IDE Platform and IDE Runtime Services plugins are active"
            });
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(line.slice(line.indexOf(SCRIPT_MARKER) + SCRIPT_MARKER.length)) as unknown;
        } catch {
            throw new FlowPublishError("malformed_result");
        }
        const record = asRecord(parsed);
        const items = record?.["items"];
        const succeeded = record?.["successCount"];
        if (!Array.isArray(items) || !isNonNegativeInteger(succeeded) || succeeded > items.length) {
            throw new FlowPublishError("malformed_result");
        }
        const results: ActivateArtifactResultEntry[] = [];
        for (const value of items as unknown[]) {
            const raw = asRecord(value);
            if (!raw) throw new FlowPublishError("malformed_result");
            results.push(this._entry(raw, raw["status"] === "success" || raw["success"] === true));
        }
        return {
            via: "FlowDesignerUtils",
            summary: { total: items.length, succeeded, failed: items.length - succeeded },
            results
        };
    }

    /** The publish POST. Returns the response's `result`. */
    private async _postPublish(flowSysId: string, scope: string, isSubflow: boolean, definition: Record<string, unknown>): Promise<unknown> {
        let response: IHttpResponse<unknown>;
        try {
            response = await new ProcessFlowRequest(this._instance).post<unknown>(
                isSubflow ? "flow/{flow_sys_id}/subflow" : "flow/{flow_sys_id}/snapshot",
                { flow_sys_id: flowSysId },
                isSubflow ? { sysparm_transaction_scope: scope } : undefined,
                definition,
                PUBLISH_REQUIREMENT
            );
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const status = httpStatusFromRequestError(error);
            const detail = { flowSysId, status, providerMessage: providerMessage(requestErrorBody(error)) ?? summarizeRequestError(error) };
            if (status !== undefined && status >= 400 && status < 500) {
                throw new FlowPublishError("publish_rejected", detail, error);
            }
            throw new FlowPublishError("publish_outcome_unknown", detail, error);
        }
        const body = asRecord(response?.bodyObject) ?? asRecord(response?.data);
        const errors = body?.["errors"];
        const result = readProcessFlowResult(response);
        const apiError = readProcessFlowError(result);
        if ((Array.isArray(errors) && errors.length > 0) || apiError) {
            throw new FlowPublishError("publish_rejected", {
                flowSysId,
                status: response?.status,
                providerMessage: apiError?.errorMessage ?? `${(errors as unknown[]).length} error(s) reported`
            });
        }
        return result;
    }

    /** One bounded read of the flow record, raw values. */
    private async _readFlow(flowSysId: string): Promise<FlowRow> {
        let response: IHttpResponse<unknown>;
        try {
            response = await new TableAPIRequest(this._instance).get<unknown>(FLOW_TABLE, {
                sysparm_query: `sys_id=${flowSysId}`,
                sysparm_limit: "2",
                sysparm_fields: FLOW_FIELDS,
                sysparm_display_value: "false",
                sysparm_exclude_reference_link: "true"
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowPublishError("flow_not_found", { flowSysId, status: httpStatusFromRequestError(error) }, error);
        }
        const rows = asRecord(response?.bodyObject)?.["result"] ?? asRecord(response?.data)?.["result"];
        const row = Array.isArray(rows) && rows.length === 1 ? asRecord(rows[0]) : undefined;
        if (!row || cell(row["sys_id"]) !== flowSysId) {
            throw new FlowPublishError("flow_not_found", { flowSysId, status: response?.status });
        }
        return {
            sysId: flowSysId,
            type: cell(row["type"]),
            active: cell(row["active"]).toLowerCase(),
            status: cell(row["status"]),
            version: cell(row["version"]),
            scope: cell(row["sys_scope"]),
            masterSnapshot: cell(row["master_snapshot"]),
            latestSnapshot: cell(row["latest_snapshot"]),
            versionRecord: cell(row["version_record"])
        };
    }

    /** The record's scope is often empty for new flows; read it from the unscoped definition. */
    private async _definitionScope(flowSysId: string): Promise<string> {
        let response: IHttpResponse<unknown>;
        try {
            response = await new ProcessFlowRequest(this._instance).get<unknown>("flow/{flow_sys_id}", { flow_sys_id: flowSysId });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowPublishError("definition_unreadable", { flowSysId, status: httpStatusFromRequestError(error) }, error);
        }
        return cell(readProcessFlowData(readProcessFlowResult(response))?.["scope"]);
    }

    private async _leaseStatus(flowSysId: string): Promise<FlowPublishLeaseStatus> {
        try {
            const status = await new FlowSafeEdit(this._instance).readStatus(flowSysId);
            if (status.currentEditor) {
                return {
                    status: "held_by_other",
                    currentEditor: status.currentEditor,
                    warning: `${status.currentEditor} has flow ${flowSysId} open in Flow Designer`
                };
            }
            if (status.canUserEdit) {
                return {
                    status: "held_by_caller",
                    warning: `The publish left you an edit lock on flow ${flowSysId}; release it with FlowSafeEdit.releaseOwn`
                };
            }
            return { status: "absent" };
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const reason = summarizeRequestError(error);
            return { status: "unconfirmed", reason, warning: `The edit lock on flow ${flowSysId} could not be read (${reason})` };
        }
    }

    /** Refuse early, before any read, when the policy does not allow publishing (write and execute). */
    private _assertPermitted(): void {
        const decision = checkRequirement(PUBLISH_REQUIREMENT);
        if (!decision.allowed) {
            throw policyRefusal(decision);
        }
    }
}
