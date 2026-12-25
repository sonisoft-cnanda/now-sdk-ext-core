import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { RoleInspector } from '../../../../src/sn/security/RoleInspector';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { ServiceNowRequest } from '../../../../src/comm/http/ServiceNowRequest';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';

const USER = 'a'.repeat(32), ROLE = 'b'.repeat(32);
type Row = Record<string, string>;
let tables: Record<string, Row[]>, answer: { user_name: unknown; from_role: unknown; from_group: unknown } | Error;
let get: jest.SpiedFunction<TableAPIRequest['get']>;
let inspector: RoleInspector;
const grant = (user: string, inherited: string, extra: Row = {}): Row => ({ sys_id: `${user}${inherited}`, role: ROLE, user, 'user.user_name': user, 'user.name': user, 'user.active': 'true', inherited, ...extra });

beforeEach(() => {
    SessionManager.resetInstance();
    tables = {
        sys_user: [{ sys_id: USER, user_name: 'abel.tuter', name: 'Abel', active: 'true', locked_out: 'false', password_needs_reset: 'false', web_service_access_only: 'false', internal_integration_user: 'false', failed_attempts: '', last_login_time: 't' }],
        sys_user_role: [{ sys_id: ROLE, name: 'itil' }], sys_user_has_role: [], sysevent: []
    };
    answer = { user_name: 'abel.tuter', from_role: ['/itil', '/admin/itil', ''], from_group: ['[Desk [A]/x]/itil/reader', '[Desk]/itil'] };
    get = jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string, query: Row) => Promise.resolve({ status: 200, bodyObject: { result: tables[table].slice(0, Number(query['sysparm_limit'])) } })) as never);
    jest.spyOn(ServiceNowRequest.prototype, 'get').mockImplementation((() => answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ status: 200, bodyObject: { result: answer } })) as never);
    inspector = new RoleInspector(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());

describe('rolesOf', () => {
    it('gives every way to each role, shortest first', async () => {
        expect(await inspector.rolesOf('abel.tuter')).toEqual({ user: { sysId: USER, userName: 'abel.tuter' }, roles: [
            { role: 'itil', direct: true, paths: [{ group: null, roles: ['itil'] }, { group: 'Desk', roles: ['itil'] }, { group: null, roles: ['admin', 'itil'] }] },
            { role: 'reader', direct: false, paths: [{ group: 'Desk [A]/x', roles: ['itil', 'reader'] }] }] });
        expect((await inspector.rolesOf(USER, 'itil')).roles.map(role => role.role)).toEqual(['itil']);
    });
    it('does not take an answer about nobody, or one it does not understand, for "no roles"', async () => {
        answer = { user_name: '', from_role: [], from_group: [] };
        await expect(inspector.rolesOf(USER)).rejects.toThrow(/no usable answer/);
        answer = { user_name: 'abel.tuter', from_role: ['itil'], from_group: [] };
        await expect(inspector.rolesOf(USER)).rejects.toThrow(/not understood/);
        answer = new Error('Request failed with status 403');
        await expect(inspector.rolesOf(USER)).rejects.toThrow(/user_admin/);
    });
    it('refuses an unknown user or role, and a name that is a query', async () => {
        await expect(inspector.rolesOf('a^ORb')).rejects.toThrow(/not usable/);
        await expect(inspector.rolesOf(' ')).rejects.toThrow(/missing/);
        expect(get).not.toHaveBeenCalled();
        tables['sys_user_role'] = [];
        await expect(inspector.rolesOf(USER, 'nope')).rejects.toThrow(/no single role/);
        tables['sys_user'] = [];
        await expect(inspector.rolesOf(USER)).rejects.toThrow(/no single user/);
    });
});

describe('holdersOf', () => {
    it('counts a user once, given directly, inherited, or both', async () => {
        tables['sys_user_has_role'] = [grant('a', 'false'), grant('a', 'true'), grant('b', 'true', { 'user.active': '' }), grant('c', 'false', { 'user.active': 'false' })];
        const result = await inspector.holdersOf('itil');
        expect(result).toMatchObject({ total: 3, hasMore: false });
        expect(result.holders.map(({ userName, active, direct, inherited }) => [userName, active, direct, inherited])).toEqual([['a', true, true, true], ['b', null, false, true], ['c', false, true, false]]);
        expect(await inspector.holdersOf('itil', { limit: 2 })).toMatchObject({ total: 3, hasMore: true, holders: [{}, {}] });
        await inspector.holdersOf(ROLE, { directOnly: true });
        expect((get.mock.calls.at(-1)![1] as Row)['sysparm_query']).toContain('^inherited=false^');
    });
    it('gives no total when there are too many, and rejects another role\'s rows', async () => {
        tables['sys_user_has_role'] = Array.from({ length: 5001 }, (_, index) => grant(`u${index}`, 'false'));
        expect(await inspector.holdersOf('itil')).toMatchObject({ total: null, hasMore: true });
        tables['sys_user_has_role'] = [grant('a', 'false', { role: USER })];
        await expect(inspector.holdersOf('itil')).rejects.toThrow(/no usable answer/);
    });
});

describe('signInState', () => {
    it.each<[Row, string, string[]]>([
        [{}, 'not_blocked', []], [{ active: 'false' }, 'blocked', ['inactive']], [{ locked_out: 'true', failed_attempts: '5' }, 'blocked', ['locked_out']], [{ password_needs_reset: 'true' }, 'limited', ['password_reset_required']],
        [{ web_service_access_only: 'true', internal_integration_user: 'true' }, 'limited', ['web_services_only', 'integration_user']], [{ failed_attempts: '2', last_login_time: '' }, 'not_blocked', ['failed_attempts', 'never_signed_in']]
    ])('%j is %s', async (extra, verdict, facts) => {
        Object.assign(tables['sys_user'][0], extra);
        const state = await inspector.signInState(USER);
        expect([state.verdict, state.findings.map(finding => finding.fact)]).toEqual([verdict, facts]);
    });
    it('a flag that cannot be read is not one that is not set', async () => {
        delete tables['sys_user'][0]['locked_out'];
        await expect(inspector.signInState(USER)).rejects.toThrow(/locked_out .* cannot be read/);
    });
    it('lists failed sign-ins of this user only', async () => {
        tables['sysevent'] = [{ parm1: 'Abel.Tuter', parm2: '10.0.0.1', sys_created_on: 't' }, { parm1: 'other', parm2: 'x', sys_created_on: 't' }];
        expect((await inspector.signInState(USER)).failedSignIns).toEqual([{ on: 't', from: '10.0.0.1' }]);
    });
});
