/**
 * Unit tests for FlowHealth (NSE-131). Fixtures are trimmed from wire.jsonl entries of the Phase 0 spike, step publishA:
 * entry 54 (sys_hub_flow before publish: draft, inactive, empty master_snapshot), entry 60 (after publish: published,
 * active, master_snapshot = latest_snapshot), entry 63 (sys_hub_trigger_instance_v2 with the real gzip+base64
 * trigger_inputs) and entry 64 (sys_flow_record_trigger rows on incident).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { gzipSync } from 'node:zlib';
import { FlowHealth, FlowHealthError, decodeGzipJson } from '../../../../src/sn/flow/FlowHealth';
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
const DEF_ID = '1'.repeat(32);

/** wire.jsonl entry 63: the real stored trigger_inputs of the spike flow's record_create trigger. */
const WIRE_TRIGGER_INPUTS = 'H4sIAAAAAAAA/92YXW/aMBSG/wrKdSs5CRDCXdVSDWlaJcjWi2mKHPu4WDMOs522bOp/n50PYCSUrd06tVcox+Gc875+7Dj5/MMTOAPhjb3zXFJueC69E49LA0pikaxXYIdIM6Tt2BJLik2u1t6YYaHhxGMqXyawXAlsYBPMFQXljX2ETrxbLAqYr/WU2mQ2hcTLX9J69S02phe5MikFTRRfubF5cjZL5tfT5J2Ee73iX+GUifzuNEDB0A8CH/X9IEQ2A+XadrD+9OxEK6xsf8Z1/8MjCy6oAumNP3+xvjgBwyHGFDAioR8GAULBqO9nwzDzAxpiyJhN0eVph2jTYe+ub3BvQFKgG1Pb3ivA9EqKbWBh565yeYnvNf9uC/SRS6aAgRVCoBrdXKa1cVWYLHJO4Kp0rIoYnIn6PyQXxVJ+qIQ4y4HhQpjGchsptM0HK9e1a8OowvExX+R3s6beJZelwrpfkRMsNlfYGMWzwoB25t9haXRq8hRTmu64NPZcYicxpyAutvVsnN/cgEq5XBVGew+lzvRb4UpUHdf3pqW8StvDBp5LDqJmtOLmjBh+20D9cLJdLbNC9q5kb1LPUC9xmXTH0in9/KvLRhXSdp9u4NgunjJHeyk04WNg+z5jGbAARQ5rH4UZ81GEBpjRECES7IB9UP7BHs2eH/+E8ydSHv4R5o2de6w3s/pU2DG9xfYftKH7GLtPxtbter1p1zb/b1h19eyC3OEUy3Wb0ip4jNGQ+VkMfUAWzdBSmQ3iOCM4YCwaRhD4e4xutXY29HagrNx7rUheL0D2PmpQvfdcmzaZN4JTSEU19nfpvLOlU+ubatLfbp9me4T+Bp5sFJOBH0UksucCiyfrQ4b9fjDAcTQMR4M9PFu6H2vMdHjxIqcF1+BLnRheF7Jz0NrKtr/GcHnzYltqyYbeFG2QzXKzaGNbR48+/aE/GsQs7EaXxV3otvUfbvLt7LW1oa+a3HLT+S/Ylltam91nnAmARngwCA9suvH+maBL/5Em3w67r/ecUL5itFEtpafl/P1iff3q+RitB1k1damGTS4JL51qATrdjhyjlDCC4wAOfDZAaIfSRupeO6ZD8VbLYxxWZvwOhqP/9KXguQgyLqz1aeWNzgtVdj+bnF/NLtLrs+T83WSWzibzZDY9TyYXT0FUFsusPAh1gfrlJ9f+TPFKEwAA';

/** wire.jsonl entry 60, trimmed to the fields FlowHealth reads. */
function publishedFlow(overrides: Record<string, string> = {}): Record<string, string> {
    return {
        sys_id: FLOW_ID, name: FLOW_NAME, type: 'flow', status: 'published', active: 'true', version: '2',
        master_snapshot: SNAPSHOT_ID, latest_snapshot: SNAPSHOT_ID, ...overrides
    };
}

