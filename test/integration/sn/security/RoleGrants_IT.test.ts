/**
 * Live test of granting and revoking roles (NSE-165), with users, groups and roles that the test creates and removes.
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { RoleGrants } from '../../../../src/sn/security/RoleGrants';
import { RoleInspector } from '../../../../src/sn/security/RoleInspector';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`RoleGrants_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('role grants (live)', () => {
    const name = `nexit.grant.${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, grants: RoleGrants, inspector: RoleInspector, user: string, parent: string, child: string, first: string, second: string;
    const made: Array<[string, string]> = [];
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
        grants = new RoleGrants(live.instance);
        inspector = new RoleInspector(live.instance);
        user = await create('sys_user', { user_name: name, last_name: 'Grants', active: 'true' });
        parent = await create('sys_user_group', { name });
        child = await create('sys_user_group', { name: `${name} child`, parent });
        await create('sys_user_grmember', { group: child, user });
        first = await create('sys_user_role', { name: `nexit_a_${Date.now()}` });
        second = await create('sys_user_role', { name: `nexit_b_${Date.now()}` });
    }, 120000);
    afterAll(async () => {
        if (!live) return;
        const links = await read('sys_user_role_contains', `roleIN${first},${second}^ORcontainsIN${first},${second}`, 'sys_id');
        for (const [from, id] of made) if ((await read(from, `sys_id=${id}`, 'sys_id')).length) await table.delete(from, id);
        for (const { sys_id } of await read('sys_update_xml', `nameSTARTSWITHsys_user_role^payloadLIKE${first}^ORpayloadLIKE${second}`, 'sys_id')) await table.delete('sys_update_xml', sys_id);
        for (const { sys_id } of links) expect(await read('sys_user_role_contains', `sys_id=${sys_id}`, 'sys_id')).toEqual([]);
        for (const [from, field] of [['sys_user', 'user_name'], ['sys_user_group', 'name'], ['sys_user_role', 'name']]) expect([from, await read(from, `${field}STARTSWITHnexit`, 'sys_id')]).toEqual([from, []]);
        expect(await read('sys_user_has_role', `user=${user}`, 'sys_id')).toEqual([]);
    }, 120000);
    const roles = async (): Promise<string[]> => (await inspector.rolesOf(user)).roles.map(role => role.role);

    it('grants a role to a user once, and revokes it', async () => {
        const plan = await grants.plan({ action: 'grant', role: first, kind: 'user', recipients: [name] });
        expect(plan).toMatchObject({ changes: [{ sysId: user, name }], skipped: [], reaches: 1 });
        expect(await grants.apply(plan)).toMatchObject({ changed: [{ sysId: user }], failed: [] });
        await expect(grants.apply(plan)).rejects.toMatchObject({ reason: 'changed_since' });
        expect(await grants.plan({ action: 'grant', role: first, kind: 'user', recipients: [user] })).toMatchObject({ changes: [], skipped: [{ reason: 'already_granted' }] });
        expect(await grants.apply(await grants.plan({ action: 'revoke', role: first, kind: 'user', recipients: [user] }))).toMatchObject({ changed: [{}], failed: [] });
        expect((await inspector.rolesOf(user, first)).roles).toEqual([]);
    }, 120000);

    it('grants a role to a group, which reaches its child groups', async () => {
        const plan = await grants.plan({ action: 'grant', role: first, kind: 'group', recipients: [name] });
        expect(plan).toMatchObject({ changes: [{ sysId: parent }], reaches: 1 });
        expect(await grants.apply(plan)).toMatchObject({ changed: [{ sysId: parent }], failed: [] });
        expect((await inspector.rolesOf(user, first)).roles).toHaveLength(1);
        expect(await grants.plan({ action: 'revoke', role: first, kind: 'user', recipients: [user] })).toMatchObject({ skipped: [{ reason: 'inherited_only' }] });
        expect(await grants.plan({ action: 'revoke', role: first, kind: 'group', recipients: [child] })).toMatchObject({ changes: [], skipped: [{ reason: 'inherited_only' }] });
    }, 120000);

    it('puts a role into another one, captured, and takes it out', async () => {
        const plan = await grants.plan({ action: 'grant', role: second, kind: 'role', recipients: [first] });
        expect(plan).toMatchObject({ changes: [{ sysId: first }], reaches: 1 });
        expect(await grants.apply(plan)).toMatchObject({ changed: [{ sysId: first }], failed: [] });
        const [{ sys_id: link }] = await read('sys_user_role_contains', `role=${first}^contains=${second}`, 'sys_id');
        expect(await read('sys_update_xml', `name=sys_user_role_contains_${link}`, 'sys_id')).toHaveLength(1);
        expect((await inspector.rolesOf(user, second)).roles[0].paths[0].roles).toHaveLength(2);
        expect(await grants.apply(await grants.plan({ action: 'revoke', role: second, kind: 'role', recipients: [first] }))).toMatchObject({ changed: [{}], failed: [] });
        expect(await roles()).not.toContain((await read('sys_user_role', `sys_id=${second}`, 'name'))[0]['name']);
    }, 180000);

    it('unlocks a user', async () => {
        expect(await grants.unlockUser(name)).toMatchObject({ unlocked: false });
        await table.patch('sys_user', user, { locked_out: 'true', failed_attempts: '5' });
        expect(await grants.unlockUser(name)).toMatchObject({ unlocked: true });
        expect(await inspector.signInState(user)).toMatchObject({ verdict: 'not_blocked' });
    }, 60000);
});
