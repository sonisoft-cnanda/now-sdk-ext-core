/**
 * Unit tests for FlowPublisher (NSE-130). The end-to-end fixtures are the `publishA` step of the
 * Phase 0 spike (wire.jsonl entries 54-60 and 65), trimmed: the sys_hub_flow read (draft), the
 * definition read, POST /snapshot answering result.data.masterSnapshotId, create_version with its
 * before/after reads, the sys_hub_flow read-back (published, active, master_snapshot = latest_snapshot,
 * version_record = the new version) and the safe-edit status read (no lease left).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { FlowPublisher, FlowPublishError } from '../../../../src/sn/flow/FlowPublisher';
import { FlowCaptureVerifier } from '../../../../src/sn/flow/FlowCaptureVerifier';
import { BackgroundScriptExecutor, BackgroundScriptExecutionResult, ScriptExecutionOutputLine } from '../../../../src/sn/BackgroundScriptExecutor';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal, isPolicyRefusal } from '../../../../src/policy/PolicyRefusal';
import { denyLayer, allowAllLayer, installPolicy, resetPolicyForTests } from '../../../../src/policy/Policy';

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
const UPDATE_ROW_ID = 'bf6bffd593d51b10aacd7bfdfaba10a3';
const AUTOSAVE_ROW_ID = '687b331993d51b10aacd7bfdfaba1015';
const PUBLISH_ROW_ID = 'f38b771993d51b10aacd7bfdfaba103e';
const SNAPSHOT_ID = '8b8b371993d51b10aacd7bfdfaba1098';
const APP_SCOPE = '0123456789abcdef0123456789abcdef';
const ACTION_ID = '1b2c3d4e5f60718293a4b5c6d7e8f90a';
const UPDATE_SET = '2c3d4e5f60718293a4b5c6d7e8f90a1b';

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function requestError(status: number, body: unknown): Error {
    return new Error(`Error during request. Status: ${status} Body: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
}

/** wire.jsonl entry 54 (draft), trimmed to the fields FlowPublisher reads; raw values. */
function flowRow(over: Record<string, string> = {}): Record<string, string> {
    return {
        sys_id: FLOW_ID, name: FLOW_NAME, type: 'flow', active: 'false', status: 'draft', version: '2',
        sys_scope: 'global', master_snapshot: '', latest_snapshot: '', version_record: AUTOSAVE_ROW_ID, ...over
    };
}
/** wire.jsonl entry 60 (after the publish). */
const PUBLISHED_ROW = flowRow({ active: 'true', status: 'published', master_snapshot: SNAPSHOT_ID,
    latest_snapshot: SNAPSHOT_ID, version_record: PUBLISH_ROW_ID });

/** wire.jsonl entry 55 `result.data`, trimmed (keys kept in order, instance lists shortened). */
function definition(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: FLOW_ID, masterSnapshotId: '', name: FLOW_NAME, updatedBy: 'admin',
        triggerInstances: [{ id: '4b6bbfd593d51b10aacd7bfdfaba108b', flowSysId: FLOW_ID, name: 'Created', type: 'record_create' }],
        actionInstances: [{ id: '0b6bbfd593d51b10aacd7bfdfaba108f', flowSysId: FLOW_ID, order: '1',
            uiUniqueIdentifier: '4285e9f2-538b-4bf2-8f0a-f1e411ec691a', actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8' }],
        flowLogicInstances: [], subFlowInstances: [],
        created: '2026-12-21 04:12:43', updated: '2026-12-21 04:13:00', deleted: false,
        scope: 'global', scopeName: 'global', status: 'draft', active: false, inputs: [], outputs: [],
        type: 'flow', stages: {}, flowVariables: [], version: '2', versionRecordId: AUTOSAVE_ROW_ID,
        latestSnapshot: '', isPublished: false,
        labelCacheAsJsonString: '[{"name":"Created_1.current","label":"Trigger - Created➛Current","type":"document_id"}]',
        ...over
    };
}
function definitionReply(data: Record<string, unknown>): unknown {
    return { result: { data, errorMessage: '', errorCode: 0, integrationsPluginActive: false } };
}
/** wire.jsonl entry 56: the snapshot answer, `result.data` the published definition. */
const SNAPSHOT_REPLY = { result: { data: { id: FLOW_ID, masterSnapshotId: SNAPSHOT_ID, status: 'published', active: true,
    latestSnapshot: SNAPSHOT_ID, isPublished: true }, errorMessage: '', errorCode: 0, integrationsPluginActive: false } };

function versionRow(sysId: string, type: string, created: string): Record<string, unknown> {
    return {
        sys_id: { display_value: sysId, value: sysId },
        sys_created_on: { display_value: created, value: created },
        sys_updated_on: { display_value: created, value: created },
        type: { display_value: type, value: type },
        flow: { display_value: FLOW_NAME, value: FLOW_ID }
    };
}
/** wire.jsonl entries 57 and 59. */
const VERSIONS_BEFORE = { result: [versionRow(AUTOSAVE_ROW_ID, 'Autosave', '2026-12-21 04:12:55'), versionRow(UPDATE_ROW_ID, 'update', '2026-12-21 04:12:52')] };
const VERSIONS_AFTER = { result: [versionRow(PUBLISH_ROW_ID, 'Activate/Publish', '2026-12-21 04:13:24'), ...VERSIONS_BEFORE.result] };
/** wire.jsonl entry 65. */
const LEASE_ABSENT = { data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: false, currentEditor: null } } } } } };

