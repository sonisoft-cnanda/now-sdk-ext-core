import { createHash, randomUUID } from "node:crypto";
import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { SessionManager } from "../../comm/http/SessionManager";
import { ProcessFlowRequest } from "../../comm/http/ProcessFlowRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { MetadataReader } from "../metadata/internal/MetadataReader";
import { FlowManager } from "./FlowManager";
import { FlowAuthoringManager } from "./FlowAuthoringManager";
import { FlowVersions, FlowVersionRecord } from "./FlowVersions";
import { FlowCaptureVerifier, FlowCaptureContext, FlowCaptureReport } from "./FlowCaptureVerifier";
import { FlowSafeEdit } from "./FlowSafeEdit";
import { isFlowSysId, isFlowTransactionScope } from "./authoring/FlowAuthoringModels";
import type { FlowDefinitionReadResult } from "./authoring/FlowAuthoringModels";
import { inputRawValue } from "./authoring/FlowReadback";
import { readProcessFlowError, readProcessFlowResult, summarizeRequestError } from "./ProcessFlowResult";

const MAX_NAME_LENGTH = 100;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const STEP_KEYS = ["triggerInstances", "actionInstances", "flowLogicInstances", "subFlowInstances"] as const;
const COUNTED_KEYS = [...STEP_KEYS, "inputs", "outputs", "flowVariables"] as const;

/** Options for {@link FlowCopier.copyVerified}. */
export interface CopyFlowVerifiedOptions {
    /** The source flow's sys_id (32 lowercase hex characters). */
    sourceFlowId: string;
    /** Name of the copy: unused in the target scope, at most 100 characters, no `^`, control characters or `javascript:` prefix. */
    name: string;
    /** `global` or a sys_scope sys_id. Default: the source scope. A different scope is not verified live (see `notVerified`). */
    targetScope?: string;
    /** Reads of the intended update set when verifying capture; default as {@link FlowCaptureVerifier.verify} (14). */
    capturePolls?: number;
    /** Wait between capture reads in ms; default as {@link FlowCaptureVerifier.verify} (1500). */
    capturePollDelayMs?: number;
    /** Injected in unit tests so no test waits on the clock. */
    sleep?: (ms: number) => Promise<void>;
}

/** Result of {@link FlowCopier.copyVerified}: a finished, saved, released and captured copy. */
export interface FlowCopyVerifiedResult {
    newFlowSysId: string;
    /** The `Save` version row created for the copy, as read back. */
    version: FlowVersionRecord;
    /** The copy's safe-edit lease was released and read back as gone. */
    lease: "released";
    /** Capture of the copy in the update set resolved before the copy; `status` is always `captured`. */
    capture: FlowCaptureReport;
    /** The source definition's SHA-256 digest (canonical JSON) is identical before and after. */
    sourceUnchanged: true;
    /** The digest, hex. */
    sourceDigest: string;
    /** Checks that passed, by name. */
    verified: string[];
    /** What this copy did not prove, by name: the narrow comparison leaves the rest of the graph unverified. */
    notVerified: string[];
}

/**
 * Where a copy stopped. `verify` (not in the story) is the final source-digest, capture-context and
 * structure comparison after capture.
 */
export type FlowCopyStage = "preflight" | "copy" | "definition_readback" | "save" | "version" | "capture_refresh" | "release" | "capture" | "verify";

/**
 * Why a copy failed.
 * - `invalid_input`: an option failed validation, or the source flow does not exist; nothing was sent or allocated.
 * - `unsupported_source`: the source is not a flow (a subflow, say) or is deleted; nothing allocated.
 * - `name_in_use`: a flow with the name exists in the target scope; nothing allocated.
 * - `evidence_unavailable` (not in the story): a preflight read failed; nothing allocated.
 * - `copy_incomplete`: the copy call failed or a later stage failed; `detail.newFlowSysId` names the allocation when known.
 *   Nothing is retried, deleted, published or run.
 */
export type FlowCopyErrorCode = "invalid_input" | "unsupported_source" | "name_in_use" | "evidence_unavailable" | "copy_incomplete";

