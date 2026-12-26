
import { HTTPRequest } from './HTTPRequest';
import { IHttpResponse } from './IHttpResponse';
import { HttpResponse } from './HttpResponse';
import { IRequestHandler } from './IRequestHandler';
import { Cookie } from 'tough-cookie';
import { ICookieStore } from './ICookieStore';
import { IAuthenticationHandler } from '../../auth/IAuthenticationHandler';
import { Logger } from '../../util/Logger';
import { makeRequest } from "@servicenow/sdk-cli-core/dist/http/index.js";
import { DOMParser } from '@xmldom/xmldom';
import { IServiceNowInstance } from '../../sn/IServiceNowInstance';
import { StaleInstanceError } from '../../exception/StaleInstanceError';
import { stripSecretsFromError, redactValue } from '../../util/redact';
import { checkRequirement } from '../../policy/Policy';
import { isPolicyRefusal, policyRefusal } from '../../policy/PolicyRefusal';
import { classify } from '../../policy/internal/Classify';
import { SessionAuthError } from '../../auth/SessionAuthError';

//axios.defaults.withCredentials = true;

export class RequestHandler implements IRequestHandler{
   
    _logger:Logger = new Logger("RequestHandler");
    //_defaultHeaders:RawAxiosRequestHeaders;
    //httpClient:AxiosInstance;
    _cookies: Cookie[];

    _cookieStore:ICookieStore;
    _authHandler:IAuthenticationHandler;

    _session: any;

    /** Identity of the instance this handler serves. Set once, at construction. */
    private _boundInstanceId: number | undefined;
    private _impersonating = false;

    /** Identity of the instance the current `_session` was minted for. Written with the session. */
    private _sessionInstanceId: number | undefined;

    /**
     * The Singleton's constructor should always be private to prevent direct
     * construction calls with the `new` operator.
     */
    public constructor(authHandler:IAuthenticationHandler) {
        //this._defaultHeaders = {} as RawAxiosRequestHeaders;
       this._authHandler = authHandler;
        
        //Need to get the config from the extension info
        //baseURL should be instance URL that was added to settings
        //todo: Updated with settings config
        // this.httpClient = axios.create({
        //     withCredentials: true,
        //     baseURL: ExtensionConfiguration.instance.getServiceNowInstanceURL(),
        //   });

        // this.httpClient.defaults.maxRedirects = 0;
         
     }



    public setSession(session: any, instance?: IServiceNowInstance){
        const previous = this._sessionInstanceId;
        this._session = session;
        // Deliberately reset to undefined when no instance is supplied: the session
        // changed and we no longer know whose it is, so the guard must go permissive
        // rather than keep asserting against the previous owner's id.
        this._sessionInstanceId = instance?.getInstanceId?.();

        // Going from known to unknown silently disables the cross-instance guard for
        // this handler. `instance` is optional and easy to forget, so say so out loud
        // rather than only at debug level from inside the assertion.
        if (previous !== undefined && this._sessionInstanceId === undefined) {
            this._logger.warn(
                "Session replaced without an owning instance; the cross-instance guard is now inactive for this handler.",
                { previousSessionInstanceId: previous },
            );
        }
    }

    public bindInstance(instance: IServiceNowInstance){
        this._boundInstanceId = instance?.getInstanceId?.();
        this._impersonating = Boolean((instance as { impersonate?: string } | undefined)?.impersonate);
    }

