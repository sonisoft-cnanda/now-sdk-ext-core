import { checkRequirement } from "../../../policy/Policy";
import { isScriptStoppedError } from "../../../exception/ScriptStoppedError";
import { policyRefusal } from "../../../policy/PolicyRefusal";
import type { Verb } from "../../../policy/PolicyTypes";
import { decodeScriptOutput } from "../../../util/ScriptOutput";
import { BackgroundScriptExecutor, type BackgroundScriptExecutionResult, type BackgroundScriptRunOptions } from "../../BackgroundScriptExecutor";
import type { ServiceNowInstance } from "../../ServiceNowInstance";

const MARKER = /^[A-Z][A-Z0-9_]{3,40}:$/;

/** What {@link MarkerScriptRunner.run} sends. */
export interface MarkerScriptOptions extends Pick<BackgroundScriptRunOptions, "recordForRollback" | "timeoutMs" | "signal"> {
    /** The complete script that will be sent. Embed values with {@link MarkerScriptRunner.literal} before calling. */
    script: string;
    /** Literal marker the script prints before its JSON, for example `NEX_SLA_WHY:`. */
    marker: string;
    /** Scope to run in. Default `global`. */
    scope?: string;
    /** Verbs the script needs beyond what the script scan finds: `["write"]` when it writes through script includes. */
    declaredVerbs?: readonly Verb[];
}

/** `no_marker` and `malformed_json` never mean success: after a writing script the outcome is unknown. */
export type MarkerScriptStatus = "ok" | "no_marker" | "malformed_json";

/** Result of {@link MarkerScriptRunner.run}. */
export interface MarkerScriptResult<T> {
    status: MarkerScriptStatus;
    /** Parsed JSON of the last marker line; undefined unless `status` is `ok`. Its shape is not checked. */
    envelope?: T;
    /** The run's `sys_script_execution_history` sys_id, when the page links one. */
    executionId?: string;
    raw: BackgroundScriptExecutionResult;
}

/**
 * Runs one fixed background script that prints `MARKER{json}` on one line, and reads that JSON back.
 *
 * The up-front check of `declaredVerbs` is not redundant with the executor's own: the executor only sees what the
 * script scan finds, and a call such as `new KBVersioning().checkout(gr)` writes without looking like a write.
 * Never uses `executeScriptAuto`: a `sys_trigger` job answers before the script ran and prints nothing.
 */
export class MarkerScriptRunner {
    public constructor(private readonly _instance: ServiceNowInstance) {}

    /**
     * Run the script and read its last marker line.
     *
     * @throws Error for invalid options (nothing is sent); policy refusals, `ScriptScopeError` and `ScriptStoppedError` unchanged,
     *         except for a script that completed although it was stopped: that one is read like any other.
     */
    public async run<T>(options: MarkerScriptOptions): Promise<MarkerScriptResult<T>> {
        const { script, marker, scope = "global", declaredVerbs = [], recordForRollback, timeoutMs, signal } = options;
        if (typeof script !== "string" || !script.trim()) throw new Error("script must be a non-empty string");
        if (!MARKER.test(marker)) throw new Error("marker must be upper case letters, digits and _, 4 to 41 long, then a colon");
        if (!script.includes(marker)) throw new Error(`the script never prints its marker ${marker}`);
        if (typeof scope !== "string" || !scope.trim()) throw new Error("scope must be a non-empty string");
        if (declaredVerbs.length) {
            const decision = checkRequirement({ verbs: ["execute", ...declaredVerbs.filter(verb => verb !== "execute")], target: "instance" });
            if (!decision.allowed) throw policyRefusal(decision);
        }
        let raw: BackgroundScriptExecutionResult;
        try {
            raw = await new BackgroundScriptExecutor(this._instance, scope).executeScript(script, scope, this._instance, { recordForRollback, timeoutMs, signal });
        } catch (error) {
            // It completed before the cancel took effect: its answer counts, and must not look like something to repeat.
            if (!isScriptStoppedError(error) || error.cancel.status !== "finished" || !error.result) throw error;
            raw = error.result;
        }
        return { ...MarkerScriptRunner.extract<T>(raw, marker), ...(raw.executionHistoryId ? { executionId: raw.executionHistoryId } : {}), raw };
    }

    /** Find and parse the last marker line of an executor result. Pure. */
    public static extract<T>(result: BackgroundScriptExecutionResult, marker: string): { status: MarkerScriptStatus; envelope?: T } {
        for (const lines of [result.output ?? [], (result.scriptResults ?? []).map(entry => entry.line), result.consoleResult ?? []]) {
            const line = lines.filter(text => typeof text === "string" && text.includes(marker)).pop();
            if (line === undefined) continue;
            try {
                // The first occurrence starts the line's JSON; a later one can only be inside a printed value.
                const json = line.slice(line.indexOf(marker) + marker.length);
                return { status: "ok", envelope: JSON.parse(lines === result.output ? json : decodeScriptOutput(json)) as T };
            } catch {
                return { status: "malformed_json" };
            }
        }
        return { status: "no_marker" };
    }

    /** A value as a literal for an ES5 script: JSON, with the two line separators ES5 does not allow in strings escaped. */
    public static literal(value: unknown): string {
        const json = JSON.stringify(value);
        if (json === undefined) throw new Error("the value cannot be written as JSON");
        return json.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    }
}
