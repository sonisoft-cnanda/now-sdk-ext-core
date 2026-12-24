/**
 * Live test of the update set comparison and of capturing a record anew (NSE-172, NSE-175).
 * One developer instance is both the source and the target: a local set is exported and loaded again.
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { BackgroundScriptExecutor } from '../../../../src/sn/BackgroundScriptExecutor';
import { RetrievedUpdateSetManager } from '../../../../src/sn/updateset/RetrievedUpdateSetManager';
import { UpdateSetComparison } from '../../../../src/sn/updateset/UpdateSetComparison';
import { UpdateSetExporter } from '../../../../src/sn/updateset/UpdateSetExporter';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import type { WorkingSet } from '../../../../src/sn/updateset/WorkingSetModels';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`UpdateSetCompare_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('update set comparison (live)', () => {
    const marker = `nexit.compare.${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, working: WorkingSetManager, previous: WorkingSet | undefined;
    const locals: string[] = [], remotes: string[] = [];
    let record: string;
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 50, sysparm_exclude_reference_link: 'true' })).bodyObject.result;

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        working = new WorkingSetManager(live.instance);
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        if (previous) console.log('restored', JSON.stringify(await working.restoreWorkingSet(previous)));
        for (const id of remotes) {
            for (const { update_set: made } of await read('sys_remote_update_set', `sys_id=${id}`, 'update_set')) if (made) locals.push(made);
            await table.delete('sys_remote_update_set', id);
        }
        if (record) {
            if ((await read('sys_properties', `sys_id=${record}`, 'sys_id')).length) await table.delete('sys_properties', record);
            for (const { sys_id } of await read('sys_update_xml', `name=sys_properties_${record}`, 'sys_id')) await table.delete('sys_update_xml', sys_id);
        }
        for (const id of locals) await table.delete('sys_update_set', id);
        for (const { sys_id } of await read('sys_upgrade_history', `to_versionSTARTSWITHApplied Update Set: ${marker}`, 'sys_id')) {
            for (const log of await read('sys_upgrade_history_log', `upgrade_history=${sys_id}`, 'sys_id')) await table.delete('sys_upgrade_history_log', log['sys_id']);
            await table.delete('sys_upgrade_history', sys_id);
        }
        for (const from of ['sys_update_set', 'sys_remote_update_set', 'sys_properties']) expect(await read(from, 'nameSTARTSWITHnexit.compare', 'sys_id')).toEqual([]);
    }, 180000);

    it('captures a record anew and proves it', async () => {
        const set = await working.createUpdateSet({ name: marker, application: 'global' });
        locals.push(set.sysId);
        previous = (await working.useUpdateSet(set.sysId)).previous;
        record = (await table.post<{ result: Row }>('sys_properties', {}, { name: marker, value: 'one <&> "x"\nline two', type: 'string' })).bodyObject.result['sys_id'];
        // Change it without a capture, as an import can.
        await new BackgroundScriptExecutor(live.instance, 'global').executeScript(`var p = new GlideRecord('sys_properties'); p.get('${record}'); p.setWorkflow(false); p.value = 'two <&> "x"\\nline two'; p.update();`);
        const payload = async (): Promise<string> => (await read('sys_update_xml', `name=sys_properties_${record}^update_set=${set.sysId}`, 'payload'))[0]?.['payload'] ?? '';
        console.log('stale capture', /<value>(.*)/.exec(await payload())?.[1]);
        const result = await working.recaptureRecord({ table: 'sys_properties', sysId: record, updateSet: set.sysId });
        console.log('recaptured', JSON.stringify(result));
        expect(result).toMatchObject({ name: `sys_properties_${record}`, updateSet: { sysId: set.sysId } });
        expect(await payload()).toContain('two &lt;&amp;&gt;');
        await expect(working.recaptureRecord({ table: 'sys_properties', sysId: 'f'.repeat(32), updateSet: set.sysId })).rejects.toMatchObject({ code: 'record_not_found' });
        await expect(working.recaptureRecord({ table: 'sys_properties', sysId: record, updateSet: previous.updateSet })).rejects.toMatchObject({ code: 'default_update_set' });
    }, 180000);

    it('tells missing, not committed, matching and different sets apart', async () => {
        const [set] = locals, comparison = new UpdateSetComparison(live.instance, live.instance), manager = new RetrievedUpdateSetManager(live.instance);
        const status = async () => { const { sets: [entry] } = await comparison.compare({ sets: [set] }); console.log('compared', JSON.stringify(entry)); return entry; };
        expect((await status()).status).toBe('missing');
        const loaded = await manager.loadFromXml((await new UpdateSetExporter(live.instance).exportUpdateSet(set, { includeIncomplete: true })).xml);
        remotes.push(loaded.set.sysId);
        expect((await status()).status).toBe('not_committed');
        const preview = await manager.preview(loaded.set.sysId);
        for (const problem of preview.problems) await manager.applyDecision(await manager.planDecision(loaded.set.sysId, problem.sysId, 'accept'));
        await manager.commit(loaded.set.sysId);
        expect(await status()).toMatchObject({ status: 'matching', updates: { source: 1, target: 1 }, differences: [] });

        await table.patch('sys_properties', record, { value: 'three' });
        await working.recaptureRecord({ table: 'sys_properties', sysId: record, updateSet: set });
        expect(await status()).toMatchObject({ status: 'different', differences: [{ name: `sys_properties_${record}`, kind: 'content_differs', fields: ['sys_properties.value'] }] });
        const all = await comparison.compare({ since: '30d' });
        console.log('all', all.sets.length, JSON.stringify(all.sets.slice(0, 3).map(entry => [entry.name, entry.status, entry.reason])));
        expect(all.sets.map(entry => entry.sysId)).not.toContain(set);
    }, 280000);
});
