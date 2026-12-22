/**
 * Unit tests for FlowCopier (NSE-141). The source definition is trimmed from wire.jsonl entry 32 of the Phase 0
 * spike (GET processflow/flow/<id>: one record_create trigger, two log actions); the capture payload follows
 * entries 49-51 (one sys_update_xml row named sys_hub_flow_<flow>, INSERT_OR_UPDATE, carrying version_record).
 * Collaborators are stubbed on their prototypes; FlowCaptureVerifier.verify runs for real against the mocked
 * request handler. Every capture poll uses an injected sleep; nothing waits on the clock.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { FlowCopier, FlowCopyError, serializeFlowSave, flowDefinitionDigest } from '../../../../src/sn/flow/FlowCopier';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { ProcessFlowRequest } from '../../../../src/comm/http/ProcessFlowRequest';
import { policyRefusal } from '../../../../src/policy/PolicyRefusal';
import { MetadataReader } from '../../../../src/sn/metadata/internal/MetadataReader';
import { FlowManager } from '../../../../src/sn/flow/FlowManager';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowVersions } from '../../../../src/sn/flow/FlowVersions';
import { FlowCaptureVerifier, FlowCaptureContext } from '../../../../src/sn/flow/FlowCaptureVerifier';
import { FlowSafeEdit } from '../../../../src/sn/flow/FlowSafeEdit';
import type { FlowDefinitionReadResult } from '../../../../src/sn/flow/authoring/FlowAuthoringModels';

jest.mock('../../../../src/auth/AuthenticationHandlerFactory');
jest.mock('../../../../src/comm/http/RequestHandlerFactory');

type Handler = (request: HTTPRequest) => Promise<IHttpResponse<unknown>>;
type Rec = Record<string, unknown>;

class MockRequestHandler {
    get = jest.fn<Handler>();
    post = jest.fn<Handler>();
    put = jest.fn<Handler>();
    delete = jest.fn<Handler>();
}

const SOURCE_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
const NEW_ID = 'c4d1f3a593d51b10aacd7bfdfaba1001';
const NAME = 'nexspike copy 20261221';
const SET_ID = '7e5bfb1593d51b10aacd7bfdfaba1091';
const USER_ID = '6816f79cc0a8016401c5a33be04be441';
const LEASE_ROW = '9a1b2c3d93d51b10aacd7bfdfaba1002';
const VERSION_ID = 'd2e3f4a593d51b10aacd7bfdfaba1003';
const SOURCE_VERSION = '687b331993d51b10aacd7bfdfaba1015';
const ACTION_TYPE = '0e0ae8c2531003003bf1d9109ec587c8';
const TRIGGER_DEF = 'bc5d0b7fc3a232002841b63b12d3ae4a';

/** wire.jsonl entry 32, trimmed: identity fields, one trigger, two actions, label cache. */
function sourceDefinition(): Rec {
    return {
        id: SOURCE_ID, name: 'nexspike-flow-20261221041230 A', type: 'flow', status: 'draft', active: false, deleted: false,
        scope: 'global', copiedFrom: '', versionRecordId: SOURCE_VERSION, internalName: 'nexspike_flow_20261221041230_a',
        security: { can_read: true, can_write: true },
        labelCacheAsJsonString: '[{"name":"Created_1.current","label":"Trigger - Created➛Current","type":"document_id"}]',
        inputs: [], outputs: [], flowVariables: [], flowLogicInstances: [], subFlowInstances: [], stages: {},
        triggerInstances: [{
            id: 'b16b7fd593d51b10aacd7bfdfaba1064', flowSysId: SOURCE_ID, name: 'Created', type: 'record_create',
            triggerDefinitionId: TRIGGER_DEF,
            inputs: [{ name: 'table', value: 'incident' }, { name: 'condition', value: 'short_descriptionSTARTSWITHnexspike-flow-20261221041230' }]
        }],
        actionInstances: [1, 2].map(n => ({
            id: `e${n}6b7fd593d51b10aacd7bfdfaba1068`, flowSysId: SOURCE_ID, order: String(n), actionTypeSysId: ACTION_TYPE,
            uiUniqueIdentifier: `c9caa899-afae-4a0b-8aa8-fc2a26fdb55${n}`,
            actionType: { id: ACTION_TYPE, name: 'Log', inputs: [{ name: 'log_level' }], steps: [{ id: 'step' }] },
            inputs: [{ name: 'log_level', value: 'info' }, { name: 'log_message', value: `step ${n} saw {{Created_1.current.number}}` }]
        }))
    };
}