/** wire.jsonl entry 54 (before publish), trimmed. */
function draftFlow(): Record<string, string> {
    return publishedFlow({ status: 'draft', active: 'false', master_snapshot: '', latest_snapshot: '' });
}

function gz(inputs: Array<{ name: string; value: unknown }>): string {
    return gzipSync(Buffer.from(JSON.stringify(inputs), 'utf8')).toString('base64');
}

function triggerRow(type = 'record_create', inputs: string = WIRE_TRIGGER_INPUTS): Record<string, string> {
    return { sys_id: TRIGGER_ID, trigger_type: type, trigger_inputs: inputs };
}

/** wire.jsonl entry 64. */
const REGISTRATIONS = [
    { sys_id: '1fb256b8ff51c3101d21ffffffffffde', condition: 'state=3^hold_reason=1', on_update: 'true', on_insert: 'true', on_delete: 'false', active: 'true', table: 'incident' },
    { sys_id: 'd38b371993d51b10aacd7bfdfaba10d6', condition: CONDITION, on_update: 'false', on_insert: 'true', on_delete: 'false', active: 'true', table: 'incident' }
];

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function rows(result: unknown[]): IHttpResponse<unknown> {
    return reply({ result });
}

function failure(status: number): Error {
    return new Error(`Request failed with status ${status}`);
}

