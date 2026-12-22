/**
 * Unit tests for FlowRemover (NSE-132): delete a flow by exact sys_id with an owned-row inventory,
 * refusal of active flows and other editors' sessions, scope_refused on 403, snapshot cleanup.
 * The request handler is mocked; fixtures are trimmed from the Phase 0 spike's wire.jsonl
 * (cleanup and finish steps: DELETE 204 with a null body, read-back `{"result":[]}`).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { FlowRemover, FlowDeleteError, FLOW_INVENTORY_TABLES } from '../../../../src/sn/flow/FlowRemover';
import { FlowSafeEdit } from '../../../../src/sn/flow/FlowSafeEdit';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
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
const SNAPSHOT_ID = '8b8b371993d51b10aacd7bfdfaba1098';
const UPDATE_SET_ID = '7e5bfb1593d51b10aacd7bfdfaba1091';
const APP_SCOPE = '0f6ab33d93c51b10aacd7bfdfaba10aa';

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function httpError(status: number, body = '{"error":{"message":"x"}}'): Error {
    return new Error(`Error during request. Status: ${status} Body: ${body}`);
}

/** A sys_hub_flow row as sysparm_display_value=all returns it. */
function flowRow(active: boolean, scope = 'global', scopeName = 'Global'): Record<string, unknown> {
    return {
        sys_id: { value: FLOW_ID, display_value: FLOW_ID },
        name: { value: FLOW_NAME, display_value: FLOW_NAME },
        status: { value: active ? 'published' : 'draft', display_value: active ? 'Published' : 'Draft' },
        active: { value: String(active), display_value: String(active) },
        sys_scope: { value: scope, display_value: scopeName }
    };
}

const ALL_TABLES = Object.values(FLOW_INVENTORY_TABLES).map(entry => entry.table);

interface Routes {
    /** Rows for the pre-delete read (display_value=all). */
    flow?: unknown[];
    /** Rows for the read-back after the delete. */
    afterDelete?: unknown[];
    /** Successive snapshot reads; the last one repeats. */
    snapshots?: unknown[][];
    /** Count per table before the delete; a missing table fails (null). */
    before?: Record<string, string>;
    /** Count per table after the delete; a missing table fails (null). */
    after?: Record<string, string>;
}

