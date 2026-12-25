/**
 * Live test of the field rules and of roles and sign-in (NSE-163, NSE-164). It creates a user, a group and a role
 * assignment, and removes them. Which rules are used is compared with what the instance's Access Analyzer evaluates.
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { AccessAnalyzer } from '../../../../src/sn/security/AccessAnalyzer';
import { FieldAccessRules } from '../../../../src/sn/security/FieldAccessRules';
import { RoleInspector } from '../../../../src/sn/security/RoleInspector';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`RolesAndRules_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('roles and rules (live)', () => {
    const name = `nexit.user.${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, user: string, group: string;
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 20, sysparm_exclude_reference_link: 'true' })).bodyObject.result;
    const create = async (to: string, body: Row): Promise<string> => (await table.post<{ result: Row }>(to, {}, body)).bodyObject.result['sys_id'];

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        user = await create('sys_user', { user_name: name, last_name: 'Roles', active: 'true' });
        group = await create('sys_user_group', { name: `${name} [test/group]` });
        const [{ sys_id: itil }] = await read('sys_user_role', 'name=itil', 'sys_id'), [{ sys_id: catalog }] = await read('sys_user_role', 'name=catalog_admin', 'sys_id');
        await create('sys_group_has_role', { group, role: itil });
        await create('sys_user_grmember', { group, user });
        await create('sys_user_has_role', { user, role: catalog });
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        await table.delete('sys_user', user);
        await table.delete('sys_user_group', group);
        expect(await read('sys_user', 'user_nameSTARTSWITHnexit', 'sys_id')).toEqual([]);
        expect(await read('sys_user_group', 'nameSTARTSWITHnexit', 'sys_id')).toEqual([]);
        expect(await read('sys_user_has_role', `user=${user}`, 'sys_id')).toEqual([]);
    }, 120000);

    it.each([['incident', 'state'], ['incident', 'short_description'], ['problem', 'work_notes'], ['cmdb_ci_server', 'name'], ['kb_knowledge', 'text']])('the rules used for %s.%s are those that the platform evaluates', async (of, field) => {
        const [{ sys_id: record }] = await read(of, '', 'sys_id');
        const rules = await new FieldAccessRules(live.instance).forField(of, field);
        const report = await new AccessAnalyzer(live.instance).checkAccess({ user, table: of, record, field, readAsUser: false });
        for (const operation of ['read', 'write'] as const) {
            const own = rules.operations.find(entry => entry.operation === operation)!, evaluated = report.operations.find(entry => entry.operation === operation)!.acls.map(acl => acl.sysId).sort();
            console.log(of, field, operation, own.rules.map(rule => `${rule.name}:${rule.use}`).join(' '));
            expect(own.hidden).toBe(0);
            expect(own.rules.filter(rule => rule.use === 'used').map(rule => rule.sysId).sort()).toEqual(evaluated);
        }
    }, 120000);

    it('says how a user comes by each role, and who holds one', async () => {
        const inspector = new RoleInspector(live.instance), { roles } = await inspector.rolesOf(name);
        console.log('roles', roles.length, JSON.stringify(roles.filter(role => ['itil', 'catalog_admin', 'sn_incident_read'].includes(role.role)).map(role => ({ ...role, paths: role.paths.slice(0, 2) }))));
        expect(roles.find(role => role.role === 'itil')).toEqual({ role: 'itil', direct: false, paths: [{ group: `${name} [test/group]`, roles: ['itil'] }] });
        expect(roles.find(role => role.role === 'catalog_admin')).toMatchObject({ direct: true });
        expect((await inspector.rolesOf(user, 'sn_incident_read')).roles[0].paths.every(path => path.group !== null && path.roles[0] === 'itil')).toBe(true);
        const holders = await inspector.holdersOf('itil', { limit: 1000 }), mine = holders.holders.find(holder => holder.sysId === user);
        console.log('holders', holders.total, JSON.stringify(mine));
        expect(mine).toMatchObject({ userName: name, active: true, direct: false, inherited: true });
        expect((await inspector.holdersOf('itil', { directOnly: true, limit: 1000 })).holders.map(holder => holder.sysId)).not.toContain(user);
    }, 120000);

    it('says what stops a user from signing in', async () => {
        const inspector = new RoleInspector(live.instance);
        expect(await inspector.signInState(name)).toMatchObject({ verdict: 'not_blocked', findings: [{ fact: 'never_signed_in' }] });
        await table.patch('sys_user', user, { locked_out: 'true', web_service_access_only: 'true' });
        const state = await inspector.signInState(user);
        console.log('sign-in', JSON.stringify(state));
        expect(state.verdict).toBe('blocked');
        expect(state.findings.map(finding => finding.fact)).toEqual(['locked_out', 'web_services_only', 'never_signed_in']);
    }, 120000);
});