/** Facts carried by a {@link FlowCopyError}. */
export interface FlowCopyErrorDetail {
    stage: FlowCopyStage;
    /** The copy's sys_id, once the copy call returned one. */
    newFlowSysId?: string;
    reason?: string;
    /** When the stage failed and the lease release afterwards failed too: why the release failed. */
    releaseFailure?: string;
    /** For stage `capture`: what the capture verifier observed. */
    capture?: FlowCaptureReport;
}

/** A verified copy was refused or did not finish. The message names the stage and the allocated sys_id. */
export class FlowCopyError extends Error {
    public readonly detail?: FlowCopyErrorDetail;

    public constructor(public readonly code: FlowCopyErrorCode, detail?: FlowCopyErrorDetail, cause?: unknown) {
        const where = detail ? ` at ${detail.stage}` : "";
        const allocated = detail?.newFlowSysId ? `; copy ${detail.newFlowSysId} exists, inspect it before retrying` : "";
        const reason = detail?.reason ? `: ${detail.reason}` : "";
        const release = detail?.releaseFailure ? `; the lease release also failed: ${detail.releaseFailure}` : "";
        super(`Flow copy: ${code}${where}${reason}${release}${allocated}. Nothing was retried or cleaned up.`,
            cause === undefined ? undefined : { cause });
        this.name = "FlowCopyError";
        if (detail) this.detail = { ...detail };
    }
}

type Rec = Record<string, unknown>;

function asRecord(value: unknown): Rec | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : undefined;
}

function message(error: unknown): string {
    if (error instanceof Error) return error.message;
    return typeof error === "string" ? error : String(JSON.stringify(error));
}

function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    const record = asRecord(value);
    if (!record) return value;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, canonical(record[key])]));
}

/** SHA-256 of a definition's canonical JSON (keys sorted at every depth), hex. Sends nothing. */
export function flowDefinitionDigest(definition: unknown): string {
    return createHash("sha256").update(JSON.stringify(canonical(definition)) ?? "").digest("hex");
}

/**
 * The body of Flow Designer's whole-flow save, from a definition as read.
 * Sends nothing. Keeps every field, adds `deletedActions: []`, `deletedTriggers: []`, `label_cache`
 * (parsed from `labelCacheAsJsonString`, `[]` when absent), `aliasOverride: {aliasOverrideMappings: []}`
 * and a new `clientSessionId`, and removes `actionType.inputs` and `actionType.steps` from every
 * action instance (instance `inputs` stay).
 *
 * @throws Error when `labelCacheAsJsonString` is not JSON.
 */
export function serializeFlowSave(definition: Record<string, unknown>): Record<string, unknown> {
    const body = structuredClone(definition);
    body["deletedActions"] = [];
    body["deletedTriggers"] = [];
    const labels = body["labelCacheAsJsonString"];
    body["label_cache"] = JSON.parse(typeof labels === "string" && labels ? labels : "[]");
    body["aliasOverride"] = { aliasOverrideMappings: [] };
    body["clientSessionId"] = randomUUID();
    const actions = body["actionInstances"];
    for (const action of Array.isArray(actions) ? actions : []) {
        const actionType = asRecord(asRecord(action)?.["actionType"]);
        if (actionType) {
            delete actionType["inputs"];
            delete actionType["steps"];
        }
    }
    return body;
}

function list(read: FlowDefinitionReadResult, key: typeof COUNTED_KEYS[number]): Rec[] {
    return read[key] ?? [];
}

function str(value: unknown): string {
    return typeof value === "string" ? value : "";
}

/**
 * The narrow structural comparison of a copy with its source (the story's scope decision): equal
 * step and variable counts, action type ids, trigger types and definitions, and input raw values
 * (source step ids remapped to the copy's by position), new step ids, and `copiedFrom` = the source.
 * Returns the names of the failed checks, empty when all passed.
 */
