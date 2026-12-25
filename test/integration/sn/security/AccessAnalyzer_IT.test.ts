/**
 * Live test of the access check (NSE-161, NSE-162), with a user and an incident that the test creates and removes.
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { AccessAnalyzer } from '../../../../src/sn/security/AccessAnalyzer';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`AccessAnalyzer_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('access analyzer (live)', () => {
    const name = `nexit.user.${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, analyzer: AccessAnalyzer, user: string, incident: string, saved: string | null = null;
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 20, sysparm_exclude_reference_link: 'true' })).bodyObject.result;
    const create = async (to: string, body: Row): Promise<string> => (await table.post<{ result: Row }>(to, {}, body)).bodyObject.result['sys_id'];

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        analyzer = new AccessAnalyzer(live.instance);
        user = await create('sys_user', { user_name: name, last_name: 'Access', active: 'true' });
        incident = await create('incident', { short_description: `${name} incident` });
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        if (saved) for (const from of ['sn_access_analyzer_debug_log', 'sn_access_analyzer_access_result']) for (const { sys_id } of await read(from, `access_analyzer_request=${saved}`, 'sys_id')) await table.delete(from, sys_id);
        for (const { sys_id } of await read('sn_access_analyzer_request', `user=${user}`, 'sys_id')) await table.delete('sn_access_analyzer_request', sys_id);
        await table.delete('incident', incident);
        await table.delete('sys_user', user);
        expect(await read('sys_user', 'user_nameSTARTSWITHnexit', 'sys_id')).toEqual([]);
        expect(await read('sn_access_analyzer_request', `user=${user}`, 'sys_id')).toEqual([]);
    }, 120000);

    it('explains why a user without roles cannot read an incident, and what the itil role would allow', async () => {
        const report = await analyzer.checkAccess({ user: name, table: 'incident', record: incident, withRole: 'itil' });
        console.log('report', JSON.stringify({ ...report, operations: report.operations.map(entry => [entry.operation, entry.decision, entry.blocks.map(block => [block.path, block.reason, block.acls.map(acl => [acl.roles, acl.failedChecks])])]), role: { ...report.role, operations: report.role?.operations.map(entry => [entry.operation, entry.decision]) } }).slice(0, 3500));
        expect(report.operations.map(entry => entry.decision)).toEqual(['refused', 'refused', 'refused']);
        expect(report.operations[0].blocks[0].acls.flatMap(acl => acl.roles)).toContain('itil');
        expect(report.readAsUser?.result).toBe('not_returned');
        expect(report.role).toMatchObject({ name: 'itil', heldByUser: false, operations: [{ operation: 'read', decision: 'allowed' }, {}, {}] });
        expect(report.queryRules.find(rule => rule.name === 'incident query')?.ran).toBe(true);
        expect(await read('sn_access_analyzer_request', `user=${user}`, 'sys_id')).toEqual([]);
    }, 180000);

    it('agrees with the real read once the user has the role, and never says allowed without a record', async () => {
        const [{ sys_id: itil }] = await read('sys_user_role', 'name=itil', 'sys_id');
        await create('sys_user_has_role', { user, role: itil });
        const report = await analyzer.checkAccess({ user, table: 'incident', record: incident, field: 'short_description' });
        console.log('field', JSON.stringify([report.operations.map(entry => [entry.operation, entry.decision]), report.readAsUser, report.notes]));
        expect(report).toMatchObject({ operations: [{ operation: 'read', decision: 'allowed' }, { operation: 'write' }], readAsUser: { result: 'returned', fieldReturned: true } });
        const whole = await analyzer.checkAccess({ user, table: 'incident', readAsUser: false });
        console.log('table', JSON.stringify([whole.operations.map(entry => [entry.operation, entry.decision]), whole.notes]));
        expect(whole.operations.map(entry => entry.decision)).not.toContain('allowed');
        expect(whole.readAsUser).toBeNull();
        const admin = await analyzer.checkAccess({ user: (await read('sys_user', 'sys_id=javascript:gs.getUserID()', 'user_name'))[0]['user_name'], table: 'incident', operations: ['read'] });
        expect(admin.operations[0].decision).toBe('not_evaluated');
    }, 180000);

    it('saves an analysis when asked, and reads it', async () => {
        saved = (await analyzer.checkAccess({ user, table: 'incident', record: incident, operations: ['read'], readAsUser: false, save: true })).savedAs;
        const shown = await analyzer.getAnalysis(saved!);
        console.log('saved', JSON.stringify(shown));
        expect(shown).toMatchObject({ analysis: { subject: { kind: 'user', sysId: user }, table: 'incident', record: incident }, results: [{}] });
        expect((await analyzer.listAnalyses({ limit: 5 })).analyses.map(entry => entry.sysId)).toContain(saved);
    }, 180000);

    it('names what does not exist', async () => {
        await expect(analyzer.checkAccess({ user: 'nexit.nobody', table: 'incident' })).rejects.toMatchObject({ reason: 'user_not_found' });
        await expect(analyzer.checkAccess({ user, table: 'nexit_no_table' })).rejects.toMatchObject({ reason: 'table_not_found' });
        await expect(analyzer.checkAccess({ user, table: 'incident', record: 'f'.repeat(32) })).rejects.toMatchObject({ reason: 'record_not_found' });
        await expect(analyzer.checkAccess({ user, table: 'incident', withRole: 'nexit_no_role' })).rejects.toMatchObject({ reason: 'role_not_found' });
    }, 180000);
});
