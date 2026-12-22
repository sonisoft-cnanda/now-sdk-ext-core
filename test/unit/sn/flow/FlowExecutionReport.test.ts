/**
 * Unit tests for FlowExecutionReporter (NSE-139). The context row is wire.jsonl entry 67 (the spike's run for the
 * matching incident), re-shaped as `sysparm_display_value=all` cells; log and instance rows follow the
 * reporter's field lists.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { FlowExecutionReporter, FLOW_LOG_MESSAGE_LIMIT } from '../../../../src/sn/flow/FlowExecutionReport';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal } from '../../../../src/policy/PolicyRefusal';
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
const SNAPSHOT_ID = '8b8b371993d51b10aacd7bfdfaba1098';
const CONTEXT_ID = 'd99bb71994d51b10535eb8dd4aaafc73';
const INCIDENT_ID = '1d9b771993d51b10aacd7bfdfaba10f3';
const ACTION_TYPE_ID = 'b'.repeat(32);
const LOGIC_ID = '1'.repeat(32);
const ACTION_ID = '2'.repeat(32);
const STEP_ID = '3'.repeat(32);

function cell(value: string, display = value): { value: string; display_value: string } {
    return { value, display_value: display };
}

function reply(body: unknown, headers: Record<string, string> = {}, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function rows(result: unknown[], headers: Record<string, string> = {}): IHttpResponse<unknown> {
    return reply({ result }, headers);
}

/** wire.jsonl entry 67 as display_value=all cells, plus the fields the report reads. */
function contextRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        sys_id: cell(CONTEXT_ID), name: cell(FLOW_NAME), flow: cell(FLOW_ID, FLOW_NAME), snapshot: cell(SNAPSHOT_ID, 'snapshot'),
        state: cell('ERROR', 'Error'), error_state: cell(''), error_message: cell('Step failed'), reporting: cell('FULL', 'Full'),
        run_time: cell('12345', '12,345'), sys_created_on: cell('2026-12-21 04:13:32', '2026-12-20 22:13:32'),
        source_table: cell('incident', 'Incident'), source_record: cell(INCIDENT_ID, 'INC0010001'), is_test_run: cell('false'),
        attributes: cell(''), ...overrides
    };
}

function logRow(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        sys_id: cell(String(index % 10).repeat(31) + 'f'), context: cell(CONTEXT_ID, FLOW_NAME), level: cell('2', 'Error'),
        action: cell(`${FLOW_NAME}.${LOGIC_ID}.${ACTION_ID}.${STEP_ID}`), message: cell(`Error ${index}`),
        sys_created_on: cell('2026-12-21 04:13:33'), ...overrides
    };
}

