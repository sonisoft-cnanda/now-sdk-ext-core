/**
 * Unit tests for FlowRecordTester (NSE-140). Fixtures are trimmed from wire.jsonl of the Phase 0 spike:
 * entry 32 (ProcessFlow definition read of the spike flow, with its record_create trigger on incident;
 * envelope `{data, errorMessage: '', errorCode: 0}`) and the sys_flow_context row the spike's flow run left
 * (state COMPLETE, empty error_message). The test endpoint itself was not exercised by the spike, so its
 * answers here are modelled (bare context id in result.data; errorMessage/errorCode refusals).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { gzipSync } from 'node:zlib';
import { FlowRecordTester } from '../../../../src/sn/flow/FlowRecordTester';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal, isPolicyRefusal } from '../../../../src/policy/PolicyRefusal';
import { READ_ONLY } from '../../../../src/policy/PolicyTypes';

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
const TRIGGER_ID = '4b6bbfd593d51b10aacd7bfdfaba108b';
const RECORD_ID = '1d9b771993d51b10aacd7bfdfaba10f3';
const CONTEXT_ID = 'd99bb71994d51b10535eb8dd4aaafc73';
const SUBFLOW_ID = 'b'.repeat(32);
const CONDITION = 'short_descriptionSTARTSWITHnexspike-flow-20261221041230';

/** wire.jsonl entry 32: the trigger instance, trimmed to name/value inputs and identity fields. */
function triggerInstance(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: TRIGGER_ID,
        flowSysId: FLOW_ID,
        name: 'Created',
        inputs: [
            { name: 'condition', value: CONDITION, displayValue: CONDITION },
            { name: 'run_on_extended', value: 'false', displayValue: 'false' },
            { name: 'run_flow_in', value: 'any', displayValue: 'any' },
            { name: 'table', value: 'incident', displayValue: 'incident' }
        ],
        outputs: [{ name: 'current', type: 'document_id' }, { name: 'table_name', type: 'table_name' }],
        type: 'record_create',
        triggerDefinitionId: '798916a0c31322002841b63b12d3ae7c',
        triggerType: 'Record',
        ...overrides
    };
}

/** wire.jsonl entry 32: the definition, trimmed to a handful of its 69 keys. */
function flowDefinition(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: FLOW_ID,
        name: FLOW_NAME,
        internalName: 'nexspikeflow20261221041230_a',
        type: 'flow',
        scope: 'global',
        status: 'draft',
        actionInstances: [],
        flowLogicInstances: [],
        triggerInstances: [triggerInstance()],
        ...overrides
    };
}

function subflowDefinition(): Record<string, unknown> {
    return { id: SUBFLOW_ID, name: 'Spike subflow', type: 'subflow', scope: 'global', triggerInstances: [], inputs: [{ name: 'count' }] };
}

/** The spike's sys_flow_context row (state COMPLETE, empty error_message), plus run_time. */
function contextRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        sys_id: CONTEXT_ID, state: 'COMPLETE', error_message: '', run_time: '1530',
        source_table: 'incident', source_record: RECORD_ID, ...overrides
    };
}

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function rows(result: unknown[]): IHttpResponse<unknown> {
    return reply({ result });
}

function envelope(data: unknown, extra: Record<string, unknown> = {}): IHttpResponse<unknown> {
    return reply({ result: { data, errorMessage: '', errorCode: 0, ...extra } });
}

function gz(inputs: Array<{ name: string; value: unknown }>): string {
    return gzipSync(Buffer.from(JSON.stringify(inputs), 'utf8')).toString('base64');
}

