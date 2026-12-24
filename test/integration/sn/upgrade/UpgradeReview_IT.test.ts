/**
 * Live test of the customization inventory and the review of skipped upgrade findings (NSE-173, NSE-174).
 * The finding, its base version and its script include are the test's own; no real finding is changed.
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { BackgroundScriptExecutor } from '../../../../src/sn/BackgroundScriptExecutor';
import { CustomizationInventory, compareCustomizations } from '../../../../src/sn/upgrade/CustomizationInventory';
import { SkippedUpdateReview } from '../../../../src/sn/upgrade/SkippedUpdateReview';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`UpgradeReview_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('upgrade review (live)', () => {
    const name = `NexitUpgradeProbe${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, review: SkippedUpdateReview, record: string, finding: string;
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 50, sysparm_exclude_reference_link: 'true' })).bodyObject.result;
    const script = async (body: string): Promise<string> => (await new BackgroundScriptExecutor(live.instance, 'global').executeScript(`(function () { ${body} })();`)).output.join('\n');

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        review = new SkippedUpdateReview(live.instance);
        record = (await table.post<{ result: Row }>('sys_script_include', {}, { name, api_name: `global.${name}`, script: '// base' })).bodyObject.result['sys_id'];
        // Make the first version look as if an upgrade had installed it, then customize the file.
        const [history] = await read('sys_upgrade_history', 'ORDERBYDESCsys_created_on', 'sys_id');
        console.log('base', await script(`var v = new GlideRecord('sys_update_version'); v.addQuery('name', 'sys_script_include_${record}'); v.query(); v.next();
            v.setWorkflow(false); v.source_table = 'sys_upgrade_history'; v.source = '${history.sys_id}'; gs.print(v.update());`));
        await table.patch('sys_script_include', record, { script: '// customized' });
        finding = (await script(`var l = new GlideRecord('sys_upgrade_history_log'); l.initialize(); l.setWorkflow(false); l.file_name = 'sys_script_include_${record}'; l.target_name = '${name}'; l.type = 'Script Include';
            l.disposition = 4; l.resolution_status = 'not_reviewed'; l.changed = true; l.upgrade_history = '${history.sys_id}'; gs.print(l.insert());`)).trim();
        console.log('finding', finding);
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        console.log('cleanup', await script(`var names = [['sys_upgrade_history_log', 'file_name'], ['sys_script_include', 'sys_update_name'], ['sys_update_version', 'name'], ['sys_update_xml', 'name']];
            for (var i = 0; i < names.length; i++) { var g = new GlideRecord(names[i][0]); g.addQuery(names[i][1], 'sys_script_include_${record}'); g.query(); while (g.next()) { g.setWorkflow(false); g.deleteRecord(); } }`));
        for (const [from, field] of [['sys_upgrade_history_log', 'file_name'], ['sys_script_include', 'sys_update_name'], ['sys_update_version', 'name'], ['sys_update_xml', 'name']]) {
            expect([from, await read(from, `${field}=sys_script_include_${record}`, 'sys_id')]).toEqual([from, []]);
        }
    }, 120000);

    it('lists the customizations, with the finding that waits', async () => {
        const inventory = new CustomizationInventory(live.instance), started = Date.now();
        const all = await inventory.list();
        console.log('all', all.total, all.read, all.complete, all.customizations.filter(file => file.kind === 'modified').length, 'modified in', Date.now() - started, 'ms');
        expect(all.complete).toBe(true);
        const mine = all.customizations.find(file => file.updateName === `sys_script_include_${record}`);
        console.log('mine', JSON.stringify(mine));
        expect(mine).toMatchObject({ kind: 'modified', deleted: false, type: 'Script Include', openFindings: [finding] });
        const recent = await inventory.list({ since: '30m', application: 'global', kind: 'modified' });
        expect(recent.customizations.map(file => file.updateName)).toContain(`sys_script_include_${record}`);
        expect(compareCustomizations({ ...all, customizations: all.customizations.filter(file => file !== mine) }, all)).toMatchObject({ added: [mine], removed: [], reliable: true });
    }, 120000);

    it('shows what a revert would change, keeps the customization, then reverts it', async () => {
        const { findings } = await review.list();
        console.log('findings', findings.length, JSON.stringify(findings.find(entry => entry.sysId === finding)));
        expect(findings.map(entry => entry.sysId)).toContain(finding);
        for (const other of findings.filter(entry => entry.sysId !== finding).slice(0, 3)) {
            const seen = await review.review(other.sysId);
            console.log('other', other.dispositionLabel, other.updateName, seen.revert ? `would change ${seen.revert.changedFields.join()}` : seen.problem);
        }
        const first = await review.review(finding);
        expect(first.revert).toMatchObject({ changedFields: ['script'] });
        expect((await review.retain(first)).finding.resolution).toBe('reviewed_retained');
        await expect(review.retain(first)).rejects.toMatchObject({ reason: 'already_reviewed' });
        expect((await read('sys_script_include', `sys_id=${record}`, 'script'))[0]['script']).toBe('// customized');

        await table.patch('sys_upgrade_history_log', finding, { resolution_status: 'not_reviewed' });
        await expect(review.revert(first)).rejects.toMatchObject({ reason: 'changed_since_review' });
        const done = await review.revert(await review.review(finding));
        console.log('reverted', JSON.stringify(done.finding));
        expect(done).toMatchObject({ decision: 'revert', finding: { disposition: '5', resolution: 'reviewed_reverted' }, reverted: { reverted: true } });
        expect((await read('sys_script_include', `sys_id=${record}`, 'script'))[0]['script']).toBe('// base');
        expect((await review.list()).findings.map(entry => entry.sysId)).not.toContain(finding);
    }, 180000);
});
