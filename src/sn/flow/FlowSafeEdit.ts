import { assertGraphQLSuccess, GraphQLRequest } from "../../comm/http/GraphQLRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { toGraphQLLiteral } from "../../util/GraphQLLiteral";
import { IServiceNowInstance } from "../IServiceNowInstance";
import { isFlowSysId } from "./authoring/FlowAuthoringModels";

/**
 * Proof that the caller holds Flow Designer's edit lease ("safe edit") on one flow.
 *
 * The instance refuses every `flowPatch` on an existing flow unless the calling user holds
 * the lease (verified on dev528548: `User with ID ... does not have safe edit record for flow
 * with ID ...`, delivered as a GraphQL error in an HTTP 200). The one exception is the first
 * content patch on a flow this session just created: the instance accepts it and grants the
 * lease as a side effect. `kind` records which of the two the holder relies on.
 *
 * Only `FlowSafeEdit` issues `acquired` leases. `creation` leases are issued by the authoring
 * code that created the flow, for that flow's first patch only.
 */
export interface FlowEditLease {
    readonly flowSysId: string;
    readonly kind: "acquired" | "creation";
    /** ISO time at which the lease was obtained, for diagnostics. */
    readonly obtainedAt: string;
}

/**
 * Flow Designer's edit-session status for one flow, as `snFlowDesigner.safeEdit` reports it.
 *
 * `canUserEdit:false, currentEditor:null` means no session exists; `canUserEdit:true,
 * currentEditor:null` means the calling user holds one; a non-empty `currentEditor` names
 * another user who has the flow open.
 */
export interface FlowSafeEditStatus {
    canUserEdit: boolean;
    currentEditor: string | null;
    /** Only reported by an acquire (upsert). */
    clientFlowStale?: boolean | null;
}

/**
 * Why a `FlowSafeEdit` call failed.
 *
 * - `invalid_input`: the flow sys_id is not 32 lowercase hex characters, or `lastUpdated` is
 *   empty, not a string, or contains control characters. Nothing was sent.
 * - `unreadable_status`: a status read returned no result or a malformed status.
 * - `session_exists`: an edit session (another user's, or the caller's own) already exists.
 *   No lock was changed.
 * - `acquire_uncertain`: the upsert threw or returned no status. No content write and no
 *   release were attempted, because ownership is unconfirmed.
 * - `acquire_denied`: the upsert answered, but not with `canUserEdit:true, currentEditor:null`.
 *   No content write and no release were attempted.
 * - `stale`: the upsert reported `clientFlowStale` other than `false`/`null`. The operation
 *   was not run; the lease was released.
 * - `release_failed`: the delete was not acknowledged for this flow, the read-back still
 *   showed a session, or either request failed. Never retried.
 */
export type FlowSafeEditErrorCode =
    | "invalid_input"
    | "unreadable_status"
    | "session_exists"
    | "acquire_uncertain"
    | "acquire_denied"
    | "stale"
    | "release_failed";

/** Extra facts carried by a `FlowSafeEditError`. */
export interface FlowSafeEditErrorDetail {
    /** The status that led to the error, when one was read. */
    status?: FlowSafeEditStatus;
    /**
     * The underlying error. For `release_failed` after a failed operation (or a `stale`
     * refusal) this is the operation's error; otherwise the error that caused this one.
     */
    cause?: unknown;
    /** For `release_failed`: the operation's error, when the operation failed too. */
    operationError?: unknown;
    /** For `release_failed`: the error from the release itself. */
    releaseError?: unknown;
}

/**
 * Typed failure from `FlowSafeEdit`, with a `code` and the flow's sys_id. Policy refusals and
 * the operation's own errors are never wrapped in it (except inside `release_failed`).
 */
