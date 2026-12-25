import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { MetadataFormWriter } from '../../../../src/sn/metadata/MetadataFormWriter';
import { RoleGrants } from '../../../../src/sn/security/RoleGrants';
import type { RoleChange } from '../../../../src/sn/security/RoleGrants';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { isPolicyRefusal, refusalFor } from '../../../../src/policy/PolicyRefusal';

const hex = (digit: string): string => digit.repeat(32);
const ROLE = hex('a'), OTHER = hex('b'), U1 = hex('1'), U2 = hex('2'), G = hex('3'), CHILD = hex('4');
type Row = Record<string, string>;
let db: Record<string, Row[]>, ignoreWrites: boolean, next: number;
let post: jest.SpiedFunction<TableAPIRequest['post']>, remove: jest.SpiedFunction<TableAPIRequest['delete']>, patch: jest.SpiedFunction<TableAPIRequest['patch']>;
let insert: jest.SpiedFunction<MetadataFormWriter['insert']>, erase: jest.SpiedFunction<MetadataFormWriter['delete']>;
let grants: RoleGrants;
const change = (extra: Partial<RoleChange> = {}): RoleChange => ({ action: 'grant', role: 'itil', kind: 'user', recipients: ['one'], ...extra });
const has = (user: string, inherited = 'false', role = ROLE) => { db['sys_user_has_role'].push({ sys_id: `${user}${inherited}${role}`.slice(0, 80), user, role, inherited }); };
/** Terms `field=value` and `fieldINa,b` on columns the row has; others are not looked at. */
const matches = (row: Row, query: string): boolean => query.split('^').every(term => {
    const [, field, operator, value] = /^([\w.]+?)(IN|=)(.*)$/.exec(term) ?? [];
    return !field || !(field in row) || (operator === '=' ? row[field] === value : value.split(',').includes(row[field]));
});

beforeEach(() => {
    db = {
        sys_user_role: [{ sys_id: ROLE, name: 'itil', elevated_privilege: 'false' }, { sys_id: OTHER, name: 'admin', elevated_privilege: 'true' }],
        sys_user: [{ sys_id: U1, user_name: 'one', locked_out: 'true' }, { sys_id: U2, user_name: 'two', locked_out: 'false' }],
        sys_user_group: [{ sys_id: G, name: 'Desk', parent: '' }, { sys_id: CHILD, name: 'Child', parent: G }],
        sys_user_grmember: [{ sys_id: '1', group: G, user: U1 }, { sys_id: '2', group: CHILD, user: U1 }, { sys_id: '3', group: CHILD, user: U2 }],
        sys_user_has_role: [], sys_group_has_role: [], sys_user_role_contains: []
    };
    ignoreWrites = false;
    next = 0;
    jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string, query: Row) => Promise.resolve({ status: 200, bodyObject: { result: db[table].filter(row => matches(row, query['sysparm_query'])).slice(0, Number(query['sysparm_limit'])) } })) as never);
    const add = (table: string, row: Row) => { if (!ignoreWrites) db[table].push({ sys_id: `new${next++}`, ...(table === 'sys_user_has_role' ? { inherited: 'false' } : { granted_by: 'not-applicable' }), ...row }); return Promise.resolve({ status: 201, bodyObject: { result: {} } }); };
    const drop = (table: string, id: string) => { if (!ignoreWrites) db[table] = db[table].filter(row => row['sys_id'] !== id); return Promise.resolve({ status: 204 }); };
    post = jest.spyOn(TableAPIRequest.prototype, 'post').mockImplementation(((table: string, _query: object, row: Row) => add(table, row)) as never);
    remove = jest.spyOn(TableAPIRequest.prototype, 'delete').mockImplementation(((table: string, id: string) => drop(table, id)) as never);
    patch = jest.spyOn(TableAPIRequest.prototype, 'patch').mockImplementation(((table: string, id: string, row: Row) => { if (!ignoreWrites) Object.assign(db[table].find(entry => entry['sys_id'] === id)!, row); return Promise.resolve({ status: 200 }); }) as never);
    insert = jest.spyOn(MetadataFormWriter.prototype, 'insert').mockImplementation(((table: string, { fields }: { fields: Row }) => add(table, fields)) as never);
    erase = jest.spyOn(MetadataFormWriter.prototype, 'delete').mockImplementation(((table: string, id: string) => drop(table, id)) as never);
    grants = new RoleGrants(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());

