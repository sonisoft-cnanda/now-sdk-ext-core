/**
 * Unit tests for FlowCaptureVerifier (NSE-126). Fixtures are trimmed from wire.jsonl entries 49-51 of the
 * Phase 0 spike: the flow's one sys_update_xml row (name sys_hub_flow_<flow>, action INSERT_OR_UPDATE)
 * first with an empty <version_record/> (entry 49) and then pointing at the new Autosave version (entries 50-51).
 * Every test injects `sleep`; nothing waits on the clock.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
    FlowCaptureVerifier,
    FlowCaptureError,
    parseFlowCapturePayload,
    DEFAULT_FLOW_CAPTURE_POLLS,
    DEFAULT_FLOW_CAPTURE_POLL_DELAY_MS
} from '../../../../src/sn/flow/FlowCaptureVerifier';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal } from '../../../../src/policy/PolicyRefusal';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import { UpdateSetManager } from '../../../../src/sn/updateset/UpdateSetManager';
import { WorkingSetError } from '../../../../src/sn/updateset/WorkingSetModels';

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
const XML_ROW_ID = '6d6b7fd593d51b10aacd7bfdfaba107b';
const SET_ID = '7e5bfb1593d51b10aacd7bfdfaba1091';
const SET_NAME = 'nex spike flow 20261221041230 (test only, do not promote)';
const OTHER_SET_ID = '1'.repeat(32);
const OTHER_SET_NAME = 'Someone else';
const AUTOSAVE_ID = '687b331993d51b10aacd7bfdfaba1015';
const PREVIOUS_VERSION_ID = 'bf6bffd593d51b10aacd7bfdfaba10a3';
const CAPTURE_NAME = `sys_hub_flow_${FLOW_ID}`;

/** wire.jsonl entries 49-51, payload trimmed: the sys_hub_flow element and one sibling whose own sys_id must be ignored. */
function payload(versionRecord: string, masterSnapshot = ''): string {
    const version = (versionRecord ? `<version_record>${versionRecord}</version_record>` : '<version_record/>') +
        (masterSnapshot ? `<master_snapshot>${masterSnapshot}</master_snapshot>` : '');
    return '<?xml version="1.0" encoding="UTF-8"?><record_update sys_domain="global" table="sys_hub_flow">' +
        '<sys_hub_flow action="INSERT_OR_UPDATE"><access>public</access><active>false</active>' +
        `<name>${FLOW_NAME}</name><status>draft</status><sys_id>${FLOW_ID}</sys_id>` +
        `<sys_update_name>${CAPTURE_NAME}</sys_update_name><version>2</version>${version}</sys_hub_flow>` +
        `<sys_translated_text action="delete_multiple" query="documentkey=${FLOW_ID}"/>` +
        `<sys_flow_cat_variable_model action="INSERT_OR_UPDATE"><id>${FLOW_ID}</id><sys_id>a16b7fd593d51b10aacd7bfdfaba1067</sys_id></sys_flow_cat_variable_model>` +
        '</record_update>';
}

function cell(value: string, display = value): { display_value: string; value: string } {
    return { display_value: display, value };
}

/** One row as sysparm_display_value=all returns it (wire.jsonl entry 51). */
function xmlRow(options: { sysId?: string; set?: string; setName?: string; version?: string; action?: string; name?: string } = {}): Record<string, unknown> {
    const set = options.set ?? SET_ID;
    const xml = payload(options.version ?? AUTOSAVE_ID);
    return {
        sys_id: cell(options.sysId ?? XML_ROW_ID),
        name: cell(options.name ?? CAPTURE_NAME),
        action: cell(options.action ?? 'INSERT_OR_UPDATE'),
        update_set: cell(set, options.setName ?? (set === SET_ID ? SET_NAME : OTHER_SET_NAME)),
        payload: cell(xml)
    };
}

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function hex(n: number): string {
    return n.toString(16).padStart(32, '0');
}