export class FlowSafeEditError extends Error {
    /** What went wrong; see `FlowSafeEditErrorCode`. */
    public readonly code: FlowSafeEditErrorCode;
    /** The flow the call was about (as given, even when invalid). */
    public readonly flowSysId: string;
    /** The status that led to the error, when one was read. */
    public readonly status?: FlowSafeEditStatus;
    /** For `release_failed`: the operation's error, when the operation failed too. */
    public readonly operationError?: unknown;
    /** For `release_failed`: the error from the release itself. */
    public readonly releaseError?: unknown;

    public constructor(code: FlowSafeEditErrorCode, flowSysId: string, message: string, detail: FlowSafeEditErrorDetail = {}) {
        super(message, detail.cause === undefined ? undefined : { cause: detail.cause });
        this.name = "FlowSafeEditError";
        this.code = code;
        this.flowSysId = flowSysId;
        if (detail.status) this.status = detail.status;
        if (detail.operationError !== undefined) this.operationError = detail.operationError;
        if (detail.releaseError !== undefined) this.releaseError = detail.releaseError;
    }
}

/** Result of `FlowSafeEdit.releaseOwn`. `after` equals `before` when nothing was released. */
export interface FlowSafeEditReleaseResult {
    released: boolean;
    before: FlowSafeEditStatus;
    after: FlowSafeEditStatus;
}

/** Result of `FlowSafeEdit.releaseAfterCreate`. */
export type FlowCreateLeaseOutcome =
    | { status: "released" | "absent" }
    | { status: "held_by_other"; currentEditor: string; warning: string }
    | { status: "unconfirmed"; reason: string; warning: string };

type SafeEditOperation = "read" | "upsert" | "delete";

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return typeof error === "string" ? error : String(JSON.stringify(error));
}

function describeStatus(status: FlowSafeEditStatus): string {
    return `canUserEdit=${String(status.canUserEdit)}, currentEditor=${JSON.stringify(status.currentEditor ?? null)}`;
}

function hasSession(status: FlowSafeEditStatus): boolean {
    return status.canUserEdit || Boolean(status.currentEditor);
}

/**
 * The safeEdit document, byte-identical to the editor's safeEdit request. Values go through the
 * GraphQL literal serializer (JSON-quoted strings), never raw string concatenation.
 */
function safeEditDocument(operation: SafeEditOperation, flowSysId: string, lastUpdated?: string): string {
    const id = toGraphQLLiteral(flowSysId);
    const input = operation === "upsert"
        ? `upsert:{flowId:${id} lastUpdated:${toGraphQLLiteral(lastUpdated)}}`
        : `${operation}:${id}`;
    const selection = operation === "delete"
        ? "deleteResult{deleteSuccess id}"
        : `status{canUserEdit currentEditor${operation === "upsert" ? " clientFlowStale" : ""}}`;
    return `${operation === "read" ? "query" : "mutation"} {global {snFlowDesigner {safeEdit(safeEditInput:{${input}}){${selection}}}}}`;
}

/**
 * Acquires, verifies and releases Flow Designer's per-flow, per-user edit lease ("safe edit")
 * through `snFlowDesigner.safeEdit` on `POST /api/now/graphql`.
 *
 * The provider exposes a user-level lock, not an operation token: a lease this user already
 * holds cannot be told apart from an open Flow Designer tab, so `withEdit` refuses it rather
 * than reusing or releasing it. Recovering an own stale lease is the explicit `releaseOwn`.
 *
 * The status read is sent with `GraphQLRequest.query` (declared READ_ONLY, so it works under
 * a read-only policy); upsert and delete go through `GraphQLRequest.mutate` (write). Policy
 * refusals are always rethrown unchanged.
 */
export class FlowSafeEdit {
    private readonly _graphql: GraphQLRequest;

    /** Builds the helper for one instance. Sends nothing. */
    public constructor(instance: IServiceNowInstance) {
        this._graphql = new GraphQLRequest(instance);
    }