describe('FlowHealth', () => {
    let health: FlowHealth;
    let handler: MockRequestHandler;
    /** Answer per table name; an Error is thrown. */
    let answers: Record<string, IHttpResponse<unknown> | Error>;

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
        health = new FlowHealth(instance);
        answers = {
            sys_hub_flow: rows([publishedFlow()]),
            sys_hub_trigger_instance_v2: rows([triggerRow()]),
            sys_hub_trigger_instance: rows([]),
            sys_flow_record_trigger: rows(REGISTRATIONS),
            sys_ws_definition: rows([{ sys_id: DEF_ID, name: 'wfa_fluent', base_uri: '/api/now/wfa_fluent', active: 'true' }]),
            sys_ws_operation: rows([{ sys_id: '2'.repeat(32), name: 'activate_flows', http_method: 'POST', relative_path: '/activate_flows', active: 'true', web_service_definition: DEF_ID }]),
            sys_plugins: rows([{ name: 'ServiceNow IDE Platform', active: 'true' }, { name: 'ServiceNow IDE Runtime Services', active: 'true' }])
        };
        handler.get.mockImplementation(async (request: HTTPRequest) => {
            const table = request.path.replace('/api/now/table/', '');
            const answer = answers[table];
            if (answer === undefined) throw new Error(`unexpected read of ${request.path}`);
            if (answer instanceof Error) throw answer;
            return answer;
        });
    });

    const tables = (): string[] => handler.get.mock.calls.map(call => call[0].path.replace('/api/now/table/', ''));
    const check = (checks: Array<{ name: string }>, name: string) => checks.find(c => c.name === name);

    describe('getStatus', () => {
        it('a published, active, v2 record-triggered flow is ok (wire entries 60, 63, 64)', async () => {
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(true);
            expect(result.flow).toEqual({ sysId: FLOW_ID, name: FLOW_NAME, type: 'flow', triggerType: 'record_create', table: 'incident' });
            expect(result.checks.map(c => c.name)).toEqual([
                'Published', 'Engine version', 'Active', 'Trigger', 'Trigger condition (this flow)',
                'Table registrations', 'Trigger registered', 'Trigger condition'
            ]);
            expect(check(result.checks, 'Published')).toEqual({ name: 'Published', ok: true, detail: `snapshot ${SNAPSHOT_ID} (status published)` });
            expect(tables()).toEqual(['sys_hub_flow', 'sys_hub_trigger_instance_v2', 'sys_flow_record_trigger']);
        });

        it('never published flow fails Published', async () => {
            answers.sys_hub_flow = rows([draftFlow()]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(false);
            expect(check(result.checks, 'Published')).toEqual({ name: 'Published', ok: false, detail: 'never published -- the flow is inert' });
            expect(check(result.checks, 'Active')?.ok).toBe(false);
        });

        it('version 1 fails Engine version', async () => {
            answers.sys_hub_flow = rows([publishedFlow({ version: '1' })]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(false);
            expect(check(result.checks, 'Engine version')).toMatchObject({ ok: false, detail: expect.stringContaining('expected 2') });
            expect(check(result.checks, 'Published')?.ok).toBe(true);
        });

        it('inactive fails Active', async () => {
            answers.sys_hub_flow = rows([publishedFlow({ active: 'false' })]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(false);
            expect(check(result.checks, 'Active')).toEqual({ name: 'Active', ok: false, detail: 'inactive -- will not run' });
        });

        it('subflow needs no trigger', async () => {
            answers.sys_hub_flow = rows([publishedFlow({ type: 'subflow' })]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(true);
            expect(check(result.checks, 'Trigger')).toEqual({ name: 'Trigger', ok: true, detail: 'subflow -- invoked, no trigger expected' });
            expect(tables()).toEqual(['sys_hub_flow']);
        });

        it('service_catalog trigger ends the checks as ok', async () => {
            answers.sys_hub_trigger_instance_v2 = rows([triggerRow('service_catalog', gz([]))]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(true);
            expect(result.flow.triggerType).toBe('service_catalog');
            expect(result.flow.table).toBeUndefined();
            expect(result.checks[result.checks.length - 1]).toMatchObject({ name: 'Trigger', ok: true });
            expect(tables()).not.toContain('sys_flow_record_trigger');
        });

        it('no trigger instance fails Trigger', async () => {
            answers.sys_hub_trigger_instance_v2 = rows([]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(false);
            expect(check(result.checks, 'Trigger')).toMatchObject({ ok: false, detail: expect.stringContaining('needs exactly one') });
        });

        it('record trigger without a table fails', async () => {
            answers.sys_hub_trigger_instance_v2 = rows([triggerRow('record_update', gz([{ name: 'condition', value: '^EQ' }, { name: 'table', value: '' }]))]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(false);
            expect(check(result.checks, 'Trigger')).toEqual({ name: 'Trigger', ok: false, detail: 'record_update trigger has no table set' });
            expect(tables()).not.toContain('sys_flow_record_trigger');
        });

        it('registration checks are informational', async () => {
            answers.sys_flow_record_trigger = rows([...REGISTRATIONS, { ...REGISTRATIONS[0], sys_id: '3'.repeat(32), condition: '' }]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(true);
            for (const name of ['Table registrations', 'Trigger registered', 'Trigger condition']) {
                expect(check(result.checks, name)).toMatchObject({ ok: true, informational: true });
            }
            expect(check(result.checks, 'Trigger registered')?.detail).toContain('cannot verify registration for this flow');
            expect(check(result.checks, 'Trigger condition')?.detail).toContain('1 of 3 registration(s)');
            const query = handler.get.mock.calls[2][0].query as Record<string, string>;
            expect(query).toMatchObject({ sysparm_query: 'table=incident', sysparm_fields: 'sys_id,table,condition,active,on_insert,on_update,on_delete', sysparm_limit: '100' });
        });

        it('an unreadable registration table is informational, not a failure', async () => {
            answers.sys_flow_record_trigger = failure(403);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(true);
            expect(check(result.checks, 'Table registrations')).toMatchObject({ ok: true, informational: true, detail: expect.stringContaining('403') });
        });

        it('empty own condition fails', async () => {
            answers.sys_hub_trigger_instance_v2 = rows([triggerRow('record_create', gz([{ name: 'condition', value: '' }, { name: 'table', value: 'incident' }]))]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(false);
            expect(check(result.checks, 'Trigger condition (this flow)')).toMatchObject({ ok: false, detail: expect.stringContaining('expected ^EQ for no condition') });
        });

        it('^EQ own condition passes', async () => {
            answers.sys_hub_trigger_instance_v2 = rows([triggerRow('record_create', gz([{ name: 'condition', value: '^EQ' }, { name: 'table', value: 'incident' }]))]);
            const result = await health.getStatus(FLOW_ID);
            expect(result.ok).toBe(true);
            expect(check(result.checks, 'Trigger condition (this flow)')?.ok).toBe(true);
        });

        it('every read is a GET declared READ_ONLY', async () => {
            await health.getStatus(FLOW_ID);
            expect(handler.post).not.toHaveBeenCalled();
            expect(handler.put).not.toHaveBeenCalled();
            expect(handler.delete).not.toHaveBeenCalled();
            for (const [request] of handler.get.mock.calls) {
                expect(request.method).toBe('GET');
                expect(request.requires).toBe(READ_ONLY);
            }
        });

        it('a missing flow is not_found and a bad sys_id sends nothing', async () => {
            answers.sys_hub_flow = rows([]);
            await expect(health.getStatus(FLOW_ID)).rejects.toMatchObject({ code: 'not_found' });
            handler.get.mockClear();
            await expect(health.getStatus('nope')).rejects.toBeInstanceOf(FlowHealthError);
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('a failed flow read is read_failed', async () => {
            answers.sys_hub_flow = failure(500);
            await expect(health.getStatus(FLOW_ID)).rejects.toMatchObject({ code: 'read_failed', httpStatus: 500 });
        });

        it('rethrows a policy refusal unchanged', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'deny' });
            answers.sys_hub_trigger_instance_v2 = refusal as unknown as Error;
            const error = await health.getStatus(FLOW_ID).catch((e: unknown) => e);
            expect(error).toBe(refusal);
            expect(isPolicyRefusal(error)).toBe(true);
        });
    });

    describe('getStoredTrigger', () => {
        it('gzip payload decodes to named inputs (wire entry 63)', async () => {
            const trigger = await health.getStoredTrigger(FLOW_ID);
            expect(trigger).toEqual({
                sysId: TRIGGER_ID,
                sourceTable: 'sys_hub_trigger_instance_v2',
                type: 'record_create',
                table: 'incident',
                condition: CONDITION,
                runFlowIn: 'any',
                runOnExtended: 'false',
                runWhenUserSetting: 'any',
                inputs: {
                    condition: CONDITION, run_on_extended: 'false', run_flow_in: 'any', run_when_user_list: '',
                    run_when_setting: 'both', run_when_user_setting: 'any', table: 'incident'
                },
                inputsDecoded: true
            });
            expect(handler.get.mock.calls[0][0].query).toMatchObject({
                sysparm_query: `flow=${FLOW_ID}`, sysparm_fields: 'sys_id,trigger_type,trigger_inputs', sysparm_limit: '5'
            });
        });

        it('v2 table missing falls back to the v1 table', async () => {
            answers.sys_hub_trigger_instance_v2 = failure(404);
            answers.sys_hub_trigger_instance = rows([triggerRow('record_update', gz([{ name: 'table', value: 'problem' }, { name: 'condition', value: '^EQ' }, { name: 'trigger_strategy', value: 'once' }]))]);
            const trigger = await health.getStoredTrigger(FLOW_ID);
            expect(trigger).toMatchObject({ sourceTable: 'sys_hub_trigger_instance', type: 'record_update', table: 'problem', condition: '^EQ', triggerStrategy: 'once' });
            expect(tables()).toEqual(['sys_hub_trigger_instance_v2', 'sys_hub_trigger_instance']);
        });

        it('skips rows without a trigger_type and returns null when none has one', async () => {
            answers.sys_hub_trigger_instance_v2 = rows([{ sys_id: TRIGGER_ID, trigger_type: '', trigger_inputs: '' }]);
            expect(await health.getStoredTrigger(FLOW_ID)).toBeNull();
        });

        it('undecodable trigger_inputs gives empty inputs and inputsDecoded false', async () => {
            answers.sys_hub_trigger_instance_v2 = rows([triggerRow('record_create', 'H4sInotgzip')]);
            const trigger = await health.getStoredTrigger(FLOW_ID);
            expect(trigger).toMatchObject({ table: null, condition: '', inputs: {}, inputsDecoded: false });
        });

        it('a 500 on the v2 table is read_failed', async () => {
            answers.sys_hub_trigger_instance_v2 = failure(500);
            await expect(health.getStoredTrigger(FLOW_ID)).rejects.toMatchObject({ code: 'read_failed' });
        });
    });

    describe('decodeGzipJson', () => {
        it('decodes the wire value to the trigger input list', () => {
            const decoded = decodeGzipJson(`  ${WIRE_TRIGGER_INPUTS}\n`);
            expect(Array.isArray(decoded)).toBe(true);
            expect((decoded as Array<{ name: string }>).map(i => i.name)).toEqual([
                'condition', 'run_on_extended', 'run_flow_in', 'run_when_user_list', 'run_when_setting', 'run_when_user_setting', 'table'
            ]);
        });

        it('a value not starting with H4sI decodes to null', () => {
            expect(decodeGzipJson('[{"name":"table","value":"incident"}]')).toBeNull();
            expect(decodeGzipJson('')).toBeNull();
            expect(decodeGzipJson(null as unknown as string)).toBeNull();
        });

        it('gzip of something that is not JSON decodes to null', () => {
            expect(decodeGzipJson(gzipSync(Buffer.from('not json')).toString('base64'))).toBeNull();
        });
    });

    describe('checkPublishReadiness', () => {
        it('reports both endpoint checks and the two plugins', async () => {
            const result = await health.checkPublishReadiness();
            expect(result.ok).toBe(true);
            expect(result.checks.map(c => [c.name, c.ok])).toEqual([
                ['wfa_fluent REST API', true], ['POST /activate_flows operation', true],
                ['ServiceNow IDE Platform', true], ['ServiceNow IDE Runtime Services', true]
            ]);
            expect(handler.get.mock.calls[1][0].query).toMatchObject({ sysparm_query: `web_service_definition=${DEF_ID}^relative_path=/activate_flows` });
            for (const [request] of handler.get.mock.calls) expect(request.requires).toBe(READ_ONLY);
        });

        it('unreadable sys_plugins is a skipped check', async () => {
            answers.sys_plugins = failure(403);
            const result = await health.checkPublishReadiness();
            expect(result.ok).toBe(true);
            expect(result.checks[2]).toMatchObject({ name: 'ServiceNow IDE plugins', ok: true, informational: true, detail: expect.stringContaining('no read access') });
        });

        it('sys_plugins with no visible rows is a skipped check', async () => {
            answers.sys_plugins = rows([]);
            const result = await health.checkPublishReadiness();
            expect(result.ok).toBe(true);
            expect(result.checks[2]).toMatchObject({ informational: true });
        });

        it('an inactive IDE plugin fails', async () => {
            answers.sys_plugins = rows([{ name: 'ServiceNow IDE Platform', active: 'false' }, { name: 'ServiceNow IDE Runtime Services', active: 'true' }]);
            const result = await health.checkPublishReadiness();
            expect(result.ok).toBe(false);
            expect(result.checks[2]).toEqual({ name: 'ServiceNow IDE Platform', ok: false, detail: 'inactive' });
        });

        it('missing wfa_fluent definition fails readiness', async () => {
            answers.sys_ws_definition = rows([]);
            answers.sys_ws_operation = rows([]);
            const result = await health.checkPublishReadiness();
            expect(result.ok).toBe(false);
            expect(result.checks[0]).toEqual({ name: 'wfa_fluent REST API', ok: false, detail: 'not found' });
            expect(result.checks[1]).toMatchObject({ name: 'POST /activate_flows operation', ok: false });
            expect(handler.get.mock.calls[1][0].query).toMatchObject({ sysparm_query: 'relative_path=/activate_flows' });
        });

        it('an inactive definition fails and says why', async () => {
            answers.sys_ws_definition = rows([{ sys_id: DEF_ID, name: 'wfa_fluent', base_uri: '/api/now/wfa_fluent', active: 'false' }]);
            const result = await health.checkPublishReadiness();
            expect(result.checks[0]).toMatchObject({ ok: false, detail: expect.stringContaining('inactive') });
        });

        it('an unreadable sys_ws_definition is read_failed; a refusal is rethrown', async () => {
            answers.sys_ws_definition = failure(403);
            await expect(health.checkPublishReadiness()).rejects.toMatchObject({ code: 'read_failed', httpStatus: 403 });
            const refusal = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'deny' });
            answers.sys_ws_definition = refusal as unknown as Error;
            await expect(health.checkPublishReadiness()).rejects.toBe(refusal);
        });
    });
});
