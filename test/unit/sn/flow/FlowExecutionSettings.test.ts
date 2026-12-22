/**
 * Unit tests for FlowExecutionSettings (NSE-137). No wire capture of sys_flow_execution_setting exists yet;
 * the row shape is raw strings (sysparm_display_value=false).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { FlowExecutionSettings, FlowSettingsError } from '../../../../src/sn/flow/FlowExecutionSettings';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal } from '../../../../src/policy/PolicyRefusal';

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
const ACTION_ID = '0e0ae8c2531003003bf1d9109ec587c8';
const ROW_ID = '3c1b7fd593d51b10aacd7bfdfaba10aa';

function reply(body: unknown, status = 200, headers: Record<string, string> = {}): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function rows(...list: Record<string, string>[]): IHttpResponse<unknown> {
    return reply({ result: list }, 200, { 'x-total-count': String(list.length) });
}

function row(reporting: string, logging: string, overrides: Record<string, string> = {}): Record<string, string> {
    return { sys_id: ROW_ID, source: FLOW_ID, source_type: 'sys_hub_flow', reporting, logging, ...overrides };
}

describe('FlowExecutionSettings', () => {
    let settings: FlowExecutionSettings;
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
        settings = new FlowExecutionSettings(instance);
    });

    async function expectError(promise: Promise<unknown>, code: string): Promise<FlowSettingsError> {
        const error = await promise.then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(FlowSettingsError);
        expect((error as FlowSettingsError).code).toBe(code);
        return error as FlowSettingsError;
    }

    it('reads with the source and source_type query, raw values, read-only', async () => {
        handler.get.mockResolvedValueOnce(rows(row('BASIC', '')));
        const setting = await settings.get({ sysId: FLOW_ID, kind: 'flow' });
        expect(setting).toEqual({ sysId: ROW_ID, reporting: 'BASIC', logging: '' });
        const request = handler.get.mock.calls[0][0];
        expect(request.path).toBe('/api/now/table/sys_flow_execution_setting');
        expect((request.query as Record<string, string>).sysparm_query).toBe(`source=${FLOW_ID}^source_type=sys_hub_flow^ORDERBYsys_id`);
        expect((request.query as Record<string, string>).sysparm_fields).toBe('sys_id,source,source_type,reporting,logging');
        expect((request.query as Record<string, string>).sysparm_display_value).toBe('false');
        expect(request.requires).toBeDefined();
    });

    it('no row and no request returns before=null, written=false', async () => {
        handler.get.mockResolvedValueOnce(rows());
        const result = await settings.set({ sysId: FLOW_ID, kind: 'flow' }, {});
        expect(result).toMatchObject({ before: null, changes: {}, written: false, verified: null, after: null });
        expect(await (handler.get.mockResolvedValueOnce(rows()), settings.get({ sysId: FLOW_ID, kind: 'flow' }))).toBeNull();
        expect(handler.put).not.toHaveBeenCalled();
        expect(handler.post).not.toHaveBeenCalled();
    });

    it('preview lists changes and sends no write', async () => {
        handler.get.mockResolvedValueOnce(rows(row('BASIC', 'INFO')));
        const result = await settings.set({ sysId: FLOW_ID, kind: 'flow' }, { reporting: 'FULL', logging: 'INFO' });
        expect(result.changes).toEqual({ reporting: 'FULL' });
        expect(result.written).toBe(false);
        expect(result.verified).toBeNull();
        expect(result.notes.some(note => note.startsWith('Full and Trace keep every step input and output value'))).toBe(true);
        expect(result.notes.some(note => note.includes('reporting BASIC -> FULL') && note.includes('write: true'))).toBe(true);
        expect(handler.get).toHaveBeenCalledTimes(1);
        expect(handler.put).not.toHaveBeenCalled();
        expect(handler.post).not.toHaveBeenCalled();
    });

    it('already at the requested level writes nothing', async () => {
        handler.get.mockResolvedValueOnce(rows(row('FULL', 'DEBUG')));
        const result = await settings.set({ sysId: FLOW_ID, kind: 'flow' }, { reporting: 'FULL', write: true });
        expect(result).toMatchObject({ changes: {}, written: false, verified: null, after: null });
        expect(result.notes).toContain('Already at the requested levels; nothing was written.');
        expect(handler.put).not.toHaveBeenCalled();
        expect(handler.post).not.toHaveBeenCalled();
    });

    it('existing row is updated with only the changed field', async () => {
        handler.get.mockResolvedValueOnce(rows(row('BASIC', 'INFO'))).mockResolvedValueOnce(rows(row('FULL', 'INFO')));
        handler.put.mockResolvedValueOnce(reply({ result: row('FULL', 'INFO') }));
        const result = await settings.set({ sysId: FLOW_ID, kind: 'flow' }, { reporting: 'FULL', logging: 'INFO', write: true });
        expect(handler.put).toHaveBeenCalledTimes(1);
        const request = handler.put.mock.calls[0][0];
        expect(request.path).toBe(`/api/now/table/sys_flow_execution_setting/${ROW_ID}`);
        expect(request.json).toEqual({ reporting: 'FULL' });
        expect(handler.post).not.toHaveBeenCalled();
        expect(result).toMatchObject({
            before: { sysId: ROW_ID, reporting: 'BASIC', logging: 'INFO' },
            changes: { reporting: 'FULL' }, written: true, verified: true,
            after: { sysId: ROW_ID, reporting: 'FULL', logging: 'INFO' }
        });
        expect(result.verificationError).toBeUndefined();
    });

    it('missing row is created with source and source_type', async () => {
        handler.get.mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows(row('', 'WARN')));
        handler.post.mockResolvedValueOnce(reply({ result: row('', 'WARN') }, 201));
        const result = await settings.set({ sysId: FLOW_ID, kind: 'flow' }, { logging: 'WARN', write: true });
        const request = handler.post.mock.calls[0][0];
        expect(request.path).toBe('/api/now/table/sys_flow_execution_setting');
        expect(request.json).toEqual({ source: FLOW_ID, source_type: 'sys_hub_flow', logging: 'WARN' });
        expect(result).toMatchObject({ before: null, written: true, verified: true, after: { reporting: '', logging: 'WARN' } });
    });

    it('action target uses sys_hub_action_type_definition', async () => {
        const actionRow = { sys_id: ROW_ID, source: ACTION_ID, source_type: 'sys_hub_action_type_definition', reporting: 'TRACE', logging: '' };
        handler.get.mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows(actionRow));
        handler.post.mockResolvedValueOnce(reply({ result: actionRow }, 201));
        const result = await settings.set({ sysId: ACTION_ID, kind: 'action' }, { reporting: 'TRACE', write: true });
        expect((handler.get.mock.calls[0][0].query as Record<string, string>).sysparm_query)
            .toBe(`source=${ACTION_ID}^source_type=sys_hub_action_type_definition^ORDERBYsys_id`);
        expect(handler.post.mock.calls[0][0].json).toEqual({ source: ACTION_ID, source_type: 'sys_hub_action_type_definition', reporting: 'TRACE' });
        expect(result.verified).toBe(true);
        expect(result.notes).toContain("When this action runs from a flow, the parent flow's setting applies.");
        expect(result.notes.some(note => note.startsWith('Full and Trace'))).toBe(true);
    });

    it('a subflow target uses sys_hub_flow and carries the parent-flow note', async () => {
        handler.get.mockResolvedValueOnce(rows(row('OFF', '')));
        const result = await settings.set({ sysId: FLOW_ID, kind: 'subflow' }, { reporting: 'BASIC' });
        expect(result.notes).toContain("When this subflow runs from a flow, the parent flow's setting applies.");
        expect(result.notes.some(note => note.startsWith('Full and Trace'))).toBe(false);
    });

    it('two rows are refused before any write', async () => {
        handler.get.mockResolvedValueOnce(rows(row('BASIC', ''), row('FULL', '', { sys_id: 'f'.repeat(32) })));
        const error = await expectError(settings.set({ sysId: FLOW_ID, kind: 'flow' }, { reporting: 'FULL', write: true }), 'duplicate_setting');
        expect(error.message).toContain('Nothing was written');
        expect(handler.put).not.toHaveBeenCalled();
        expect(handler.post).not.toHaveBeenCalled();
    });

    it('a row for another source is evidence_unavailable', async () => {
        handler.get.mockResolvedValueOnce(rows(row('BASIC', '', { source: ACTION_ID })));
        await expectError(settings.get({ sysId: FLOW_ID, kind: 'flow' }), 'evidence_unavailable');
    });

    it('failed read-back returns written=true, verified=false with the error text', async () => {
        handler.get.mockResolvedValueOnce(rows(row('BASIC', ''))).mockResolvedValueOnce(reply({ error: 'boom' }, 500));
        handler.put.mockResolvedValueOnce(reply({ result: row('FULL', '') }));
        const result = await settings.set({ sysId: FLOW_ID, kind: 'flow' }, { reporting: 'FULL', write: true });
        expect(result.written).toBe(true);
        expect(result.verified).toBe(false);
        expect(result.after).toBeNull();
        expect(result.verificationError).toContain('evidence_unavailable');
    });

    it('a read-back with another value is verified=false without an error', async () => {
        handler.get.mockResolvedValueOnce(rows(row('BASIC', ''))).mockResolvedValueOnce(rows(row('BASIC', '')));
        handler.put.mockResolvedValueOnce(reply({ result: row('BASIC', '') }));
        const result = await settings.set({ sysId: FLOW_ID, kind: 'flow' }, { reporting: 'FULL', write: true });
        expect(result).toMatchObject({ written: true, verified: false, after: { reporting: 'BASIC' } });
        expect(result.verificationError).toBeUndefined();
    });

    it('lower-case level input is accepted and upper-cased', async () => {
        handler.get.mockResolvedValueOnce(rows(row('BASIC', ''))).mockResolvedValueOnce(rows(row('FULL', 'DEBUG')));
        handler.put.mockResolvedValueOnce(reply({ result: row('FULL', 'DEBUG') }));
        const result = await settings.set({ sysId: FLOW_ID, kind: 'flow' },
            { reporting: 'full' as 'FULL', logging: ' debug ' as 'DEBUG', write: true });
        expect(handler.put.mock.calls[0][0].json).toEqual({ reporting: 'FULL', logging: 'DEBUG' });
        expect(result.verified).toBe(true);
    });

    it('an unknown level is invalid_input', async () => {
        await expectError(settings.set({ sysId: FLOW_ID, kind: 'flow' }, { reporting: 'VERBOSE' as 'FULL' }), 'invalid_input');
        await expectError(settings.set({ sysId: FLOW_ID, kind: 'flow' }, { logging: 'TRACE' as 'DEBUG' }), 'invalid_input');
        await expectError(settings.get({ sysId: FLOW_ID.toUpperCase(), kind: 'flow' }), 'invalid_input');
        await expectError(settings.get({ sysId: FLOW_ID, kind: 'workflow' as 'flow' }), 'invalid_input');
        expect(handler.get).not.toHaveBeenCalled();
    });

    it('a failed write is write_failed and is not retried', async () => {
        handler.get.mockResolvedValueOnce(rows(row('BASIC', '')));
        handler.put.mockRejectedValueOnce(new Error('Error during request. Status: 403 Body: {}'));
        const error = await expectError(settings.set({ sysId: FLOW_ID, kind: 'flow' }, { reporting: 'FULL', write: true }), 'write_failed');
        expect(error.status).toBe(403);
        expect(handler.put).toHaveBeenCalledTimes(1);
        expect(handler.get).toHaveBeenCalledTimes(1);
    });

    it('a policy refusal of the write passes unchanged', async () => {
        const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'read-only' });
        handler.get.mockResolvedValueOnce(rows(row('BASIC', '')));
        handler.put.mockRejectedValueOnce(refusal);
        await expect(settings.set({ sysId: FLOW_ID, kind: 'flow' }, { reporting: 'FULL', write: true })).rejects.toBe(refusal);
    });
});