describe('plan', () => {
    it('leaves out who has it directly, and changes nothing', async () => {
        has(U1);
        has(U2, 'true');
        expect(await grants.plan(change({ recipients: ['one', 'two', U2] }))).toMatchObject({ role: { name: 'itil' }, changes: [{ sysId: U2, name: 'two' }], skipped: [{ sysId: U1, reason: 'already_granted' }], reaches: 1, warnings: [] });
        expect(await grants.plan(change({ action: 'revoke', recipients: ['one', 'two'] }))).toMatchObject({ changes: [{ sysId: U1 }], skipped: [{ sysId: U2, reason: 'inherited_only' }] });
        db['sys_user_has_role'] = [];
        expect((await grants.plan(change({ action: 'revoke' }))).skipped).toMatchObject([{ reason: 'not_granted' }]);
        for (const write of [post, remove, patch, insert, erase]) expect(write).not.toHaveBeenCalled();
    });
    it('counts everyone a group reaches once, and a role\'s holders', async () => {
        expect((await grants.plan(change({ kind: 'group', recipients: ['Desk'] }))).reaches).toBe(2);
        has(U1, 'false', OTHER);
        expect((await grants.plan(change({ kind: 'role', recipients: ['admin'] }))).reaches).toBe(1);
        db['sys_user_group'].push(...Array.from({ length: 100 }, (_, index) => ({ sys_id: String(index), name: 'x', parent: CHILD })));
        expect(await grants.plan(change({ kind: 'group', recipients: ['Desk'] }))).toMatchObject({ reaches: null, warnings: [expect.stringContaining('Not everyone')] });
    });
    it('a child group has its parent\'s role only through the parent', async () => {
        db['sys_group_has_role'] = [{ sys_id: 'p', group: G, role: ROLE, granted_by: 'not-applicable' }, { sys_id: 'c', group: CHILD, role: ROLE, granted_by: G }];
        expect(await grants.plan(change({ action: 'revoke', kind: 'group', recipients: ['Desk', 'Child'] }))).toMatchObject({ changes: [{ sysId: G }], skipped: [{ sysId: CHILD, reason: 'inherited_only' }] });
    });
    it('warns about roles that give everything', async () => {
        expect((await grants.plan(change({ role: 'admin' }))).warnings.join()).toMatch(/whole instance.*elevated role/);
    });
    it('refuses what is not a change, or not one record', async () => {
        await expect(grants.plan(change({ recipients: [] }))).rejects.toThrow(/1 to 100/);
        await expect(grants.plan(change({ kind: 'x' as never }))).rejects.toThrow(/user, group or role/);
        await expect(grants.plan(change({ role: 'a^ORb' }))).rejects.toThrow(/not usable/);
        await expect(grants.plan(change({ kind: 'role', recipients: ['itil'] }))).rejects.toThrow(/contain itself/);
        await expect(grants.plan(change({ recipients: ['nobody'] }))).rejects.toMatchObject({ reason: 'not_found' });
        db['sys_user_group'].push({ sys_id: 'x', name: 'Desk', parent: '' });
        await expect(grants.plan(change({ kind: 'group', recipients: ['Desk'] }))).rejects.toThrow(/use the sys_id/);
    });
});

