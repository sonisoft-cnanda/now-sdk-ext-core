/**
 * GraphQLRequest: what it sends to /api/now/graphql, what it declares to the permission
 * gate, and how GraphQL errors (which ServiceNow returns with HTTP 200) are extracted.
 * Response fixtures are trimmed from the Phase 0 spike's wire capture (dev528548).
 */

import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import {
    GraphQLRequest,
    GraphQLRequestError,
    assertGraphQLSuccess,
    graphQLErrors,
} from "../../../../src/comm/http/GraphQLRequest";
import { IHttpResponse } from "../../../../src/comm/http/IHttpResponse";
import { MockAuthenticationHandler } from "../../__mocks__/servicenow-sdk-mocks";
import { AuthenticationHandlerFactory } from "../../../../src/auth/AuthenticationHandlerFactory";
import { RequestHandlerFactory } from "../../../../src/comm/http/RequestHandlerFactory";
import { ServiceNowInstance } from "../../../../src/sn/ServiceNowInstance";
import { SessionManager } from "../../../../src/comm/http/SessionManager";
import { READ_ONLY } from "../../../../src/policy/PolicyTypes";
import { GRAPHQL_API_PATH } from "../../../../src/constants/ServiceNow";

jest.mock("../../../../src/auth/AuthenticationHandlerFactory");
jest.mock("../../../../src/comm/http/RequestHandlerFactory");

class MockRequestHandler {
    get = jest.fn<() => Promise<IHttpResponse<unknown>>>();
    post = jest.fn<() => Promise<IHttpResponse<unknown>>>();
    put = jest.fn<() => Promise<IHttpResponse<unknown>>>();
    delete = jest.fn<() => Promise<IHttpResponse<unknown>>>();
}

const FLOW_ID = "a96b7fd593d51b10aacd7bfdfaba1062";
const SAFE_EDIT_READ = `query {global {snFlowDesigner {safeEdit(safeEditInput:{read:"${FLOW_ID}"}){status{canUserEdit currentEditor}}}}}`;
const SAFE_EDIT_DELETE = `mutation {global {snFlowDesigner {safeEdit(safeEditInput:{delete:"${FLOW_ID}"}){deleteResult{deleteSuccess id}}}}}`;

/** wire.jsonl line index 44. */
const SAFE_EDIT_READ_RESPONSE = { data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: true, currentEditor: null } } } } } };
/** wire.jsonl line index 46. */
const SAFE_EDIT_DELETE_RESPONSE = { data: { global: { snFlowDesigner: { safeEdit: { deleteResult: { deleteSuccess: true, id: FLOW_ID } } } } } };
/** wire.jsonl line index 118: a flowPatch refused for want of an edit lock, on HTTP 200. */
const SAFE_EDIT_MISSING_RESPONSE = {
    data: { global: { snFlowDesigner: { flow: null } } },
    errors: [{
        message: "Exception encountered processing path: /global/snFlowDesigner/flow - User with ID 6816f79cc0a8016401c5a33be04be441 does not have safe edit record for flow with ID 46ab7fd593d51b10aacd7bfdfaba108d",
        errorType: "DataFetchingException",
        locations: [{ line: 1, column: 38 }],
        path: ["global", "snFlowDesigner", "flow"],
    }],
};
/** wire.jsonl line index 107, trimmed: a validation failure, also HTTP 200. */
const VALIDATION_ERROR_RESPONSE = {
    data: null,
    errors: [{ message: "Validation error (WrongType@[global/snFlowDesigner/flow]) : argument 'flowPatch.stages.insert[0]' with value ... is not a valid 'GlideFlowDesigner_StageInput'" }],
};

const ok = (body: unknown): IHttpResponse<unknown> => ({
    data: body,
    bodyObject: body,
    status: 200,
    statusText: "OK",
    headers: {},
    config: {},
});

