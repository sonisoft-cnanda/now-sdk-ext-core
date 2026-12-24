import type { HTTPRequest } from "../../comm/http/HTTPRequest";
import { SessionManager } from "../../comm/http/SessionManager";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { createProgressEmitter } from "../OperationProgress";
import type { OperationProgressCallback } from "../OperationProgress";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** Options for following an operation. */
export interface CicdFollowOptions {
    /** Stop following after this long, 1000 to 3600000 ms. Default 600000. The operation carries on. */
    timeoutMs?: number;
    /** Stop following. The operation carries on. */
    signal?: AbortSignal;
    onProgress?: OperationProgressCallback;
}

/** How an operation ended. */
export interface CicdOutcome {
    progressId: string | null;
    successful: boolean;
    message: string;
    /** The last answer, with the fields that belong to the operation. */
    body: Record<string, unknown>;
}

export type CicdProblem = "forbidden" | "unavailable" | "rejected" | "unknown";

/** `forbidden`, `unavailable` and `rejected`: nothing was started. `unknown`: it may have been, and may still be running. */
export class CicdError extends Error {
    public constructor(public readonly problem: CicdProblem, message: string, public readonly progressId?: string, options: { cause?: unknown } = {}) {
        super(message, options);
    }
}

const PROGRESS_ID = /^[0-9a-f]{32}$/;
const POLL_MS = 2000;
const MAX_LOST_POLLS = 3;

/** Starts one operation of the platform's CICD API and follows its tracker. Never sends a start twice. */
export class CicdClient {
    public constructor(private readonly _instance: ServiceNowInstance) {}

    /** @throws CicdError, or a policy refusal */
    public async run(path: string, query: Record<string, string> | null, json: object, options: CicdFollowOptions = {}): Promise<CicdOutcome> {
        const { timeoutMs = 600_000, signal } = options;
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3_600_000) throw new Error("timeoutMs must be a whole number from 1000 to 3600000. Nothing was started.");
        if (signal?.aborted) throw new Error("Interrupted. Nothing was started.");
        const report = createProgressEmitter(options.onProgress), deadline = Date.now() + timeoutMs;
        let body = await this._start(path, query, json);
        const id = progressIdOf(body);
        for (let lost = 0; ;) {
            const status = textOf(body["status"]), message = messageOf(body), percent = Number(body["percent_complete"]);
            report({ message: message || textOf(body["status_label"]), status, ...(Number.isFinite(percent) ? { percentComplete: percent } : {}) });
            if (body["successful"] === false || body["successful"] === "false" || ["3", "4"].includes(status)) return { progressId: id, successful: false, message, body };
            if (status === "2" || !id) return { progressId: id, successful: true, message, body };
            await pause(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
            if (signal?.aborted) throw new CicdError("unknown", "Stopped following the operation; it carries on on the instance.", id);
            if (Date.now() >= deadline) throw new CicdError("unknown", `The operation did not end in ${timeoutMs} ms; it may still be running.`, id);
            try {
                body = resultOf((await this._send({ method: "GET", path: `/api/sn_cicd/progress/${id}`, headers: { Accept: "application/json" }, query: null, body: null })).bodyObject);
                lost = 0;
            } catch (error) {
                if (isPolicyRefusal(error) || ++lost >= MAX_LOST_POLLS) throw new CicdError("unknown", "The operation was started but its progress can no longer be read.", id, { cause: error });
            }
        }
    }

    private async _start(path: string, query: Record<string, string> | null, json: object): Promise<Record<string, unknown>> {
        try {
            return resultOf((await this._send({
                method: "POST", path, query, json, body: null, headers: { "Content-Type": "application/json", Accept: "application/json" }, expectedStatuses: [400, 403, 404, 409]
            })).bodyObject);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const [, status, text = ""] = /Status: (\d{3})(?: Body: ([^]*))?/.exec(error instanceof Error ? error.message : "") ?? [];
            const reason = messageOf(parsed(text));
            if (status === "403") throw new CicdError("forbidden", "The CICD API refused the request: it needs the sn_cicd.sys_ci_automation role.", undefined, { cause: error });
            if (/^4/.test(status ?? "") && reason) throw new CicdError("rejected", reason, undefined, { cause: error });
            if (status === "404" || status === "400") throw new CicdError("unavailable", "The instance has no CICD Update Set API (plugin com.glide.continuousdelivery).", undefined, { cause: error });
            throw new CicdError("unknown", "The request to start the operation got no usable answer, so it may have been started.", undefined, { cause: error });
        }
    }

    private async _send(request: HTTPRequest): Promise<{ bodyObject?: unknown }> {
        const session = SessionManager.getInstance().getRequest(this._instance);
        return request.method === "GET" ? session.get(request) : session.post(request);
    }
}

function resultOf(body: unknown): Record<string, unknown> {
    const result = (body as { result?: unknown } | null | undefined)?.result;
    if (typeof result !== "object" || result === null) throw new Error("The CICD API gave no result.");
    return result as Record<string, unknown>;
}

function parsed(text: string): Record<string, unknown> {
    try {
        return resultOf(JSON.parse(text));
    } catch {
        return {};
    }
}

function textOf(value: unknown): string {
    return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

/** The reason moves between these fields, and the others are then empty. */
function messageOf(body: Record<string, unknown>): string {
    return textOf(body["status_message"]) || textOf(body["status_detail"]) || textOf(body["error"]);
}

function progressIdOf(body: Record<string, unknown>): string | null {
    const id = (body["links"] as { progress?: { id?: unknown } } | undefined)?.progress?.id ?? body["progress_id"];
    return typeof id === "string" && PROGRESS_ID.test(id) ? id : null;
}

async function pause(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    await new Promise<void>(resolve => {
        const done = (): void => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal?.addEventListener("abort", done, { once: true });
    });
}