    /**
     * Refuses to build a request whose session belongs to a different instance.
     *
     * Placed immediately before `this._session` is read into the outgoing config,
     * because that is the one point every request passes through — both the
     * SessionManager-managed handlers and the ~21 managers that construct their own
     * ServiceNowRequest and never touch SessionManager at all.
     *
     * Permissive when either side is unknown. A handler built without an instance
     * (ATFTestExecutor does this, then immediately replaces it) or a session set by
     * a caller that predates the second parameter would otherwise start throwing on
     * a path that was never actually unsafe.
     */
    /**
     * Prepares a caught value for rethrowing.
     *
     * The original error is preserved rather than wrapped: `new Error(ex)` stringified
     * the cause, discarded the stack, and flattened typed errors so `instanceof` failed
     * at every call site — which would make StaleInstanceError unidentifiable. Secrets
     * are stripped first, because the consumer's logger has no redaction format of its
     * own.
     */
    private toThrowable(ex: unknown, request?: HTTPRequest): Error {
        if (request?.sensitive && !isPolicyRefusal(ex) && !(ex instanceof SessionAuthError) && !(ex instanceof StaleInstanceError)) {
            // The HTTP status carries no payload, and a caller needs it to tell "not found" from
            // "not permitted"; everything else about the failure is dropped.
            const status = ex instanceof Error ? /\bstatus (\d{3})\b/i.exec(ex.message)?.[1] : undefined;
            return new Error(`Sensitive request failed${status ? ` with status ${status}` : ""}; no payload diagnostics retained`);
        }
        if (ex instanceof Error) {
            return stripSecretsFromError(ex);
        }

        // A thrown non-Error still has to be described, and String() on an object
        // yields "[object Object]" — useless in a log. Redact before serializing,
        // since a thrown plain object can carry credentials just as easily.
        if (typeof ex === "string") {
            return new Error(ex);
        }
        // `Object.prototype.toString.call` is typed as returning `any`; the cast keeps
        // the type-checked lint rules satisfied without loosening anything real.
        const fallback = Object.prototype.toString.call(ex) as string;
        let described: string;
        try {
            described = JSON.stringify(redactValue(ex)) ?? fallback;
        } catch {
            // Cycles and throwing getters are already handled inside redactValue, but
            // a hostile toJSON can still break stringify.
            described = fallback;
        }
        return new Error(described);
    }

    /**
     * Refuses the request when policy does not permit what it would do.
     *
     * No-op until an application installs a policy, so embedding this library is
     * unaffected. The `nex` CLI and the MCP server install a deny-by-default policy at
     * startup, because those are the surfaces an agent drives.
     *
     * Allowed mutations are logged at info with the deciding layer. That log is the
     * only thing that surfaces a missing floor rule — a mutating endpoint nobody
     * classified shows up as a write that was permitted for the wrong reason — and it
     * is what answers "why was this refused" when someone asks.
     */
    private assertPermitted(request: HTTPRequest): void {
        const requirement = classify(request);
        if (requirement.verbs.length === 0) {
            return;
        }

        if (this._impersonating) {
            // Whatever the policy allows: a change made as another user would be recorded as theirs.
            throw policyRefusal({ allowed: false, verbs: requirement.verbs, decidingLayer: "impersonation", remediation: "This session impersonates another user and is read-only: it can neither change anything nor run a script." });
        }

        const decision = checkRequirement(requirement);
        const path = typeof request.path === "string" ? request.path.split("?")[0] : "(unknown)";

        if (!decision.allowed) {
            // At info: recorded in a log file, not written to stderr. A refusal is a decision the caller asked
            // for and is told about by the error thrown below; a second line ahead of that error is noise, and
            // under --json it was the only thing on stderr.
            this._logger.info("Refused by policy", {
                path,
                method: request.method ?? "get",
                verbs: decision.verbs,
                decidingLayer: decision.decidingLayer,
                floor: requirement.reasons,
            });
            throw policyRefusal(decision);
        }

        if (decision.decidingLayer !== "no-policy") {
            this._logger.info("Permitted by policy", {
                path,
                method: request.method ?? "get",
                verbs: decision.verbs,
                grantedBy: decision.decidingLayer,
                floor: requirement.reasons,
            });
        }
    }

    private assertSessionMatchesBoundInstance(): void {
        const bound = this._boundInstanceId;
        const forSession = this._sessionInstanceId;

        if (bound === undefined || forSession === undefined) {
            this._logger.debug("Instance binding not asserted; identity unknown on one side.", {
                boundInstanceId: bound,
                sessionInstanceId: forSession,
            });
            return;
        }

        if (bound !== forSession) {
            throw new StaleInstanceError(
                `Refusing to send a request for instance #${bound} using a session minted for instance #${forSession}.`,
                "The connection was replaced while this request was in flight. Retry the operation; " +
                    "a fresh session will be established for the correct instance.",
            );
        }
    }