describe('FlowRemover', () => {
    let remover: FlowRemover;
    let handler: MockRequestHandler;
    let readStatus: jest.SpiedFunction<FlowSafeEdit['readStatus']>;
    let releaseOwn: jest.SpiedFunction<FlowSafeEdit['releaseOwn']>;
    let getWorkingSet: jest.SpiedFunction<WorkingSetManager['getWorkingSet']>;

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
        readStatus = jest.spyOn(FlowSafeEdit.prototype, 'readStatus').mockResolvedValue({ canUserEdit: false, currentEditor: null });
        releaseOwn = jest.spyOn(FlowSafeEdit.prototype, 'releaseOwn').mockResolvedValue({
            released: true,
            before: { canUserEdit: true, currentEditor: null },
            after: { canUserEdit: false, currentEditor: null }
        });
        getWorkingSet = jest.spyOn(WorkingSetManager.prototype, 'getWorkingSet')
            .mockResolvedValue({ application: 'global', updateSet: UPDATE_SET_ID });
        const instance = {
            getAlias: jest.fn().mockReturnValue('test-instance'),
            getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
        } as unknown as ServiceNowInstance;
        remover = new FlowRemover(instance);
    });

    /** Route GETs: the flow reads (before/after the DELETE), snapshot reads, and stats counts. */
    function route(routes: Routes): void {
        const zero = Object.fromEntries(ALL_TABLES.map(table => [table, '0']));
        const before = routes.before ?? zero;
        const after = routes.after ?? zero;
        const snapshotReads = routes.snapshots ?? [[]];
        let snapshotRead = 0;
        handler.get.mockImplementation(async (request: HTTPRequest) => {
            const deleted = handler.delete.mock.calls.some(call => call[0].path === `/api/now/table/sys_hub_flow/${FLOW_ID}`);
            if (request.path === '/api/now/table/sys_hub_flow') {
                return reply({ result: deleted ? (routes.afterDelete ?? []) : (routes.flow ?? [flowRow(false)]) });
            }
            if (request.path === '/api/now/table/sys_hub_flow_snapshot') {
                const rows = snapshotReads[Math.min(snapshotRead, snapshotReads.length - 1)];
                snapshotRead++;
                return reply({ result: rows });
            }
            const stats = /^\/api\/now\/stats\/(\w+)$/.exec(request.path);
            if (stats) {
                const counts = deleted ? after : before;
                if (counts[stats[1]] === undefined) throw httpError(500);
                return reply({ result: { stats: { count: counts[stats[1]] } } });
            }
            throw new Error(`unexpected GET ${request.path}`);
        });
    }

    function deletePaths(): string[] {
        return handler.delete.mock.calls.map(call => call[0].path);
    }

    async function codeOf(promise: Promise<unknown>): Promise<string> {
        try {
            await promise;
        } catch (error) {
            expect(error).toBeInstanceOf(FlowDeleteError);
            return (error as FlowDeleteError).code;
        }
        throw new Error('expected a FlowDeleteError');
    }

    it('rejects a name', async () => {
        expect(await codeOf(remover.delete({ flowSysId: FLOW_NAME }))).toBe('invalid_input');
        expect(await codeOf(remover.delete({ flowSysId: 'A96B7FD593D51B10AACD7BFDFABA1062' }))).toBe('invalid_input');
        expect(await codeOf(remover.delete({ flowSysId: 'a96b7fd5^ORsys_id!=x' }))).toBe('invalid_input');
        await expect(remover.countOwned('not-an-id')).rejects.toThrow(/32-character/);
        expect(handler.get).not.toHaveBeenCalled();
        expect(handler.delete).not.toHaveBeenCalled();
    });

    it('flow not found is flow_not_found and nothing is deleted', async () => {
        route({ flow: [] });
        expect(await codeOf(remover.delete({ flowSysId: FLOW_ID }))).toBe('flow_not_found');
        expect(handler.delete).not.toHaveBeenCalled();
    });

    it('active flow is refused without allowActive', async () => {
        route({ flow: [flowRow(true)] });
        expect(await codeOf(remover.delete({ flowSysId: FLOW_ID }))).toBe('flow_active');
        expect(handler.delete).not.toHaveBeenCalled();
        expect(readStatus).not.toHaveBeenCalled();
    });

    it('active flow is deleted with allowActive', async () => {
        route({ flow: [flowRow(true)] });
        const result = await remover.delete({ flowSysId: FLOW_ID, allowActive: true });
        expect(result.success).toBe(true);
        expect(result.flow).toEqual({ sysId: FLOW_ID, name: FLOW_NAME, active: true, status: 'published', scope: 'global', scopeName: 'Global' });
        expect(deletePaths()).toEqual([`/api/now/table/sys_hub_flow/${FLOW_ID}`]);
    });

    it("another editor's session is refused", async () => {
        route({});
        readStatus.mockResolvedValue({ canUserEdit: false, currentEditor: 'abel.tuter' });
        const error = await remover.delete({ flowSysId: FLOW_ID }).catch((e: unknown) => e) as FlowDeleteError;
        expect(error.code).toBe('session_exists');
        expect(error.detail.currentEditor).toBe('abel.tuter');
        expect(error.message).toMatch(/abel\.tuter/);
        expect(releaseOwn).not.toHaveBeenCalled();
        expect(handler.delete).not.toHaveBeenCalled();
    });

    it('releases the caller\'s own edit session before the delete', async () => {
        route({});
        readStatus.mockResolvedValue({ canUserEdit: true, currentEditor: null });
        const result = await remover.delete({ flowSysId: FLOW_ID });
        expect(releaseOwn).toHaveBeenCalledWith(FLOW_ID);
        expect(result.releasedOwnEditSession).toBe(true);
        expect(releaseOwn.mock.invocationCallOrder[0]).toBeLessThan(handler.delete.mock.invocationCallOrder[0]);
    });

    it('a failed release of the own session stops before the delete', async () => {
        route({});
        readStatus.mockResolvedValue({ canUserEdit: true, currentEditor: null });
        releaseOwn.mockRejectedValue(new Error('release not acknowledged'));
        expect(await codeOf(remover.delete({ flowSysId: FLOW_ID }))).toBe('release_failed');
        expect(handler.delete).not.toHaveBeenCalled();
    });

    it('an unreadable edit status is refused', async () => {
        route({});
        readStatus.mockRejectedValue(new Error('graphql down'));
        expect(await codeOf(remover.delete({ flowSysId: FLOW_ID }))).toBe('read_failed');
        expect(handler.delete).not.toHaveBeenCalled();
    });

    it('deletes, reads back, and reports the current update set (spike wire)', async () => {
        handler.delete.mockResolvedValue(reply(null, 204));
        route({});
        const result = await remover.delete({ flowSysId: FLOW_ID });
        expect(result).toMatchObject({ success: true, orphaned: false, releasedOwnEditSession: false, updateSetSysId: UPDATE_SET_ID, warnings: [] });
        expect(result.httpStatus).toBeUndefined();
        const del = handler.delete.mock.calls[0][0];
        expect(del.path).toBe(`/api/now/table/sys_hub_flow/${FLOW_ID}`);
        expect(del.query).toBeNull();
        const flowReads = handler.get.mock.calls.filter(call => call[0].path === '/api/now/table/sys_hub_flow').map(call => call[0].query);
        expect(flowReads[0]).toMatchObject({ sysparm_query: `sys_id=${FLOW_ID}`, sysparm_display_value: 'all',
            sysparm_fields: 'sys_id,name,status,active,sys_scope', sysparm_limit: '1' });
        expect(flowReads[1]).toMatchObject({ sysparm_query: `sys_id=${FLOW_ID}`, sysparm_fields: 'sys_id', sysparm_limit: '1' });
        expect(getWorkingSet).toHaveBeenCalledTimes(1);
    });

    it('403 is scope_refused and no success is reported', async () => {
        handler.delete.mockRejectedValue(httpError(403, '{"error":{"message":"Operation Failed"}}'));
        route({ flow: [flowRow(false, APP_SCOPE, 'Flow Demo App')], afterDelete: [{ sys_id: FLOW_ID }] });
        const error = await remover.delete({ flowSysId: FLOW_ID }).catch((e: unknown) => e) as FlowDeleteError;
        expect(error).toBeInstanceOf(FlowDeleteError);
        expect(error.code).toBe('scope_refused');
        expect(error.detail).toMatchObject({ scope: APP_SCOPE, scopeName: 'Flow Demo App', httpStatus: 403 });
        expect(error.message).toMatch(/Flow Demo App/);
        expect(error.message).toMatch(/Nothing was deleted/);
        expect(error.message).not.toMatch(/Operation Failed/);
        // No snapshot cleanup after a refused delete.
        expect(deletePaths()).toEqual([`/api/now/table/sys_hub_flow/${FLOW_ID}`]);
    });

    it('row present after delete is still_present', async () => {
        handler.delete.mockResolvedValue(reply(null, 204));
        route({ afterDelete: [{ sys_id: FLOW_ID }] });
        const error = await remover.delete({ flowSysId: FLOW_ID }).catch((e: unknown) => e) as FlowDeleteError;
        expect(error.code).toBe('still_present');
        expect(error.message).toMatch(/nothing is reported as removed/);
        expect(error.detail.owned?.versions).toBe(0);
    });

    it('another delete error with the row present is delete_failed', async () => {
        handler.delete.mockRejectedValue(httpError(500));
        route({ afterDelete: [{ sys_id: FLOW_ID }] });
        expect(await codeOf(remover.delete({ flowSysId: FLOW_ID }))).toBe('delete_failed');
    });

    it('a failed read-back is unconfirmed', async () => {
        handler.delete.mockResolvedValue(reply(null, 204));
        route({});
        const routed = handler.get.getMockImplementation();
        handler.get.mockImplementation(async (request: HTTPRequest) => {
            if (request.path === '/api/now/table/sys_hub_flow' && handler.delete.mock.calls.length > 0) throw httpError(500);
            return routed(request);
        });
        expect(await codeOf(remover.delete({ flowSysId: FLOW_ID }))).toBe('unconfirmed');
    });

    it('a delete error with the row absent is success with a warning', async () => {
        handler.delete.mockRejectedValue(httpError(404));
        route({});
        const result = await remover.delete({ flowSysId: FLOW_ID });
        expect(result).toMatchObject({ success: true, httpStatus: 404 });
        expect(result.warnings.join(' ')).toMatch(/absent on read-back/);
    });

    it('owned and remaining counts are reported, null when a count fails', async () => {
        handler.delete.mockResolvedValue(reply(null, 204));
        const before = { sys_hub_flow_version: '2', sys_hub_trigger_instance_v2: '1', sys_hub_action_instance_v2: '1',
            sys_hub_flow_logic_instance_v2: '0', sys_hub_flow_stage: '0', sys_hub_flow_snapshot: '1' };
        const after = { sys_hub_flow_version: '0', sys_hub_trigger_instance_v2: '0', sys_hub_action_instance_v2: '0',
            sys_hub_flow_logic_instance_v2: '0', sys_hub_flow_stage: '0', sys_hub_flow_variable: '0', sys_hub_flow_snapshot: '0' };
        route({ before, after, snapshots: [[{ sys_id: SNAPSHOT_ID }], []] });
        handler.delete.mockResolvedValue(reply(null, 204));
        const result = await remover.delete({ flowSysId: FLOW_ID });
        expect(result.owned).toEqual({ versions: 2, triggerInstances: 1, actionInstances: 1, logicInstances: 0, stages: 0,
            variables: null, snapshots: 1 });
        expect(result.remaining).toEqual({ versions: 0, triggerInstances: 0, actionInstances: 0, logicInstances: 0, stages: 0,
            variables: 0, snapshots: 0 });
        expect(result.orphaned).toBe(false);
        expect(result.warnings.join(' ')).toMatch(/sys_hub_flow_variable could not be counted before/);
        const variableCount = handler.get.mock.calls.find(call => call[0].path === '/api/now/stats/sys_hub_flow_variable');
        expect(variableCount?.[0].query).toMatchObject({ sysparm_count: 'true', sysparm_query: `model=${FLOW_ID}` });
        const snapshotCount = handler.get.mock.calls.find(call => call[0].path === '/api/now/stats/sys_hub_flow_snapshot');
        expect(snapshotCount?.[0].query).toMatchObject({ sysparm_query: `parent_flow=${FLOW_ID}` });
        const triggerCount = handler.get.mock.calls.find(call => call[0].path === '/api/now/stats/sys_hub_trigger_instance_v2');
        expect(triggerCount?.[0].query).toMatchObject({ sysparm_query: `flow=${FLOW_ID}` });
    });

    it('orphaned is true when any remaining count is above zero', async () => {
        handler.delete.mockResolvedValue(reply(null, 204));
        const after = Object.fromEntries(ALL_TABLES.map(table => [table, table === 'sys_hub_flow_stage' ? '3' : '0']));
        route({ after });
        const result = await remover.delete({ flowSysId: FLOW_ID });
        expect(result.orphaned).toBe(true);
        expect(result.remaining.stages).toBe(3);
        expect(result.warnings.join(' ')).toMatch(/3 sys_hub_flow_stage/);
    });

    it('orphaned stays false when the only problem is an unreadable count', async () => {
        handler.delete.mockResolvedValue(reply(null, 204));
        const after = Object.fromEntries(ALL_TABLES.filter(table => table !== 'sys_hub_flow_version').map(table => [table, '0']));
        route({ after });
        const result = await remover.delete({ flowSysId: FLOW_ID });
        expect(result.remaining.versions).toBeNull();
        expect(result.orphaned).toBe(false);
        expect(result.warnings.join(' ')).toMatch(/could not be counted after/);
    });

    it('deletes leftover snapshot rows by sys_id after the flow and verifies them gone', async () => {
        handler.delete.mockResolvedValue(reply(null, 204));
        route({ snapshots: [[{ sys_id: SNAPSHOT_ID }], []] });
        const result = await remover.delete({ flowSysId: FLOW_ID, allowActive: true });
        expect(deletePaths()).toEqual([
            `/api/now/table/sys_hub_flow/${FLOW_ID}`,
            `/api/now/table/sys_hub_flow_snapshot/${SNAPSHOT_ID}`
        ]);
        expect(result.snapshots).toEqual({ attempted: true, found: [SNAPSHOT_ID], deleted: [SNAPSHOT_ID], failed: [], remaining: [] });
        const snapshotReads = handler.get.mock.calls.filter(call => call[0].path === '/api/now/table/sys_hub_flow_snapshot');
        expect(snapshotReads).toHaveLength(2);
        expect(snapshotReads[0][0].query).toMatchObject({ sysparm_query: `parent_flow=${FLOW_ID}` });
    });

    it('a snapshot that survives is a warning, not a failure', async () => {
        handler.delete.mockImplementation(async (request: HTTPRequest) => {
            if (request.path.includes('sys_hub_flow_snapshot')) throw httpError(403);
            return reply(null, 204);
        });
        route({ snapshots: [[{ sys_id: SNAPSHOT_ID }]] });
        const result = await remover.delete({ flowSysId: FLOW_ID });
        expect(result.success).toBe(true);
        expect(result.snapshots.failed).toEqual([{ sysId: SNAPSHOT_ID, error: 'Error during request. Status: 403' }]);
        expect(result.snapshots.remaining).toEqual([SNAPSHOT_ID]);
        expect(result.warnings.join(' ')).toMatch(/still name the deleted flow/);
    });

    it('removeSnapshots false leaves snapshot rows alone', async () => {
        handler.delete.mockResolvedValue(reply(null, 204));
        route({ snapshots: [[{ sys_id: SNAPSHOT_ID }]] });
        const result = await remover.delete({ flowSysId: FLOW_ID, removeSnapshots: false });
        expect(result.snapshots.attempted).toBe(false);
        expect(deletePaths()).toEqual([`/api/now/table/sys_hub_flow/${FLOW_ID}`]);
        expect(handler.get.mock.calls.some(call => call[0].path === '/api/now/table/sys_hub_flow_snapshot')).toBe(false);
    });

    it('an unreadable update set is null with a warning', async () => {
        handler.delete.mockResolvedValue(reply(null, 204));
        route({});
        getWorkingSet.mockRejectedValue(new Error('preference read failed'));
        const result = await remover.delete({ flowSysId: FLOW_ID });
        expect(result.updateSetSysId).toBeNull();
        expect(result.warnings.join(' ')).toMatch(/update set could not be read/);
    });

    describe('policy refusals are rethrown unchanged', () => {
        const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'read-only' });

        it('from the flow DELETE', async () => {
            route({});
            handler.delete.mockRejectedValue(refusal);
            await expect(remover.delete({ flowSysId: FLOW_ID })).rejects.toBe(refusal);
        });

        it('from the snapshot DELETE', async () => {
            route({ snapshots: [[{ sys_id: SNAPSHOT_ID }]] });
            handler.delete.mockImplementation(async (request: HTTPRequest) => {
                if (request.path.includes('sys_hub_flow_snapshot')) throw refusal;
                return reply(null, 204);
            });
            await expect(remover.delete({ flowSysId: FLOW_ID })).rejects.toBe(refusal);
        });

        it('from releaseOwn, readStatus, getWorkingSet and the counts', async () => {
            route({});
            readStatus.mockResolvedValue({ canUserEdit: true, currentEditor: null });
            releaseOwn.mockRejectedValueOnce(refusal);
            await expect(remover.delete({ flowSysId: FLOW_ID })).rejects.toBe(refusal);

            readStatus.mockRejectedValueOnce(refusal);
            await expect(remover.delete({ flowSysId: FLOW_ID })).rejects.toBe(refusal);

            readStatus.mockResolvedValue({ canUserEdit: false, currentEditor: null });
            getWorkingSet.mockRejectedValueOnce(refusal);
            await expect(remover.delete({ flowSysId: FLOW_ID })).rejects.toBe(refusal);

            handler.get.mockRejectedValue(refusal);
            await expect(remover.countOwned(FLOW_ID)).rejects.toBe(refusal);
            await expect(remover.delete({ flowSysId: FLOW_ID })).rejects.toBe(refusal);
            expect(handler.delete).not.toHaveBeenCalled();
        });
    });
});
