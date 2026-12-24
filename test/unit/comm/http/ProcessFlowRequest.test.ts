/**
 * Unit tests for ProcessFlowRequest: path interpolation, verbs, and the optional `requires` declaration.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { ProcessFlowRequest } from '../../../../src/comm/http/ProcessFlowRequest';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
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

const OK: IHttpResponse<unknown> = { data: { result: '' }, status: 200, statusText: 'OK', headers: {}, config: {}, bodyObject: { result: '' } } as IHttpResponse<unknown>;
const FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';

describe('ProcessFlowRequest', () => {
    let pfr: ProcessFlowRequest;
    let handler: MockRequestHandler;

    beforeEach(() => {
        jest.clearAllMocks();
        handler = new MockRequestHandler();
        handler.get.mockResolvedValue(OK);
        handler.post.mockResolvedValue(OK);
        handler.put.mockResolvedValue(OK);
        handler.delete.mockResolvedValue(OK);
        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(new MockAuthenticationHandler() as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
            .mockReturnValue(handler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);
        pfr = new ProcessFlowRequest({ getAlias: () => 'test-instance', getHost: () => '<servicenow_instance_url>' } as unknown as ServiceNowInstance);
    });

    it('GET interpolates and encodes path variables', async () => {
        await pfr.get('flow/{flow_sys_id}', { flow_sys_id: 'a/b' }, { sysparm_transaction_scope: 'global' });
        const request = handler.get.mock.calls[0][0];
        expect(request.path).toBe('/api/now/processflow/flow/a%2Fb');
        expect(request.query).toEqual({ sysparm_transaction_scope: 'global' });
        expect(request.requires).toBeUndefined();
        expect(request.sensitive).toBeUndefined();
    });

    it('GET copies a sensitive flag onto the request', async () => {
        await pfr.get('flow/{flow_sys_id}', { flow_sys_id: FLOW_ID }, { sysparm_transaction_scope: 'global' }, true);
        expect(handler.get.mock.calls[0][0].sensitive).toBe(true);
    });

    it('POST keeps the existing four-argument signature and sends no requires', async () => {
        await pfr.post('flow', {}, { param_only_properties: 'true' }, { name: 'x' });
        const request = handler.post.mock.calls[0][0];
        expect(request.path).toBe('/api/now/processflow/flow');
        expect(request.method).toBe('post');
        expect(request.json).toEqual({ name: 'x' });
        expect('requires' in request).toBe(false);
        expect(request.sensitive).toBeUndefined();
    });

    it('POST copies a sensitive flag onto the request without changing requires', async () => {
        await pfr.post('flow/{id}/test', { id: FLOW_ID }, undefined, { outputMap: { token: 'x' } }, undefined, true);
        const request = handler.post.mock.calls[0][0];
        expect(request.sensitive).toBe(true);
        expect('requires' in request).toBe(false);
    });

    it('POST without query or body sends nulls', async () => {
        await pfr.post('flow/{id}/copy', { id: FLOW_ID });
        const request = handler.post.mock.calls[0][0];
        expect(request.query).toBeNull();
        expect(request.json).toBeNull();
    });

    it('POST copies a requires declaration onto the request', async () => {
        await pfr.post('versioning/create_version', {}, undefined, {}, READ_ONLY);
        expect(handler.post.mock.calls[0][0].requires).toBe(READ_ONLY);
    });

    it('PUT has the same shape as POST', async () => {
        await pfr.put('flow/{id}', { id: FLOW_ID }, { sysparm_transaction_scope: 'global' }, { a: 1 });
        const request = handler.put.mock.calls[0][0];
        expect(request.path).toBe(`/api/now/processflow/flow/${FLOW_ID}`);
        expect(request.method).toBe('put');
        expect(request.query).toEqual({ sysparm_transaction_scope: 'global' });
        expect(request.json).toEqual({ a: 1 });
        expect(request.requires).toBeUndefined();
    });

    it('PUT copies a requires declaration onto the request', async () => {
        await pfr.put('flow/{id}', { id: FLOW_ID }, undefined, undefined, READ_ONLY);
        expect(handler.put.mock.calls[0][0].requires).toBe(READ_ONLY);
    });

    it('PUT copies a sensitive flag onto the request', async () => {
        await pfr.put('action/action_types/{id}', { id: FLOW_ID }, undefined, { name: 'x' }, undefined, true);
        expect(handler.put.mock.calls[0][0].sensitive).toBe(true);
        expect(handler.put.mock.calls[0][0].requires).toBeUndefined();
    });

    it('DELETE sends no body', async () => {
        await pfr.delete('flow/{id}', { id: FLOW_ID });
        const request = handler.delete.mock.calls[0][0];
        expect(request.path).toBe(`/api/now/processflow/flow/${FLOW_ID}`);
        expect(request.method).toBe('delete');
        expect(request.json).toBeNull();
        expect(request.query).toBeNull();
    });

    it('propagates a request error', async () => {
        handler.post.mockRejectedValue(new Error('Error during request. Status: 500 Body: x'));
        await expect(pfr.post('flow', {}, {}, {})).rejects.toThrow('Status: 500');
    });
});
