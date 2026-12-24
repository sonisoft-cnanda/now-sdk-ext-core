import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { ProcessFlowRequest } from "../../comm/http/ProcessFlowRequest";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { AggregateQuery } from "../aggregate/AggregateQuery";
import { GraphQLRequest, GraphQLRequestError, assertGraphQLSuccess } from "../../comm/http/GraphQLRequest";
import type { FlowEditLease } from "./FlowSafeEdit";
import {
    FLOW_LEASE_MISSING_MARKER,
    FlowPatchError,
    buildFlowPatchDocument,
    emptyInsertedIdentities,
    extractInsertedIdentities
} from "./authoring/FlowPatchBuilder";
import {
    ApplyFlowPatchOptions,
    CreateFlowDraftOptions,
    CreateFlowDraftResult,
    DeleteFlowDraftOptions,
    DeleteFlowDraftResult,
    FLOW_OWNED_TABLES,
    FlowDefinitionReadResult,
    FlowDraftProperties,
    FlowKind,
    FlowNameMatch,
    FlowPatch,
    FlowPatchResult,
    FlowRunAs,
    exactMatchQueryProblem,
    isFlowSysId,
    isFlowTransactionScope
} from "./authoring/FlowAuthoringModels";
import {
    httpStatusFromRequestError,
    readProcessFlowData,
    readProcessFlowError,
    readProcessFlowResult,
    summarizeRequestError
} from "./ProcessFlowResult";
import { SessionManager } from "../../comm/http/SessionManager";
import { READ_ONLY } from "../../policy/PolicyTypes";
import type {
    FlowCatalogVariable,
    FlowCatalogVariablesResult,
    FlowTableDescriptor,
    FlowTriggerBuild,
    FlowTriggerCatalogEntry,
    FlowTriggerDefinition,
    FlowTriggerInputDefinition,
    FlowTriggerOutputDefinition,
    FlowTriggerSpec
} from "./authoring/FlowAuthoringModels";
import {
    EXCLUDED_TRIGGER_TYPES,
    SUPPORTED_TRIGGER_TYPES,
    TRIGGER_DEFINITION_TABLE,
    TRIGGER_INPUT_NAME_PREFIX,
    TRIGGER_INPUT_TABLE,
    TRIGGER_OUTPUT_NAME_PREFIX,
    TRIGGER_OUTPUT_TABLE,
    TRIGGER_TEMPLATE_TABLE,
    UNVERIFIED_TRIGGER_REASON,
    assertSupportedTriggerType,
    buildTemplateTriggerInputs,
    buildTriggerInputs,
    buildTriggerInsert,
    cellDisplay,
    cellRaw,
    conditionInputFor,
    tableInputFor,
    triggerInputFromRow,
    triggerOutputFromRow,
    validateTriggerSpec
} from "./authoring/FlowTriggers";
import type { FlowActionDefinitionResult, ResolvedActionType } from "./authoring/FlowAuthoringModels";
import {
    readActionDefinition as readActionDefinitionRequest,
    resolveActionType as resolveActionTypeRequest
} from "./authoring/FlowActionSteps";
// NSE-118: data pills
import type {
    FlowLabelCachePlan,
    FlowLabelCachePlanOptions,
    FlowPillColumn,
    FlowPillColumnReader,
    FlowPillSource,
    FlowPillUse
} from "./authoring/FlowAuthoringModels";
import { bindPill as bindPillWithReader, planLabelCache as planLabelCacheWithReader } from "./authoring/FlowDataPills";
// NSE-120..NSE-123: subflows, variables, stages, manifest
import type { FlowStageSpec, FlowVariableSpec, ResolvedSubflow } from "./authoring/FlowAuthoringModels";
import { resolveSubflow as resolveSubflowRequest } from "./authoring/FlowSubflows";
import {
    buildFlowVariableInserts,
    existingFlowVariableConflicts,
    flowVariableIdentity,
    validateFlowVariableSpecs,
    verifyFlowVariablesReadback
} from "./authoring/FlowVariables";
import {
    buildStageInserts,
    resolveStageTemplate as resolveStageTemplateRequest,
    validateStageSpecs,
    verifyStagePlacementTargets,
    verifyStagesPlaced
} from "./authoring/FlowStages";
import { validateFlowManifest } from "./authoring/FlowManifest";
import type { FlowManifest } from "./authoring/FlowManifest";
import {
    planFlowCreation,
    verifyFlowCreationReadback,
    withFlowId
} from "./authoring/FlowManifestPlanner";
import type {
    CreateFlowFromManifestOptions,
    CreateFlowFromManifestResult,
    FlowContentOutcome,
    FlowCreatedStep,
    FlowCreationPlan,
    FlowCreationStage
} from "./authoring/FlowManifestPlanner";
import { isFlowPatchError } from "./authoring/FlowPatchBuilder";
import { FlowSafeEdit } from "./FlowSafeEdit";
import type { FlowCreateLeaseOutcome } from "./FlowSafeEdit";
import { FlowVersions } from "./FlowVersions";
import type { FlowVersionRecord } from "./FlowVersions";
import { FlowCaptureVerifier } from "./FlowCaptureVerifier";
import type { FlowCaptureContext, FlowCaptureReport } from "./FlowCaptureVerifier";
import { checkRequirement } from "../../policy/Policy";
import { policyRefusal } from "../../policy/PolicyRefusal";

/** Default annotation of the Autosave version `createFlowFromManifest` writes. */
const MANIFEST_VERSION_ANNOTATION = "nex flow create";

/**
 * What a direct patch helper ({@link FlowAuthoringManager.addFlowVariables}, {@link FlowAuthoringManager.placeStages}) did.
 * `unsent`: refused or unreadable before sending; `saved`: acknowledged and read back; `rejected` /
 * `unknown`: as `FlowPatchOutcome`; `not_persisted`: acknowledged, but the read-back did not show it.
 */
export type FlowContentPatchOutcome = "unsent" | "saved" | "rejected" | "unknown" | "not_persisted";

/** Result of {@link FlowAuthoringManager.addFlowVariables}. */
export interface AddFlowVariablesResult {
    success: boolean;
    outcome: FlowContentPatchOutcome;
    /** The variables sent, with the identity carried in `attributes`. */
    variables?: Array<{ name: string; uiUniqueIdentifier: string }>;
    /** Read-back or placement problems. */
    problems?: string[];
    httpStatus?: number;
    errorMessage?: string;
}

/** Result of {@link FlowAuthoringManager.placeStages}. */
export interface PlaceStagesResult {
    success: boolean;
    outcome: FlowContentPatchOutcome;
    /** The stages sent. */
    stages?: Array<{ stageId: string; label: string; order: number; componentIndexes: number[] }>;
    problems?: string[];
    httpStatus?: number;
    errorMessage?: string;
}

const FLOW_TABLE = "sys_hub_flow";
const SNAPSHOT_TABLE = "sys_hub_flow_snapshot";
/** Upper bound for a name lookup; a reconciliation reads 2. */
const MAX_NAME_LOOKUP = 50;
/** Snapshot rows read after a delete; a flow has one per publish at most in practice. */
const MAX_SNAPSHOT_READ = 50;
/** Key order the create uses for `findId`. */
const CREATE_ID_KEYS = ["sys_id", "sysId", "flowId", "id"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** A Table API cell as a string: the raw `value` of a display_value=all cell, or the scalar itself. */
function cellValue(value: unknown): string {
    const record = asRecord(value);
    if (record) {
        const inner = record["value"] ?? record["sys_id"] ?? record["display_value"];
        return typeof inner === "string" ? inner : "";
    }
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }
    return "";
}

/**
 * Walk the value depth first and return the first non-empty value
 * of one of `keys` (in key order per object). Arrays are walked but never read as objects.
 */
function findId(value: unknown, keys: readonly string[]): string {
    const seen = new Set<unknown>();
    const stack: unknown[] = [value];
    while (stack.length > 0) {
        const current = stack.shift();
        if (current === null || typeof current !== "object" || seen.has(current)) {
            continue;
        }
        seen.add(current);
        if (Array.isArray(current)) {
            stack.unshift(...(current as unknown[]));
            continue;
        }
        const record = current as Record<string, unknown>;
        for (const key of keys) {
            const candidate = cellValue(record[key]);
            if (candidate) {
                return candidate;
            }
        }
        stack.unshift(...Object.values(record));
    }
    return "";
}

/** The first of `keys` that holds an array, as its object entries; `[]` when none does. */
function recordList(definition: Record<string, unknown>, keys: readonly string[]): Record<string, unknown>[] {
    for (const key of keys) {
        const value = definition[key];
        if (Array.isArray(value)) {
            return (value as unknown[]).filter((entry): entry is Record<string, unknown> => asRecord(entry) !== undefined);
        }
    }
    return [];
}

/**
 * Stages as a list: the ProcessFlow read returns an object keyed by stageId,
 * code-built definitions may hold an array. Treating only the array as data hides every stage.
 */
function stageRecords(stages: unknown): Record<string, unknown>[] {
    const values: unknown[] = Array.isArray(stages) ? stages : asRecord(stages) ? Object.values(asRecord(stages)) : [];
    return values.filter((entry): entry is Record<string, unknown> => asRecord(entry) !== undefined);
}

/** The label cache entries: `labelCacheAsJsonString` parsed, else `label_cache`, else `labelCache`. */
function labelCacheRecords(definition: Record<string, unknown>): Record<string, unknown>[] | undefined {
    for (const key of ["labelCacheAsJsonString", "label_cache", "labelCache"]) {
        let value: unknown = definition[key];
        if (typeof value === "string") {
            try {
                value = JSON.parse(value) as unknown;
            } catch {
                continue;
            }
        }
        if (Array.isArray(value)) {
            return (value as unknown[]).filter((entry): entry is Record<string, unknown> => asRecord(entry) !== undefined);
        }
    }
    return undefined;
}

/**
 * Authoring operations on Flow Designer flows and subflows: create the empty draft
 * shell, find flows by exact name, and delete a draft with read-back verification.
 *
 * Execution (run, test, copy, publish) stays on `FlowManager`. Later authoring stories
 * add their methods here (content patches, definition read-back).
 *
 * Result convention, as in `FlowManager`: methods return `{ success, errorMessage? }`
 * objects and throw only for invalid input (nothing was sent) or a policy refusal,
 * which is always rethrown unchanged.
 */
export class FlowAuthoringManager {
    private _logger: Logger = new Logger("FlowAuthoringManager");
    private _instance: ServiceNowInstance;

