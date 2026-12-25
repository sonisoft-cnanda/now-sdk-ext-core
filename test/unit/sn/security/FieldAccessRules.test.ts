import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { FieldAccessRules } from '../../../../src/sn/security/FieldAccessRules';
import { CountRunner } from '../../../../src/sn/internal/CountRunner';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';

type Row = Record<string, string>;
let rules: Row[], roles: Row[], columns: Row[], parents: Record<string, string>, hidden: number;
let get: jest.SpiedFunction<TableAPIRequest['get']>;
const acl = (sys_id: string, name: string, extra: Row = {}): Row => ({ sys_id, name, 'operation.name': 'read', active: 'true', decision_type: 'allow', condition: '', applies_to: '', script: '', admin_overrides: 'true', ...extra });
const forField = () => new FieldAccessRules(new ServiceNowInstance({ alias: 'unit-test' })).forField('incident', 'state');
const uses = async (operation = 'read') => (await forField()).operations.find(entry => entry.operation === operation)!.rules.map(rule => `${rule.sysId} ${rule.level} ${rule.use}`);

beforeEach(() => {
    parents = { incident: 'task', task: '' };
    columns = [{ name: 'task', internal_type: 'integer' }];
    rules = [acl('any', '*'), acl('own', 'incident'), acl('up', 'task'), acl('wild', 'incident.*'), acl('field', 'incident.state'), acl('parent', 'task.state')];
    roles = [];
    hidden = 0;
    get = jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string, query: Row) => {
        const name = /^name=(.*)$/.exec(query['sysparm_query'])?.[1] ?? '';
        const result = table === 'sys_db_object' ? name in parents ? [{ name, 'super_class.name': parents[name] }] : [] : table === 'sys_dictionary' ? columns : table === 'sys_security_acl' ? rules : roles;
        return Promise.resolve({ status: 200, bodyObject: { result } });
    }) as never);
    jest.spyOn(CountRunner.prototype, 'count').mockImplementation((_table, query) => Promise.resolve(rules.filter(rule => query?.includes(`operation.name=${rule['operation.name']}^`)).length + hidden));
});
afterEach(() => jest.restoreAllMocks());

describe('FieldAccessRules', () => {
    it('uses only the nearest name, for the table and the field separately', async () => {
        expect(await uses()).toEqual(['own table used', 'up table not_used', 'any table not_used', 'field field used', 'parent field not_used', 'wild field not_used']);
    });
    it('goes further when there is nothing nearer that is active', async () => {
        rules = [acl('any', '*'), acl('own', 'incident', { active: 'false' }), acl('field', '*.*')];
        expect(await uses()).toEqual(['own table inactive', 'any table used', 'field field used']);
    });
    it('looks at allowing and denying rules separately', async () => {
        rules = [acl('own', 'incident'), acl('up', 'task', { decision_type: 'deny' }), acl('any', '*', { decision_type: 'deny' })];
        expect(await uses()).toEqual(['own table used', 'up table used', 'any table not_used']);
        expect((await forField()).operations[0].rules.map(rule => rule.decisionType)).toEqual(['allow_if', 'deny_unless', 'deny_unless']);
    });
    it('is unclear behind rules that cover only some records, and when rules are hidden', async () => {
        rules = [acl('own', 'incident', { applies_to: 'active=true' }), acl('up', 'task'), acl('any', '*')];
        expect(await uses()).toEqual(['own table used', 'up table unclear', 'any table not_used']);
        hidden = 2;
        expect(await uses()).toEqual(['own table unclear', 'up table unclear', 'any table not_used']);
        const result = await forField();
        expect(result.operations[0].hidden).toBe(2);
        expect(result.notes.join()).toContain('may not read');
    });
    it('describes a rule, and counts roles without a name', async () => {
        rules = [acl('own', 'incident', { condition: 'EQ', script: 'answer = true;', admin_overrides: 'false' })];
        roles = [{ sys_id: '1', sys_security_acl: 'own', 'sys_user_role.name': 'itil' }, { sys_id: '2', sys_security_acl: 'own', 'sys_user_role.name': '' }];
        const result = await forField();
        expect(result).toMatchObject({ definedOn: 'task', type: 'integer' });
        expect(result.operations[0].rules[0]).toMatchObject({ roles: ['itil'], hiddenRoles: 1, hasCondition: false, hasScript: true, adminOverrides: false, limited: false });
        expect(result.notes[0]).toContain('For read and write, no field rule guards incident.state');
    });
    it('asks no field rule about deleting', async () => {
        rules = [acl('own', 'incident', { 'operation.name': 'delete' }), acl('field', 'incident.state', { 'operation.name': 'delete' })];
        expect(await uses('delete')).toEqual(['own table used']);
    });
    it('refuses a missing field or table, unreadable parents, too many rules and none', async () => {
        columns = [];
        await expect(forField()).rejects.toThrow(/no field state/);
        columns = [{ name: 'task', internal_type: 'integer' }];
        rules = [];
        await expect(forField()).rejects.toThrow(/nothing is known/);
        rules = Array.from({ length: 501 }, (_, index) => acl(String(index), '*'));
        await expect(forField()).rejects.toThrow(/More than 500/);
        delete parents['task'];
        await expect(forField()).rejects.toThrow(/parent table task/);
        parents = {};
        await expect(forField()).rejects.toThrow(/no table incident/);
        get.mockClear();
        await expect(new FieldAccessRules(new ServiceNowInstance({ alias: 'unit-test' })).forField('incident', 'a^b')).rejects.toThrow(/field name/);
        expect(get).not.toHaveBeenCalled();
    });
});