describe("GraphQLRequest", () => {
    let handler: MockRequestHandler;
    let graphql: GraphQLRequest;

    beforeEach(() => {
        jest.clearAllMocks();
        SessionManager.resetInstance();
        handler = new MockRequestHandler();
        jest.spyOn(AuthenticationHandlerFactory, "createAuthHandler")
            .mockReturnValue(new MockAuthenticationHandler() as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, "createRequestHandler")
            .mockReturnValue(handler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);
        const instance = {
            getAlias: jest.fn().mockReturnValue("test-instance"),
            getHost: jest.fn().mockReturnValue("<servicenow_instance_url>"),
        } as unknown as ServiceNowInstance;
        graphql = new GraphQLRequest(instance);
    });

    const sent = (): Record<string, any> => handler.post.mock.calls[0][0] as unknown as Record<string, any>;

    it("query_posts_document_and_empty_variables", async () => {
        handler.post.mockResolvedValue(ok(SAFE_EDIT_READ_RESPONSE));
        const response = await graphql.query(SAFE_EDIT_READ);

        expect(handler.post).toHaveBeenCalledTimes(1);
        const request = sent();
        expect(request.path).toBe("/api/now/graphql");
        expect(request.path).toBe(GRAPHQL_API_PATH);
        expect(request.method).toBe("post");
        expect(request.json).toEqual({ query: SAFE_EDIT_READ, variables: {} });
        expect(request.headers).toEqual({ "Content-Type": "application/json", Accept: "application/json" });
        expect(request.query).toBeNull();
        expect(request.body).toBeNull();
        expect(request.sensitive).toBeUndefined();
        expect(response.bodyObject).toEqual(SAFE_EDIT_READ_RESPONSE);
    });

    it("query passes variables through", async () => {
        handler.post.mockResolvedValue(ok(SAFE_EDIT_READ_RESPONSE));
        await graphql.query("query ($id: String) { global { x(id: $id) } }", { id: FLOW_ID });
        expect(sent().json).toEqual({ query: "query ($id: String) { global { x(id: $id) } }", variables: { id: FLOW_ID } });
    });

    it("query_declares_read_only", async () => {
        handler.post.mockResolvedValue(ok(SAFE_EDIT_READ_RESPONSE));
        await graphql.query(SAFE_EDIT_READ);
        expect(sent().requires).toBe(READ_ONLY);
    });

    it.each([
        SAFE_EDIT_DELETE,
        "subscription { onChange { id } }",
        "query mutation { a }",
        "query { a ",
        "",
    ])("query_refuses_mutation_document: %s", async (document) => {
        await expect(graphql.query(document)).rejects.toThrow(/provably read-only/);
        expect(handler.post).not.toHaveBeenCalled();
    });

    it("mutate_leaves_requires_unset", async () => {
        handler.post.mockResolvedValue(ok(SAFE_EDIT_DELETE_RESPONSE));
        const response = await graphql.mutate(SAFE_EDIT_DELETE);
        const request = sent();
        expect(request.requires).toBeUndefined();
        expect("requires" in request).toBe(false);
        expect(request.path).toBe("/api/now/graphql");
        expect(request.json).toEqual({ query: SAFE_EDIT_DELETE, variables: {} });
        expect(request.headers).toEqual({ "Content-Type": "application/json", Accept: "application/json" });
        expect(response.bodyObject).toEqual(SAFE_EDIT_DELETE_RESPONSE);
    });

    it("mutate passes a caller's requires and sensitive flag through", async () => {
        handler.post.mockResolvedValue(ok(SAFE_EDIT_DELETE_RESPONSE));
        const requires = { verbs: ["write", "execute"] as const, target: "instance" as const };
        await graphql.mutate(SAFE_EDIT_DELETE, undefined, { requires, sensitive: true, label: "publish" });
        expect(sent().requires).toBe(requires);
        expect(sent().sensitive).toBe(true);
    });

    it("reads the body from data when bodyObject is absent, parsing JSON text", async () => {
        handler.post.mockResolvedValue({ ...ok(null), bodyObject: undefined, data: JSON.stringify(SAFE_EDIT_READ_RESPONSE) });
        const response = await graphql.query(SAFE_EDIT_READ);
        expect(response.bodyObject).toEqual(SAFE_EDIT_READ_RESPONSE);
    });

    it("returns a 200 that carries errors without throwing; assertGraphQLSuccess is the check", async () => {
        handler.post.mockResolvedValue(ok(SAFE_EDIT_MISSING_RESPONSE));
        const response = await graphql.mutate("mutation { global { snFlowDesigner { flow(flowPatch: {flowId: \"x\"}) { actions { inserts { sysId } } } } } }");
        expect(response.status).toBe(200);
        expect(() => assertGraphQLSuccess(response.bodyObject, "flowPatch")).toThrow(GraphQLRequestError);
    });
});

