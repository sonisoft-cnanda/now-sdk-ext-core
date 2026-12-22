/**
 * Unit tests for FlowWhy (NSE-138). Fixtures are trimmed from wire.jsonl of the Phase 0 spike: entry 60
 * (published sys_hub_flow), entries 8 and 10 (sys_db_object incident -> task, real sys_ids), entry 67
 * (sys_flow_context of the run for the matching incident). Trigger inputs are gzip+base64 like entry 63.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { gzipSync } from 'node:zlib';
import { FlowWhy, FlowWhyError, analyzeTriggerCondition, FLOW_WHY_INTERPRETATION } from '../../../../src/sn/flow/FlowWhy';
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
const SNAPSHOT_ID = '8b8b371993d51b10aacd7bfdfaba1098';
const TRIGGER_ID = '4b6bbfd593d51b10aacd7bfdfaba108b';
const CONDITION = 'short_descriptionSTARTSWITHnexspike-flow-20261221041230';
const INCIDENT_ID = '1d9b771993d51b10aacd7bfdfaba10f3';
const CONTEXT_ID = 'd99bb71994d51b10535eb8dd4aaafc73';
const INCIDENT_TABLE_ID = '1c79cf4b60641310850b62161f06bb62';
const TASK_TABLE_ID = '1727030b60601310850b62161f06bb89';
const USER_ID = '6816f79cc0a8016401c5a33be04be441';

function gz(inputs: Array<{ name: string; value: unknown }>): string {
    return gzipSync(Buffer.from(JSON.stringify(inputs), 'utf8')).toString('base64');
}

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function rows(result: unknown[]): IHttpResponse<unknown> {
    return reply({ result });
}

function failure(status: number): Error {
    return new Error(`Error during request. Status: ${status} Body: {}`);
}

/** wire.jsonl entry 60, trimmed. */
function flowRow(overrides: Record<string, string> = {}): Record<string, string> {
    return { sys_id: FLOW_ID, name: FLOW_NAME, type: 'flow', status: 'published', active: 'true', version: '2', master_snapshot: SNAPSHOT_ID, latest_snapshot: SNAPSHOT_ID, ...overrides };
}

/** wire.jsonl entry 67. */
const CONTEXT_ROW = {
    error_message: '', sys_id: CONTEXT_ID, source_record: INCIDENT_ID, sys_created_on: '2026-12-21 04:13:32',
    name: FLOW_NAME, state: 'COMPLETE', source_table: 'incident', flow: FLOW_ID, run_time: '1234'
};

interface Scenario {
    triggerType: string;
    triggerTable: string;
    condition: string;
    runOnExtended?: string;
    flow: Record<string, string>;
    recordTable: string;
    /** Group query (after `sys_id=<record>^`) to answer: a row, none, or an error. */
    probe: (group: string) => IHttpResponse<unknown> | Error;
    contexts: unknown[];
    count: IHttpResponse<unknown> | Error;
    dictionary: unknown[];
}