    // public async request(config:AxiosRequestConfig):Promise<AxiosResponse<any,any>>{

    //     for(var prop in this._defaultHeaders){
    //         if(typeof this._defaultHeaders[prop] !='undefined' && this._defaultHeaders[prop])
    //             config.headers[prop] = this._defaultHeaders[prop];
    //     }
    //     config.headers["Cookie"] = await this.getCookieString();
    //     return this.httpClient.request(config);
    // }


    isValidXmlString(xmlString) {
        try {
          const parser = new DOMParser();
          const xmlDoc = parser.parseFromString(xmlString, "application/xml");
      
          // Check for parsing errors
          const parserError = xmlDoc.getElementsByTagName("parsererror");
          if (parserError.length > 0) {
            // XML is not well-formed, contains parsing errors
            return false;
          }
      
          // If no parsererror element is found, the XML is well-formed
          return true;
        } catch (e) {
          // An unexpected error occurred during parsing
          return false;
        }
      }

    private async doRequest<T>(request: HTTPRequest, retried = false): Promise<HttpResponse<T>> {
        let response:HttpResponse<T> = null;
       const {config} = await this.getRequestConfig(request);
       this._logger.debug("Retrieved Configuration", this.diagnostic(request, {config:config}));
       //const { auth, path, params, fields, json, headers: baseHeaders, ...rest } = opts;
        // let opts = {
        //     auth: this._session,
        //     path: url,
        //     rest: { method: request.method }
        // }
        
        const resp = await makeRequest(config);
        if (resp.status === 401 && this._authHandler.ensureSession) {
            this._authHandler.rejectTransport?.((config as {auth: unknown}).auth);
            const requirement = classify(request);
            const stateful = /\/(?:impersonate|debugger|scripttracer)(?:\/|$)/.test(request.path);
            await resp.body?.cancel();
            if (!retried && !stateful && requirement.verbs.length === 0 && requirement.target === 'instance') {
                if (this._authHandler.ensureTransport) await this._authHandler.ensureTransport(true);
                else await this._authHandler.ensureSession(true);
                return this.doRequest<T>(request, true);
            }
            throw new SessionAuthError('NEX_SESSION_EXPIRED', 'Session authentication failed. Renew at a safe boundary; this operation was not replayed.');
        }
        if (resp.ok && /\/(?:impersonate|debugger|scripttracer)(?:\/|$)/.test(request.path)) {
            this._authHandler.pinSession?.();
        }
        let responseBodyString: string | null = null;
        if (!resp.ok && !(request.redirect === "manual" && resp.status >= 300 && resp.status < 400)) {
           
            try {
                responseBodyString = await resp.text();
            } catch (e) {
                responseBodyString = null;
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                this._logger.error("Error parsing response body.", this.diagnostic(request, {error:e}, resp.status));
            }
            // At info: the error thrown below carries the status and the body, and the caller reports it. At
            // error these two lines, and a third from logFailure, went to stderr ahead of every failed write,
            // each with the request and the response in it. Seen on a real instance for a business rule's refusal.
            // A status the caller said to expect is not even that: debug.
            const level = request.expectedStatuses?.includes(resp.status) ? "debug" : "info";
            this._logger[level]("Error during request.", this.diagnostic(request, { error: resp, request: request }, resp.status));
            this._logger[level]("Response Details:", this.diagnostic(request, { body: responseBodyString, status: resp.status }, resp.status));
            if (request.sensitive) throw new Error(`Request failed with status ${resp.status}`);
            throw new Error("Error during request. Status: " + resp.status + " Body: " + (responseBodyString !== null ? responseBodyString : "[no response body]"));
        }else{
            try{
                responseBodyString = await resp.text();
            }catch(e){
                responseBodyString = null;
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                this._logger.error("Error parsing response body.", this.diagnostic(request, {error:e}, resp.status));
            }
        }
        // let responseBodyReader = resp.body.getReader();
        // let responseBody = await responseBodyReader.read();
       
      
       

        if(responseBodyString){

            //const xml = await ( parseXml)(responseBodyString);
            //const answer = xml['xml']['@_answer'];

            let data = null;
            if (request.responseFormat === "text") {
                data = responseBodyString;
            } else {
                try{
                    data = JSON.parse(responseBodyString);
                }catch{
                    // HTML and XML are valid responses for legacy ServiceNow endpoints.
                    // Their bodies can contain live session material, so never log them.
                    data = responseBodyString;
                }
            }
            response = new HttpResponse<T>(data);
            response.data = data;
            response.body = responseBodyString;
        }else{
            response = new HttpResponse<T>(null);
           
        }
       
        response.status = resp.status;
        response.statusText = resp.statusText;
        response.headers = {};
        response.cookies = [];
        resp.headers.forEach((value, key) => {
            if(key === "set-cookie"){
                response.cookies.push(value);
            }else{
                response.headers[key] = value;
            }
        });
        //response.headers = resp.headers;


        return response;
    }


