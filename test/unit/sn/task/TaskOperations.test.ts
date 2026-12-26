/**
 * Unit tests for TaskOperations
 * Uses mocks instead of real credentials
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { ServiceNowInstance, ServiceNowSettingsInstance } from '../../../../src/sn/ServiceNowInstance';
import { createGetCredentialsMock, MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { TaskOperations } from '../../../../src/sn/task/TaskOperations';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { SessionManager } from '../../../../src/comm/http/SessionManager';

// Mock getCredentials
const mockGetCredentials = createGetCredentialsMock();
jest.mock('@servicenow/sdk-cli/dist/auth/index.js', () => ({
    getCredentials: mockGetCredentials
}));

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

/**
 * Creates a mock successful response with a single task record.
 */
function createMockResponse(data: any, status: number = 200) {
    return {
        data: { result: data },
        status,
        statusText: 'OK',
        headers: {},
        config: {},
        bodyObject: { result: data }
    } as IHttpResponse<any>;
}

/**
 * Creates a mock response for a list of records.
 */
function createMockListResponse(data: any[], status: number = 200) {
    return {
        data: { result: data },
        status,
        statusText: 'OK',
        headers: {},
        config: {},
        bodyObject: { result: data }
    } as IHttpResponse<any>;
}

/**
 * Creates a non-200 error response.
 */
function createErrorResponse(status: number = 500) {
    return {
        data: null,
        status,
        statusText: 'Error',
        headers: {},
        config: {},
        bodyObject: null
    } as IHttpResponse<any>;
}

