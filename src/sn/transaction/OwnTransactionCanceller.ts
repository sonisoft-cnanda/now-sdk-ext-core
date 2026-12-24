import type { HTTPRequest } from "../../comm/http/HTTPRequest";
import { SessionManager } from "../../comm/http/SessionManager";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { READ_ONLY } from "../../policy/PolicyTypes";
import { decodeScriptOutput } from "../../util/ScriptOutput";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** Result of {@link OwnTransactionCanceller.cancel}. */
export interface CancelMyTransactionResult {
    /** `sent` when the instance answered with a message. That is an acknowledgement, not proof the transaction ended. */
    status: "sent" | "failed";
    /** The instance's message, or the failure reason. */
    message: string;
}

/**
 * Cancels the transaction running in this client's own session, as the "Cancel my running transaction" page does.
 * It touches no other session; use `ClusterTransactionManager` to find and kill any transaction.
 */
export class OwnTransactionCanceller {
    /** @param instance The instance whose shared session holds the running transaction. */
    public constructor(private readonly _instance: ServiceNowInstance) {}

    /**
     * Sends one `GET /cancel_my_transaction.do?sysparm_output=xml` in the shared session. It stops only the caller's own
     * request, so it needs no permission and works in read-only sessions.
     *
     * @throws A policy refusal only; every other failure is returned as `failed`.
     */
    public async cancel(): Promise<CancelMyTransactionResult> {
        const request: HTTPRequest = {
            method: "GET", path: "/cancel_my_transaction.do", query: { sysparm_output: "xml" }, headers: null, body: null,
            responseFormat: "text", requires: READ_ONLY
        };
        try {
            const response = await SessionManager.getInstance().getRequest(this._instance).get<unknown>(request);
            const text = [response?.data, response?.bodyObject].find((body): body is string => typeof body === "string") ?? "";
            const message = decodeScriptOutput(/<message\b[^>]*?\btext="([^"]*)"/.exec(text)?.[1] ?? "");
            return message ? { status: "sent", message } : { status: "failed", message: `the instance gave no cancel message (status ${response?.status ?? "unknown"})` };
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            return { status: "failed", message: error instanceof Error ? error.message : String(error) };
        }
    }
}
