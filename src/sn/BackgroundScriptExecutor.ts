/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unused-expressions */
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-return */
import { ServiceNowInstance } from "./ServiceNowInstance";

import { ServiceNowRequest } from "../comm/http/ServiceNowRequest";
//import { XMLParser } from "../utils";
import { X2jOptions, XMLParser } from 'fast-xml-parser';
import { Logger } from "../util/Logger";

import { HTTPRequest } from "../comm/http/HTTPRequest";
import { BG_SCRIPT_ENDPOINT } from "../constants/ServiceNow";
import { checkRequirement } from "../policy/Policy";
import { isPolicyRefusal, policyRefusal } from "../policy/PolicyRefusal";
import { requirementForScript } from "../policy/ScanScript";
import { Requirement } from "../policy/PolicyTypes";
import { IHttpResponse } from "../comm/http/IHttpResponse";
import { isNil } from "../util/utils";
import { CSRFTokenHelper } from "../util/CSRFTokenHelper";
import { TableAPIRequest } from "../comm/http/TableAPIRequest";
import { SessionManager } from "../comm/http/SessionManager";
import { ScriptScopeError, ScriptScopeMatch, isScriptScopeError } from "../exception/ScriptScopeError";
import { ScriptStoppedError, isScriptStoppedError } from "../exception/ScriptStoppedError";
import { OwnTransactionCanceller } from "./transaction/OwnTransactionCanceller";
import { decodeScriptOutput, scriptOutputLines } from "../util/ScriptOutput";

const EXECUTION_LINK = /sys_script_execution_history\.do\?sys_id=([0-9a-f]{32})/;
const PLATFORM_ERROR = /^(?:Script execution error:|Script compilation error:|Javascript compiler exception:|KittyScript validation failed\b|Evaluator\.evaluateString\(\) problem:|Evaluator: (?:com|org)\.[\w.$]*(?:Error|Exception)\b)/;
const DEFAULT_CANCEL_WAIT_MS = 15_000;

/**
 * The platform's own error line in a script's output, or null. Only at the start of a line: a line the script printed
 * starts with `*** Script: `, so a printed message that mentions an error is not one. Pure.
 */
export function detectPlatformScriptError(output: string): string | null {
    // Not scriptOutputLines: it removes the prefix that tells a printed line from the platform's own.
    for (const line of String(output ?? "").split(/<BR\s*\/?>|\n/i)) {
        const text = decodeScriptOutput(line);
        if (PLATFORM_ERROR.test(text)) return text.slice(0, 1000);
    }
    return null;
}

/** Whether the whole output is the platform's "Transaction cancelled" line: a quota or a cancel ended the script. Pure. */
export function isCancelledByPlatform(output: string): boolean {
    return /^Transaction cancelled\b[^\n]*$/.test(decodeScriptOutput(String(output ?? "")));
}


export class BackgroundScriptExecutor {
    snRequest: ServiceNowRequest;
    instance: ServiceNowInstance;
    scope: string;
    private _tableAPI: TableAPIRequest;
    private _scopeCache: Map<string, string> = new Map();

    _logger:Logger = new Logger("BackgroundScriptExecutor");

    public constructor( instance:ServiceNowInstance, scope:string  ) {
       
            this.instance = instance;
            this.scope = scope;
            this.snRequest = SessionManager.getInstance().getRequest(this.instance);
            this._tableAPI = new TableAPIRequest(this.instance);
    }

    /**
     * Refuses a script the policy does not permit, before it is sent anywhere.
     *
     * Running caller-supplied code always needs `execute`; the scan decides whether it
     * also needs `write`. The scan is unsound by design and leans toward `write` on
     * anything it cannot resolve — see ScanScript for what it cannot see at all.
     *
     * Pass the script that will ACTUALLY be sent. Callers doing `{param}` substitution
     * must substitute first, or a parameter value of `gr.insert()` walks straight past.
     */
    private assertScriptPermitted(script: string): Requirement {
        const { verbs, reasons } = requirementForScript(script);
        const decision = checkRequirement({ verbs, target: "instance" });
        if (decision.allowed) {
            return { verbs, target: "instance" };
        }

        this._logger.warn("Refused a background script", {
            verbs: decision.verbs,
            decidingLayer: decision.decidingLayer,
            detected: reasons,
        });

        const detail = reasons.length > 0
            ? `${decision.remediation ?? "Not permitted."} The script ${reasons.join("; ")}.`
            : decision.remediation;
        throw policyRefusal({ ...decision, remediation: detail });
    }

