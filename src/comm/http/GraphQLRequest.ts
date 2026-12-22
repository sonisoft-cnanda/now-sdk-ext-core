import { GRAPHQL_API_PATH } from "../../constants/ServiceNow";
import { READ_ONLY, Requirement } from "../../policy/PolicyTypes";
import { IServiceNowInstance } from "../../sn/IServiceNowInstance";
import { ServiceNowInstance } from "../../sn/ServiceNowInstance";
import { isReadOnlyGraphQLDocument } from "../../util/GraphQLDocument";
import { Logger } from "../../util/Logger";
import { HTTPRequest } from "./HTTPRequest";
import { IHttpResponse } from "./IHttpResponse";
import { SessionManager } from "./SessionManager";

/** One entry of a GraphQL `errors` array. ServiceNow adds `errorType`, `locations` and `path`. */
export interface GraphQLError {
    message?: string;
    code?: string;
    [key: string]: unknown;
}

/** The body `/api/now/graphql` returns. `data` and `errors` can both be present on HTTP 200. */
export interface GraphQLResponse<T> {
    data?: T;
    errors?: GraphQLError[];
    result?: { errors?: GraphQLError[]; errorMessage?: string };
}

/** Options for `GraphQLRequest.query`. */
export interface GraphQLQueryOptions {
    /** Label for the debug log line, e.g. `"safeEdit read"`. The document itself is never logged. */
    label?: string;
    /** Mark the request sensitive, so a failure logs only method and path, not the payload. */
    sensitive?: boolean;
}

/** Options for `GraphQLRequest.mutate`. */
export interface GraphQLMutateOptions extends GraphQLQueryOptions {
    /**
     * Permission the mutation needs, when write alone is not enough (for example a mutation
     * that publishes or runs something and needs execute). Leave unset for plain writes: the
     * gate's default for a POST is write, and its GraphQL floor rule adds write to any
     * mutation whatever is declared here, so this can raise the requirement but never lower it.
     */
    requires?: Requirement;
}

/**
 * Thrown by `assertGraphQLSuccess` when a GraphQL response carries errors.
 *
 * ServiceNow reports most GraphQL failures as HTTP 200 with an `errors` array, often with a
 * null `data` branch beside it: a missing Flow Designer edit lock arrives as
 * `DataFetchingException` "... does not have safe edit record for flow with ID ...". Match on
 * `messages` (or `errors`) to react to a specific failure; `message` is
 * `` `${operation} failed: ${messages.join("; ")}` ``.
 */
export class GraphQLRequestError extends Error {
    /** The operation label passed to `assertGraphQLSuccess`. */
    public readonly operation: string;
    /** The raw error entries found in the response (empty when only `result.errorMessage` was set). */
    public readonly errors: GraphQLError[];
    /** One text per error: its `message`, else its `code`, else `GraphQL error`; plus `result.errorMessage`. */
    public readonly messages: string[];

