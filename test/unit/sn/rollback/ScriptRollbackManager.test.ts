import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ScriptRollbackManager } from '../../../../src/sn/rollback/ScriptRollbackManager';
import type { ScriptRollbackOptions, ScriptRollbackPlan } from '../../../../src/sn/rollback/ScriptRollbackManager';
import { RollbackOutcomeUnknownError, isRollbackOutcomeUnknownError } from '../../../../src/exception/RollbackOutcomeUnknownError';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { ServiceNowRequest } from '../../../../src/comm/http/ServiceNowRequest';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { AggregateQuery } from '../../../../src/sn/aggregate/AggregateQuery';
import { isPolicyRefusal, refusalFor } from '../../../../src/policy/PolicyRefusal';

const RUN = '1'.repeat(32), CONTEXT = '2'.repeat(32), PROGRESS = '3'.repeat(32);
type Row = Record<string, string>;
let data: Record<string, Row[] | Error | (() => Row[])>;
let post: jest.SpiedFunction<ServiceNowRequest['post']>, group: jest.SpiedFunction<AggregateQuery['groupBy']>;
let manager: ScriptRollbackManager;
let clock: number;
const options = (extra: ScriptRollbackOptions = {}): ScriptRollbackOptions => ({ sleep: (ms) => { clock += ms; return Promise.resolve(); }, now: () => clock, ...extra });
const counted = (table: string, operation: string, count: string) => ({ groupby_fields: [{ field: 'target_class_name', value: table }, { field: 'operation', value: operation }], stats: { count } });
const answer = (xml: string) => post.mockResolvedValue({ status: 200, data: xml } as never);
const unknown = async (promise: Promise<unknown>): Promise<RollbackOutcomeUnknownError> => {
    const error = await promise.then(() => undefined, (e: unknown) => e);
    expect(isRollbackOutcomeUnknownError(error)).toBe(true);
    expect((error as Error).message).toMatch(/do not run it again/);
    return error as RollbackOutcomeUnknownError;
};

beforeEach(() => {
    SessionManager.resetInstance();
    clock = 0;
    let rolledBack = false;
    data = {
        sys_script_execution_history: [{ sys_id: RUN, script: 'gs.print(1)', executed_by: 'x', 'executed_by.user_name': 'admin', started: '2026-12-24 10:00:00', rollback_context: CONTEXT }],
        sys_rollback_context: () => [{ sys_id: CONTEXT, number: 'RBC1', state: rolledBack ? 'rolled_back' : 'recorded', type: 'scripts_bg' }],
        sys_user_has_role: [{ sys_id: 'x' }], sys_execution_tracker: [{ sys_id: PROGRESS, state: '2', message: '' }]
    };
    jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string) => {
        const value = data[table];
        if (value instanceof Error) return Promise.reject(value);
        return Promise.resolve({ status: 200, bodyObject: { result: typeof value === 'function' ? value() : value } });
    }) as never);
    group = jest.spyOn(AggregateQuery.prototype, 'groupBy').mockResolvedValue({ groups: [counted('incident', 'update', '2'), counted('incident', 'insert', '1')] } as never);
    post = jest.spyOn(ServiceNowRequest.prototype, 'post').mockImplementation((() => { rolledBack = true; return Promise.resolve({ status: 200, data: `<?xml version="1.0"?><xml answer="${PROGRESS}"/>` }); }) as never);
    manager = new ScriptRollbackManager(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());

describe('previewRollback', () => {
    it('groups the recorded operations and writes nothing', async () => {
        expect(await manager.previewRollback(RUN)).toEqual({
            executionId: RUN, started: '2026-12-24 10:00:00', executedBy: 'admin', script: 'gs.print(1)', rollbackContext: { sysId: CONTEXT, number: 'RBC1', state: 'recorded' },
            operations: [{ table: 'incident', operation: 'insert', count: 1 }, { table: 'incident', operation: 'update', count: 2 }], total: 3
        });
        expect(group).toHaveBeenCalledWith(expect.objectContaining({ table: 'sys_rollback_sequence', query: `context=${CONTEXT}` }));
        expect(post).not.toHaveBeenCalled();
    });
    const context = (extra: Row) => [{ sys_id: CONTEXT, number: 'RBC1', state: 'recorded', type: 'scripts_bg', ...extra }];
    it.each<[string, () => void, RegExp]>([
        ['no such run', () => { data['sys_script_execution_history'] = []; }, /No script execution/],
        ['another run', () => { data['sys_script_execution_history'] = [{ sys_id: CONTEXT }]; }, /No script execution/],
        ['no context', () => { data['sys_script_execution_history'] = [{ sys_id: RUN, rollback_context: '' }]; }, /no rollback context/],
        ['another type', () => { data['sys_rollback_context'] = context({ type: 'delete_recovery' }); }, /of type "delete_recovery"/],
        ['already rolled back', () => { data['sys_rollback_context'] = context({ state: 'rolled_back' }); }, /already rolled back/],
        ['still recording', () => { data['sys_rollback_context'] = context({ state: 'recording' }); }, /in state "recording"/],
        ['no operations', () => { group.mockResolvedValue({ groups: [] } as never); }, /recorded no operations/],
        ['an unreadable group', () => { group.mockResolvedValue({ groups: [counted('', 'insert', '1')] } as never); }, /could not be read completely/],
        ['an unreadable count', () => { group.mockResolvedValue({ groups: [counted('incident', 'insert', 'x')] } as never); }, /could not be read completely/]
    ])('refuses %s', async (_name, arrange, message) => {
        arrange();
        await expect(manager.previewRollback(RUN)).rejects.toThrow(message);
    });
    it('refuses a malformed id before any request', async () => {
        await expect(manager.previewRollback(`${RUN}^ORactive=true`)).rejects.toThrow(/32-character/);
        expect(TableAPIRequest.prototype.get).not.toHaveBeenCalled();
    });
});