describe('apply', () => {
    it.each<[RoleChange['kind'], string, string]>([['user', 'one', 'sys_user_has_role'], ['group', 'Desk', 'sys_group_has_role'], ['role', 'admin', 'sys_user_role_contains']])('grants and revokes for a %s', async (kind, recipient, table) => {
        expect(await grants.apply(await grants.plan(change({ kind, recipients: [recipient] })), { updateSet: U1 })).toMatchObject({ changed: [{}], failed: [] });
        expect(db[table]).toHaveLength(1);
        expect(await grants.apply(await grants.plan(change({ action: 'revoke', kind, recipients: [recipient] })), { updateSet: U1 })).toMatchObject({ changed: [{}], failed: [] });
        expect(db[table]).toEqual([]);
        if (kind === 'role') {
            expect(insert).toHaveBeenCalledWith(table, { scope: 'global', updateSet: U1, fields: { role: OTHER, contains: ROLE } });
            expect(erase.mock.calls[0][2]).toMatchObject({ confirm: { table, sysId: 'new0' }, updateSet: U1 });
            expect(post).not.toHaveBeenCalled();
        } else {
            expect(insert).not.toHaveBeenCalled();
        }
    });
    it('revokes only what was given directly', async () => {
        has(U1);
        has(U1, 'true');
        const plan = await grants.plan(change({ action: 'revoke' }));
        expect(await grants.apply(plan)).toMatchObject({ changed: [{ sysId: U1 }] });
        expect(remove).toHaveBeenCalledTimes(1);
        expect(db['sys_user_has_role']).toMatchObject([{ inherited: 'true' }]);
    });
    it('refuses a plan that no longer holds, before anything is written', async () => {
        const plan = await grants.plan(change());
        has(U1);
        await expect(grants.apply(plan)).rejects.toMatchObject({ reason: 'changed_since' });
        const group = await grants.plan(change({ kind: 'group', recipients: ['Desk'] }));
        db['sys_user_grmember'].push({ sys_id: '9', group: G, user: hex('9') });
        await expect(grants.apply(group)).rejects.toMatchObject({ reason: 'changed_since' });
        await expect(grants.apply(await grants.plan(change()))).rejects.toMatchObject({ reason: 'nothing_to_do' });
        expect(post).not.toHaveBeenCalled();
    });
    it('believes the rows, not the answer', async () => {
        ignoreWrites = true;
        expect(await grants.apply(await grants.plan(change()))).toMatchObject({ changed: [], failed: [{ sysId: U1, reason: expect.stringContaining('not there') }] });
    });
    it('goes on after a failure, but not after a policy refusal', async () => {
        post.mockRejectedValueOnce(new Error('no'));
        expect(await grants.apply(await grants.plan(change({ recipients: ['one', 'two'] })))).toMatchObject({ changed: [{ sysId: U2 }], failed: [{ sysId: U1, reason: 'no' }] });
        db['sys_user_has_role'] = [];
        post.mockRejectedValueOnce(refusalFor('write', 'test'));
        expect(isPolicyRefusal(await grants.apply(await grants.plan(change({ recipients: ['one', 'two'] }))).catch((e: unknown) => e))).toBe(true);
        expect(db['sys_user_has_role']).toEqual([]);
    });
});

describe('unlockUser', () => {
    it('unlocks a locked user, and reads it back', async () => {
        expect(await grants.unlockUser('one')).toEqual({ user: { sysId: U1, name: 'one' }, unlocked: true });
        expect(patch).toHaveBeenCalledWith('sys_user', U1, { locked_out: 'false', failed_attempts: '0' }, true);
        patch.mockClear();
        expect(await grants.unlockUser('two')).toMatchObject({ unlocked: false });
        expect(patch).not.toHaveBeenCalled();
        db['sys_user'][0]['locked_out'] = 'true';
        ignoreWrites = true;
        await expect(grants.unlockUser('one')).rejects.toMatchObject({ reason: 'not_applied' });
        db['sys_user'][0]['locked_out'] = '';
        await expect(grants.unlockUser('one')).rejects.toThrow(/cannot be read/);
    });
});