    public constructor(operation: string, errors: GraphQLError[], messages: string[]) {
        super(`${operation} failed: ${messages.join("; ")}`);
        this.name = "GraphQLRequestError";
        this.operation = operation;
        this.errors = errors;
        this.messages = messages;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A response body as an object: parsed when the transport left it as JSON text. */
function asBody(response: unknown): unknown {
    if (typeof response === "string") {
        try {
            return JSON.parse(response) as unknown;
        } catch {
            return response;
        }
    }
    return response;
}

function errorText(error: unknown): string {
    if (isRecord(error)) {
        // Precedence: message, else code, else a fixed text.
        const text: unknown = error["message"] || error["code"];
        if (!text) return "GraphQL error";
        return typeof text === "string" ? text : JSON.stringify(text);
    }
    if (typeof error === "string" && error) return error;
    return "GraphQL error";
}

/**
 * The GraphQL errors in a response body: the arrays at `errors`, `data.errors` and
 * `result.errors`, concatenated in that order. `[]` when there are none.
 *
 * Sends nothing. Accepts the body as an object or as JSON text. The HTTP status is not
 * consulted, because ServiceNow returns validation and data-fetching failures with 200.
 */
export function graphQLErrors(response: unknown): GraphQLError[] {
    const body = asBody(response);
    if (!isRecord(body)) {
        return [];
    }
    const found: GraphQLError[] = [];
    const add = (candidate: unknown): void => {
        if (Array.isArray(candidate)) {
            for (const entry of candidate as unknown[]) {
                found.push(isRecord(entry) ? entry : { message: errorText(entry) });
            }
        }
    };
    add(body["errors"]);
    const data = body["data"];
    if (isRecord(data)) add(data["errors"]);
    const result = body["result"];
    if (isRecord(result)) add(result["errors"]);
    return found;
}

/**
 * Throws a `GraphQLRequestError` when the response carries any GraphQL error or a
 * `result.errorMessage`; returns otherwise.
 *
 * Sends nothing. The message is `` `${operation} failed: ${messages}` `` with the error
 * texts joined by `"; "`. Call it on every response: a 200 does not mean the write happened.
 */
export function assertGraphQLSuccess(response: unknown, operation: string): void {
    const body = asBody(response);
    const errors = graphQLErrors(body);
    const messages = errors.map((error) => errorText(error));
    if (isRecord(body) && isRecord(body["result"])) {
        const errorMessage = body["result"]["errorMessage"];
        if (errorMessage) {
            messages.push(typeof errorMessage === "string" ? errorMessage : JSON.stringify(errorMessage));
        }
    }
    if (messages.length > 0) {
        throw new GraphQLRequestError(operation, errors, messages);
    }
}

/**
 * Sends GraphQL documents to the instance's `/api/now/graphql` endpoint, which Flow
 * Designer uses to save flows and manage its edit lock.
 *
 * Every request is `POST /api/now/graphql` with `Content-Type` and `Accept` of
 * `application/json` and the JSON body `{ query: document, variables: variables ?? {} }`,
 * through the instance's shared session (`SessionManager`). The returned response's
 * `bodyObject` holds the parsed GraphQL body. Neither method checks it for errors: call
 * `assertGraphQLSuccess`, since failures arrive with HTTP 200.
 *
 * The document is never logged; the debug line carries only the label and byte length.
 */
export class GraphQLRequest {

    private _headers: object = {
        "Content-Type": "application/json",
        "Accept": "application/json",
    };

    private _logger: Logger = new Logger("GraphQLRequest");

    private _snInstance: IServiceNowInstance;
    public get snInstance(): IServiceNowInstance {
        return this._snInstance;
    }
    public set snInstance(value: IServiceNowInstance) {
        this._snInstance = value;
    }

    public constructor(instance: IServiceNowInstance) {
        this.snInstance = instance;
    }

    /**
     * Send a read-only document. Declares `READ_ONLY`, so it passes a read-only policy.
     *
     * Throws before sending anything when the document is not provably read-only (it
     * contains a `mutation` or `subscription` operation, is unbalanced, or has no selection
     * set); use `mutate` for those.
     */
    public async query<T>(
        document: string,
        variables?: Record<string, unknown>,
        options?: GraphQLQueryOptions,
    ): Promise<IHttpResponse<GraphQLResponse<T>>> {
        if (!isReadOnlyGraphQLDocument(document)) {
            throw new Error(
                "GraphQLRequest.query only sends a document that is provably read-only " +
                "(no mutation or subscription operation, balanced braces); use mutate() for this document",
            );
        }
        return await this._send<T>(document, variables, options?.label ?? "graphql query", options?.sensitive, READ_ONLY);
    }

    /**
     * Send a mutation. Leaves `requires` unset unless `options.requires` is given, so the
     * gate's default for a POST (write) applies; the GraphQL floor rule requires write for
     * the mutation in any case.
     */
    public async mutate<T>(
        document: string,
        variables?: Record<string, unknown>,
        options?: GraphQLMutateOptions,
    ): Promise<IHttpResponse<GraphQLResponse<T>>> {
        return await this._send<T>(document, variables, options?.label ?? "graphql mutation", options?.sensitive, options?.requires);
    }

    private async _send<T>(
        document: string,
        variables: Record<string, unknown> | undefined,
        label: string,
        sensitive: boolean | undefined,
        requires: Requirement | undefined,
    ): Promise<IHttpResponse<GraphQLResponse<T>>> {
        const json = { query: document, variables: variables ?? {} };
        this._logger.debug(`Sending GraphQL ${label}`, {
            operation: label,
            bytes: Buffer.byteLength(typeof document === "string" ? document : "", "utf8"),
        });

        const request: HTTPRequest = {
            path: GRAPHQL_API_PATH,
            method: "post",
            headers: this._headers,
            query: null,
            body: null,
            json,
        };
        if (requires) request.requires = requires;
        if (sensitive) request.sensitive = true;

        const req = SessionManager.getInstance().getRequest(this.snInstance as ServiceNowInstance);
        const response = await req.executeRequest<GraphQLResponse<T>>(request);
        if (response) {
            const raw: unknown = response.bodyObject ?? response.data;
            response.bodyObject = asBody(raw);
        }
        return response;
    }
}
