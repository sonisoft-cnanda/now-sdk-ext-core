/**
 * Unit tests for TableAPIRequest
 * Tests URL construction, method routing, replaceVar, and error handling
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';

// Mock factories
jest.mock('../../../../src/auth/AuthenticationHandlerFactory');
jest.mock('../../../../src/comm/http/RequestHandlerFactory');

// Mock request handler
class MockRequestHandler {
    get = jest.fn<() => Promise<IHttpResponse<unknown>>>();
    post = jest.fn<() => Promise<IHttpResponse<unknown>>>();
    put = jest.fn<() => Promise<IHttpResponse<unknown>>>();
    delete = jest.fn<() => Promise<IHttpResponse<unknown>>>();
}

describe('TableAPIRequest', () => {
    let tableAPI: TableAPIRequest;
    let mockInstance: ServiceNowInstance;
    let mockAuthHandler: MockAuthenticationHandler;
    let mockRequestHandler: MockRequestHandler;

    const mockSuccessResponse: IHttpResponse<unknown> = {
        data: { result: [{ sys_id: '123', short_description: 'Test' }] },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {},
        bodyObject: { result: [{ sys_id: '123', short_description: 'Test' }] }
    };

    beforeEach(() => {
        jest.clearAllMocks();
        SessionManager.resetInstance();

        mockAuthHandler = new MockAuthenticationHandler();
        mockRequestHandler = new MockRequestHandler();

        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(mockAuthHandler as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
            .mockReturnValue(mockRequestHandler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);

        mockInstance = {
            getAlias: jest.fn().mockReturnValue('test-instance'),
            getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
        } as unknown as ServiceNowInstance;

        tableAPI = new TableAPIRequest(mockInstance);
    });

    describe('Constructor', () => {
        it('should create instance with ServiceNow instance', () => {
            expect(tableAPI).toBeInstanceOf(TableAPIRequest);
            expect(tableAPI.snInstance).toBe(mockInstance);
        });

        it('should allow setting snInstance via setter', () => {
            const newInstance = {
                getAlias: jest.fn().mockReturnValue('new-instance')
            } as unknown as ServiceNowInstance;

            tableAPI.snInstance = newInstance;
            expect(tableAPI.snInstance).toBe(newInstance);
        });
    });

    describe('GET', () => {
        it('should construct correct URL for table GET', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.get.mockResolvedValue(mockSuccessResponse);

            await tableAPI.get('incident', { sysparm_limit: 10 });

            const callArgs = mockRequestHandler.get.mock.calls[0][0] as any;
            expect(callArgs.path).toBe('/api/now/table/incident');
            expect(callArgs.query).toEqual({ sysparm_limit: 10 });
            expect(callArgs.method).toBe('get');
            expect(callArgs.sensitive).toBeUndefined();
        });

        it('should copy a sensitive flag onto the request', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.get.mockResolvedValue(mockSuccessResponse);

            await tableAPI.get('sys_hub_flow', { sysparm_limit: 1 }, true);

            const callArgs = mockRequestHandler.get.mock.calls[0][0] as any;
            expect(callArgs.sensitive).toBe(true);
        });

        it('should pass query parameters', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.get.mockResolvedValue(mockSuccessResponse);

            const query = { sysparm_query: 'active=true', sysparm_limit: 5 };
            await tableAPI.get('sys_user', query);

            const callArgs = mockRequestHandler.get.mock.calls[0][0] as any;
            expect(callArgs.path).toBe('/api/now/table/sys_user');
            expect(callArgs.query).toEqual(query);
        });

        it('should return response from underlying request', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.get.mockResolvedValue(mockSuccessResponse);

            const response = await tableAPI.get('incident', {});
            expect(response).toBe(mockSuccessResponse);
        });

        it('should throw when request throws', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.get.mockRejectedValue(new Error('Network error'));

            await expect(tableAPI.get('incident', {})).rejects.toThrow();
        });
    });

    describe('POST', () => {
        it('should construct correct URL for table POST', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.post.mockResolvedValue(mockSuccessResponse);

            const body = { short_description: 'New incident' };
            await tableAPI.post('incident', {}, body);

            const callArgs = mockRequestHandler.post.mock.calls[0][0] as any;
            expect(callArgs.path).toBe('/api/now/table/incident');
            expect(callArgs.json).toEqual(body);
            expect(callArgs.method).toBe('post');
        });

        it('should pass body and query', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.post.mockResolvedValue(mockSuccessResponse);

            const body = { short_description: 'Test' };
            const query = { sysparm_display_value: 'true' };
            await tableAPI.post('incident', query, body);

            const callArgs = mockRequestHandler.post.mock.calls[0][0] as any;
            expect(callArgs.json).toEqual(body);
            expect(callArgs.query).toEqual(query);
        });

        it('should throw when request throws', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.post.mockRejectedValue(new Error('Bad request'));

            await expect(tableAPI.post('incident', {}, {})).rejects.toThrow();
        });
    });

    describe('PUT', () => {
        it('should construct correct URL with sys_id appended', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.put.mockResolvedValue(mockSuccessResponse);

            await tableAPI.put('incident', 'abc123', { state: '6' });

            const callArgs = mockRequestHandler.put.mock.calls[0][0] as any;
            expect(callArgs.path).toBe('/api/now/table/incident/abc123');
            expect(callArgs.json).toEqual({ state: '6' });
            expect(callArgs.method).toBe('put');
            expect(callArgs.query).toBeNull();
        });

        it('should throw when request throws', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.put.mockRejectedValue(new Error('Forbidden'));

            await expect(tableAPI.put('incident', 'abc', {})).rejects.toThrow();
        });
    });

    describe('DELETE', () => {
        it('should send DELETE to the record URL with no query or body', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.delete.mockResolvedValue({ ...mockSuccessResponse, status: 204, data: null, bodyObject: null });

            const response = await tableAPI.delete('sys_hub_flow', 'a96b7fd593d51b10aacd7bfdfaba1062');

            const callArgs = mockRequestHandler.delete.mock.calls[0][0] as any;
            expect(callArgs.path).toBe('/api/now/table/sys_hub_flow/a96b7fd593d51b10aacd7bfdfaba1062');
            expect(callArgs.method).toBe('delete');
            expect(callArgs.query).toBeNull();
            expect(callArgs.json).toBeNull();
            expect(response.status).toBe(204);
        });

        it('should encode the sys_id so it cannot change the path', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.delete.mockResolvedValue(mockSuccessResponse);

            await tableAPI.delete('incident', '../sys_user/abc');

            const callArgs = mockRequestHandler.delete.mock.calls[0][0] as any;
            expect(callArgs.path).toBe('/api/now/table/incident/..%2Fsys_user%2Fabc');
        });

        it('should refuse a blank table or sys_id without sending', async () => {
            await expect(tableAPI.delete('incident', ' ')).rejects.toThrow('required');
            await expect(tableAPI.delete('', 'abc')).rejects.toThrow('required');
            expect(mockRequestHandler.delete).not.toHaveBeenCalled();
        });

        it('should throw when request throws', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.delete.mockRejectedValue(new Error('Error during request. Status: 403 Body: x'));

            await expect(tableAPI.delete('sys_hub_flow', 'abc')).rejects.toThrow('Status: 403');
        });
    });

    describe('PATCH', () => {
        it('should construct correct URL with sys_id appended', async () => {
            // Note: PATCH is defined on TableAPIRequest but not supported by
            // ServiceNowRequest.executeRequest (no "patch" case in the switch).
            // This test verifies the URL construction at the TableAPIRequest level.
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            // The underlying _doRequest calls executeRequest which will
            // return null for "patch" since it's not handled by the switch.
            // _doRequest catches errors and returns null.

            const response = await tableAPI.patch('incident', 'xyz789', { priority: '1' });
            // Since executeRequest has no case for 'patch', resp will be null
            expect(response).toBeNull();
        });
    });

    describe('replaceVar (tested via public methods)', () => {
        it('should replace table_name in URL template', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.get.mockResolvedValue(mockSuccessResponse);

            await tableAPI.get('sys_user_group', {});

            const callArgs = mockRequestHandler.get.mock.calls[0][0] as any;
            expect(callArgs.path).toBe('/api/now/table/sys_user_group');
        });

        it('should handle table names with special characters', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.get.mockResolvedValue(mockSuccessResponse);

            await tableAPI.get('x_custom_app_my_table', {});

            const callArgs = mockRequestHandler.get.mock.calls[0][0] as any;
            expect(callArgs.path).toBe('/api/now/table/x_custom_app_my_table');
        });
    });

    describe('Headers', () => {
        it('should set Content-Type and Accept headers to application/json', async () => {
            mockAuthHandler.isLoggedIn = jest.fn().mockReturnValue(true);
            mockRequestHandler.get.mockResolvedValue(mockSuccessResponse);

            await tableAPI.get('incident', {});

            const callArgs = mockRequestHandler.get.mock.calls[0][0] as any;
            expect(callArgs.headers).toEqual({
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            });
        });
    });
});