function compareCopy(source: FlowDefinitionReadResult, copy: FlowDefinitionReadResult): string[] {
    const failed: string[] = [];
    const sourceDef = source.definition ?? {};
    const copyDef = copy.definition ?? {};
    if (str(copyDef["copiedFrom"]) !== str(sourceDef["id"])) failed.push("copied_from");
    if (COUNTED_KEYS.some(key => list(source, key).length !== list(copy, key).length)) {
        failed.push("component_counts");
        return failed;
    }
    const mapping = new Map<string, string>([[str(sourceDef["id"]), str(copyDef["id"])]]);
    const sourceIds = new Set<string>([str(sourceDef["id"])]);
    let fresh = true;
    for (const key of STEP_KEYS) {
        list(source, key).forEach((step, index) => {
            const twin = list(copy, key)[index];
            for (const field of ["id", "uiUniqueIdentifier"]) {
                const from = str(step[field]);
                if (from) {
                    sourceIds.add(from);
                    if (str(twin[field]) && str(twin[field]) !== from) mapping.set(from, str(twin[field]));
                }
            }
        });
    }
    for (const key of STEP_KEYS) {
        for (const step of list(copy, key)) if (!isFlowSysId(step["id"]) || sourceIds.has(step["id"])) fresh = false;
    }
    if (!isFlowSysId(copyDef["id"]) || sourceIds.has(str(copyDef["id"]))) fresh = false;
    if (!fresh) failed.push("new_identities");

    const actionTypes = (read: FlowDefinitionReadResult): string[] => list(read, "actionInstances").map(action => str(action["actionTypeSysId"]));
    if (JSON.stringify(actionTypes(source)) !== JSON.stringify(actionTypes(copy))) failed.push("action_type_ids");
    const triggers = (read: FlowDefinitionReadResult): string[] =>
        list(read, "triggerInstances").map(trigger => `${str(trigger["type"])}|${str(trigger["triggerDefinitionId"])}`);
    if (JSON.stringify(triggers(source)) !== JSON.stringify(triggers(copy))) failed.push("trigger_types");

    const remap = (text: string): string => {
        let result = text;
        for (const [from, to] of mapping) if (from && to) result = result.split(from).join(to);
        return result;
    };
    const values = (read: FlowDefinitionReadResult, mapIds: boolean): string => JSON.stringify(STEP_KEYS.map(key => list(read, key).map(step => {
        const inputs = Array.isArray(step["inputs"]) ? (step["inputs"] as unknown[]) : [];
        return inputs.map(input => {
            const raw = JSON.stringify(inputRawValue(input) ?? null);
            return [str(asRecord(input)?.["name"]), mapIds ? remap(raw) : raw];
        }).sort((a, b) => a[0].localeCompare(b[0]));
    })));
    if (values(source, true) !== values(copy, false)) failed.push("input_values");
    return failed;
}

/** What the narrow comparison passes, by name, when {@link compareCopy} returns nothing. */
const STRUCTURE_CHECKS = ["copied_from", "component_counts", "new_identities", "action_type_ids", "trigger_types", "input_values"];

class StageFailure extends Error {
    public constructor(public readonly stage: FlowCopyStage, reason: string, public readonly original?: unknown) {
        super(reason, original === undefined ? undefined : { cause: original });
    }
}

/**
 * Copies a flow with Flow Designer's copy call and finishes the copy the way the designer does, then
 * proves it: saved, versioned, released, captured in the intended update set, and equal to its source
 * under a narrow comparison. Builds on `FlowManager.copyFlow`, which it does not change.
 */
export class FlowCopier {
    private _logger: Logger = new Logger("FlowCopier");
    private _instance: ServiceNowInstance;

