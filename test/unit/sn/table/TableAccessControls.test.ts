import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { refusalFor } from '../../../../src/policy/PolicyRefusal';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAccessControls } from '../../../../src/sn/table/TableAccessControls';
import { TableAccessResult, TableAcl } from '../../../../src/sn/table/TableAccessModels';
import { TableReader } from '../../../../src/sn/table/internal/TableReader';
import { FakeInstance, fakeTableApi, id, Row, tableRows } from './fixtures/fakeTableApi';

const CONDITION = 'caller_id=javascript:gs.getUserID()';
const SCRIPT = 'answer = gs.hasRole("itil") && current.active;';
const NAMES = ['read', 'write', 'create', 'delete', 'record', 'ui_page', 'rest_endpoint'];

let fake: FakeInstance;
let next = 7000;
/** The sys_id of an operation or type, by its name. */
const ref = (name: string): string => id(100 + NAMES.indexOf(name));
const acl = (name: string, operation = 'read', extra: Row = {}): Row => ({
    sys_id: id(next++), name, operation: ref(operation), 'operation.name': operation, type: ref('record'), 'type.name': 'record',
    active: 'true', admin_overrides: 'true', advanced: 'false', condition: '', script: '', ...extra
});
/** Adds an ACL with its roles to the instance. */
const add = (name: string, operation = 'read', roles: string[] = [], extra: Row = {}): Row => {
    const row = acl(name, operation, extra);
    fake.rows.sys_security_acl.push(row);
    for (const role of roles) fake.rows.sys_security_acl_role.push({ sys_id: id(next++), sys_security_acl: row.sys_id, sys_user_role: id(next++), 'sys_user_role.name': role });
    return row;
};
const read = async (table = 'incident', options = {}): Promise<TableAccessResult> => new TableAccessControls({} as ServiceNowInstance).read(table, options);
const listed = (result: TableAccessResult): string[] => result.acls.map(entry => `${entry.name}/${entry.operation}`);
/** The reads for the table and its parents, without the one for the rules named for every table. */
const chainCalls = () => fake.callsTo('sys_security_acl').filter(call => !call.query.startsWith('name=*'));
const named = (result: TableAccessResult, name: string, operation = 'read'): TableAcl => result.acls.find(entry => entry.name === name && entry.operation === operation)!;
/** An instance that ignores one term of every query, as it does for a column it does not have. */
const ignoring = (term: string): void => {
    const spy = jest.mocked(TableAPIRequest.prototype.get);
    const answer = spy.getMockImplementation()!;
    spy.mockImplementation((table: string, params: object) => {
        const query = params as { sysparm_query?: string };
        return answer(table, { ...query, sysparm_query: (query.sysparm_query ?? '').replace(term, '') });
    });
};

beforeEach(() => {
    jest.restoreAllMocks();
    next = 7000;
    fake = fakeTableApi({
        sys_db_object: tableRows(['u_major_incident', 'incident', 'task'], ['change_request', 'task'], ['task_sla']),
        sys_security_acl: [], sys_security_acl_role: []
    });
});