describe('FlowExecutionReporter', () => {
    let reporter: FlowExecutionReporter;
    let handler: MockRequestHandler;
    let answers: Record<string, IHttpResponse<unknown> | Error>;

    function queryOf(table: string): string | undefined {
        const call = handler.get.mock.calls.find(([request]) => request.path === `/api/now/table/${table}`);
        return call ? String((call[0].query as Record<string, string>).sysparm_query) : undefined;
    }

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
        const instance = {
            getAlias: jest.fn().mockReturnValue('test-instance'),
            getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
        } as unknown as ServiceNowInstance;
        reporter = new FlowExecutionReporter(instance);
        answers = {
            sys_flow_context: rows([contextRow()], { date: 'Mon, 21 Dec 2026 04:14:32 GMT' }),
            sys_hub_flow: rows([{ sys_id: cell(FLOW_ID), name: cell(FLOW_NAME), latest_snapshot: cell(SNAPSHOT_ID) }]),
            sys_hub_action_type_definition: rows([]),
            sys_flow_log: rows([logRow(1)]),
            sys_hub_action_instance_v2: rows([
                { sys_id: cell(ACTION_ID), action_type: cell(ACTION_TYPE_ID, ' Update Record '), order: cell('2'), comment: cell('close it') }
            ]),
            sys_hub_step_instance: rows([
                { sys_id: cell(STEP_ID), label: cell('Update Record', ' Update Record '), order: cell('1'), step_type: cell('9'.repeat(32), 'Update Record') }
            ])
        };
        handler.get.mockImplementation(async (request: HTTPRequest) => {
            const table = request.path.replace('/api/now/table/', '');
            const answer = answers[table];
            if (answer === undefined) throw new Error(`unexpected read of ${request.path}`);
            if (answer instanceof Error) throw answer;
            return answer;
        });
    });

    it('reports state, version, reporting and the failed step from table reads only', async () => {
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.success).toBe(true);
        expect(result.execution).toEqual({
            sysId: CONTEXT_ID, name: FLOW_NAME, kind: 'flow', state: 'ERROR', errorMessage: 'Step failed',
            startedUtc: '2026-12-21 04:13:32', ageSeconds: 60, clock: 'instance', runTimeMs: 12345,
            sourceTable: 'incident', sourceRecord: INCIDENT_ID, isTestRun: false
        });
        expect(result.version).toEqual({ definitionTable: 'sys_hub_flow', definitionSysId: FLOW_ID, snapshot: SNAPSHOT_ID, latestSnapshot: SNAPSHOT_ID, isLatest: true });
        expect(result.stepData).toEqual({ reporting: 'FULL', recorded: true, valuesRecorded: true });
        expect(queryOf('sys_flow_log')).toBe(`context=${CONTEXT_ID}^level=2^ORDERBYorder^ORDERBYsys_id`);
        expect(queryOf('sys_hub_action_instance_v2')).toBe(`sys_idIN${LOGIC_ID},${ACTION_ID},${STEP_ID}`);
        for (const [request] of handler.get.mock.calls) {
            expect(request.method).toBe('GET');
            expect(request.requires).toBe(READ_ONLY);
            expect((request.query as Record<string, string>).sysparm_display_value).toBe('all');
        }
        expect(handler.post).not.toHaveBeenCalled();
        expect(handler.put).not.toHaveBeenCalled();
        expect(handler.delete).not.toHaveBeenCalled();
    });

    it('a different snapshot is isLatest=false; no Date header uses the local clock', async () => {
        answers.sys_flow_context = rows([contextRow()]);
        answers.sys_hub_flow = rows([{ sys_id: cell(FLOW_ID), name: cell(FLOW_NAME), latest_snapshot: cell('c'.repeat(32)) }]);
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.version?.isLatest).toBe(false);
        expect(result.execution?.clock).toBe('local');
    });

    it('action run uses the action definition table', async () => {
        answers.sys_flow_context = rows([contextRow({ flow: cell(ACTION_TYPE_ID), attributes: cell('{"type":"ACTION","reporting":"trace"}') })]);
        answers.sys_hub_action_type_definition = rows([{ sys_id: cell(ACTION_TYPE_ID), name: cell('My action'), latest_snapshot: cell(SNAPSHOT_ID) }]);
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.execution?.kind).toBe('action');
        expect(result.version).toMatchObject({ definitionTable: 'sys_hub_action_type_definition', definitionSysId: ACTION_TYPE_ID, isLatest: true });
        expect(queryOf('sys_hub_flow')).toBeUndefined();
        expect(result.stepData?.reporting).toBe('TRACE');
    });

    it('isLatest is null when the definition is unreadable', async () => {
        answers.sys_hub_flow = new Error('Error during request. Status: 403 Body: {}');
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.success).toBe(true);
        expect(result.version).toMatchObject({ snapshot: SNAPSHOT_ID, latestSnapshot: null, isLatest: null });
    });

    it('failing action is the last action-instance id in the path', async () => {
        const otherAction = '4'.repeat(32);
        answers.sys_flow_log = rows([logRow(1, { action: cell(`${FLOW_NAME}.${otherAction}.${LOGIC_ID}.${ACTION_ID}`) })]);
        answers.sys_hub_action_instance_v2 = rows([
            { sys_id: cell(otherAction), action_type: cell(ACTION_TYPE_ID, 'Outer'), order: cell('1'), comment: cell('') },
            { sys_id: cell(ACTION_ID), action_type: cell(ACTION_TYPE_ID, ' Update Record '), order: cell('2'), comment: cell('close it') }
        ]);
        answers.sys_hub_step_instance = rows([]);
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.failedSteps?.[0].action).toEqual({ sysId: ACTION_ID, order: '2', name: 'Update Record', comment: 'close it' });
        expect(result.failedSteps?.[0].step).toBeNull();
        expect(result.failedSteps?.[0].instances).toEqual([otherAction, LOGIC_ID, ACTION_ID]);
    });

    it('step inside the action is attributed', async () => {
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.failedSteps).toHaveLength(1);
        expect(result.failedSteps?.[0]).toMatchObject({
            path: `${FLOW_NAME}.${LOGIC_ID}.${ACTION_ID}.${STEP_ID}`,
            action: { sysId: ACTION_ID, name: 'Update Record' },
            step: { sysId: STEP_ID, order: '1', name: 'Update Record', stepType: 'Update Record' },
            message: 'Error 1', truncated: false
        });
    });

    it('a log row of another context is rejected', async () => {
        answers.sys_flow_log = rows([logRow(1), logRow(2, { context: cell('e'.repeat(32)) })]);
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.success).toBe(false);
        expect(result.errorMessage).toContain('another context');
        expect(result.failedSteps).toBeUndefined();
    });

    it('an instance row with an identity that was not requested is rejected', async () => {
        answers.sys_hub_step_instance = rows([{ sys_id: cell('5'.repeat(32)), label: cell('x'), order: cell('1'), step_type: cell('') }]);
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.success).toBe(false);
        expect(result.errorMessage).toContain('different record identity');
    });

    it('21 rows set hasMore', async () => {
        answers.sys_flow_log = rows(Array.from({ length: 21 }, (_, index) => logRow(index, { action: cell('engine') })));
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.log).toMatchObject({ count: 20, hasMore: true, readable: true });
        expect(result.failedSteps).toEqual([]);
        expect(result.log?.otherErrors).toHaveLength(20);
        expect(queryOf('sys_hub_action_instance_v2')).toBeUndefined();
        const call = handler.get.mock.calls.find(([request]) => request.path.endsWith('/sys_flow_log'));
        expect((call?.[0].query as Record<string, string>).sysparm_limit).toBe('21');
    });

    it('BASIC reports valuesRecorded=false; OFF is not recorded', async () => {
        answers.sys_flow_context = rows([contextRow({ reporting: cell('BASIC', 'Basic') })]);
        expect((await reporter.getFlowExecutionReport(CONTEXT_ID)).stepData).toEqual({ reporting: 'BASIC', recorded: true, valuesRecorded: false });
        answers.sys_flow_context = rows([contextRow({ reporting: cell('OFF', 'Off') })]);
        expect((await reporter.getFlowExecutionReport(CONTEXT_ID)).stepData).toEqual({ reporting: 'OFF', recorded: false, valuesRecorded: false });
        answers.sys_flow_context = rows([contextRow({ reporting: cell('') })]);
        expect((await reporter.getFlowExecutionReport(CONTEXT_ID)).stepData).toEqual({ reporting: null, recorded: false, valuesRecorded: null });
    });

    it('long message is truncated at 16384', async () => {
        answers.sys_flow_log = rows([logRow(1, { message: cell('x'.repeat(FLOW_LOG_MESSAGE_LIMIT + 10)) })]);
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.failedSteps?.[0].message).toHaveLength(16384);
        expect(result.failedSteps?.[0].truncated).toBe(true);
    });

    it('an empty or unreadable log is said not to prove that none were logged', async () => {
        answers.sys_flow_log = rows([]);
        let result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.log).toMatchObject({ count: 0, readable: true });
        expect(result.log?.note).toContain('does not prove');
        answers.sys_flow_log = new Error('Error during request. Status: 403 Body: {}');
        result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.success).toBe(true);
        expect(result.log).toMatchObject({ count: 0, readable: false });
    });

    it('a missing context is success=false; an invalid id throws before sending', async () => {
        answers.sys_flow_context = rows([]);
        const result = await reporter.getFlowExecutionReport(CONTEXT_ID);
        expect(result.success).toBe(false);
        expect(result.errorMessage).toContain('not found');
        handler.get.mockClear();
        await expect(reporter.getFlowExecutionReport('not-an-id')).rejects.toThrow('Invalid context ID format');
        await expect(reporter.getFlowExecutionReport('')).rejects.toThrow('Context ID is required');
        expect(handler.get).not.toHaveBeenCalled();
    });

    it('a policy refusal is rethrown unchanged', async () => {
        const refusal = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'deny' });
        answers.sys_flow_log = refusal;
        await expect(reporter.getFlowExecutionReport(CONTEXT_ID)).rejects.toBe(refusal);
    });

    describe('listFlowExecutions', () => {
        it('filters by source record, flow and unfinished states, newest first', async () => {
            answers.sys_flow_context = rows([contextRow({ state: cell('WAITING', 'Waiting') })]);
            const result = await reporter.listFlowExecutions({ sourceRecord: INCIDENT_ID, flowSysId: FLOW_ID, activeOnly: true, limit: 5 });
            expect(queryOf('sys_flow_context')).toBe(
                `source_record=${INCIDENT_ID}^flow=${FLOW_ID}^stateINQUEUED,IN_PROGRESS,CONTINUE_SYNC,WAITING,PAUSED,PAUSED_IN_DEBUG^ORDERBYDESCsys_created_on`);
            const call = handler.get.mock.calls[0][0];
            expect((call.query as Record<string, string>).sysparm_limit).toBe('6');
            expect(result).toEqual({
                success: true, hasMore: false,
                executions: [{ sysId: CONTEXT_ID, name: FLOW_NAME, state: 'WAITING', createdUtc: '2026-12-21 04:13:32', runTimeMs: 12345, sourceRecord: INCIDENT_ID, errorMessage: 'Step failed' }]
            });
        });

        it('the extra row sets hasMore', async () => {
            answers.sys_flow_context = rows([contextRow(), contextRow({ sys_id: cell('f'.repeat(32)) })]);
            const result = await reporter.listFlowExecutions({ sourceRecord: INCIDENT_ID, limit: 1 });
            expect(result.executions).toHaveLength(1);
            expect(result.hasMore).toBe(true);
        });

        it('a row outside the filter fails the list', async () => {
            answers.sys_flow_context = rows([contextRow()]);
            const result = await reporter.listFlowExecutions({ activeOnly: true });
            expect(result.success).toBe(false);
        });

        it('refuses a bad sys_id or limit before sending', async () => {
            await expect(reporter.listFlowExecutions({ sourceRecord: 'x^ORsys_id!=1' })).rejects.toThrow('sourceRecord');
            await expect(reporter.listFlowExecutions({ limit: 0 })).rejects.toThrow('Limit');
            expect(handler.get).not.toHaveBeenCalled();
        });
    });
});
