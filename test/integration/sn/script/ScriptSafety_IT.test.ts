/**
 * Live test of background script rollback recording and cancelling (NSE-145 to NSE-148).
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { BackgroundScriptExecutor } from '../../../../src/sn/BackgroundScriptExecutor';
import { ClusterTransactionManager } from '../../../../src/sn/transaction/ClusterTransactionManager';
import { ScriptRollbackManager } from '../../../../src/sn/rollback/ScriptRollbackManager';
import { FixScriptRunner } from '../../../../src/sn/script/FixScriptRunner';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { isScriptStoppedError } from '../../../../src/exception/ScriptStoppedError';
import type { ScriptStoppedError } from '../../../../src/exception/ScriptStoppedError';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`ScriptSafety_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('background script safety (live)', () => {
    const name = `nexit.script.probe.${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, executor: BackgroundScriptExecutor;
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 20, sysparm_exclude_reference_link: 'true' })).bodyObject.result;
    const insert = (key: string): string => `var gr = new GlideRecord('cmn_location'); gr.initialize(); gr.setValue('name', '${key}'); gs.print('made ' + gr.insert());`;

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        executor = new BackgroundScriptExecutor(live.instance, 'global');
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        for (const { sys_id } of await read('cmn_location', `nameSTARTSWITH${name}`, 'sys_id')) await table.delete('cmn_location', sys_id);
        expect(await read('cmn_location', `nameSTARTSWITH${name}`, 'sys_id')).toEqual([]);
    }, 120000);

    it('returns the execution history id, and records a rollback context only when asked', async () => {
        const recorded = await executor.executeScript(insert(`${name}.a`), 'global', live.instance, { recordForRollback: true });
        // The page of a recorded run is laid out differently; the output must survive it.
        expect(recorded.consoleResult.join()).toMatch(/made [0-9a-f]{32}/);
        expect(recorded).toMatchObject({ rollbackRequested: true, platformError: null, cancelledByPlatform: false });
        const [row] = await read('sys_script_execution_history', `sys_id=${recorded.executionHistoryId}`, 'sys_id,script,rollback_context');
        expect(row.script).toContain(`${name}.a`);
        expect(row.rollback_context).toMatch(/^[0-9a-f]{32}$/);
        const plain = await executor.executeScript(insert(`${name}.b`));
        const [other] = await read('sys_script_execution_history', `sys_id=${plain.executionHistoryId}`, 'sys_id,rollback_context');
        expect(other?.rollback_context ?? '').toBe('');
    }, 120000);

    it('returns the output as plain lines', async () => {
        const { output } = await executor.executeScript(`gs.print('one'); gs.print('two <b>&"q" &lt;'); gs.info('three\\nfour'); gs.print('  indented');`);
        expect(output.map(line => line.replace(/^\*\*\* Script: /, ''))).toEqual(['one', 'two <b>&"q" &lt;', 'three', 'four', '  indented']);
    }, 60000);

    it('reports a script that throws and one that does not compile', async () => {
        const thrown = await executor.executeScript('nexNotDefined();');
        const broken = await executor.executeScript('var a = ;');
        console.log('platform errors', thrown.platformError, '|', broken.platformError, '|', JSON.stringify(broken.consoleResult));
        expect(thrown.platformError).not.toBeNull();
        expect(broken.platformError).not.toBeNull();
        expect((await executor.executeScript("gs.print('Script execution error: only printed')")).platformError).toBeNull();
    }, 120000);

    it('cancels a script that outlives its timeout, and it is gone', async () => {
        const started = Date.now();
        const error = await executor.executeScript("gs.sleep(60000); gs.print('nex-should-not-print');", 'global', live.instance, { timeoutMs: 5000 }).then(() => undefined, (e: unknown) => e);
        console.log('stopped', Date.now() - started, 'ms', String(error), JSON.stringify((error as ScriptStoppedError)?.cancel));
        expect(isScriptStoppedError(error)).toBe(true);
        expect((error as ScriptStoppedError).cancel.status).toBe('cancelled');
        expect(Date.now() - started).toBeLessThan(30000);
        const running = (await new ClusterTransactionManager(live.instance).getTransactions()).filter(tx => JSON.stringify(tx).includes('sys.scripts'));
        expect(running).toEqual([]);
    }, 180000);

    it('previews and rolls back an insert, an update and a delete, and refuses a second time', async () => {
        const row = async (key: string): Promise<Row | undefined> => (await read('cmn_location', `name=${name}.${key}`, 'sys_id,street'))[0];
        await executor.executeScript(`['kept', 'gone'].forEach(function (k) { var gr = new GlideRecord('cmn_location'); gr.initialize(); gr.setValue('name', '${name}.' + k); gr.setValue('street', 'before'); gr.insert(); });`);
        const [kept, gone] = [await row('kept'), await row('gone')];
        const run = await executor.executeScript(`${insert(`${name}.made`)}
            var up = new GlideRecord('cmn_location'); up.get('${kept!.sys_id}'); up.setValue('street', 'after'); up.update();
            var del = new GlideRecord('cmn_location'); del.get('${gone!.sys_id}'); del.deleteRecord();`, 'global', live.instance, { recordForRollback: true });
        expect([await row('made') !== undefined, (await row('kept'))?.street, await row('gone')]).toEqual([true, 'after', undefined]);

        const manager = new ScriptRollbackManager(live.instance);
        const plan = await manager.previewRollback(run.executionHistoryId!);
        console.log('plan', JSON.stringify({ ...plan, script: undefined }));
        expect(plan.operations.filter(({ table: t }) => t === 'cmn_location').map(({ operation }) => operation).sort()).toEqual(['delete', 'insert', 'update']);
        expect(plan.executedBy).toBe('admin');
        expect((await row('kept'))?.street).toBe('after');

        const result = await manager.runRollback(plan);
        console.log('rolled back', result.progressId, result.rollbackContext.state);
        expect(result.rolledBack).toBe(true);
        expect(await row('made')).toBeUndefined();
        expect((await row('kept'))?.street).toBe('before');
        expect((await row('gone'))?.sys_id).toBe(gone!.sys_id);
        await expect(manager.previewRollback(run.executionHistoryId!)).rejects.toThrow(/already rolled back/);
    }, 240000);

    it('plans and runs a stored fix script, which can be rolled back', async () => {
        const made = (await table.post<{ result: Row }>('sys_script_fix', {}, { name: `${name} fix`, record_for_rollback: 'true', script: insert(`${name}.fix`) })).bodyObject.result.sys_id;
        try {
            const runner = new FixScriptRunner(live.instance);
            const plan = await runner.plan(`${name} fix`);
            expect(plan).toMatchObject({ sysId: made, scope: 'global', recordForRollback: true });
            expect(await read('cmn_location', `name=${name}.fix`, 'sys_id')).toEqual([]);
            const result = await runner.run(plan);
            expect(result.output.join()).toMatch(/made [0-9a-f]{32}/);
            expect(await read('cmn_location', `name=${name}.fix`, 'sys_id')).toHaveLength(1);
            const manager = new ScriptRollbackManager(live.instance);
            await manager.runRollback(await manager.previewRollback(result.executionHistoryId!));
            expect(await read('cmn_location', `name=${name}.fix`, 'sys_id')).toEqual([]);
        } finally {
            await table.delete('sys_script_fix', made);
        }
    }, 240000);

    it('the session still works afterwards', async () => {
        expect((await executor.executeScript("gs.print('after')")).consoleResult.join()).toContain('after');
    }, 60000);
});