    /** @param instance The instance every call is sent to. Sends nothing. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    /**
     * Copy a flow and verify the copy. In order, sending:
     *
     * 1. Preflight (nothing allocated on failure): `sys_hub_flow` row of the source (`sys_scope`, `type`;
     *    a subflow is `unsupported_source`); the capture context (`FlowCaptureVerifier.resolveContext`; a
     *    `FlowCaptureError` passes unchanged); `sys_hub_flow` rows with `name=<name>^sys_scope=<target>`
     *    (any is `name_in_use`); the source definition (`GET processflow/flow/<source>`) and its digest.
     * 2. Copy, exactly once: `FlowManager.copyFlow` (`POST processflow/flow/<source>/copy`). A failure,
     *    or a reply that is not a new sys_id, is `copy_incomplete` at `copy`: the outcome is uncertain.
     * 3. Read-back of the copy: id, name, scope, `copiedFrom`, and the narrow structural comparison.
     * 4. Lease: the caller must hold the copy's safe-edit lease (`snFlowDesigner.safeEdit` read:
     *    `canUserEdit:true, currentEditor:null`, and one `sys_hub_flow_safe_edit` row for the flow whose
     *    `user` is the session user); otherwise nothing is saved.
     * 5. Save: `PUT /api/now/processflow/flow?sysparm_transaction_scope=<target>` with
     *    {@link serializeFlowSave} of the read-back. Live-verified on dev528548 (FlowExtras_IT): the instance
     *    accepts the body. Classified as a write (no `requires`).
     * 6. A verified `Save` version with an empty annotation (`FlowVersions.createVerified`).
     * 7. Capture refresh: read the copy (its `versionRecordId` must be the new version), the same PUT
     *    once more (the update-set XML is generated from the parent write, so only a save after the
     *    version makes it reference the saved version), and read again.
     * 8. Release, always once the copy exists, also after a failed stage: re-check the lease is the
     *    same `sys_hub_flow_safe_edit` row, `FlowSafeEdit.releaseOwn`, and read that no row remains.
     * 9. Capture: `FlowCaptureVerifier.verify` with the new version in the intended set
     *    (`INSERT_OR_UPDATE`, payload carries the copy and the version); anything but `captured` fails.
     * 10. Verify: the source digest again, the capture context again, and the comparison on the final read.
     *
     * Nothing is retried, deleted, published or executed on failure; the error names the stage and the
     * allocated sys_id. A policy refusal passes unchanged (after a release attempt once the copy exists).
     * Not verified live: a copy into a scope other than the source's.
     *
     * A policy refusal of the copy POST is thrown unchanged (`FlowManager.copyFlow` rethrows refusals).
     */
    public async copyVerified(options: CopyFlowVerifiedOptions): Promise<FlowCopyVerifiedResult> {
        const { sourceFlowId, name } = this._validate(options);
        const reader = new MetadataReader(SessionManager.getInstance().getRequest(this._instance));
        const authoring = new FlowAuthoringManager(this._instance);
        const verifier = new FlowCaptureVerifier(this._instance);

        // 1. Preflight.
        const sourceRow = await this._preflightRead(() => reader.rows("sys_hub_flow", `sys_id=${sourceFlowId}`, "sys_id,name,sys_scope,type"));
        if (sourceRow.length !== 1 || sourceRow[0]["sys_id"] !== sourceFlowId) {
            throw new FlowCopyError("invalid_input", { stage: "preflight", reason: "the source flow was not found" });
        }
        const sourceScope = sourceRow[0]["sys_scope"];
        if (!isFlowTransactionScope(sourceScope)) {
            throw new FlowCopyError("evidence_unavailable", { stage: "preflight", reason: "the source scope is unreadable" });
        }
        if (sourceRow[0]["type"] !== "flow") {
            throw new FlowCopyError("unsupported_source", { stage: "preflight", reason: `the source is a ${sourceRow[0]["type"] || "record of unknown type"}, not a flow` });
        }
        const scope = options.targetScope ?? sourceScope;
        const context = await verifier.resolveContext();
        const sameName = await this._preflightRead(() => reader.rows("sys_hub_flow", `name=${name}^sys_scope=${scope}`, "sys_id,name,sys_scope"));
        if (sameName.length) {
            throw new FlowCopyError("name_in_use", { stage: "preflight", reason: `a flow with the name exists in scope ${scope}` });
        }
        const source = await this._readDefinition(authoring, sourceFlowId, sourceScope, "preflight");
        if (source.definition["deleted"] === true || str(source.definition["type"]) !== "flow") {
            throw new FlowCopyError("unsupported_source", { stage: "preflight", reason: "the source definition is deleted or not a flow" });
        }
        const sourceDigest = flowDefinitionDigest(source.definition);
        const verified: string[] = ["source_is_flow", "name_unused", "capture_context"];

        // 2. Copy, once.
        const copy = await new FlowManager(this._instance, scope).copyFlow({ sourceFlowId, name, targetScope: scope });
        const allocated = copy.success && isFlowSysId(copy.newFlowSysId) && copy.newFlowSysId !== sourceFlowId ? copy.newFlowSysId : undefined;
        if (!allocated) {
            const reason = copy.success
                ? "the copy call answered no new flow sys_id"
                : `the copy call failed (${copy.errorMessage ?? "no message"}); whether a copy was created is uncertain, look for "${name}" in scope ${scope}`;
            this._logger.error(`Copy of flow ${sourceFlowId} incomplete at copy`);
            throw new FlowCopyError("copy_incomplete", { stage: "copy", reason });
        }
        const newFlowSysId = allocated;
        verified.push("copy_allocated_new_id");
        this._logger.info(`Flow ${sourceFlowId} copied as ${newFlowSysId}`);

        // 3-7. Finish the copy; any failure still reaches the release.
        const safeEdit = new FlowSafeEdit(this._instance);
        let failure: StageFailure | undefined;
        let refusal: unknown;
        let leaseRowId: string | undefined;
        let version: FlowVersionRecord | undefined;
        let final: FlowDefinitionReadResult | undefined;
        let stage: FlowCopyStage = "definition_readback";
        try {
            const first = await this._readCopy(authoring, newFlowSysId, scope, name, sourceFlowId);
            const mismatch = compareCopy(source, first);
            if (mismatch.length) throw new StageFailure(stage, `the copy differs from its source: ${mismatch.join(", ")}`);
            verified.push("copy_read_back");

            stage = "save";
            leaseRowId = await this._ownedLease(reader, safeEdit, newFlowSysId);
            verified.push("lease_owned_after_copy");
            await this._save(first.definition, newFlowSysId, scope, stage);
            verified.push("save_accepted");

            stage = "version";
            try {
                version = (await new FlowVersions(this._instance).createVerified({ flowSysId: newFlowSysId, scope, type: "Save", annotation: "" })).version;
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                throw new StageFailure(stage, `the Save version was not created or proven: ${message(error)}`, error);
            }
            verified.push("save_version_created");

            stage = "capture_refresh";
            const saved = await this._readCopy(authoring, newFlowSysId, scope, name, sourceFlowId);
            if (str(saved.definition["versionRecordId"]) !== version.sysId) {
                throw new StageFailure(stage, "the copy does not point at the new Save version");
            }
            verified.push("version_pointer");
            await this._save(saved.definition, newFlowSysId, scope, stage);
            final = await this._readCopy(authoring, newFlowSysId, scope, name, sourceFlowId);
            if (str(final.definition["versionRecordId"]) !== version.sysId) {
                throw new StageFailure(stage, "the capture-refresh save moved the version pointer");
            }
            verified.push("capture_refresh_accepted");
        } catch (error) {
            if (isPolicyRefusal(error)) refusal = error;
            else failure = error instanceof StageFailure ? error : new StageFailure(stage, message(error), error);
        }

        // 8. Release, always.
        let releaseFailure: string | undefined;
        try {
            await this._release(reader, safeEdit, newFlowSysId, leaseRowId);
            verified.push("lease_released");
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            releaseFailure = message(error);
        }
        if (refusal !== undefined) {
            this._logger.error(`Copy ${newFlowSysId} of flow ${sourceFlowId} stopped by a policy refusal`);
            throw refusal;
        }
        if (failure) {
            this._logger.error(`Copy ${newFlowSysId} of flow ${sourceFlowId} incomplete at ${failure.stage}`);
            throw new FlowCopyError("copy_incomplete",
                { stage: failure.stage, newFlowSysId, reason: failure.message, ...(releaseFailure ? { releaseFailure } : {}) },
                failure.original);
        }
        if (releaseFailure) {
            throw new FlowCopyError("copy_incomplete", { stage: "release", newFlowSysId, reason: releaseFailure });
        }

        // 9. Capture.
        const capture = await verifier.verify({
            flowSysId: newFlowSysId,
            versionSysId: version.sysId,
            updateSetSysId: context.intended.sysId,
            ...(options.capturePolls !== undefined ? { polls: options.capturePolls } : {}),
            ...(options.capturePollDelayMs !== undefined ? { pollDelayMs: options.capturePollDelayMs } : {}),
            ...(options.sleep ? { sleep: options.sleep } : {})
        });
        if (capture.status !== "captured") {
            throw new FlowCopyError("copy_incomplete", {
                stage: "capture", newFlowSysId, capture,
                reason: `capture is ${capture.status}${capture.diagnosis ? `: ${capture.diagnosis}` : ""}`
            });
        }
        verified.push("capture_in_update_set");

        // 10. Verify the source, the context and the structure.
        const fail = (reason: string, cause?: unknown): FlowCopyError =>
            new FlowCopyError("copy_incomplete", { stage: "verify", newFlowSysId, reason }, cause);
        let sourceAfter: FlowDefinitionReadResult;
        try {
            sourceAfter = await this._readDefinition(authoring, sourceFlowId, sourceScope, "verify");
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw fail(`the source could not be read again: ${message(error)}`, error);
        }
        if (flowDefinitionDigest(sourceAfter.definition) !== sourceDigest) throw fail("the source definition digest changed during the copy");
        verified.push("source_unchanged");
        let contextAfter: FlowCaptureContext;
        try {
            contextAfter = await verifier.resolveContext();
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw fail(`the capture context could not be read again: ${message(error)}`, error);
        }
        if (contextAfter.intended.sysId !== context.intended.sysId || contextAfter.effective.sysId !== context.effective.sysId) {
            throw fail("the capture context changed during the copy");
        }
        verified.push("capture_context_unchanged");
        const mismatch = compareCopy(source, final);
        if (mismatch.length) throw fail(`the saved copy differs from its source: ${mismatch.join(", ")}`);
        verified.push(...STRUCTURE_CHECKS);

        const notVerified = ["deep_structure"];
        if (scope !== sourceScope) notVerified.push("cross_scope_copy_not_verified_live");
        this._logger.info(`Copy ${newFlowSysId} of flow ${sourceFlowId} saved, versioned, released and captured`);
        return { newFlowSysId, version, lease: "released", capture, sourceUnchanged: true, sourceDigest, verified, notVerified };
    }