    /** @param instance The instance every call of this manager is sent to. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    // ================================================================
    // NSE-114: create, find, delete
    // ================================================================

    /**
     * Build the body of the create call: the thirteen properties Flow Designer sends, with only
     * `name`, `description`, `type`, `scope` and `runAs` taken from `options`.
     * Pure; validates `options` and throws on invalid input.
     */
    public buildFlowProperties(options: CreateFlowDraftOptions): FlowDraftProperties {
        const { name, scope, type, description, runAs } = this._validateCreateOptions(options);
        return {
            name,
            description,
            type,
            status: "draft",
            active: false,
            scope,
            runAs,
            flowPriority: "MEDIUM",
            access: "public",
            protection: "",
            runWithRoles: { value: "", displayValue: "" },
            deleted: false,
            security: { can_read: true, can_write: true }
        };
    }

    /**
     * Create an empty draft flow or subflow.
     *
     * Sends exactly one `POST /api/now/processflow/flow?param_only_properties=true&sysparm_transaction_scope=<scope>`
     * with {@link buildFlowProperties} as the body, and never retries it. The new sys_id is
     * taken from `result.data` (a `findId` walk as a fallback) and must be a 32-character
     * lowercase hex id. The created flow has no trigger, steps or stages.
     *
     * Outcomes:
     * - `created`: the reply carried a valid id (`flowSysId`, `definition`).
     * - `rejected`: an HTTP 4xx, or an error in the ProcessFlow envelope. No reconciliation read.
     * - `ambiguous`: a 5xx, a timeout or other error without a status, or a reply without an id.
     *   The row may exist, so `sameNameFlows` lists up to two `sys_hub_flow` rows with the exact name.
     *
     * @throws Error for invalid options (nothing is sent), or the policy refusal unchanged.
     */
    public async createFlowDraft(options: CreateFlowDraftOptions): Promise<CreateFlowDraftResult> {
        const body = this.buildFlowProperties(options);
        const pfr = new ProcessFlowRequest(this._instance);
        this._logger.info(`Creating draft ${body.type} "${body.name}" in scope ${body.scope}`);

        let response: IHttpResponse<unknown>;
        try {
            response = await pfr.post<unknown>(
                "flow",
                {},
                { param_only_properties: "true", sysparm_transaction_scope: body.scope },
                body,
                undefined,
                true
            );
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const httpStatus = httpStatusFromRequestError(error);
            const summary = summarizeRequestError(error);
            if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
                this._logger.error(`Flow create rejected (HTTP ${httpStatus})`);
                return {
                    success: false,
                    outcome: "rejected",
                    httpStatus,
                    errorMessage: `ServiceNow rejected the flow create (HTTP ${httpStatus}); nothing was created. ${summary}`
                };
            }
            return this._reconcileAmbiguousCreate(body.name, `the create request failed: ${summary}`, httpStatus);
        }

        const result = readProcessFlowResult(response);
        const apiError = readProcessFlowError(result);
        if (apiError) {
            return {
                success: false,
                outcome: "rejected",
                errorMessage: `ProcessFlow API rejected the flow create: ${apiError.errorMessage}`,
                rawResponse: result
            };
        }

        const definition = readProcessFlowData(result);
        const flowSysId = (definition ? findId(definition, CREATE_ID_KEYS) : "") || findId(result, CREATE_ID_KEYS);
        if (!isFlowSysId(flowSysId)) {
            const problem = flowSysId
                ? "the create response carried an id that is not a 32-character hex sys_id"
                : "the create response did not include a flow id";
            return this._reconcileAmbiguousCreate(body.name, problem, undefined, result);
        }

