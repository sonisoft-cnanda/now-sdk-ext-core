/**
 * Live test of deleted record recovery and record history (NSE-150, NSE-151, NSE-152, NSE-157).
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { BackgroundScriptExecutor } from '../../../../src/sn/BackgroundScriptExecutor';
import { DeletedRecordManager } from '../../../../src/sn/recovery/DeletedRecordManager';
import { RecordHistoryReader } from '../../../../src/sn/recovery/RecordHistoryReader';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`RecordRecovery_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('record recovery (live)', () => {
    const marker = `nexit-rec-${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, manager: DeletedRecordManager, history: RecordHistoryReader;
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 20, sysparm_exclude_reference_link: 'true' })).bodyObject.result;
    const create = async (to: string, body: Row): Promise<string> => (await table.post<{ result: Row }>(to, {}, body)).bodyObject.result['sys_id'];

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        manager = new DeletedRecordManager(live.instance);
        history = new RecordHistoryReader(live.instance);
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        for (const name of ['incident_task', 'incident']) for (const { sys_id } of await read(name, `short_descriptionSTARTSWITH${marker}`, 'sys_id')) await table.delete(name, sys_id);
        expect(await read('task', `short_descriptionSTARTSWITH${marker}`, 'sys_id')).toEqual([]);
    }, 120000);

    it('lists a deletion, restores the record with its sys_id, and refuses while it exists', async () => {
        const id = await create('incident', { short_description: `${marker} single` });
        const [before] = await read('incident', `sys_id=${id}`, 'number,short_description,sys_created_on');
        await expect(manager.findDeleted('incident', id)).rejects.toThrow(/already exists/);
        await table.delete('incident', id);
        const listed = await manager.listDeleted({ table: 'incident', since: '30m', deletedBy: 'admin' });
        const mine = listed.records.find(entry => entry.sysId === id);
        console.log('listed', JSON.stringify(mine));
        expect(mine).toMatchObject({ table: 'incident', back: false, deletedBy: 'admin' });

        const entry = await manager.findDeleted('incident', id);
        const result = await manager.undelete(entry);
        console.log('undelete', JSON.stringify(result));
        expect(result).toMatchObject({ restored: true, sysId: id });
        expect((await read('incident', `sys_id=${id}`, 'number,short_description,sys_created_on'))[0]).toEqual(before);
        await expect(manager.findDeleted('incident', id)).rejects.toThrow(/already exists/);
        await expect(manager.undelete(entry)).rejects.toThrow(/already exists.*Nothing was changed/);
        // The platform removes the entry of a restored record.
        expect((await manager.listDeleted({ table: 'incident', since: '30m' })).records.find(other => other.sysId === id)).toBeUndefined();
    }, 180000);

    it('restores a script delete together with what it cascaded to', async () => {
        const id = await create('incident', { short_description: `${marker} parent` });
        const child = await create('incident_task', { short_description: `${marker} child`, incident: id });
        await new BackgroundScriptExecutor(live.instance, 'global').executeScript(`var gr = new GlideRecord('incident'); if (gr.get('${id}')) gr.deleteRecord();`);
        console.log('child after delete', JSON.stringify(await read('incident_task', `sys_id=${child}`, 'sys_id,incident')));
        const entry = await manager.findDeleted('incident', id);
        const plan = await manager.previewUndeleteWithRelated(entry);
        console.log('plan', JSON.stringify(plan));
        expect(plan.operations.map(operation => operation.table)).toContain('incident');
        const result = await manager.undeleteWithRelated(plan);
        expect(result.restored).toBe(true);
        expect(await read('incident', `sys_id=${id}`, 'sys_id')).toHaveLength(1);
        expect(await read('incident_task', `sys_id=${child}`, 'incident')).toEqual([{ incident: id }]);
        await expect(manager.undeleteWithRelated(plan)).rejects.toThrow(/differs from the plan/);
    }, 240000);

    it('reads field changes and journal entries, also after the record is deleted', async () => {
        const id = await create('incident', { short_description: `${marker} history one` });
        await table.patch('incident', id, { short_description: `${marker} history two` });
        await table.patch('incident', id, { short_description: `${marker} history three`, work_notes: `${marker} a note` });
        const changes = await history.history({ table: 'task', sysId: id, field: 'short_description', since: '1h' });
        console.log('changes', JSON.stringify(changes));
        expect(changes.record).toEqual({ table: 'incident', sysId: id, exists: true });
        expect(changes.changes.slice(0, 2).map(change => change.newValue)).toEqual([`${marker} history three`, `${marker} history two`]);
        const journal = await history.journal({ table: 'incident', sysId: id, element: 'work_notes' });
        expect(journal.entries).toEqual([expect.objectContaining({ element: 'work_notes', value: `${marker} a note`, createdBy: 'admin' })]);
        await table.delete('incident', id);
        expect((await history.history({ table: 'incident', sysId: id })).record.exists).toBe(false);
    }, 180000);
});
