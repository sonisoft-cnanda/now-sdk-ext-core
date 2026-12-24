/**
 * FlowSafeEdit: the three safeEdit documents, the acquire/verify/release sequence,
 * releaseOwn and releaseAfterCreate. Fixtures are trimmed
 * from the Phase 0 spike's wire capture (dev528548, wire.jsonl entries 44-47 and 124).
 */

import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import {
    FlowEditLease,
    FlowSafeEdit,
    FlowSafeEditError,
} from "../../../../src/sn/flow/FlowSafeEdit";
import { IHttpResponse } from "../../../../src/comm/http/IHttpResponse";
import { GraphQLRequestError } from "../../../../src/comm/http/GraphQLRequest";
import { MockAuthenticationHandler } from "../../__mocks__/servicenow-sdk-mocks";
import { AuthenticationHandlerFactory } from "../../../../src/auth/AuthenticationHandlerFactory";
import { RequestHandlerFactory } from "../../../../src/comm/http/RequestHandlerFactory";
import { ServiceNowInstance } from "../../../../src/sn/ServiceNowInstance";
import { SessionManager } from "../../../../src/comm/http/SessionManager";
import { READ_ONLY } from "../../../../src/policy/PolicyTypes";
import { isPolicyRefusal, policyRefusal } from "../../../../src/policy/PolicyRefusal";

jest.mock("../../../../src/auth/AuthenticationHandlerFactory");
jest.mock("../../../../src/comm/http/RequestHandlerFactory");

class MockRequestHandler {
    get = jest.fn<() => Promise<IHttpResponse<unknown>>>();
    post = jest.fn<(request: unknown) => Promise<IHttpResponse<unknown>>>();
    put = jest.fn<() => Promise<IHttpResponse<unknown>>>();
    delete = jest.fn<() => Promise<IHttpResponse<unknown>>>();
}

const FLOW_ID = "a96b7fd593d51b10aacd7bfdfaba1062";
const LAST_UPDATED = "2026-12-21 04:14:07";

const READ_DOC = `query {global {snFlowDesigner {safeEdit(safeEditInput:{read:"${FLOW_ID}"}){status{canUserEdit currentEditor}}}}}`;
const UPSERT_DOC = `mutation {global {snFlowDesigner {safeEdit(safeEditInput:{upsert:{flowId:"${FLOW_ID}" lastUpdated:"${LAST_UPDATED}"}}){status{canUserEdit currentEditor clientFlowStale}}}}}`;
const DELETE_DOC = `mutation {global {snFlowDesigner {safeEdit(safeEditInput:{delete:"${FLOW_ID}"}){deleteResult{deleteSuccess id}}}}}`;

const safeEdit = (result: unknown): unknown => ({ data: { global: { snFlowDesigner: { safeEdit: result } } } });
/** wire.jsonl entry 47: no session. */
const NO_SESSION = safeEdit({ status: { canUserEdit: false, currentEditor: null } });
/** wire.jsonl entries 44-45: the caller holds the lease. */
const OWN_SESSION = safeEdit({ status: { canUserEdit: true, currentEditor: null } });
const OTHER_SESSION = safeEdit({ status: { canUserEdit: false, currentEditor: "Abel Tuter" } });
/** wire.jsonl entry 124: upsert granted. */
const UPSERT_OK = safeEdit({ status: { canUserEdit: true, currentEditor: null, clientFlowStale: null } });
/** wire.jsonl entry 46: delete acknowledged. */
const DELETE_OK = safeEdit({ deleteResult: { deleteSuccess: true, id: FLOW_ID } });

const ok = (body: unknown): IHttpResponse<unknown> => ({
    data: body,
    bodyObject: body,
    status: 200,
    statusText: "OK",
    headers: {},
    config: {},
});

const refusal = () => policyRefusal({ allowed: false, verbs: ["write"], decidingLayer: "read-only" });