    private _validate(options: CopyFlowVerifiedOptions): { sourceFlowId: string; name: string } {
        const invalid = (reason: string): FlowCopyError => new FlowCopyError("invalid_input", { stage: "preflight", reason });
        if (!options || !isFlowSysId(options.sourceFlowId)) throw invalid("sourceFlowId must be a 32-character lowercase hex sys_id");
        const name = options.name;
        if (typeof name !== "string" || !name.trim() || name !== name.trim() || name.length > MAX_NAME_LENGTH ||
            name.includes("^") || CONTROL_CHARACTERS.test(name) || /^javascript:/i.test(name)) {
            throw invalid("name must be 1 to 100 characters without surrounding spaces, '^', control characters or a javascript: prefix");
        }
        if (options.targetScope !== undefined && !isFlowTransactionScope(options.targetScope)) {
            throw invalid("targetScope must be 'global' or a sys_scope sys_id");
        }
        if (options.sleep !== undefined && typeof options.sleep !== "function") throw invalid("sleep must be a function");
        return { sourceFlowId: options.sourceFlowId, name };
    }

    private async _preflightRead<T>(read: () => Promise<T>): Promise<T> {
        try {
            return await read();
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowCopyError("evidence_unavailable", { stage: "preflight", reason: "a preflight table read failed" }, error);
        }
    }

