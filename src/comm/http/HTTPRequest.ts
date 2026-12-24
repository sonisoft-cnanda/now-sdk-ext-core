/* eslint-disable @typescript-eslint/no-redundant-type-constituents */
/* eslint-disable @typescript-eslint/no-explicit-any */


import { Requirement } from "../../policy/PolicyTypes";

export interface HTTPRequest {
    path:string;
    headers:object | null;
    body:any | null;
    query:object | null;
    method?:string | null;

    fields?:object | null;

    json?:object | null;

    /** Keep successful HTML/XML responses as text without attempting JSON parsing. */
    responseFormat?: "json" | "text";

    /** Opt in to returning redirects to the caller. Defaults to fetch's follow behavior. */
    redirect?: "follow" | "manual";

    /** Exclude payloads, query values and raw errors from request diagnostics. */
    sensitive?: boolean;

    /** HTTP error statuses the caller expects and handles: logged at debug instead of error. They are thrown all the same. */
    expectedStatuses?: readonly number[];

    /**
     * What permission this request needs, when the HTTP verb would get it wrong.
     *
     * Leave unset almost always: GET is assumed to read, everything else to write, and
     * that is right for all but two call sites in this library — `SyslogReader` POSTs
     * to read, and `ATFTestExecutor` POSTs to run tests. Set it there.
     *
     * This can correct a wrong default but can never lower a floor rule; see
     * `policy/internal/Classify.ts`.
     */
    requires?:Requirement;

}