/** The copy as the instance returns it: new ids, the new name, copiedFrom the source. */
function copyDefinition(versionRecordId: string): Rec {
    const copy = structuredClone(sourceDefinition());
    copy.id = NEW_ID;
    copy.name = NAME;
    copy.copiedFrom = SOURCE_ID;
    copy.versionRecordId = versionRecordId;
    (copy.triggerInstances as Rec[]).forEach((t, i) => { t.id = `f${i}1b7fd593d51b10aacd7bfdfaba1064`; t.flowSysId = NEW_ID; });
    (copy.actionInstances as Rec[]).forEach((a, i) => { a.id = `f${i}2b7fd593d51b10aacd7bfdfaba1068`; a.flowSysId = NEW_ID; });
    return copy;
}

function asRead(definition: Rec): FlowDefinitionReadResult {
    return {
        success: true, definition,
        triggerInstances: definition.triggerInstances as Rec[], actionInstances: definition.actionInstances as Rec[],
        flowLogicInstances: [], subFlowInstances: [], flowVariables: [], inputs: [], outputs: [], stages: []
    };
}

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

/** wire.jsonl entries 49-51: the sys_update_xml row for the copy, display_value=all cells. */
function captureRow(versionRecord: string, action = 'INSERT_OR_UPDATE'): Rec {
    const payload = '<?xml version="1.0" encoding="UTF-8"?><record_update table="sys_hub_flow">' +
        `<sys_hub_flow action="INSERT_OR_UPDATE"><name>${NAME}</name><status>draft</status><sys_id>${NEW_ID}</sys_id>` +
        `<version_record>${versionRecord}</version_record></sys_hub_flow></record_update>`;
    const cell = (value: string, display = value): Rec => ({ value, display_value: display });
    return {
        sys_id: cell('6d6b7fd593d51b10aacd7bfdfaba107b'), name: cell(`sys_hub_flow_${NEW_ID}`), action: cell(action),
        update_set: cell(SET_ID, 'nex copy test'), payload: cell(payload)
    };
}

const CONTEXT: FlowCaptureContext = {
    intended: { sysId: SET_ID, name: 'nex copy test', state: 'in progress', application: 'global' },
    effective: { sysId: SET_ID, name: 'nex copy test' },
    aligned: true
};