    /**
     * A `creation` lease for authoring code that just created `flowSysId`: the instance grants
     * the creator a lease with the flow's first content patch. Sends nothing; verifies only
     * the sys_id format (throws `invalid_input`). Release it afterwards with `releaseAfterCreate`.
     */
    public static creationLease(flowSysId: string): FlowEditLease {
        FlowSafeEdit._assertFlowSysId(flowSysId);
        return Object.freeze({ flowSysId, kind: "creation", obtainedAt: new Date().toISOString() });
    }

    /**
     * Read the edit-session status. Sends the `read` query (declared READ_ONLY).
     *
     * Verifies that the response has no GraphQL errors (else `GraphQLRequestError`), that a
     * result exists, that `canUserEdit` is a boolean and that `currentEditor` is null or a
     * string (else `FlowSafeEditError` `unreadable_status`).
     */
    public async readStatus(flowSysId: string): Promise<FlowSafeEditStatus> {
        FlowSafeEdit._assertFlowSysId(flowSysId);
        const result = await this._request("read", flowSysId);
        const status = result["status"];
        if (!isRecord(status) || typeof status["canUserEdit"] !== "boolean"
            || !(status["currentEditor"] == null || typeof status["currentEditor"] === "string")) {
            throw new FlowSafeEditError("unreadable_status", flowSysId, `Flow ${flowSysId} returned an unreadable safe edit status`);
        }
        return { canUserEdit: status["canUserEdit"], currentEditor: (status["currentEditor"] as string | null | undefined) ?? null };
    }

    /**
     * Acquire the lease, run `operation` with it, then always release it and read the release back.
     *
     * In order: refuses an invalid id, or a `lastUpdated` that is not a non-empty string without
     * control characters (`invalid_input`); reads the status and refuses any session, the
     * caller's own included (`session_exists`); sends the upsert with `lastUpdated` (the
     * ProcessFlow definition's `updated` value) and stops without releasing when it throws or
     * returns no status (`acquire_uncertain`) or does not report `canUserEdit:true,
     * currentEditor:null` (`acquire_denied`); refuses to run the operation when
     * `clientFlowStale` is not `false`/`null` (`stale`, thrown after releasing); runs the
     * operation; sends the delete and requires `deleteSuccess:true` with this flow's id, then
     * reads the status and requires no session (`release_failed` otherwise, never retried).
     * Returns the operation's result or rethrows its error unchanged. When both the operation
     * and the release fail, throws `release_failed` whose `cause` (and `operationError`) is the
     * operation's error and whose `releaseError` is the release's.
     */
    public async withEdit<T>(flowSysId: string, lastUpdated: string, operation: (lease: FlowEditLease) => Promise<T>): Promise<T> {
        FlowSafeEdit._assertFlowSysId(flowSysId);
        if (typeof lastUpdated !== "string" || !lastUpdated || CONTROL_CHARACTERS.test(lastUpdated)) {
            throw new FlowSafeEditError("invalid_input", flowSysId,
                `Flow ${flowSysId} has no authoritative updated timestamp; safe edit refused`);
        }

        const before = await this.readStatus(flowSysId);
        // Refuse any session, including one this same user holds: releasing it would close a
        // Flow Designer tab this code never opened. Recovery stays explicit (releaseOwn).
        if (hasSession(before)) {
            throw new FlowSafeEditError("session_exists", flowSysId,
                `Flow ${flowSysId} already has an existing edit session/editor (${describeStatus(before)}); close it in ` +
                "Flow Designer before retrying, or release your own stale session with FlowSafeEdit.releaseOwn. No lock changed.",
                { status: before });
        }

        let acquired: Record<string, unknown>;
        try {
            acquired = await this._request("upsert", flowSysId, lastUpdated);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowSafeEditError("acquire_uncertain", flowSysId,
                `Flow ${flowSysId} safe edit acquisition is uncertain: ${errorMessage(error)}. No content write attempted; ` +
                "no release attempted because ownership is unconfirmed. Inspect the exact flow/session before retrying.",
                { cause: error });
        }
        const raw = acquired["status"];
        if (!isRecord(raw)) {
            throw new FlowSafeEditError("acquire_uncertain", flowSysId,
                `Flow ${flowSysId} safe edit acquisition is uncertain: the upsert returned no status. No content write ` +
                "attempted; no release attempted because ownership is unconfirmed. Inspect the exact flow/session before retrying.");
        }
        const status: FlowSafeEditStatus = {
            canUserEdit: raw["canUserEdit"] === true,
            currentEditor: typeof raw["currentEditor"] === "string" ? raw["currentEditor"] : null,
            clientFlowStale: raw["clientFlowStale"] as boolean | null | undefined,
        };
        // A denied or ambiguous upsert is not proof we own a lease. Never delete after it.
        if (raw["canUserEdit"] !== true || raw["currentEditor"]) {
            throw new FlowSafeEditError("acquire_denied", flowSysId,
                `Flow ${flowSysId} safe edit acquisition denied or ambiguous` +
                `${raw["clientFlowStale"] === true ? " (client flow is stale)" : " (another editor may own it)"}; ` +
                "no content write or release attempted",
                { status });
        }

        let result: T | undefined;
        let failed = false;
        let failure: unknown;
        try {
            if (raw["clientFlowStale"] !== false && raw["clientFlowStale"] !== null) {
                throw new FlowSafeEditError("stale", flowSysId,
                    `Flow ${flowSysId} is stale or has unreadable freshness ` +
                    `(clientFlowStale=${String(JSON.stringify(raw["clientFlowStale"] ?? null))}); reread the definition ` +
                    "before retrying. The operation was not run; the lease was released.",
                    { status });
            }
            const lease: FlowEditLease = Object.freeze({ flowSysId, kind: "acquired", obtainedAt: new Date().toISOString() });
            result = await operation(lease);
        } catch (error) {
            failed = true;
            failure = error;
        }

        try {
            await this._release(flowSysId);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const prefix = failed
                ? `The operation failed (${errorMessage(failure)}; kept as this error's cause), and then `
                : "The operation completed, but ";
            throw new FlowSafeEditError("release_failed", flowSysId,
                `${prefix}the safe edit release of flow ${flowSysId} failed: ${errorMessage(error)}. No retry attempted. ` +
                "Inspect the exact flow/session before retrying.",
                failed
                    ? { cause: failure, operationError: failure, releaseError: error }
                    : { cause: error, releaseError: error });
        }
        if (failed) throw failure;
        return result;
    }

