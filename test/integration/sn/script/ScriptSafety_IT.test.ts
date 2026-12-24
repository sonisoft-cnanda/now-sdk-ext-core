/**
 * Live test of background script rollback recording and cancelling (NSE-145, NSE-146).
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { BackgroundScriptExecutor } from '../../../../src/sn/BackgroundScriptExecutor';
import { ClusterTransactionManager } from '../../../../src/sn/transaction/ClusterTransactionManager';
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

    it('the session still works afterwards', async () => {
        expect((await executor.executeScript("gs.print('after')")).consoleResult.join()).toContain('after');
    }, 60000);
});