        this._logger.info(`Created draft ${body.type} ${flowSysId}`);
        return { success: true, outcome: "created", flowSysId, definition, rawResponse: result };
    }

    /**
     * Find `sys_hub_flow` rows by exact name.
     *
     * Sends `GET /api/now/table/sys_hub_flow?sysparm_query=name=<name>` with `sysparm_limit=<limit>`,
     * raw values, and fields `sys_id,name,type,active,status,sys_scope`. The name is refused when it
     * contains `*`, an encoded-query metacharacter or a control character, so the query cannot widen.
     *
     * @param name Exact flow name
     * @param limit Rows to read, 1 to 50; default 2
     * @throws Error for an unsafe name or limit, when the read fails or its reply is malformed,
     *   or the policy refusal unchanged.
     */
    public async findFlowsByName(name: string, limit = 2): Promise<FlowNameMatch[]> {
        const problem = exactMatchQueryProblem(name);
        if (problem) {
            throw new Error(`Refusing to look up a flow by name: ${problem}.`);
        }
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_NAME_LOOKUP) {
            throw new Error(`Flow name lookup limit must be an integer from 1 to ${MAX_NAME_LOOKUP}.`);
        }
        const rows = await this._readRows(FLOW_TABLE, `name=${name}`, "sys_id,name,type,active,status,sys_scope", limit);
        return rows.map(row => ({
            sysId: cellValue(row["sys_id"]),
            name: cellValue(row["name"]),
            type: cellValue(row["type"]),
            active: cellValue(row["active"]),
            status: cellValue(row["status"]),
            scope: cellValue(row["sys_scope"])
        }));
    }

    /**
     * Delete a flow by exact sys_id and prove it is gone.
     *
     * Sends `DELETE /api/now/table/sys_hub_flow/<id>` (no transaction scope; the spike showed
     * a global draft or published flow deletes without one), then reads `sys_hub_flow` with
     * `sys_id=<id>`. `success` is true only when that read finds no row; a DELETE that failed
     * but left no row (a 404, a timeout after the delete) is a success with a warning.
     *
     * After a confirmed delete it reads `sys_hub_flow_snapshot` with `parent_flow=<id>` and
     * reports any rows left behind in `leftoverSnapshotSysIds` (a published flow leaves one);
     * it does not delete them. With `countOwnedRows` it counts the rows in
     * {@link FLOW_OWNED_TABLES} before and after through the aggregate API.
     *
     * This method does not check the flow's status: it is the failure-cleanup path for a
     * draft just created. NSE-132's remover adds the active-flow and editor checks.
     *
     * @throws Error for an invalid sys_id (nothing is sent), or the policy refusal unchanged.
     */
    public async deleteDraft(flowSysId: string, options: DeleteFlowDraftOptions = {}): Promise<DeleteFlowDraftResult> {
        if (!isFlowSysId(flowSysId)) {
            throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
        }
        const warnings: string[] = [];
        const owned = options.countOwnedRows ? await this._countOwnedRows(flowSysId) : undefined;

        let deleteFailure: string | undefined;
        let httpStatus: number | undefined;
        try {
            await new TableAPIRequest(this._instance).delete<unknown>(FLOW_TABLE, flowSysId, true);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            httpStatus = httpStatusFromRequestError(error);
            deleteFailure = httpStatus === 403
                ? `ServiceNow refused the delete (HTTP 403). The provider only deletes flows in the session's application scope: ` +
                  `the flow is in another application scope, so switch the session's current application to the flow's scope first.`
                : `removing it failed: ${summarizeRequestError(error)}`;
        }

        let stillPresent: boolean;
        try {
            stillPresent = (await this._readRows(FLOW_TABLE, `sys_id=${flowSysId}`, "sys_id", 1)).length > 0;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const readFailure = `the read-back after the delete failed (${summarizeRequestError(error)}), so removal is not confirmed`;
            return this._deleteResult(flowSysId, false, httpStatus, owned, undefined, undefined, warnings,
                deleteFailure ? `${deleteFailure}; ${readFailure}` : readFailure);
        }

        if (stillPresent) {
            return this._deleteResult(flowSysId, false, httpStatus, owned, undefined, undefined, warnings,
                deleteFailure ?? "it is still there after a delete request");
        }
        if (deleteFailure) {
            warnings.push(`The DELETE reported a failure (${deleteFailure}) but the row is absent on read-back.`);
        }

        let leftoverSnapshotSysIds: string[] | undefined;
        try {
            const snapshots = await this._readRows(SNAPSHOT_TABLE, `parent_flow=${flowSysId}`, "sys_id", MAX_SNAPSHOT_READ);
            leftoverSnapshotSysIds = snapshots.map(row => cellValue(row["sys_id"])).filter(id => id.length > 0);
            if (leftoverSnapshotSysIds.length > 0) {
                warnings.push(`${leftoverSnapshotSysIds.length} sys_hub_flow_snapshot row(s) still name the deleted flow in parent_flow; they were not deleted.`);
            }
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            warnings.push(`Leftover sys_hub_flow_snapshot rows could not be read: ${summarizeRequestError(error)}`);
        }

        const remaining = options.countOwnedRows ? await this._countOwnedRows(flowSysId) : undefined;
        this._logger.info(`Deleted flow ${flowSysId}`);
        return this._deleteResult(flowSysId, true, httpStatus, owned, remaining, leftoverSnapshotSysIds, warnings, undefined);
    }

    // ================================================================
    // NSE-115: flowPatch sender and definition read-back
    // ================================================================

    /**
     * Send one flowPatch and report what the instance acknowledged.
     *
     * Precondition: `lease` is the caller's edit lease on `patch.flowId` (an `acquired` lease from
     * `FlowSafeEdit`, or a `creation` lease for the first content patch on a flow just created).
     * The instance refuses any other patch on an existing flow. The lease is checked before
     * anything is sent; this method does not acquire or release it.
     *
     * Sends exactly one `POST /api/now/graphql` with the document from `buildFlowPatchDocument`
     * (`options.style`, default `create`) through `GraphQLRequest.mutate`, marked sensitive so a
     * failure does not log the patch, and never retries it. The GraphQL floor rule requires write.
     *
     * Outcomes:
     * - `saved`: no GraphQL errors and a `flow` result. `inserted` lists the `sysId` /
     *   `uiUniqueIdentifier` pairs of every section's `inserts`. The provider can still drop content
     *   it acknowledged: read the definition back ({@link readFlowDefinition}) and check it with
     *   `verifyInsertedIdentities` / `verifyStepReadback`.
     * - `rejected`: an HTTP 4xx, or GraphQL errors (validation errors arrive with HTTP 200).
     * - `unknown`: a timeout, a 5xx, a network error, or a reply without a readable `flow` result.
     *   The patch may have been applied; read the definition before deciding what to do.
     *
     * @throws FlowPatchError `lease_required` (no lease), `lease_mismatch` (the lease is for another
     *   flow) or `invalid_patch` (see `buildFlowPatchDocument`); nothing was sent.
     * @throws FlowPatchError `lease_missing` when the instance answers that the user does not hold
     *   the flow's safe-edit record (HTTP 200 with a `DataFetchingException`); nothing was saved.
     * @throws The policy refusal unchanged.
     */
    public async applyFlowPatch(patch: FlowPatch, lease: FlowEditLease, options: ApplyFlowPatchOptions = {}): Promise<FlowPatchResult> {
        this._assertLeaseCovers(patch, lease);
        const document = buildFlowPatchDocument(patch, { style: options.style });
        const label = options.operationLabel?.trim() || "flowPatch";
        const flowId = patch.flowId;
        this._logger.info(`Sending ${label} for flow ${flowId} (${lease.kind} lease)`);

        let body: unknown;
        try {
            const response = await new GraphQLRequest(this._instance).mutate<unknown>(document, undefined, { label, sensitive: true });
            body = response?.bodyObject ?? response?.data;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const summary = summarizeRequestError(error);
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes(FLOW_LEASE_MISSING_MARKER)) {
                throw this._leaseMissing(flowId, label, [summary]);
            }
            const httpStatus = httpStatusFromRequestError(error);
            if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
                this._logger.error(`${label} rejected (HTTP ${httpStatus})`);
                return {
                    success: false,
                    outcome: "rejected",
                    inserted: emptyInsertedIdentities(),
                    httpStatus,
                    errorMessage: `ServiceNow rejected ${label} on flow ${flowId} (HTTP ${httpStatus}); nothing was saved. ${summary}`
                };
            }
            const result = this._unknownPatch(flowId, label, `the request failed: ${summary}`, undefined);
            if (httpStatus !== undefined) result.httpStatus = httpStatus;
            return result;
        }

        if (body === null || typeof body !== "object" || Array.isArray(body)) {
            return this._unknownPatch(flowId, label, "the reply was not a GraphQL JSON object", body);
        }
        try {
            assertGraphQLSuccess(body, label);
        } catch (error) {
            const messages = error instanceof GraphQLRequestError ? error.messages : [String(error)];
            if (messages.some(text => text.includes(FLOW_LEASE_MISSING_MARKER))) {
                throw this._leaseMissing(flowId, label, messages);
            }
            this._logger.error(`${label} rejected with GraphQL errors`);
            return {
                success: false,
                outcome: "rejected",
                inserted: emptyInsertedIdentities(),
                errorMessage: `ServiceNow rejected ${label} on flow ${flowId}; nothing was saved. ${messages.join("; ")}`,
                rawResponse: body
            };
        }

        if (!this._patchFlowNode(body)) {
            return this._unknownPatch(flowId, label, "the reply had no snFlowDesigner.flow result", body);
        }
        this._logger.info(`${label} saved on flow ${flowId}`);
        return { success: true, outcome: "saved", inserted: extractInsertedIdentities(body), rawResponse: body };
    }

    /**
     * Read a flow's definition as Flow Designer sees it.
     *
     * Sends `GET /api/now/processflow/flow/<flowSysId>?sysparm_transaction_scope=<scope>`. The
     * definition is `result.data`. Fails when the request fails, when the envelope reports an error,
     * when there is no definition, or when the definition's `scope` is set and differs from `scope`.
     *
     * Normalizes for callers: `actionInstances` (else `actions`), `flowLogicInstances` (else
     * `flowLogics`), `subFlowInstances` (else `subflows`), `inputs` (else `flowInputs`), `outputs`
     * (else `flowOutputs`), `triggerInstances` and `flowVariables` are arrays (empty when absent);
     * `stages` is an array whether the read returns a list or, as it does, an object keyed by
     * stageId; `labelCache` is `labelCacheAsJsonString` parsed (else `label_cache` / `labelCache`),
     * undefined when none of them is a list.
     *
     * @param flowSysId The flow's sys_id
     * @param scope The flow's transaction scope: `global` or an application sys_id. Required.
     * @throws Error for an invalid sys_id or a missing or invalid scope (nothing is sent), or the policy refusal unchanged.
     */
    public async readFlowDefinition(flowSysId: string, scope: string): Promise<FlowDefinitionReadResult> {
        if (!isFlowSysId(flowSysId)) {
            throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
        }
        if (typeof scope !== "string" || scope.trim().length === 0) {
            throw new Error(`Flow ${flowSysId} has no transaction scope for the ProcessFlow read; a scope is required.`);
        }
        if (!isFlowTransactionScope(scope)) {
            throw new Error("Flow scope must be 'global' or a 32-character lowercase hex sys_scope sys_id, not a display name.");
        }

        let response: IHttpResponse<unknown>;
        try {
            response = await new ProcessFlowRequest(this._instance).get<unknown>(
                "flow/{flow_sys_id}",
                { flow_sys_id: flowSysId },
                { sysparm_transaction_scope: scope },
                true
            );
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const failure: FlowDefinitionReadResult = {
                success: false,
                errorMessage: `Reading flow ${flowSysId} failed: ${summarizeRequestError(error)}`
            };
            const httpStatus = httpStatusFromRequestError(error);
            if (httpStatus !== undefined) failure.httpStatus = httpStatus;
            return failure;
        }

        const result = readProcessFlowResult(response);
        const apiError = readProcessFlowError(result);
        if (apiError) {
            return { success: false, errorMessage: `ProcessFlow API rejected the read of flow ${flowSysId}: ${apiError.errorMessage}` };
        }
        const resultRecord = asRecord(result);
        const definition = readProcessFlowData(result)
            ?? readProcessFlowData(resultRecord?.["result"])
            ?? (resultRecord && !("data" in resultRecord) && "id" in resultRecord ? resultRecord : undefined);
        if (!definition) {
            return { success: false, errorMessage: `The ProcessFlow read of flow ${flowSysId} returned no definition.` };
        }
        const returnedScope = cellValue(definition["scope"]);
        if (returnedScope && returnedScope !== scope) {
            return {
                success: false,
                definition,
                errorMessage: `The ProcessFlow read of flow ${flowSysId} returned scope ${returnedScope}, not the requested ${scope}.`
            };
        }

        return {
            success: true,
            definition,
            triggerInstances: recordList(definition, ["triggerInstances"]),
            actionInstances: recordList(definition, ["actionInstances", "actions"]),
            flowLogicInstances: recordList(definition, ["flowLogicInstances", "flowLogics"]),
            subFlowInstances: recordList(definition, ["subFlowInstances", "subflows"]),
            flowVariables: recordList(definition, ["flowVariables"]),
            inputs: recordList(definition, ["inputs", "flowInputs"]),
            outputs: recordList(definition, ["outputs", "flowOutputs"]),
            stages: stageRecords(definition["stages"]),
            labelCache: labelCacheRecords(definition)
        };
    }

    // ================================================================
    // NSE-116: action types and their input schema
    // ================================================================

    /**
     * Resolve an action type by display name or sys_id to one published `sys_hub_action_type_definition` row.
     *
     * Sends one `GET /api/now/table/sys_hub_action_type_definition`: for a name,
     * `sysparm_query=name=<name>^ORf_name=<name>^active=true` (limit 20, display_value=all) and an exact
     * case-insensitive name filter; for a 32-character hex value, `sysparm_query=sys_id=<id>`. Verifies
     * exactly one match that is not inactive or unpublished. An ambiguous name fails with `candidates`
     * (sys_id, internal name, scope) and is never guessed; pass a sys_id instead.
     *
     * @throws Error for a blank name or one with `*`, an encoded-query metacharacter or a control
     *   character (nothing is sent), or the policy refusal unchanged.
     */
    public async resolveActionType(nameOrSysId: string): Promise<ResolvedActionType> {
        return resolveActionTypeRequest(this._instance, nameOrSysId);
    }

    /**
     * Read an action type's definition and declared inputs.
     *
     * Sends `GET /api/now/processflow/action/action_types/<actionTypeSysId>?sysparm_transaction_scope=<scope>`.
     * The schema is the definition's top-level `inputs` (a deep walk when absent); an empty schema is
     * a failure. Feed `schema` to `buildTypedInputs` and `metadata` to `buildActionInsert`.
     *
     * @param scope The flow's transaction scope: `global` or an application sys_id.
     * @throws Error for an invalid sys_id or scope (nothing is sent), or the policy refusal unchanged.
     */
    public async readActionDefinition(actionTypeSysId: string, scope: string): Promise<FlowActionDefinitionResult> {
        return readActionDefinitionRequest(this._instance, actionTypeSysId, scope);
    }

    // ================================================================
    // Internals
    // ================================================================

    /** Refuse, before sending, a patch the lease does not cover. */
    private _assertLeaseCovers(patch: FlowPatch, lease: FlowEditLease): void {
        const flowId: unknown = asRecord(patch)?.["flowId"];
        const flowSysId = typeof flowId === "string" ? flowId : undefined;
        const record = asRecord(lease);
        if (!record || typeof record["flowSysId"] !== "string" || (record["kind"] !== "acquired" && record["kind"] !== "creation")) {
            throw new FlowPatchError("lease_required",
                "A flow patch needs the caller's edit lease on the flow (FlowSafeEdit, or the creation lease for a flow just created); " +
                "none was given. Nothing was sent.",
                flowSysId);
        }
        if (record["flowSysId"] !== flowId) {
            throw new FlowPatchError("lease_mismatch",
                `The edit lease is for flow ${record["flowSysId"]}, but the patch targets flow ${flowSysId ?? "(no flowId)"}. Nothing was sent.`,
                flowSysId);
        }
    }

    private _leaseMissing(flowId: string, label: string, messages: string[]): FlowPatchError {
        this._logger.error(`${label} refused: no safe-edit record for flow ${flowId}`);
        return new FlowPatchError("lease_missing",
            `ServiceNow refused ${label}: the user does not hold the safe-edit lease on flow ${flowId}. Nothing was saved. ` +
            `Acquire the lease (FlowSafeEdit) and send the patch again.`,
            flowId, messages);
    }

    private _unknownPatch(flowId: string, label: string, problem: string, rawResponse: unknown): FlowPatchResult {
        this._logger.warn(`${label} outcome unknown: ${problem}`);
        const result: FlowPatchResult = {
            success: false,
            outcome: "unknown",
            inserted: emptyInsertedIdentities(),
            errorMessage: `The outcome of ${label} on flow ${flowId} is unknown (${problem}); it may have been applied. ` +
                `Read the flow definition back before retrying. No retry was attempted.`
        };
        if (rawResponse !== undefined) result.rawResponse = rawResponse;
        return result;
    }

    /** `data.global.snFlowDesigner.flow` of a patch reply, when it is an object. */
    private _patchFlowNode(body: unknown): Record<string, unknown> | undefined {
        const data = asRecord(asRecord(body)?.["data"]);
        const designer = asRecord(asRecord(data?.["global"])?.["snFlowDesigner"]);
        return asRecord(designer?.["flow"]);
    }

    private _validateCreateOptions(options: CreateFlowDraftOptions): Required<CreateFlowDraftOptions> {
        if (!options || typeof options !== "object") {
            throw new Error("Flow create options are required.");
        }
        if (typeof options.name !== "string" || options.name.trim().length === 0) {
            throw new Error("Flow name is required.");
        }
        const nameProblem = exactMatchQueryProblem(options.name);
        if (nameProblem) {
            throw new Error(`Flow name cannot be used: ${nameProblem}. An ambiguous create is reconciled by exact name.`);
        }
        if (typeof options.scope !== "string" || options.scope.trim().length === 0) {
            throw new Error("Flow scope is required.");
        }
        if (!isFlowTransactionScope(options.scope)) {
            throw new Error("Flow scope must be 'global' or a 32-character lowercase hex sys_scope sys_id, not a display name.");
        }
        const type: FlowKind = options.type ?? "flow";
        if (type !== "flow" && type !== "subflow") {
            throw new Error("Flow type must be 'flow' or 'subflow'.");
        }
        const runAs: FlowRunAs = options.runAs ?? "user";
        if (runAs !== "user" && runAs !== "system") {
            throw new Error("Flow runAs must be 'user' or 'system'.");
        }
        const description = options.description ?? "";
        if (typeof description !== "string") {
            throw new Error("Flow description must be a string.");
        }
        return { name: options.name, scope: options.scope, type, runAs, description };
    }

    /** Read same-name flows, never retry. */
    private async _reconcileAmbiguousCreate(
        name: string,
        problem: string,
        httpStatus: number | undefined,
        rawResponse?: unknown
    ): Promise<CreateFlowDraftResult> {
        try {
            const sameNameFlows = await this.findFlowsByName(name, 2);
            this._logger.warn(`Flow create was ambiguous; ${sameNameFlows.length} flow(s) found with the same name`);
            return {
                success: false,
                outcome: "ambiguous",
                httpStatus,
                sameNameFlows,
                errorMessage: `Flow creation was ambiguous (${problem}); reconciliation found ${sameNameFlows.length} flow(s) ` +
                    `named "${name}". No retry was attempted.`,
                rawResponse
            };
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            return {
                success: false,
                outcome: "ambiguous",
                httpStatus,
                errorMessage: `Flow creation was ambiguous (${problem}), and the reconciliation read failed ` +
                    `(${summarizeRequestError(error)}). The flow may exist. No retry was attempted.`,
                rawResponse
            };
        }
    }

    /**
     * Read rows through the Table API (raw values). Throws when the reply is not a 200 with
     * an array of at most `limit` objects.
     */
    private async _readRows(table: string, query: string, fields: string, limit: number): Promise<Array<Record<string, unknown>>> {
        const response = await new TableAPIRequest(this._instance).get<unknown>(table, {
            sysparm_query: query,
            sysparm_fields: fields,
            sysparm_limit: String(limit),
            sysparm_display_value: "false",
            sysparm_exclude_reference_link: "true"
        }, true);
        const rows = asRecord(response?.bodyObject)?.["result"] ?? asRecord(response?.data)?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows) || rows.length > limit) {
            throw new Error(`Unexpected Table API reply reading ${table} (status ${response?.status ?? "unknown"}).`);
        }
        const records: Array<Record<string, unknown>> = [];
        for (const row of rows as unknown[]) {
            const record = asRecord(row);
            if (!record) {
                throw new Error(`Unexpected Table API row reading ${table}.`);
            }
            records.push(record);
        }
        return records;
    }

    private async _countOwnedRows(flowSysId: string): Promise<Record<string, number | null>> {
        const aggregate = new AggregateQuery(this._instance);
        const counts: Record<string, number | null> = {};
        for (const { table, field } of FLOW_OWNED_TABLES) {
            try {
                counts[table] = await aggregate.count({ table, query: `${field}=${flowSysId}` });
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                counts[table] = null;
            }
        }
        return counts;
    }

    private _deleteResult(
        flowSysId: string,
        success: boolean,
        httpStatus: number | undefined,
        owned: Record<string, number | null> | undefined,
        remaining: Record<string, number | null> | undefined,
        leftoverSnapshotSysIds: string[] | undefined,
        warnings: string[],
        errorMessage: string | undefined
    ): DeleteFlowDraftResult {
        const result: DeleteFlowDraftResult = { success, flowSysId };
        if (httpStatus !== undefined) result.httpStatus = httpStatus;
        if (owned) result.owned = owned;
        if (remaining) result.remaining = remaining;
        if (leftoverSnapshotSysIds) result.leftoverSnapshotSysIds = leftoverSnapshotSysIds;
        if (warnings.length > 0) result.warnings = warnings;
        if (errorMessage) result.errorMessage = errorMessage;
        return result;
    }

    // ================================================================
    // NSE-117: trigger definitions, templates, inputs, catalog variables
    // ================================================================

    /**
     * Resolve a trigger family to its active definition.
     *
     * Sends `GET /api/now/table/sys_hub_trigger_definition` with `sysparm_query=type=<type>^active=true`,
     * `sysparm_limit=5`, `sysparm_display_value=all`, fields `sys_id,name,type,active,category`. Exactly
     * one row is required. `triggerType` is the display value of `category` (the raw value is the
     * category's sys_id).
     *
     * @param type A family in `SUPPORTED_TRIGGER_TYPES`
     * @throws Error for an unsupported type (nothing is sent; `analytics` and `rest` name their reason),
     *   when no definition is found or active, when it is ambiguous, when the row has no valid sys_id,
     *   another type or no category, when the read fails; or the policy refusal unchanged.
     */
    public async resolveTriggerDefinition(type: string): Promise<FlowTriggerDefinition> {
        assertSupportedTriggerType(type);
        const rows = await this._readTriggerRows(TRIGGER_DEFINITION_TABLE, `type=${type}^active=true`,
            "sys_id,name,type,active,category", 5);
        if (rows.length !== 1) {
            throw new Error(rows.length === 0
                ? `Trigger definition not found or inactive: ${type}.`
                : `Trigger definition is ambiguous: ${type} (${rows.length} active definitions).`);
        }
        const row = rows[0];
        const definition: FlowTriggerDefinition = {
            sysId: cellRaw(row["sys_id"]),
            name: cellDisplay(row["name"]) || cellRaw(row["name"]),
            type: cellRaw(row["type"]),
            triggerType: cellDisplay(row["category"])
        };
        if (!isFlowSysId(definition.sysId)) {
            throw new Error(`Trigger definition ${type} has no valid sys_id.`);
        }
        if (definition.type !== type) {
            throw new Error(`Trigger definition lookup for ${type} returned type ${definition.type || "(none)"}.`);
        }
        if (!definition.triggerType) {
            throw new Error(`Trigger definition ${type} has no resolvable trigger category.`);
        }
        return definition;
    }

    /**
     * Resolve a published trigger template.
     *
     * A name is first looked up with `GET /api/now/table/sys_hub_trigger_template`
     * (`sysparm_query=name=<name>`, limit 2, fields `sys_id,name`); exactly one row is required. Then
     * sends `GET /api/now/hub/trigger/<id>?draft=false&recordClassName=sys_hub_trigger_template` and
     * reads `result.data`. The template must have an `id`, a `type` and a `publishedTriggerId`.
     *
     * The result uses the template id as `sysId`, `publishedTriggerId` as `publishedVersion`, the
     * template's `triggerType` or `category` (display) as `triggerType`, else `Record` for a
     * `record_*` type; `baseDefinitionSysId` is the template's `triggerDefinition`.
     *
     * @param nameOrSysId Exact template name, or its 32-character lowercase hex sys_id
     * @throws Error for an unsafe name (nothing is sent), not found, ambiguous, unpublished, a failed
     *   read or a reply without the template; or the policy refusal unchanged.
     */
    public async resolveTriggerTemplate(nameOrSysId: string): Promise<FlowTriggerDefinition> {
        let templateId: string;
        const candidateId = String(nameOrSysId);
        if (isFlowSysId(candidateId)) {
            templateId = candidateId;
        } else {
            const problem = exactMatchQueryProblem(nameOrSysId);
            if (problem) {
                throw new Error(`Refusing to look up a trigger template by name: ${problem}.`);
            }
            const rows = await this._readTriggerRows(TRIGGER_TEMPLATE_TABLE, `name=${nameOrSysId}`, "sys_id,name", 2, "false");
            if (rows.length !== 1) {
                throw new Error(rows.length === 0
                    ? `Trigger template "${nameOrSysId}" not found.`
                    : `Trigger template name "${nameOrSysId}" is ambiguous; give its sys_id.`);
            }
            templateId = cellRaw(rows[0]["sys_id"]);
            if (!isFlowSysId(templateId)) {
                throw new Error(`Trigger template "${nameOrSysId}" has no valid sys_id.`);
            }
        }

        const template = await this._readHubTrigger(templateId);
        const id = cellRaw(template["id"]);
        const type = cellRaw(template["type"]);
        const publishedVersion = cellRaw(template["publishedTriggerId"]);
        if (!isFlowSysId(id)) {
            throw new Error(`Trigger template "${nameOrSysId}" did not return a valid id.`);
        }
        if (!publishedVersion) {
            throw new Error(`Trigger template "${nameOrSysId}" is not published (it has no publishedTriggerId); publish it first.`);
        }
        if (!type) {
            throw new Error(`Trigger template "${nameOrSysId}" did not return a base trigger type.`);
        }
        const triggerType = cellDisplay(template["triggerType"]) || cellDisplay(template["category"])
            || (type.startsWith("record_") ? "Record" : "");
        const values = Array.isArray(template["triggerValues"]) ? (template["triggerValues"] as unknown[]) : [];
        return {
            sysId: id,
            name: cellDisplay(template["name"]) || nameOrSysId,
            type,
            triggerType,
            publishedVersion,
            isTemplate: true,
            baseDefinitionSysId: cellRaw(template["triggerDefinition"]),
            triggerValues: values.filter((entry): entry is Record<string, unknown> => asRecord(entry) !== undefined)
        };
    }

    /**
     * Read the inputs a trigger definition declares.
     *
     * Sends `GET /api/now/table/sys_hub_trigger_input` with
     * `sysparm_query=name=var__m_sys_hub_trigger_input_<id>^ORDERBYorder`, limit 200,
     * `sysparm_display_value=all`. The definition is matched by `name` only (the `model` reference is
     * empty for most definitions). Rows without an `element` are dropped; see `triggerInputFromRow`.
     *
     * @throws Error for an invalid sys_id (nothing is sent) or a failed read; or the policy refusal unchanged.
     */
    public async readTriggerInputDefinitions(definitionSysId: string): Promise<FlowTriggerInputDefinition[]> {
        if (!isFlowSysId(definitionSysId)) {
            throw new Error("Trigger definition id must be a 32-character lowercase hex sys_id.");
        }
        const rows = await this._readTriggerRows(TRIGGER_INPUT_TABLE,
            `name=${TRIGGER_INPUT_NAME_PREFIX}${definitionSysId}^ORDERBYorder`,
            "sys_id,element,label,column_label,internal_type,mandatory,order,max_length,default_value,attributes,choice," +
            "reference,use_dependent_field,dependent_on_field,read_only,hint",
            200);
        return rows.map(row => triggerInputFromRow(row)).filter(input => input.name.length > 0);
    }

    /**
     * Read the outputs a trigger definition declares (the trigger's data pills).
     *
     * Sends `GET /api/now/table/sys_hub_trigger_output` with
     * `sysparm_query=name=var__m_sys_hub_trigger_output_<id>^ORDERBYorder`, limit 200,
     * `sysparm_display_value=all`. `type` is mapped from the `internal_type` label (`flowOutputType`).
     *
     * @throws Error for an invalid sys_id (nothing is sent) or a failed read; or the policy refusal unchanged.
     */
    public async readTriggerOutputDefinitions(definitionSysId: string): Promise<FlowTriggerOutputDefinition[]> {
        if (!isFlowSysId(definitionSysId)) {
            throw new Error("Trigger definition id must be a 32-character lowercase hex sys_id.");
        }
        const rows = await this._readTriggerRows(TRIGGER_OUTPUT_TABLE,
            `name=${TRIGGER_OUTPUT_NAME_PREFIX}${definitionSysId}^ORDERBYorder`,
            "sys_id,element,label,column_label,internal_type,order,max_length,reference",
            200);
        return rows.map(row => triggerOutputFromRow(row)).filter(output => output.name.length > 0);
    }

    /**
     * Read a table's label and display column for a record trigger's table input.
     *
     * Sends `GET /api/now/table/sys_db_object` (`name=<table>`, limit 2, fields `name,label,super_class`);
     * exactly one row with a label is required. Then `GET /api/now/table/sys_dictionary`
     * (`name=<table>^display=true`, limit 5, field `element`); when there is none it reads the parent
     * (`sys_db_object`, `sys_id=<super_class>`) and repeats, at most 16 levels. No match gives `''`.
     * (The ProcessFlow route `/api/now/processflow/trigger/record/table` does not exist.)
     *
     * @throws Error for an invalid table name (nothing is sent), a missing or ambiguous table, a table
     *   without a label, or a failed read; or the policy refusal unchanged.
     */
    public async readTableDescriptor(table: string): Promise<FlowTableDescriptor> {
        const name = typeof table === "string" ? table.trim() : "";
        if (!/^[A-Za-z0-9_]+$/.test(name)) {
            throw new Error("Table name must be a non-empty name of letters, digits and underscores.");
        }
        const rows = await this._readTriggerRows("sys_db_object", `name=${name}`, "name,label,super_class", 2);
        if (rows.length !== 1) {
            throw new Error(rows.length === 0 ? `Table not found: ${name}.` : `Table name is ambiguous: ${name}.`);
        }
        const label = cellDisplay(rows[0]["label"]) || cellRaw(rows[0]["label"]);
        if (!label) {
            throw new Error(`Table ${name} has no label.`);
        }
        let current = name;
        let parentId = cellRaw(rows[0]["super_class"]);
        for (let depth = 0; depth < 16 && current; depth += 1) {
            const fields = await this._readTriggerRows("sys_dictionary", `name=${current}^display=true`, "element", 5);
            const element = fields.map(row => cellRaw(row["element"])).find(value => value.length > 0);
            if (element) {
                return { table: name, label, displayField: element };
            }
            if (!isFlowSysId(parentId)) {
                break;
            }
            const parents = await this._readTriggerRows("sys_db_object", `sys_id=${parentId}`, "name,super_class", 2);
            if (parents.length !== 1) {
                break;
            }
            current = cellRaw(parents[0]["name"]);
            parentId = cellRaw(parents[0]["super_class"]);
        }
        return { table: name, label, displayField: "" };
    }

    /**
     * Build the `triggerInstances.insert` entry for a flow. Reads only; nothing is written.
     *
     * For `spec.type`: resolves the definition ({@link resolveTriggerDefinition}), reads its declared
     * inputs, maps `table` onto the declared `table` / `u_table` / `target_table` input and `condition`
     * onto `condition` / `email_conditions` / `business_calendar_condition`, reads the table descriptor
     * when the table input has a value (supplied or default), and builds every declared input
     * (`buildTriggerInputs`).
     *
     * For `spec.template`: resolves the template ({@link resolveTriggerTemplate}) and builds its stored
     * values (`buildTemplateTriggerInputs`) with `inputs`, `table` and `condition` overriding by name.
     *
     * Then reads the outputs of the definition (for a template, of its base definition; none when the
     * template names no valid base) for pill resolution.
     *
     * @param flowSysId The flow the trigger is for
     * @param spec See `validateTriggerSpec`
     * @throws Error for an invalid flow id or spec (nothing is sent), a shortcut with no matching declared
     *   input, an undeclared input, an empty mandatory input, or any resolver failure; or the policy refusal unchanged.
     */
    public async buildTrigger(flowSysId: string, spec: FlowTriggerSpec): Promise<FlowTriggerBuild> {
        if (!isFlowSysId(flowSysId)) {
            throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
        }
        validateTriggerSpec(spec);

        if (spec.template !== undefined) {
            const definition = await this.resolveTriggerTemplate(spec.template.trim());
            const overrides: Record<string, unknown> = { ...(spec.inputs ?? {}) };
            if (spec.table !== undefined) overrides["table"] = spec.table.trim();
            if (spec.condition !== undefined) overrides["condition"] = spec.condition;
            const inputs = buildTemplateTriggerInputs(definition.triggerValues ?? [], overrides);
            const insert = buildTriggerInsert(flowSysId, definition, inputs);
            const outputs = isFlowSysId(definition.baseDefinitionSysId)
                ? await this.readTriggerOutputDefinitions(definition.baseDefinitionSysId)
                : [];
            return { insert, definition, outputs };
        }

        const definition = await this.resolveTriggerDefinition(spec.type);
        const declared = await this.readTriggerInputDefinitions(definition.sysId);
        const tableInput = tableInputFor(declared);
        const conditionInput = conditionInputFor(declared);
        const supplied: Record<string, unknown> = { ...(spec.inputs ?? {}) };
        if (spec.table !== undefined) {
            if (!tableInput) {
                throw new Error(`Trigger ${definition.type} does not declare a table input.`);
            }
            supplied[tableInput.name] = spec.table.trim();
        }
        if (spec.condition !== undefined) {
            if (!conditionInput) {
                throw new Error(`Trigger ${definition.type} does not declare a condition input.`);
            }
            supplied[conditionInput.name] = spec.condition;
        }
        let descriptor: FlowTableDescriptor | null = null;
        if (tableInput) {
            const tableValue = Object.hasOwn(supplied, tableInput.name)
                ? supplied[tableInput.name]
                : tableInput.defaultValue;
            if (typeof tableValue === "string" && tableValue.length > 0) {
                descriptor = await this.readTableDescriptor(tableValue);
            }
        }
        const inputs = buildTriggerInputs(declared, supplied, descriptor);
        const insert = buildTriggerInsert(flowSysId, definition, inputs);
        const outputs = await this.readTriggerOutputDefinitions(definition.sysId);
        return { insert, definition, outputs };
    }

    /**
     * List a catalog item's variables as a `service_catalog` trigger sees them.
     *
     * Sends `POST /api/now/processflow/flow/<flowSysId>/service_get_catalog_variables?sysparm_transaction_scope=<scope>`
     * with `{"flow_catalog_model": <catalogItemSysId>, "includeMultiRowVariableSets": true, "selectedVariables": ""}`.
     * The POST only reads, so it is declared `READ_ONLY` and works in read-only mode. The flow must exist.
     *
     * Fails (`success: false`) when the request fails, the envelope reports an error, or
     * `result.data.availableList` is not a list. On success `catalogVariablesInput` is the variable ids
     * joined by commas: the value of the trigger's `catalog_variables` input.
     *
     * @param scope `global` (default) or an application sys_id
     * @throws Error for an invalid flow id, catalog item id or scope (nothing is sent), or the policy refusal unchanged.
     */
    public async readCatalogItemVariables(flowSysId: string, catalogItemSysId: string, scope = "global"): Promise<FlowCatalogVariablesResult> {
        if (!isFlowSysId(flowSysId)) {
            throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
        }
        if (!isFlowSysId(catalogItemSysId)) {
            throw new Error("Catalog item sys_id must be a 32-character lowercase hex sys_id.");
        }
        if (!isFlowTransactionScope(scope)) {
            throw new Error("Flow scope must be 'global' or a 32-character lowercase hex sys_scope sys_id, not a display name.");
        }
        let response: IHttpResponse<unknown>;
        try {
            response = await new ProcessFlowRequest(this._instance).post<unknown>(
                "flow/{flow_sys_id}/service_get_catalog_variables",
                { flow_sys_id: flowSysId },
                { sysparm_transaction_scope: scope },
                { flow_catalog_model: catalogItemSysId, includeMultiRowVariableSets: true, selectedVariables: "" },
                READ_ONLY,
                true
            );
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const failure: FlowCatalogVariablesResult = {
                success: false,
                errorMessage: `Catalog variable lookup for flow ${flowSysId} failed: ${summarizeRequestError(error)}`
            };
            const httpStatus = httpStatusFromRequestError(error);
            if (httpStatus !== undefined) failure.httpStatus = httpStatus;
            return failure;
        }
        const result = readProcessFlowResult(response);
        const apiError = readProcessFlowError(result);
        if (apiError) {
            return { success: false, errorMessage: `ProcessFlow API rejected the catalog variable lookup: ${apiError.errorMessage}` };
        }
        const list = readProcessFlowData(result)?.["availableList"];
        if (!Array.isArray(list)) {
            return {
                success: false,
                errorMessage: "Catalog variable lookup returned no availableList; check the flow and catalog item sys_ids and the transaction scope."
            };
        }
        const truthy = (value: unknown): boolean => value === true || (typeof value === "string" && value.toLowerCase() === "true");
        const variables: FlowCatalogVariable[] = (list as unknown[])
            .map(entry => asRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== undefined)
            .map(entry => ({
                id: cellRaw(entry["id"]),
                name: cellRaw(entry["name"]),
                label: cellDisplay(entry["label"]),
                type: cellRaw(entry["type"]),
                mandatory: truthy(entry["mandatory"]),
                readonly: truthy(entry["readonly"])
            }));
        return { success: true, variables, catalogVariablesInput: variables.map(variable => variable.id).join(",") };
    }

    /**
     * List the active trigger definitions, each marked supported or excluded.
     *
     * Sends `GET /api/now/table/sys_hub_trigger_definition` with `active=true^ORDERBYname`, limit 200,
     * `sysparm_display_value=all`, fields `sys_id,name,type,active,category,description`. `category` is the
     * category's display name. An unsupported type carries its reason (`analytics`, `rest`) or
     * `UNVERIFIED_TRIGGER_REASON`.
     *
     * @throws Error when the read fails; or the policy refusal unchanged.
     */
    public async listTriggerCatalog(): Promise<FlowTriggerCatalogEntry[]> {
        const rows = await this._readTriggerRows(TRIGGER_DEFINITION_TABLE, "active=true^ORDERBYname",
            "sys_id,name,type,active,category,description", 200);
        return rows.map(row => {
            const type = cellRaw(row["type"]);
            const supported = SUPPORTED_TRIGGER_TYPES.has(type);
            return {
                sysId: cellRaw(row["sys_id"]),
                type,
                name: cellDisplay(row["name"]) || cellRaw(row["name"]),
                category: cellDisplay(row["category"]),
                description: cellDisplay(row["description"]),
                supported,
                excludedReason: supported ? "" : EXCLUDED_TRIGGER_TYPES.get(type) ?? UNVERIFIED_TRIGGER_REASON
            };
        });
    }

    /**
     * Table API read for the trigger methods: `sysparm_display_value` (default `all`) and
     * `sysparm_exclude_reference_link=true`. Throws when the reply is not a 200 with an array of at
     * most `limit` objects; a failed request is rethrown without its response body.
     */
    private async _readTriggerRows(
        table: string,
        query: string,
        fields: string,
        limit: number,
        displayValue: "all" | "false" = "all"
    ): Promise<Array<Record<string, unknown>>> {
        let response: IHttpResponse<unknown>;
        try {
            response = await new TableAPIRequest(this._instance).get<unknown>(table, {
                sysparm_query: query,
                sysparm_limit: String(limit),
                sysparm_display_value: displayValue,
                sysparm_fields: fields,
                sysparm_exclude_reference_link: "true"
            }, true);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new Error(`Reading ${table} failed: ${summarizeRequestError(error)}`);
        }
        const rows = asRecord(response?.bodyObject)?.["result"] ?? asRecord(response?.data)?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows) || rows.length > limit) {
            throw new Error(`Unexpected Table API reply reading ${table} (status ${response?.status ?? "unknown"}).`);
        }
        return (rows as unknown[]).map(row => {
            const record = asRecord(row);
            if (!record) {
                throw new Error(`Unexpected Table API row reading ${table}.`);
            }
            return record;
        });
    }

    /**
     * `GET /api/now/hub/trigger/<id>?draft=false&recordClassName=sys_hub_trigger_template` (outside the
     * ProcessFlow base path, so sent through the session directly). Returns `result.data`, else `data`,
     * else `result`, when it is an object; throws otherwise.
     */
    private async _readHubTrigger(templateId: string): Promise<Record<string, unknown>> {
        let response: IHttpResponse<unknown>;
        try {
            response = await SessionManager.getInstance().getRequest(this._instance).get<unknown>({
                path: `/api/now/hub/trigger/${encodeURIComponent(templateId)}`,
                method: "GET",
                headers: { Accept: "application/json" },
                body: null,
                sensitive: true,
                query: { draft: "false", recordClassName: TRIGGER_TEMPLATE_TABLE }
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new Error(`Reading trigger template ${templateId} failed: ${summarizeRequestError(error)}`);
        }
        const body = asRecord(response?.bodyObject) ?? asRecord(response?.data);
        const result = asRecord(body?.["result"]);
        const template = asRecord(result?.["data"]) ?? asRecord(body?.["data"]) ?? result;
        if (!response || response.status !== 200 || !template) {
            throw new Error(`Unexpected reply reading trigger template ${templateId} (status ${response?.status ?? "unknown"}).`);
        }
        return template;
    }

    // ================================================================
    // NSE-118: data pills (column lookups for the dot-walk, label cache plan)
    // ================================================================

    /**
     * A column reader for the pill dot-walk, with its own cache: create one per plan. Reads only.
     *
     * For a table it first reads the ancestor chain: `GET /api/now/table/sys_db_object` with
     * `sysparm_query=name=<table>`, limit 1, `sysparm_display_value=all` and `sys_id,name,label,super_class`
     * dot-walked eight levels up `super_class` (a deeper chain continues with `sys_id=<parent>`, at most
     * 32 tables). Then, per element, `GET /api/now/table/sys_dictionary` with
     * `sysparm_query=nameIN<table and ancestors>^element=<element>`, fields
     * `name,column_label,internal_type,choice,reference`, `sysparm_display_value=false`, limit 50, and
     * takes the row of the nearest table in the chain. Each table chain and each `table.element` is
     * read once per reader.
     *
     * Resolves `null` (nothing read) for a table or element that is not a plain name, and `null` when
     * the table is not found or no table in its chain defines the column.
     *
     * @throws Error when a read fails or the chain is cyclic or malformed; or the policy refusal unchanged.
     */
    public pillColumnReader(): FlowPillColumnReader {
        const chains = new Map<string, Promise<string[]>>();
        const columns = new Map<string, Promise<FlowPillColumn | null>>();
        return (table: string, element: string): Promise<FlowPillColumn | null> => {
            if (!/^[A-Za-z0-9_]+$/.test(table) || !/^[A-Za-z0-9_]+$/.test(element)) {
                return Promise.resolve(null);
            }
            const key = `${table}.${element}`;
            let column = columns.get(key);
            if (column === undefined) {
                let chain = chains.get(table);
                if (chain === undefined) {
                    chain = this._readTableChain(table);
                    chains.set(table, chain);
                }
                column = chain.then(tables => this._readPillColumn(tables, element));
                columns.set(key, column);
            }
            return column;
        };
    }

    /**
     * Bind a data pill (identity form, no braces) to its label and saved type, dot-walking through
     * `sys_dictionary` (see `bindPill` in `FlowDataPills` and {@link pillColumnReader}). Reads only.
     *
     * @param sources Saved and pending pill sources (`pillSourcesFromDefinition`, `triggerPillSource`, ...)
     * @param subflowInputs A subflow's own inputs, for `{{subflow.<input>}}`
     * @param readColumn Default a new {@link pillColumnReader}; pass one to share its cache across pills
     * @throws UnresolvedPillError (nothing is written) when the pill does not resolve or names a flow variable;
     *   Error when a dictionary read fails; or the policy refusal unchanged.
     */
    public async bindPill(
        pill: string,
        sources: FlowPillSource[],
        subflowInputs: Array<Record<string, unknown>> = [],
        readColumn: FlowPillColumnReader = this.pillColumnReader()
    ): Promise<{ label: string; type: string }> {
        return bindPillWithReader(pill, sources, readColumn, subflowInputs);
    }

    /**
     * Plan the `labelCache` section for the pill uses of a patch (`collectPatchPillUses`): one entry per
     * distinct pill, `usedInstances` in list form, a saved pill as an update. Every new pill is bound
     * before this returns, so an unresolved pill throws before any write. Reads only (column lookups
     * share one {@link pillColumnReader} cache unless `readColumn` is given).
     *
     * After sending the patch, read the definition back and check it with `verifyLabelCacheReadback`.
     *
     * @throws UnresolvedPillError (nothing is written); Error when a dictionary read fails; or the policy refusal unchanged.
     */
    public async planLabelCache(
        uses: FlowPillUse[],
        sources: FlowPillSource[],
        options: FlowLabelCachePlanOptions & { readColumn?: FlowPillColumnReader } = {}
    ): Promise<FlowLabelCachePlan> {
        const { readColumn, ...planOptions } = options;
        return planLabelCacheWithReader(uses, sources, readColumn ?? this.pillColumnReader(), planOptions);
    }

    /** The table and its ancestors, nearest first; `[]` when the table is not found. */
    private async _readTableChain(table: string): Promise<string[]> {
        const prefixes = Array.from({ length: 8 }, (_, level) => "super_class.".repeat(level));
        const fields = prefixes.flatMap(prefix => ["sys_id", "name", "label", "super_class"].map(field => prefix + field)).join(",");
        const names: string[] = [];
        let query = `name=${table}`;
        while (names.length < 32) {
            const rows = await this._readTriggerRows("sys_db_object", query, fields, 1);
            if (rows.length === 0) {
                if (names.length === 0) return [];
                throw new Error(`Table hierarchy of ${table} could not be read past ${names[names.length - 1]}.`);
            }
            let parent = "";
            for (const prefix of prefixes) {
                const name = cellRaw(rows[0][`${prefix}name`]);
                if (prefix && !name) break;
                if (!/^[A-Za-z0-9_]+$/.test(name) || names.includes(name)) {
                    throw new Error(`Invalid or cyclic table hierarchy while resolving ${table}.`);
                }
                names.push(name);
                parent = cellRaw(rows[0][`${prefix}super_class`]);
                if (!parent) return names;
                if (!isFlowSysId(parent)) {
                    throw new Error(`Invalid parent table reference while resolving ${table}.`);
                }
                if (names.length === 32) break;
            }
            query = `sys_id=${parent}`;
        }
        throw new Error(`Table hierarchy exceeds 32 levels: ${table}.`);
    }

    /** The element's dictionary row on the nearest table of the chain, or `null`. */
    private async _readPillColumn(tables: string[], element: string): Promise<FlowPillColumn | null> {
        if (tables.length === 0) return null;
        const rows = await this._readTriggerRows("sys_dictionary", `nameIN${tables.join(",")}^element=${element}`,
            "name,column_label,internal_type,choice,reference", 50, "false");
        for (const table of tables) {
            const row = rows.find(candidate => cellRaw(candidate["name"]) === table);
            if (row) {
                return {
                    table,
                    element,
                    label: cellRaw(row["column_label"]),
                    internalType: cellRaw(row["internal_type"]),
                    choice: cellRaw(row["choice"]),
                    reference: cellRaw(row["reference"])
                };
            }
        }
        return null;
    }

    // ================================================================
    // NSE-120..NSE-122: subflow resolution, flow variables and stages on an existing flow
    // ================================================================

    /**
     * Resolve a subflow to call, by name or sys_id (see `resolveSubflow` in `FlowSubflows`).
     *
     * Sends `GET /api/now/table/sys_hub_flow` (`sys_id=<id>`, or `name=<name>^type=subflow`, limit 2), then
     * reads the callee's definition with {@link readFlowDefinition} in its own scope. Verifies exactly one
     * `subflow` row and a readable definition. `subflowSysId` is `master_snapshot` when set, else the sys_id;
     * `published: false` means a step would bind to the unpublished working row.
     *
     * @param callerScope The calling flow's scope (`global` or an application sys_id), the fallback scope.
     * @throws Error for an unsafe identifier or scope (nothing is sent), no row, two rows, a non-subflow row
     *   or a failed definition read; the policy refusal unchanged.
     */
    public async resolveSubflow(nameOrSysId: string, callerScope: string): Promise<ResolvedSubflow> {
        return resolveSubflowRequest(this._instance, nameOrSysId, callerScope, (flowSysId, scope) => this.readFlowDefinition(flowSysId, scope));
    }

    /**
     * Resolve a stage template (a stage set name, the table it is bound to, or a `stage_set` sys_id) to
     * stage specs ready for `buildStageInserts`. Reads only; see `resolveStageTemplate` in `FlowStages`
     * (`stage_set_table`, `stage_set`, then `stage_set_entry`). An ambiguous lookup is refused, never guessed.
     *
     * @throws Error for an unsafe identifier (nothing is sent), no set or entries, an ambiguous lookup or a
     *   failed read; the policy refusal unchanged.
     */
    public async resolveStageTemplate(nameTableOrSysId: string): Promise<FlowStageSpec[]> {
        return resolveStageTemplateRequest(this._instance, nameTableOrSysId);
    }

    /**
     * Declare flow variables on an existing flow, verified by read-back.
     *
     * Precondition: `lease` is the caller's edit lease on the flow (`FlowSafeEdit.withEdit`, or the creation
     * lease right after creating it); it is checked before anything is sent. The specs are validated first
     * (`validateFlowVariableSpecs`; a name sanitizing would change is refused).
     *
     * Sends: `GET /api/now/processflow/flow/<id>` (to count the existing variables and refuse a name that
     * already exists, ignoring case), one flowPatch (`flowVariables.insert`, document style `update`) through
     * {@link applyFlowPatch}, and a second definition read. `success` only when every variable reads back
     * with the requested name, type, label and identity (`verifyFlowVariablesReadback`); a clean
     * acknowledgement without the variable is `not_persisted` (the provider can drop it silently).
     *
     * @throws Error for invalid specs, ids or scope, FlowPatchError for a missing or mismatched lease (nothing
     *   is sent), or `lease_missing`; the policy refusal unchanged.
     */
    public async addFlowVariables(
        flowSysId: string,
        scope: string,
        specs: FlowVariableSpec[],
        lease: FlowEditLease,
        options: { newId?: () => string } = {}
    ): Promise<AddFlowVariablesResult> {
        this._assertLeaseCovers({ flowId: flowSysId }, lease);
        validateFlowVariableSpecs(specs);
        if (!specs.length) {
            throw new Error("addFlowVariables needs at least one variable.");
        }
        const before = await this.readFlowDefinition(flowSysId, scope);
        if (!before.success) {
            return { success: false, outcome: "unsent", errorMessage: `Flow ${flowSysId} could not be read, so nothing was sent: ${before.errorMessage}` };
        }
        const conflicts = existingFlowVariableConflicts(before, specs);
        if (conflicts.length) {
            return { success: false, outcome: "unsent", errorMessage: `Flow ${flowSysId} already has variable(s) ${conflicts.join(", ")}; nothing was sent.` };
        }
        const inserts = buildFlowVariableInserts(specs, { existingCount: before.flowVariables?.length ?? 0, newId: options.newId });
        const variables = inserts.map(insert => ({ name: insert.name, uiUniqueIdentifier: flowVariableIdentity(insert) }));
        const sent = await this.applyFlowPatch({ flowId: flowSysId, flowVariables: { insert: inserts } }, lease,
            { style: "update", operationLabel: "add flow variables" });
        if (!sent.success) {
            const failure: AddFlowVariablesResult = { success: false, outcome: sent.outcome, variables, errorMessage: sent.errorMessage };
            if (sent.httpStatus !== undefined) failure.httpStatus = sent.httpStatus;
            return failure;
        }
        const after = await this.readFlowDefinition(flowSysId, scope);
        const problems = verifyFlowVariablesReadback(after, inserts);
        if (problems.length) {
            return { success: false, outcome: "not_persisted", variables, problems, errorMessage: `The flow variables were acknowledged but not verified: ${problems.join(" ")}` };
        }
        return { success: true, outcome: "saved", variables };
    }

    /**
     * Place stages on an existing flow, verified by read-back.
     *
     * Precondition: `lease` is the caller's edit lease on the flow (checked before anything is sent). The
     * specs are validated first (`validateStageSpecs`). Sends `GET /api/now/processflow/flow/<id>` and refuses
     * (`unsent`, with `problems`) a `componentIndexes` value that is neither 0 nor the leading order of an
     * existing step (`verifyStagePlacementTargets`); then one stage-only flowPatch (document style
     * `stages`, never carrying `system`) through {@link applyFlowPatch}; then reads the definition again and
     * requires every stage placed as sent (`verifyStagesPlaced`), else `not_persisted`.
     *
     * @throws Error for invalid specs, ids or scope, FlowPatchError for a missing or mismatched lease (nothing
     *   is sent), or `lease_missing`; the policy refusal unchanged.
     */
    public async placeStages(
        flowSysId: string,
        scope: string,
        specs: FlowStageSpec[],
        lease: FlowEditLease,
        options: { newId?: () => string } = {}
    ): Promise<PlaceStagesResult> {
        this._assertLeaseCovers({ flowId: flowSysId }, lease);
        validateStageSpecs(specs);
        if (!specs.length) {
            throw new Error("placeStages needs at least one stage.");
        }
        const before = await this.readFlowDefinition(flowSysId, scope);
        if (!before.success) {
            return { success: false, outcome: "unsent", errorMessage: `Flow ${flowSysId} could not be read, so nothing was sent: ${before.errorMessage}` };
        }
        const targets = verifyStagePlacementTargets(before, specs);
        if (targets.length) {
            return { success: false, outcome: "unsent", problems: targets, errorMessage: `Stage placement refused; nothing was sent. ${targets.join(" ")}` };
        }
        const inserts = buildStageInserts(specs, flowSysId, options.newId);
        const stages = inserts.map(insert => ({ stageId: insert.stageId, label: insert.label, order: insert.order, componentIndexes: [...insert.componentIndexes] }));
        const sent = await this.applyFlowPatch({ flowId: flowSysId, stages: { insert: inserts } }, lease,
            { style: "stages", operationLabel: "place stages" });
        if (!sent.success) {
            const failure: PlaceStagesResult = { success: false, outcome: sent.outcome, stages, errorMessage: sent.errorMessage };
            if (sent.httpStatus !== undefined) failure.httpStatus = sent.httpStatus;
            return failure;
        }
        const after = await this.readFlowDefinition(flowSysId, scope);
        const problems = verifyStagesPlaced(after, inserts);
        if (problems.length) {
            return { success: false, outcome: "not_persisted", stages, problems, errorMessage: `The stages were acknowledged but not verified: ${problems.join(" ")}` };
        }
        return { success: true, outcome: "saved", stages };
    }

    // ================================================================
    // NSE-123: a whole flow or subflow from a manifest
    // ================================================================

    /**
     * Build the creation plan for a manifest without writing anything (see `planFlowCreation`): validate,
     * resolve the trigger, every action type, every subflow, every pill and the stage template, and build
     * both patches with a placeholder flow id. Reads only.
     *
     * @throws Error for an invalid manifest or any resolution or plan problem; the policy refusal unchanged.
     */
    public async planFlowFromManifest(manifest: FlowManifest, options: { newId?: () => string } = {}): Promise<FlowCreationPlan> {
        return planFlowCreation(this, manifest, options);
    }

    /**
     * Create a complete draft flow or subflow from a manifest, verify it by read-back, and clean up a failed
     * draft, in the order the Phase 0 spike proved.
     *
     * a. Validate the manifest (`validateFlowManifest`; throws, nothing is sent), check the policy permits a
     *    write (a refusal is thrown before any read), and plan everything ({@link planFlowFromManifest}):
     *    trigger, actions, logic, subflows, pills, stage template. A planning failure returns
     *    `stage: 'validated'`, `draftDisposition: 'not_created'`; nothing was written.
     * b. Resolve the update-set capture context (`FlowCaptureVerifier.resolveContext`; a Default, closed or
     *    misaligned set is refused before any write) unless `skipCaptureCheck`.
     * c. Create the draft ({@link createFlowDraft}, never retried). A rejected create is `not_created`; an
     *    unclear one `ambiguous` with the same-name flows found.
     * d. Send ONE content patch (trigger, inputs, outputs, actions, flow logic, subflow steps, flow variables,
     *    label cache; document style `create`) under `FlowSafeEdit.creationLease`, and require one acknowledged
     *    trigger (for a flow) and as many acknowledged actions as were sent.
     * e. With stages, send a SECOND patch (style `stages`) under the creation lease again. The spike showed that
     *    the creator still holds Flow Designer's edit lease after the first patch, and `FlowSafeEdit.withEdit`
     *    refuses whenever any session exists (its own included), so `withEdit` cannot be used here. A
     *    stage patch that sends `system` on the stage fails, so the builder never sends it.
     * f. Read the definition back and verify trigger, identities, steps, variables, subflow inputs and
     *    outputs, label cache and stages (`verifyFlowCreationReadback`).
     * g. Create and read back an Autosave version (`FlowVersions.createVerified`).
     * h. Release the creation lease (`FlowSafeEdit.releaseAfterCreate`; another editor's lock is left alone).
     * i. Verify update-set capture of that version against the set resolved in b (`FlowCaptureVerifier.verify`),
     *    unless skipped. A capture status other than `captured` is a warning, not a failure.
     *
     * Failure cleanup: the content patch's outcome is tracked as `unsent` (never sent, or refused
     * before sending), `rejected` (HTTP 4xx, GraphQL errors, or no safe-edit record), `unknown` (timeout, 5xx,
     * unreadable reply) or `saved`. On any failure after the draft exists, the creation lease is always
     * released first; then a draft whose content is `unsent` or `rejected` is deleted ({@link deleteDraft},
     * confirmed by read-back: `removed`, else `removal_failed`), and one whose content is `saved` or `unknown`
     * is `kept` and named in `errorMessage` with how to inspect and delete it. A failed stage patch,
     * read-back, version or capture check therefore keeps the draft. Policy refusals are rethrown unchanged
     * from every step and never turned into a cleanup attempt.
     *
     * @returns `success` with the flow id, trigger, steps (with acknowledged sys_ids), inserted identities,
     *   definition, version, lease outcome, capture context and report, and warnings; or `success: false` with
     *   `stage`, `contentOutcome`, `draftDisposition` and `errorMessage`. With `dryRun`, the plan.
     * @throws Error for an invalid manifest (nothing is sent); the policy refusal unchanged.
     */
    public async createFlowFromManifest(manifest: FlowManifest, options: CreateFlowFromManifestOptions = {}): Promise<CreateFlowFromManifestResult> {
        const normalized = validateFlowManifest(manifest);
        const base = { name: normalized.name, type: normalized.type };
        const warnings: string[] = [];
        if (!options.dryRun) {
            this._assertWritePermitted();
        }

        let plan: FlowCreationPlan;
        try {
            plan = await planFlowCreation(this, manifest, { newId: options.newId });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            return {
                ...base, success: false, stage: "validated", draftDisposition: "not_created", warnings,
                errorMessage: `Flow creation refused before any write: ${errorText(error)}`
            };
        }
        warnings.push(...plan.warnings);
        if (options.dryRun) {
            return { ...base, success: true, stage: "planned", plan, warnings };
        }

        let captureContext: FlowCaptureContext | undefined;
        if (options.skipCaptureCheck) {
            warnings.push("Update-set capture was not checked (skipCaptureCheck).");
        } else {
            try {
                captureContext = await new FlowCaptureVerifier(this._instance).resolveContext();
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                return {
                    ...base, success: false, stage: "planned", draftDisposition: "not_created", warnings,
                    errorMessage: `Flow creation refused before any content write: capture context could not be established. ${errorText(error)}`
                };
            }
        }

        const created = await this.createFlowDraft({
            name: normalized.name,
            scope: normalized.scope,
            type: normalized.type,
            description: normalized.description,
            runAs: normalized.runAs
        });
        if (!created.success || !created.flowSysId) {
            const failure: CreateFlowFromManifestResult = {
                ...base, success: false, stage: "planned", warnings,
                draftDisposition: created.outcome === "ambiguous" ? "ambiguous" : "not_created",
                errorMessage: created.errorMessage ?? "The flow draft was not created."
            };
            if (captureContext) failure.captureContext = captureContext;
            if (created.sameNameFlows) failure.sameNameFlows = created.sameNameFlows;
            return failure;
        }

        const flowSysId = created.flowSysId;
        const scope = normalized.scope;
        const live = withFlowId(plan, flowSysId, plan.placeholderFlowId);
        const safeEdit = new FlowSafeEdit(this._instance);
        let stage: FlowCreationStage = "draft_created";
        let content: FlowContentOutcome = "unsent";
        let contentResult: FlowPatchResult | undefined;
        let definition: Record<string, unknown> | undefined;
        let verificationProblems: string[] | undefined;
        let editLock: FlowCreateLeaseOutcome | undefined;

        try {
            if (live.hasContent) {
                content = "unknown";
                try {
                    contentResult = await this.applyFlowPatch(live.contentPatch, FlowSafeEdit.creationLease(flowSysId), {
                        style: "create",
                        operationLabel: normalized.type === "subflow" ? "subflow content patch" : "flow trigger and step patch"
                    });
                } catch (error) {
                    if (isFlowPatchError(error)) content = error.code === "lease_missing" ? "rejected" : "unsent";
                    throw error;
                }
                content = contentResult.outcome;
                if (!contentResult.success) {
                    throw new Error(contentResult.errorMessage ?? `The content patch was not saved (${contentResult.outcome}).`);
                }
                stage = "content_saved";
                const sentActions = live.contentPatch.actions?.insert?.length ?? 0;
                if (live.trigger && contentResult.inserted.triggerInstances.length !== 1) {
                    throw new Error(`The content patch acknowledged ${contentResult.inserted.triggerInstances.length} trigger identities; expected 1.`);
                }
                if (contentResult.inserted.actions.length !== sentActions) {
                    throw new Error(`The content patch acknowledged ${contentResult.inserted.actions.length} action identities; expected ${sentActions}.`);
                }
            }

            if (live.stagePatch) {
                // Still under the lease the content patch granted: withEdit would refuse the existing session.
                const staged = await this.applyFlowPatch(live.stagePatch, FlowSafeEdit.creationLease(flowSysId), {
                    style: "stages",
                    operationLabel: "flow stage placement"
                });
                if (!staged.success) {
                    throw new Error(`Stage placement was not saved (${staged.outcome}): ${staged.errorMessage ?? "no detail"}`);
                }
                stage = "stages_placed";
            }

            const read = await this.readFlowDefinition(flowSysId, scope);
            definition = read.definition;
            const problems = verifyFlowCreationReadback(live, flowSysId, contentResult, read);
            if (problems.length) {
                verificationProblems = problems;
                throw new Error(`Read-back verification failed: ${problems.join(" ")}`);
            }
            stage = "verified";

            const versioned = await new FlowVersions(this._instance).createVerified({
                flowSysId,
                scope,
                type: "Autosave",
                annotation: options.versionAnnotation ?? MANIFEST_VERSION_ANNOTATION
            });
            const version: FlowVersionRecord = versioned.version;
            stage = "versioned";

            editLock = await safeEdit.releaseAfterCreate(flowSysId);
            if ("warning" in editLock) warnings.push(editLock.warning);

            let capture: FlowCaptureReport | undefined;
            if (captureContext) {
                capture = await new FlowCaptureVerifier(this._instance).verify({
                    ...(options.capture ?? {}),
                    flowSysId,
                    versionSysId: version.sysId,
                    updateSetSysId: captureContext.intended.sysId
                });
                if (capture.status !== "captured" && capture.diagnosis) warnings.push(capture.diagnosis);
            }
            stage = "complete";

            const result: CreateFlowFromManifestResult = {
                ...base,
                success: true,
                stage,
                flowSysId,
                contentOutcome: content,
                steps: this._createdSteps(live, contentResult),
                verificationProblems: [],
                version,
                editLock,
                warnings
            };
            if (live.trigger) {
                result.trigger = {
                    sysId: contentResult?.inserted.triggerInstances[0]?.sysId ?? "",
                    name: live.trigger.insert.name,
                    type: live.trigger.insert.type
                };
            }
            if (contentResult) result.inserted = contentResult.inserted;
            if (definition) result.definition = definition;
            if (captureContext) result.captureContext = captureContext;
            if (capture) result.capture = capture;
            return result;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const failure: CreateFlowFromManifestResult = {
                ...base, success: false, stage, flowSysId, contentOutcome: content, warnings,
                steps: this._createdSteps(live, contentResult)
            };
            if (contentResult) failure.inserted = contentResult.inserted;
            if (definition) failure.definition = definition;
            if (verificationProblems) failure.verificationProblems = verificationProblems;
            if (captureContext) failure.captureContext = captureContext;

            // Always release the creation lease, whatever happens to the draft (the lease outlives a failed step).
            failure.editLock = editLock ?? await safeEdit.releaseAfterCreate(flowSysId);
            const leaseNote = "warning" in failure.editLock ? ` ${failure.editLock.warning}.` : "";

            if (content === "unsent" || content === "rejected") {
                let removal: string;
                try {
                    const deleted = await this.deleteDraft(flowSysId);
                    removal = deleted.success ? "" : deleted.errorMessage ?? "the delete was not confirmed";
                } catch (deleteError) {
                    if (isPolicyRefusal(deleteError)) throw deleteError;
                    removal = `removing it failed: ${errorText(deleteError)}`;
                }
                if (!removal) {
                    failure.draftDisposition = "removed";
                    failure.errorMessage = `Flow creation failed and the draft it made (${flowSysId}) was removed: ${errorText(error)}`;
                } else {
                    failure.draftDisposition = "removal_failed";
                    failure.errorMessage = `Flow creation failed and left orphan draft flow ${flowSysId} (${removal}). ` +
                        `Delete it (FlowAuthoringManager.deleteDraft or FlowRemover) before retrying.${leaseNote} Cause: ${errorText(error)}`;
                }
                return failure;
            }

            failure.draftDisposition = "kept";
            const why = content === "saved" ? "its trigger and steps were saved" : "whether its steps were saved is unknown";
            failure.errorMessage = `Flow ${flowSysId} creation incomplete; the draft was kept because ${why}. ` +
                `Inspect it with readFlowDefinition("${flowSysId}", "${scope}"), or remove it with deleteDraft("${flowSysId}") ` +
                `before retrying.${leaseNote} Cause: ${errorText(error)}`;
            return failure;
        }
    }

    /** The plan's steps with the sys_ids the content patch acknowledged (`''` when none). */
    private _createdSteps(plan: FlowCreationPlan, content: FlowPatchResult | undefined): FlowCreatedStep[] {
        const acknowledged = new Map<string, string>();
        for (const entry of [...(content?.inserted.actions ?? []), ...(content?.inserted.flowLogics ?? []), ...(content?.inserted.subflows ?? [])]) {
            if (entry.uiUniqueIdentifier) acknowledged.set(entry.uiUniqueIdentifier, entry.sysId);
        }
        return plan.steps.map(step => ({ ...step, sysId: acknowledged.get(step.uiUniqueIdentifier) ?? "" }));
    }

    /** The same write check `BackgroundScriptExecutor` makes before posting: refuse early, before any read-heavy planning. */
    private _assertWritePermitted(): void {
        const decision = checkRequirement({ verbs: ["write"], target: "instance" });
        if (!decision.allowed) {
            throw policyRefusal(decision);
        }
    }
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error) ?? "unknown error";
}
