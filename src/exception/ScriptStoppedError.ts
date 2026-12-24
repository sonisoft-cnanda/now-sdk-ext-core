import type { BackgroundScriptExecutionResult } from "../sn/BackgroundScriptExecutor";

/**
 * What is known about the script after the caller stopped waiting.
 * - `cancelled`: its own request ended with the platform's "Transaction cancelled" line. Writes it made before that stay.
 * - `finished`: it completed before the cancel took effect; `result` holds its output.
 * - `not_confirmed`: the cancel was accepted but the script's request did not end in time. It may still be running.
 * - `failed`: the cancel request failed. It may still be running.
 */
export type ScriptCancelStatus = "cancelled" | "finished" | "not_confirmed" | "failed";

/** What {@link ScriptStoppedError} carries about the cancel. */
export interface ScriptCancelOutcome {
    status: ScriptCancelStatus;
    /** The instance's answer to the cancel, or why it failed. */
    message: string;
}

const STATE: Readonly<Record<ScriptCancelStatus, string>> = {
    cancelled: "The instance cancelled it. Anything it wrote before that stays.",
    finished: "It finished on the instance before it could be cancelled; its output is in `result`.",
    not_confirmed: "",
    failed: ""
};
const STILL_RUNNING = "It may still be running, so do not run it again yet: find it with ClusterTransactionManager.getTransactions and stop it with killTransaction.";

/** Thrown when a background script was stopped by `timeoutMs` or an `AbortSignal`. Recognise it by `code`. */
export class ScriptStoppedError extends Error {
    /** Compare against an error you were handed: `err?.code === ScriptStoppedError.code`. */
    public static readonly code: string = "NEX_SCRIPT_STOPPED";
    /** The code as carried by an instance. */
    public readonly code: string = ScriptStoppedError.code;
    public readonly reason: "timeout" | "interrupt";
    public readonly cancel: ScriptCancelOutcome;
    public readonly timeoutMs?: number;
    /** The script's output, when `cancel.status` is `finished`. */
    public readonly result?: BackgroundScriptExecutionResult;

    public constructor(details: { reason: "timeout" | "interrupt"; cancel: ScriptCancelOutcome; timeoutMs?: number; result?: BackgroundScriptExecutionResult }) {
        const why = details.reason === "timeout" ? `The script did not finish in ${details.timeoutMs} ms.` : "Waiting for the script was interrupted.";
        super(`${why} ${STATE[details.cancel.status] || `The cancel ${details.cancel.status === "failed" ? "failed" : "was not confirmed"} (${details.cancel.message}). ${STILL_RUNNING}`}`);
        this.name = new.target.name;
        this.reason = details.reason;
        this.cancel = details.cancel;
        if (details.timeoutMs !== undefined) this.timeoutMs = details.timeoutMs;
        if (details.result) this.result = details.result;
    }
}

/** Structural guard for {@link ScriptStoppedError}; works across copies of this package. */
export function isScriptStoppedError(error: unknown): error is ScriptStoppedError {
    return error instanceof ScriptStoppedError || (error as { code?: unknown } | null | undefined)?.code === ScriptStoppedError.code;
}
