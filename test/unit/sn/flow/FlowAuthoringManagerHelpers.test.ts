/**
 * Unit tests for the manager helpers added with NSE-123: resolveSubflow (NSE-120), addFlowVariables (NSE-121)
 * and placeStages (NSE-122). The request handler is mocked; definitions are shaped after wire.jsonl entry 32.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowSafeEdit } from '../../../../src/sn/flow/FlowSafeEdit';
import { isFlowPatchError } from '../../../../src/sn/flow/authoring/FlowPatchBuilder';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';

jest.mock('../../../../src/auth/AuthenticationHandlerFactory');
jest.mock('../../../../src/comm/http/RequestHandlerFactory');

type Handler = (request: HTTPRequest) => Promise<IHttpResponse<unknown>>;

class MockRequestHandler {
    get = jest.fn<Handler>();
    post = jest.fn<Handler>();
    put = jest.fn<Handler>();
    delete = jest.fn<Handler>();
}

const FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
const SUB_ID = '1234567890abcdef1234567890abcdef';
const APP_SCOPE = 'fedcba0987654321fedcba0987654321';

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function definition(extra: Record<string, unknown> = {}): unknown {
    return {
        result: {
            data: {
                id: FLOW_ID, scope: 'global', triggerInstances: [], flowLogicInstances: [], subFlowInstances: [], stages: {},
                actionInstances: [{ id: '0b6bbfd593d51b10aacd7bfdfaba108f', order: '1', uiUniqueIdentifier: 'a' }],
                flowVariables: [{ name: 'existing', type: 'string', label: 'existing' }],
                ...extra
            },
            errorMessage: '',
            errorCode: 0
        }
    };
}

const SAVED = { data: { global: { snFlowDesigner: { flow: { id: FLOW_ID } } } } };

describe('FlowAuthoringManager helpers', () => {
    let manager: FlowAuthoringManager;
    let handler: MockRequestHandler;
    const lease = () => FlowSafeEdit.creationLease(FLOW_ID);
    const patches = () => handler.post.mock.calls.map(([request]) => (request.json as { query: string }).query);

    beforeEach(() => {
        jest.clearAllMocks();
        SessionManager.resetInstance();
        handler = new MockRequestHandler();
        const auth = new MockAuthenticationHandler();
        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(auth as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
            .mockReturnValue(handler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);
        const instance = {
            getAlias: jest.fn().mockReturnValue('test-instance'),
            getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
        } as unknown as ServiceNowInstance;
        manager = new FlowAuthoringManager(instance);
    });

    describe('resolveSubflow', () => {
        it('resolve_by_name_adds_type_filter and reads_callee_with_its_own_scope', async () => {
            handler.get.mockImplementation(async (request: HTTPRequest) => {
                if (request.path === '/api/now/table/sys_hub_flow') {
                    return reply({ result: [{ sys_id: SUB_ID, name: 'Notify requester', type: 'subflow', master_snapshot: '', sys_scope: APP_SCOPE }] });
                }
                return reply({ result: { data: { id: SUB_ID, scope: APP_SCOPE, flowInputs: [{ id: 'i', name: 'ticket_number', type: 'string' }], flowOutputs: [{ name: 'summary' }] } } });
            });
            const resolved = await manager.resolveSubflow('Notify requester', 'global');
            expect((handler.get.mock.calls[0][0].query as Record<string, string>).sysparm_query).toBe('name=Notify requester^type=subflow');
            expect(handler.get.mock.calls[1][0].path).toContain(`/processflow/flow/${SUB_ID}`);
            expect((handler.get.mock.calls[1][0].query as Record<string, string>).sysparm_transaction_scope).toBe(APP_SCOPE);
            expect(resolved).toMatchObject({ sysId: SUB_ID, subflowSysId: SUB_ID, scope: APP_SCOPE, published: false });
            expect(resolved.inputSchema.map(entry => entry.name)).toEqual(['ticket_number']);
        });
    });

    describe('addFlowVariables', () => {
        it('add_variables_refuses_existing_name (nothing sent)', async () => {
            handler.get.mockResolvedValue(reply(definition()));
            const result = await manager.addFlowVariables(FLOW_ID, 'global', [{ name: 'existing' }], lease());
            expect(result).toMatchObject({ success: false, outcome: 'unsent' });
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('add_variables_reports_not_persisted_when_dropped', async () => {
            handler.get.mockResolvedValue(reply(definition()));
            handler.post.mockResolvedValue(reply(SAVED));
            const result = await manager.addFlowVariables(FLOW_ID, 'global', [{ name: 'counter', type: 'integer' }], lease(), { newId: () => 'v1' });
            expect(result.outcome).toBe('not_persisted');
            expect(result.problems?.[0]).toMatch(/counter/);
            expect(patches()[0]).toContain('flowVariables: {insert: [{label: "counter", name: "counter", type: "integer"');
            expect(patches()[0]).toContain('order: 2');
        });

        it('saves and verifies', async () => {
            handler.get
                .mockResolvedValueOnce(reply(definition()))
                .mockResolvedValueOnce(reply(definition({ flowVariables: [{ name: 'existing' }, { name: 'counter', type: 'integer', label: 'counter', attributes: { uiUniqueId: 'v1' } }] })));
            handler.post.mockResolvedValue(reply(SAVED));
            const result = await manager.addFlowVariables(FLOW_ID, 'global', [{ name: 'counter', type: 'integer' }], lease(), { newId: () => 'v1' });
            expect(result).toEqual({ success: true, outcome: 'saved', variables: [{ name: 'counter', uiUniqueIdentifier: 'v1' }] });
        });

        it('refuses a lease for another flow before any request', async () => {
            const error = await manager.addFlowVariables(FLOW_ID, 'global', [{ name: 'counter' }], FlowSafeEdit.creationLease('f'.repeat(32))).catch((e: unknown) => e);
            expect(isFlowPatchError(error) && error.code).toBe('lease_mismatch');
            expect(handler.get).not.toHaveBeenCalled();
        });
    });

    describe('placeStages', () => {
        it('place_stages_refuses_unknown_step_order (nothing sent)', async () => {
            handler.get.mockResolvedValue(reply(definition()));
            const result = await manager.placeStages(FLOW_ID, 'global', [{ label: 'Triage', componentIndexes: [4] }], lease());
            expect(result).toMatchObject({ success: false, outcome: 'unsent' });
            expect(result.problems?.[0]).toMatch(/step order 4/);
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('sends a stage-only patch and verifies the placement', async () => {
            const stage = { stageId: 's1', label: 'Triage', value: 'triage', order: 0, componentIndexes: [1] };
            handler.get
                .mockResolvedValueOnce(reply(definition()))
                .mockResolvedValueOnce(reply(definition({ stages: { s1: stage } })));
            handler.post.mockResolvedValue(reply({ data: { global: { snFlowDesigner: { flow: { id: FLOW_ID, stages: { inserts: [{ sysId: 'x' }] } } } } } }));
            const result = await manager.placeStages(FLOW_ID, 'global', [{ label: 'Triage', componentIndexes: [1] }], lease(), { newId: () => 's1' });
            expect(result).toEqual({ success: true, outcome: 'saved', stages: [{ stageId: 's1', label: 'Triage', order: 0, componentIndexes: [1] }] });
            expect(patches()[0]).toMatch(/^mutation \{ global \{ snFlowDesigner \{ flow\(flowPatch: \{flowId: "a96b7fd593d51b10aacd7bfdfaba1062", stages: \{insert/);
            expect(patches()[0]).toContain('{ id stages { inserts { sysId } } }');
        });

        it('reports a rejected stage patch', async () => {
            handler.get.mockResolvedValue(reply(definition()));
            handler.post.mockResolvedValue(reply({ errors: [{ message: 'nope' }], data: null }));
            const result = await manager.placeStages(FLOW_ID, 'global', [{ label: 'Triage', componentIndexes: [0] }], lease());
            expect(result).toMatchObject({ success: false, outcome: 'rejected' });
        });
    });
});
