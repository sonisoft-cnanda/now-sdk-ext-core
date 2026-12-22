/**
 * Unit tests for FlowAuthoringManager.createFlowFromManifest (NSE-123): an end-to-end replay of the Phase 0
 * spike's flow A (wire.jsonl entries 0-50, dev528548: definition reads, create, creation patch, read-back,
 * version, lease release, capture) and the failure paths of the cleanup rule. The request handler is mocked;
 * every reply comes from fixtures/flow-manifest-spike-a.json, extracted verbatim from wire.jsonl.
 */

import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import type { FlowManifest } from '../../../../src/sn/flow/authoring/FlowManifest';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal, isPolicyRefusal } from '../../../../src/policy/PolicyRefusal';
import { denyLayer, installPolicy, resetPolicyForTests } from '../../../../src/policy/Policy';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import { UpdateSetManager } from '../../../../src/sn/updateset/UpdateSetManager';

jest.mock('../../../../src/auth/AuthenticationHandlerFactory');
jest.mock('../../../../src/comm/http/RequestHandlerFactory');

type Handler = (request: HTTPRequest) => Promise<IHttpResponse<unknown>>;

class MockRequestHandler {
    get = jest.fn<Handler>();
    post = jest.fn<Handler>();
    put = jest.fn<Handler>();
    delete = jest.fn<Handler>();
}

interface WireEntry {
    method: string;
    path: string;
    query: Record<string, string> | null;
    request: unknown;
    status: number;
    response: unknown;
}

const WIRE = (JSON.parse(readFileSync(new URL('./fixtures/flow-manifest-spike-a.json', import.meta.url), 'utf8')) as { entries: Record<string, WireEntry> }).entries;
const wire = (index: number): WireEntry => WIRE[String(index)];

const FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
const SET_ID = '7e5bfb1593d51b10aacd7bfdfaba1091';
const SET_NAME = 'nex spike flow 20261221041230 (test only, do not promote)';
const AUTOSAVE_ID = '687b331993d51b10aacd7bfdfaba1015';
const LOG_UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';
const UPDATE_UI = 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551';
const UPDATE_RECORD_ID = 'baf174c8c3c232002841b63b12d3aee4';
const TAG = 'nexspike-flow-20261221041230';