describe('runRollback', () => {
    let plan: ScriptRollbackPlan;
    beforeEach(async () => { plan = await manager.previewRollback(RUN); });

    it('starts the worker once and reports success only from the context read back', async () => {
        expect(await manager.runRollback(plan, options())).toMatchObject({ progressId: PROGRESS, rolledBack: true, rollbackContext: { state: 'rolled_back' }, total: 3 });
        expect(post).toHaveBeenCalledTimes(1);
        expect(post.mock.calls[0][0]).toMatchObject({ path: '/xmlhttp.do', fields: { sysparm_processor: 'AJAXRollbackWorker', sysparm_name: 'start', sysparm_ajax_processor_context_id: CONTEXT } });
    });
    it('refuses without admin, and when the operations changed since the plan, before starting anything', async () => {
        data['sys_user_has_role'] = [];
        await expect(manager.runRollback(plan, options())).rejects.toThrow(/needs the admin role/);
        data['sys_user_has_role'] = [{ sys_id: 'x' }];
        group.mockResolvedValue({ groups: [counted('incident', 'insert', '9')] } as never);
        await expect(manager.runRollback(plan, options())).rejects.toThrow(/differ from the plan/);
        expect(post).not.toHaveBeenCalled();
    });
    it('waits for a tracker that cannot be read yet, then for the worker', async () => {
        const states: Row[][] = [[], [{ sys_id: PROGRESS, state: '0' }], [{ sys_id: PROGRESS, state: '1' }], [{ sys_id: PROGRESS, state: '2' }]];
        data['sys_execution_tracker'] = () => states.shift()!;
        expect((await manager.runRollback(plan, options())).rolledBack).toBe(true);
        expect(clock).toBe(6000);
    });
    it('every failure after the start is an unknown outcome that names what to check', async () => {
        data['sys_execution_tracker'] = [{ sys_id: PROGRESS, state: '3', message: 'broke' }];
        expect(await unknown(manager.runRollback(plan, options()))).toMatchObject({ progressId: PROGRESS, checkTable: 'sys_rollback_context', checkSysId: CONTEXT, message: expect.stringContaining('broke') });
    });
    it.each<[string, () => void, RegExp]>([
        ['a lost answer', () => { post.mockRejectedValue(new Error('reset')); }, /no usable answer/],
        ['an answer without an id', () => { answer('<xml answer=""/>'); }, /did not name/],
        ['an unreadable tracker', () => { data['sys_execution_tracker'] = new Error('403'); }, /progress could not be read/],
        ['an unknown state', () => { data['sys_execution_tracker'] = [{ state: '9' }]; }, /unknown state/],
        ['a worker that never ends', () => { data['sys_execution_tracker'] = [{ state: '1' }]; }, /the worker carries on/]
    ])('%s', async (_name, arrange, message) => {
        arrange();
        expect((await unknown(manager.runRollback(plan, options({ timeoutMs: 5000 })))).message).toMatch(message);
        expect(post).toHaveBeenCalledTimes(1);
    });
    it('a successful worker whose context is not rolled back is not success', async () => {
        answer(`<xml answer="${PROGRESS}"/>`);
        expect((await unknown(manager.runRollback(plan, options()))).message).toContain('in state "recorded"');
    });
    it('a policy refusal is passed on: nothing was started', async () => {
        post.mockRejectedValue(refusalFor('write', 'test'));
        expect(isPolicyRefusal(await manager.runRollback(plan, options()).catch((e: unknown) => e))).toBe(true);
    });
    it('an abort while following does not claim the rollback stopped', async () => {
        await expect(manager.runRollback(plan, options({ signal: AbortSignal.abort() }))).rejects.toThrow(/Nothing was changed/);
        expect(post).not.toHaveBeenCalled();
        data['sys_execution_tracker'] = [{ state: '1' }];
        const controller = new AbortController();
        const error = await unknown(manager.runRollback(plan, options({ signal: controller.signal, sleep: () => { controller.abort(); return Promise.resolve(); } })));
        expect(error.message).toContain('the worker carries on');
    });
});