describe('TaskOperations - Unit Tests', () => {
    let instance: ServiceNowInstance;
    let taskOps: TaskOperations;
    let mockAuthHandler: MockAuthenticationHandler;
    let mockRequestHandler: MockRequestHandler;

    beforeEach(async () => {
        jest.clearAllMocks();
        SessionManager.resetInstance();

        mockAuthHandler = new MockAuthenticationHandler();
        mockRequestHandler = new MockRequestHandler();

        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(mockAuthHandler as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
            .mockReturnValue(mockRequestHandler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);

        const alias = 'test-instance';
        const credential = await mockGetCredentials(alias);

        if (credential) {
            const snSettings: ServiceNowSettingsInstance = {
                alias: alias,
                credential: credential
            };
            instance = new ServiceNowInstance(snSettings);
            taskOps = new TaskOperations(instance);
        }
    });

    describe('Constructor', () => {
        it('should create instance with ServiceNow instance', () => {
            expect(taskOps).toBeInstanceOf(TaskOperations);
            expect((taskOps as any)._instance).toBe(instance);
        });

        it('should initialize logger', () => {
            expect((taskOps as any)._logger).toBeDefined();
        });

        it('should initialize ServiceNowRequest', () => {
            expect((taskOps as any)._req).toBeDefined();
        });

        it('should initialize TableAPIRequest', () => {
            expect((taskOps as any)._tableAPI).toBeDefined();
        });
    });

    describe('addComment', () => {
        it('should add a customer-visible comment', async () => {
            const mockRecord = { sys_id: 'inc123', number: 'INC0010001', comments: 'Test comment' };
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse(mockRecord));

            const result = await taskOps.addComment({
                table: 'incident',
                recordSysId: 'inc123',
                comment: 'Test comment'
            });

            expect(result.sys_id).toBe('inc123');
            expect(mockRequestHandler.put).toHaveBeenCalledTimes(1);
        });

        it('should add a work note when isWorkNote=true', async () => {
            const mockRecord = { sys_id: 'inc123', number: 'INC0010001', work_notes: 'Internal note' };
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse(mockRecord));

            const result = await taskOps.addComment({
                table: 'incident',
                recordSysId: 'inc123',
                comment: 'Internal note',
                isWorkNote: true
            });

            expect(result.sys_id).toBe('inc123');
            expect(mockRequestHandler.put).toHaveBeenCalledTimes(1);
        });

        it('should throw error if table is empty', async () => {
            await expect(taskOps.addComment({
                table: '',
                recordSysId: 'inc123',
                comment: 'Test'
            })).rejects.toThrow('Table name is required');
        });

        it('should throw error if recordSysId is empty', async () => {
            await expect(taskOps.addComment({
                table: 'incident',
                recordSysId: '',
                comment: 'Test'
            })).rejects.toThrow('Record sys_id is required');
        });

        it('should throw error if comment is empty', async () => {
            await expect(taskOps.addComment({
                table: 'incident',
                recordSysId: 'inc123',
                comment: ''
            })).rejects.toThrow('Comment text is required');
        });

        it('should throw error on failed API call', async () => {
            mockRequestHandler.put.mockResolvedValueOnce(createErrorResponse(500));

            await expect(taskOps.addComment({
                table: 'incident',
                recordSysId: 'inc123',
                comment: 'Test'
            })).rejects.toThrow('Failed to add comments');
        });
    });

    describe('assignTask', () => {
        const USER_ID = 'a'.repeat(32);
        const GROUP_ID = 'b'.repeat(32);
        /** The lookups answer by table: who "admin" is, and which group "Service Desk" is. */
        const directory = (users: object[] = [{ sys_id: USER_ID, user_name: 'admin' }], groups: object[] = [{ sys_id: GROUP_ID, name: 'Service Desk' }]) => {
            mockRequestHandler.get.mockImplementation((async (request: { path: string }) =>
                createMockResponse(request.path.endsWith('/sys_user') ? users : request.path.endsWith('/sys_user_group') ? groups : [])) as never);
        };

        it('finds the user by user_name and sends the sys_id', async () => {
            // The platform stores whatever it is given in a reference field: a user_name that no user has was
            // saved as the assignee, and the call reported success. Seen on a real instance.
            directory();
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse({ sys_id: 'inc123', assigned_to: { link: 'x', value: USER_ID } }));
            const result = await taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignedTo: 'admin' });
            expect(result.sys_id).toBe('inc123');
            expect(JSON.stringify(mockRequestHandler.put.mock.calls[0])).toContain(`"assigned_to":"${USER_ID}"`);
            expect(JSON.stringify(mockRequestHandler.put.mock.calls[0])).not.toContain('"assigned_to":"admin"');
        });

        it('takes a sys_id as it is, and sets the user and the group together', async () => {
            directory();
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse({ sys_id: 'inc123', assigned_to: USER_ID, assignment_group: GROUP_ID }));
            await taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignedTo: USER_ID, assignmentGroup: 'Service Desk' });
            const body = JSON.stringify(mockRequestHandler.put.mock.calls[0]);
            expect(body).toContain(`"assigned_to":"${USER_ID}"`);
            expect(body).toContain(`"assignment_group":"${GROUP_ID}"`);
        });

        it('should throw error if table is empty', async () => {
            await expect(taskOps.assignTask({
                table: '',
                recordSysId: 'inc123',
                assignedTo: 'user-abc'
            })).rejects.toThrow('Table name is required');
        });

        it('should throw error if recordSysId is empty', async () => {
            await expect(taskOps.assignTask({
                table: 'incident',
                recordSysId: '',
                assignedTo: 'user-abc'
            })).rejects.toThrow('Record sys_id is required');
        });

        it('needs a user, a group, or both', async () => {
            await expect(taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignedTo: '' }))
                .rejects.toThrow('A user (assignedTo), a group (assignmentGroup), or both are required');
            expect(mockRequestHandler.put).not.toHaveBeenCalled();
        });

        it('assigns to a group alone, and does not touch assigned_to', async () => {
            directory();
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse({ sys_id: 'inc123', assigned_to: '', assignment_group: { link: 'x', value: GROUP_ID } }));
            await taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignmentGroup: 'Service Desk' });
            const body = JSON.stringify(mockRequestHandler.put.mock.calls[0]);
            expect(body).toContain(`"assignment_group":"${GROUP_ID}"`);
            expect(body).not.toContain('assigned_to');
        });

        it('refuses a user or a group the instance does not have, and writes nothing', async () => {
            directory([], []);
            await expect(taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignedTo: 'nosuchuser' }))
                .rejects.toThrow('No user has the sys_id or user_name "nosuchuser" (sys_user). Nothing was changed.');
            await expect(taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignmentGroup: 'No such group' }))
                .rejects.toThrow('No group has the sys_id or name "No such group" (sys_user_group). Nothing was changed.');
            expect(mockRequestHandler.put).not.toHaveBeenCalled();
        });

        /** An instance that ignores case, and answers in windows with the total. */
        const windows = (records: object[]) => {
            mockRequestHandler.get.mockImplementation((async (request: { query: Record<string, number> }) => {
                const { sysparm_limit: limit, sysparm_offset: offset = 0 } = request.query;
                return { ...createMockResponse(records.slice(offset, offset + limit)), headers: { 'x-total-count': String(records.length) } };
            }) as never);
        };
        const others = (count: number) => Array.from({ length: count }, (_unused, index) => ({ sys_id: `d${String(index).padStart(31, '0')}`, name: 'service desk' }));

        it('sees a second group of the same name after any number that differ only by case', async () => {
            windows([{ sys_id: GROUP_ID, name: 'Service Desk' }, ...others(150), { sys_id: 'e'.repeat(32), name: 'Service Desk' }]);
            await expect(taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignmentGroup: 'Service Desk' }))
                .rejects.toThrow(`2 groups have the name "Service Desk": ${GROUP_ID}, ${'e'.repeat(32)}.`);
            expect(mockRequestHandler.put).not.toHaveBeenCalled();
        });

        it('refuses, rather than guess, when 1000 records did not settle the name', async () => {
            windows([{ sys_id: GROUP_ID, name: 'Service Desk' }, ...others(1200)]);
            await expect(taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignmentGroup: 'Service Desk' })).rejects.toThrow('More than 1000 groups match the name "Service Desk"');
            expect(mockRequestHandler.put).not.toHaveBeenCalled();
        });

        it('takes a sys_id over names equal to it, wherever it comes, and lists only a few of many', async () => {
            const given = 'f'.repeat(32);
            const same = others(120).map(group => ({ ...group, name: given }));
            windows([...same, { sys_id: given, name: 'Network' }]);
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse({ sys_id: 'inc123', assignment_group: given }));
            await taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignmentGroup: given });
            expect(JSON.stringify(mockRequestHandler.put.mock.calls[0])).toContain(`"assignment_group":"${given}"`);
            windows(same);
            const error = await taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignmentGroup: given }).catch(e => e);
            expect(error.message).toContain('120 groups have the name');
            expect(error.message.match(/d0{20}/g)).toHaveLength(5);
        });

        it('refuses a name two groups share, and one the instance matched loosely', async () => {
            directory(undefined, [{ sys_id: GROUP_ID, name: 'Service Desk' }, { sys_id: 'c'.repeat(32), name: 'Service Desk' }]);
            await expect(taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignmentGroup: 'Service Desk' }))
                .rejects.toThrow(`2 groups have the name "Service Desk": ${GROUP_ID}, ${'c'.repeat(32)}. Pass the sys_id of the one meant.`);
            // An instance that ignored the query, or matched without regard to case, returns a row that is not the one asked for.
            directory([{ sys_id: USER_ID, user_name: 'Admin' }]);
            await expect(taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignedTo: 'admin' })).rejects.toThrow('No user has the sys_id or user_name "admin"');
            expect(mockRequestHandler.put).not.toHaveBeenCalled();
        });

        it('doubles a caret in the name, so that it cannot add a condition to the lookup', async () => {
            directory([]);
            await expect(taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignedTo: 'a^ORactive=true' })).rejects.toThrow('No user has');
            expect(JSON.stringify(mockRequestHandler.get.mock.calls[0])).toContain('user_name=a^^ORactive=true');
        });

        it('reports a record a rule on the instance changed on the way in', async () => {
            directory();
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse({ sys_id: 'inc123', assigned_to: '', assignment_group: '' }));
            await expect(taskOps.assignTask({ table: 'incident', recordSysId: 'inc123', assignedTo: 'admin' }))
                .rejects.toThrow(`The instance saved the record, but not as asked: assigned_to (sent ${USER_ID}, saved "")`);
        });

        it('should throw error on failed API call', async () => {
            directory([{ sys_id: USER_ID, user_name: 'user-abc' }]);
            mockRequestHandler.put.mockResolvedValueOnce(createErrorResponse(404));

            await expect(taskOps.assignTask({
                table: 'incident',
                recordSysId: 'inc123',
                assignedTo: 'user-abc'
            })).rejects.toThrow('Failed to assign');
        });
    });

    describe('resolveIncident', () => {
        it('should resolve incident with state 6', async () => {
            const mockRecord = { sys_id: 'inc123', state: '6', close_notes: 'Fixed' };
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse(mockRecord));

            const result = await taskOps.resolveIncident({
                sysId: 'inc123',
                resolutionNotes: 'Fixed the issue'
            });

            expect(result.sys_id).toBe('inc123');
            expect(mockRequestHandler.put).toHaveBeenCalledTimes(1);
        });

        it('should resolve incident with close code', async () => {
            const mockRecord = { sys_id: 'inc123', state: '6', close_code: 'Solved (Permanently)' };
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse(mockRecord));

            const result = await taskOps.resolveIncident({
                sysId: 'inc123',
                resolutionNotes: 'Fixed permanently',
                closeCode: 'Solved (Permanently)'
            });

            expect(result.sys_id).toBe('inc123');
        });

        it('should throw error if sysId is empty', async () => {
            await expect(taskOps.resolveIncident({
                sysId: '',
                resolutionNotes: 'Fixed'
            })).rejects.toThrow('Incident sys_id is required');
        });

        it('should throw error if resolutionNotes is empty', async () => {
            await expect(taskOps.resolveIncident({
                sysId: 'inc123',
                resolutionNotes: ''
            })).rejects.toThrow('Resolution notes are required');
        });

        it('should throw error on failed API call', async () => {
            mockRequestHandler.put.mockResolvedValueOnce(createErrorResponse(500));

            await expect(taskOps.resolveIncident({
                sysId: 'inc123',
                resolutionNotes: 'Fixed'
            })).rejects.toThrow('Failed to resolve incident');
        });
    });

    describe('closeIncident', () => {
        it('should close incident with state 7', async () => {
            const mockRecord = { sys_id: 'inc123', state: '7', close_notes: 'Closed' };
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse(mockRecord));

            const result = await taskOps.closeIncident({
                sysId: 'inc123',
                closeNotes: 'Issue resolved and verified'
            });

            expect(result.sys_id).toBe('inc123');
            expect(mockRequestHandler.put).toHaveBeenCalledTimes(1);
        });

        it('should close incident with close code', async () => {
            const mockRecord = { sys_id: 'inc123', state: '7', close_code: 'Solved (Work Around)' };
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse(mockRecord));

            const result = await taskOps.closeIncident({
                sysId: 'inc123',
                closeNotes: 'Workaround applied',
                closeCode: 'Solved (Work Around)'
            });

            expect(result.sys_id).toBe('inc123');
        });

        it('should throw error if sysId is empty', async () => {
            await expect(taskOps.closeIncident({
                sysId: '',
                closeNotes: 'Closed'
            })).rejects.toThrow('Incident sys_id is required');
        });

        it('should throw error if closeNotes is empty', async () => {
            await expect(taskOps.closeIncident({
                sysId: 'inc123',
                closeNotes: ''
            })).rejects.toThrow('Close notes are required');
        });

        it('should throw error on failed API call', async () => {
            mockRequestHandler.put.mockResolvedValueOnce(createErrorResponse(500));

            await expect(taskOps.closeIncident({
                sysId: 'inc123',
                closeNotes: 'Closed'
            })).rejects.toThrow('Failed to close incident');
        });
    });

    describe('approveChange', () => {
        it('should approve change request', async () => {
            const mockRecord = { sys_id: 'chg123', approval: 'approved' };
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse(mockRecord));

            const result = await taskOps.approveChange({
                sysId: 'chg123'
            });

            expect(result.sys_id).toBe('chg123');
            expect(mockRequestHandler.put).toHaveBeenCalledTimes(1);
        });

        it('should approve change request with comments', async () => {
            const mockRecord = { sys_id: 'chg123', approval: 'approved', comments: 'LGTM' };
            mockRequestHandler.put.mockResolvedValueOnce(createMockResponse(mockRecord));

            const result = await taskOps.approveChange({
                sysId: 'chg123',
                comments: 'LGTM'
            });

            expect(result.sys_id).toBe('chg123');
        });

        it('should throw error if sysId is empty', async () => {
            await expect(taskOps.approveChange({
                sysId: ''
            })).rejects.toThrow('Change request sys_id is required');
        });

        it('should throw error on failed API call', async () => {
            mockRequestHandler.put.mockResolvedValueOnce(createErrorResponse(403));

            await expect(taskOps.approveChange({
                sysId: 'chg123'
            })).rejects.toThrow('Failed to approve change request');
        });
    });

    describe('findByNumber', () => {
        it('should find a record by number', async () => {
            const mockRecord = { sys_id: 'inc123', number: 'INC0010001', state: '1' };
            mockRequestHandler.get.mockResolvedValueOnce(createMockListResponse([mockRecord]));

            const result = await taskOps.findByNumber('incident', 'INC0010001');

            expect(result).not.toBeNull();
            expect(result!.sys_id).toBe('inc123');
            expect(result!.number).toBe('INC0010001');
            expect(mockRequestHandler.get).toHaveBeenCalledTimes(1);
        });

        it('should return null when no record found', async () => {
            mockRequestHandler.get.mockResolvedValueOnce(createMockListResponse([]));

            const result = await taskOps.findByNumber('incident', 'INC9999999');

            expect(result).toBeNull();
        });

        it('should throw error if table is empty', async () => {
            await expect(taskOps.findByNumber('', 'INC0010001'))
                .rejects.toThrow('Table name is required');
        });

        it('should throw error if number is empty', async () => {
            await expect(taskOps.findByNumber('incident', ''))
                .rejects.toThrow('Task number is required');
        });

        it('should throw error on failed API call', async () => {
            mockRequestHandler.get.mockResolvedValueOnce(createErrorResponse(500));

            await expect(taskOps.findByNumber('incident', 'INC0010001'))
                .rejects.toThrow('Failed to query incident');
        });

        it('should return first result when multiple matches exist', async () => {
            const records = [
                { sys_id: 'first', number: 'INC0010001' },
                { sys_id: 'second', number: 'INC0010001' }
            ];
            mockRequestHandler.get.mockResolvedValueOnce(createMockListResponse(records));

            const result = await taskOps.findByNumber('incident', 'INC0010001');

            expect(result).not.toBeNull();
            expect(result!.sys_id).toBe('first');
        });

        it('should work with different table types', async () => {
            const mockRecord = { sys_id: 'chg123', number: 'CHG0010001' };
            mockRequestHandler.get.mockResolvedValueOnce(createMockListResponse([mockRecord]));

            const result = await taskOps.findByNumber('change_request', 'CHG0010001');

            expect(result).not.toBeNull();
            expect(result!.sys_id).toBe('chg123');
        });
    });
});