describe('FlowWhy', () => {
    let why: FlowWhy;
    let handler: MockRequestHandler;
    let scenario: Scenario;
    let probes: string[];

    function sentQueries(table: string): string[] {
        return handler.get.mock.calls
            .map(([request]) => request)
            .filter(request => request.path === `/api/now/table/${table}`)
            .map(request => String((request.query as Record<string, string>).sysparm_query));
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
        why = new FlowWhy(instance);
        probes = [];
        scenario = {
            triggerType: 'record_create',
            triggerTable: 'incident',
            condition: CONDITION,
            flow: flowRow(),
            recordTable: 'incident',
            probe: () => rows([{ sys_id: INCIDENT_ID }]),
            contexts: [CONTEXT_ROW],
            count: reply({ result: { stats: { count: '1' } } }),
            dictionary: [
                { name: 'task', element: 'number', reference: '' },
                { name: 'task', element: 'short_description', reference: '' },
                { name: 'incident', element: 'caller_id', reference: 'sys_user' },
                { name: 'task', element: 'assigned_to', reference: 'sys_user' }
            ]
        };
        handler.get.mockImplementation(async (request: HTTPRequest) => {
            const query = (request.query ?? {}) as Record<string, string>;
            const q = String(query.sysparm_query ?? '');
            if (request.path === '/api/now/stats/sys_flow_context') {
                if (scenario.count instanceof Error) throw scenario.count;
                return scenario.count;
            }
            const table = request.path.replace('/api/now/table/', '');
            switch (table) {
                case 'sys_hub_flow':
                    return rows(q === `sys_id=${FLOW_ID}` || q === `name=${FLOW_NAME}` ? [scenario.flow] : []);
                case 'sys_hub_trigger_instance_v2': {
                    const inputs = [
                        { name: 'table', value: scenario.triggerTable },
                        { name: 'condition', value: scenario.condition },
                        ...(scenario.runOnExtended !== undefined ? [{ name: 'run_on_extended', value: scenario.runOnExtended }] : [])
                    ];
                    return rows([{ sys_id: TRIGGER_ID, trigger_type: scenario.triggerType, trigger_inputs: gz(inputs) }]);
                }
                case 'sys_hub_trigger_instance':
                    return rows([]);
                case 'sys_flow_record_trigger':
                    return rows([{ sys_id: 'd38b371993d51b10aacd7bfdfaba10d6', table: 'incident', condition: CONDITION, active: 'true' }]);
                case 'sys_db_object':
                    if (q === 'name=incident') return rows([{ sys_id: INCIDENT_TABLE_ID, name: 'incident', super_class: TASK_TABLE_ID }]);
                    if (q === 'name=task') return rows([{ sys_id: TASK_TABLE_ID, name: 'task', super_class: '' }]);
                    if (q === `sys_id=${TASK_TABLE_ID}`) return rows([{ sys_id: TASK_TABLE_ID, name: 'task', super_class: '' }]);
                    if (q === 'name=sys_user') return rows([{ sys_id: '2'.repeat(32), name: 'sys_user', super_class: '' }]);
                    return rows([]);
                case 'sys_dictionary':
                    return rows(scenario.dictionary);
                case 'sys_flow_context':
                    return rows(scenario.contexts);
                default: {
                    if (table !== scenario.recordTable) throw new Error(`unexpected read of ${request.path}`);
                    if (q === `sys_id=${INCIDENT_ID}` || q === 'number=INC0010001') {
                        return rows([{ sys_id: INCIDENT_ID, number: 'INC0010001', short_description: 'nexspike-flow-20261221041230 match' }]);
                    }
                    const prefix = `sys_id=${INCIDENT_ID}^`;
                    if (!q.startsWith(prefix)) throw new Error(`unexpected query ${q}`);
                    const group = q.slice(prefix.length);
                    probes.push(group);
                    const answer = scenario.probe(group);
                    if (answer instanceof Error) throw answer;
                    return answer;
                }
            }
        });
    });

    function explain(record = 'INC0010001', flow = FLOW_ID) {
        return why.explain({ flow, recordTable: scenario.recordTable, record });
    }

    it('eligible_now for the published matching flow, with the probe sent as sys_id=<record>^<condition>', async () => {
        const result = await explain();
        expect(result.verdict).toBe('eligible_now');
        expect(result.reasons).toEqual([]);
        expect(result.flow).toEqual({ sysId: FLOW_ID, name: FLOW_NAME, type: 'flow', active: true, status: 'published' });
        expect(result.record).toEqual({ table: 'incident', sysId: INCIDENT_ID, label: 'INC0010001' });
        expect(result.trigger?.operations).toEqual(['insert']);
        expect(result.condition).toEqual({ value: CONDITION, tested: true, matched: true, groups: [{ query: CONDITION, matched: true }] });
        expect(probes).toEqual([CONDITION]);
        expect(result.interpretation).toBe(FLOW_WHY_INTERPRETATION);
    });

    it('every request is a GET declared READ_ONLY', async () => {
        await explain();
        expect(handler.post).not.toHaveBeenCalled();
        expect(handler.put).not.toHaveBeenCalled();
        expect(handler.delete).not.toHaveBeenCalled();
        const own = handler.get.mock.calls.map(([request]) => request).filter(request => request.requires !== undefined);
        expect(own.length).toBeGreaterThan(5);
        for (const request of handler.get.mock.calls.map(([r]) => r)) {
            expect(request.method.toLowerCase()).toBe('get');
            if (request.requires !== undefined) expect(request.requires).toBe(READ_ONLY);
        }
    });

    it('inactive flow is would_not_run with the Active reason', async () => {
        scenario.flow = flowRow({ active: 'false' });
        const result = await explain();
        expect(result.verdict).toBe('would_not_run');
        expect(result.flow.active).toBe(false);
        expect(result.reasons).toContain('Active: inactive -- will not run');
    });

    it('exact table is covered', async () => {
        const result = await explain();
        expect(result.tableCoverage).toEqual({ covered: true, detail: 'exact_table', triggerTable: 'incident', ancestors: ['task'] });
    });

    it('child table with run_on_extended=false is not covered', async () => {
        scenario.triggerTable = 'task';
        scenario.runOnExtended = 'false';
        const result = await explain();
        expect(result.tableCoverage.covered).toBe(false);
        expect(result.tableCoverage.detail).toBe('ancestor_run_on_extended_disabled');
        expect(result.verdict).toBe('would_not_run');
        expect(result.reasons.some(reason => reason.includes('run_on_extended=false'))).toBe(true);
    });

    it('child table with run_on_extended=true is covered', async () => {
        scenario.triggerTable = 'task';
        scenario.runOnExtended = 'true';
        const result = await explain();
        expect(result.tableCoverage).toMatchObject({ covered: true, detail: 'ancestor_run_on_extended' });
        expect(result.verdict).toBe('eligible_now');
    });

    it('table outside the hierarchy is not covered', async () => {
        scenario.triggerTable = 'sys_user';
        const result = await explain();
        expect(result.tableCoverage).toMatchObject({ covered: false, detail: 'outside_hierarchy', triggerTable: 'sys_user' });
        expect(result.verdict).toBe('would_not_run');
    });

    it('empty and ^EQ conditions match without a request', async () => {
        for (const condition of ['^EQ', 'EQ']) {
            scenario.condition = condition;
            probes = [];
            const result = await explain();
            expect(result.condition).toMatchObject({ tested: false, matched: true, reason: 'no condition', groups: [] });
            expect(probes).toEqual([]);
        }
        expect(analyzeTriggerCondition('')).toEqual({ empty: true, groups: [], untested: [] });
        expect(analyzeTriggerCondition('^EQ').empty).toBe(true);
    });

    it('a non-matching record is would_not_run naming the condition', async () => {
        scenario.probe = () => rows([]);
        const result = await explain();
        expect(result.condition).toMatchObject({ tested: true, matched: false, reason: 'condition did not match' });
        expect(result.verdict).toBe('would_not_run');
        expect(result.reasons).toContain(`trigger condition did not match INC0010001 (${INCIDENT_ID})`);
    });

    it('two ^NQ groups send two probes and one hit matches', async () => {
        scenario.condition = 'priority=1^EQ^NQshort_descriptionSTARTSWITHnex^ORDERBYnumber';
        scenario.probe = group => rows(group === 'short_descriptionSTARTSWITHnex' ? [{ sys_id: INCIDENT_ID }] : []);
        const result = await explain();
        expect(probes).toEqual(['priority=1', 'short_descriptionSTARTSWITHnex']);
        expect(result.condition.matched).toBe(true);
        expect(result.condition.groups).toEqual([
            { query: 'priority=1', matched: false },
            { query: 'short_descriptionSTARTSWITHnex', matched: true }
        ]);
    });

    it('javascript: group is never sent and yields undetermined', async () => {
        scenario.condition = 'assigned_to=javascript:gs.getUserID()';
        const result = await explain();
        expect(probes).toEqual([]);
        expect(sentQueries('incident').some(query => /javascript/i.test(query))).toBe(false);
        expect(result.condition.matched).toBeNull();
        expect(result.condition.groups).toEqual([{ query: 'assigned_to=javascript:gs.getUserID()', matched: null, untested: 'script condition -- not executed' }]);
        expect(result.verdict).toBe('undetermined');

        scenario.condition = 'javascript:current.priority == 1';
        probes = [];
        expect((await explain()).verdict).toBe('undetermined');
        expect(probes).toEqual([]);
    });

    it('CHANGESTO group is untested', async () => {
        scenario.condition = 'stateCHANGESTO6^NQpriority=1';
        scenario.probe = () => rows([]);
        const result = await explain();
        expect(probes).toEqual(['priority=1']);
        expect(result.condition.groups[1]).toMatchObject({ query: 'stateCHANGESTO6', matched: null });
        expect(result.condition.groups[1].untested).toContain('CHANGESTO describes a change after the event');
        expect(result.condition.matched).toBeNull();
        expect(result.verdict).toBe('undetermined');
    });

    it('403 on the probe is permission_denied and matched=null', async () => {
        scenario.probe = () => failure(403);
        const result = await explain();
        expect(result.condition.matched).toBeNull();
        expect(result.condition.tested).toBe(false);
        expect(result.condition.groups).toEqual([{ query: CONDITION, matched: null, error: 'permission_denied' }]);
        expect(result.condition.reason).toContain('permission_denied');
        expect(result.verdict).toBe('undetermined');
    });

    it('400 on the probe is invalid_condition', async () => {
        scenario.probe = () => failure(400);
        const result = await explain();
        expect(result.condition.groups[0].error).toBe('invalid_condition');
    });

    it('reference compared with a display name is flagged', async () => {
        scenario.condition = `caller_id=Beth Anglin^ORassigned_to=${USER_ID}^assigned_toINAbel Tuter,NULL`;
        const result = await explain();
        expect(result.referenceComparisons).toEqual([
            expect.objectContaining({ field: 'caller_id', referenceTable: 'sys_user', comparedValue: 'Beth Anglin' }),
            expect.objectContaining({ field: 'assigned_to', referenceTable: 'sys_user', comparedValue: 'Abel Tuter' })
        ]);
        expect(result.referenceComparisons[0].message).toContain('display values do not match reference columns');
    });

    it('service_catalog trigger is undetermined', async () => {
        scenario.triggerType = 'service_catalog';
        scenario.triggerTable = '';
        scenario.condition = '';
        const result = await explain();
        expect(result.trigger?.operations).toEqual([]);
        expect(result.tableCoverage.covered).toBeNull();
        expect(result.verdict).toBe('undetermined');
        expect(result.reasons).toContain('trigger: service_catalog is not a record trigger');
    });

    it('executions list raw UTC created_on and run time in milliseconds', async () => {
        const result = await explain();
        expect(sentQueries('sys_flow_context')).toEqual([`source_record=${INCIDENT_ID}^flow=${FLOW_ID}^ORDERBYDESCsys_created_on`]);
        expect(result.executions).toEqual({
            count: 1, sampled: 1, hasMore: false,
            latest: [{ sysId: CONTEXT_ID, name: FLOW_NAME, state: 'COMPLETE', createdOn: '2026-12-21 04:13:32', runTimeMs: 1234 }]
        });
    });

    it('executions: the extra row sets hasMore and a failed count falls back to the rows read', async () => {
        scenario.contexts = Array.from({ length: 3 }, (_, index) => ({ ...CONTEXT_ROW, sys_id: String(index).repeat(32) }));
        scenario.count = failure(403);
        const result = await why.explain({ flow: FLOW_ID, recordTable: 'incident', record: INCIDENT_ID, contextLimit: 2 });
        expect(result.executions).toMatchObject({ sampled: 2, hasMore: true, count: 3 });
    });

    it('a context row of another record is rejected', async () => {
        scenario.contexts = [{ ...CONTEXT_ROW, source_record: '9'.repeat(32) }];
        await expect(explain()).rejects.toMatchObject({ code: 'read_failed' });
    });

    it('resolves the flow by exact name and the record by sys_id', async () => {
        const result = await explain(INCIDENT_ID, FLOW_NAME);
        expect(result.flow.sysId).toBe(FLOW_ID);
        expect(result.record.sysId).toBe(INCIDENT_ID);
        expect(sentQueries('sys_hub_flow')).toContain(`name=${FLOW_NAME}`);
    });

    it('refuses bad input before sending anything', async () => {
        await expect(why.explain({ flow: FLOW_ID, recordTable: 'inc;ident', record: 'x' })).rejects.toBeInstanceOf(FlowWhyError);
        await expect(why.explain({ flow: FLOW_ID, recordTable: 'incident', record: 'INC1^ORnumber=INC2' })).rejects.toMatchObject({ code: 'invalid_input' });
        await expect(why.explain({ flow: FLOW_ID, recordTable: 'incident', record: 'INC1\nx' })).rejects.toMatchObject({ code: 'invalid_input' });
        await expect(why.explain({ flow: '', recordTable: 'incident', record: 'INC1' })).rejects.toMatchObject({ code: 'invalid_input' });
        // number=javascript:... would be evaluated as a script by the instance, even in a read.
        for (const record of ['javascript:gs.getUserID()', ' JavaScript:gs.log(1)', 'INC1javascript:x']) {
            await expect(why.explain({ flow: FLOW_ID, recordTable: 'incident', record })).rejects.toMatchObject({ code: 'invalid_input' });
        }
        await expect(why.explain({ flow: 'javascript:gs.getUserID()', recordTable: 'incident', record: 'INC1' })).rejects.toMatchObject({ code: 'invalid_input' });
        await expect(why.explain({ flow: FLOW_ID, recordTable: 'incident', record: 'INC1', contextLimit: 0 })).rejects.toMatchObject({ code: 'invalid_input' });
        expect(handler.get).not.toHaveBeenCalled();
    });

    it('a missing flow is not_found', async () => {
        await expect(explain('INC0010001', 'f'.repeat(32))).rejects.toMatchObject({ code: 'not_found' });
    });

    it('a policy refusal is rethrown unchanged', async () => {
        const refusal = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'deny' });
        scenario.probe = () => refusal;
        const thrown = await explain().catch((error: unknown) => error);
        expect(thrown).toBe(refusal);
        expect(isPolicyRefusal(thrown)).toBe(true);
    });

    it('analyzeTriggerCondition parses tokens and withholds change operators', () => {
        const analysis = analyzeTriggerCondition('priority<=2^ORstate!=7^NQcategoryVALCHANGES');
        expect(analysis.groups).toEqual([{ query: 'priority<=2^ORstate!=7', tokens: [
            { field: 'priority', operation: '<=', value: '2' },
            { field: 'state', operation: '!=', value: '7' }
        ] }]);
        expect(analysis.untested[0].query).toBe('categoryVALCHANGES');
    });
});