    public async post<T>(request: HTTPRequest) : Promise<IHttpResponse<T>> {
        request.method = "POST";
        // let {config} = await this.getRequestConfig(request);
        // this._logger.debug("Retrieved Configuration", {config:config, url:url});
        const response:IHttpResponse<T> = null;
       try{
        const response = await this.doRequest<T>(request);
         this._logger.debug("Http SN POST Response Received", this.diagnostic(request, response, response.status));
         
        try{
            if(!((response.data) instanceof String) ){
                const rpObj: T | null = response.data;
                response.bodyObject = response.data;
            }
        }catch(ex){
            this._logger.error("Error setting response.bodyObject.", this.diagnostic(request, {error:ex, response: response, request: request}));
        }
        
        return response;
       }catch(ex){

        this.logFailure("POST", request, ex, response);
        throw this.toThrowable(ex, request);
       }
    }

    public async put<T>(request: HTTPRequest) : Promise<IHttpResponse<T>> {
        request.method = "PUT";
        const response:IHttpResponse<T> = null;
        try{
         const response = await this.doRequest<T>(request);
            this._logger.debug("Http PUT Response Received", this.diagnostic(request, response, response.status));
            try{
                if(!((response.data) instanceof String) ){
                    const rpObj: T | null = response.data;
                    response.bodyObject = response.data;
                }
            }catch(ex){
                //console.log(ex);
            }
            
            return response;
       }catch(ex){
        this.logFailure("PUT", request, ex, response);
        throw this.toThrowable(ex, request);
       }
    }

    public async patch<T>(request: HTTPRequest) : Promise<IHttpResponse<T>> {
        request.method = "PATCH";
        try {
            const response = await this.doRequest<T>(request);
            this._logger.debug("Http PATCH Response Received", this.diagnostic(request, response, response.status));
            response.bodyObject = response.data;
            return response;
        } catch (ex) {
            this.logFailure("PATCH", request, ex, null);
            throw this.toThrowable(ex, request);
        }
    }

    public async get<T>(request: HTTPRequest) : Promise<IHttpResponse<T>> {
        request.method = "GET";
        const response:IHttpResponse<T> = null;
        try{
         const response = await this.doRequest<T>(request);
          this._logger.debug("Http SN GET Response Received", this.diagnostic(request, response, response.status));

        try{
            if(!((response.data) instanceof String) ){
                const rpObj: T | null = response.data;
                response.bodyObject = response.data;
            }
        }catch(ex){
            this._logger.error("Error setting response.bodyObject.", this.diagnostic(request, {error:ex, response: response, request: request}));
        }

        return response;
       }catch(ex){
            this.logFailure("GET", request, ex, response);
            throw this.toThrowable(ex, request);
       }
    }