describe('FlowRecordTester', () => {
    let tester: FlowRecordTester;
    let handler: MockRequestHandler;
    /** GET answers keyed by path; a function is called per request; an Error is thrown. */
    let gets: Record<string, IHttpResponse<unknown> | Error | ((request: HTTPRequest) => IHttpResponse<unknown>)>;
    let clock: number;
    let sleeps: number[];

    const makeTester = (): FlowRecordTester => {
        const instance = {
            getAlias: jest.fn().mockReturnValue('test-instance'),
            getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
        } as unknown as ServiceNowInstance;
        return new FlowRecordTester(instance, {
            now: () => clock,
            sleep: async (ms: number) => { sleeps.push(ms); clock += ms; }
        });
    };

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        SessionManager.resetInstance();
        handler = new MockRequestHandler();
        const auth = new MockAuthenticationHandler();
        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(auth as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
            .mockReturnValue(handler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);
        clock = 1_000_000;
        sleeps = [];
        tester = makeTester();
        gets = {
            '/api/now/table/sys_hub_flow': rows([{ sys_id: FLOW_ID, name: FLOW_NAME, type: 'flow', sys_scope: 'global' }]),
            [`/api/now/processflow/flow/${FLOW_ID}`]: envelope(flowDefinition(), { integrationsPluginActive: false }),
            '/api/now/table/incident': rows([{ sys_id: RECORD_ID }]),
            [`/api/now/table/sys_flow_context/${CONTEXT_ID}`]: reply({ result: contextRow() })
        };
        handler.get.mockImplementation(async (request: HTTPRequest) => {
            const answer = gets[request.path];
            if (answer === undefined) throw new Error(`unexpected GET ${request.path}`);
            if (answer instanceof Error) throw answer;
            return typeof answer === 'function' ? answer(request) : answer;
        });
        handler.post.mockResolvedValue(envelope(CONTEXT_ID));
    });

    const getPaths = (): string[] => handler.get.mock.calls.map(call => call[0].path);
    const testPost = (): HTTPRequest => handler.post.mock.calls[0][0];
    const body = (): Record<string, unknown> => testPost().json as Record<string, unknown>;

    describe('testFlowWithRecord', () => {
        it('outputMap is {current, table_name} from the trigger table', async () => {
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });

            expect(handler.post).toHaveBeenCalledTimes(1);
            expect(testPost().path).toBe(`/api/now/processflow/flow/${FLOW_ID}/test`);
            expect(testPost().query).toEqual({ sysparm_transaction_scope: 'global' });
            expect(testPost().requires).toBeUndefined();
            expect(testPost().sensitive).toBe(true);
            expect(body().outputMap).toEqual({ current: RECORD_ID, table_name: 'incident' });
            expect(result.trigger).toEqual({ type: 'record_create', table: 'incident' });
            expect(result.recordSysId).toBe(RECORD_ID);
            expect(result.flow).toEqual({ sysId: FLOW_ID, name: FLOW_NAME, type: 'flow', scope: 'global' });
            const recordRead = handler.get.mock.calls.find(call => call[0].path === '/api/now/table/incident')?.[0];
            expect(recordRead?.query).toMatchObject({ sysparm_query: `sys_id=${RECORD_ID}`, sysparm_limit: '1', sysparm_fields: 'sys_id' });
            expect(recordRead?.requires).toBe(READ_ONLY);
            expect(recordRead?.sensitive).toBe(true);
            expect(handler.get.mock.calls.find(call => call[0].path === '/api/now/table/sys_hub_flow')?.[0].sensitive).toBe(true);
            expect(handler.get.mock.calls.find(call => call[0].path === `/api/now/processflow/flow/${FLOW_ID}`)?.[0].sensitive).toBe(true);
        });

        it('default full payload spreads the definition, repeats it under flow, and sends tracingEnabled false', async () => {
            await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            const definition = flowDefinition();
            expect(body()).toEqual({
                ...definition,
                flow: definition,
                outputMap: { current: RECORD_ID, table_name: 'incident' },
                runOnThread: true,
                tracingEnabled: false
            });
        });

        it('core payload shape sends exactly FlowManager.testFlow keys', async () => {
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID, payloadShape: 'core', runOnThread: false });
            expect(body()).toEqual({
                flow: flowDefinition(),
                outputMap: { current: RECORD_ID, table_name: 'incident' },
                runOnThread: false
            });
            expect(result.payloadShape).toBe('core');
        });

        it('a COMPLETE context with an empty error_message (spike row) is completed and passed', async () => {
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result).toMatchObject({
                success: true, dispatched: true, contextId: CONTEXT_ID, status: 'completed', passed: true, errorCode: 0,
                execution: { sysId: CONTEXT_ID, state: 'COMPLETE', errorMessage: null, runTimeMs: 1530 },
                contextReads: 1
            });
            const contextRead = handler.get.mock.calls.find(call => call[0].path.startsWith('/api/now/table/sys_flow_context/'))?.[0];
            expect(contextRead?.requires).toBe(READ_ONLY);
            expect(contextRead?.sensitive).toBe(true);
            expect(result.outputs).toBeUndefined();
        });

        it('non-record trigger is refused before dispatch', async () => {
            gets[`/api/now/processflow/flow/${FLOW_ID}`] = envelope(flowDefinition({
                triggerInstances: [triggerInstance({ type: 'daily', triggerType: 'Scheduled', inputs: [] })]
            }));
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(handler.post).not.toHaveBeenCalled();
            expect(result.success).toBe(false);
            expect(result.dispatched).toBe(false);
            expect(result.errorMessage).toMatch(/found daily; flow was not dispatched$/);
            expect(getPaths()).not.toContain('/api/now/table/incident');
        });

        it('a definition without a trigger instance is refused before dispatch', async () => {
            gets[`/api/now/processflow/flow/${FLOW_ID}`] = envelope(flowDefinition({ triggerInstances: [] }));
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(handler.post).not.toHaveBeenCalled();
            expect(result.errorMessage).toMatch(/has no trigger instance; flow was not dispatched$/);
        });

        it('record missing from the trigger table is refused before dispatch', async () => {
            gets['/api/now/table/incident'] = rows([]);
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(handler.post).not.toHaveBeenCalled();
            expect(result.success).toBe(false);
            expect(result.errorMessage).toBe(`record ${RECORD_ID} was not found in trigger table incident; flow was not dispatched`);
        });

        it('an invalid recordSysId or an inputs argument is refused without any request', async () => {
            const bad = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: 'INC0010001' });
            expect(bad.errorMessage).toBe('recordSysId must be a 32-character sys_id; flow was not dispatched');
            const withInputs = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID, inputs: { a: 1 } });
            expect(withInputs.errorMessage).toMatch(/takes a record, not inputs.*; flow was not dispatched$/);
            expect(handler.get).not.toHaveBeenCalled();
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('a subflow is refused by testFlowWithRecord before dispatch', async () => {
            gets['/api/now/table/sys_hub_flow'] = rows([{ sys_id: SUBFLOW_ID, name: 'Spike subflow', type: 'subflow', sys_scope: 'global' }]);
            gets[`/api/now/processflow/flow/${SUBFLOW_ID}`] = envelope(subflowDefinition());
            const result = await tester.testFlowWithRecord({ flowId: SUBFLOW_ID, recordSysId: RECORD_ID });
            expect(handler.post).not.toHaveBeenCalled();
            expect(result.errorMessage).toMatch(/is a subflow; use testSubflow.*; flow was not dispatched$/);
        });

        it('resolves an exact name, and refuses an ambiguous one', async () => {
            await tester.testFlowWithRecord({ flowId: FLOW_NAME, recordSysId: RECORD_ID });
            expect(handler.get.mock.calls[0][0].query).toMatchObject({
                sysparm_query: `name=${FLOW_NAME}`, sysparm_limit: '2', sysparm_fields: 'sys_id,name,type,sys_scope'
            });
            expect(handler.post).toHaveBeenCalledTimes(1);

            handler.post.mockClear();
            gets['/api/now/table/sys_hub_flow'] = rows([
                { sys_id: FLOW_ID, name: FLOW_NAME, type: 'flow', sys_scope: 'global' },
                { sys_id: 'c'.repeat(32), name: FLOW_NAME, type: 'flow', sys_scope: 'global' }
            ]);
            const ambiguous = await tester.testFlowWithRecord({ flowId: FLOW_NAME, recordSysId: RECORD_ID });
            expect(ambiguous.errorMessage).toMatch(/is ambiguous; pass the sys_id; flow was not dispatched$/);
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('a requested scope that differs from the stored sys_scope is refused before dispatch', async () => {
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID, scope: 'e'.repeat(32) });
            expect(handler.post).not.toHaveBeenCalled();
            expect(result.errorMessage).toMatch(/is in scope global, not the requested e{32}; flow was not dispatched$/);
        });

        it('takes the table from the stored trigger only when it is the same trigger instance', async () => {
            const noTable = triggerInstance({ inputs: [{ name: 'condition', value: CONDITION }] });
            gets[`/api/now/processflow/flow/${FLOW_ID}`] = envelope(flowDefinition({ triggerInstances: [noTable] }));
            gets['/api/now/table/sys_hub_trigger_instance_v2'] = rows([{
                sys_id: TRIGGER_ID, trigger_type: 'record_create', trigger_inputs: gz([{ name: 'table', value: 'incident' }])
            }]);
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result.trigger).toEqual({ type: 'record_create', table: 'incident' });
            expect(body().outputMap).toEqual({ current: RECORD_ID, table_name: 'incident' });

            handler.post.mockClear();
            gets['/api/now/table/sys_hub_trigger_instance_v2'] = rows([{
                sys_id: 'f'.repeat(32), trigger_type: 'record_create', trigger_inputs: gz([{ name: 'table', value: 'incident' }])
            }]);
            const other = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(other.errorMessage).toMatch(/record_create trigger of .* has no table; flow was not dispatched$/);
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('HTTP 200 with errorMessage is a refusal with the context id', async () => {
            handler.post.mockResolvedValue(envelope(CONTEXT_ID, { errorMessage: 'Flow has validation errors', errorCode: 0 }));
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result.success).toBe(false);
            expect(result.dispatched).toBe(true);
            expect(result.contextId).toBe(CONTEXT_ID);
            expect(result.errorMessage).toBe(`Flow test dispatch failed for ${FLOW_ID}: Flow has validation errors (flow context ${CONTEXT_ID})`);
            expect(handler.post).toHaveBeenCalledTimes(1);
            expect(getPaths().some(path => path.includes('sys_flow_context'))).toBe(false);
        });

        it('a non-zero errorCode or no result at all is a failed dispatch', async () => {
            handler.post.mockResolvedValue(reply({ result: { data: null, errorCode: 500 } }));
            const coded = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(coded).toMatchObject({ success: false, errorCode: 500 });
            expect(coded.errorMessage).toBe(`Flow test dispatch failed for ${FLOW_ID}: the test endpoint returned errorCode 500`);

            handler.post.mockResolvedValue(reply({ result: null }));
            const empty = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(empty.success).toBe(false);
            expect(empty.errorMessage).toMatch(/returned no answer$/);
            expect(handler.post).toHaveBeenCalledTimes(2);
        });

        it('bare id answer is accepted', async () => {
            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = new Error('Request failed with status 404');
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result).toMatchObject({ success: true, contextId: CONTEXT_ID, status: 'accepted', contextReads: 1 });
            expect(result.passed).toBeUndefined();
            expect(result.execution).toBeUndefined();
            expect(result.contextReadError).toBe(`sys_flow_context ${CONTEXT_ID} could not be read (status 404)`);
        });

        it('an object answer naming context_id with a state is classified', async () => {
            handler.post.mockResolvedValue(envelope({ context_id: CONTEXT_ID, state: 'success' }));
            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = new Error('Request failed with status 404');
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result).toMatchObject({ success: true, contextId: CONTEXT_ID, status: 'completed', passed: true });
        });

        it('context with a different sys_id is not evidence', async () => {
            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = reply({ result: contextRow({ sys_id: '9'.repeat(32), state: 'ERROR' }) });
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result.success).toBe(true);
            expect(result.execution).toBeUndefined();
            expect(result.status).toBe('accepted');
            expect(result.passed).toBeUndefined();
            expect(result.contextReadError).toMatch(/not context .*; not evidence$/);
        });

        it('a context with an empty state is not evidence', async () => {
            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = reply({ result: contextRow({ state: '' }) });
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result.execution).toBeUndefined();
            expect(result.contextReadError).toMatch(/has no state; not evidence$/);
        });

        it('Complete with error_message is passed=false', async () => {
            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = reply({ result: contextRow({ error_message: 'Action failed: insufficient rights' }) });
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result).toMatchObject({ success: true, status: 'completed', passed: false });
            expect(result.execution).toEqual({ sysId: CONTEXT_ID, state: 'COMPLETE', errorMessage: 'Action failed: insufficient rights', runTimeMs: 1530 });
        });

        it('wait polls every second until the context is terminal', async () => {
            const states = ['IN_PROGRESS', 'WAITING', 'COMPLETE'];
            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = () => reply({ result: contextRow({ state: states.shift() ?? 'COMPLETE' }) });
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID, wait: true });
            expect(result).toMatchObject({ status: 'completed', passed: true, contextReads: 3 });
            expect(result.timedOut).toBeUndefined();
            expect(sleeps).toEqual([1000, 1000]);
        });

        it('wait stops at the timeout without cancelling', async () => {
            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = reply({ result: contextRow({ state: 'IN_PROGRESS' }) });
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID, wait: true, timeoutSeconds: 5 });
            expect(result).toMatchObject({ success: true, status: 'accepted', timedOut: true, contextReads: 6 });
            expect(result.passed).toBeUndefined();
            expect(result.execution?.state).toBe('IN_PROGRESS');
            expect(sleeps).toEqual([1000, 1000, 1000, 1000, 1000]);
            expect(handler.post).toHaveBeenCalledTimes(1);
            expect(handler.put).not.toHaveBeenCalled();
            expect(handler.delete).not.toHaveBeenCalled();
            expect(getPaths().filter(path => path.includes('cancel'))).toEqual([]);
        });

        it('wait defaults to a 60 s cap and never sleeps past it', async () => {
            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = reply({ result: contextRow({ state: 'IN_PROGRESS' }) });
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID, wait: true, pollIntervalSeconds: 7 });
            expect(result.timedOut).toBe(true);
            expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(60_000);
            expect(sleeps[sleeps.length - 1]).toBe(4000);
            expect(Math.max(...sleeps)).toBe(7000);
        });

        it('invalid timeout or poll interval is refused without any request', async () => {
            const zero = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID, timeoutSeconds: 0 });
            expect(zero.errorMessage).toMatch(/timeoutSeconds .*; flow was not dispatched$/);
            const poll = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID, pollIntervalSeconds: -1 });
            expect(poll.errorMessage).toMatch(/pollIntervalSeconds .*; flow was not dispatched$/);
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('a policy refusal of the test request is rethrown unchanged', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['execute', 'write'], decidingLayer: 'deny-execute' });
            handler.post.mockRejectedValue(refusal);
            let thrown: unknown;
            try {
                await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            } catch (error) {
                thrown = error;
            }
            expect(thrown).toBe(refusal);
            expect(isPolicyRefusal(thrown)).toBe(true);
        });

        it('a policy refusal of a read is rethrown unchanged', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'deny' });
            gets['/api/now/table/incident'] = refusal as unknown as Error;
            await expect(tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID })).rejects.toBe(refusal);
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('a dispatch that fails without a status says the run may have started, and is not retried', async () => {
            handler.post.mockRejectedValue(new Error('socket hang up'));
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result).toMatchObject({ success: false, dispatched: true });
            expect(result.errorMessage).toMatch(/the run may have started, check sys_flow_context before retrying$/);
            expect(handler.post).toHaveBeenCalledTimes(1);
        });

        it('a sensitive HTTP failure still recovers the status and does not retry', async () => {
            handler.post.mockRejectedValue(new Error('Sensitive request failed with status 500; no payload diagnostics retained'));
            const result = await tester.testFlowWithRecord({ flowId: FLOW_ID, recordSysId: RECORD_ID });
            expect(result).toMatchObject({ success: false, dispatched: true });
            expect(result.errorMessage).toMatch(/status 500/);
            expect(result.errorMessage).not.toMatch(/the run may have started/);
            expect(handler.post).toHaveBeenCalledTimes(1);
        });
    });

    describe('testSubflow', () => {
        beforeEach(() => {
            gets['/api/now/table/sys_hub_flow'] = rows([{ sys_id: SUBFLOW_ID, name: 'Spike subflow', type: 'subflow', sys_scope: 'global' }]);
            gets[`/api/now/processflow/flow/${SUBFLOW_ID}`] = envelope(subflowDefinition());
            gets['/api/now/table/sys_flow_runtime_value'] = rows([{
                context: CONTEXT_ID, type: 'output',
                value: JSON.stringify({
                    total: { value: '3', displayValue: '3', hasValue: true },
                    unset: { hasValue: false }
                })
            }]);
        });

        it('subflow sends inputs as outputMap and refuses a record', async () => {
            const result = await tester.testSubflow({ flowId: SUBFLOW_ID, inputs: { count: 3 } });
            expect(handler.post).toHaveBeenCalledTimes(1);
            expect(testPost().path).toBe(`/api/now/processflow/flow/${SUBFLOW_ID}/test`);
            expect(testPost().sensitive).toBe(true);
            expect(body().outputMap).toEqual({ count: 3 });
            expect(body().flow).toEqual(subflowDefinition());
            expect(result).toMatchObject({ success: true, inputs: { count: 3 }, status: 'completed', passed: true });
            expect(result.trigger).toBeUndefined();
            expect(getPaths()).not.toContain('/api/now/table/incident');

            handler.post.mockClear();
            handler.get.mockClear();
            const withRecord = await tester.testSubflow({ flowId: SUBFLOW_ID, recordSysId: RECORD_ID });
            expect(withRecord.errorMessage).toMatch(/takes inputs, not a record.*; subflow was not dispatched$/);
            expect(handler.get).not.toHaveBeenCalled();
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('defaults inputs to {} and refuses non-object inputs', async () => {
            await tester.testSubflow({ flowId: SUBFLOW_ID });
            expect(body().outputMap).toEqual({});
            const bad = await tester.testSubflow({ flowId: SUBFLOW_ID, inputs: [1, 2] as unknown as Record<string, unknown> });
            expect(bad.errorMessage).toBe('inputs must be a plain object; subflow was not dispatched');
        });

        it('a flow is refused by testSubflow before dispatch', async () => {
            gets['/api/now/table/sys_hub_flow'] = rows([{ sys_id: FLOW_ID, name: FLOW_NAME, type: 'flow', sys_scope: 'global' }]);
            const flow = await tester.testSubflow({ flowId: FLOW_ID });
            expect(flow.success).toBe(false);
            expect(flow.errorMessage).toMatch(/is not a subflow; use testFlowWithRecord.*; subflow was not dispatched$/);
            expect(handler.post).not.toHaveBeenCalled();
        });

        it('reads outputs from sys_flow_runtime_value when the context carries none', async () => {
            const result = await tester.testSubflow({ flowId: SUBFLOW_ID, inputs: { count: 3 } });
            expect(result.outputs).toEqual({ total: { value: '3', displayValue: '3' } });
            expect(result.sensitiveOutputs).toEqual(['total']); // this definition declares no outputs
            const read = handler.get.mock.calls.find(call => call[0].path === '/api/now/table/sys_flow_runtime_value')?.[0];
            expect(read?.query).toMatchObject({ sysparm_query: `context=${CONTEXT_ID}^type=output`, sysparm_fields: 'context,type,value' });
            expect(read?.sensitive).toBe(true);
            expect(read?.requires).toBe(READ_ONLY);
        });

        it.each([['password2', ['total']], ['integer', []]])('classifies outputs by the sent definition: %s', async (type, expected) => {
            gets[`/api/now/processflow/flow/${SUBFLOW_ID}`] = envelope({ ...subflowDefinition(), outputs: [{ name: 'total', type }] });
            const result = await tester.testSubflow({ flowId: SUBFLOW_ID });
            expect(body().flow).toMatchObject({ outputs: [{ name: 'total', type }] });
            expect(result.sensitiveOutputs).toEqual(expected);
        });

        it('prefers outputs on the context row and rejects runtime rows of another context', async () => {
            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = reply({ result: contextRow({ outputs: '{"total":"5"}' }) });
            const fromContext = await tester.testSubflow({ flowId: SUBFLOW_ID });
            expect(fromContext.outputs).toEqual({ total: '5' });
            expect(getPaths()).not.toContain('/api/now/table/sys_flow_runtime_value');

            gets[`/api/now/table/sys_flow_context/${CONTEXT_ID}`] = reply({ result: contextRow() });
            gets['/api/now/table/sys_flow_runtime_value'] = rows([{ context: '8'.repeat(32), type: 'output', value: '{}' }]);
            const foreign = await tester.testSubflow({ flowId: SUBFLOW_ID });
            expect(foreign.outputs).toBeNull();
            expect(foreign.outputsReadError).toMatch(/another context or type$/);
        });
    });
});