describe("graphQLErrors", () => {
    it("graphQLErrors_reads_three_locations", () => {
        expect(graphQLErrors({ errors: [{ message: "top" }] })).toEqual([{ message: "top" }]);
        expect(graphQLErrors({ data: { errors: [{ message: "in data" }] } })).toEqual([{ message: "in data" }]);
        expect(graphQLErrors({ result: { errors: [{ code: "E1" }] } })).toEqual([{ code: "E1" }]);
        expect(graphQLErrors({
            errors: [{ message: "a" }],
            data: { errors: [{ message: "b" }] },
            result: { errors: [{ message: "c" }] },
        }).map((e) => e.message)).toEqual(["a", "b", "c"]);
    });

    it("returns [] when there are none", () => {
        expect(graphQLErrors(SAFE_EDIT_READ_RESPONSE)).toEqual([]);
        expect(graphQLErrors({ errors: [] })).toEqual([]);
        expect(graphQLErrors(null)).toEqual([]);
        expect(graphQLErrors(undefined)).toEqual([]);
        expect(graphQLErrors("not json")).toEqual([]);
        expect(graphQLErrors({ errors: "nope" })).toEqual([]);
    });

    it("reads the spike's error responses, including JSON text", () => {
        expect(graphQLErrors(SAFE_EDIT_MISSING_RESPONSE)).toHaveLength(1);
        expect(graphQLErrors(JSON.stringify(VALIDATION_ERROR_RESPONSE))[0].message).toMatch(/^Validation error \(WrongType/);
    });
});

describe("assertGraphQLSuccess", () => {
    it("returns on a clean response", () => {
        expect(() => assertGraphQLSuccess(SAFE_EDIT_READ_RESPONSE, "safeEdit read")).not.toThrow();
        expect(() => assertGraphQLSuccess(SAFE_EDIT_DELETE_RESPONSE, "safeEdit release")).not.toThrow();
    });

    it("assertGraphQLSuccess_joins_messages", () => {
        const response = { errors: [{ message: "first" }, { code: "SECOND" }, {}] };
        expect(() => assertGraphQLSuccess(response, "flowPatch")).toThrow("flowPatch failed: first; SECOND; GraphQL error");
    });

    it("assertGraphQLSuccess_throws_on_result_errorMessage", () => {
        expect(() => assertGraphQLSuccess({ result: { errorMessage: "No access" } }, "safeEdit take"))
            .toThrow("safeEdit take failed: No access");
    });

    it("throws a typed error a caller can match on the safe-edit message", () => {
        let caught: unknown;
        try {
            assertGraphQLSuccess(SAFE_EDIT_MISSING_RESPONSE, "flowPatch");
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(GraphQLRequestError);
        expect(caught).toBeInstanceOf(Error);
        const error = caught as GraphQLRequestError;
        expect(error.name).toBe("GraphQLRequestError");
        expect(error.operation).toBe("flowPatch");
        expect(error.errors).toEqual(SAFE_EDIT_MISSING_RESPONSE.errors);
        expect(error.messages).toHaveLength(1);
        expect(error.messages[0]).toMatch(/does not have safe edit record for flow/);
        expect(error.message.startsWith("flowPatch failed: Exception encountered processing path")).toBe(true);
    });

    it("throws on a validation error with null data", () => {
        expect(() => assertGraphQLSuccess(VALIDATION_ERROR_RESPONSE, "flowPatch")).toThrow(/^flowPatch failed: Validation error/);
    });
});
