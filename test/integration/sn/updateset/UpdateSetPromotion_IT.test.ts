/**
 * Live test of loading, previewing, deciding and committing an update set (NSE-169, NSE-170, NSE-171), on one instance.
 * Retrieving from a source needs a second instance and is not covered here.
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { RetrievedUpdateSetManager } from '../../../../src/sn/updateset/RetrievedUpdateSetManager';
import { UpdateSetExporter } from '../../../../src/sn/updateset/UpdateSetExporter';
import { inspectUpdateSetXml } from '../../../../src/sn/updateset/UpdateSetXml';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { updateSetXml } from '../../../test_utils/update_set_xml';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`UpdateSetPromotion_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;
const id = (): string => randomBytes(16).toString('hex');

(decision.run ? describe : describe.skip)('update set promotion (live)', () => {
    const marker = `nexit.promo.${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, manager: RetrievedUpdateSetManager;
    const sets: string[] = [], records: Array<[string, string]> = [];
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 50, sysparm_exclude_reference_link: 'true' })).bodyObject.result;
    const property = (name: string, value: string) => {
        const recordSysId = id();
        records.push(['sys_properties', recordSysId]);
        return { sysId: id(), name: `sys_properties_${recordSysId}`, table: 'sys_properties', recordSysId, body: `<name>${name}</name><sys_class_name>sys_properties</sys_class_name><sys_scope display_value="Global">global</sys_scope><type>string</type><value>${value}</value>` };
    };
    /** An update that refers to a UI policy that does not exist: the preview reports it. */
    const broken = () => {
        const recordSysId = id();
        records.push(['sys_ui_policy_action', recordSysId]);
        return { sysId: id(), name: `sys_ui_policy_action_${recordSysId}`, table: 'sys_ui_policy_action', recordSysId, body: `<field>x</field><table>incident</table><ui_policy display_value="gone">${id()}</ui_policy>` };
    };
    const newSet = (name: string) => {
        const set = { sysId: id(), remoteSysId: id(), name: `${marker} ${name}` };
        sets.push(set.sysId);
        return set;
    };

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        manager = new RetrievedUpdateSetManager(live.instance);
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        const local: string[] = [];
        for (const set of sets) for (const row of await read('sys_remote_update_set', `sys_id=${set}`, 'sys_id,update_set')) {
            if (row['update_set']) local.push(row['update_set']);
            await table.delete('sys_remote_update_set', set);
        }
        for (const [from, sysId] of records) {
            if ((await read(from, `sys_id=${sysId}`, 'sys_id')).length) await table.delete(from, sysId);
            for (const { sys_id } of await read('sys_update_xml', `name=${from}_${sysId}`, 'sys_id')) await table.delete('sys_update_xml', sys_id);
        }
        for (const set of local) await table.delete('sys_update_set', set);
        // Every commit also writes an entry in the upgrade history.
        for (const { sys_id } of await read('sys_upgrade_history', `to_versionSTARTSWITHApplied Update Set: ${marker}`, 'sys_id')) {
            for (const log of await read('sys_upgrade_history_log', `upgrade_history=${sys_id}`, 'sys_id')) await table.delete('sys_upgrade_history_log', log['sys_id']);
            await table.delete('sys_upgrade_history', sys_id);
        }
        expect(await read('sys_remote_update_set', 'nameSTARTSWITHnexit.promo', 'sys_id')).toEqual([]);
        expect(await read('sys_update_set', 'nameSTARTSWITHnexit.promo', 'sys_id')).toEqual([]);
        expect(await read('sys_properties', 'nameSTARTSWITHnexit.promo', 'sys_id')).toEqual([]);
        expect(await read('sys_upgrade_history', 'to_versionLIKEnexit.promo', 'sys_id')).toEqual([]);
    }, 180000);

    it('loads a file once, previews it clean, commits it, and loads its export no second time', async () => {
        const set = newSet('clean'), one = property(`${marker}.one`, 'one <&> "x"'), xml = updateSetXml(set, [{ ...one, body: one.body.replace('one <&> "x"', 'one &lt;&amp;&gt; "x"') }]);
        const loaded = await manager.loadFromXml(xml);
        expect(loaded).toMatchObject({ alreadyLoaded: false, recoveredAfterError: false, membersVerified: true, set: { state: 'loaded', name: set.name } });
        expect(await manager.loadFromXml(xml)).toMatchObject({ alreadyLoaded: true, membersVerified: true });
        await expect(manager.commit(set.sysId)).rejects.toMatchObject({ reason: 'wrong_state' });
        await expect(manager.loadFromXml(xml.replaceAll(set.name, 'other'))).rejects.toMatchObject({ reason: 'identity_conflict' });

        const progress: string[] = [];
        const preview = await manager.preview(set.sysId, { onProgress: update => progress.push(`${update.percentComplete}% ${update.message}`) });
        console.log('preview', JSON.stringify(preview), JSON.stringify(progress));
        expect(preview).toMatchObject({ clean: true, undecided: 0, set: { state: 'previewed' } });
        const committed = await manager.commit(set.sysId);
        console.log('committed', JSON.stringify(committed));
        expect(committed).toMatchObject({ state: 'committed', localUpdateSet: expect.stringMatching(/^[0-9a-f]{32}$/) });
        expect(await read('sys_properties', `sys_id=${one.recordSysId}`, 'value')).toEqual([{ value: 'one <&> "x"' }]);

        const { xml: exported } = await new UpdateSetExporter(live.instance).exportUpdateSet(committed.localUpdateSet!, { includeIncomplete: true });
        console.log('exported', JSON.stringify(inspectUpdateSetXml(exported)));
        expect(inspectUpdateSetXml(exported).members.map(member => member.name)).toEqual([one.name]);
    }, 280000);

    it('decides problems one at a time with the form actions of the instance, and commits accordingly', async () => {
        const set = newSet('problems'), good = property(`${marker}.two`, 'two'), skipped = broken(), accepted = broken();
        await manager.loadFromXml(updateSetXml(set, [good, skipped, accepted]));
        const preview = await manager.preview(set.sysId);
        console.log('problems', JSON.stringify(preview));
        expect(preview).toMatchObject({ clean: false, undecided: 2 });
        await expect(manager.commit(set.sysId)).rejects.toMatchObject({ reason: 'undecided_problems' });

        const of = (update: { sysId: string }): string => preview.problems.find(problem => problem.update?.sysId === update.sysId)!.sysId;
        const skip = await manager.planDecision(set.sysId, of(skipped), 'skip');
        console.log('plan', JSON.stringify(skip));
        expect((await manager.listProblems(set.sysId)).undecided).toBe(2);
        const done = await manager.applyDecision(skip);
        console.log('skipped', JSON.stringify(done));
        expect(done).toMatchObject({ undecided: 1, problem: { decided: true } });
        expect(['skip', 'skip_collision']).toContain(done.proposedAction);
        expect((await manager.planDecision(set.sysId, of(skipped), 'skip')).alreadyDecided).toBe(true);
        await expect(manager.planDecision(set.sysId, of(skipped), 'accept')).rejects.toMatchObject({ reason: 'decided_otherwise' });
        const accept = await manager.applyDecision(await manager.planDecision(set.sysId, of(accepted), 'accept'));
        console.log('accepted', JSON.stringify(accept));
        expect(accept).toMatchObject({ undecided: 0, proposedAction: 'commit', problem: { status: 'ignored' } });

        const contents = await manager.contents(set.sysId);
        console.log('contents', JSON.stringify(contents));
        expect(contents).toMatchObject({ skipped: 1, truncated: false });
        expect(contents.updates).toHaveLength(3);

        const again = await manager.preview(set.sysId);
        console.log('previewed again', again.undecided, again.problems.map(problem => problem.status));
        for (const [update, what] of [[skipped, 'skip'], [accepted, 'accept']] as const) {
            await manager.applyDecision(await manager.planDecision(set.sysId, again.problems.find(problem => problem.update?.sysId === update.sysId)!.sysId, what));
        }
        await manager.commit(set.sysId);
        expect(await read('sys_properties', `sys_id=${good.recordSysId}`, 'value')).toEqual([{ value: 'two' }]);
        expect(await read('sys_ui_policy_action', `sys_id=${skipped.recordSysId}`, 'sys_id')).toEqual([]);
        expect(await read('sys_ui_policy_action', `sys_id=${accepted.recordSysId}`, 'sys_id')).toHaveLength(1);
    }, 280000);

    it('commits two sets in order', async () => {
        const name = `${marker}.three`, first = newSet('first'), second = newSet('second'), update = property(name, 'first');
        await manager.loadFromXml(updateSetXml(first, [update]));
        await manager.loadFromXml(updateSetXml(second, [{ ...update, sysId: id(), body: update.body.replace('<value>first', '<value>second') }]));
        await manager.preview(first.sysId);
        const preview = await manager.preview(second.sysId);
        console.log('second preview', JSON.stringify(preview.problems));
        expect((await manager.commitOrdered([first.sysId, second.sysId])).map(set => set.state)).toEqual(['committed', 'committed']);
        expect(await read('sys_properties', `sys_id=${update.recordSysId}`, 'value')).toEqual([{ value: 'second' }]);
        console.log('sources', JSON.stringify(await manager.listSources()));
        await expect(manager.retrieve(id(), 'nowhere')).rejects.toMatchObject({ reason: 'not_found' });
    }, 280000);
});