    /**
     * Release the calling user's own session (the `unlock` command).
     *
     * Reads the status; with no session returns `{released:false, before, after: before}` and
     * writes nothing. Otherwise sends one delete (never retried), requires `deleteSuccess:true`
     * with this flow's id, reads the status again and requires no session (`release_failed`
     * otherwise). The provider's delete only ever releases the caller's own session; releasing
     * a session a live Flow Designer tab owns makes that tab's next save fail.
     */
    public async releaseOwn(flowSysId: string): Promise<FlowSafeEditReleaseResult> {
        const before = await this.readStatus(flowSysId);
        if (!hasSession(before)) return { released: false, before, after: before };
        const after = await this._release(flowSysId, before);
        return { released: true, before, after };
    }

    /**
     * After authoring code created a flow (and so holds the lease its first patch granted),
     * release that lease. Never throws, except a policy refusal or an invalid sys_id.
     *
     * Reads the status: `held_by_other` (lock left alone) when `currentEditor` is set, `absent`
     * when the caller holds nothing, otherwise `releaseOwn` and `released`. Any other failure
     * becomes `unconfirmed` with a warning naming the recovery.
     */
    public async releaseAfterCreate(flowSysId: string): Promise<FlowCreateLeaseOutcome> {
        FlowSafeEdit._assertFlowSysId(flowSysId);
        try {
            const status = await this.readStatus(flowSysId);
            if (status.currentEditor) {
                return {
                    status: "held_by_other",
                    currentEditor: status.currentEditor,
                    warning: `${status.currentEditor} has the flow open in Flow Designer; their edit lock was left alone`,
                };
            }
            if (!status.canUserEdit) return { status: "absent" };
            await this.releaseOwn(flowSysId);
            return { status: "released" };
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const reason = errorMessage(error);
            return {
                status: "unconfirmed",
                reason,
                warning: `The edit lock on flow ${flowSysId} may still be held (${reason}); release it with FlowSafeEdit.releaseOwn`,
            };
        }
    }

