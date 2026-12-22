/**
 * Unit tests for FlowVersions (NSE-125). Fixtures are wire.jsonl entries 37-39 of the Phase 0 spike:
 * the before-read (one platform-written `update` row), create_version answering {"result":""},
 * and the after-read with the new Autosave row.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { FlowVersions, FlowVersionError } from '../../../../src/sn/flow/FlowVersions';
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
const FLOW_NAME = 'nexspike-flow-20261221041230 A';
const UPDATE_ROW_ID = 'bf6bffd593d51b10aacd7bfdfaba10a3';
const AUTOSAVE_ROW_ID = '687b331993d51b10aacd7bfdfaba1015';

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function versionRow(sysId: string, type: string, created: string, flow = FLOW_ID): Record<string, unknown> {
    return {
        sys_id: { display_value: sysId, value: sysId },
        sys_created_on: { display_value: created, value: created },
        sys_updated_on: { display_value: created, value: created },
        type: { display_value: type, value: type },
        flow: { display_value: FLOW_NAME, value: flow }
    };
}

/** wire.jsonl entry 37. */
const BEFORE = { result: [versionRow(UPDATE_ROW_ID, 'update', '2026-12-21 04:12:52')] };
/** wire.jsonl entry 38. */
const CREATE_VERSION_REPLY = { result: '' };
/** wire.jsonl entry 39. */
const AFTER = { result: [versionRow(AUTOSAVE_ROW_ID, 'Autosave', '2026-12-21 04:12:55'), versionRow(UPDATE_ROW_ID, 'update', '2026-12-21 04:12:52')] };

