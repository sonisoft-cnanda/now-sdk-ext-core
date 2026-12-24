/**
 * Unit tests for FlowAuthoringManager: draft shell create, name lookup, draft delete (NSE-114);
 * flowPatch sender and definition read-back (NSE-115); action type resolution and schema read (NSE-116).
 * The request handler is mocked; fixtures are trimmed from the Phase 0 spike's wire.jsonl.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FLOW_OWNED_TABLES, FlowPatch } from '../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { FlowPatchError, buildFlowPatchDocument, isFlowPatchError } from '../../../../src/sn/flow/authoring/FlowPatchBuilder';
import type { FlowEditLease } from '../../../../src/sn/flow/FlowSafeEdit';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal } from '../../../../src/policy/PolicyRefusal';
import { READ_ONLY } from '../../../../src/policy/PolicyTypes';
import { toGraphQLInputObject } from '../../../../src/util/GraphQLLiteral';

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
const FLOW_NAME = 'nexspike-flow-20261221041230 A';

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function httpError(status: number, body = '{"error":{"message":"x"}}'): Error {
    return new Error(`Error during request. Status: ${status} Body: ${body}`);
}

/** wire.jsonl entry 15 (POST /api/now/processflow/flow), trimmed. */
const CREATE_REPLY = {
    result: {
        data: {
            id: FLOW_ID,
            masterSnapshotId: '',
            name: FLOW_NAME,
            triggerInstances: [],
            actionInstances: [],
            flowLogicInstances: [],
            subFlowInstances: [],
            scope: 'global',
            status: 'draft',
            active: false,
            security: { can_read: true, can_write: true },
            inputs: [],
            outputs: [],
            type: 'flow',
            stages: {},
            runAs: 'user',
            runWithRoles: { value: '', displayValue: '', valueAsList: [] },
            flowVariables: [],
            flowPriority: 'MEDIUM',
            versionRecordId: '',
            isPublished: false
        },
        errorMessage: '',
        errorCode: 0,
        integrationsPluginActive: false
    }
};

const SAME_NAME_ROW = { sys_id: FLOW_ID, name: FLOW_NAME, type: 'flow', active: 'false', status: 'draft', sys_scope: 'global' };

