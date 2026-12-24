/**
 * Live test of the cascade preview of a bulk delete and of the reference search (NSE-153, NSE-154).
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { QueryBatchOperations } from '../../../../src/sn/batch/QueryBatchOperations';
import { ReferenceFinder } from '../../../../src/sn/recovery/ReferenceFinder';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`DeleteImpact_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('delete impact (live)', () => {
    const marker = `nexit-imp-${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, group: string, incident: string;
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 20, sysparm_exclude_reference_link: 'true' })).bodyObject.result;
    const create = async (to: string, body: Row): Promise<string> => (await table.post<{ result: Row }>(to, {}, body)).bodyObject.result['sys_id'];

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        group = await create('sys_user_group', { name: `${marker} group` });
        incident = await create('incident', { short_description: `${marker} one`, assignment_group: group });
        await create('incident_task', { short_description: `${marker} task`, incident });
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        for (const name of ['incident_task', 'incident']) for (const { sys_id } of await read(name, `short_descriptionSTARTSWITH${marker}`, 'sys_id')) await table.delete(name, sys_id);
        await table.delete('sys_user_group', group);
        expect(await read('task', `short_descriptionSTARTSWITH${marker}`, 'sys_id')).toEqual([]);
        expect(await read('sys_dm_delete', 'nameSTARTSWITHnex cascade preview', 'sys_id')).toEqual([]);
    }, 120000);

    it('previews the cascade in a dry run, deletes nothing and removes its job', async () => {
        const batch = new QueryBatchOperations(live.instance);
        const result = await batch.queryDelete({ table: 'incident', query: `sys_id=${incident}`, previewCascade: true });
        console.log('cascade', JSON.stringify(result));
        expect(result).toMatchObject({ dryRun: true, matchCount: 1, deletedCount: 0, success: true, cascade: { job: { status: 'deleted' } } });
        expect(result.cascade?.tables).toContainEqual({ table: 'incident', count: 1 });
        expect(await read('incident', `sys_id=${incident}`, 'sys_id')).toHaveLength(1);
        const parent = await batch.queryDelete({ table: 'task', query: `sys_id=${incident}`, previewCascade: true });
        console.log('from task', JSON.stringify(parent));
        expect(parent.matchCount).toBe(1);
    }, 120000);

    it('finds the incident that refers to a group, through the field of the parent table', async () => {
        const finder = new ReferenceFinder(live.instance);
        const plan = await finder.findReferences({ table: 'sys_user_group', sysId: group, planOnly: true });
        const started = Date.now();
        const result = await finder.findReferences({ table: 'sys_user_group', sysId: group });
        console.log('references', plan.sources.length, 'planned;', result.counted, 'counted in', Date.now() - started, 'ms;', 'not counted:', JSON.stringify(result.sources.filter(s => s.status !== 'counted').map(s => `${s.table} ${s.reason}`).slice(0, 4)), JSON.stringify(result.records));
        expect(plan.sources.every(source => source.status === 'planned')).toBe(true);
        expect(result.records).toContainEqual(expect.objectContaining({ table: 'incident', sysId: incident, via: ['task.assignment_group'] }));
    }, 280000);

    it('searches configuration, with scripts, and stops when asked', async () => {
        const finder = new ReferenceFinder(live.instance);
        const started = Date.now();
        const result = await finder.findReferences({ table: 'sys_user_group', sysId: group, where: 'configuration', scripts: true });
        console.log('configuration', result.counted, 'counted in', Date.now() - started, 'ms;', result.stopped, 'not counted:', JSON.stringify(result.sources.filter(s => s.status !== 'counted').map(s => `${s.table} ${s.status} ${s.reason}`).slice(0, 6)));
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 1500);
        const stopped = await finder.findReferences({ table: 'sys_user_group', sysId: group, signal: controller.signal });
        console.log('stopped after', stopped.counted, stopped.stopped, stopped.partial);
        expect(stopped).toMatchObject({ stopped: 'interrupted', partial: true });
    }, 280000);
});
