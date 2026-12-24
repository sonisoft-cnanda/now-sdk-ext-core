import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { FixScriptRunner } from '../../../../src/sn/script/FixScriptRunner';
import { BackgroundScriptExecutor } from '../../../../src/sn/BackgroundScriptExecutor';
import { ScriptScopeError } from '../../../../src/exception/ScriptScopeError';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';

const ID = 'a'.repeat(32), SCOPE = 'b'.repeat(32), RUN = 'c'.repeat(32);
const row = (extra: object = {}) => ({ sys_id: ID, name: 'Backfill', script: 'gs.print(1);', sys_scope: SCOPE, record_for_rollback: 'true', unloadable: 'false', sys_updated_on: '2026-12-01 00:00:00', ...extra });
let get: jest.SpiedFunction<TableAPIRequest['get']>, execute: jest.SpiedFunction<BackgroundScriptExecutor['executeScript']>;
const instance = new ServiceNowInstance({ alias: 'unit-test' });
const runner = new FixScriptRunner(instance);
const rows = (...result: object[]) => get.mockResolvedValue({ status: 200, bodyObject: { result } } as never);

beforeEach(() => {
    get = jest.spyOn(TableAPIRequest.prototype, 'get');
    execute = jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript')
        .mockResolvedValue({ consoleResult: ['1'], executionHistoryId: RUN, platformError: null, cancelledByPlatform: false } as never);
    rows(row());
});
afterEach(() => jest.restoreAllMocks());

describe('FixScriptRunner', () => {
    it('plans by sys_id or exact name without running it; an empty scope is global', async () => {
        expect(await runner.plan(ID)).toMatchObject({ sysId: ID, scope: SCOPE, recordForRollback: true, unloadable: false });
        expect(get.mock.calls[0][1]).toMatchObject({ sysparm_query: `sys_id=${ID}` });
        rows(row({ sys_scope: '', record_for_rollback: 'false' }));
        expect(await runner.plan('Backfill')).toMatchObject({ scope: 'global', recordForRollback: false });
        expect(get.mock.calls[1][1]).toMatchObject({ sysparm_query: 'name=Backfill' });
        expect(execute).not.toHaveBeenCalled();
    });
    it.each([[[], /No fix script/], [[row(), row({ sys_id: SCOPE })], /More than one.*a{32}, b{32}/], [[row({ script: ' \n' })], /no script to run/]])('refuses %#', async (result, message) => {
        rows(...result as object[]);
        await expect(runner.plan('Backfill')).rejects.toThrow(message as RegExp);
    });
    it.each(['', 'a^ORname=b', 'a=b', 'javascript:gs.log(1)', 'a\nb'])('refuses the name %j before any request', async name => {
        await expect(runner.plan(name)).rejects.toThrow(/exact name/);
        expect(get).not.toHaveBeenCalled();
    });
    it('runs the stored script unchanged, in its scope, with its rollback flag and a default timeout', async () => {
        const plan = await runner.plan(ID);
        expect(await runner.run(plan)).toMatchObject({ output: ['1'], executionHistoryId: RUN, platformError: null, warnings: [] });
        expect(execute).toHaveBeenCalledWith('gs.print(1);', SCOPE, instance, { recordForRollback: true, quotaManagedTransaction: true, timeoutMs: 240000, signal: undefined });
        expect((await runner.run(plan, { timeoutMs: 300001 })).warnings).toHaveLength(1);
    });
    it('passes a scope error on unchanged', async () => {
        const error = new ScriptScopeError({ scope: SCOPE, reason: 'NOT_A_DEVELOPED_APP', problem: 'p', remediation: 'r' });
        execute.mockRejectedValue(error);
        await expect(runner.run(await runner.plan(ID))).rejects.toBe(error);
    });
});