describe('FlowVersions', () => {
    let versions: FlowVersions;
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
        versions = new FlowVersions(instance);
    });

    async function expectVersionError(promise: Promise<unknown>, code: string): Promise<FlowVersionError> {
        const error = await promise.then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(FlowVersionError);
        expect((error as FlowVersionError).code).toBe(code);
        return error as FlowVersionError;
    }

    it('verifies by the single new row when the response has no id', async () => {
        handler.get.mockResolvedValueOnce(reply(BEFORE)).mockResolvedValueOnce(reply(AFTER));
        handler.post.mockResolvedValue(reply(CREATE_VERSION_REPLY));

        const result = await versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave', annotation: 'nex flow update' });

        expect(result.version).toEqual({ sysId: AUTOSAVE_ROW_ID, flow: FLOW_ID, type: 'Autosave',
            createdOn: '2026-12-21 04:12:55', updatedOn: '2026-12-21 04:12:55' });
        expect(result.rawResponse).toBe('');

        expect(handler.post).toHaveBeenCalledTimes(1);
        const post = handler.post.mock.calls[0][0];
        expect(post.path).toBe('/api/now/processflow/versioning/create_version');
        expect(post.query).toEqual({ sysparm_transaction_scope: 'global' });
        expect(post.json).toEqual({ item_sys_id: FLOW_ID, type: 'Autosave', annotation: 'nex flow update', favorite: false });

        for (const call of handler.get.mock.calls) {
            expect(call[0].path).toBe('/api/now/table/sys_hub_flow_version');
            expect(call[0].query).toEqual({
                sysparm_query: `flow=${FLOW_ID}^ORDERBYDESCsys_updated_on`,
                sysparm_limit: '20',
                sysparm_display_value: 'all',
                sysparm_fields: 'sys_id,flow,type,sys_created_on,sys_updated_on',
                sysparm_exclude_reference_link: 'true'
            });
        }
    });

    it('does not mistake the platform-written update row for the new row', async () => {
        // The update row is new relative to an empty before-read, but it is not of the requested type.
        handler.get.mockResolvedValueOnce(reply({ result: [] })).mockResolvedValueOnce(reply(AFTER));
        handler.post.mockResolvedValue(reply(CREATE_VERSION_REPLY));
        const result = await versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' });
        expect(result.version.sysId).toBe(AUTOSAVE_ROW_ID);
        expect((handler.post.mock.calls[0][0].json as Record<string, unknown>).annotation).toBe('');
    });

    it('verifies by response id', async () => {
        const other = '11111111111111111111111111111111';
        handler.get.mockResolvedValueOnce(reply(BEFORE)).mockResolvedValueOnce(reply({ result: [
            versionRow(other, 'Autosave', '2026-12-21 04:12:56'), ...AFTER.result] }));
        handler.post.mockResolvedValue(reply({ result: { sys_id: AUTOSAVE_ROW_ID } }));
        const result = await versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' });
        expect(result.version.sysId).toBe(AUTOSAVE_ROW_ID);
    });

    it('refuses two new rows without a response id', async () => {
        const other = '11111111111111111111111111111111';
        handler.get.mockResolvedValueOnce(reply(BEFORE)).mockResolvedValueOnce(reply({ result: [
            versionRow(other, 'Autosave', '2026-12-21 04:12:56'), ...AFTER.result] }));
        handler.post.mockResolvedValue(reply(CREATE_VERSION_REPLY));
        const error = await expectVersionError(versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' }), 'version_ambiguous');
        expect(error.detail?.candidates?.sort()).toEqual([AUTOSAVE_ROW_ID, other].sort());
    });

    it('fails when the response id is not among the new rows', async () => {
        handler.get.mockResolvedValueOnce(reply(BEFORE)).mockResolvedValueOnce(reply(AFTER));
        handler.post.mockResolvedValue(reply({ result: { sys_id: '22222222222222222222222222222222' } }));
        await expectVersionError(versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' }), 'version_not_read_back');
    });

    it('ignores new rows of another type', async () => {
        handler.get.mockResolvedValueOnce(reply(BEFORE)).mockResolvedValueOnce(reply(AFTER));
        handler.post.mockResolvedValue(reply(CREATE_VERSION_REPLY));
        const error = await expectVersionError(
            versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Activate/Publish' }), 'version_not_read_back');
        expect(error.detail?.candidates).toEqual([]);
    });

    it('ignores rows of another flow', async () => {
        const otherFlow = '33333333333333333333333333333333';
        handler.get.mockResolvedValueOnce(reply(BEFORE)).mockResolvedValueOnce(reply({ result: [
            versionRow(AUTOSAVE_ROW_ID, 'Autosave', '2026-12-21 04:12:55', otherFlow), BEFORE.result[0]] }));
        handler.post.mockResolvedValue(reply(CREATE_VERSION_REPLY));
        await expectVersionError(versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' }), 'version_not_read_back');
    });

    it('does not retry after an error body', async () => {
        handler.get.mockResolvedValueOnce(reply(BEFORE)).mockResolvedValueOnce(reply(AFTER));
        handler.post.mockResolvedValue(reply({ result: { errorMessage: 'Flow not found', errorCode: 1 } }));
        const error = await expectVersionError(versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' }), 'api_error');
        expect(handler.post).toHaveBeenCalledTimes(1);
        expect(handler.get).toHaveBeenCalledTimes(2);
        expect(error.detail?.candidates).toEqual([AUTOSAVE_ROW_ID]);
        expect(error.detail?.serverMessage).toBe('Flow not found');
    });

    it('does not retry after a thrown POST and still reads back candidates', async () => {
        handler.get.mockResolvedValueOnce(reply(BEFORE)).mockResolvedValueOnce(reply(BEFORE));
        handler.post.mockRejectedValue(new Error('Error during request. Status: 500 Body: {"secret":"row data"}'));
        const error = await expectVersionError(versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' }), 'api_error');
        expect(handler.post).toHaveBeenCalledTimes(1);
        expect(error.detail).toMatchObject({ status: 500, candidates: [] });
        expect(error.detail?.serverMessage).not.toContain('row data');
    });

    it('rejects a scope display name', async () => {
        await expectVersionError(versions.createVerified({ flowSysId: FLOW_ID, scope: 'Global', type: 'Autosave' }), 'invalid_input');
        expect(handler.get).not.toHaveBeenCalled();
        expect(handler.post).not.toHaveBeenCalled();
    });

    it.each([
        [{ flowSysId: 'A96B7FD593D51B10AACD7BFDFABA1062', scope: 'global', type: 'Autosave' }],
        [{ flowSysId: FLOW_ID, scope: 'global', type: 'autosave' }],
        [{ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave', annotation: 'a\nb' }],
        [{ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave', annotation: 'x'.repeat(256) }]
    ])('rejects invalid input %#', async (options) => {
        await expectVersionError(versions.createVerified(options as never), 'invalid_input');
        expect(handler.post).not.toHaveBeenCalled();
    });

    it('fails closed when the before-read is malformed, without posting', async () => {
        handler.get.mockResolvedValueOnce(reply({ result: [{ sys_id: { value: 'nope' } }] }));
        await expectVersionError(versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' }), 'evidence_unavailable');
        expect(handler.post).not.toHaveBeenCalled();
    });

    it('reports evidence_unavailable when the after-read fails', async () => {
        handler.get.mockResolvedValueOnce(reply(BEFORE)).mockRejectedValueOnce(new Error('Error during request. Status: 503 Body: x'));
        handler.post.mockResolvedValue(reply(CREATE_VERSION_REPLY));
        await expectVersionError(versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' }), 'evidence_unavailable');
        expect(handler.post).toHaveBeenCalledTimes(1);
    });

    it('rethrows a policy refusal from the POST', async () => {
        const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'read-only' });
        handler.get.mockResolvedValue(reply(BEFORE));
        handler.post.mockRejectedValue(refusal);
        await expect(versions.createVerified({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave' })).rejects.toBe(refusal);
    });

    describe('list', () => {
        it('returns raw values and drops excluded types', async () => {
            handler.get.mockResolvedValue(reply(AFTER));
            const rows = await versions.list(FLOW_ID, { excludeTypes: ['update'] });
            expect(rows.map(row => row.sysId)).toEqual([AUTOSAVE_ROW_ID]);
        });

        it('passes the limit', async () => {
            handler.get.mockResolvedValue(reply(BEFORE));
            await versions.list(FLOW_ID, { limit: 5 });
            expect(handler.get.mock.calls[0][0].query).toMatchObject({ sysparm_limit: '5' });
        });

        it('fails closed on more rows than asked', async () => {
            handler.get.mockResolvedValue(reply(AFTER));
            await expectVersionError(versions.list(FLOW_ID, { limit: 1 }), 'evidence_unavailable');
        });
    });
});