    public async delete<T>(request: HTTPRequest) : Promise<IHttpResponse<T>> {
        request.method = "DELETE";
        const response:IHttpResponse<T> = null;
        try{
         const response = await this.doRequest<T>(request);

        try{
            if(!((response.data) instanceof String) ){
                const rpObj: T | null = response.data;
                response.bodyObject = response.data;            }
        }catch(ex){
            this._logger.error("Error setting response.bodyObject.", this.diagnostic(request, {error:ex, response: response, request: request}));
        }

        return response;
       }catch(ex){
            this.logFailure("DELETE", request, ex, response);
            throw this.toThrowable(ex, request);
       }
    }

    private async getRequestConfig(request: HTTPRequest):Promise<{ config: any }>{

        // Before the session is bound into the request. makeRequest derives the
        // destination host from auth.instanceUrl, so a mismatch here does not send a
        // bad cookie to the right host — it sends a valid session to the wrong one.
        this.assertSessionMatchesBoundInstance();

        // Same reasoning, same place: this is the one point every request passes
        // through — both SessionManager-managed handlers and the ~21 managers that
        // construct their own ServiceNowRequest. A second chokepoint elsewhere would
        // only be a second thing to keep in sync.
        this.assertPermitted(request);
        if (this._authHandler.ensureTransport) await this._authHandler.ensureTransport();
        else await this._authHandler.ensureSession?.();
        this.assertSessionMatchesBoundInstance();

        const config = {
            auth: this._session,
        } as any;

        if(request.body){
            config.body = request.body;
        }

        if(request.fields){
            config.fields = request.fields;
        }

        if(request.json){
            config.json = request.json;
        }

        config.params = request.query;
        config.headers = request.headers;

        config.path = request.path;
        config.method = request.method;
        if (request.redirect) (config as { redirect?: HTTPRequest["redirect"] }).redirect = request.redirect;

        const transport = this._session as { type?: string; instanceUrl?: string } | undefined;
        if (transport?.type === 'oauth') {
            const target = new URL(request.path, transport.instanceUrl);
            if (target.origin !== transport.instanceUrl || !target.pathname.startsWith('/api/') ||
                target.username || target.password || /\/(?:impersonate|debugger|scripttracer)(?:\/|$)/i.test(target.pathname)) {
                throw new SessionAuthError('NEX_AUTH_INVALID', 'Machine credentials require a same-instance REST API path without user session operations.');
            }
            // Do not follow redirects with a machine identity.
            (config as { redirect: string }).redirect = 'error';
        }
        return {config: config};
    }

    /**
     * Log a failed request. A policy refusal is left out: assertPermitted already logged it, with
     * the path, as a warning, and nothing was sent. Logging the request here as well would write its
     * whole payload (a flow definition and its inputs, a script) at error level for a request that
     * never left the process.
     */
    private logFailure(verb: string, request: HTTPRequest, ex: unknown, response: unknown): void {
        if (isPolicyRefusal(ex)) return;
        // An HTTP status the instance answered with is thrown to the caller with its body, and was logged above:
        // it stays in the log file, at debug when the caller said to expect it. Anything else (the network, a
        // parse failure) is unexpected and is an error.
        const message = ex instanceof Error ? ex.message : "";
        const expected = request.expectedStatuses?.includes(Number(/\bstatus:? (\d{3})\b/i.exec(message)?.[1]));
        const answered = /^(?:Error during request\. Status: |Request failed with status )\d{3}/.test(message);
        this._logger[expected ? "debug" : answered ? "info" : "error"](`Error during ${verb} request.`, this.diagnostic(request, { error: ex, response, request }));
    }

    private diagnostic(request: HTTPRequest, legacy: unknown, status?: number): unknown {
        return request.sensitive
            ? { method: request.method, path: request.path.split("?")[0], status }
            : legacy;
    }

    private getQueryString(queryObj:object):string{

        const params = new URLSearchParams();
      
      
        for(const prop in queryObj){
            params.set(prop, queryObj[prop]);
        }

        return params.toString();;
    }


  

}