describe('TableAccessControls', () => {
    describe('the table\'s own ACLs', () => {
        it('returns table-level, * and field ACLs with operation and type by name and the role names sorted', async () => {
            const table = add('incident', 'read', ['sn_incident_read', 'itil']);
            add('incident.*', 'write', ['itil']);
            add('incident.number', 'write', [], { admin_overrides: 'false' });
            const result = await read('incident', { includeInherited: false });
            expect(result.acls).toEqual([
                { sysId: table.sys_id, name: 'incident', table: 'incident', inherited: false, operation: 'read', type: 'record', active: true,
                    roles: ['itil', 'sn_incident_read'], hasCondition: false, hasScript: false, adminOverrides: true, shadowed: false },
                expect.objectContaining({ name: 'incident.*', table: 'incident', field: '*', operation: 'write', type: 'record', roles: ['itil'] }),
                expect.objectContaining({ name: 'incident.number', table: 'incident', field: 'number', operation: 'write', roles: [], adminOverrides: false })
            ]);
            expect(result.acls[0]).not.toHaveProperty('field');
            expect(result).toMatchObject({ table: 'incident', status: 'complete', warnings: [] });
        });

        it('orders them table-level, then *, then fields by name, then by operation', async () => {
            add('incident.state', 'write');
            add('incident.number', 'write');
            add('incident.number', 'read');
            add('incident.*', 'read');
            add('incident', 'write');
            add('incident', 'delete');
            add('task.*', 'read');
            add('task', 'create');
            expect(listed(await read())).toEqual([
                'incident/delete', 'incident/write', 'incident.*/read', 'incident.number/read', 'incident.number/write', 'incident.state/write',
                'task/create', 'task.*/read'
            ]);
        });

        it('asks for operation, type and role names by dot-walking, in one ACL read for the chain and one role read', async () => {
            add('incident', 'read', ['itil']);
            add('task', 'read', ['itil']);
            await read();
            const [acls, wildcard] = fake.callsTo('sys_security_acl');
            // The second read is for the rules named for every table.
            expect(fake.callsTo('sys_security_acl')).toHaveLength(2);
            expect(wildcard.query).toBe('name=*^ORnameSTARTSWITH*.^active=true^type.name=record^ORDERBYsys_id');
            expect(acls.query).toBe('name=incident^ORnameSTARTSWITHincident.^ORname=task^ORnameSTARTSWITHtask.^active=true^type.name=record^ORDERBYsys_id');
            expect(acls.fields).toEqual(expect.arrayContaining(['sys_id', 'name', 'operation.name', 'type.name', 'active']));
            const roles = fake.callsTo('sys_security_acl_role');
            expect(roles).toHaveLength(1);
            expect(roles[0].query).toContain(`sys_security_aclIN${fake.rows.sys_security_acl.map(row => row.sys_id).sort().join(',')}`);
            expect(roles[0].fields).toEqual(expect.arrayContaining(['sys_security_acl', 'sys_user_role.name']));
        });

        it('reads stored values returned as reference objects', async () => {
            add('incident', 'read', [], { active: { value: 'true', link: 'x' }, operation: { value: ref('read'), link: 'x' } });
            ignoring('^active=true');
            expect((await read()).acls).toEqual([expect.objectContaining({ name: 'incident', active: true, operation: 'read' })]);
        });
    });

    describe('inherited ACLs', () => {
        it('includes the ACLs named for every ancestor, marked inherited, the table\'s own first', async () => {
            add('task.number', 'write');
            add('task', 'read');
            add('incident', 'write');
            add('u_major_incident.u_bridge', 'read');
            const result = await read('u_major_incident');
            expect(result.searched).toEqual(['u_major_incident', 'incident', 'task']);
            expect(result.acls.map(entry => [entry.name, entry.table, entry.inherited])).toEqual([
                ['u_major_incident.u_bridge', 'u_major_incident', false], ['incident', 'incident', true], ['task', 'task', true], ['task.number', 'task', true]
            ]);
            // Asked about the parent, the child's ACLs are not there.
            expect(listed(await read('task'))).toEqual(['task/read', 'task.number/write']);
        });

        it('with includeInherited false searches the table only, and nothing is shadowed', async () => {
            add('incident.number', 'read');
            add('task.number', 'read');
            add('task', 'read');
            const result = await read('incident', { includeInherited: false });
            expect(result.searched).toEqual(['incident']);
            expect(listed(result)).toEqual(['incident.number/read']);
            expect(result.counts).toMatchObject({ total: 1, shadowed: 0, byTable: [{ table: 'incident', count: 1, inherited: false }] });
        });

        it('with includeInherited false, a rule of a parent still stands in front of the * rule', async () => {
            add('incident', 'read');
            const parent = add('task', 'write', ['itil']);
            add('task.*', 'write');
            for (const operation of ['read', 'write', 'delete']) add('*', operation);
            add('*.*', 'write');
            const own = await read('incident', { includeInherited: false });
            expect(listed(own)).toEqual(['incident/read']);
            expect(own.counts.total).toBe(1);
            expect(own.wildcard).toEqual((await read('incident')).wildcard);
            expect(own.wildcard).toMatchObject({ tableOperations: ['delete'], fieldOperations: [] });
            expect(own.wildcard!.acls.find(entry => entry.name === '*' && entry.operation === 'write')).toMatchObject({ shadowed: true, shadowedBy: 'task' });
            // The parent's roles are not asked for: it is not returned.
            expect(fake.callsTo('sys_security_acl_role')[0].query).not.toContain(String(parent.sys_id));
        });

        it('with neither inherited nor * rules asked for, reads the table\'s own only', async () => {
            await read('incident', { includeInherited: false, includeWildcard: false });
            expect(fake.callsTo('sys_security_acl').map(call => call.query)).toEqual(['name=incident^ORnameSTARTSWITHincident.^active=true^type.name=record^ORDERBYsys_id']);
        });

        it('says whether the roles were all read', async () => {
            add('incident', 'read', ['itil']);
            expect((await read()).rolesRead).toBe('complete');
            fake.failures.sys_security_acl_role = 403;
            expect(await read()).toMatchObject({ rolesRead: 'failed', acls: [{ roles: [] }] });
            delete fake.failures.sys_security_acl_role;
            const readAll = TableReader.prototype.readAll;
            jest.spyOn(TableReader.prototype, 'readAll').mockImplementation(async function (this: TableReader, table, ...rest) {
                const result = await readAll.call(this, table, ...rest);
                return table === 'sys_security_acl_role' ? { rows: [], truncated: true } : result;
            });
            expect(await read()).toMatchObject({ rolesRead: 'partial', acls: [{ roles: [] }] });
        });

        it('never returns task_sla.x or a sibling table\'s ACL for task or incident', async () => {
            add('task', 'read');
            add('task_sla', 'read');
            add('task_sla.stage', 'write');
            add('change_request', 'read');
            add('change_request.risk', 'write');
            add('incident_task.number', 'read');
            add('incident.', 'read');
            expect(listed(await read('task'))).toEqual(['task/read']);
            expect(listed(await read('incident'))).toEqual(['task/read']);
        });

        it('checks the name itself, so an instance that matches more than the prefix asked for cannot add a table', async () => {
            add('task', 'read');
            add('task_sla.stage', 'write');
            add('change_request', 'read');
            ignoring('name=incident^ORnameSTARTSWITHincident.^ORname=task^ORnameSTARTSWITHtask.^');
            expect(listed(await read())).toEqual(['task/read']);
        });
    });

    describe('shadowing', () => {
        it('marks a parent\'s ACL shadowed by the child\'s ACL for the same operation and field, and names it', async () => {
            add('incident.number', 'write');
            add('task.number', 'write');
            add('task.number', 'read');
            const result = await read();
            expect(named(result, 'task.number', 'write')).toMatchObject({ inherited: true, shadowed: true, shadowedBy: 'incident.number' });
            expect(named(result, 'task.number', 'read')).toMatchObject({ inherited: true, shadowed: false });
            expect(named(result, 'task.number', 'read')).not.toHaveProperty('shadowedBy');
            expect(named(result, 'incident.number', 'write')).toMatchObject({ inherited: false, shadowed: false });
            // Asked about the parent, nothing stands in front of its own ACL.
            expect(named(await read('task'), 'task.number', 'write').shadowed).toBe(false);
        });

        it('does not let incident.* shadow task.number: only an ACL for the same field does', async () => {
            add('incident.*', 'write');
            add('task.number', 'write');
            add('task.*', 'write');
            const result = await read();
            expect(named(result, 'task.number', 'write').shadowed).toBe(false);
            expect(named(result, 'task.*', 'write')).toMatchObject({ shadowed: true, shadowedBy: 'incident.*' });
        });

        it('lets a table-level ACL on the child shadow the parent\'s table-level ACL for the same operation only', async () => {
            add('incident', 'read');
            add('task', 'read');
            add('task', 'write');
            add('task.*', 'read');
            const result = await read();
            expect(named(result, 'task', 'read')).toMatchObject({ shadowed: true, shadowedBy: 'incident' });
            expect(named(result, 'task', 'write').shadowed).toBe(false);
            // A table-level ACL does not stand in front of a field ACL.
            expect(named(result, 'task.*', 'read').shadowed).toBe(false);
        });

        it('names the nearest ACL in a longer chain, and shadows every ACL behind it', async () => {
            add('u_major_incident', 'read');
            add('incident', 'read');
            add('incident', 'read');
            add('task', 'read');
            const result = await read('u_major_incident');
            expect(result.acls.map(entry => [entry.name, entry.shadowed, entry.shadowedBy])).toEqual([
                ['u_major_incident', false, undefined], ['incident', true, 'u_major_incident'], ['incident', true, 'u_major_incident'], ['task', true, 'u_major_incident']
            ]);
            expect(result.counts.shadowed).toBe(3);
        });

        it('does not let an inactive ACL shadow anything: the platform does not evaluate it', async () => {
            add('incident.number', 'write', [], { active: 'false' });
            add('task.number', 'write');
            const result = await read('incident', { includeInactive: true });
            expect(named(result, 'task.number', 'write').shadowed).toBe(false);
        });
    });

    describe('filters', () => {
        it('leaves inactive ACLs out by default, and returns them with active false on request', async () => {
            add('incident', 'read');
            add('incident', 'write', [], { active: 'false' });
            add('task', 'delete', [], { active: 'false' });
            expect(listed(await read())).toEqual(['incident/read']);
            const all = await read('incident', { includeInactive: true });
            expect(all.acls.map(entry => [entry.name, entry.operation, entry.active])).toEqual([
                ['incident', 'read', true], ['incident', 'write', false], ['task', 'delete', false]
            ]);
            expect(chainCalls().map(call => call.query.includes('active=true'))).toEqual([true, false]);
        });

        it('checks the active value returned, so an instance that ignores the term cannot make an inactive ACL look active', async () => {
            add('incident', 'read');
            add('incident', 'write', [], { active: 'false' });
            ignoring('^active=true');
            expect(listed(await read())).toEqual(['incident/read']);
        });

        it('leaves other ACL types out by default, and returns them with type *', async () => {
            add('incident', 'read');
            add('incident', 'read', [], { type: ref('ui_page'), 'type.name': 'ui_page' });
            add('task.do', 'read', [], { type: ref('rest_endpoint'), 'type.name': 'rest_endpoint' });
            expect((await read()).acls.map(entry => entry.type)).toEqual(['record']);
            expect((await read('incident', { type: '*' })).acls.map(entry => `${entry.name}:${entry.type}`)).toEqual(['incident:record', 'incident:ui_page', 'task.do:rest_endpoint']);
            expect((await read('incident', { type: '' })).acls).toHaveLength(3);
            expect((await read('incident', { type: 'ui_page' })).acls.map(entry => entry.type)).toEqual(['ui_page']);
            expect(chainCalls().map(call => call.query.includes('type.name='))).toEqual([true, false, false, true]);
        });

        it('checks the type returned, and does not let an ACL of another type shadow a record ACL', async () => {
            add('incident', 'read', [], { type: ref('ui_page'), 'type.name': 'ui_page' });
            add('task', 'read');
            ignoring('^type.name=record');
            expect(listed(await read())).toEqual(['task/read']);
            expect(named(await read('incident', { type: '*' }), 'task').shadowed).toBe(false);
        });

        it('rejects a type that is not a name before any request', async () => {
            await expect(read('incident', { type: 'record^ORactive=false' })).rejects.toThrow(/not an ACL type name/);
            expect(fake.calls).toHaveLength(0);
        });

        it('rejects an invalid table name before any request', async () => {
            await expect(read('incident^ORnameISNOTEMPTY')).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'not_found' } });
            await expect(read('')).rejects.toMatchObject({ name: 'TableReadError' });
            expect(fake.calls).toHaveLength(0);
        });
    });

    it('counts the ACLs by table, by level and the shadowed ones', async () => {
        add('incident', 'read');
        add('incident.*', 'read');
        add('incident.number', 'write');
        add('task', 'read');
        add('task', 'write');
        add('task.number', 'write');
        add('task.state', 'write');
        expect((await read('u_major_incident')).counts).toEqual({
            total: 7, tableLevel: 3, fieldLevel: 4, shadowed: 2,
            // The table asked about is always listed; an ancestor with no ACL is left out.
            byTable: [{ table: 'u_major_incident', count: 0, inherited: false }, { table: 'incident', count: 3, inherited: true }, { table: 'task', count: 4, inherited: true }]
        });
        expect((await read('change_request')).counts.byTable).toEqual([{ table: 'change_request', count: 0, inherited: false }, { table: 'task', count: 4, inherited: true }]);
    });

    it('says an ACL has a condition or a script, and returns the text of neither', async () => {
        add('incident', 'read', ['itil'], { condition: CONDITION });
        add('incident', 'write', [], { advanced: 'true', script: SCRIPT });
        // The platform runs a script whether or not advanced is set (KB0685247).
        add('incident', 'delete', [], { advanced: 'false', script: SCRIPT });
        add('incident', 'create', [], { condition: '  ', script: '\n' });
        add('task.number', 'write', [], { condition: CONDITION, script: SCRIPT, decision_type: 'deny' });
        const result = await read();
        expect(result.acls.map(entry => [entry.name, entry.operation, entry.hasCondition, entry.hasScript])).toEqual([
            ['incident', 'create', false, false], ['incident', 'delete', false, true], ['incident', 'read', true, false], ['incident', 'write', false, true],
            ['task.number', 'write', true, true]
        ]);
        expect(named(result, 'task.number', 'write').decisionType).toBe('deny');
        expect(named(result, 'incident')).not.toHaveProperty('decisionType');
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain('gs.');
        expect(serialized).not.toContain('answer');
        expect(serialized).not.toContain('caller_id');
        expect(Object.keys(result.acls[0]).sort()).toEqual(
            ['active', 'adminOverrides', 'hasCondition', 'hasScript', 'inherited', 'name', 'operation', 'roles', 'shadowed', 'sysId', 'table', 'type']);
    });

    describe('roles', () => {
        it('reads them in chunks of 100 ACLs, and puts each on its own ACL', async () => {
            for (let index = 0; index < 250; index++) add(`task.u_field_${String(index).padStart(3, '0')}`, 'write', [`role_${index}`]);
            const result = await read('task');
            expect(result.acls).toHaveLength(250);
            const calls = fake.callsTo('sys_security_acl_role');
            expect(calls.map(call => /IN([a-f0-9,]+)/.exec(call.query)![1].split(',').length)).toEqual([100, 100, 50]);
            expect(result.acls.every(entry => entry.roles.length === 1 && entry.roles[0] === `role_${Number(entry.field!.slice(-3))}`)).toBe(true);
            expect(result.status).toBe('complete');
        });

        it('ignores a role row of an ACL that was not asked about', async () => {
            add('incident', 'read', ['itil']);
            add('change_request', 'read', ['change_manager']);
            ignoring(`sys_security_aclIN${fake.rows.sys_security_acl[0].sys_id}`);
            expect((await read()).acls).toEqual([expect.objectContaining({ name: 'incident', roles: ['itil'] })]);
        });

        it('lists a role whose name the session may not read by its sys_id, and names it in hiddenRoles', async () => {
            const row = add('incident', 'read', ['itil', 'security_admin']);
            const hidden = fake.rows.sys_security_acl_role[1];
            delete hidden['sys_user_role.name'];
            const result = await read();
            expect(result.acls).toEqual([expect.objectContaining({ sysId: row.sys_id, roles: [hidden.sys_user_role, 'itil'] })]);
            expect(result.hiddenRoles).toEqual([hidden.sys_user_role]);
            // Every ACL was read: a missing name does not make the answer incomplete. On a real instance one such
            // role marked seven tables in eight as partial.
            expect(result.status).toBe('complete');
            expect(result.warnings).toEqual([]);
        });

        it('returns the ACLs without roles, partial and with a warning, when the roles cannot be read', async () => {
            add('incident', 'read', ['itil']);
            add('task.number', 'write', ['admin']);
            fake.failures.sys_security_acl_role = 403;
            const result = await read();
            expect(result.acls.map(entry => [entry.name, entry.roles])).toEqual([['incident', []], ['task.number', []]]);
            expect(result.status).toBe('partial');
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'permission_denied', sourceTable: 'sys_security_acl_role', message: expect.stringMatching(/without their roles/) })]);
        });

        it('leaves every ACL without roles when one chunk fails: roles on some would make the rest look unrestricted', async () => {
            for (let index = 0; index < 150; index++) add(`task.u_field_${index}`, 'write', ['itil']);
            const spy = jest.mocked(TableAPIRequest.prototype.get);
            const answer = spy.getMockImplementation()!;
            let roleReads = 0;
            spy.mockImplementation(async (table: string, params: object) => {
                if (table === 'sys_security_acl_role' && ++roleReads === 2) fake.failures.sys_security_acl_role = 500;
                return answer(table, params);
            });
            const result = await read('task');
            expect(result.acls).toHaveLength(150);
            expect(result.acls.every(entry => entry.roles.length === 0)).toBe(true);
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'request_failed', sourceTable: 'sys_security_acl_role' })]);
        });

        it('makes no role read when there are no ACLs', async () => {
            const result = await read();
            expect(result).toMatchObject({ acls: [], status: 'complete', counts: { total: 0, byTable: [{ table: 'incident', count: 0, inherited: false }] } });
            expect(fake.callsTo('sys_security_acl_role')).toHaveLength(0);
        });
    });

    describe('when a read fails', () => {
        it('throws when the ACLs cannot be read: an empty list must mean the instance returned none', async () => {
            fake.failures.sys_security_acl = 403;
            await expect(read()).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'permission_denied', sourceTable: 'sys_security_acl' } });
        });

        it('throws when the table does not exist', async () => {
            await expect(read('nope')).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'not_found' } });
            expect(fake.callsTo('sys_security_acl')).toHaveLength(0);
        });

        it('throws on an ACL row without a usable sys_id', async () => {
            add('incident', 'read', [], { sys_id: 'x^ORsys_idISNOTEMPTY' });
            await expect(read()).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'malformed_response', sourceTable: 'sys_security_acl' } });
            expect(fake.callsTo('sys_security_acl_role')).toHaveLength(0);
        });

        it('rethrows a policy refusal from any read, untouched', async () => {
            add('incident', 'read', ['itil']);
            const refusal = refusalFor('write', '--read-only', 'Remove --read-only.');
            for (const table of ['sys_db_object', 'sys_security_acl', 'sys_security_acl_role']) {
                fake.failures = { [table]: refusal };
                await expect(read()).rejects.toBe(refusal);
            }
        });

        it('rethrows an authentication failure from the role read', async () => {
            add('incident', 'read', ['itil']);
            fake.failures.sys_security_acl_role = new Error('Authentication failed (401)');
            await expect(read()).rejects.toThrow(/401/);
        });

        it('lists an ACL whose operation or type name did not come back by the sys_id, and says so', async () => {
            const row = add('incident', 'read');
            delete row['operation.name'];
            delete row['type.name'];
            ignoring('^type.name=record');
            const result = await read();
            expect(result.acls).toEqual([expect.objectContaining({ name: 'incident', operation: ref('read'), type: ref('record') })]);
            expect(result.status).toBe('partial');
            expect(result.warnings.map(warning => warning.code)).toEqual(['unsupported', 'unsupported']);
        });
    });

    it('stops at 5,000 ACLs and says the list is incomplete', async () => {
        fake.rows.sys_security_acl = Array.from({ length: 5003 }, (_unused, index) => acl(`task.u_field_${index}`, 'write'));
        const result = await read('task');
        expect(result.acls).toHaveLength(5000);
        expect(result.status).toBe('partial');
        expect(result.warnings).toEqual([expect.objectContaining({ code: 'truncated', sourceTable: 'sys_security_acl' })]);

        fake.rows.sys_security_acl.length = 5000;
        const exact = await read('task');
        expect(exact.acls).toHaveLength(5000);
        expect(exact.status).toBe('complete');
    });

    describe('rules for every table', () => {
        it('returns the rules named * and *.*, apart from the table\'s own, with their roles', async () => {
            add('incident', 'read', ['itil']);
            add('*', 'read', ['snc_internal']);
            add('*', 'delete', ['admin'], { decision_type: 'deny' });
            add('*.*', 'write', ['public']);
            const result = await read();
            expect(listed(result)).toEqual(['incident/read']);
            expect(result.counts.total).toBe(1);
            expect(result.wildcard!.acls.map(entry => `${entry.name}/${entry.operation}/${entry.roles.join('+')}`)).toEqual(['*/delete/admin', '*/read/snc_internal', '*.*/write/public']);
            expect(result.wildcard!.acls[0]).toMatchObject({ table: '*', inherited: true, decisionType: 'deny' });
            expect(result.wildcard!.acls[2]).toMatchObject({ table: '*', field: '*' });
        });

        it('says which operations they decide: the ones the table and its parents have no rule for', async () => {
            add('incident', 'read');
            add('task', 'write');
            add('incident.*', 'write');
            for (const operation of ['read', 'write', 'create', 'delete']) add('*', operation);
            add('*.*', 'write');
            add('*.*', 'create');
            const wildcard = (await read()).wildcard!;
            expect(wildcard.tableOperations).toEqual(['create', 'delete']);
            expect(wildcard.fieldOperations).toEqual(['create']);
            expect(wildcard.acls.find(entry => entry.name === '*' && entry.operation === 'read')).toMatchObject({ shadowed: true, shadowedBy: 'incident' });
            expect(wildcard.acls.find(entry => entry.name === '*' && entry.operation === 'write')).toMatchObject({ shadowed: true, shadowedBy: 'task' });
            expect(wildcard.acls.find(entry => entry.name === '*.*' && entry.operation === 'write')).toMatchObject({ shadowed: true, shadowedBy: 'incident.*' });
            expect(wildcard.acls.find(entry => entry.name === '*' && entry.operation === 'delete')!.shadowed).toBe(false);
        });

        it('does not let an inactive rule of the table stand in front of a * rule', async () => {
            add('incident', 'read', [], { active: 'false' });
            add('*', 'read');
            expect((await read('incident', { includeInactive: true })).wildcard!.tableOperations).toEqual(['read']);
        });

        it('counts the rules for one field or one field type on every table, and does not list them', async () => {
            add('*', 'read');
            add('*.state', 'query_range');
            add('*.[condition_string]', 'write', [], { decision_type: 'deny' });
            const wildcard = (await read()).wildcard!;
            expect(wildcard.acls.map(entry => entry.name)).toEqual(['*']);
            expect(wildcard.others).toBe(2);
        });

        it('leaves out a rule of another type, an inactive one, and a row the query should not have returned', async () => {
            add('*', 'read');
            add('*', 'read', [], { type: ref('ui_page'), 'type.name': 'ui_page' });
            add('*', 'write', [], { active: 'false' });
            ignoring('^active=true');
            ignoring('^type.name=record');
            expect((await read()).wildcard!.acls.map(entry => `${entry.operation}:${entry.type}`)).toEqual(['read:record']);
        });

        it('is left out when not asked for, with one read fewer', async () => {
            add('*', 'read');
            const result = await read('incident', { includeWildcard: false });
            expect(result.wildcard).toBeUndefined();
            expect(fake.callsTo('sys_security_acl')).toHaveLength(1);
        });

        it('is absent with a warning when it cannot be read, and the table\'s own rules are still returned', async () => {
            add('incident', 'read', ['itil']);
            const get = jest.mocked(TableAPIRequest.prototype.get);
            const answer = get.getMockImplementation()!;
            get.mockImplementation((table: string, params: object) => ((params as { sysparm_query?: string }).sysparm_query ?? '').startsWith('name=*')
                ? Promise.resolve({ status: 403, bodyObject: {} } as never) : answer(table, params));
            const result = await read();
            expect(listed(result)).toEqual(['incident/read']);
            expect(result.wildcard).toBeUndefined();
            expect(result.status).toBe('partial');
            expect(result.warnings[0].message).toContain('The rules named * and *.*, which are for every table, are not listed.');
        });
    });
});