describe("FlowSafeEdit", () => {
    let handler: MockRequestHandler;
    let safe: FlowSafeEdit;

    /** Queue responses in order; an Error entry makes that request reject. */
    const respond = (...bodies: unknown[]): void => {
        for (const body of bodies) {
            if (body instanceof Error) handler.post.mockRejectedValueOnce(body);
            else handler.post.mockResolvedValueOnce(ok(body));
        }
    };
    const requests = (): Array<Record<string, unknown>> =>
        handler.post.mock.calls.map((call) => call[0] as Record<string, unknown>);
    const documents = (): string[] => requests().map((request) => (request.json as { query: string }).query);

    const capture = async (promise: Promise<unknown>): Promise<FlowSafeEditError> => {
        try {
            await promise;
        } catch (error) {
            return error as FlowSafeEditError;
        }
        throw new Error("expected a rejection");
    };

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
        safe = new FlowSafeEdit(instance);
    });

    describe("documents and policy", () => {
        it("builds the three documents exactly", async () => {
            respond(NO_SESSION, UPSERT_OK, DELETE_OK, NO_SESSION);
            await safe.withEdit(FLOW_ID, LAST_UPDATED, async () => "done");
            expect(documents()).toEqual([READ_DOC, UPSERT_DOC, DELETE_DOC, READ_DOC]);
            for (const request of requests()) {
                expect(request.path).toBe("/api/now/graphql");
                expect(request.method).toBe("post");
                expect(request.json).toEqual({ query: expect.any(String), variables: {} });
            }
        });

        it("serializes lastUpdated as a JSON string literal", async () => {
            respond(NO_SESSION, UPSERT_OK, DELETE_OK, NO_SESSION);
            await safe.withEdit(FLOW_ID, 'x" } evil', async () => undefined);
            expect(documents()[1]).toContain('lastUpdated:"x\\" } evil"}');
        });

        it("the status read is declared READ_ONLY; upsert and delete keep the default", async () => {
            respond(NO_SESSION, UPSERT_OK, DELETE_OK, NO_SESSION);
            await safe.withEdit(FLOW_ID, LAST_UPDATED, async () => undefined);
            const [read, upsert, del, readBack] = requests();
            expect(read.requires).toBe(READ_ONLY);
            expect(readBack.requires).toBe(READ_ONLY);
            expect(upsert.requires).toBeUndefined();
            expect(del.requires).toBeUndefined();
            expect(read.sensitive).toBe(true);
            expect(upsert.sensitive).toBe(true);
            expect(del.sensitive).toBe(true);
            expect(readBack.sensitive).toBe(true);
        });
    });

    describe("readStatus", () => {
        it("returns the status from the spike fixture", async () => {
            respond(NO_SESSION);
            await expect(safe.readStatus(FLOW_ID)).resolves.toEqual({ canUserEdit: false, currentEditor: null });
            expect(documents()).toEqual([READ_DOC]);
        });

        it.each([
            ["non-boolean canUserEdit", safeEdit({ status: { canUserEdit: "true", currentEditor: null } })],
            ["numeric currentEditor", safeEdit({ status: { canUserEdit: false, currentEditor: 5 } })],
            ["missing status", safeEdit({})],
            ["missing result", { data: { global: { snFlowDesigner: { safeEdit: null } } } }],
        ])("rejects %s as unreadable_status", async (_name, body) => {
            respond(body);
            const error = await capture(safe.readStatus(FLOW_ID));
            expect(error).toBeInstanceOf(FlowSafeEditError);
            expect(error.code).toBe("unreadable_status");
            expect(error.flowSysId).toBe(FLOW_ID);
        });

        it("throws GraphQLRequestError on a GraphQL error in an HTTP 200", async () => {
            respond({ data: null, errors: [{ message: "boom" }] });
            await expect(safe.readStatus(FLOW_ID)).rejects.toBeInstanceOf(GraphQLRequestError);
        });

        it.each(["", "A96B7FD593D51B10AACD7BFDFABA1062", "abc", `${FLOW_ID}"`])("refuses invalid flow id %p without sending", async (id) => {
            const error = await capture(safe.readStatus(id));
            expect(error.code).toBe("invalid_input");
            expect(handler.post).not.toHaveBeenCalled();
        });

        it("propagates a policy refusal of the read unchanged", async () => {
            const refused = refusal();
            respond(refused);
            const error = await capture(safe.readStatus(FLOW_ID));
            expect(error).toBe(refused);
        });
    });

    describe("withEdit", () => {
        it("runs the operation with an acquired lease and returns its result", async () => {
            respond(NO_SESSION, UPSERT_OK, DELETE_OK, NO_SESSION);
            let seen: FlowEditLease | undefined;
            const result = await safe.withEdit(FLOW_ID, LAST_UPDATED, async (lease) => {
                seen = lease;
                expect(handler.post).toHaveBeenCalledTimes(2);
                return 42;
            });
            expect(result).toBe(42);
            expect(seen?.flowSysId).toBe(FLOW_ID);
            expect(seen?.kind).toBe("acquired");
            expect(typeof seen?.obtainedAt).toBe("string");
        });

        it("accepts clientFlowStale false", async () => {
            respond(NO_SESSION, safeEdit({ status: { canUserEdit: true, currentEditor: null, clientFlowStale: false } }), DELETE_OK, NO_SESSION);
            await expect(safe.withEdit(FLOW_ID, LAST_UPDATED, async () => "ok")).resolves.toBe("ok");
        });

        it.each([["empty", ""], ["control character", "2026-12-21\n04:14:07"], ["non-string", 5 as unknown as string]])(
            "refuses %s lastUpdated without sending", async (_name, value) => {
                const operation = jest.fn(async () => undefined);
                const error = await capture(safe.withEdit(FLOW_ID, value, operation));
                expect(error.code).toBe("invalid_input");
                expect(handler.post).not.toHaveBeenCalled();
                expect(operation).not.toHaveBeenCalled();
            });

        it.each([["the caller's own", OWN_SESSION], ["another user's", OTHER_SESSION]])(
            "refuses when a session exists, including the caller's own (%s); no upsert sent", async (_name, status) => {
                respond(status);
                const operation = jest.fn(async () => undefined);
                const error = await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, operation));
                expect(error.code).toBe("session_exists");
                expect(error.flowSysId).toBe(FLOW_ID);
                expect(documents()).toEqual([READ_DOC]);
                expect(operation).not.toHaveBeenCalled();
            });

        it("does not release after a thrown upsert", async () => {
            const transport = new Error("socket hang up");
            respond(NO_SESSION, transport);
            const operation = jest.fn(async () => undefined);
            const error = await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, operation));
            expect(error.code).toBe("acquire_uncertain");
            expect(error.cause).toBe(transport);
            expect(documents()).toEqual([READ_DOC, UPSERT_DOC]);
            expect(operation).not.toHaveBeenCalled();
        });

        it("does not release after an upsert carrying GraphQL errors or no status", async () => {
            respond(NO_SESSION, { data: null, errors: [{ message: "denied" }] });
            expect((await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, async () => undefined))).code).toBe("acquire_uncertain");
            respond(NO_SESSION, safeEdit({}));
            expect((await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, async () => undefined))).code).toBe("acquire_uncertain");
            expect(documents()).toEqual([READ_DOC, UPSERT_DOC, READ_DOC, UPSERT_DOC]);
        });

        it.each([
            ["canUserEdit=false", { canUserEdit: false, currentEditor: null, clientFlowStale: null }],
            ["another editor", { canUserEdit: true, currentEditor: "Abel Tuter", clientFlowStale: null }],
            ["canUserEdit=false and stale", { canUserEdit: false, currentEditor: null, clientFlowStale: true }],
        ])("does not release after %s", async (_name, status) => {
            respond(NO_SESSION, safeEdit({ status }));
            const operation = jest.fn(async () => undefined);
            const error = await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, operation));
            expect(error.code).toBe("acquire_denied");
            expect(documents()).toEqual([READ_DOC, UPSERT_DOC]);
            expect(operation).not.toHaveBeenCalled();
        });

        it.each([["true", true], ["missing", undefined], ["a string", "no"]])(
            "releases but does not run work when clientFlowStale is %s", async (_name, stale) => {
                respond(NO_SESSION, safeEdit({ status: { canUserEdit: true, currentEditor: null, clientFlowStale: stale } }), DELETE_OK, NO_SESSION);
                const operation = jest.fn(async () => undefined);
                const error = await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, operation));
                expect(error.code).toBe("stale");
                expect(operation).not.toHaveBeenCalled();
                expect(documents()).toEqual([READ_DOC, UPSERT_DOC, DELETE_DOC, READ_DOC]);
            });

        it("releases after work throws and rethrows the work error", async () => {
            respond(NO_SESSION, UPSERT_OK, DELETE_OK, NO_SESSION);
            const workError = new Error("flowPatch failed");
            const error = await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, async () => { throw workError; }));
            expect(error).toBe(workError);
            expect(documents()).toEqual([READ_DOC, UPSERT_DOC, DELETE_DOC, READ_DOC]);
        });

        it("reports both errors when work and release fail", async () => {
            respond(NO_SESSION, UPSERT_OK, safeEdit({ deleteResult: { deleteSuccess: false, id: FLOW_ID } }));
            const workError = new Error("flowPatch failed");
            const error = await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, async () => { throw workError; }));
            expect(error).toBeInstanceOf(FlowSafeEditError);
            expect(error.code).toBe("release_failed");
            expect(error.cause).toBe(workError);
            expect(error.operationError).toBe(workError);
            expect(error.releaseError).toBeInstanceOf(FlowSafeEditError);
            expect(error.message).toContain("flowPatch failed");
            expect(error.message).toContain("cause");
            expect(error.message).toContain("deleteSuccess=false");
            // Never retried, no read-back after an unacknowledged delete.
            expect(documents()).toEqual([READ_DOC, UPSERT_DOC, DELETE_DOC]);
        });

        it("fails with release_failed when the work succeeded but the read-back shows a session", async () => {
            respond(NO_SESSION, UPSERT_OK, DELETE_OK, OWN_SESSION);
            const error = await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, async () => "done"));
            expect(error.code).toBe("release_failed");
            expect(error.operationError).toBeUndefined();
            expect(error.message).toContain("operation completed");
            expect(documents()).toEqual([READ_DOC, UPSERT_DOC, DELETE_DOC, READ_DOC]);
        });

        it("fails with release_failed when the delete request throws", async () => {
            const transport = new Error("ECONNRESET");
            respond(NO_SESSION, UPSERT_OK, transport);
            const error = await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, async () => "done"));
            expect(error.code).toBe("release_failed");
            expect(error.releaseError).toBeInstanceOf(FlowSafeEditError);
            expect(documents()).toEqual([READ_DOC, UPSERT_DOC, DELETE_DOC]);
        });

        it("rethrows a policy refusal of the upsert unchanged and sends nothing else", async () => {
            const refused = refusal();
            respond(NO_SESSION, refused);
            const operation = jest.fn(async () => undefined);
            const error = await capture(safe.withEdit(FLOW_ID, LAST_UPDATED, operation));
            expect(error).toBe(refused);
            expect(isPolicyRefusal(error)).toBe(true);
            expect(operation).not.toHaveBeenCalled();
            expect(handler.post).toHaveBeenCalledTimes(2);
        });
    });

    describe("releaseOwn", () => {
        it("returns released=false without a delete when no session exists", async () => {
            respond(NO_SESSION);
            const result = await safe.releaseOwn(FLOW_ID);
            const status = { canUserEdit: false, currentEditor: null };
            expect(result).toEqual({ released: false, before: status, after: status });
            expect(documents()).toEqual([READ_DOC]);
        });

        it("releases the caller's own session and reads it back (spike entries 45-47)", async () => {
            respond(OWN_SESSION, DELETE_OK, NO_SESSION);
            const result = await safe.releaseOwn(FLOW_ID);
            expect(result).toEqual({
                released: true,
                before: { canUserEdit: true, currentEditor: null },
                after: { canUserEdit: false, currentEditor: null },
            });
            expect(documents()).toEqual([READ_DOC, DELETE_DOC, READ_DOC]);
        });

        it("fails when deleteResult.id differs", async () => {
            respond(OWN_SESSION, safeEdit({ deleteResult: { deleteSuccess: true, id: "46ab7fd593d51b10aacd7bfdfaba108d" } }));
            const error = await capture(safe.releaseOwn(FLOW_ID));
            expect(error.code).toBe("release_failed");
            expect(error.message).toContain("no retry attempted");
            expect(documents()).toEqual([READ_DOC, DELETE_DOC]);
        });

        it("fails when the read-back still shows a session", async () => {
            respond(OWN_SESSION, DELETE_OK, OWN_SESSION);
            const error = await capture(safe.releaseOwn(FLOW_ID));
            expect(error.code).toBe("release_failed");
            expect(error.status).toEqual({ canUserEdit: true, currentEditor: null });
            expect(documents()).toEqual([READ_DOC, DELETE_DOC, READ_DOC]);
        });

        it("rethrows a policy refusal of the delete unchanged", async () => {
            const refused = refusal();
            respond(OWN_SESSION, refused);
            expect(await capture(safe.releaseOwn(FLOW_ID))).toBe(refused);
        });
    });

    describe("releaseAfterCreate", () => {
        it("maps held_by_other, absent, released and unconfirmed", async () => {
            respond(OTHER_SESSION);
            await expect(safe.releaseAfterCreate(FLOW_ID)).resolves.toMatchObject({ status: "held_by_other", currentEditor: "Abel Tuter" });
            expect(documents()).toEqual([READ_DOC]);

            respond(NO_SESSION);
            await expect(safe.releaseAfterCreate(FLOW_ID)).resolves.toEqual({ status: "absent" });

            respond(OWN_SESSION, OWN_SESSION, DELETE_OK, NO_SESSION);
            await expect(safe.releaseAfterCreate(FLOW_ID)).resolves.toEqual({ status: "released" });

            respond(OWN_SESSION, OWN_SESSION, DELETE_OK, OWN_SESSION);
            const unconfirmed = await safe.releaseAfterCreate(FLOW_ID);
            expect(unconfirmed.status).toBe("unconfirmed");
            expect(unconfirmed).toMatchObject({ reason: expect.stringContaining("still reports an edit session") });

            respond(new Error("timeout"));
            await expect(safe.releaseAfterCreate(FLOW_ID)).resolves.toMatchObject({ status: "unconfirmed", reason: "timeout" });
        });

        it("rethrows a policy refusal", async () => {
            const refused = refusal();
            respond(OWN_SESSION, OWN_SESSION, refused);
            expect(await capture(safe.releaseAfterCreate(FLOW_ID))).toBe(refused);
        });
    });

    describe("creationLease", () => {
        it("issues a frozen creation lease without sending", () => {
            const lease = FlowSafeEdit.creationLease(FLOW_ID);
            expect(lease.flowSysId).toBe(FLOW_ID);
            expect(lease.kind).toBe("creation");
            expect(Number.isNaN(Date.parse(lease.obtainedAt))).toBe(false);
            expect(Object.isFrozen(lease)).toBe(true);
            expect(handler.post).not.toHaveBeenCalled();
        });

        it("refuses an invalid flow id", () => {
            expect(() => FlowSafeEdit.creationLease("nope")).toThrow(FlowSafeEditError);
        });
    });
});