    /**
     * Run a script on Scripts - Background and wait for its output.
     *
     * With `timeoutMs` or `signal`, a script that is stopped is also cancelled on the instance; without them it is waited
     * for however long it takes. The result's `platformError` and `cancelledByPlatform` report a script that failed or was
     * ended by the platform: neither throws.
     *
     * @throws {@link ScriptStoppedError} when stopped by `timeoutMs` or `signal`; its `cancel.status` says whether the
     *         script is known to have ended. Nothing is sent for a signal that is already aborted.
     */
    public async executeScript(script: string, scope: string = this.scope, instance:ServiceNowInstance = this.instance,
        options: BackgroundScriptRunOptions = {}): Promise<BackgroundScriptExecutionResult> {
        if (!instance || !(instance instanceof ServiceNowInstance)) {
            throw new Error("instance must be a ServiceNowInstance");
        }
        if (!scope || typeof scope != "string") {
            throw new Error("scope must be a string");
        }
        if (!script || typeof script != "string") {
            throw new Error("script must be a string");
        }
        this._validateRunOptions(options);
        this._throwIfAborted(options.signal);

        const scriptRequirement = this.assertScriptPermitted(script);

        // A second time only when the first was refused for a stale token; see _sendScript.
        return await this._sendScript(script, scope, instance, options, scriptRequirement, true)
            ?? await this._sendScript(script, scope, instance, options, scriptRequirement, false);
    }

    /**
     * One attempt. Undefined when `retryStaleToken` and the instance refused the CSRF token because the session was renewed
     * after it was read: the script did not run, so it is safe to send once more.
     */
    private async _sendScript(script: string, scope: string, instance: ServiceNowInstance, options: BackgroundScriptRunOptions,
        scriptRequirement: Requirement, retryStaleToken: boolean): Promise<BackgroundScriptExecutionResult | undefined> {
        try {
           const gck:string =  await this.getBackgroundScriptCSRFToken();
           // After the read: the read itself can log in or renew, and the token belongs to the session it ended up in.
           const session = this._currentSession();
           if (isNil(gck)) {
               throw new Error(
                   "Failed to obtain CSRF token from the ServiceNow instance. " +
                   "This may indicate an authentication failure or that the user " +
                   "does not have permission to access Scripts - Background."
               );
           }
           // Resolve scope name to sys_id if needed (sys.scripts.do expects a sys_id)
           const resolvedScopeId = await this._resolveScopeToSysId(scope);

           const fd:FormData = new FormData();
           fd.append("script", script);
           fd.append("sysparm_ck", gck);
           fd.append("runscript",  "Run script");
           fd.append("sys_scope", resolvedScopeId);
           fd.append("record_for_rollback", options.recordForRollback ? "on" : "off");
           fd.append("quota_managed_transaction", options.quotaManagedTransaction ? "on" : "off");
           if (options.sandbox) fd.append("sandbox", "on");
           if (options.scriptlet) fd.append("scriptlet", "on");
        

           
            // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
            const params:URLSearchParams = new URLSearchParams(fd as any );
            const request: HTTPRequest = {
                path: BG_SCRIPT_ENDPOINT,
                headers: {"Content-Type":"application/x-www-form-urlencoded"},
                query: null,
                body: params,
                // Declared so the HTTP gate reaches the SAME conclusion the script scan
                // did. Without it the POST default adds `write` on top of the floor's
                // `execute`, and a read-only diagnostic script needs write for no reason.
                requires: scriptRequirement
            };
            this._logger.debug("Execute Background Script Request.", {request:request, formData:fd})
            this._throwIfAborted(options.signal);
            const response: IHttpResponse<string> = await this._untilStopped(this.snRequest.post<string>(request), options, instance);
            if (response.status == 200) {
                const bodyXml:string = response?.data;
                if(bodyXml){
                    // The instance's refusal arrives as HTTP 200 with this bare body.
                    // Parsed, it would look like a script that ran and printed nothing.
                    if (typeof bodyXml === "string" && bodyXml.trim().toLowerCase() === "not authorized") {
                        if (retryStaleToken && this._currentSession() !== session) return undefined;
                        throw new Error(
                            `The instance answered "not authorized" and did not run the script (scope '${scope}'). ` +
                            `Scripts - Background refuses scopes it cannot run in, and users without the rights to use it.`
                        );
                    }
                    return this._withRollbackRequest(this.parseScriptResult(bodyXml), options);
                }else{
                    throw new Error("Body not XML String");
                }
               
            } else {
                throw new Error(`Script Execution Request resulted in ${response.status}`);
            }
        } catch (error) {
            // Nothing was sent, and callers branch on a refusal.
            if (isPolicyRefusal(error)) throw error;
            // Unwrapped, so consumers can recognise it and show its remediation; its
            // message already says what went wrong and what to do.
            if (isScriptScopeError(error) || isScriptStoppedError(error)) {
                throw error;
            }
            const err:Error = error as Error;
            throw new Error(`Error executing script: ${err.message}`, { cause: error });
        }
    }