interface Step { method: 'get' | 'post'; path: string; respond: unknown; status?: number; throws?: Error }

describe('FlowPublisher', () => {
    let publisher: FlowPublisher;
    let handler: MockRequestHandler;
    let steps: Step[];
    let sent: HTTPRequest[];

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        resetPolicyForTests();
        SessionManager.resetInstance();
        handler = new MockRequestHandler();
        steps = [];
        sent = [];
        const route = (method: 'get' | 'post') => async (request: HTTPRequest): Promise<IHttpResponse<unknown>> => {
            sent.push({ ...request, method });
            const step = steps.shift();
            if (!step) throw new Error(`unexpected ${method} ${request.path}`);
            if (step.method !== method || step.path !== request.path) {
                throw new Error(`expected ${step.method} ${step.path}, got ${method} ${request.path}`);
            }
            if (step.throws) throw step.throws;
            return reply(step.respond, step.status ?? 200);
        };
        handler.get.mockImplementation(route('get'));
        handler.post.mockImplementation(route('post'));
        const auth = new MockAuthenticationHandler();
        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(auth as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
            .mockReturnValue(handler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);
        const instance = {
            getAlias: jest.fn().mockReturnValue('test-instance'),
            getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
        } as unknown as ServiceNowInstance;
        publisher = new FlowPublisher(instance);
    });

    const FLOW_TABLE = '/api/now/table/sys_hub_flow';
    const DEF_PATH = `/api/now/processflow/flow/${FLOW_ID}`;
    const VERSION_TABLE = '/api/now/table/sys_hub_flow_version';

    function publishSteps(opts: { row?: Record<string, string>; def?: Record<string, unknown>; publishPath?: string;
        snapshot?: unknown; after?: Record<string, string> } = {}): void {
        steps.push(
            { method: 'get', path: FLOW_TABLE, respond: { result: [opts.row ?? flowRow()] } },
            { method: 'get', path: DEF_PATH, respond: definitionReply(opts.def ?? definition()) },
            { method: 'post', path: opts.publishPath ?? `${DEF_PATH}/snapshot`, respond: opts.snapshot ?? SNAPSHOT_REPLY },
            { method: 'get', path: VERSION_TABLE, respond: VERSIONS_BEFORE },
            { method: 'post', path: '/api/now/processflow/versioning/create_version', respond: { result: '' } },
            { method: 'get', path: VERSION_TABLE, respond: VERSIONS_AFTER },
            { method: 'get', path: FLOW_TABLE, respond: { result: [opts.after ?? PUBLISHED_ROW] } },
            { method: 'post', path: '/api/now/graphql', respond: LEASE_ABSENT }
        );
    }

    async function expectPublishError(promise: Promise<unknown>, code: string): Promise<FlowPublishError> {
        const error = await promise.then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(FlowPublishError);
        expect((error as FlowPublishError).code).toBe(code);
        return error as FlowPublishError;
    }

    const posts = () => sent.filter(r => r.method === 'post');

    describe('publish', () => {
        it('publishes the spike flow end to end (wire.jsonl publishA)', async () => {
            publishSteps();
            const result = await publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false });

            expect(steps).toHaveLength(0);
            expect(result).toMatchObject({
                flowSysId: FLOW_ID, type: 'flow', via: 'processflow/snapshot', scope: 'global', active: true,
                masterSnapshot: SNAPSHOT_ID, status: 'published', versionRecord: PUBLISH_ROW_ID,
                version: { sysId: PUBLISH_ROW_ID, flow: FLOW_ID, type: 'Activate/Publish' },
                lease: { status: 'absent' }
            });
            expect(result.rawResponse).toEqual(SNAPSHOT_REPLY.result);
            expect(result.warnings).toEqual(['Update-set capture was not checked (verifyCapture: false).']);
            expect(result.capture).toBeUndefined();

            const record = sent[0];
            expect(record.query).toEqual({
                sysparm_query: `sys_id=${FLOW_ID}`, sysparm_limit: '2',
                sysparm_fields: 'sys_id,name,type,active,status,version,sys_scope,master_snapshot,latest_snapshot,version_record',
                sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true'
            });
            expect(sent[1].query).toEqual({ sysparm_transaction_scope: 'global' });
            const version = posts()[1];
            expect(version.json).toEqual({ item_sys_id: FLOW_ID, type: 'Activate/Publish', annotation: 'nex flow publish', favorite: false });
            expect(version.query).toEqual({ sysparm_transaction_scope: 'global' });
            const lease = posts()[2];
            expect((lease.json as { query: string }).query).toContain(`read:"${FLOW_ID}"`);
        });

        it('flow posts the unmodified definition to /snapshot without a scope parameter', async () => {
            const def = definition();
            const copy = JSON.parse(JSON.stringify(def)) as unknown;
            publishSteps({ def });
            await publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false });
            const snapshot = posts()[0];
            expect(snapshot.path).toBe(`${DEF_PATH}/snapshot`);
            expect(snapshot.query).toBeNull();
            expect(snapshot.json).toBe(def);
            expect(snapshot.json).toEqual(copy);
            expect(snapshot.requires).toEqual({ verbs: ['write', 'execute'], target: 'instance' });
        });

        it('subflow posts to /subflow with the scope parameter', async () => {
            const def = definition({ type: 'subflow', scope: APP_SCOPE, triggerInstances: [] });
            publishSteps({ row: flowRow({ type: 'subflow', sys_scope: APP_SCOPE }), def, publishPath: `${DEF_PATH}/subflow`,
                after: { ...PUBLISHED_ROW, type: 'subflow', sys_scope: APP_SCOPE } });
            const result = await publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false });
            const subflow = posts()[0];
            expect(subflow.path).toBe(`${DEF_PATH}/subflow`);
            expect(subflow.query).toEqual({ sysparm_transaction_scope: APP_SCOPE });
            expect(subflow.json).toBe(def);
            expect(result).toMatchObject({ type: 'subflow', via: 'processflow/subflow', scope: APP_SCOPE });
            expect((posts()[1].json as Record<string, unknown>).annotation).toBe('nex subflow publish');
            expect(posts()[1].query).toEqual({ sysparm_transaction_scope: APP_SCOPE });
        });

        it('empty record scope falls back to the definition scope', async () => {
            publishSteps({ row: flowRow({ sys_scope: '' }), def: definition({ scope: APP_SCOPE }) });
            steps.splice(1, 0, { method: 'get', path: DEF_PATH, respond: definitionReply(definition({ scope: APP_SCOPE })) });
            const result = await publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false, annotation: 'release 1' });
            expect(sent[1].query).toBeNull();
            expect(sent[2].query).toEqual({ sysparm_transaction_scope: APP_SCOPE });
            expect(result.scope).toBe(APP_SCOPE);
            expect((posts()[1].json as Record<string, unknown>).annotation).toBe('release 1');
        });

        it('no scope anywhere is scope_unknown, before the POST', async () => {
            steps.push(
                { method: 'get', path: FLOW_TABLE, respond: { result: [flowRow({ sys_scope: '' })] } },
                { method: 'get', path: DEF_PATH, respond: definitionReply(definition({ scope: '' })) });
            await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'scope_unknown');
            expect(posts()).toHaveLength(0);
        });

        it('scope mismatch is refused before the POST', async () => {
            steps.push(
                { method: 'get', path: FLOW_TABLE, respond: { result: [flowRow()] } },
                { method: 'get', path: DEF_PATH, respond: definitionReply(definition({ scope: APP_SCOPE })) });
            await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'scope_mismatch');
            expect(posts()).toHaveLength(0);
        });

        it('engine version 1 is refused before the POST', async () => {
            steps.push({ method: 'get', path: FLOW_TABLE, respond: { result: [flowRow({ version: '1' })] } });
            await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'engine_version_unsupported');
            expect(sent).toHaveLength(1);
        });

        it('a missing record is flow_not_found', async () => {
            steps.push({ method: 'get', path: FLOW_TABLE, respond: { result: [] } });
            await expectPublishError(publisher.publish({ flowSysId: FLOW_ID }), 'flow_not_found');
        });

        it('a type other than flow or subflow is definition_unreadable, before the POST', async () => {
            steps.push(
                { method: 'get', path: FLOW_TABLE, respond: { result: [flowRow({ type: 'action' })] } },
                { method: 'get', path: DEF_PATH, respond: definitionReply(definition({ type: 'action' })) });
            await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'definition_unreadable');
            expect(posts()).toHaveLength(0);
        });

        it.each([
            [{ flowSysId: 'A96B7FD593D51B10AACD7BFDFABA1062' }],
            [{ flowSysId: FLOW_ID, annotation: 'a\nb' }],
            [{ flowSysId: FLOW_ID, annotation: 'x'.repeat(256) }]
        ])('rejects invalid input %#, sending nothing', async (options) => {
            await expectPublishError(publisher.publish(options), 'invalid_input');
            expect(sent).toHaveLength(0);
        });

        it('errors array is publish_rejected', async () => {
            publishSteps({ snapshot: { result: { data: {}, errorMessage: '', errorCode: 0 }, errors: [{ message: 'No Trigger instance found' }] } });
            const error = await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'publish_rejected');
            expect(error.detail?.flowSysId).toBe(FLOW_ID);
            expect(posts()).toHaveLength(1);
        });

        it('an envelope errorMessage is publish_rejected', async () => {
            publishSteps({ snapshot: { result: { data: null, errorMessage: 'No Trigger instance found in the flow definition', errorCode: 1 } } });
            const error = await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'publish_rejected');
            expect(error.detail?.providerMessage).toContain('No Trigger instance');
        });

        it('an HTTP 4xx is publish_rejected and a 5xx is publish_outcome_unknown, never retried', async () => {
            publishSteps();
            steps[2].throws = requestError(403, { error: { message: 'Insufficient rights', detail: 'row data' } });
            const rejected = await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'publish_rejected');
            expect(rejected.detail).toMatchObject({ status: 403, providerMessage: 'Insufficient rights' });

            steps = []; sent = [];
            publishSteps();
            steps[2].throws = requestError(503, '<html>busy</html>');
            const unknown = await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'publish_outcome_unknown');
            expect(unknown.detail?.status).toBe(503);
            expect(unknown.detail?.providerMessage).not.toContain('busy');
            expect(posts()).toHaveLength(1);
        });

        it('publish version is created with type Activate/Publish', async () => {
            publishSteps();
            const result = await publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false });
            expect(posts()[1].path).toBe('/api/now/processflow/versioning/create_version');
            expect((posts()[1].json as Record<string, unknown>).type).toBe('Activate/Publish');
            expect(result.version.sysId).toBe(PUBLISH_ROW_ID);
        });

        it('an unproven version is version_not_verified', async () => {
            publishSteps();
            steps[5].respond = VERSIONS_BEFORE;
            const error = await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'version_not_verified');
            expect(error.detail?.providerMessage).toBe('version_not_read_back');
            expect(error.message).toContain('was published');
        });

        it('active=false after publish is not_active_after_publish', async () => {
            publishSteps({ after: { ...PUBLISHED_ROW, active: 'false' } });
            await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'not_active_after_publish');
        });

        it('an empty or different master_snapshot after publish is not_active_after_publish', async () => {
            publishSteps({ after: { ...PUBLISHED_ROW, master_snapshot: '' } });
            await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'not_active_after_publish');
            steps = [];
            publishSteps({ after: { ...PUBLISHED_ROW, master_snapshot: '99999999999999999999999999999999' } });
            await expectPublishError(publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false }), 'not_active_after_publish');
        });

        it('reports a lease the publish left with the caller without releasing it, and a version_record mismatch', async () => {
            publishSteps({ after: { ...PUBLISHED_ROW, version_record: AUTOSAVE_ROW_ID } });
            steps[7].respond = { data: { global: { snFlowDesigner: { safeEdit: { status: { canUserEdit: true, currentEditor: null } } } } } };
            const result = await publisher.publish({ flowSysId: FLOW_ID, verifyCapture: false });
            expect(result.lease.status).toBe('held_by_caller');
            expect(result.warnings.join(' ')).toMatch(/releaseOwn/);
            expect(result.warnings.join(' ')).toMatch(/version_record/);
            expect(posts().filter(r => r.path === '/api/now/graphql').map(r => (r.json as { query: string }).query))
                .toEqual([expect.stringMatching(/^query /)]);
            expect(steps).toHaveLength(0);
        });

        it('verifies capture of the publish version against the context resolved before the POST', async () => {
            const order: string[] = [];
            const context = { intended: { sysId: UPDATE_SET, name: 'NSE-130', state: 'in progress', application: 'global' },
                effective: { sysId: UPDATE_SET, name: 'NSE-130' }, aligned: true as const };
            jest.spyOn(FlowCaptureVerifier.prototype, 'resolveContext').mockImplementation(async () => {
                order.push(`resolve after ${posts().length} posts`);
                return context;
            });
            const verify = jest.spyOn(FlowCaptureVerifier.prototype, 'verify').mockResolvedValue({
                status: 'captured', flowSysId: FLOW_ID, updateSetSysId: UPDATE_SET, expectedVersionSysId: PUBLISH_ROW_ID,
                attempts: 1, records: []
            });
            publishSteps();
            const sleep = async () => undefined;
            const result = await publisher.publish({ flowSysId: FLOW_ID, capture: { polls: 3, sleep } });
            expect(order).toEqual(['resolve after 0 posts']);
            expect(verify).toHaveBeenCalledWith({ polls: 3, sleep, flowSysId: FLOW_ID, versionSysId: PUBLISH_ROW_ID, masterSnapshotSysId: '8b8b371993d51b10aacd7bfdfaba1098', updateSetSysId: UPDATE_SET });
            expect(result.capture?.status).toBe('captured');
            expect(result.captureContext).toBe(context);
            expect(result.warnings).toEqual([]);
        });

        it('a refused capture context stops before any write', async () => {
            const refusal = new Error('Flow capture: default_update_set');
            jest.spyOn(FlowCaptureVerifier.prototype, 'resolveContext').mockRejectedValue(refusal);
            publishSteps();
            await expect(publisher.publish({ flowSysId: FLOW_ID })).rejects.toBe(refusal);
            expect(posts()).toHaveLength(0);
        });

        it('--deny-execute refuses before anything is sent', async () => {
            installPolicy([denyLayer('deny-execute', ['execute']), allowAllLayer()]);
            const error = await publisher.publish({ flowSysId: FLOW_ID }).catch((e: unknown) => e);
            expect(isPolicyRefusal(error)).toBe(true);
            expect(sent).toHaveLength(0);
        });
    });

    describe('activateArtifacts', () => {
        const ACTIVATE = '/api/now/wfa_fluent/activate_flows';
        const success = { sys_id: FLOW_ID, flow_name: FLOW_NAME, status: 'success', message: 'Published' };
        const failure = { sys_id: ACTION_ID, flow_name: 'Custom action', status: 'error', message: 'Failed', errorMessage: 'Invalid step' };

        it('200 returns all results and sends the activation body', async () => {
            steps.push({ method: 'post', path: ACTIVATE, respond: { result: { summary: { total: 1, succeeded: 1, failed: 0 }, results: [success] } } });
            const result = await publisher.activateArtifacts({ flowSysIds: [FLOW_ID] });
            expect(sent[0].json).toEqual({ flows: [{ sys_id: FLOW_ID, active: 'true', state: '' }], actions: [] });
            expect(sent[0].headers).toEqual({ 'Content-Type': 'application/json', 'Accept': 'application/json' });
            expect(sent[0].requires).toEqual({ verbs: ['write', 'execute'], target: 'instance' });
            expect(result).toEqual({
                via: 'wfa_fluent', httpStatus: 200, summary: { total: 1, succeeded: 1, failed: 0 },
                results: [{ sysId: FLOW_ID, name: FLOW_NAME, success: true, message: 'Published', raw: success }]
            });
        });

        it('207 returns partial results', async () => {
            steps.push({ method: 'post', path: ACTIVATE, status: 207,
                respond: { result: { summary: { total: 2, succeeded: 1, failed: 1 }, results: [success, failure] } } });
            const result = await publisher.activateArtifacts({ flowSysIds: [FLOW_ID], actionSysIds: [ACTION_ID] });
            expect(result.httpStatus).toBe(207);
            expect(result.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
            expect(result.results.map(r => r.success)).toEqual([true, false]);
            expect(result.results[1]).toMatchObject({ sysId: ACTION_ID, errorMessage: 'Invalid step' });
        });

        it('422 with a result body returns results, not an error', async () => {
            steps.push({ method: 'post', path: ACTIVATE, respond: null,
                throws: requestError(422, { result: { summary: { total: 1, succeeded: 0, failed: 1 }, results: [failure] } }) });
            const result = await publisher.activateArtifacts({ actionSysIds: [ACTION_ID] });
            expect(result).toMatchObject({ via: 'wfa_fluent', httpStatus: 422, summary: { total: 1, succeeded: 0, failed: 1 } });
            expect(result.results[0]).toMatchObject({ sysId: ACTION_ID, success: false, message: 'Failed', errorMessage: 'Invalid step' });
        });

        it('a result body without a summary is malformed_result', async () => {
            steps.push({ method: 'post', path: ACTIVATE, respond: { result: { results: [] } } });
            await expectPublishError(publisher.activateArtifacts({ flowSysIds: [FLOW_ID] }), 'malformed_result');
        });

        const MISSING = { error: { message: 'Requested URI does not represent any resource: /api/now/wfa_fluent/activate_flows', detail: null }, status: 'failure' };

        it('400 with the missing-resource text and allowScriptFallback=false is endpoint_missing', async () => {
            const script = jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript');
            steps.push({ method: 'post', path: ACTIVATE, respond: null, throws: requestError(400, MISSING) });
            const error = await expectPublishError(publisher.activateArtifacts({ flowSysIds: [FLOW_ID] }), 'endpoint_missing');
            expect(error.detail?.status).toBe(400);
            expect(script).not.toHaveBeenCalled();
        });

        it('another 400 is publish_rejected even with allowScriptFallback', async () => {
            const script = jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript');
            steps.push({ method: 'post', path: ACTIVATE, respond: null, throws: requestError(400, { error: { message: 'Bad flows payload' } }) });
            const error = await expectPublishError(publisher.activateArtifacts({ flowSysIds: [FLOW_ID], allowScriptFallback: true }), 'publish_rejected');
            expect(error.detail).toMatchObject({ status: 400, providerMessage: 'Bad flows payload' });
            expect(script).not.toHaveBeenCalled();
        });

        function scriptOutput(line: string): BackgroundScriptExecutionResult {
            return { raw: '', result: '', affectedRecords: '', rawResult: '', consoleResult: [],
                scriptResults: [new ScriptExecutionOutputLine(line)] };
        }

        it('fallback parses items and successCount', async () => {
            const items = [{ sys_id: FLOW_ID, status: 'success' }, { sys_id: ACTION_ID, status: 'error', errorMessage: 'x' }];
            const script = jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript')
                .mockResolvedValue(scriptOutput(`*** Script: NEX_PUBLISH_RESULT=${JSON.stringify({ items, successCount: 1 }).replace(/"/g, '&quot;')}`));
            steps.push({ method: 'post', path: ACTIVATE, respond: null, throws: requestError(400, MISSING) });
            const result = await publisher.activateArtifacts({ flowSysIds: [FLOW_ID], actionSysIds: [ACTION_ID], allowScriptFallback: true });
            expect(result).toMatchObject({ via: 'FlowDesignerUtils', summary: { total: 2, succeeded: 1, failed: 1 } });
            expect(result.httpStatus).toBeUndefined();
            expect(result.results.map(r => [r.sysId, r.success])).toEqual([[FLOW_ID, true], [ACTION_ID, false]]);
            const [source, scope] = script.mock.calls[0];
            expect(scope).toBe('global');
            expect(source).toContain('new FlowDesignerUtils()');
            expect(source).toContain('publishAll({ flows: P.flows, actions: P.actions })');
            expect(source).toContain(`var P = {"flows":[{"sys_id":"${FLOW_ID}","active":"true","state":""}],"actions":[{"sys_id":"${ACTION_ID}","active":"true","state":""}]};`);
            expect(source).toContain("gs.print('NEX_PUBLISH_RESULT=' + JSON.stringify(result));");
        });

        it('fallback with successCount greater than items is malformed_result', async () => {
            jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript')
                .mockResolvedValue(scriptOutput(`NEX_PUBLISH_RESULT=${JSON.stringify({ items: [{ sys_id: FLOW_ID }], successCount: 2 })}`));
            steps.push({ method: 'post', path: ACTIVATE, respond: null, throws: requestError(400, MISSING) });
            await expectPublishError(publisher.activateArtifacts({ flowSysIds: [FLOW_ID], allowScriptFallback: true }), 'malformed_result');
        });

        it('fallback output without the marker is malformed_result', async () => {
            jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript').mockResolvedValue(scriptOutput('*** Script: nothing'));
            steps.push({ method: 'post', path: ACTIVATE, respond: null, throws: requestError(400, MISSING) });
            await expectPublishError(publisher.activateArtifacts({ flowSysIds: [FLOW_ID], allowScriptFallback: true }), 'malformed_result');
        });

        it('policy refusal of the fallback script is rethrown', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['execute'], decidingLayer: 'deny-execute' });
            jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript').mockRejectedValue(refusal);
            steps.push({ method: 'post', path: ACTIVATE, respond: null, throws: requestError(400, MISSING) });
            await expect(publisher.activateArtifacts({ flowSysIds: [FLOW_ID], allowScriptFallback: true })).rejects.toBe(refusal);

            // A refusal the executor wrapped (raised by the HTTP gate inside its try) is unwrapped and rethrown.
            jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript')
                .mockRejectedValue(new Error('Error executing script: refused', { cause: refusal }));
            steps.push({ method: 'post', path: ACTIVATE, respond: null, throws: requestError(400, MISSING) });
            await expect(publisher.activateArtifacts({ flowSysIds: [FLOW_ID], allowScriptFallback: true })).rejects.toBe(refusal);
        });

        it('a policy refusal of the activation call is rethrown, never a fallback', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['execute'], decidingLayer: 'deny-execute' });
            const script = jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript');
            steps.push({ method: 'post', path: ACTIVATE, respond: null, throws: refusal });
            await expect(publisher.activateArtifacts({ flowSysIds: [FLOW_ID], allowScriptFallback: true })).rejects.toBe(refusal);
            expect(script).not.toHaveBeenCalled();
        });

        it.each([
            [{}],
            [{ flowSysIds: ['not-a-sys-id'] }],
            [{ flowSysIds: Array.from({ length: 101 }, () => FLOW_ID) }]
        ])('rejects invalid input %#, sending nothing', async (options) => {
            await expectPublishError(publisher.activateArtifacts(options), 'invalid_input');
            expect(sent).toHaveLength(0);
        });
    });
});