    private async _readDefinition(authoring: FlowAuthoringManager, flowSysId: string, scope: string, stage: "preflight" | "verify"):
        Promise<FlowDefinitionReadResult & { definition: Record<string, unknown> }> {
        const read = await authoring.readFlowDefinition(flowSysId, scope);
        if (!read.success || !read.definition || read.definition["id"] !== flowSysId) {
            const reason = `the definition of flow ${flowSysId} could not be read: ${read.errorMessage ?? "wrong or missing id"}`;
            if (stage === "preflight") throw new FlowCopyError("evidence_unavailable", { stage, reason });
            throw new Error(reason);
        }
        return read as FlowDefinitionReadResult & { definition: Record<string, unknown> };
    }

    /** Read the copy and check its identity: id, name, scope and provenance. */
    private async _readCopy(authoring: FlowAuthoringManager, flowSysId: string, scope: string, name: string, sourceFlowId: string):
        Promise<FlowDefinitionReadResult & { definition: Record<string, unknown> }> {
        const read = await authoring.readFlowDefinition(flowSysId, scope);
        if (!read.success || !read.definition) throw new Error(`the copy could not be read: ${read.errorMessage ?? "no definition"}`);
        const definition = read.definition;
        if (definition["id"] !== flowSysId || definition["name"] !== name || definition["scope"] !== scope ||
            definition["copiedFrom"] !== sourceFlowId || str(definition["type"]) !== "flow") {
            throw new Error("the copy's id, name, scope, type or copiedFrom is not the expected one");
        }
        return read as FlowDefinitionReadResult & { definition: Record<string, unknown> };
    }