    /** The user session scripts are sent in; it is replaced when the login is renewed. */
    private _currentSession(): unknown {
        return this.snRequest.auth?.getSession?.();
    }

    private _validateRunOptions(options: BackgroundScriptRunOptions): void {
        for (const name of ["recordForRollback", "quotaManagedTransaction", "sandbox", "scriptlet"] as const) {
            if (options[name] !== undefined && typeof options[name] !== "boolean") throw new Error(`${name} must be a boolean`);
        }
        const whole = (name: "timeoutMs" | "cancelWaitMs", min: number, max: number): void => {
            const value = options[name];
            if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
        };
        whole("timeoutMs", 1000, 14_400_000);
        whole("cancelWaitMs", 0, 60_000);
    }

    private _throwIfAborted(signal: AbortSignal | undefined): void {
        if (signal?.aborted) throw new Error("The signal was already aborted: nothing was sent and the script did not run.");
    }

    private _withRollbackRequest(result: BackgroundScriptExecutionResult, options: BackgroundScriptRunOptions): BackgroundScriptExecutionResult {
        // A sandbox run cannot write, so the platform records nothing for it.
        return { ...result, rollbackRequested: options.recordForRollback === true && options.sandbox !== true };
    }

    /**
     * The script's response, or a ScriptStoppedError once the caller stopped waiting. The abandoned request itself cannot be
     * aborted; the script is cancelled through a second request in the same session, and only the first one ending with the
     * platform's cancellation line proves it.
     */
    private async _untilStopped(run: Promise<IHttpResponse<string>>, options: BackgroundScriptRunOptions, instance: ServiceNowInstance): Promise<IHttpResponse<string>> {
        const { timeoutMs, signal, cancelWaitMs = DEFAULT_CANCEL_WAIT_MS } = options;
        if (timeoutMs === undefined && !signal) return run;

        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        const stopped = new Promise<"timeout" | "interrupt">(resolve => {
            if (timeoutMs !== undefined) timer = setTimeout(() => resolve("timeout"), timeoutMs);
            if (signal) {
                onAbort = () => resolve("interrupt");
                signal.addEventListener("abort", onAbort, { once: true });
            }
        });
        let reason: "timeout" | "interrupt";
        try {
            const first = await Promise.race([run.then(response => ({ response })), stopped.then(why => ({ why }))]);
            if ("response" in first) return first.response;
            reason = first.why;
        } finally {
            clearTimeout(timer);
            if (onAbort) signal.removeEventListener("abort", onAbort);
        }

        // Settles whatever happens next, so a late failure of the abandoned request is never an unhandled rejection.
        const settled = run.then(response => response, () => undefined);
        this._logger.warn(`Stopped waiting for a background script (${reason}); cancelling it on the instance`);
        const cancel = await new OwnTransactionCanceller(instance).cancel();
        let wait: ReturnType<typeof setTimeout> | undefined;
        const response = await Promise.race([settled, new Promise<undefined>(resolve => { wait = setTimeout(() => resolve(undefined), cancelWaitMs); })]);
        clearTimeout(wait);

        const page: string = typeof response?.data === "string" ? response.data as string : "";
        let result: BackgroundScriptExecutionResult | undefined;
        try {
            result = page ? this._withRollbackRequest(this.parseScriptResult(page), options) : undefined;
        } catch {
            // An unreadable page proves nothing; the caller still has to hear that the script may be running.
        }
        const stop = { reason, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
        if (result?.cancelledByPlatform) throw new ScriptStoppedError({ ...stop, cancel: { status: "cancelled", message: cancel.message } });
        // The output page of a script that ran to its end, not an error page or an empty answer.
        if (result && response.status === 200 && /<PRE\b/i.test(page)) {
            throw new ScriptStoppedError({ ...stop, cancel: { status: "finished", message: cancel.message }, result });
        }
        throw new ScriptStoppedError({ ...stop, cancel: { status: cancel.status === "failed" ? "failed" : "not_confirmed", message: cancel.message } });
    }

    public parseScriptResult(responseXML: string) : BackgroundScriptExecutionResult {
        const options: X2jOptions = {
            ignoreAttributes: false,
            unpairedTags: ["hr", "br", "link", "meta", "img", "input", "HR", "BR", "LINK", "META", "IMG", "INPUT"],
            stopNodes: ["*.pre", "*.script", "*.PRE", "*.SCRIPT"],
            processEntities: true,
            htmlEntities: true,
            tagValueProcessor: (tagName: string, tagValue: any) => {
                if (tagName === "PRE" || tagName === "pre") {
                    return tagValue + "\n";
                }
                return tagValue;
            }
        };
        const parser: XMLParser = new XMLParser(options);
        let strippedResponseXML:string = responseXML.replace(/^\[[0-9:.]+\]/g, "");
        strippedResponseXML = this.fixMalformedHTML(strippedResponseXML);
        const jObj:ScriptExecutionXMLResult = parser.parse(strippedResponseXML) as ScriptExecutionXMLResult;
        
        const compositeResult:CompositeScriptExecutionResult =  this._parseBGScriptResult(jObj);
        const affectedRecords = this._parseAffectedRecords(jObj);

        const scriptResult:BackgroundScriptExecutionResult = {
            raw: responseXML,
            result: compositeResult.rawResult,
            consoleResult: compositeResult.consoleResult,
            rawResult: compositeResult.rawResult,
            scriptResults: compositeResult.scriptResults,
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            affectedRecords: affectedRecords,
            output: scriptOutputLines(compositeResult.rawResult),
            executionHistoryId: EXECUTION_LINK.exec(responseXML)?.[1] ?? null,
            rollbackRequested: false,
            platformError: detectPlatformScriptError(compositeResult.rawResult),
            // A cancelled script's answer may be the bare line instead of the output page.
            cancelledByPlatform: isCancelledByPlatform(compositeResult.rawResult) || isCancelledByPlatform(responseXML.replace(/<[^<>]*>/g, "\n").trim())
        };

        this._logger.debug("parseScriptResult return value.", scriptResult);

        return scriptResult;
    }

    public async getBackgroundScriptCSRFToken() : Promise<string> {
        let csrfToken:string = null;

        const request: HTTPRequest = {
            path: BG_SCRIPT_ENDPOINT,
            headers: null,
            query: null,
            body: null
        };
        const response: IHttpResponse<string> = await this.snRequest.get<string>(request);
        const isLoggedIn:boolean = response.headers["x-is-logged-in"] === "true" ? true : false
        if(response.status == 200 && isLoggedIn && !isNil(response.data)){
            csrfToken = CSRFTokenHelper.extractCSRFToken(response.data);
            // The token is deliberately not interpolated into the message. Logger's
            // redaction format can scrub a `csrfToken` field but cannot scrub free text,
            // so a secret concatenated into the message string reaches disk verbatim.
            this._logger.debug("CSRF token received.", {received: !isNil(csrfToken)});
        }else{
            // The status and what was missing, not the response: its body is the page the token is read from,
            // and a page for a session that is still half valid carries one.
            this._logger.error("getBackgroundScriptCSRFToken: Invalid response. Status not 200, not logged in, or response data is empty.",
                {status: response.status, loggedIn: isLoggedIn, hasBody: !isNil(response.data)});
        }
          

        return csrfToken;
      }

    /**
     * Execute a script by creating a sys_trigger record.
     * This is an alternative to the background script page approach.
     * Creates a scheduled job that runs the script once and optionally deletes itself.
     *
     * @param script The script to execute
     * @param description Optional description for the trigger
     * @param autoDelete If true, wraps the script in try/finally to delete the trigger after execution
     * @returns TriggerExecutionResult with details about the created trigger
     */
    public async executeScriptViaTrigger(script: string, description?: string, autoDelete: boolean = true): Promise<TriggerExecutionResult> {
        if (!script || typeof script !== 'string') {
            throw new Error("script must be a non-empty string");
        }

        // Gated independently of executeScript. This method is public, so it is
        // directly reachable — and persisting a sys_trigger is a LARGER privilege than
        // running the script inline, because the job outlives the request that made it.
        this.assertScriptPermitted(script);

        // And `write` unconditionally, whatever the scan concluded about the script
        // body: creating the sys_trigger record IS a write, independent of what the
        // scheduled script goes on to do.
        const triggerDecision = checkRequirement({ verbs: ["write"], target: "instance" });
        if (!triggerDecision.allowed) {
            throw policyRefusal({
                ...triggerDecision,
                remediation:
                    `${triggerDecision.remediation ?? "Not permitted."} ` +
                    `Scheduling a script creates a sys_trigger record, which is a write.`,
            });
        }

        const triggerName = description || `ExtCore_Trigger_${Date.now()}`;

        // Calculate next_action as 1 second from now
        const now = new Date();
        now.setSeconds(now.getSeconds() + 1);
        const nextAction = this._formatDateForServiceNow(now);

        let finalScript = script;

        // If autoDelete, wrap the script in try/finally that deletes the trigger record
        if (autoDelete) {
            finalScript =
                `(function() {\n` +
                `    try {\n` +
                `        ${script}\n` +
                `    } finally {\n` +
                `        var gr = new GlideRecord('sys_trigger');\n` +
                `        gr.addQuery('name', '${triggerName.replace(/'/g, "\\'")}');\n` +
                `        gr.query();\n` +
                `        if (gr.next()) {\n` +
                `            gr.deleteRecord();\n` +
                `        }\n` +
                `    }\n` +
                `})();`;
        }

        this._logger.info(`Creating sys_trigger '${triggerName}' with next_action: ${nextAction}`);

        const body = {
            name: triggerName,
            trigger_type: '0',
            state: '0',
            script: finalScript,
            next_action: nextAction
        };

        const response: IHttpResponse<TriggerRecordResponse> = await this._tableAPI.post<TriggerRecordResponse>(
            'sys_trigger',
            {},
            body
        );

        if (response && (response.status === 200 || response.status === 201) && response.bodyObject?.result) {
            const record = response.bodyObject.result;
            this._logger.info(`Successfully created sys_trigger with sys_id: ${record.sys_id}`);

            return {
                success: true,
                triggerSysId: record.sys_id,
                triggerName: triggerName,
                nextAction: nextAction,
                autoDelete: autoDelete,
                message: `Trigger '${triggerName}' created successfully. Script will execute at ${nextAction}.`
            };
        }

        throw new Error(
            `Failed to create sys_trigger '${triggerName}'. Status: ${response?.status ?? 'unknown'}`
        );
    }

    /**
     * Execute a script using the best available method.
     * First tries the standard executeScript() (background script page). If that
     * fails and the script targets global, falls back to executeScriptViaTrigger().
     * A script for any other scope is never moved to sys_trigger, which has no scope
     * and would run it in global; its original error is rethrown instead. Nor is one that asked for a rollback context
     * or the sandbox, which sys_trigger has not, or one that was stopped, which may still be running.
     *
     * @param script The script to execute
     * @param scope Optional scope for the background script execution
     * @param options Passed to {@link executeScript}
     * @returns Either a BackgroundScriptExecutionResult or TriggerExecutionResult
     */
    public async executeScriptAuto(script: string, scope?: string, options: BackgroundScriptRunOptions = {}): Promise<BackgroundScriptExecutionResult | TriggerExecutionResult> {
        // BEFORE the try, deliberately. The catch below falls back to sys_trigger on
        // any failure, so a refusal raised inside executeScript would be swallowed and
        // the refused script would run anyway — later, on a schedule, silently.
        this.assertScriptPermitted(script);

        const targetScope = scope || this.scope;
        try {
            this._logger.info("Attempting script execution via background script page...");
            const result = await this.executeScript(script, targetScope, this.instance, options);
            return result;
        } catch (error) {
            // Second layer: even if the check above is ever refactored away, a refusal
            // must never be treated as "the page failed, try the other route".
            if (isPolicyRefusal(error)) {
                throw error;
            }
            // Nor is an unusable scope, nor a script that was stopped and may still be running.
            if (isScriptScopeError(error) || isScriptStoppedError(error) || options.signal?.aborted) {
                throw error;
            }
            if (options.recordForRollback || options.sandbox) {
                throw error;
            }
            // sys_trigger takes no scope, so it can only stand in for a script meant for
            // global. For any other scope — a page failure, or the instance answering
            // "not authorized" for a scope that passed the lookup — falling back would
            // run a script meant for one application in global instead.
            if (typeof targetScope !== "string" || targetScope.toLowerCase() !== "global") {
                throw error;
            }
            const err: Error = error as Error;
            this._logger.warn(`Background script execution failed: ${err.message}. Falling back to sys_trigger.`);
            const triggerResult = await this.executeScriptViaTrigger(script);
            return triggerResult;
        }
    }

    /**
     * Format a Date object into ServiceNow datetime format: YYYY-MM-DD HH:MM:SS
     */
    private _formatDateForServiceNow(date: Date): string {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const hours = String(date.getHours()).padStart(2, '0');
        const minutes = String(date.getMinutes()).padStart(2, '0');
        const seconds = String(date.getSeconds()).padStart(2, '0');
        return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
    }

    /**
     * Resolve a scope value to a sys_id for use with /sys.scripts.do.
     * ServiceNow's background script form expects a sys_id in the sys_scope field,
     * not a scope name, and only runs in Global or in an application developed on
     * the instance (sys_app). This method handles:
     * - 32-char hex strings: checked against sys_app and sent unchanged
     * - "global": the Global scope record itself, whose sys_id is literally "global".
     *   Nothing else identifies it reliably: every global-scoped application also has
     *   scope=global, and applications that now-sdk deploys into global can also carry
     *   source=global (seen on a PDI), so either query alone can return an application.
     * - Any other name: looked up in sys_app.
     * A sys_id or name that is not a sys_app (an installed store app, or nothing at
     * all) throws a ScriptScopeError explaining which.
     * Results are cached per executor instance to avoid repeated lookups.
     */
    private async _resolveScopeToSysId(scope: string): Promise<string> {
        if (this._scopeCache.has(scope)) {
            return this._scopeCache.get(scope);
        }

        // A sys_id is checked too, not trusted: /sys.scripts.do answers a store app's
        // sys_id with a bare "not authorized" and HTTP 200, which otherwise reads as a
        // run that printed nothing.
        if (/^[0-9a-fA-F]{32}$/.test(scope)) {
            this._logger.info(`Validating scope sys_id '${scope}'...`);
            const [app] = await this._lookupScope(scope, 'sys_app', {
                sysparm_query: `sys_id=${scope}`,
                sysparm_limit: 1,
                sysparm_fields: 'sys_id,scope,name'
            });
            if (app) {
                this._logger.info(`Scope sys_id '${scope}' is ${app.name} (${app.scope})`);
                this._scopeCache.set(scope, scope);
                return scope;
            }
            throw await this._explainUnrunnableScope(scope, 'sys_id');
        }

        // The name goes into an encoded query, so `^` or `=` would rewrite the query
        // itself — `x^ORscope=global` must not quietly resolve to something else.
        if (!/^[A-Za-z0-9_.-]+$/.test(scope)) {
            throw new ScriptScopeError({
                scope,
                reason: 'INVALID_SCOPE_NAME',
                problem: `'${scope}' is not a valid application scope name.`,
                remediation: `Pass "global", the scope of an application developed on this instance (e.g. "x_acme_myapp"), or a 32-character sys_id.`
            });
        }

        this._logger.info(`Resolving scope name '${scope}' to sys_id...`);

        // Case-insensitive on purpose: "Global" sent to sys_app would match the
        // global-scoped applications, because the instance compares case-insensitively.
        const isGlobal = scope.toLowerCase() === 'global';
        const table = isGlobal ? 'sys_scope' : 'sys_app';
        const results = await this._lookupScope(scope, table, {
            sysparm_query: isGlobal ? 'sys_id=global' : `scope=${scope}`,
            sysparm_limit: 1,
            sysparm_fields: 'sys_id,scope,name'
        });
        if (results.length > 0) {
            const sysId = results[0].sys_id;
            this._logger.info(`Resolved scope '${scope}' → sys_id '${sysId}' (${results[0].name})`);
            this._scopeCache.set(scope, sysId);
            return sysId;
        }

        if (isGlobal) {
            throw new ScriptScopeError({
                scope,
                reason: 'GLOBAL_NOT_FOUND',
                problem: `Could not find the Global scope record (sys_scope sys_id=global) on this instance.`,
                remediation: `Check that the authenticated user can read the sys_scope table.`
            });
        }

        throw await this._explainUnrunnableScope(scope);
    }

    /**
     * Builds the error for a scope name or sys_id that is not a sys_app, after finding
     * out what — if anything — it IS. "Not found" and "exists but is a store app" need
     * different advice, and only one extra lookup on the failure path tells them apart.
     */
    private async _explainUnrunnableScope(scope: string, by: 'scope' | 'sys_id' = 'scope'): Promise<ScriptScopeError> {
        const [match] = await this._lookupScope(scope, 'sys_scope', {
            // An App Customization leaves a second, inactive row with the same scope;
            // describe the live application, not that leftover.
            sysparm_query: `${by}=${scope}^ORDERBYDESCactive`,
            sysparm_limit: 1,
            sysparm_fields: 'sys_id,scope,name,sys_class_name,active'
        });
        if (!match) {
            return new ScriptScopeError({
                scope,
                reason: 'SCOPE_NOT_FOUND',
                problem: `No application with ${by} '${scope}' exists on this instance.`,
                remediation: by === 'sys_id'
                    ? `Check the sys_id. Scripts can run in "global" or in an application developed on this instance; ` +
                      `those applications are listed in the sys_app table.`
                    : `Check the spelling. Scripts can run in "global" or in an application developed on this instance; ` +
                      `the scopes of those applications are listed in the sys_app table.`
            });
        }

        const foundAs: ScriptScopeMatch = {
            sysId: match.sys_id,
            scope: match.scope,
            name: match.name,
            className: match.sys_class_name,
            active: String(match.active) === 'true'
        };
        const kind = foundAs.className === 'sys_store_app'
            ? 'an installed store/repository application (sys_store_app)'
            : `a ${foundAs.className || 'sys_scope'} record, not an application developed on this instance (sys_app)`;
        const subject = by === 'sys_id'
            ? `Scope sys_id '${scope}' (${foundAs.name}, scope '${foundAs.scope}')`
            : `Scope '${scope}' (${foundAs.name})`;
        return new ScriptScopeError({
            scope,
            reason: 'NOT_A_DEVELOPED_APP',
            foundAs,
            problem:
                `${subject} is ${kind}. Scripts - Background can only run in "global" ` +
                `or in an application developed on this instance (sys_app).`,
            remediation:
                `Run the script in "global" and call the application's API fully qualified ` +
                `(e.g. ${foundAs.scope || scope}.MyScriptInclude), or use an application developed on this instance.`
        });
    }

    /**
     * One Table API read for scope resolution. A plain HTTP failure becomes a
     * LOOKUP_FAILED ScriptScopeError naming the table, keeping the original text so
     * transient-failure detection on the message still works. Errors that already
     * identify themselves — a policy refusal, or anything with a `code` (session,
     * stale instance, network) — pass through untouched.
     */
    private async _lookupScope(scope: string, table: string, query: Record<string, string | number>): Promise<ScopeTableResult["result"]> {
        let response: IHttpResponse<ScopeTableResult>;
        try {
            response = await this._tableAPI.get<ScopeTableResult>(table, query);
        } catch (error) {
            if (isPolicyRefusal(error) || (error as { code?: unknown })?.code !== undefined) {
                throw error;
            }
            throw new ScriptScopeError({
                scope,
                reason: 'LOOKUP_FAILED',
                problem: `Could not look up scope '${scope}' in ${table}: ${(error as Error)?.message ?? String(error)}`,
                remediation: `Check that the authenticated user can read the ${table} table, then retry.`
            }, { cause: error });
        }

        if (response?.status === 200 && Array.isArray(response.bodyObject?.result)) {
            return response.bodyObject.result;
        }
        throw new ScriptScopeError({
            scope,
            reason: 'LOOKUP_FAILED',
            problem: `Could not look up scope '${scope}': the ${table} query returned HTTP ${response?.status ?? 'no response'}.`,
            remediation: `Check that the authenticated user can read the ${table} table, then retry.`
        });
    }

    /**
     * Strips closing tags for HTML void elements that fast-xml-parser cannot handle.
     * ServiceNow's /sys.scripts.do returns malformed HTML with closing tags for
     * void elements like </meta>, </link>, </br>, </hr>, </img>, etc.
     */
    private fixMalformedHTML(html: string): string {
        const voidElements = [
            "area", "base", "br", "col", "embed", "hr", "img", "input",
            "link", "meta", "param", "source", "track", "wbr"
        ];
        const pattern = new RegExp(`</(${voidElements.join("|")})\\s*>`, "gi");
        return html.replace(pattern, "");
    }

    private _parseBGScriptResult(parsedXMLObj: ScriptExecutionXMLResult) : CompositeScriptExecutionResult {
        this._logger.debug("_parseBGScriptResult enter", parsedXMLObj);

        const scriptResults:ScriptExecutionOutputLine[] = [];

        // Null-safe navigation — PRE or #text may be absent when script produces no output.
        // fast-xml-parser stores text in #text when the element has attributes (e.g. <PRE class="outputtext">),
        // but stores it directly as a string when the element has no attributes (e.g. <PRE>).
        // On a run recorded for rollback the page opens a <div> for its table of affected records and never closes it, so
        // the output is inside that div.
        const body = parsedXMLObj?.HTML?.BODY;
        const pre = body?.PRE ?? (typeof body?.div === "object" ? body.div?.PRE : undefined);
        const result:string | undefined = (typeof pre === "string" ? pre : pre?.["#text"]) as string | undefined;

        if (isNil(result) || result.trim().length === 0) {
            return { rawResult: "", consoleResult: [], scriptResults: [] } as CompositeScriptExecutionResult;
        }

        const spl:string[] = result.split("\n");
        spl.forEach((line: string, index:number) => {
            if(isNil(line) )
                spl[index] = null;
            else{
                line = line.trim();
                //If the output does not have a "*** Script: " before it, then it is system output
                if(line.indexOf("*** Script: ") == -1){

                    scriptResults.push(new ScriptExecutionOutputLine(line).asSystemLine());
                //If the output does have a  "*** Script: " prefixing it, it is output from this script or a script being called
                }else if(line.indexOf("*** Script: ") !== -1){
                    line = line.replace("*** Script: ", "");
                    if(line.indexOf("[DEBUG]") !== -1){
                        scriptResults.push(new ScriptExecutionOutputLine(line).asDebugLine());
                    }else{
                        scriptResults.push(new ScriptExecutionOutputLine(line).asScriptLine());
                    }
                }
                //Keep the original array intact in order to preserve the order with system outputs.
                spl[index] = line;
            }

        });

        const filteredSpl = spl.filter(line => line !== null);

        return {rawResult: result, consoleResult: filteredSpl, scriptResults:scriptResults} as CompositeScriptExecutionResult;
    }
    private _parseAffectedRecords(parsedXMLObj: ScriptExecutionXMLResult): string {
        const div = parsedXMLObj?.HTML?.BODY?.div;
        if (!div || typeof div !== "object") return div as string;
        // The declared type is string, but callers have always been handed the parsed table; only the output is taken out.
        const affected: Record<string, unknown> = { ...div };
        delete affected["PRE"];
        delete affected["HR"];
        return affected as unknown as string;
    }
}

interface ScriptExecutionXMLResult{
    HTML?: {
        BODY?: {
            PRE?: string | {
                "#text"?: string;
            };
            div?: string | { PRE?: string | { "#text"?: string } };
        };
    };
}

export type CompositeScriptExecutionResult = {
    consoleResult: string[];
    rawResult: string;
    scriptResults:ScriptExecutionOutputLine[];
}

export type BackgroundScriptExecutionResult = {
    raw: string;
    result: string;
    affectedRecords: string;
    consoleResult: string[];
    rawResult:string;
    scriptResults:ScriptExecutionOutputLine[];
    /**
     * The output, one entry per line, as plain text. Prefer it to `consoleResult` and `scriptResults`, which hold the page's
     * own text: the lines of a run joined by `<BR/>`, HTML entities encoded.
     */
    output: string[];
    /** sys_id of the `sys_script_execution_history` row the page links to, null when it links none. */
    executionHistoryId: string | null;
    /** Whether a rollback context was asked for. Whether one was recorded is on the history row. */
    rollbackRequested: boolean;
    /** The platform's own error line when the script failed or did not compile, else null. */
    platformError: string | null;
    /** The platform ended the script (a quota or a cancel). What it wrote before that stays. */
    cancelledByPlatform: boolean;
};

/** Options of {@link BackgroundScriptExecutor.executeScript}. */
export interface BackgroundScriptRunOptions {
    /** Tick "Record for rollback", so `ScriptRollbackManager` can undo the run. Default false. */
    recordForRollback?: boolean;
    /** Run under the managed transaction quota. Default false. */
    quotaManagedTransaction?: boolean;
    /** Run in the sandbox: one expression, no writes. Default false. */
    sandbox?: boolean;
    /** Run as a scriptlet. Default false. */
    scriptlet?: boolean;
    /** Stop waiting after this many milliseconds (1000 to 14400000) and cancel the script on the instance. */
    timeoutMs?: number;
    /** Stop waiting when aborted, and cancel the script on the instance. */
    signal?: AbortSignal;
    /** After a cancel, how long to wait for the script's own request to end, to know whether it did. Default 15000. */
    cancelWaitMs?: number;
}

export class ScriptExecutionOutputLine{
    private _line:string;
    private _isDebug:boolean = false;
    private _isSystem:boolean = false;
    private _isScript:boolean = false;

