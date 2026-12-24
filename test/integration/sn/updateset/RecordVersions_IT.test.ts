/**
 * Live test of record versions and revert (NSE-155, NSE-156).
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { RecordVersionManager } from '../../../../src/sn/updateset/RecordVersionManager';
import { ListLayoutWriter } from '../../../../src/sn/metadata/ListLayoutWriter';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`RecordVersions_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('record versions (live)', () => {
    const stamp = Date.now(), name = `NexitVersionProbe${stamp}`;
    let live: LiveContext, table: TableAPIRequest, manager: RecordVersionManager;
    const made: Array<[string, string]> = [], names: string[] = [];
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 50, sysparm_exclude_reference_link: 'true' })).bodyObject.result;
    const create = async (to: string, body: Row): Promise<string> => {
        const id = (await table.post<{ result: Row }>(to, {}, body)).bodyObject.result['sys_id'];
        made.unshift([to, id]);
        return id;
    };

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        manager = new RecordVersionManager(live.instance);
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        for (const { sys_id } of await read('sys_ui_list', `name=cmn_location^view.name=nexit_${stamp}`, 'sys_id')) await table.delete('sys_ui_list', sys_id);
        for (const [from, id] of made) if ((await read(from, `sys_id=${id}`, 'sys_id')).length) await table.delete(from, id);
        // The records went through the current update set: leave no trace of them there.
        for (const updateName of new Set(names)) for (const { sys_id } of await read('sys_update_xml', `name=${updateName}`, 'sys_id')) await table.delete('sys_update_xml', sys_id);
        for (const updateName of new Set(names)) expect(await read('sys_update_xml', `name=${updateName}`, 'sys_id')).toEqual([]);
    }, 120000);

    it('lists, compares and reverts the versions of a script include', async () => {
        const id = await create('sys_script_include', { name, api_name: `global.${name}`, script: `// v1\nvar ${name} = 1;\n// end`, description: 'test only <&> "x"' });
        await table.patch('sys_script_include', id, { script: `// v2\nvar ${name} = 2;\n// end` });
        const list = await manager.listVersions('sys_script_include', id);
        names.push(list.record.updateName);
        console.log('versions', JSON.stringify(list));
        expect(list.versions.length).toBeGreaterThanOrEqual(2);
        expect(list.versions[0].state).toBe('current');
        const compared = await manager.compareVersion('sys_script_include', id, 2);
        console.log('compared', JSON.stringify(compared.changes));
        expect(compared.changes).toEqual([expect.objectContaining({ status: 'changed', fields: [expect.objectContaining({ field: 'script', lines: { coarse: false, changes: [
            { op: '-', line: 1, text: '// v1' }, { op: '-', line: 2, text: `var ${name} = 1;` }, { op: '+', line: 1, text: '// v2' }, { op: '+', line: 2, text: `var ${name} = 2;` }] } })] })]);

        await expect(manager.planRevert('sys_script_include', id)).rejects.toMatchObject({ reason: 'no_base' });
        await expect(manager.planRevert('sys_script_include', id, 1)).rejects.toMatchObject({ reason: 'at_target' });
        const plan = await manager.planRevert('sys_script_include', id, 2);
        console.log('plan', JSON.stringify({ changedFields: plan.changedFields, drift: plan.drift, checks: plan.checks, to: plan.to }));
        expect(plan).toMatchObject({ changedFields: ['script'], drift: [] });
        expect((await read('sys_script_include', `sys_id=${id}`, 'script'))[0]['script']).toContain('v2');
        const result = await manager.applyRevert(plan);
        console.log('reverted', JSON.stringify(result));
        expect(result).toMatchObject({ reverted: true, unverified: [] });
        expect((await read('sys_script_include', `sys_id=${id}`, 'script,description'))[0]).toEqual({ script: expect.stringContaining('v1'), description: 'test only <&> "x"' });
        const [newest] = (await manager.listVersions('sys_script_include', id)).versions;
        expect(newest).toMatchObject({ sysId: result.newVersion, revertedFrom: plan.to.sysId, state: 'current' });
        await expect(manager.applyRevert(plan)).rejects.toMatchObject({ reason: 'changed_since_plan' });
    }, 240000);

    it('reverts a list layout, whose version holds several records', async () => {
        const view = await create('sys_ui_view', { name: `nexit_${stamp}`, title: `nexit ${stamp}` });
        const { updateSet } = await new WorkingSetManager(live.instance).getWorkingSet();
        const writer = new ListLayoutWriter(live.instance), target = { view: `nexit_${stamp}`, scope: 'global', updateSet };
        await writer.setListLayout('cmn_location', { columns: ['name'], ...target });
        // Each save makes the list anew, under the same update name.
        const list = (await writer.setListLayout('cmn_location', { columns: ['name', 'city'], ...target })).sysId;
        made.unshift(['sys_ui_list', list]);
        const [{ sys_id: second }] = await read('sys_ui_list_element', `list_id=${list}^element=city`, 'sys_id');
        const versions = await manager.listVersions('sys_ui_list', list);
        names.push(versions.record.updateName, (await manager.listVersions('sys_ui_view', view)).record.updateName);
        console.log('layout versions', JSON.stringify(versions.versions.map(v => [v.number, v.state, v.action])), versions.record.updateName);
        const plan = await manager.planRevert('sys_ui_list', list, 2);
        console.log('layout plan', JSON.stringify({ changes: plan.changes, checks: plan.checks }));
        expect(plan.checks).toContainEqual({ table: 'sys_ui_list_element', sysId: second, gone: true });
        const result = await manager.applyRevert(plan);
        console.log('layout reverted', JSON.stringify(result));
        expect(result.record.sysId).not.toBe(list);
        expect(await read('sys_ui_list', `sys_id=${result.record.sysId}`, 'sys_id')).toHaveLength(1);
        expect((await read('sys_ui_list_element', `list_id.name=cmn_location^list_id.view=${view}`, 'element')).map(row => row['element'])).toEqual(['name']);
    }, 240000);
});
