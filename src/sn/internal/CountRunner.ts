import { SessionManager } from "../../comm/http/SessionManager";
import type { ServiceNowInstance } from "../ServiceNowInstance";
import { OwnTransactionCanceller } from "../transaction/OwnTransactionCanceller";

/** A count that was given up. */
export class StoppedCount extends Error {
    public constructor(public readonly interrupted: boolean, message: string) {
        super(message);
    }
}

/**
 * Counts records, several at a time, each for a limited time. A count that is given up is cancelled on the instance.
 * The platform cancels whatever runs in the session, so new counts are held back and the healthy ones finish first.
 */
export class CountRunner {
    /** Counts that neither ended nor were given up; each promise resolves when either happens. */
    private readonly _healthy = new Set<Promise<void>>();
    private _held: Promise<void> = Promise.resolve();
    private _cancelling: Promise<void> = Promise.resolve();

    /** @param _timeoutMs For one count. */
    public constructor(private readonly _instance: ServiceNowInstance, private readonly _timeoutMs: number, private readonly _signal?: AbortSignal) {}

    /** @throws StoppedCount when given up; Error with a readable reason for every other failure */
    public async count(table: string, query?: string): Promise<number> {
        let held: Promise<void> | undefined;
        while (held !== this._held) {
            held = this._held;
            await held;
        }
        if (this._signal?.aborted) throw new StoppedCount(true, "interrupted");
        const run = this._send(table, query);
        const ended = run.then((): void => undefined, (): void => undefined);
        let release = (): void => undefined;
        const inFlight = new Promise<void>(resolve => { release = resolve; });
        this._healthy.add(inFlight);
        const settle = (): void => {
            this._healthy.delete(inFlight);
            release();
        };
        void ended.then(settle);

        let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
        const stop = new Promise<"timeout" | "abort">(resolve => {
            timer = setTimeout(() => resolve("timeout"), this._timeoutMs);
            onAbort = () => resolve("abort");
            this._signal?.addEventListener("abort", onAbort, { once: true });
        });
        try {
            const first = await Promise.race([run, stop]);
            if (typeof first === "number") return first;
            // Given up counts must not wait for each other.
            settle();
            const cancel = await this._cancel(ended);
            throw new StoppedCount(first === "abort", `${first === "abort" ? "interrupted" : `no answer in ${this._timeoutMs} ms`}; ${cancel}`);
        } finally {
            clearTimeout(timer);
            if (onAbort) this._signal?.removeEventListener("abort", onAbort);
        }
    }

    /** One cancel at a time, with new counts held back meanwhile. */
    private async _cancel(ended: Promise<void>): Promise<string> {
        let done = false;
        void ended.then(() => { done = true; });
        const turn = this._cancelling.then(async () => {
            while (this._healthy.size) await Promise.all(this._healthy);
            if (done) return "it ended meanwhile";
            const cancel = await new OwnTransactionCanceller(this._instance).cancel();
            await Promise.race([ended, new Promise(resolve => { setTimeout(resolve, 2000).unref?.(); })]);
            return cancel.status === "sent" ? "cancelled on the instance" : `it may still be running: the cancel failed (${cancel.message})`;
        });
        this._cancelling = turn.then((): void => undefined, (): void => undefined);
        this._held = this._cancelling;
        return turn;
    }

    private async _send(table: string, query: string | undefined): Promise<number> {
        let body: { result?: { stats?: { count?: string } } } | undefined;
        try {
            const response = await SessionManager.getInstance().getRequest(this._instance).get<typeof body>({
                method: "GET", path: `/api/now/stats/${table}`, headers: { Accept: "application/json" }, body: null, sensitive: true, expectedStatuses: [400, 403, 404],
                query: { sysparm_count: "true", ...(query ? { sysparm_query: query } : {}) }
            });
            body = response?.bodyObject;
        } catch (error) {
            const problem = error instanceof Error ? error : new Error("the count failed");
            if (/\bstatus 403\b/i.test(problem.message)) throw new Error("you may not read it", { cause: problem });
            throw problem;
        }
        const count = Number(body?.result?.stats?.count);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("the instance gave no count");
        return count;
    }
}