    public constructor(line:string){
        this._line = line;
    }

    public get line():string{
        return this._line;
    }

    public set line(val:string){
        this._line = val;
    }

    public asDebugLine(isDebugLine:boolean = true):ScriptExecutionOutputLine{
        this._isDebug = isDebugLine;

        return this;
    }

    public asSystemLine(isSystemLine:boolean = true):ScriptExecutionOutputLine{
        this._isSystem = isSystemLine;

        return this;
    }

    public asScriptLine(isScriptLine:boolean = true):ScriptExecutionOutputLine{
        this._isScript = isScriptLine;

        return this;
    }
}

// export type ScriptExecutionOutputLine = {
//     line:string;
//     isDebug:boolean;
//     isSystem:boolean;
//     isScript:boolean;
// };

export interface BackgroundScriptExecutorOptions {
    instance?: ServiceNowInstance;
    scope?: string;
}

export interface TriggerExecutionResult {
    success: boolean;
    triggerSysId: string;
    triggerName: string;
    nextAction: string;
    autoDelete: boolean;
    message: string;
}

interface TriggerRecord {
    sys_id: string;
    name: string;
    trigger_type: string;
    state: string;
    script: string;
    next_action: string;
    [key: string]: unknown;
}

interface TriggerRecordResponse {
    result: TriggerRecord;
}

interface ScopeTableResult {
    result: Array<{ sys_id: string; scope: string; name: string; sys_class_name?: string; active?: string | boolean }>;
}