describe('FlowCaptureVerifier', () => {
    let verifier: FlowCaptureVerifier;
    let handler: MockRequestHandler;
    let sleep: jest.Mock<(ms: number) => Promise<void>>;
    /** Answers for the intended-set read, one per attempt; the last repeats. */
    let intended: Array<IHttpResponse<unknown> | Error>;
    /** Answer for the cross-set read. */
    let elsewhere: IHttpResponse<unknown> | Error;
    let intendedCalls: number;
    let elsewhereCalls: number;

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
        verifier = new FlowCaptureVerifier(instance);
        sleep = jest.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
        intended = [reply({ result: [] })];
        elsewhere = reply({ result: [] });
        intendedCalls = 0;
        elsewhereCalls = 0;
        handler.get.mockImplementation(async (request: HTTPRequest) => {
            const query = (request.query as Record<string, string>).sysparm_query;
            let answer: IHttpResponse<unknown> | Error;
            if (query.startsWith('nameLIKE')) {
                elsewhereCalls++;
                answer = elsewhere;
            } else {
                answer = intended[Math.min(intendedCalls, intended.length - 1)];
                intendedCalls++;
            }
            if (answer instanceof Error) throw answer;
            return answer;
        });
    });

    const options = (extra: Record<string, unknown> = {}) =>
        ({ flowSysId: FLOW_ID, versionSysId: AUTOSAVE_ID, updateSetSysId: SET_ID, sleep, ...extra });

    describe('verify', () => {
        it('captured on the third poll reports attempts=3', async () => {
            intended = [reply({ result: [] }), reply({ result: [xmlRow({ version: '' })] }), reply({ result: [xmlRow()] })];
            const report = await verifier.verify(options());
            expect(report.status).toBe('captured');
            expect(report.attempts).toBe(3);
            expect(report.records).toEqual([{
                sysId: XML_ROW_ID, name: CAPTURE_NAME, action: 'INSERT_OR_UPDATE',
                updateSet: SET_ID, updateSetName: SET_NAME, versionRecord: AUTOSAVE_ID
            }]);
            expect(report.diagnosis).toBeUndefined();
            expect(sleep).toHaveBeenCalledTimes(2);
            expect(sleep).toHaveBeenCalledWith(DEFAULT_FLOW_CAPTURE_POLL_DELAY_MS);
        });

        it('a publish is captured by its master snapshot although version_record keeps the Autosave id', async () => {
            // dev528548: after the snapshot POST the captured payload has the new master_snapshot, while
            // version_record still names the Autosave version for minutes after the publish version exists.
            const SNAPSHOT = '36b6062193195b10aacd7bfdfaba1044';
            const PUBLISH_VERSION = '17b6062193195b10aacd7bfdfaba10db';
            const row = xmlRow();
            row['payload'] = cell(payload(AUTOSAVE_ID, SNAPSHOT).replace('<status>draft</status>', '<status>published</status>'));
            intended = [reply({ result: [row] })];
            const report = await verifier.verify({ ...options(), versionSysId: PUBLISH_VERSION, masterSnapshotSysId: SNAPSHOT });
            expect(report.status).toBe('captured');
            expect(report.attempts).toBe(1);
        });

        it('an edit after a publish (same snapshot id, status draft) is not taken for the publish', async () => {
            const row = xmlRow();
            row['payload'] = cell(payload(AUTOSAVE_ID, '36b6062193195b10aacd7bfdfaba1044'));
            intended = [reply({ result: [row] }), reply({ result: [row] })];
            const report = await verifier.verify({ ...options(), versionSysId: '17b6062193195b10aacd7bfdfaba10db', masterSnapshotSysId: '36b6062193195b10aacd7bfdfaba1044', polls: 2, locateElsewhere: false });
            expect(report.status).toBe('stale');
        });

        it('without the master snapshot, the same publish capture reads as stale', async () => {
            const row = xmlRow();
            row['payload'] = cell(payload(AUTOSAVE_ID, '36b6062193195b10aacd7bfdfaba1044'));
            intended = [reply({ result: [row] }), reply({ result: [row] })];
            const report = await verifier.verify({ ...options(), versionSysId: '17b6062193195b10aacd7bfdfaba10db', polls: 2, locateElsewhere: false });
            expect(report.status).toBe('stale');
        });

        it('refuses a master snapshot that is not a sys_id before sending anything', async () => {
            await expect(verifier.verify({ ...options(), masterSnapshotSysId: 'nope' })).rejects.toMatchObject({ code: 'invalid_input' });
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('sends the exact read-only queries and never writes', async () => {
            intended = [reply({ result: [] }), reply({ result: [xmlRow()] })];
            await verifier.verify(options());
            const first = handler.get.mock.calls[0][0];
            expect(first.path).toBe('/api/now/table/sys_update_xml');
            expect(first.query).toEqual({
                sysparm_query: `update_set=${SET_ID}^name=${CAPTURE_NAME}`,
                sysparm_limit: '10',
                sysparm_display_value: 'all',
                sysparm_fields: 'sys_id,name,action,update_set,payload',
                sysparm_exclude_reference_link: 'true'
            });
            const cross = handler.get.mock.calls[1][0];
            expect((cross.query as Record<string, string>).sysparm_query).toBe(`nameLIKE${FLOW_ID}^ORDERBYDESCsys_updated_on`);
            expect((cross.query as Record<string, string>).sysparm_limit).toBe('51');
            expect(handler.post).not.toHaveBeenCalled();
            expect(handler.put).not.toHaveBeenCalled();
            expect(handler.delete).not.toHaveBeenCalled();
        });

        it('stale when the only row points at the previous version', async () => {
            intended = [reply({ result: [xmlRow({ version: PREVIOUS_VERSION_ID })] })];
            const report = await verifier.verify(options({ polls: 3 }));
            expect(report.status).toBe('stale');
            expect(report.attempts).toBe(3);
            expect(report.records).toEqual([]);
            expect(report.staleRecords).toHaveLength(1);
            expect(report.staleRecords[0].versionRecord).toBe(PREVIOUS_VERSION_ID);
            expect(report.diagnosis).toContain(PREVIOUS_VERSION_ID);
            expect(sleep).toHaveBeenCalledTimes(2);
        });

        it('a DELETE row pointing at the expected version is not captured', async () => {
            intended = [reply({ result: [xmlRow({ action: 'DELETE' })] })];
            const report = await verifier.verify(options({ polls: 1 }));
            expect(report.status).toBe('stale');
        });

        it('misrouted when another set holds the expected version', async () => {
            intended = [reply({ result: [xmlRow({ version: '' })] })];
            elsewhere = reply({ result: [xmlRow({ sysId: hex(9), set: OTHER_SET_ID }), xmlRow()] });
            const report = await verifier.verify(options());
            expect(report.status).toBe('misrouted');
            expect(report.attempts).toBe(1);
            expect(report.elsewhere.updateSets).toEqual([{
                sysId: OTHER_SET_ID, name: OTHER_SET_NAME, count: 1, matchesSavedVersion: true,
                records: [expect.objectContaining({ sysId: hex(9), versionRecord: AUTOSAVE_ID })]
            }]);
            expect(report.staleRecords).toHaveLength(1);
            expect(report.diagnosis).toContain(OTHER_SET_ID);
            expect(sleep).not.toHaveBeenCalled();
        });

        it('historical rows in another set do not make it misrouted', async () => {
            elsewhere = reply({ result: [xmlRow({ sysId: hex(9), set: OTHER_SET_ID, version: PREVIOUS_VERSION_ID })] });
            const report = await verifier.verify(options({ polls: 4 }));
            expect(report.status).toBe('missing');
            expect(report.elsewhere.updateSets[0].matchesSavedVersion).toBe(false);
            expect(report.diagnosis).toContain('do not prove');
            // First, every second (attempt 3) and the last attempt.
            expect(elsewhereCalls).toBe(3);
        });

        it('missing after all polls', async () => {
            const report = await verifier.verify(options());
            expect(report.status).toBe('missing');
            expect(report.attempts).toBe(DEFAULT_FLOW_CAPTURE_POLLS);
            expect(intendedCalls).toBe(DEFAULT_FLOW_CAPTURE_POLLS);
            expect(sleep).toHaveBeenCalledTimes(DEFAULT_FLOW_CAPTURE_POLLS - 1);
            expect(report.elsewhere).toEqual({ available: true, truncated: false, limit: 50, updateSets: [] });
            expect(report.diagnosis).toContain(`nameLIKE${FLOW_ID}`);
        });

        it('elsewhere.truncated when 51 rows come back', async () => {
            const rows = Array.from({ length: 51 }, (_, i) => xmlRow({ sysId: hex(100 + i), set: OTHER_SET_ID, version: PREVIOUS_VERSION_ID }));
            elsewhere = reply({ result: rows });
            const report = await verifier.verify(options({ polls: 1 }));
            expect(report.status).toBe('missing');
            expect(report.elsewhere.truncated).toBe(true);
            expect(report.elsewhere.updateSets[0].count).toBe(50);
            expect(report.diagnosis).toContain('cap');
        });

        it('rows of the intended set found by the cross-set search are not counted as elsewhere', async () => {
            intended = [reply({ result: [xmlRow({ version: PREVIOUS_VERSION_ID })] })];
            elsewhere = reply({ result: [xmlRow({ version: PREVIOUS_VERSION_ID })] });
            const report = await verifier.verify(options({ polls: 1 }));
            expect(report.elsewhere.updateSets).toEqual([]);
        });

        it('a failed cross-set read is reported, not thrown', async () => {
            elsewhere = new Error('Error during request. Status: 500 Body: x');
            const report = await verifier.verify(options({ polls: 1 }));
            expect(report.status).toBe('missing');
            expect(report.elsewhere.available).toBe(false);
        });

        it('locateElsewhere false never searches other sets', async () => {
            await verifier.verify(options({ polls: 3, locateElsewhere: false }));
            expect(elsewhereCalls).toBe(0);
        });

        it('unavailable when sys_update_xml cannot be read', async () => {
            intended = [new Error('Error during request. Status: 403 Body: denied')];
            const report = await verifier.verify(options());
            expect(report.status).toBe('unavailable');
            expect(report.attempts).toBe(1);
            expect(report.reason).toContain('403');
            expect(report.reason).not.toContain('denied');
        });

        it('unavailable on a later attempt keeps what was seen', async () => {
            intended = [reply({ result: [xmlRow({ version: PREVIOUS_VERSION_ID })] }), reply({}, 500)];
            const report = await verifier.verify(options());
            expect(report.status).toBe('unavailable');
            expect(report.attempts).toBe(2);
            expect(report.staleRecords).toHaveLength(1);
        });

        it('unavailable when a row is outside the query', async () => {
            intended = [reply({ result: [xmlRow({ set: OTHER_SET_ID })] })];
            expect((await verifier.verify(options())).status).toBe('unavailable');
            intendedCalls = 0;
            intended = [reply({ result: [{ name: cell(CAPTURE_NAME) }] })];
            expect((await verifier.verify(options())).status).toBe('unavailable');
        });

        it('rethrows a policy refusal', async () => {
            const refusal = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'test' } as never);
            intended = [refusal];
            await expect(verifier.verify(options())).rejects.toBe(refusal);
        });

        it('a flow id with ^ is rejected as invalid_input', async () => {
            const error = await verifier.verify(options({ flowSysId: `${FLOW_ID}^ORname!=x` })).then(() => undefined, (e: unknown) => e);
            expect(error).toBeInstanceOf(FlowCaptureError);
            expect((error as FlowCaptureError).code).toBe('invalid_input');
            expect((error as FlowCaptureError).message).not.toContain('ORname');
            expect(handler.get).not.toHaveBeenCalled();
        });

        it.each([
            ['version id', { versionSysId: 'abc' }],
            ['update set id', { updateSetSysId: '' }],
            ['upper-case id', { flowSysId: FLOW_ID.toUpperCase() }],
            ['zero polls', { polls: 0 }],
            ['fractional polls', { polls: 1.5 }],
            ['negative delay', { pollDelayMs: -1 }]
        ])('rejects a bad %s as invalid_input', async (_label, extra) => {
            await expect(verifier.verify(options(extra))).rejects.toMatchObject({ code: 'invalid_input' });
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('pollDelayMs 0 never sleeps', async () => {
            await verifier.verify(options({ polls: 3, pollDelayMs: 0 }));
            expect(sleep).not.toHaveBeenCalled();
        });
    });

    describe('parseFlowCapturePayload', () => {
        it('ignores a partial action="UPDATE" sys_hub_flow element appended after the full record', () => {
            // dev528548, publishing a flow that had been test-run (trimmed).
            const xml = payload(AUTOSAVE_ID, '49088ee193195b10aacd7bfdfaba106b').replace('</record_update>',
                `<sys_choice action="delete_multiple" query="name=var__m_sys_hub_flow_input_d4984a6593195b10aacd7bfdfaba104a"/>` +
                `<sys_hub_flow action="UPDATE"><sys_id>${FLOW_ID}</sys_id><latest_snapshot>d4984a6593195b10aacd7bfdfaba104a</latest_snapshot></sys_hub_flow></record_update>`);
            expect(parseFlowCapturePayload(xml)).toEqual({ sysId: FLOW_ID, versionRecord: AUTOSAVE_ID, masterSnapshot: '49088ee193195b10aacd7bfdfaba106b', status: 'draft' });
        });

        it('still refuses two full sys_hub_flow elements', () => {
            const xml = payload(AUTOSAVE_ID).replace('</record_update>',
                `<sys_hub_flow action="INSERT_OR_UPDATE"><sys_id>${FLOW_ID}</sys_id></sys_hub_flow></record_update>`);
            expect(parseFlowCapturePayload(xml)).toBeNull();
        });

        it('reads the flow sys_id and version_record from the wire payload', () => {
            expect(parseFlowCapturePayload(payload(AUTOSAVE_ID))).toEqual({ sysId: FLOW_ID, versionRecord: AUTOSAVE_ID, masterSnapshot: '', status: 'draft' });
            expect(parseFlowCapturePayload(payload(''))).toEqual({ sysId: FLOW_ID, versionRecord: '', masterSnapshot: '', status: 'draft' });
        });

        it('parser rejects DOCTYPE, two sys_hub_flow elements, a repeated version_record', () => {
            const doctype = `<!DOCTYPE r [<!ENTITY v "${AUTOSAVE_ID}">]><r><sys_hub_flow><sys_id>${FLOW_ID}</sys_id><version_record>&v;</version_record></sys_hub_flow></r>`;
            expect(parseFlowCapturePayload(doctype)).toBeNull();
            const two = `<r><sys_hub_flow><sys_id>${FLOW_ID}</sys_id></sys_hub_flow><x><sys_hub_flow><sys_id>${FLOW_ID}</sys_id></sys_hub_flow></x></r>`;
            expect(parseFlowCapturePayload(two)).toBeNull();
            const repeated = `<r><sys_hub_flow><sys_id>${FLOW_ID}</sys_id><version_record>${PREVIOUS_VERSION_ID}</version_record><version_record>${AUTOSAVE_ID}</version_record></sys_hub_flow></r>`;
            expect(parseFlowCapturePayload(repeated)).toBeNull();
        });

        it('rejects a repeated sys_id, no sys_hub_flow, malformed XML and non-strings', () => {
            expect(parseFlowCapturePayload(`<r><sys_hub_flow><sys_id>${FLOW_ID}</sys_id><sys_id>${hex(1)}</sys_id></sys_hub_flow></r>`)).toBeNull();
            expect(parseFlowCapturePayload('<r><sys_hub_flow_version><sys_id>x</sys_id></sys_hub_flow_version></r>')).toBeNull();
            expect(parseFlowCapturePayload('<r><sys_hub_flow><sys_id>x</sys_hub_flow></r>')).toBeNull();
            expect(parseFlowCapturePayload('')).toBeNull();
            expect(parseFlowCapturePayload(undefined as unknown as string)).toBeNull();
        });

        it('ignores nested sys_id elements and reads CDATA', () => {
            const xml = `<r><sys_hub_flow><x><sys_id>${hex(2)}</sys_id></x><sys_id><![CDATA[${FLOW_ID}]]></sys_id><version_record>${AUTOSAVE_ID}</version_record></sys_hub_flow></r>`;
            expect(parseFlowCapturePayload(xml)).toEqual({ sysId: FLOW_ID, versionRecord: AUTOSAVE_ID, masterSnapshot: '', status: '' });
        });
    });

    describe('resolveContext', () => {
        const summary = { sysId: SET_ID, name: SET_NAME, state: 'in progress', application: 'global', isDefault: false };

        function arrange(over: { preference?: string; set?: Partial<typeof summary>; current?: { sys_id: string; name: string } } = {}) {
            const working = jest.spyOn(WorkingSetManager.prototype, 'getWorkingSet')
                .mockResolvedValue({ application: 'global', updateSet: over.preference ?? SET_ID });
            const set = jest.spyOn(WorkingSetManager.prototype, 'getUpdateSet').mockResolvedValue({ ...summary, ...over.set });
            const current = jest.spyOn(UpdateSetManager.prototype, 'getCurrentUpdateSet')
                .mockResolvedValue({ state: 'in progress', ...(over.current ?? { sys_id: SET_ID, name: SET_NAME }) } as never);
            return { working, set, current };
        }

        it('returns the aligned context', async () => {
            arrange();
            await expect(verifier.resolveContext()).resolves.toEqual({
                intended: { sysId: SET_ID, name: SET_NAME, state: 'in progress', application: 'global' },
                effective: { sysId: SET_ID, name: SET_NAME },
                aligned: true
            });
            expect(handler.post).not.toHaveBeenCalled();
            expect(handler.put).not.toHaveBeenCalled();
        });

        it('resolveContext refuses when the picker and the preference differ', async () => {
            arrange({ current: { sys_id: OTHER_SET_ID, name: OTHER_SET_NAME } });
            await expect(verifier.resolveContext()).rejects.toMatchObject({
                code: 'capture_context_not_aligned',
                detail: { intendedUpdateSet: SET_ID, effectiveUpdateSet: OTHER_SET_ID }
            });
        });

        it('refuses a Default set', async () => {
            const spies = arrange({ set: { isDefault: true, name: 'Default' } });
            await expect(verifier.resolveContext()).rejects.toMatchObject({ code: 'default_update_set' });
            expect(spies.current).not.toHaveBeenCalled();
        });

        it('refuses when no set is selected', async () => {
            arrange({ preference: '' });
            await expect(verifier.resolveContext()).rejects.toMatchObject({ code: 'default_update_set' });
        });

        it('refuses a set that is not in progress', async () => {
            arrange({ set: { state: 'complete' } });
            await expect(verifier.resolveContext()).rejects.toMatchObject({ code: 'update_set_closed', detail: { state: 'complete' } });
        });

        it('wraps a failed read as evidence_unavailable and keeps a policy refusal', async () => {
            const spies = arrange();
            spies.working.mockRejectedValueOnce(new WorkingSetError('evidence_unavailable'));
            await expect(verifier.resolveContext()).rejects.toMatchObject({ code: 'evidence_unavailable' });
            const refusal = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'test' } as never);
            spies.current.mockRejectedValueOnce(refusal);
            await expect(verifier.resolveContext()).rejects.toBe(refusal);
        });
    });
});