/** The manifest the spike's flow A was created from. */
function manifestA(): FlowManifest {
    return {
        name: `${TAG} A`,
        description: `NSE-108 phase 0 spike (test only, do not promote). ${TAG}`,
        scope: 'global',
        trigger: { type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${TAG}` },
        actions: [
            { order: 1, type: 'Log', inputs: { log_level: 'info', log_message: `${TAG} saw {{Created_1.current.number}}` } },
            { order: 2, type: UPDATE_RECORD_ID, inputs: { record: '{{Created_1.current}}', table_name: 'incident', values: { description: `flow ran ${TAG}` } } }
        ]
    };
}

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function httpError(status: number): Error {
    return new Error(`Error during request. Status: ${status} Body: {"error":{"message":"x"}}`);
}

function cell(value: string): { display_value: string; value: string } {
    return { display_value: value, value };
}

/** The id sequence of the spike's two action steps. */
function ids(...extra: string[]): () => string {
    const queue = [LOG_UI, UPDATE_UI, ...extra];
    let n = 0;
    return () => queue[n++] ?? `00000000-0000-4000-8000-${String(n++).padStart(12, '0')}`;
}

const GRAPHQL_ERRORS = { errors: [{ message: 'Validation error: field not in global_snFlowDesigner_FlowStage' }], data: null };

describe('FlowAuthoringManager.createFlowFromManifest', () => {
    let manager: FlowAuthoringManager;
    let handler: MockRequestHandler;
    /** Behaviour switches for one test. */
    let flowPatchAnswer: () => Promise<IHttpResponse<unknown>>;
    let stagePatchAnswer: () => Promise<IHttpResponse<unknown>>;
    let createAnswer: () => Promise<IHttpResponse<unknown>>;
    let readBack: () => unknown;
    let deleted: boolean;
    let deleteFails: boolean;
    let leaseHeld: boolean;
    let versionCreated: boolean;
    let intendedReads: number;

    const graphqlQueries = (): string[] => handler.post.mock.calls
        .filter(([request]) => request.path === '/api/now/graphql')
        .map(([request]) => (request.json as { query: string }).query);
    const contentPatches = (): string[] => graphqlQueries().filter(query => query.includes('flowPatch'));
    const safeEditCalls = (): string[] => graphqlQueries().filter(query => query.includes('safeEdit'));
    const writes = (): number => handler.post.mock.calls.filter(([request]) =>
        request.path !== '/api/now/graphql' || (request.json as { query: string }).query.startsWith('mutation')).length + handler.delete.mock.calls.length;

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        resetPolicyForTests();
        SessionManager.resetInstance();
        handler = new MockRequestHandler();
        const auth = new MockAuthenticationHandler();
        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(auth as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
            .mockReturnValue(handler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);
        // wire.jsonl entries 12-14: the user's update-set preference, an in-progress set.
        jest.spyOn(WorkingSetManager.prototype, 'getWorkingSet').mockResolvedValue({ application: 'global', updateSet: SET_ID });
        jest.spyOn(WorkingSetManager.prototype, 'getUpdateSet')
            .mockResolvedValue({ sysId: SET_ID, name: SET_NAME, state: 'in progress', application: 'global', isDefault: false } as never);
        jest.spyOn(UpdateSetManager.prototype, 'getCurrentUpdateSet')
            .mockResolvedValue({ sys_id: SET_ID, name: SET_NAME, state: 'in progress' } as never);
        const instance = {
            getAlias: jest.fn().mockReturnValue('test-instance'),
            getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
        } as unknown as ServiceNowInstance;
        manager = new FlowAuthoringManager(instance);

        flowPatchAnswer = async () => reply(wire(27).response);
        stagePatchAnswer = async () => reply({ data: { global: { snFlowDesigner: { flow: { id: FLOW_ID, stages: { inserts: [{ sysId: 'f'.repeat(32) }] } } } } } });
        createAnswer = async () => reply(wire(15).response);
        readBack = () => wire(32).response;
        deleted = false;
        deleteFails = false;
        leaseHeld = false;
        versionCreated = false;
        intendedReads = 0;

        handler.get.mockImplementation(async (request: HTTPRequest) => {
            const path = request.path;
            const query = (request.query ?? {}) as Record<string, string>;
            const q = query.sysparm_query ?? '';
            if (path === '/api/now/table/sys_hub_trigger_definition') return reply(wire(0).response);
            if (path === '/api/now/table/sys_hub_trigger_output') return reply(wire(1).response);
            if (path === '/api/now/table/sys_hub_trigger_input') return reply(wire(7).response);
            if (path === '/api/now/table/sys_hub_action_type_definition') {
                if (q === 'name=Log^ORf_name=Log^active=true') return reply(wire(2).response);
                if (q === `sys_id=${UPDATE_RECORD_ID}`) {
                    // Not in the wire (core reads the row for a sys_id): the global Update Record definition.
                    return reply({ result: [{ sys_id: cell(UPDATE_RECORD_ID), name: cell('Update Record'), internal_name: cell('update_record'), active: cell('true'), sys_scope: { display_value: 'Global', value: 'global' } }] });
                }
                return reply({ result: [] });
            }
            if (path.endsWith('/action/action_types/0e0ae8c2531003003bf1d9109ec587c8')) return reply(wire(3).response);
            if (path.endsWith(`/action/action_types/${UPDATE_RECORD_ID}`)) return reply(wire(4).response);
            if (path === '/api/now/table/sys_db_object') {
                if (query.sysparm_limit === '1') return reply(wire(5).response);
                if (q === 'name=incident') return reply(wire(8).response);
                return reply(wire(10).response);
            }
            if (path === '/api/now/table/sys_dictionary') {
                if (q.startsWith('nameIN')) return reply(wire(6).response);
                if (q === 'name=incident^display=true') return reply(wire(9).response);
                return reply(wire(11).response);
            }
            if (path.endsWith(`/processflow/flow/${FLOW_ID}`)) return reply(readBack());
            if (path === '/api/now/table/sys_hub_flow_version') return reply(versionCreated ? wire(39).response : wire(37).response);
            if (path === '/api/now/table/sys_update_xml') {
                if (q.startsWith('nameLIKE')) return reply(wire(49).response);
                intendedReads++;
                return reply(intendedReads === 1 ? wire(48).response : wire(50).response);
            }
            if (path === '/api/now/table/sys_hub_flow') {
                if (q === `sys_id=${FLOW_ID}`) return reply({ result: deleted && !deleteFails ? [] : [{ sys_id: FLOW_ID }] });
                if (q.startsWith('name=')) return reply({ result: [] });
            }
            if (path === '/api/now/table/sys_hub_flow_snapshot') return reply({ result: [] });
            throw new Error(`unexpected GET ${path} ${q}`);
        });
        handler.post.mockImplementation(async (request: HTTPRequest) => {
            if (request.path === '/api/now/processflow/flow') return createAnswer();
            if (request.path === '/api/now/processflow/versioning/create_version') {
                versionCreated = true;
                return reply(wire(38).response);
            }
            if (request.path === '/api/now/graphql') {
                const query = (request.json as { query: string }).query;
                if (query.includes('safeEdit(safeEditInput:{read:')) {
                    return reply({ data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: leaseHeld, currentEditor: null } } } } } });
                }
                if (query.includes('safeEdit(safeEditInput:{delete:')) {
                    leaseHeld = false;
                    return reply(wire(46).response);
                }
                if (query.includes('stages: {insert')) return stagePatchAnswer();
                if (query.includes('flowPatch')) {
                    const answer = await flowPatchAnswer();
                    leaseHeld = true;
                    return answer;
                }
            }
            throw new Error(`unexpected POST ${request.path}`);
        });
        handler.delete.mockImplementation(async (request: HTTPRequest) => {
            deleted = true;
            if (deleteFails) throw httpError(403);
            return reply({}, 204);
        });
    });

    afterEach(() => {
        resetPolicyForTests();
    });

    const create = (manifest: FlowManifest = manifestA(), extra: Record<string, unknown> = {}) =>
        manager.createFlowFromManifest(manifest, { newId: ids(), versionAnnotation: 'nex flow create', capture: { sleep: async () => undefined }, ...extra });

    describe('spike flow A replay', () => {
        it('sends the creation mutation of wire entry 27 byte for byte and completes', async () => {
            const result = await create();

            expect(result.errorMessage).toBeUndefined();
            expect(result.success).toBe(true);
            expect(result.stage).toBe('complete');
            expect(result.flowSysId).toBe(FLOW_ID);
            expect(contentPatches()).toEqual([(wire(27).request as { query: string }).query]);
        });

        it('sends the create body of wire entry 15 and the version body of entry 38', async () => {
            await create();
            const createCall = handler.post.mock.calls.find(([request]) => request.path === '/api/now/processflow/flow');
            expect(createCall?.[0].json ?? createCall?.[0].body).toEqual(wire(15).request);
            const versionCall = handler.post.mock.calls.find(([request]) => request.path === '/api/now/processflow/versioning/create_version');
            expect(versionCall?.[0].json ?? versionCall?.[0].body).toEqual(wire(38).request);
        });

        it('releases the lease with the safe-edit traffic of entries 44-47', async () => {
            await create();
            expect(safeEditCalls()).toEqual([44, 45, 46, 47].map(index => (wire(index).request as { query: string }).query));
        });

        it('reports identities, version, lease and capture', async () => {
            const result = await create();
            expect(result.trigger).toEqual({ sysId: '4b6bbfd593d51b10aacd7bfdfaba108b', name: 'Created', type: 'record_create' });
            expect(result.steps).toEqual([
                { kind: 'action', order: '1', name: 'Log', uiUniqueIdentifier: LOG_UI, parentUiId: '', sysId: '0b6bbfd593d51b10aacd7bfdfaba108f' },
                { kind: 'action', order: '2', name: 'Update Record', uiUniqueIdentifier: UPDATE_UI, parentUiId: '', sysId: '8f6bbfd593d51b10aacd7bfdfaba1090' }
            ]);
            expect(result.inserted?.actions).toHaveLength(2);
            expect(result.version?.sysId).toBe(AUTOSAVE_ID);
            expect(result.version?.type).toBe('Autosave');
            expect(result.editLock).toEqual({ status: 'released' });
            expect(result.captureContext?.intended.sysId).toBe(SET_ID);
            expect(result.capture?.status).toBe('captured');
            expect(result.verificationProblems).toEqual([]);
            expect(handler.delete).not.toHaveBeenCalled();
        });

        it('orders the steps: reads, create, patch, read-back, version, release, capture', async () => {
            await create();
            const order = (predicate: (request: HTTPRequest) => boolean): number => {
                const calls = [...handler.get.mock.calls.map((c, i) => ({ r: c[0], o: handler.get.mock.invocationCallOrder[i] })),
                    ...handler.post.mock.calls.map((c, i) => ({ r: c[0], o: handler.post.mock.invocationCallOrder[i] }))];
                return Math.min(...calls.filter(call => predicate(call.r)).map(call => call.o));
            };
            const isGraphql = (text: string) => (r: HTTPRequest) => r.path === '/api/now/graphql' && (r.json as { query: string }).query.includes(text);
            const steps = [
                order(r => r.path === '/api/now/table/sys_hub_action_type_definition'),
                order(r => r.path === '/api/now/processflow/flow'),
                order(isGraphql('flowPatch')),
                order(r => r.path.endsWith(`/processflow/flow/${FLOW_ID}`)),
                order(r => r.path === '/api/now/processflow/versioning/create_version'),
                order(isGraphql('safeEdit(safeEditInput:{delete:')),
                order(r => r.path === '/api/now/table/sys_update_xml')
            ];
            expect([...steps].sort((a, b) => a - b)).toEqual(steps);
        });

        it('dry_run_writes_nothing_and_returns_the_plan', async () => {
            const result = await create(manifestA(), { dryRun: true });
            expect(result.success).toBe(true);
            expect(result.stage).toBe('planned');
            expect(result.plan?.contentPatch.actions?.insert).toHaveLength(2);
            expect(handler.post).not.toHaveBeenCalled();
            expect(handler.delete).not.toHaveBeenCalled();
        });
    });

    describe('refused before any write', () => {
        it('an undeclared action input leaves nothing behind', async () => {
            const manifest = manifestA();
            manifest.actions[0].inputs = { log_level: 'info', message: 'x' };
            const result = await create(manifest);
            expect(result).toMatchObject({ success: false, stage: 'validated', draftDisposition: 'not_created' });
            expect(result.errorMessage).toMatch(/refused before any write.*Unsupported input "message"/);
            expect(writes()).toBe(0);
        });

        it('an unresolved pill leaves nothing behind', async () => {
            const manifest = manifestA();
            manifest.actions[0].inputs = { log_level: 'info', log_message: '{{step_9.record}}' };
            const result = await create(manifest);
            expect(result).toMatchObject({ success: false, stage: 'validated', draftDisposition: 'not_created' });
            expect(result.errorMessage).toMatch(/no step has order 9/);
            expect(writes()).toBe(0);
        });

        it('a stage naming a step order that does not exist leaves nothing behind', async () => {
            const result = await create({ ...manifestA(), stages: [{ label: 'Triage', componentIndexes: [7] }] });
            expect(result).toMatchObject({ success: false, stage: 'validated', draftDisposition: 'not_created' });
            expect(result.errorMessage).toMatch(/names step order 7/);
            expect(writes()).toBe(0);
        });

        it('a Default update set refuses before the draft', async () => {
            jest.spyOn(WorkingSetManager.prototype, 'getUpdateSet')
                .mockResolvedValue({ sysId: SET_ID, name: 'Default', state: 'in progress', application: 'global', isDefault: true } as never);
            const result = await create();
            expect(result).toMatchObject({ success: false, stage: 'planned', draftDisposition: 'not_created' });
            expect(result.errorMessage).toMatch(/refused before any content write: capture context/);
            expect(writes()).toBe(0);
        });

        it('an invalid manifest throws before any request', async () => {
            await expect(manager.createFlowFromManifest({ ...manifestA(), logic: [], flowLogics: [] })).rejects.toThrow(/logic or flowLogics, not both/);
            expect(handler.get).not.toHaveBeenCalled();
        });
    });

    describe('draft create failure', () => {
        it('draft_create_failure_is_ambiguous_and_not_retried', async () => {
            createAnswer = async () => { throw httpError(502); };
            const result = await create();
            expect(result).toMatchObject({ success: false, draftDisposition: 'ambiguous', sameNameFlows: [] });
            expect(handler.post.mock.calls.filter(([r]) => r.path === '/api/now/processflow/flow')).toHaveLength(1);
            expect(contentPatches()).toHaveLength(0);
        });
    });

    describe('cleanup after the draft exists', () => {
        it('content_rejected_removes_draft (GraphQL errors) after releasing the lease', async () => {
            flowPatchAnswer = async () => reply({ errors: [{ message: 'WrongType' }], data: null });
            const result = await create();
            expect(result).toMatchObject({ success: false, stage: 'draft_created', contentOutcome: 'rejected', draftDisposition: 'removed', flowSysId: FLOW_ID });
            expect(result.errorMessage).toMatch(`the draft it made (${FLOW_ID}) was removed`);
            expect(handler.delete.mock.calls.map(([r]) => r.path)).toEqual([`/api/now/table/sys_hub_flow/${FLOW_ID}`]);
            expect(safeEditCalls().length).toBeGreaterThanOrEqual(1);
            const releaseOrder = handler.post.mock.invocationCallOrder[handler.post.mock.calls.findIndex(([r]) => r.path === '/api/now/graphql' && (r.json as { query: string }).query.includes('safeEdit'))];
            expect(releaseOrder).toBeLessThan(handler.delete.mock.invocationCallOrder[0]);
        });

        it('content_http_400_removes_draft', async () => {
            flowPatchAnswer = async () => { throw httpError(400); };
            const result = await create();
            expect(result).toMatchObject({ success: false, contentOutcome: 'rejected', draftDisposition: 'removed' });
        });

        it('removal_failure_reported', async () => {
            flowPatchAnswer = async () => { throw httpError(400); };
            deleteFails = true;
            const result = await create();
            expect(result).toMatchObject({ success: false, contentOutcome: 'rejected', draftDisposition: 'removal_failed' });
            expect(result.errorMessage).toMatch(`orphan draft flow ${FLOW_ID}`);
        });

        it('content_timeout_keeps_draft (unknown outcome) and releases the lease', async () => {
            flowPatchAnswer = async () => { leaseHeld = true; throw httpError(504); };
            const result = await create();
            expect(result).toMatchObject({ success: false, contentOutcome: 'unknown', draftDisposition: 'kept' });
            expect(result.errorMessage).toMatch('whether its steps were saved is unknown');
            expect(handler.delete).not.toHaveBeenCalled();
            expect(result.editLock).toEqual({ status: 'released' });
            expect(safeEditCalls().some(query => query.includes('delete:'))).toBe(true);
        });

        it('stage_patch_failure_keeps_the_saved_draft_and_reports_it', async () => {
            stagePatchAnswer = async () => reply(GRAPHQL_ERRORS);
            const result = await create({ ...manifestA(), stages: [{ label: 'Triage', componentIndexes: [1] }, { label: 'Update', componentIndexes: [2] }] });
            expect(result).toMatchObject({ success: false, stage: 'content_saved', contentOutcome: 'saved', draftDisposition: 'kept', flowSysId: FLOW_ID });
            expect(result.errorMessage).toMatch(`Flow ${FLOW_ID} creation incomplete; the draft was kept because its trigger and steps were saved`);
            expect(result.errorMessage).toMatch('Stage placement was not saved');
            expect(handler.delete).not.toHaveBeenCalled();
            expect(result.editLock).toEqual({ status: 'released' });
            // The stage patch went out second, stage-only, under the lease the first patch left held.
            const stageDoc = contentPatches()[1];
            expect(stageDoc).toMatch(/^mutation \{ global \{ snFlowDesigner \{ flow\(flowPatch: \{flowId: "a96b7fd593d51b10aacd7bfdfaba1062", stages: \{insert: \[/);
            expect(stageDoc).not.toContain('system');
            expect(contentPatches()[0]).not.toContain('stages');
        });

        it('stage patch success reaches stages_placed and verifies the stages', async () => {
            const result = await create({ ...manifestA(), stages: [{ label: 'Triage', componentIndexes: [1] }] });
            // Entry 32 holds no stages, so verification fails after the stage patch: the draft is kept.
            expect(result).toMatchObject({ success: false, stage: 'stages_placed', draftDisposition: 'kept' });
            expect(result.verificationProblems?.join(' ')).toMatch(/stage/i);
        });

        it('verification_failure_keeps_draft_and_lists_problems', async () => {
            readBack = () => {
                const body = JSON.parse(JSON.stringify(wire(32).response)) as { result: { data: Record<string, unknown> } };
                body.result.data['triggerInstances'] = [];
                return body;
            };
            const result = await create();
            expect(result).toMatchObject({ success: false, stage: 'content_saved', contentOutcome: 'saved', draftDisposition: 'kept' });
            expect(result.verificationProblems).toContain('The flow read back 0 trigger instances; expected one.');
            expect(handler.delete).not.toHaveBeenCalled();
        });

        it('edit_lock_held_by_other_left_alone', async () => {
            const original = handler.post.getMockImplementation() as Handler;
            handler.post.mockImplementation(async (request: HTTPRequest) => {
                const query = (request.json as { query?: string } | undefined)?.query ?? '';
                if (query.includes('safeEdit(safeEditInput:{read:')) {
                    return reply({ data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: false, currentEditor: 'abel.tuter' } } } } } });
                }
                return original(request);
            });
            const result = await create();
            expect(result.success).toBe(true);
            expect(result.editLock).toMatchObject({ status: 'held_by_other', currentEditor: 'abel.tuter' });
            expect(result.warnings.join(' ')).toMatch('abel.tuter');
            expect(safeEditCalls().some(query => query.includes('delete:'))).toBe(false);
        });
    });

    describe('policy', () => {
        it('policy_refusal_before_planning_is_thrown_with_no_request', async () => {
            installPolicy([denyLayer('test', ['write'])]);
            const error = await create().catch((e: unknown) => e);
            expect(isPolicyRefusal(error)).toBe(true);
            expect(handler.get).not.toHaveBeenCalled();
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('policy_refusal_rethrown_not_cleaned_up', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'test', remediation: 'no' });
            flowPatchAnswer = async () => { throw refusal; };
            const error = await create().catch((e: unknown) => e);
            expect(isPolicyRefusal(error)).toBe(true);
            expect(handler.delete).not.toHaveBeenCalled();
            expect(safeEditCalls()).toHaveLength(0);
        });
    });
});