    /** The PUT save (never retried). Throws a StageFailure for a failed or erroring reply. */
    private async _save(definition: Record<string, unknown>, flowSysId: string, scope: string, stage: FlowCopyStage): Promise<void> {
        let body: Record<string, unknown>;
        try {
            body = serializeFlowSave(definition);
        } catch (error) {
            throw new StageFailure(stage, "labelCacheAsJsonString is not JSON; nothing was saved", error);
        }
        let response: IHttpResponse<unknown>;
        try {
            response = await new ProcessFlowRequest(this._instance).put<unknown>("flow", {}, { sysparm_transaction_scope: scope }, body);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new StageFailure(stage, `the save of copy ${flowSysId} failed: ${summarizeRequestError(error)}`, error);
        }
        const result = readProcessFlowResult(response);
        const envelope = asRecord(response?.bodyObject) ?? asRecord(response?.data);
        const errors = asRecord(result)?.["errors"];
        const apiError = readProcessFlowError(result);
        if (apiError || (envelope && envelope["error"]) || asRecord(result)?.["error"] || (Array.isArray(errors) && errors.length)) {
            throw new StageFailure(stage, `the save of copy ${flowSysId} returned flow errors${apiError ? `: ${apiError.errorMessage}` : ""}`);
        }
    }

    /**
     * Prove the caller holds the copy's lease and return the lease row's sys_id.
     * Reads the session user (`sys_user`, `sys_id=javascript:gs.getUserID()`), `sys_hub_flow_safe_edit`
     * (`flow=<id>`), and the safe-edit status.
     */
    private async _ownedLease(reader: MetadataReader, safeEdit: FlowSafeEdit, flowSysId: string): Promise<string> {
        const refused = "the caller's lease on the copy is unconfirmed; nothing was saved or released";
        let rowId: string;
        try {
            const users = await reader.rows("sys_user", "sys_id=javascript:gs.getUserID()", "sys_id");
            const leases = await reader.rows("sys_hub_flow_safe_edit", `flow=${flowSysId}`, "sys_id,flow,user");
            const status = await safeEdit.readStatus(flowSysId);
            const userId = users.length === 1 ? users[0]["sys_id"] : "";
            if (!isFlowSysId(userId) || leases.length !== 1 || !isFlowSysId(leases[0]["sys_id"]) ||
                leases[0]["flow"] !== flowSysId || leases[0]["user"] !== userId ||
                status.canUserEdit !== true || status.currentEditor) {
                throw new Error(refused);
            }
            rowId = leases[0]["sys_id"];
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new Error(error instanceof Error && error.message === refused ? refused : `${refused} (${message(error)})`, { cause: error });
        }
        return rowId;
    }

    /** Re-check the lease is the same row, release it, and read back that no lease row remains. Never retried. */
    private async _release(reader: MetadataReader, safeEdit: FlowSafeEdit, flowSysId: string, leaseRowId: string | undefined): Promise<void> {
        const current = await this._ownedLease(reader, safeEdit, flowSysId);
        if (leaseRowId !== undefined && current !== leaseRowId) throw new Error("the copy's lease row changed; release refused");
        const released = await safeEdit.releaseOwn(flowSysId);
        if (!released.released) throw new Error("the release found no session to release");
        const remaining = await reader.rows("sys_hub_flow_safe_edit", `flow=${flowSysId}`, "sys_id");
        if (remaining.length) throw new Error("a sys_hub_flow_safe_edit row for the copy remains after the release");
    }
}