    /** Delete, check the acknowledgement, read back. Throws `release_failed` (or a policy refusal). */
    private async _release(flowSysId: string, before?: FlowSafeEditStatus): Promise<FlowSafeEditStatus> {
        const beforeText = before ? ` Status before release: ${describeStatus(before)}.` : "";
        let deleteResult: unknown;
        try {
            deleteResult = (await this._request("delete", flowSysId))["deleteResult"];
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowSafeEditError("release_failed", flowSysId,
                `Flow ${flowSysId} safe edit release request failed: ${errorMessage(error)}; no retry attempted.${beforeText}`,
                { cause: error, status: before });
        }
        const ack = isRecord(deleteResult) ? deleteResult : {};
        if (ack["deleteSuccess"] !== true || ack["id"] !== flowSysId) {
            throw new FlowSafeEditError("release_failed", flowSysId,
                `Flow ${flowSysId} safe edit release was not confirmed by the provider ` +
                `(deleteSuccess=${String(JSON.stringify(ack["deleteSuccess"] ?? null))}, id=${String(JSON.stringify(ack["id"] ?? null))}); ` +
                `no retry attempted.${beforeText}`,
                { status: before });
        }
        let after: FlowSafeEditStatus;
        try {
            after = await this.readStatus(flowSysId);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowSafeEditError("release_failed", flowSysId,
                `Flow ${flowSysId} release was acknowledged, but the read-back failed: ${errorMessage(error)}`,
                { cause: error, status: before });
        }
        if (hasSession(after)) {
            throw new FlowSafeEditError("release_failed", flowSysId,
                `Flow ${flowSysId} release was acknowledged, but readback still reports an edit session (${describeStatus(after)}). ` +
                "Inspect the exact flow and Flow Designer session before retrying.",
                { status: after });
        }
        return after;
    }

    /**
     * Send one safeEdit document and return `data.global.snFlowDesigner.safeEdit`.
     * Throws on GraphQL errors (`GraphQLRequestError`), a non-2xx status, or a missing result.
     */
    private async _request(operation: SafeEditOperation, flowSysId: string, lastUpdated?: string): Promise<Record<string, unknown>> {
        const document = safeEditDocument(operation, flowSysId, lastUpdated);
        const label = `Flow safe edit ${operation}`;
        const response: IHttpResponse<unknown> = operation === "read"
            ? await this._graphql.query<unknown>(document, {}, { label, sensitive: true })
            : await this._graphql.mutate<unknown>(document, {}, { label, sensitive: true });
        if (response && typeof response.status === "number" && (response.status < 200 || response.status > 299)) {
            throw new Error(`${label} returned HTTP ${response.status}`);
        }
        const body: unknown = response?.bodyObject;
        assertGraphQLSuccess(body, label);
        const data = isRecord(body) ? body["data"] : undefined;
        const global = isRecord(data) ? data["global"] : undefined;
        const designer = isRecord(global) ? global["snFlowDesigner"] : undefined;
        const result = isRecord(designer) ? designer["safeEdit"] : undefined;
        if (!isRecord(result)) {
            if (operation === "read") {
                throw new FlowSafeEditError("unreadable_status", flowSysId, `${label} returned no result`);
            }
            throw new Error(`${label} returned no result`);
        }
        return result;
    }

    private static _assertFlowSysId(flowSysId: string): void {
        if (!isFlowSysId(flowSysId)) {
            throw new FlowSafeEditError("invalid_input", String(flowSysId),
                `Invalid flow sys_id ${String(JSON.stringify(flowSysId))}: expected 32 lowercase hexadecimal characters`);
        }
    }
}