describe('FlowCopier', () => {
    let copier: FlowCopier;
    let handler: MockRequestHandler;
    let events: string[];
    let state: { versionCreated: boolean; leaseRows: Rec[]; sourceReads: number };
    let rowsSpy: ReturnType<typeof jest.spyOn>;
    let copySpy: ReturnType<typeof jest.spyOn>;
    let readSpy: ReturnType<typeof jest.spyOn>;
    let putSpy: ReturnType<typeof jest.spyOn>;
    let versionSpy: ReturnType<typeof jest.spyOn>;
    let statusSpy: ReturnType<typeof jest.spyOn>;
    let releaseSpy: ReturnType<typeof jest.spyOn>;
    let contextSpy: ReturnType<typeof jest.spyOn>;
    const sleep = jest.fn(async (_ms: number) => undefined);
    const options = { sourceFlowId: SOURCE_ID, name: NAME, capturePolls: 2, capturePollDelayMs: 5, sleep };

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
        copier = new FlowCopier(instance);

        events = [];
        state = { versionCreated: false, leaseRows: [{ sys_id: LEASE_ROW, flow: NEW_ID, user: USER_ID }], sourceReads: 0 };
        rowsSpy = jest.spyOn(MetadataReader.prototype, 'rows').mockImplementation(async (table: string, query: string) => {
            events.push(`rows:${table}`);
            if (table === 'sys_hub_flow' && query === `sys_id=${SOURCE_ID}`) {
                return [{ sys_id: SOURCE_ID, name: 'nexspike-flow-20261221041230 A', sys_scope: 'global', type: 'flow' }];
            }
            if (table === 'sys_hub_flow') return [];
            if (table === 'sys_user') return [{ sys_id: USER_ID }];
            if (table === 'sys_hub_flow_safe_edit') return state.leaseRows.map(row => ({ ...row })) as Record<string, string>[];
            throw new Error(`unexpected read of ${table}`);
        });
        contextSpy = jest.spyOn(FlowCaptureVerifier.prototype, 'resolveContext').mockImplementation(async () => {
            events.push('context');
            return structuredClone(CONTEXT);
        });
        copySpy = jest.spyOn(FlowManager.prototype, 'copyFlow').mockImplementation(async () => {
            events.push('copy');
            return { success: true, newFlowSysId: NEW_ID, errorCode: 0 };
        });
        readSpy = jest.spyOn(FlowAuthoringManager.prototype, 'readFlowDefinition').mockImplementation(async (id: string) => {
            events.push(`read:${id === SOURCE_ID ? 'source' : 'copy'}`);
            if (id === SOURCE_ID) {
                state.sourceReads++;
                return asRead(sourceDefinition());
            }
            return asRead(copyDefinition(state.versionCreated ? VERSION_ID : ''));
        });
        putSpy = jest.spyOn(ProcessFlowRequest.prototype, 'put').mockImplementation(async () => {
            events.push('put');
            return reply({ result: { data: NEW_ID } });
        });
        versionSpy = jest.spyOn(FlowVersions.prototype, 'createVerified').mockImplementation(async () => {
            events.push('version');
            state.versionCreated = true;
            return {
                version: { sysId: VERSION_ID, flow: NEW_ID, type: 'Save', createdOn: '2026-12-21 20:30:00', updatedOn: '2026-12-21 20:30:00' },
                rawResponse: ''
            };
        });
        statusSpy = jest.spyOn(FlowSafeEdit.prototype, 'readStatus').mockImplementation(async () => {
            events.push('status');
            return state.leaseRows.length ? { canUserEdit: true, currentEditor: null } : { canUserEdit: false, currentEditor: null };
        });
        releaseSpy = jest.spyOn(FlowSafeEdit.prototype, 'releaseOwn').mockImplementation(async () => {
            events.push('release');
            state.leaseRows = [];
            return { released: true, before: { canUserEdit: true, currentEditor: null }, after: { canUserEdit: false, currentEditor: null } };
        });
        handler.get.mockImplementation(async () => {
            events.push('capture');
            return reply({ result: [captureRow(VERSION_ID)] });
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    async function expectCopyError(promise: Promise<unknown>, code: string, stage?: string): Promise<FlowCopyError> {
        const error = await promise.then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(FlowCopyError);
        expect((error as FlowCopyError).code).toBe(code);
        if (stage) expect((error as FlowCopyError).detail?.stage).toBe(stage);
        return error as FlowCopyError;
    }

    it('copies, saves, versions, re-saves, releases, verifies capture and proves the source unchanged', async () => {
        const result = await copier.copyVerified(options);
        expect(result.newFlowSysId).toBe(NEW_ID);
        expect(result.version.sysId).toBe(VERSION_ID);
        expect(result.version.type).toBe('Save');
        expect(result.lease).toBe('released');
        expect(result.capture.status).toBe('captured');
        expect(result.sourceUnchanged).toBe(true);
        expect(result.sourceDigest).toBe(flowDefinitionDigest(sourceDefinition()));
        expect(result.verified).toEqual(expect.arrayContaining([
            'copy_allocated_new_id', 'lease_owned_after_copy', 'save_accepted', 'save_version_created', 'version_pointer',
            'capture_refresh_accepted', 'lease_released', 'capture_in_update_set', 'source_unchanged', 'capture_context_unchanged',
            'copied_from', 'component_counts', 'action_type_ids', 'trigger_types', 'input_values', 'new_identities'
        ]));
        expect(result.notVerified).toEqual(['deep_structure']);
        const flow = events.filter(e => ['copy', 'put', 'version', 'release', 'capture'].includes(e));
        expect(flow).toEqual(['copy', 'put', 'version', 'put', 'release', 'capture']);
        expect(copySpy).toHaveBeenCalledTimes(1);
        expect(copySpy).toHaveBeenCalledWith({ sourceFlowId: SOURCE_ID, name: NAME, targetScope: 'global' });
        expect(versionSpy).toHaveBeenCalledWith({ flowSysId: NEW_ID, scope: 'global', type: 'Save', annotation: '' });
        expect(putSpy.mock.calls[0].slice(0, 3)).toEqual(['flow', {}, { sysparm_transaction_scope: 'global' }]);
        expect(putSpy.mock.calls[0][4]).toBeUndefined();
        const captureQuery = (handler.get.mock.calls[0][0].query as Record<string, string>).sysparm_query;
        expect(captureQuery).toBe(`update_set=${SET_ID}^name=sys_hub_flow_${NEW_ID}`);
        expect(state.sourceReads).toBe(2);
        expect(contextSpy).toHaveBeenCalledTimes(2);
    });

    it('name in use is refused before the copy', async () => {
        rowsSpy.mockImplementation(async (table: string, query: string) => table === 'sys_hub_flow' && query === `sys_id=${SOURCE_ID}`
            ? [{ sys_id: SOURCE_ID, name: 'x', sys_scope: 'global', type: 'flow' }]
            : [{ sys_id: '1'.repeat(32), name: NAME, sys_scope: 'global' }]);
        await expectCopyError(copier.copyVerified(options), 'name_in_use', 'preflight');
        expect(rowsSpy.mock.calls[1].slice(0, 2)).toEqual(['sys_hub_flow', `name=${NAME}^sys_scope=global`]);
        expect(copySpy).not.toHaveBeenCalled();
        expect(putSpy).not.toHaveBeenCalled();
    });

    it('a subflow source is unsupported_source before the copy', async () => {
        rowsSpy.mockImplementation(async () => [{ sys_id: SOURCE_ID, name: 'x', sys_scope: 'global', type: 'subflow' }]);
        await expectCopyError(copier.copyVerified(options), 'unsupported_source', 'preflight');
        expect(copySpy).not.toHaveBeenCalled();
    });

    it('invalid input sends nothing', async () => {
        for (const bad of [{ ...options, name: 'a^NQsys_id=x' }, { ...options, name: ' padded ' }, { ...options, name: 'javascript:gs.log(1)' },
            { ...options, sourceFlowId: 'global.my_flow' }, { ...options, targetScope: 'My App' }]) {
            await expectCopyError(copier.copyVerified(bad), 'invalid_input', 'preflight');
        }
        expect(rowsSpy).not.toHaveBeenCalled();
        expect(contextSpy).not.toHaveBeenCalled();
    });

    it('copy returning the source id is copy_incomplete at stage copy', async () => {
        copySpy.mockResolvedValue({ success: true, newFlowSysId: SOURCE_ID, errorCode: 0 });
        const error = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'copy');
        expect(error.detail?.newFlowSysId).toBeUndefined();
        expect(putSpy).not.toHaveBeenCalled();
        expect(releaseSpy).not.toHaveBeenCalled();
    });

    it('a failed copy call is copy_incomplete at copy with an uncertain outcome, not retried', async () => {
        copySpy.mockResolvedValue({ success: false, errorMessage: 'Failed to copy flow: socket hang up', rawResponse: null });
        const error = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'copy');
        expect(error.detail?.reason).toContain('uncertain');
        expect(copySpy).toHaveBeenCalledTimes(1);
    });

    it('lease not owned by the caller stops before the PUT', async () => {
        state.leaseRows = [{ sys_id: LEASE_ROW, flow: NEW_ID, user: '2'.repeat(32) }];
        const error = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'save');
        expect(error.detail?.newFlowSysId).toBe(NEW_ID);
        expect(error.detail?.reason).toContain('lease on the copy is unconfirmed');
        expect(error.detail?.releaseFailure).toContain('unconfirmed');
        expect(putSpy).not.toHaveBeenCalled();
        expect(releaseSpy).not.toHaveBeenCalled();
        expect(versionSpy).not.toHaveBeenCalled();
    });

    it('another editor on the copy stops before the PUT', async () => {
        statusSpy.mockResolvedValue({ canUserEdit: false, currentEditor: 'someone.else' });
        await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'save');
        expect(putSpy).not.toHaveBeenCalled();
        expect(releaseSpy).not.toHaveBeenCalled();
    });

    it('PUT body has clientSessionId, empty deleted lists, parsed label_cache and no actionType.inputs', async () => {
        await copier.copyVerified(options);
        const bodies = putSpy.mock.calls.map(call => call[3] as Rec);
        expect(bodies).toHaveLength(2);
        for (const body of bodies) {
            expect(body.id).toBe(NEW_ID);
            expect(body.deletedActions).toEqual([]);
            expect(body.deletedTriggers).toEqual([]);
            expect(body.aliasOverride).toEqual({ aliasOverrideMappings: [] });
            expect(body.label_cache).toEqual([{ name: 'Created_1.current', label: 'Trigger - Created➛Current', type: 'document_id' }]);
            expect(body.clientSessionId).toMatch(/^[0-9a-f-]{36}$/);
            for (const action of body.actionInstances as Rec[]) {
                expect(action.actionType).toEqual({ id: ACTION_TYPE, name: 'Log' });
                expect(action.inputs).toHaveLength(2);
            }
        }
        expect(bodies[0].clientSessionId).not.toBe(bodies[1].clientSessionId);
        expect(bodies[0].versionRecordId).toBe('');
        expect(bodies[1].versionRecordId).toBe(VERSION_ID);
    });

    it('a Save version is created between the two PUTs', async () => {
        await copier.copyVerified(options);
        const order = events.filter(e => e === 'put' || e === 'version');
        expect(order).toEqual(['put', 'version', 'put']);
        expect(versionSpy).toHaveBeenCalledTimes(1);
    });

    it('a copy whose pointer is not the new version stops at capture_refresh and is released', async () => {
        readSpy.mockImplementation(async (id: string) => id === SOURCE_ID ? asRead(sourceDefinition()) : asRead(copyDefinition('')));
        await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'capture_refresh');
        expect(putSpy).toHaveBeenCalledTimes(1);
        expect(releaseSpy).toHaveBeenCalledTimes(1);
    });

    it('release is attempted after a failed save and both errors are reported', async () => {
        putSpy.mockRejectedValue(new Error('Error during request. Status: 500 Body: {}'));
        releaseSpy.mockRejectedValue(new Error('release was not confirmed by the provider'));
        const error = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'save');
        expect(error.detail?.reason).toContain('the save of copy');
        expect(error.detail?.releaseFailure).toContain('release was not confirmed');
        expect(error.message).toContain(NEW_ID);
        expect(releaseSpy).toHaveBeenCalledTimes(1);
        expect(versionSpy).not.toHaveBeenCalled();
    });

    it('a save reply carrying errors fails the save and still releases', async () => {
        putSpy.mockResolvedValue(reply({ result: { errorCode: 1, errorMessage: 'Invalid flow' } }));
        const error = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'save');
        expect(error.detail?.reason).toContain('Invalid flow');
        expect(error.detail?.releaseFailure).toBeUndefined();
        expect(releaseSpy).toHaveBeenCalledTimes(1);
    });

    it('a lease row left after the release is copy_incomplete at release', async () => {
        releaseSpy.mockImplementation(async () => ({ released: true, before: { canUserEdit: true, currentEditor: null }, after: { canUserEdit: false, currentEditor: null } }));
        const error = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'release');
        expect(error.detail?.reason).toContain('remains after the release');
        expect(handler.get).not.toHaveBeenCalled();
    });

    it('capture requires action INSERT_OR_UPDATE and the new version id', async () => {
        handler.get.mockResolvedValue(reply({ result: [captureRow(SOURCE_VERSION)] }));
        const stale = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'capture');
        expect(stale.detail?.capture?.status).toBe('stale');
        expect(stale.detail?.capture?.expectedVersionSysId).toBe(VERSION_ID);

        state = { versionCreated: false, leaseRows: [{ sys_id: LEASE_ROW, flow: NEW_ID, user: USER_ID }], sourceReads: 0 };
        handler.get.mockResolvedValue(reply({ result: [captureRow(VERSION_ID, 'DELETE')] }));
        const deleted = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'capture');
        expect(deleted.detail?.capture?.status).toBe('stale');
        expect(sleep).toHaveBeenCalled();
    });

    it('changed source digest is reported', async () => {
        readSpy.mockImplementation(async (id: string) => {
            if (id !== SOURCE_ID) return asRead(copyDefinition(state.versionCreated ? VERSION_ID : ''));
            state.sourceReads++;
            const source = sourceDefinition();
            if (state.sourceReads > 1) source.description = 'edited meanwhile';
            return asRead(source);
        });
        const error = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'verify');
        expect(error.detail?.reason).toContain('digest changed');
        expect(error.detail?.newFlowSysId).toBe(NEW_ID);
    });

    it('a copy whose action types differ from the source is refused at definition_readback, before any save', async () => {
        readSpy.mockImplementation(async (id: string) => {
            if (id === SOURCE_ID) return asRead(sourceDefinition());
            const copy = copyDefinition('');
            (copy.actionInstances as Rec[])[1].actionTypeSysId = '3'.repeat(32);
            return asRead(copy);
        });
        const error = await expectCopyError(copier.copyVerified(options), 'copy_incomplete', 'definition_readback');
        expect(error.detail?.reason).toContain('action_type_ids');
        expect(putSpy).not.toHaveBeenCalled();
        expect(releaseSpy).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['save', () => putSpy.mockRejectedValue(new Error('Error during request. Status: 502 Body: {}'))],
        ['version', () => versionSpy.mockRejectedValue(new Error('api_error'))],
        ['capture_refresh', () => putSpy.mockResolvedValueOnce(reply({ result: { data: NEW_ID } })).mockRejectedValueOnce(new Error('timeout'))]
    ])('no retry on any failure (%s)', async (stage, arrange) => {
        arrange();
        await expectCopyError(copier.copyVerified(options), 'copy_incomplete', stage);
        expect(copySpy).toHaveBeenCalledTimes(1);
        expect(putSpy.mock.calls.length).toBeLessThanOrEqual(2);
        expect(versionSpy.mock.calls.length).toBeLessThanOrEqual(1);
        expect(releaseSpy).toHaveBeenCalledTimes(1);
        expect(handler.get).not.toHaveBeenCalled();
    });

    it('a policy refusal of the save passes unchanged after the release', async () => {
        const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'read-only' });
        putSpy.mockRejectedValue(refusal);
        await expect(copier.copyVerified(options)).rejects.toBe(refusal);
        expect(releaseSpy).toHaveBeenCalledTimes(1);
    });

    it('a copy into another scope is reported as not verified live', async () => {
        const scope = '5'.repeat(32);
        readSpy.mockImplementation(async (id: string) => {
            if (id === SOURCE_ID) return asRead(sourceDefinition());
            const copy = copyDefinition(state.versionCreated ? VERSION_ID : '');
            copy.scope = scope;
            return asRead(copy);
        });
        const result = await copier.copyVerified({ ...options, targetScope: scope });
        expect(result.notVerified).toContain('cross_scope_copy_not_verified_live');
        expect(copySpy).toHaveBeenCalledWith({ sourceFlowId: SOURCE_ID, name: NAME, targetScope: scope });
        expect(rowsSpy.mock.calls[1][1]).toBe(`name=${NAME}^sys_scope=${scope}`);
    });

    it('serializeFlowSave leaves the definition untouched and the digest ignores key order', () => {
        const definition = sourceDefinition();
        const before = JSON.stringify(definition);
        serializeFlowSave(definition);
        expect(JSON.stringify(definition)).toBe(before);
        expect(serializeFlowSave({ id: NEW_ID }).label_cache).toEqual([]);
        expect(() => serializeFlowSave({ labelCacheAsJsonString: '{not json' })).toThrow();
        expect(flowDefinitionDigest({ a: 1, b: { c: 2, d: [1, { e: 3, f: 4 }] } }))
            .toBe(flowDefinitionDigest({ b: { d: [1, { f: 4, e: 3 }], c: 2 }, a: 1 }));
    });
});