describe('FlowAuthoringManager', () => {
    let manager: FlowAuthoringManager;
    let handler: MockRequestHandler;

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

    describe('buildFlowProperties', () => {
        it('builds_properties_for_flow', () => {
            expect(manager.buildFlowProperties({ name: 'Link a problem to every P1 incident', scope: 'global' })).toEqual({
                name: 'Link a problem to every P1 incident',
                description: '',
                type: 'flow',
                status: 'draft',
                active: false,
                scope: 'global',
                runAs: 'user',
                flowPriority: 'MEDIUM',
                access: 'public',
                protection: '',
                runWithRoles: { value: '', displayValue: '' },
                deleted: false,
                security: { can_read: true, can_write: true }
            });
        });

        it('builds_properties_for_subflow_run_as_system', () => {
            const scope = '0123456789abcdef0123456789abcdef';
            const properties = manager.buildFlowProperties({ name: 'Sub', scope, type: 'subflow', runAs: 'system', description: 'd' });
            expect(Object.keys(properties)).toHaveLength(13);
            expect(properties).toMatchObject({ name: 'Sub', scope, type: 'subflow', runAs: 'system', description: 'd', status: 'draft', active: false });
        });

        it('blank_name_throws', () => {
            expect(() => manager.buildFlowProperties({ name: '  ', scope: 'global' })).toThrow('Flow name is required');
        });

        it.each([
            [{ name: 'A', scope: '' }, /scope is required/],
            [{ name: 'A', scope: 'Global' }, /not a display name/],
            [{ name: 'A', scope: '0123456789ABCDEF0123456789ABCDEF' }, /not a display name/],
            [{ name: 'A', scope: 'global', type: 'workflow' }, /'flow' or 'subflow'/],
            [{ name: 'A', scope: 'global', runAs: 'admin' }, /'user' or 'system'/],
            [{ name: 'A^ORname=B', scope: 'global' }, /encoded-query/],
            [{ name: 'A*', scope: 'global' }, /wildcard/]
        ])('rejects invalid options %#', (options, message) => {
            expect(() => manager.buildFlowProperties(options as never)).toThrow(message);
        });
    });

    describe('createFlowDraft', () => {
        it('posts_with_scope_and_param_only_properties', async () => {
            handler.post.mockResolvedValue(reply(CREATE_REPLY));
            await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });

            expect(handler.post).toHaveBeenCalledTimes(1);
            const request = handler.post.mock.calls[0][0];
            expect(request.path).toBe('/api/now/processflow/flow');
            expect(request.method).toBe('post');
            expect(request.query).toEqual({ param_only_properties: 'true', sysparm_transaction_scope: 'global' });
            expect(request.json).toEqual(manager.buildFlowProperties({ name: FLOW_NAME, scope: 'global' }));
            expect((request.json as Record<string, unknown>).scope).toBe('global');
            expect(request.requires).toBeUndefined();
            expect(request.sensitive).toBe(true);
        });

        it('extracts_id_from_result_data', async () => {
            handler.post.mockResolvedValue(reply(CREATE_REPLY));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(result).toMatchObject({ success: true, outcome: 'created', flowSysId: FLOW_ID });
            expect(result.definition?.triggerInstances).toEqual([]);
            expect(result.definition?.stages).toEqual({});
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('extracts_id_when_only_sysId_key_present', async () => {
            handler.post.mockResolvedValue(reply({ result: { data: { sysId: FLOW_ID, name: FLOW_NAME }, errorCode: 0 } }));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(result).toMatchObject({ success: true, outcome: 'created', flowSysId: FLOW_ID });
        });

        it('http_400_is_rejected_without_reconcile_read', async () => {
            handler.post.mockRejectedValue(httpError(400));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(result).toMatchObject({ success: false, outcome: 'rejected', httpStatus: 400 });
            expect(result.errorMessage).not.toContain('Body:');
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('http_400_from_a_sensitive_failure_is_rejected', async () => {
            handler.post.mockRejectedValue(new Error('Sensitive request failed with status 400; no payload diagnostics retained'));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(result).toMatchObject({ success: false, outcome: 'rejected', httpStatus: 400 });
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('api_error_body_is_rejected', async () => {
            handler.post.mockResolvedValue(reply({ result: { data: null, errorMessage: 'Invalid scope', errorCode: 1 } }));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(result).toMatchObject({ success: false, outcome: 'rejected' });
            expect(result.errorMessage).toContain('Invalid scope');
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('timeout_is_ambiguous_and_lists_same_name_flows', async () => {
            handler.post.mockRejectedValue(new Error('The operation was aborted due to timeout'));
            handler.get.mockResolvedValue(reply({ result: [SAME_NAME_ROW] }));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });

            expect(result).toMatchObject({ success: false, outcome: 'ambiguous' });
            expect(result.httpStatus).toBeUndefined();
            expect(result.sameNameFlows).toEqual([
                { sysId: FLOW_ID, name: FLOW_NAME, type: 'flow', active: 'false', status: 'draft', scope: 'global' }
            ]);
            expect(result.errorMessage).toContain('No retry was attempted');
            const read = handler.get.mock.calls[0][0];
            expect(read.path).toBe('/api/now/table/sys_hub_flow');
            expect(read.query).toMatchObject({ sysparm_query: `name=${FLOW_NAME}`, sysparm_limit: '2' });
            expect(read.sensitive).toBe(true);
        });

        it('http_502_is_ambiguous', async () => {
            handler.post.mockRejectedValue(httpError(502, '<html>bad gateway</html>'));
            handler.get.mockResolvedValue(reply({ result: [] }));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(result).toMatchObject({ success: false, outcome: 'ambiguous', httpStatus: 502, sameNameFlows: [] });
        });

        it('missing_id_is_ambiguous', async () => {
            handler.post.mockResolvedValue(reply({ result: { data: { name: FLOW_NAME }, errorCode: 0 } }));
            handler.get.mockResolvedValue(reply({ result: [] }));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(result).toMatchObject({ success: false, outcome: 'ambiguous', sameNameFlows: [] });
            expect(result.errorMessage).toContain('did not include a flow id');
        });

        it('non_hex_id_is_ambiguous', async () => {
            handler.post.mockResolvedValue(reply({ result: { data: { id: 'not-an-id' }, errorCode: 0 } }));
            handler.get.mockResolvedValue(reply({ result: [] }));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(result.outcome).toBe('ambiguous');
        });

        it('reconcile_read_failure_is_still_ambiguous', async () => {
            handler.post.mockRejectedValue(httpError(503));
            handler.get.mockRejectedValue(httpError(500));
            const result = await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(result).toMatchObject({ success: false, outcome: 'ambiguous', httpStatus: 503 });
            expect(result.sameNameFlows).toBeUndefined();
            expect(result.errorMessage).toContain('reconciliation read failed');
        });

        it('never_retries_the_post', async () => {
            handler.post.mockRejectedValue(httpError(504));
            handler.get.mockResolvedValue(reply({ result: [SAME_NAME_ROW] }));
            await manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' });
            expect(handler.post).toHaveBeenCalledTimes(1);
            expect(handler.put).not.toHaveBeenCalled();
        });

        it('rethrows_a_policy_refusal', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'read-only' });
            handler.post.mockRejectedValue(refusal);
            await expect(manager.createFlowDraft({ name: FLOW_NAME, scope: 'global' })).rejects.toBe(refusal);
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('blank_name_throws', async () => {
            await expect(manager.createFlowDraft({ name: '', scope: 'global' })).rejects.toThrow('Flow name is required');
            expect(handler.post).not.toHaveBeenCalled();
        });
    });

    describe('findFlowsByName', () => {
        it('find_by_name_refuses_query_metacharacters', async () => {
            for (const name of ['a^b', 'a=b', 'a<b', 'a>b', 'a~b', 'a!b', 'a,b', 'a*', 'a\\b', 'a\nb']) {
                await expect(manager.findFlowsByName(name)).rejects.toThrow(/Refusing to look up/);
            }
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('reads_raw_values_with_sys_scope', async () => {
            handler.get.mockResolvedValue(reply({ result: [SAME_NAME_ROW] }));
            const rows = await manager.findFlowsByName(FLOW_NAME, 5);
            expect(rows[0].scope).toBe('global');
            expect(handler.get.mock.calls[0][0].query).toEqual({
                sysparm_query: `name=${FLOW_NAME}`,
                sysparm_fields: 'sys_id,name,type,active,status,sys_scope',
                sysparm_limit: '5',
                sysparm_display_value: 'false',
                sysparm_exclude_reference_link: 'true'
            });
        });

        it('fails_closed_on_more_rows_than_asked', async () => {
            handler.get.mockResolvedValue(reply({ result: [SAME_NAME_ROW, SAME_NAME_ROW, SAME_NAME_ROW] }));
            await expect(manager.findFlowsByName(FLOW_NAME, 2)).rejects.toThrow(/Unexpected Table API reply/);
        });
    });

    describe('deleteDraft', () => {
        /** Route GETs by table: sys_hub_flow read-back, snapshot read, stats counts. */
        function routeGets(flowRows: unknown[], snapshotRows: unknown[] = [], counts: Record<string, string> = {}): void {
            handler.get.mockImplementation(async (request: HTTPRequest) => {
                if (request.path === '/api/now/table/sys_hub_flow') return reply({ result: flowRows });
                if (request.path === '/api/now/table/sys_hub_flow_snapshot') return reply({ result: snapshotRows });
                const stats = /^\/api\/now\/stats\/(\w+)$/.exec(request.path);
                if (stats) {
                    if (counts[stats[1]] === undefined) throw httpError(500);
                    return reply({ result: { stats: { count: counts[stats[1]] } } });
                }
                throw new Error(`unexpected GET ${request.path}`);
            });
        }

        it('delete_confirms_absence', async () => {
            handler.delete.mockResolvedValue(reply(null, 204));
            routeGets([]);
            const result = await manager.deleteDraft(FLOW_ID);

            expect(result).toEqual({ success: true, flowSysId: FLOW_ID, leftoverSnapshotSysIds: [] });
            const del = handler.delete.mock.calls[0][0];
            expect(del.path).toBe(`/api/now/table/sys_hub_flow/${FLOW_ID}`);
            expect(del.query).toBeNull();
            expect(del.sensitive).toBe(true);
            const readBack = handler.get.mock.calls[0][0];
            expect(readBack.query).toMatchObject({ sysparm_query: `sys_id=${FLOW_ID}`, sysparm_limit: '1', sysparm_fields: 'sys_id' });
            expect(readBack.sensitive).toBe(true);
        });

        it('delete_reports_row_still_present', async () => {
            handler.delete.mockResolvedValue(reply(null, 204));
            routeGets([{ sys_id: FLOW_ID }]);
            const result = await manager.deleteDraft(FLOW_ID);
            expect(result.success).toBe(false);
            expect(result.errorMessage).toBe('it is still there after a delete request');
        });

        it('delete_403_names_scope', async () => {
            handler.delete.mockRejectedValue(httpError(403));
            routeGets([{ sys_id: FLOW_ID }]);
            const result = await manager.deleteDraft(FLOW_ID);
            expect(result).toMatchObject({ success: false, httpStatus: 403 });
            expect(result.errorMessage).toMatch(/another application scope/);
            expect(result.errorMessage).toMatch(/switch the session's current application/);
        });

        it('reports_leftover_snapshot_rows_without_deleting_them', async () => {
            handler.delete.mockResolvedValue(reply(null, 204));
            routeGets([], [{ sys_id: '8b8b371993d51b10aacd7bfdfaba1098' }]);
            const result = await manager.deleteDraft(FLOW_ID);
            expect(result.success).toBe(true);
            expect(result.leftoverSnapshotSysIds).toEqual(['8b8b371993d51b10aacd7bfdfaba1098']);
            expect(result.warnings?.[0]).toMatch(/sys_hub_flow_snapshot/);
            expect(handler.delete).toHaveBeenCalledTimes(1);
            const snapshotRead = handler.get.mock.calls.find(call => call[0].path === '/api/now/table/sys_hub_flow_snapshot');
            expect(snapshotRead?.[0].query).toMatchObject({ sysparm_query: `parent_flow=${FLOW_ID}` });
        });

        it('read_back_failure_is_not_success', async () => {
            handler.delete.mockResolvedValue(reply(null, 204));
            handler.get.mockRejectedValue(httpError(500));
            const result = await manager.deleteDraft(FLOW_ID);
            expect(result.success).toBe(false);
            expect(result.errorMessage).toMatch(/not confirmed/);
        });

        it('delete_error_with_row_absent_is_success_with_warning', async () => {
            handler.delete.mockRejectedValue(httpError(404));
            routeGets([]);
            const result = await manager.deleteDraft(FLOW_ID);
            expect(result).toMatchObject({ success: true, httpStatus: 404 });
            expect(result.warnings?.[0]).toMatch(/absent on read-back/);
        });

        it('counts_owned_rows_before_and_after', async () => {
            handler.delete.mockResolvedValue(reply(null, 204));
            const counts: Record<string, string> = { sys_hub_flow_version: '2', sys_hub_action_instance_v2: '1',
                sys_hub_flow_logic_instance_v2: '0', sys_hub_flow_stage: '0', sys_hub_flow_snapshot: '0' };
            routeGets([], [], counts);
            const result = await manager.deleteDraft(FLOW_ID, { countOwnedRows: true });
            // The variable count fails (no route), so it is null rather than failing the delete.
            expect(result.owned).toEqual({ sys_hub_flow_version: 2, sys_hub_action_instance_v2: 1, sys_hub_flow_logic_instance_v2: 0,
                sys_hub_flow_stage: 0, sys_hub_flow_variable: null, sys_hub_flow_snapshot: 0 });
            expect(Object.keys(result.remaining ?? {})).toEqual(FLOW_OWNED_TABLES.map(t => t.table));
            const variableCount = handler.get.mock.calls.find(call => call[0].path === '/api/now/stats/sys_hub_flow_variable');
            expect(variableCount?.[0].query).toMatchObject({ sysparm_query: `model=${FLOW_ID}` });
        });

        it('rejects_an_invalid_sys_id', async () => {
            await expect(manager.deleteDraft('A96B7FD593D51B10AACD7BFDFABA1062')).rejects.toThrow(/32-character/);
            await expect(manager.deleteDraft('a96b7fd5^ORsys_id!=x')).rejects.toThrow(/32-character/);
            expect(handler.delete).not.toHaveBeenCalled();
        });

        it('rethrows_a_policy_refusal', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'read-only' });
            handler.delete.mockRejectedValue(refusal);
            await expect(manager.deleteDraft(FLOW_ID)).rejects.toBe(refusal);
        });
    });

    // ================================================================
    // NSE-115: applyFlowPatch, readFlowDefinition
    // ================================================================

    describe('applyFlowPatch', () => {
        const LOG_UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';
        const LEASE: FlowEditLease = { flowSysId: FLOW_ID, kind: 'creation', obtainedAt: '2026-12-21T04:12:44.000Z' };
        const PATCH: FlowPatch = {
            flowId: FLOW_ID,
            actions: {
                insert: [{
                    actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8', flowSysId: FLOW_ID, generationSource: '', type: 'action', order: '1',
                    parent: '', uiUniqueIdentifier: LOG_UI, parentUiId: '', metadata: '{}', inputs: []
                }]
            }
        };
        /** wire.jsonl entry 27 response. */
        const SAVED_REPLY = {
            data: { global: { snFlowDesigner: { flow: {
                triggerInstances: { inserts: [{ sysId: '4b6bbfd593d51b10aacd7bfdfaba108b' }], updates: [] },
                actions: { inserts: [
                    { sysId: '0b6bbfd593d51b10aacd7bfdfaba108f', uiUniqueIdentifier: LOG_UI },
                    { sysId: '8f6bbfd593d51b10aacd7bfdfaba1090', uiUniqueIdentifier: 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551' }
                ] }
            } } } }
        };
        /** wire.jsonl entry 118: a stage patch sent without the lease, HTTP 200. */
        const LEASE_MISSING_REPLY = {
            data: { global: { snFlowDesigner: { flow: null } } },
            errors: [{
                message: 'Exception encountered processing path: /global/snFlowDesigner/flow - User with ID 6816f79cc0a8016401c5a33be04be441 does not have safe edit record for flow with ID 46ab7fd593d51b10aacd7bfdfaba108d',
                errorType: 'DataFetchingException', locations: [{ line: 1, column: 38 }], path: ['global', 'snFlowDesigner', 'flow']
            }]
        };
        /** wire.jsonl entry 107, trimmed: the stage insert with `system`, HTTP 200. */
        const VALIDATION_REPLY = {
            data: null,
            errors: [{ message: "Validation error (WrongType@[global/snFlowDesigner/flow]) : argument 'flowPatch.stages.insert[0]' ... contains a field not in 'global_snFlowDesigner_FlowStage': 'system'" }]
        };

        async function patchError(promise: Promise<unknown>): Promise<FlowPatchError> {
            try {
                await promise;
            } catch (error) {
                expect(isFlowPatchError(error)).toBe(true);
                return error as FlowPatchError;
            }
            throw new Error('expected applyFlowPatch to throw');
        }

        it('applyFlowPatch_saved_collects_inserts', async () => {
            handler.post.mockResolvedValue(reply(SAVED_REPLY));
            const result = await manager.applyFlowPatch(PATCH, LEASE, { operationLabel: 'add Log step' });

            expect(result.success).toBe(true);
            expect(result.outcome).toBe('saved');
            expect(result.inserted.triggerInstances).toEqual([{ sysId: '4b6bbfd593d51b10aacd7bfdfaba108b' }]);
            expect(result.inserted.actions).toEqual([
                { sysId: '0b6bbfd593d51b10aacd7bfdfaba108f', uiUniqueIdentifier: LOG_UI },
                { sysId: '8f6bbfd593d51b10aacd7bfdfaba1090', uiUniqueIdentifier: 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551' }
            ]);
            expect(result.inserted.stages).toEqual([]);

            expect(handler.post).toHaveBeenCalledTimes(1);
            const request = handler.post.mock.calls[0][0];
            expect(request.path).toBe('/api/now/graphql');
            expect(request.json).toEqual({ query: buildFlowPatchDocument(PATCH), variables: {} });
            expect(request.requires).toBeUndefined();
            expect(request.sensitive).toBe(true);
        });

        it('applyFlowPatch_sends_the_requested_style', async () => {
            handler.post.mockResolvedValue(reply({ data: { global: { snFlowDesigner: { flow: { triggerInstances: { updates: [] }, actions: { inserts: [], updates: [] }, stages: { inserts: [] } } } } } }));
            const result = await manager.applyFlowPatch(PATCH, LEASE, { style: 'update' });
            expect(result.outcome).toBe('saved');
            expect((handler.post.mock.calls[0][0].json as { query: string }).query).toBe(buildFlowPatchDocument(PATCH, { style: 'update' }));
        });

        it('applyFlowPatch_refuses_a_lease_for_another_flow_before_sending', async () => {
            const other: FlowEditLease = { ...LEASE, flowSysId: '46ab7fd593d51b10aacd7bfdfaba108d', kind: 'acquired' };
            const error = await patchError(manager.applyFlowPatch(PATCH, other));
            expect(error.code).toBe('lease_mismatch');
            expect(error.message).toContain('46ab7fd593d51b10aacd7bfdfaba108d');
            expect(handler.post).not.toHaveBeenCalled();
        });

        it.each([
            [undefined],
            [null],
            [{ flowSysId: FLOW_ID, kind: 'borrowed', obtainedAt: '' }],
            [{ kind: 'acquired', obtainedAt: '' }]
        ])('applyFlowPatch_refuses_without_a_lease %#', async (lease) => {
            const error = await patchError(manager.applyFlowPatch(PATCH, lease as unknown as FlowEditLease));
            expect(error.code).toBe('lease_required');
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('applyFlowPatch_invalid_patch_is_not_sent', async () => {
            const bad = { flowId: FLOW_ID, actions: { insert: [{ ...PATCH.actions?.insert?.[0], order: 1 }] } } as unknown as FlowPatch;
            const error = await patchError(manager.applyFlowPatch(bad, LEASE));
            expect(error.code).toBe('invalid_patch');
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('applyFlowPatch_lease_missing_is_a_typed_error', async () => {
            handler.post.mockResolvedValue(reply(LEASE_MISSING_REPLY));
            const error = await patchError(manager.applyFlowPatch(PATCH, LEASE));
            expect(error.code).toBe('lease_missing');
            expect(error.flowSysId).toBe(FLOW_ID);
            expect(error.messages[0]).toContain('does not have safe edit record');
            expect(handler.post).toHaveBeenCalledTimes(1);
        });

        it('applyFlowPatch_graphql_errors_are_rejected', async () => {
            handler.post.mockResolvedValue(reply(VALIDATION_REPLY));
            const result = await manager.applyFlowPatch(PATCH, LEASE);
            expect(result).toMatchObject({ success: false, outcome: 'rejected' });
            expect(result.errorMessage).toContain("contains a field not in 'global_snFlowDesigner_FlowStage'");
            expect(result.inserted.actions).toEqual([]);
            expect(result.rawResponse).toEqual(VALIDATION_REPLY);
        });

        it('applyFlowPatch_http_400_is_rejected', async () => {
            handler.post.mockRejectedValue(httpError(400));
            const result = await manager.applyFlowPatch(PATCH, LEASE);
            expect(result).toMatchObject({ success: false, outcome: 'rejected', httpStatus: 400 });
            expect(result.errorMessage).not.toContain('Body:');
        });

        it('applyFlowPatch_http_400_from_a_sensitive_failure_is_rejected', async () => {
            handler.post.mockRejectedValue(new Error('Sensitive request failed with status 400; no payload diagnostics retained'));
            const result = await manager.applyFlowPatch(PATCH, LEASE);
            expect(result).toMatchObject({ success: false, outcome: 'rejected', httpStatus: 400 });
            expect(result.errorMessage).not.toContain('Body:');
        });

        it('applyFlowPatch_http_500_from_a_sensitive_failure_is_unknown', async () => {
            handler.post.mockRejectedValue(new Error('Request failed with status 500'));
            const result = await manager.applyFlowPatch(PATCH, LEASE);
            expect(result).toMatchObject({ success: false, outcome: 'unknown', httpStatus: 500 });
            expect(result.errorMessage).toMatch(/may have been applied/);
        });

        it('applyFlowPatch_lease_message_in_an_http_error_is_lease_missing', async () => {
            handler.post.mockRejectedValue(httpError(400, '{"errors":[{"message":"User with ID x does not have safe edit record for flow with ID y"}]}'));
            const error = await patchError(manager.applyFlowPatch(PATCH, LEASE));
            expect(error.code).toBe('lease_missing');
        });

        it.each([
            [new Error('timeout of 60000ms exceeded'), undefined],
            [httpError(502), 502],
            [httpError(500), 500]
        ])('applyFlowPatch_timeout_or_5xx_is_unknown %#', async (failure, httpStatus) => {
            handler.post.mockRejectedValue(failure);
            const result = await manager.applyFlowPatch(PATCH, LEASE);
            expect(result).toMatchObject({ success: false, outcome: 'unknown' });
            expect(result.httpStatus).toBe(httpStatus);
            expect(result.errorMessage).toMatch(/may have been applied/);
        });

        it.each([
            [{ data: { global: { snFlowDesigner: { flow: null } } } }],
            [{ data: null }],
            ['<html>login</html>']
        ])('applyFlowPatch_unreadable_reply_is_unknown %#', async (body) => {
            handler.post.mockResolvedValue(reply(body));
            const result = await manager.applyFlowPatch(PATCH, LEASE);
            expect(result).toMatchObject({ success: false, outcome: 'unknown' });
        });

        it('applyFlowPatch_never_retries', async () => {
            handler.post.mockRejectedValue(new Error('socket hang up'));
            await manager.applyFlowPatch(PATCH, LEASE);
            handler.post.mockRejectedValue(httpError(503));
            await manager.applyFlowPatch(PATCH, LEASE);
            handler.post.mockResolvedValue(reply(VALIDATION_REPLY));
            await manager.applyFlowPatch(PATCH, LEASE);
            expect(handler.post).toHaveBeenCalledTimes(3);
        });

        it('applyFlowPatch_rethrows_a_policy_refusal', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'read-only' });
            handler.post.mockRejectedValue(refusal);
            await expect(manager.applyFlowPatch(PATCH, LEASE)).rejects.toBe(refusal);
        });
    });

    describe('readFlowDefinition', () => {
        /** wire.jsonl entry 32 (GET /api/now/processflow/flow/<id>?sysparm_transaction_scope=global), trimmed. */
        const READ_REPLY = {
            result: {
                data: {
                    id: FLOW_ID,
                    name: FLOW_NAME,
                    triggerInstances: [{ id: '4b6bbfd593d51b10aacd7bfdfaba108b', flowSysId: FLOW_ID, name: 'Created', type: 'record_create', triggerDefinitionId: '798916a0c31322002841b63b12d3ae7c' }],
                    actionInstances: [
                        { id: '0b6bbfd593d51b10aacd7bfdfaba108f', flowSysId: FLOW_ID, order: '1', uiUniqueIdentifier: '4285e9f2-538b-4bf2-8f0a-f1e411ec691a', parent: '', actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8' },
                        { id: '8f6bbfd593d51b10aacd7bfdfaba1090', flowSysId: FLOW_ID, order: '2', uiUniqueIdentifier: 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551', parent: '', actionTypeSysId: 'baf174c8c3c232002841b63b12d3aee4' }
                    ],
                    flowLogicInstances: [],
                    subFlowInstances: [],
                    scope: 'global',
                    status: 'draft',
                    inputs: [{ id: '736bffd593d51b10aacd7bfdfaba104a', label: 'Record', name: 'current', type: 'document_id' }],
                    outputs: [],
                    type: 'flow',
                    stages: {},
                    flowVariables: [],
                    labelCacheAsJsonString: '[{"name":"Created_1.current","label":"Trigger - Created➛Current","type":"document_id","base_type":"document_id","usedInstances":{"c9caa899-afae-4a0b-8aa8-fc2a26fdb551":["record"]}},{"name":"Created_1.current.number","label":"Trigger - Created➛Current➛Number","type":"string","base_type":"string","usedInstances":{"4285e9f2-538b-4bf2-8f0a-f1e411ec691a":["log_message"]}}]'
                },
                errorMessage: '',
                errorCode: 0,
                integrationsPluginActive: false
            }
        };
        /** The `stages` map of wire.jsonl entry 127 (a stage placed inside a lease). */
        const STAGE_MAP = {
            '076d6158-6b26-47bf-8d8c-56ff27c04ca7': {
                id: 'a0db335993d51b10aacd7bfdfaba10e7', stageId: '076d6158-6b26-47bf-8d8c-56ff27c04ca7', componentIndexes: [1], label: 'Spike stage',
                value: 'spike_stage', type: 'standard', duration: '1970-01-01 00:00:00', ancestorStageId: '', ancestorCompId: '', ancestralIfElseLogic: '',
                ancestorArrPos: 0, states: { in_progress: 'In progress', complete: 'Completed', error: 'Error', pending: 'Pending - has not started', skipped: 'Skipped' },
                flow: '46ab7fd593d51b10aacd7bfdfaba108d', alwaysShow: true, order: 1
            }
        };

        it('readFlowDefinition_reads_with_scope_and_normalizes_lists', async () => {
            handler.get.mockResolvedValue(reply(READ_REPLY));
            const result = await manager.readFlowDefinition(FLOW_ID, 'global');

            const request = handler.get.mock.calls[0][0];
            expect(request.path).toBe(`/api/now/processflow/flow/${FLOW_ID}`);
            expect(request.query).toEqual({ sysparm_transaction_scope: 'global' });
            expect(request.sensitive).toBe(true);
            expect(result.success).toBe(true);
            expect(result.actionInstances?.map(a => a['id'])).toEqual(['0b6bbfd593d51b10aacd7bfdfaba108f', '8f6bbfd593d51b10aacd7bfdfaba1090']);
            expect(result.triggerInstances).toHaveLength(1);
            expect(result.flowLogicInstances).toEqual([]);
            expect(result.subFlowInstances).toEqual([]);
            expect(result.flowVariables).toEqual([]);
            expect(result.inputs?.[0]).toMatchObject({ name: 'current' });
            expect(result.outputs).toEqual([]);
            expect(result.stages).toEqual([]);
            expect(result.labelCache?.map(entry => entry['name'])).toEqual(['Created_1.current', 'Created_1.current.number']);
            expect(result.definition?.['name']).toBe(FLOW_NAME);
        });

        it('readFlowDefinition_normalizes_stage_object_to_array', async () => {
            handler.get.mockResolvedValue(reply({ result: { ...READ_REPLY.result, data: { ...READ_REPLY.result.data, stages: STAGE_MAP } } }));
            const result = await manager.readFlowDefinition(FLOW_ID, 'global');
            expect(result.stages).toEqual([STAGE_MAP['076d6158-6b26-47bf-8d8c-56ff27c04ca7']]);
        });

        it('readFlowDefinition_accepts_fallback_list_names', async () => {
            const data = { id: FLOW_ID, scope: 'global', actions: [{ id: 'a' }], flowLogics: [{ id: 'l' }], subflows: [{ id: 's' }],
                flowInputs: [{ id: 'i' }], flowOutputs: [{ id: 'o' }], stages: [{ stageId: 'x' }], label_cache: [{ name: 'n' }] };
            handler.get.mockResolvedValue(reply({ result: { data, errorCode: 0 } }));
            const result = await manager.readFlowDefinition(FLOW_ID, 'global');
            expect(result).toMatchObject({
                success: true, actionInstances: [{ id: 'a' }], flowLogicInstances: [{ id: 'l' }], subFlowInstances: [{ id: 's' }],
                inputs: [{ id: 'i' }], outputs: [{ id: 'o' }], stages: [{ stageId: 'x' }], labelCache: [{ name: 'n' }], triggerInstances: []
            });
        });

        it('readFlowDefinition_requires_scope', async () => {
            await expect(manager.readFlowDefinition(FLOW_ID, '')).rejects.toThrow(/scope is required/);
            await expect(manager.readFlowDefinition(FLOW_ID, undefined as unknown as string)).rejects.toThrow(/scope is required/);
            await expect(manager.readFlowDefinition(FLOW_ID, 'Global')).rejects.toThrow(/not a display name/);
            await expect(manager.readFlowDefinition('not-an-id', 'global')).rejects.toThrow(/32-character/);
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('readFlowDefinition_scope_mismatch_fails', async () => {
            const scope = '0123456789abcdef0123456789abcdef';
            handler.get.mockResolvedValue(reply(READ_REPLY));
            const result = await manager.readFlowDefinition(FLOW_ID, scope);
            expect(result.success).toBe(false);
            expect(result.errorMessage).toContain(`returned scope global, not the requested ${scope}`);
            expect(result.actionInstances).toBeUndefined();
        });

        it('readFlowDefinition_envelope_error_fails', async () => {
            handler.get.mockResolvedValue(reply({ result: { data: null, errorMessage: 'Flow not found', errorCode: 404 } }));
            const result = await manager.readFlowDefinition(FLOW_ID, 'global');
            expect(result).toMatchObject({ success: false });
            expect(result.errorMessage).toContain('Flow not found');
        });

        it('readFlowDefinition_request_failure_is_reported', async () => {
            handler.get.mockRejectedValue(httpError(404));
            const result = await manager.readFlowDefinition(FLOW_ID, 'global');
            expect(result).toMatchObject({ success: false, httpStatus: 404 });
            expect(result.errorMessage).not.toContain('Body:');
        });

        it('readFlowDefinition_rethrows_a_policy_refusal', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'deny' });
            handler.get.mockRejectedValue(refusal);
            await expect(manager.readFlowDefinition(FLOW_ID, 'global')).rejects.toBe(refusal);
        });
    });

    describe('action types (NSE-116)', () => {
        const LOG_ID = '0e0ae8c2531003003bf1d9109ec587c8';
        const UPDATE_RECORD_ID = 'baf174c8c3c232002841b63b12d3aee4';
        /** wire.jsonl entry 2: the sys_hub_action_type_definition lookup for Log (display_value=all). */
        const LOG_ROW = {
            sys_id: { display_value: LOG_ID, value: LOG_ID },
            internal_name: { display_value: 'log', value: 'log' },
            name: { display_value: 'Log', value: 'Log' },
            active: { display_value: 'true', value: 'true' },
            sys_scope: { display_value: 'Global', value: 'global' },
            latest_snapshot: { display_value: '5bc1bcc6531003003bf1d9109ec587d4', value: '5bc1bcc6531003003bf1d9109ec587d4' }
        };
        const SCOPED_ROW = {
            ...LOG_ROW,
            sys_id: { display_value: 'c'.repeat(32), value: 'c'.repeat(32) },
            internal_name: { display_value: 'x_infob_log', value: 'x_infob_log' },
            name: { display_value: 'log', value: 'log' },
            sys_scope: { display_value: 'Infoblox', value: 'd'.repeat(32) }
        };
        /** wire.jsonl entry 3, trimmed to two inputs with a few keys each. */
        const LOG_DEFINITION = {
            result: {
                id: LOG_ID,
                name: 'Log',
                displayName: 'Log',
                scope: 'global',
                outputs: [{ name: '__action_status__', type: 'object' }],
                inputs: [
                    { id: '8f4aa006531003003bf1d9109ec587aa', name: 'log_level', type: 'choice', defaultValue: 'info', mandatory: true,
                        attributes: { element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper' } },
                    { id: 'c34aa006531003003bf1d9109ec587c4', name: 'log_message', type: 'string', defaultValue: '', mandatory: true,
                        attributes: { element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper' } }
                ]
            }
        };

        it('resolve_by_name_single_match', async () => {
            handler.get.mockResolvedValue(reply({ result: [LOG_ROW] }));
            const resolved = await manager.resolveActionType('Log');
            expect(resolved).toEqual({
                success: true, sysId: LOG_ID, name: 'Log', internalName: 'log', scope: 'global',
                latestSnapshot: '5bc1bcc6531003003bf1d9109ec587d4'
            });
            const request = handler.get.mock.calls[0][0];
            expect(request.path).toBe('/api/now/table/sys_hub_action_type_definition');
            expect(request.query).toEqual({
                sysparm_query: 'name=Log^ORf_name=Log^active=true',
                sysparm_limit: '20',
                sysparm_display_value: 'all',
                sysparm_fields: 'sys_id,name,f_name,fName,internal_name,sys_scope,active,published,latest_snapshot',
                sysparm_exclude_reference_link: 'true'
            });
        });

        it('resolve_by_name_ambiguous_lists_candidates', async () => {
            handler.get.mockResolvedValue(reply({ result: [LOG_ROW, SCOPED_ROW] }));
            const resolved = await manager.resolveActionType('LOG');
            expect(resolved.success).toBe(false);
            expect(resolved.sysId).toBeUndefined();
            expect(resolved.candidates).toEqual([
                { sysId: LOG_ID, internalName: 'log', scope: 'Global' },
                { sysId: 'c'.repeat(32), internalName: 'x_infob_log', scope: 'Infoblox' }
            ]);
            expect(resolved.errorMessage).toContain(`${LOG_ID} (log, scope Global); ${'c'.repeat(32)} (x_infob_log, scope Infoblox)`);
        });

        it('resolve_not_found', async () => {
            const other = { ...LOG_ROW, name: { display_value: 'Log Extended', value: 'Log Extended' } };
            handler.get.mockResolvedValue(reply({ result: [other] }));
            expect(await manager.resolveActionType('Log')).toEqual({ success: false, errorMessage: 'Published action type not found: Log' });
        });

        it('resolve_unpublished_refused', async () => {
            handler.get.mockResolvedValue(reply({ result: [{ ...LOG_ROW, published: { display_value: 'false', value: 'false' } }] }));
            expect(await manager.resolveActionType('Log')).toEqual({ success: false, errorMessage: 'Action type is not published: Log' });
        });

        it('resolve_by_sys_id_reads_row', async () => {
            handler.get.mockResolvedValue(reply({ result: [{ ...LOG_ROW, active: { display_value: 'false', value: 'false' } }] }));
            const inactive = await manager.resolveActionType(LOG_ID.toUpperCase());
            expect(inactive).toMatchObject({ success: false, errorMessage: `Action type is not published: ${LOG_ID.toUpperCase()}` });
            expect(handler.get.mock.calls[0][0].query).toMatchObject({ sysparm_query: `sys_id=${LOG_ID}`, sysparm_limit: '2' });

            handler.get.mockResolvedValue(reply({ result: [] }));
            expect(await manager.resolveActionType(UPDATE_RECORD_ID)).toEqual({ success: false, errorMessage: `Action type not found: ${UPDATE_RECORD_ID}` });

            handler.get.mockResolvedValue(reply({ result: [LOG_ROW] }));
            expect(await manager.resolveActionType(LOG_ID)).toMatchObject({ success: true, sysId: LOG_ID });
        });

        it('resolve_refuses_metacharacters', async () => {
            for (const name of ['Log^ORname=x', 'Lo*', 'a=b', 'a,b', '', '  ', 'a\nb']) {
                await expect(manager.resolveActionType(name)).rejects.toThrow(/Refusing to look up an action type/);
            }
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('resolve_read_failure_is_reported_and_refusal_rethrown', async () => {
            handler.get.mockRejectedValue(httpError(403));
            const failed = await manager.resolveActionType('Log');
            expect(failed).toMatchObject({ success: false, httpStatus: 403 });
            expect(failed.errorMessage).not.toContain('Body:');
            const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'deny' });
            handler.get.mockRejectedValue(refusal);
            await expect(manager.resolveActionType('Log')).rejects.toBe(refusal);
        });

        it('schema_read_uses_scope', async () => {
            handler.get.mockResolvedValue(reply(LOG_DEFINITION));
            const scope = '0123456789abcdef0123456789abcdef';
            const result = await manager.readActionDefinition(LOG_ID, scope);
            const request = handler.get.mock.calls[0][0];
            expect(request.path).toBe(`/api/now/processflow/action/action_types/${LOG_ID}`);
            expect(request.query).toEqual({ sysparm_transaction_scope: scope });
            expect(result.success).toBe(true);
            expect(result.name).toBe('Log');
            expect(result.schema?.map(entry => [entry.name, entry.default])).toEqual([['log_level', 'info'], ['log_message', '']]);
            expect(result.outputs).toEqual([{ name: '__action_status__', type: 'object' }]);
            expect(result.metadata).toBeUndefined();
        });

        it('schema_read_empty_is_failure', async () => {
            handler.get.mockResolvedValue(reply({ result: { id: LOG_ID, name: 'Log', inputs: [] } }));
            const result = await manager.readActionDefinition(LOG_ID, 'global');
            expect(result).toMatchObject({ success: false, errorMessage: `Action type ${LOG_ID} returned no input schema` });
        });

        it('schema_read_validates_before_sending', async () => {
            await expect(manager.readActionDefinition('Log', 'global')).rejects.toThrow(/32-character/);
            await expect(manager.readActionDefinition(LOG_ID, 'Global')).rejects.toThrow(/not a display name/);
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('schema_read_failure_is_reported', async () => {
            handler.get.mockRejectedValue(httpError(404));
            expect(await manager.readActionDefinition(LOG_ID, 'global')).toMatchObject({ success: false, httpStatus: 404 });
            handler.get.mockResolvedValue(reply({ result: { errorCode: 500, errorMessage: 'boom' } }));
            const enveloped = await manager.readActionDefinition(LOG_ID, 'global');
            expect(enveloped.success).toBe(false);
            expect(enveloped.errorMessage).toContain('boom');
        });
    });
});

/* eslint-disable max-len */
// NSE-117 fixtures (wire.jsonl, dev528548)

/** wire.jsonl entry 0: sys_hub_trigger_definition lookup for record_create (display_value=all). */
const TRG_WIRE_0_DEFINITION = {
    result: [
        {"sys_id": {"display_value": "798916a0c31322002841b63b12d3ae7c", "value": "798916a0c31322002841b63b12d3ae7c"}, "name": {"display_value": "Created", "value": "Created"}, "active": {"display_value": "true", "value": "true"}, "type": {"display_value": "record_create", "value": "record_create"}, "category": {"display_value": "Record", "value": "8886dd64c3d322002841b63b12d3aed4"}}
    ]
};

/** wire.jsonl entry 1: sys_hub_trigger_output rows of the record_create definition. */
const TRG_WIRE_1_OUTPUTS = {
    result: [
        {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "1e9b880ec37432002841b63b12d3ae89", "value": "1e9b880ec37432002841b63b12d3ae89"}, "column_label": {"display_value": null, "value": "Current"}, "label": {"display_value": "Current", "value": "Current"}, "internal_type": {"display_value": "Document ID", "value": "document_id"}, "element": {"display_value": "current", "value": "current"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "200", "value": "200"}},
        {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "42aa40cac33432002841b63b12d3aea6", "value": "42aa40cac33432002841b63b12d3aea6"}, "column_label": {"display_value": null, "value": "table_name"}, "label": {"display_value": "Table Name", "value": "Table Name"}, "internal_type": {"display_value": "Table Name", "value": "table_name"}, "element": {"display_value": "table_name", "value": "table_name"}, "order": {"display_value": "101", "value": "101"}, "max_length": {"display_value": "200", "value": "200"}},
        {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "788cb3f2c33332002841b63b12d3ae6a", "value": "788cb3f2c33332002841b63b12d3ae6a"}, "column_label": {"display_value": null, "value": "table_name"}, "label": {"display_value": "Run Start Time", "value": "Run Start Time"}, "internal_type": {"display_value": "Date/Time", "value": "glide_date_time"}, "element": {"display_value": "run_start_time", "value": "run_start_time"}, "order": {"display_value": "110", "value": "110"}, "max_length": {"display_value": "200", "value": "200"}},
        {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "bdd0520777133010ecf06097bd5a9918", "value": "bdd0520777133010ecf06097bd5a9918"}, "column_label": {"display_value": null, "value": "Run Start Date/Time"}, "label": {"display_value": "Run Start Date/Time", "value": "Run Start Date/Time"}, "internal_type": {"display_value": "Date/Time", "value": "glide_date_time"}, "element": {"display_value": "run_start_date_time", "value": "run_start_date_time"}, "order": {"display_value": "110", "value": "110"}, "max_length": {"display_value": "200", "value": "200"}}
    ]
};

/** wire.jsonl entry 7: sys_hub_trigger_input rows of the record_create definition. */
const TRG_WIRE_7_INPUTS = {
    result: [
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "Table"}, "default_value": {"display_value": "", "value": ""}, "label": {"display_value": "Table", "value": "Table"}, "mandatory": {"display_value": "true", "value": "true"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "cfca92e0c31322002841b63b12d3ae00", "value": "cfca92e0c31322002841b63b12d3ae00"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "filter_table_source=RECORD_WATCHER_RESTRICTED", "value": "filter_table_source=RECORD_WATCHER_RESTRICTED"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "", "value": ""}, "internal_type": {"display_value": "Table Name", "value": "table_name"}, "element": {"display_value": "table", "value": "table"}, "order": {"display_value": "1", "value": "1"}, "max_length": {"display_value": "80", "value": "80"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_on_extended"}, "default_value": {"display_value": "false", "value": "false"}, "label": {"display_value": "Run On Extended Tables", "value": "Run On Extended Tables"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "11ffbef2072200103bf10705afd300c2", "value": "11ffbef2072200103bf10705afd300c2"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "Dropdown without -- None -- (must specify a default value)", "value": "3"}, "internal_type": {"display_value": "Choice", "value": "choice"}, "element": {"display_value": "run_on_extended", "value": "run_on_extended"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "40", "value": "40"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_when_setting"}, "default_value": {"display_value": "both", "value": "both"}, "label": {"display_value": "Run When Session Setting", "value": "Run When Session Setting"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "1e4859f3c7002300f4eba1425a9763f9", "value": "1e4859f3c7002300f4eba1425a9763f9"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "Dropdown without -- None -- (must specify a default value)", "value": "3"}, "internal_type": {"display_value": "Choice", "value": "choice"}, "element": {"display_value": "run_when_setting", "value": "run_when_setting"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "40", "value": "40"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_flow_in"}, "default_value": {"display_value": "any", "value": "any"}, "label": {"display_value": "Run flow In", "value": "Run flow In"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "3f1b9e4e0f103300b599bca2ff767e21", "value": "3f1b9e4e0f103300b599bca2ff767e21"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "Dropdown without -- None -- (must specify a default value)", "value": "3"}, "internal_type": {"display_value": "Choice", "value": "choice"}, "element": {"display_value": "run_flow_in", "value": "run_flow_in"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "40", "value": "40"}},
        {"use_dependent_field": {"display_value": "true", "value": "true"}, "column_label": {"display_value": null, "value": "Condition"}, "default_value": {"display_value": "", "value": ""}, "label": {"display_value": "Condition", "value": "Condition"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "66aadea0c31322002841b63b12d3aebf", "value": "66aadea0c31322002841b63b12d3aebf"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "modelDependent=trigger_inputs,wants_to_add_conditions=true", "value": "modelDependent=trigger_inputs,wants_to_add_conditions=true"}, "dependent_on_field": {"display_value": "table", "value": "table"}, "choice": {"display_value": "", "value": ""}, "internal_type": {"display_value": "Conditions", "value": "conditions"}, "element": {"display_value": "condition", "value": "condition"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "4,000", "value": "4000"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_when_user_setting"}, "default_value": {"display_value": "any", "value": "any"}, "label": {"display_value": "Run When User Setting", "value": "Run When User Setting"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "ed7a5537c7002300f4eba1425a976391", "value": "ed7a5537c7002300f4eba1425a976391"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "Dropdown without -- None -- (must specify a default value)", "value": "3"}, "internal_type": {"display_value": "Choice", "value": "choice"}, "element": {"display_value": "run_when_user_setting", "value": "run_when_user_setting"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "40", "value": "40"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_when_user_list"}, "default_value": {"display_value": "", "value": ""}, "label": {"display_value": "Run When User List", "value": "Run When User List"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "User", "value": "sys_user"}, "sys_id": {"display_value": "f89c5177c7002300f4eba1425a976385", "value": "f89c5177c7002300f4eba1425a976385"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "", "value": ""}, "internal_type": {"display_value": "List", "value": "glide_list"}, "element": {"display_value": "run_when_user_list", "value": "run_when_user_list"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "4,000", "value": "4000"}}
    ]
};

/** wire.jsonl entry 8: sys_db_object name=incident. */
const TRG_WIRE_8_INCIDENT = {
    result: [
        {"name": {"display_value": "incident", "value": "incident"}, "super_class": {"display_value": "Task", "value": "1727030b60601310850b62161f06bb89"}, "label": {"display_value": "Incident", "value": "Incident"}}
    ]
};

/** wire.jsonl entry 9: sys_dictionary name=incident^display=true (none). */
const TRG_WIRE_9_INCIDENT_DISPLAY = { result: [] };

/** wire.jsonl entry 10: sys_db_object for incident's super_class (task). */
const TRG_WIRE_10_TASK = {
    result: [
        {"name": {"display_value": "task", "value": "task"}, "super_class": {"display_value": "", "value": ""}}
    ]
};

/** wire.jsonl entry 11: sys_dictionary name=task^display=true. */
const TRG_WIRE_11_TASK_DISPLAY = {
    result: [
        {"element": {"display_value": "number", "value": "number"}}
    ]
};

/** The trigger insert object inside wire.jsonl entry 27 (the accepted creation mutation), verbatim. */
const TRG_WIRE_27_TRIGGER_LITERAL = "{flowSysId: \"a96b7fd593d51b10aacd7bfdfaba1062\", name: \"Created\", type: \"record_create\", triggerType: \"Record\", triggerDefinitionId: \"798916a0c31322002841b63b12d3ae7c\", metadata: \"{}\", inputs: [{name: \"table\", value: {schemaless: false, schemalessValue: \"\", value: \"incident\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"Incident\"}, displayField: \"number\", scriptActive: false, label: \"Table\", internalType: \"table_name\", fromTemplate: false, order: 1, valueSysId: \"\", mandatory: true, parameter: {id: \"cfca92e0c31322002841b63b12d3ae00\", label: \"Table\", name: \"table\", type: \"table_name\", hint: \"\", order: 1, extended: false, mandatory: true, readonly: false, maxsize: 80, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"filter_table_source=RECORD_WATCHER_RESTRICTED\"}}, {name: \"run_on_extended\", value: {schemaless: false, schemalessValue: \"\", value: \"false\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"false\"}, displayField: \"\", scriptActive: false, label: \"Run On Extended Tables\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"11ffbef2072200103bf10705afd300c2\", label: \"Run On Extended Tables\", name: \"run_on_extended\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"false\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"run_when_setting\", value: {schemaless: false, schemalessValue: \"\", value: \"both\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"both\"}, displayField: \"\", scriptActive: false, label: \"Run When Session Setting\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"1e4859f3c7002300f4eba1425a9763f9\", label: \"Run When Session Setting\", name: \"run_when_setting\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"both\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"run_flow_in\", value: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayField: \"\", scriptActive: false, label: \"Run flow In\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"3f1b9e4e0f103300b599bca2ff767e21\", label: \"Run flow In\", name: \"run_flow_in\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"any\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"condition\", value: {schemaless: false, schemalessValue: \"\", value: \"short_descriptionSTARTSWITHnexspike-flow-20261221041230\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"short_descriptionSTARTSWITHnexspike-flow-20261221041230\"}, displayField: \"\", scriptActive: false, label: \"Condition\", internalType: \"conditions\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"66aadea0c31322002841b63b12d3aebf\", label: \"Condition\", name: \"condition\", type: \"conditions\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 4000, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", use_dependent: true, dependent_on: \"table\", show_ref_finder: false, local: false, attributes: \"modelDependent=trigger_inputs,wants_to_add_conditions=true\"}}, {name: \"run_when_user_setting\", value: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayField: \"\", scriptActive: false, label: \"Run When User Setting\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"ed7a5537c7002300f4eba1425a976391\", label: \"Run When User Setting\", name: \"run_when_user_setting\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"any\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"run_when_user_list\", value: {schemaless: false, schemalessValue: \"\", value: \"\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"\"}, displayField: \"\", scriptActive: false, label: \"Run When User List\", internalType: \"glide_list\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"f89c5177c7002300f4eba1425a976385\", label: \"Run When User List\", name: \"run_when_user_list\", type: \"glide_list\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 4000, children: [], reference: \"User\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}]}";

// ================================================================
// NSE-117: trigger definitions, templates, inputs, catalog variables
// ================================================================

describe('FlowAuthoringManager triggers (NSE-117)', () => {
    let manager: FlowAuthoringManager;
    let handler: MockRequestHandler;

    const TRG_FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
    const TRG_CONDITION = 'short_descriptionSTARTSWITHnexspike-flow-20261221041230';
    const TRG_DEFINITION_ID = '798916a0c31322002841b63b12d3ae7c';
    const TRG_TEMPLATE_ID = '0123456789abcdef0123456789abcdef';
    const TRG_PUBLISHED_ID = 'fedcba9876543210fedcba9876543210';
    const TRG_CATALOG_ITEM = '060f3afa3731300054b6a3549dbe5d3e';

    function trgReply(body: unknown, status = 200): IHttpResponse<unknown> {
        return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
    }

    /** Answer Table API reads by `<table> <sysparm_query>`, as the spike saw them. */
    function routeTableReads(routes: Record<string, unknown>): void {
        handler.get.mockImplementation(async (request: HTTPRequest) => {
            const table = request.path.replace('/api/now/table/', '');
            const query = (request.query as Record<string, string> | null)?.sysparm_query ?? '';
            const key = `${table} ${query}`;
            if (key in routes) return trgReply(routes[key]);
            if (request.path in routes) return trgReply(routes[request.path]);
            throw new Error(`unexpected GET ${key}`);
        });
    }

    const RECORD_CREATE_ROUTES: Record<string, unknown> = {
        'sys_hub_trigger_definition type=record_create^active=true': TRG_WIRE_0_DEFINITION,
        [`sys_hub_trigger_input name=var__m_sys_hub_trigger_input_${TRG_DEFINITION_ID}^ORDERBYorder`]: TRG_WIRE_7_INPUTS,
        [`sys_hub_trigger_output name=var__m_sys_hub_trigger_output_${TRG_DEFINITION_ID}^ORDERBYorder`]: TRG_WIRE_1_OUTPUTS,
        'sys_db_object name=incident': TRG_WIRE_8_INCIDENT,
        'sys_dictionary name=incident^display=true': TRG_WIRE_9_INCIDENT_DISPLAY,
        'sys_db_object sys_id=1727030b60601310850b62161f06bb89': TRG_WIRE_10_TASK,
        'sys_dictionary name=task^display=true': TRG_WIRE_11_TASK_DISPLAY
    };

    const PUBLISHED_TEMPLATE = {
        result: {
            data: {
                id: TRG_TEMPLATE_ID,
                name: 'Incident created (template)',
                type: 'record_create',
                state: 'published',
                publishedTriggerId: TRG_PUBLISHED_ID,
                triggerDefinition: TRG_DEFINITION_ID,
                category: '8886dd64c3d322002841b63b12d3aed4',
                triggerValues: [
                    { name: 'table', label: 'Table', type: 'table_name', displayValue: 'Incident', value: 'incident' },
                    { name: 'condition', label: 'Condition', type: 'conditions', displayValue: '', value: '' },
                    { name: 'run_flow_in', label: 'run_flow_in', type: 'choice', displayValue: 'Run flow in background (default)', value: 'background' }
                ]
            },
            errorCode: 0,
            errorMessage: ''
        }
    };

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

    describe('resolveTriggerDefinition', () => {
        it('definition_query_uses_type_and_active', async () => {
            handler.get.mockResolvedValue(trgReply(TRG_WIRE_0_DEFINITION));
            const definition = await manager.resolveTriggerDefinition('record_create');
            expect(handler.get).toHaveBeenCalledTimes(1);
            const request = handler.get.mock.calls[0][0];
            expect(request.path).toBe('/api/now/table/sys_hub_trigger_definition');
            expect(request.query).toEqual({
                sysparm_query: 'type=record_create^active=true',
                sysparm_limit: '5',
                sysparm_display_value: 'all',
                sysparm_fields: 'sys_id,name,type,active,category',
                sysparm_exclude_reference_link: 'true'
            });
            expect(definition).toEqual({ sysId: TRG_DEFINITION_ID, name: 'Created', type: 'record_create', triggerType: 'Record' });
        });

        it('category_display_value_used', async () => {
            const row = { ...TRG_WIRE_0_DEFINITION.result[0], type: { display_value: 'daily', value: 'daily' },
                category: { display_value: 'Scheduled', value: 'aa6d5a24c3d322002841b63b12d3ae80' } };
            handler.get.mockResolvedValue(trgReply({ result: [row] }));
            expect((await manager.resolveTriggerDefinition('daily')).triggerType).toBe('Scheduled');

            handler.get.mockResolvedValue(trgReply({ result: [{ ...row, category: { display_value: '', value: '' } }] }));
            await expect(manager.resolveTriggerDefinition('daily')).rejects.toThrow('no resolvable trigger category');
        });

        it('definition_ambiguous_throws', async () => {
            handler.get.mockResolvedValue(trgReply({ result: [TRG_WIRE_0_DEFINITION.result[0], TRG_WIRE_0_DEFINITION.result[0]] }));
            await expect(manager.resolveTriggerDefinition('record_create')).rejects.toThrow('Trigger definition is ambiguous: record_create');
            handler.get.mockResolvedValue(trgReply({ result: [] }));
            await expect(manager.resolveTriggerDefinition('record_create')).rejects.toThrow('Trigger definition not found or inactive: record_create');
        });

        it('unsupported_types_send_nothing', async () => {
            await expect(manager.resolveTriggerDefinition('rest')).rejects.toThrow(/no resolvable trigger category/);
            await expect(manager.resolveTriggerDefinition('analytics')).rejects.toThrow(/inactive on this instance/);
            await expect(manager.resolveTriggerDefinition('type=x^ORtype=y')).rejects.toThrow(/no verified creation contract/);
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('read_failure_does_not_leak_body_and_refusal_passes_through', async () => {
            handler.get.mockRejectedValue(new Error('Error during request. Status: 500 Body: {"secret":"row"}'));
            await expect(manager.resolveTriggerDefinition('daily')).rejects.toThrow(/^Reading sys_hub_trigger_definition failed: Error during request. Status: 500$/);
            const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'deny' });
            handler.get.mockRejectedValue(refusal);
            await expect(manager.resolveTriggerDefinition('daily')).rejects.toBe(refusal);
        });
    });

    describe('declared inputs, outputs and table', () => {
        it('input_query_uses_name_prefix', async () => {
            handler.get.mockResolvedValue(trgReply(TRG_WIRE_7_INPUTS));
            const inputs = await manager.readTriggerInputDefinitions(TRG_DEFINITION_ID);
            const request = handler.get.mock.calls[0][0];
            expect(request.path).toBe('/api/now/table/sys_hub_trigger_input');
            expect(request.query).toMatchObject({
                sysparm_query: `name=var__m_sys_hub_trigger_input_${TRG_DEFINITION_ID}^ORDERBYorder`,
                sysparm_limit: '200',
                sysparm_display_value: 'all',
                sysparm_fields: 'sys_id,element,label,column_label,internal_type,mandatory,order,max_length,default_value,attributes,choice,reference,use_dependent_field,dependent_on_field,read_only,hint'
            });
            expect(inputs.map(input => input.name)).toEqual(['table', 'run_on_extended', 'run_when_setting', 'run_flow_in', 'condition',
                'run_when_user_setting', 'run_when_user_list']);
            await expect(manager.readTriggerInputDefinitions('not-an-id')).rejects.toThrow(/32-character/);
            expect(handler.get).toHaveBeenCalledTimes(1);
        });

        it('output_query_uses_name_prefix', async () => {
            handler.get.mockResolvedValue(trgReply(TRG_WIRE_1_OUTPUTS));
            const outputs = await manager.readTriggerOutputDefinitions(TRG_DEFINITION_ID);
            expect(handler.get.mock.calls[0][0].query).toMatchObject({
                sysparm_query: `name=var__m_sys_hub_trigger_output_${TRG_DEFINITION_ID}^ORDERBYorder`,
                sysparm_fields: 'sys_id,element,label,column_label,internal_type,order,max_length,reference'
            });
            expect(outputs.map(output => `${output.name}:${output.type}`)).toEqual(
                ['current:document_id', 'table_name:table_name', 'run_start_time:glide_date_time', 'run_start_date_time:glide_date_time']);
        });

        it('table_descriptor_walks_super_class', async () => {
            routeTableReads(RECORD_CREATE_ROUTES);
            await expect(manager.readTableDescriptor('incident')).resolves.toEqual({ table: 'incident', label: 'Incident', displayField: 'number' });
            expect(handler.get.mock.calls.map(call => `${call[0].path} ${(call[0].query as Record<string, string>).sysparm_query}`)).toEqual([
                '/api/now/table/sys_db_object name=incident',
                '/api/now/table/sys_dictionary name=incident^display=true',
                '/api/now/table/sys_db_object sys_id=1727030b60601310850b62161f06bb89',
                '/api/now/table/sys_dictionary name=task^display=true'
            ]);
            expect(handler.get.mock.calls[0][0].query).toMatchObject({ sysparm_limit: '2', sysparm_fields: 'name,label,super_class' });
            expect(handler.get.mock.calls[1][0].query).toMatchObject({ sysparm_limit: '5', sysparm_fields: 'element' });
        });

        it('table_descriptor_refusals', async () => {
            await expect(manager.readTableDescriptor('incident^ORname=x')).rejects.toThrow(/letters, digits and underscores/);
            expect(handler.get).not.toHaveBeenCalled();
            routeTableReads({ 'sys_db_object name=nope': { result: [] } });
            await expect(manager.readTableDescriptor('nope')).rejects.toThrow('Table not found: nope.');
            routeTableReads({
                'sys_db_object name=solo': { result: [{ name: { value: 'solo' }, label: { display_value: 'Solo', value: 'Solo' }, super_class: { value: '' } }] },
                'sys_dictionary name=solo^display=true': { result: [] }
            });
            await expect(manager.readTableDescriptor('solo')).resolves.toEqual({ table: 'solo', label: 'Solo', displayField: '' });
        });
    });

    describe('templates', () => {
        it('template_resolved_by_name_through_hub_trigger', async () => {
            handler.get.mockImplementation(async (request: HTTPRequest) => {
                if (request.path === '/api/now/table/sys_hub_trigger_template') return trgReply({ result: [{ sys_id: TRG_TEMPLATE_ID, name: 'Incident created (template)' }] });
                if (request.path === `/api/now/hub/trigger/${TRG_TEMPLATE_ID}`) return trgReply(PUBLISHED_TEMPLATE);
                throw new Error(`unexpected GET ${request.path}`);
            });
            const definition = await manager.resolveTriggerTemplate('Incident created (template)');
            expect(handler.get.mock.calls[0][0].query).toMatchObject({ sysparm_query: 'name=Incident created (template)', sysparm_limit: '2', sysparm_fields: 'sys_id,name' });
            expect(handler.get.mock.calls[0][0].sensitive).toBe(true);
            expect(handler.get.mock.calls[1][0].query).toEqual({ draft: 'false', recordClassName: 'sys_hub_trigger_template' });
            expect(handler.get.mock.calls[1][0].sensitive).toBe(true);
            expect(definition).toMatchObject({ sysId: TRG_TEMPLATE_ID, type: 'record_create', publishedVersion: TRG_PUBLISHED_ID,
                isTemplate: true, baseDefinitionSysId: TRG_DEFINITION_ID, triggerType: '8886dd64c3d322002841b63b12d3aed4' });
            expect(definition.triggerValues).toHaveLength(3);
        });

        it('template_record_type_defaults_to_Record_category', async () => {
            const data = { ...PUBLISHED_TEMPLATE.result.data, category: '' };
            handler.get.mockResolvedValue(trgReply({ result: { data } }));
            expect((await manager.resolveTriggerTemplate(TRG_TEMPLATE_ID)).triggerType).toBe('Record');
            expect(handler.get).toHaveBeenCalledTimes(1);
        });

        it('template_unpublished_refused', async () => {
            const data = { ...PUBLISHED_TEMPLATE.result.data, publishedTriggerId: '', state: 'draft' };
            handler.get.mockResolvedValue(trgReply({ result: { data } }));
            await expect(manager.resolveTriggerTemplate(TRG_TEMPLATE_ID)).rejects.toThrow(/is not published/);
        });

        it('template_name_lookup_refusals', async () => {
            await expect(manager.resolveTriggerTemplate('a*')).rejects.toThrow(/wildcard/);
            expect(handler.get).not.toHaveBeenCalled();
            handler.get.mockResolvedValue(trgReply({ result: [{ sys_id: TRG_TEMPLATE_ID }, { sys_id: TRG_PUBLISHED_ID }] }));
            await expect(manager.resolveTriggerTemplate('dup')).rejects.toThrow(/ambiguous/);
            handler.get.mockResolvedValue(trgReply({ result: [] }));
            await expect(manager.resolveTriggerTemplate('none')).rejects.toThrow(/not found/);
        });
    });

    describe('buildTrigger', () => {
        it('reproduces_the_wire_27_trigger_insert', async () => {
            routeTableReads(RECORD_CREATE_ROUTES);
            const build = await manager.buildTrigger(TRG_FLOW_ID, { type: 'record_create', table: 'incident', condition: TRG_CONDITION });
            expect(toGraphQLInputObject(build.insert as unknown as Record<string, unknown>)).toBe(TRG_WIRE_27_TRIGGER_LITERAL);
            expect(build.definition.sysId).toBe(TRG_DEFINITION_ID);
            expect(build.outputs.map(output => output.name)).toContain('current');
            expect(handler.post).not.toHaveBeenCalled();
            expect(handler.put).not.toHaveBeenCalled();
            expect(handler.delete).not.toHaveBeenCalled();
        });

        it('template_build_uses_template_id_published_version_and_base_outputs', async () => {
            handler.get.mockImplementation(async (request: HTTPRequest) => {
                if (request.path === `/api/now/hub/trigger/${TRG_TEMPLATE_ID}`) return trgReply(PUBLISHED_TEMPLATE);
                if (request.path === '/api/now/table/sys_hub_trigger_output') return trgReply(TRG_WIRE_1_OUTPUTS);
                throw new Error(`unexpected GET ${request.path}`);
            });
            const build = await manager.buildTrigger(TRG_FLOW_ID, { template: TRG_TEMPLATE_ID, condition: 'priority=1' });
            expect(build.insert).toMatchObject({ triggerDefinitionId: TRG_TEMPLATE_ID, publishedVersion: TRG_PUBLISHED_ID, type: 'record_create', metadata: '{}' });
            expect(build.insert.inputs.every(input => input.fromTemplate)).toBe(true);
            expect(build.insert.inputs.find(input => input.name === 'condition')?.value.value).toBe('priority=1');
            expect((handler.get.mock.calls[1][0].query as Record<string, string>).sysparm_query)
                .toBe(`name=var__m_sys_hub_trigger_output_${TRG_DEFINITION_ID}^ORDERBYorder`);
            expect(build.outputs).toHaveLength(4);
        });

        it('shortcut_without_declared_input_refused', async () => {
            const dailyId = 'aa6d5a24c3d322002841b63b12d3ae81';
            routeTableReads({
                'sys_hub_trigger_definition type=daily^active=true': { result: [{ sys_id: { value: dailyId }, name: { display_value: 'Daily', value: 'Daily' },
                    type: { value: 'daily' }, category: { display_value: 'Scheduled', value: 'aa6d5a24c3d322002841b63b12d3ae80' } }] },
                [`sys_hub_trigger_input name=var__m_sys_hub_trigger_input_${dailyId}^ORDERBYorder`]: { result: [
                    { sys_id: { value: 'bb6d5a24c3d322002841b63b12d3ae82' }, element: { value: 'time' }, label: { display_value: 'Time' },
                        internal_type: { display_value: 'Time', value: 'glide_time' }, mandatory: { value: 'true' }, default_value: { value: '1970-01-01 08:00:00' },
                        order: { value: '1' } }
                ] },
                [`sys_hub_trigger_output name=var__m_sys_hub_trigger_output_${dailyId}^ORDERBYorder`]: { result: [] }
            });
            await expect(manager.buildTrigger(TRG_FLOW_ID, { type: 'daily', table: 'incident' })).rejects.toThrow('Trigger daily does not declare a table input.');
            await expect(manager.buildTrigger(TRG_FLOW_ID, { type: 'daily', condition: 'priority=1' })).rejects.toThrow('Trigger daily does not declare a condition input.');
            const build = await manager.buildTrigger(TRG_FLOW_ID, { type: 'daily' });
            expect(build.insert).toMatchObject({ name: 'Daily', type: 'daily', triggerType: 'Scheduled', triggerDefinitionId: dailyId });
            expect(build.insert.inputs.map(input => [input.name, input.value.value])).toEqual([['time', '1970-01-01 08:00:00']]);
        });

        it('invalid_spec_sends_nothing', async () => {
            await expect(manager.buildTrigger('nope', { type: 'record_create' })).rejects.toThrow(/32-character/);
            await expect(manager.buildTrigger(TRG_FLOW_ID, { type: 'record_create', template: 'x' })).rejects.toThrow(/either template or type/);
            await expect(manager.buildTrigger(TRG_FLOW_ID, { type: 'rest' })).rejects.toThrow(/no resolvable trigger category/);
            expect(handler.get).not.toHaveBeenCalled();
        });
    });

    describe('readCatalogItemVariables', () => {
        it('catalog_variables_post_declares_read_only', async () => {
            handler.post.mockResolvedValue(trgReply({ result: { data: { availableList: [
                { id: 'aaaa0000aaaa0000aaaa0000aaaa0001', name: 'requested_for', label: 'Requested for', type: 'reference', mandatory: true, readonly: false },
                { id: 'aaaa0000aaaa0000aaaa0000aaaa0002', name: 'reason', label: 'Reason', type: 'string', mandatory: 'false', readonly: 'true' }
            ] }, errorCode: 0, errorMessage: '' } }));
            const result = await manager.readCatalogItemVariables(TRG_FLOW_ID, TRG_CATALOG_ITEM);
            const request = handler.post.mock.calls[0][0];
            expect(request.path).toBe(`/api/now/processflow/flow/${TRG_FLOW_ID}/service_get_catalog_variables`);
            expect(request.query).toEqual({ sysparm_transaction_scope: 'global' });
            expect(request.json).toEqual({ flow_catalog_model: TRG_CATALOG_ITEM, includeMultiRowVariableSets: true, selectedVariables: '' });
            expect(request.requires).toBe(READ_ONLY);
            expect(request.sensitive).toBe(true);
            expect(result).toEqual({
                success: true,
                variables: [
                    { id: 'aaaa0000aaaa0000aaaa0000aaaa0001', name: 'requested_for', label: 'Requested for', type: 'reference', mandatory: true, readonly: false },
                    { id: 'aaaa0000aaaa0000aaaa0000aaaa0002', name: 'reason', label: 'Reason', type: 'string', mandatory: false, readonly: true }
                ],
                catalogVariablesInput: 'aaaa0000aaaa0000aaaa0000aaaa0001,aaaa0000aaaa0000aaaa0000aaaa0002'
            });
        });

        it('catalog_variables_missing_list_fails', async () => {
            handler.post.mockResolvedValue(trgReply({ result: { data: {}, errorCode: 0, errorMessage: '' } }));
            const result = await manager.readCatalogItemVariables(TRG_FLOW_ID, TRG_CATALOG_ITEM);
            expect(result.success).toBe(false);
            expect(result.errorMessage).toMatch(/no availableList/);

            handler.post.mockRejectedValue(new Error('Error during request. Status: 404 Body: {"x":1}'));
            const failed = await manager.readCatalogItemVariables(TRG_FLOW_ID, TRG_CATALOG_ITEM);
            expect(failed).toMatchObject({ success: false, httpStatus: 404 });
            expect(failed.errorMessage).not.toContain('Body');
        });

        it('catalog_variables_invalid_ids_send_nothing', async () => {
            await expect(manager.readCatalogItemVariables(TRG_FLOW_ID, 'item')).rejects.toThrow(/Catalog item sys_id/);
            await expect(manager.readCatalogItemVariables(TRG_FLOW_ID, TRG_CATALOG_ITEM, 'Global')).rejects.toThrow(/not a display name/);
            expect(handler.post).not.toHaveBeenCalled();
        });
    });

    describe('listTriggerCatalog', () => {
        it('marks_supported_and_excluded', async () => {
            handler.get.mockResolvedValue(trgReply({ result: [
                TRG_WIRE_0_DEFINITION.result[0],
                { sys_id: { value: 'c1' }, name: { display_value: 'Proactive Analytics' }, type: { value: 'analytics' }, category: { display_value: 'Application', value: 'x' } },
                { sys_id: { value: 'c2' }, name: { display_value: 'Trigger Rest' }, type: { value: 'rest' }, category: { display_value: '', value: '' } },
                { sys_id: { value: 'c3' }, name: { display_value: 'Other' }, type: { value: 'custom_thing' }, category: { display_value: 'Application', value: 'x' } }
            ] }));
            const catalog = await manager.listTriggerCatalog();
            expect(handler.get.mock.calls[0][0].query).toMatchObject({ sysparm_query: 'active=true^ORDERBYname', sysparm_limit: '200',
                sysparm_display_value: 'all', sysparm_fields: 'sys_id,name,type,active,category,description' });
            expect(catalog.map(entry => [entry.type, entry.category, entry.supported, entry.excludedReason])).toEqual([
                ['record_create', 'Record', true, ''],
                ['analytics', 'Application', false, 'the Proactive Analytics trigger definition is inactive on this instance'],
                ['rest', '', false, 'the Trigger Rest definition has no resolvable trigger category'],
                ['custom_thing', 'Application', false, 'there is no verified creation contract for this trigger']
            ]);
        });
    });
});

// ================================================================
// NSE-118: data pills (dot-walk column reads, label cache plan)
// ================================================================

import {
    actionPillSource as pillActionSource,
    collectPatchPillUses as pillCollectPatchUses,
    triggerPillSource as pillTriggerSource,
    UnresolvedPillError as PillUnresolvedError
} from '../../../../src/sn/flow/authoring/FlowDataPills';
import type { FlowActionInsert as PillActionInsert, FlowTriggerInsert as PillTriggerInsert } from '../../../../src/sn/flow/authoring/FlowAuthoringModels';

describe('FlowAuthoringManager data pills (NSE-118)', () => {
    let manager: FlowAuthoringManager;
    let handler: MockRequestHandler;

    const PILL_DEFINITION_ID = '798916a0c31322002841b63b12d3ae7c';
    const PILL_TASK_ID = '1727030b60601310850b62161f06bb89';
    const PILL_LOG_UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';
    const PILL_UPDATE_UI = 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551';

    /** The sys_db_object fields of wire.jsonl entry 5: sys_id,name,label,super_class dot-walked eight levels. */
    const PILL_CHAIN_FIELDS = Array.from({ length: 8 }, (_, level) => 'super_class.'.repeat(level))
        .flatMap(prefix => ['sys_id', 'name', 'label', 'super_class'].map(field => prefix + field)).join(',');

    /** wire.jsonl entry 5 (sys_db_object name=incident, super_class chain), trimmed to the non-empty cells. */
    const PILL_WIRE_5_INCIDENT_CHAIN = {
        result: [{
            'sys_id': { display_value: '1c79cf4b60641310850b62161f06bb62', value: '1c79cf4b60641310850b62161f06bb62' },
            'name': { display_value: 'incident', value: 'incident' },
            'label': { display_value: 'Incident', value: 'Incident' },
            'super_class': { display_value: 'Task', value: PILL_TASK_ID },
            'super_class.sys_id': { display_value: PILL_TASK_ID, value: PILL_TASK_ID },
            'super_class.name': { display_value: 'task', value: 'task' },
            'super_class.label': { display_value: 'Task', value: 'Task' },
            'super_class.super_class': { display_value: '', value: '' },
            'super_class.super_class.name': { display_value: '', value: '' }
        }]
    };

    /** wire.jsonl entry 6: number is defined on task. */
    const PILL_WIRE_6_NUMBER = { result: [{ reference: '', column_label: 'Number', name: 'task', choice: '0', internal_type: 'string' }] };
    /** wire.jsonl entry 77: priority is a choice column on task. */
    const PILL_WIRE_77_PRIORITY = { result: [{ reference: '', column_label: 'Priority', name: 'task', choice: '1', internal_type: 'integer' }] };

    /** The labelCache section of wire.jsonl entry 27, verbatim. */
    const PILL_WIRE_27_LABEL_CACHE = 'labelCache: {insert: [{name: "Created_1.current.number", usedInstances: [{uiUniqueIdentifier: "4285e9f2-538b-4bf2-8f0a-f1e411ec691a", inputName: "log_message"}], label: "Trigger - Created➛Current➛Number", type: "string", base_type: "string"}, {name: "Created_1.current", usedInstances: [{uiUniqueIdentifier: "c9caa899-afae-4a0b-8aa8-fc2a26fdb551", inputName: "record"}], label: "Trigger - Created➛Current", type: "document_id", base_type: "document_id"}]}';

    function pillEnvelope(value: string): { schemaless: boolean; schemalessValue: string; value: string } {
        return { schemaless: false, schemalessValue: '', value };
    }

    function pillInput(name: string, label: string, type: string, value: string): Record<string, unknown> {
        return { id: '', name, children: [], displayField: '', scriptActive: false, parameter: { label, name, type }, value: pillEnvelope(value), displayValue: pillEnvelope(value) };
    }

    function pillAction(order: string, uiUniqueIdentifier: string, inputs: Array<Record<string, unknown>>): PillActionInsert {
        return { actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8', flowSysId: FLOW_ID, generationSource: '', type: 'action', order, parent: '',
            uiUniqueIdentifier, parentUiId: '', metadata: '{}', inputs } as unknown as PillActionInsert;
    }

    const PILL_TRIGGER_INSERT = {
        flowSysId: FLOW_ID, name: 'Created', type: 'record_create', triggerType: 'Record', triggerDefinitionId: PILL_DEFINITION_ID, metadata: '{}',
        inputs: [{ name: 'table', value: pillEnvelope('incident'), displayValue: pillEnvelope('Incident'), displayField: 'number', scriptActive: false,
            label: 'Table', internalType: 'table_name', fromTemplate: false, order: 1, valueSysId: '', mandatory: true }]
    } as PillTriggerInsert;

    function pillReply(body: unknown, status = 200): IHttpResponse<unknown> {
        return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
    }

    /** Answer Table API reads by `<table> <sysparm_query>`. */
    function pillRoutes(routes: Record<string, unknown>): void {
        handler.get.mockImplementation(async (request: HTTPRequest) => {
            const table = request.path.replace('/api/now/table/', '');
            const query = (request.query as Record<string, string> | null)?.sysparm_query ?? '';
            const key = `${table} ${query}`;
            if (key in routes) return pillReply(routes[key]);
            throw new Error(`unexpected GET ${key}`);
        });
    }

    function pillReads(): string[] {
        return handler.get.mock.calls.map(call => `${call[0].path.replace('/api/now/table/', '')} ${(call[0].query as Record<string, string>).sysparm_query}`);
    }

    async function pillTrigger(): Promise<ReturnType<typeof pillTriggerSource>> {
        const outputs = await manager.readTriggerOutputDefinitions(PILL_DEFINITION_ID);
        return pillTriggerSource({ insert: PILL_TRIGGER_INSERT, outputs });
    }

    const PILL_BASE_ROUTES: Record<string, unknown> = {
        [`sys_hub_trigger_output name=var__m_sys_hub_trigger_output_${PILL_DEFINITION_ID}^ORDERBYorder`]: TRG_WIRE_1_OUTPUTS,
        'sys_db_object name=incident': PILL_WIRE_5_INCIDENT_CHAIN
    };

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

    it('golden_wire_27_label_cache_from_wire_reads', async () => {
        pillRoutes({ ...PILL_BASE_ROUTES, 'sys_dictionary nameINincident,task^element=number': PILL_WIRE_6_NUMBER });
        const log = pillAction('1', PILL_LOG_UI, [pillInput('log_level', 'Level', 'choice', 'info'),
            pillInput('log_message', 'Message', 'string', 'nexspike-flow-20261221041230 saw {{Created_1.current.number}}')]);
        const update = pillAction('2', PILL_UPDATE_UI, [pillInput('record', 'Record', 'document_id', '{{Created_1.current}}'),
            pillInput('table_name', 'Table', 'table_name', 'incident')]);
        const sources = [await pillTrigger(), pillActionSource(log, { name: 'Log' }), pillActionSource(update, { name: 'Update Record' })];
        const uses = pillCollectPatchUses({ actions: { insert: [log, update] } });

        const plan = await manager.planLabelCache(uses, sources);

        expect(plan.update).toEqual([]);
        const document = buildFlowPatchDocument({ flowId: FLOW_ID, labelCache: { insert: plan.insert } });
        expect(document).toContain(PILL_WIRE_27_LABEL_CACHE);
        expect(`labelCache: {insert: [${plan.insert.map(entry => toGraphQLInputObject(entry as unknown as Record<string, unknown>)).join(', ')}]}`).toBe(PILL_WIRE_27_LABEL_CACHE);
        // The two reads the spike made (entries 5 and 6), with the same parameters.
        const [, chainRead, columnRead] = handler.get.mock.calls.map(call => call[0]);
        expect(chainRead.path).toBe('/api/now/table/sys_db_object');
        expect(chainRead.query).toEqual({ sysparm_query: 'name=incident', sysparm_limit: '1', sysparm_display_value: 'all', sysparm_fields: PILL_CHAIN_FIELDS, sysparm_exclude_reference_link: 'true' });
        expect(columnRead.path).toBe('/api/now/table/sys_dictionary');
        expect(columnRead.query).toEqual({ sysparm_query: 'nameINincident,task^element=number', sysparm_fields: 'name,column_label,internal_type,choice,reference',
            sysparm_display_value: 'false', sysparm_limit: '50', sysparm_exclude_reference_link: 'true' });
        expect(handler.post).not.toHaveBeenCalled();
    });

    it('dot_walk_uses_nearest_table_in_hierarchy', async () => {
        pillRoutes({ ...PILL_BASE_ROUTES, 'sys_dictionary nameINincident,task^element=priority': { result: [
            PILL_WIRE_77_PRIORITY.result[0],
            { reference: '', column_label: 'Incident Priority', name: 'incident', choice: '0', internal_type: 'integer' }
        ] } });
        const sources = [await pillTrigger()];
        await expect(manager.bindPill('Created_1.current.priority', sources)).resolves.toEqual({ label: 'Trigger - Created➛Current➛Incident Priority', type: 'integer' });
    });

    it('choice_column_becomes_choice_type', async () => {
        pillRoutes({ ...PILL_BASE_ROUTES, 'sys_dictionary nameINincident,task^element=priority': PILL_WIRE_77_PRIORITY });
        const sources = [await pillTrigger()];
        await expect(manager.bindPill('Created_1.current.priority', sources)).resolves.toEqual({ label: 'Trigger - Created➛Current➛Priority', type: 'choice' });
    });

    it('reference_column_continues_walk', async () => {
        pillRoutes({
            ...PILL_BASE_ROUTES,
            'sys_dictionary nameINincident,task^element=caller_id': { result: [{ reference: 'sys_user', column_label: 'Caller', name: 'incident', choice: '0', internal_type: 'reference' }] },
            'sys_db_object name=sys_user': { result: [{ name: { display_value: 'sys_user', value: 'sys_user' }, super_class: { display_value: '', value: '' } }] },
            'sys_dictionary nameINsys_user^element=name': { result: [{ reference: '', column_label: 'Name', name: 'sys_user', choice: '0', internal_type: 'string' }] }
        });
        const sources = [await pillTrigger()];
        await expect(manager.bindPill('Created_1.current.caller_id.name', sources)).resolves.toEqual({ label: 'Trigger - Created➛Current➛Caller➛Name', type: 'string' });
        expect(pillReads().slice(1)).toEqual([
            'sys_db_object name=incident',
            'sys_dictionary nameINincident,task^element=caller_id',
            'sys_db_object name=sys_user',
            'sys_dictionary nameINsys_user^element=name'
        ]);
    });

    it('missing_column_on_document_id_becomes_string', async () => {
        pillRoutes({ ...PILL_BASE_ROUTES, 'sys_dictionary nameINincident,task^element=u_gone': { result: [] } });
        const sources = [await pillTrigger()];
        await expect(manager.bindPill('Created_1.current.u_gone', sources)).resolves.toEqual({ label: 'Trigger - Created➛Current', type: 'string' });
    });

    it('reader_caches_chain_and_columns_and_skips_bad_names', async () => {
        pillRoutes({
            ...PILL_BASE_ROUTES,
            'sys_dictionary nameINincident,task^element=number': PILL_WIRE_6_NUMBER,
            'sys_dictionary nameINincident,task^element=priority': PILL_WIRE_77_PRIORITY,
            'sys_db_object name=u_missing': { result: [] }
        });
        const reader = manager.pillColumnReader();
        await expect(reader('incident', 'number')).resolves.toEqual({ table: 'task', element: 'number', label: 'Number', internalType: 'string', choice: '0', reference: '' });
        await reader('incident', 'number');
        await reader('incident', 'priority');
        await expect(reader('u_missing', 'number')).resolves.toBeNull();
        await expect(reader('incident^ORname=x', 'number')).resolves.toBeNull();
        await expect(reader('incident', 'number^ORx')).resolves.toBeNull();
        expect(pillReads()).toEqual([
            'sys_db_object name=incident',
            'sys_dictionary nameINincident,task^element=number',
            'sys_dictionary nameINincident,task^element=priority',
            'sys_db_object name=u_missing'
        ]);
    });

    it('deep_chain_continues_from_last_parent', async () => {
        const deep: Record<string, unknown> = {};
        for (let level = 0; level < 8; level += 1) {
            const prefix = 'super_class.'.repeat(level);
            deep[`${prefix}name`] = { display_value: `t${level}`, value: `t${level}` };
            deep[`${prefix}super_class`] = { display_value: '', value: `${String(level).padStart(2, '0')}${'a'.repeat(30)}` };
        }
        pillRoutes({
            'sys_db_object name=t0': { result: [deep] },
            [`sys_db_object sys_id=07${'a'.repeat(30)}`]: { result: [{ name: { display_value: 't8', value: 't8' }, super_class: { display_value: '', value: '' } }] },
            'sys_dictionary nameINt0,t1,t2,t3,t4,t5,t6,t7,t8^element=x': { result: [{ reference: '', column_label: 'X', name: 't8', choice: '', internal_type: 'string' }] }
        });
        await expect(manager.pillColumnReader()('t0', 'x')).resolves.toMatchObject({ table: 't8', label: 'X' });
    });

    it('unresolved_pill_reads_nothing_and_refusal_passes_through', async () => {
        await expect(manager.bindPill('Ghost_1.current.number', [])).rejects.toBeInstanceOf(PillUnresolvedError);
        expect(handler.get).not.toHaveBeenCalled();

        const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'deny' });
        handler.get.mockRejectedValue(refusal);
        const source = pillTriggerSource({ insert: PILL_TRIGGER_INSERT, outputs: [{ id: 'x', name: 'current', label: 'Current', type: 'document_id', order: 100, reference: '',
            parameter: { id: 'x', name: 'current', label: 'Current', type: 'document_id', maxsize: 200, reference: '' } }] });
        await expect(manager.bindPill('Created_1.current.number', [source])).rejects.toBe(refusal);
    });
});
