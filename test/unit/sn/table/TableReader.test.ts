import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableReader } from '../../../../src/sn/table/internal/TableReader';
import { refusalFor } from '../../../../src/policy/PolicyRefusal';
import { FakeInstance, fakeTableApi, id } from './fixtures/fakeTableApi';

let fake: FakeInstance;
let reader: TableReader;
const rows = (count: number) => Array.from({ length: count }, (_unused, index) => ({ sys_id: id(index + 1), name: `row_${index}` }));

beforeEach(() => {
    jest.restoreAllMocks();
    fake = fakeTableApi({ t: rows(1300) });
    reader = new TableReader({} as ServiceNowInstance);
});

describe('TableReader', () => {
    it('asks for stored values, explicit fields and no reference links', async () => {
        const get = jest.mocked((await import('../../../../src/comm/http/TableAPIRequest')).TableAPIRequest.prototype.get);
        await reader.read('t', 'name=row_1', ['name'], 5);
        expect(get.mock.calls[0][1]).toMatchObject({ sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true', sysparm_fields: 'name', sysparm_limit: 5 });
    });

    it('makes one request for the same read, and another for a different one', async () => {
        await Promise.all([reader.read('t', '', ['name'], 5), reader.read('t', '', ['name'], 5)]);
        expect(fake.calls).toHaveLength(1);
        await reader.read('t', '', ['name'], 6);
        expect(fake.calls).toHaveLength(2);
    });

    it('asks again after a failure: only an answer is kept', async () => {
        fake.failures.t = 500;
        await expect(reader.read('t', '', ['name'], 5)).rejects.toThrow('HTTP 500');
        delete fake.failures.t;
        expect(await reader.read('t', '', ['name'], 5)).toHaveLength(5);
    });

    describe('readAll', () => {
        it('reads every row in pages ordered by sys_id', async () => {
            const result = await reader.readAll('t', '', ['name']);
            expect(result.rows).toHaveLength(1300);
            expect(result.truncated).toBe(false);
            expect(fake.calls.map(call => call.offset)).toEqual([0, 500, 1000]);
            expect(fake.calls.every(call => call.query.endsWith('ORDERBYsys_id') && call.fields.includes('sys_id'))).toBe(true);
        });

        it('stops at max and says rows were left behind', async () => {
            const result = await reader.readAll('t', '', ['name'], { max: 1000 });
            expect(result.rows).toHaveLength(1000);
            expect(result.truncated).toBe(true);
        });

        it('says so too when max is not a multiple of the page size', async () => {
            // The last page is asked for with a smaller limit. Comparing its length with the page size called a
            // full last page "short", and reported a cut-off result as complete.
            const result = await reader.readAll('t', '', ['name'], { max: 1200, pageSize: 500 });
            expect(result.rows).toHaveLength(1200);
            expect(result.truncated).toBe(true);
        });

        it('goes on past a window with hidden rows: a short page is not the end', async () => {
            // As the instance does it: the limit first, then the rows this user may not read are left out; the total
            // counts them. Here every tenth row is hidden, so no page is full.
            const get = jest.mocked((await import('../../../../src/comm/http/TableAPIRequest')).TableAPIRequest.prototype.get);
            const everything = rows(1300);
            get.mockImplementation((async (_table: string, params: { sysparm_limit: number; sysparm_offset: number }) => ({
                status: 200, headers: { 'x-total-count': '1300' },
                bodyObject: { result: everything.slice(params.sysparm_offset, params.sysparm_offset + params.sysparm_limit).filter((_row, index) => index % 10 !== 0) }
            })) as never);
            const result = await new TableReader({} as ServiceNowInstance).readAll('t', '', ['name']);
            expect(result.rows).toHaveLength(1170);
            expect(result.truncated).toBe(false);
            expect(get.mock.calls.map(call => (call[1] as { sysparm_offset: number }).sysparm_offset)).toEqual([0, 500, 1000]);
            // The number of matches is asked for only where it is used.
            expect(get.mock.calls[0][1]).not.toHaveProperty('sysparm_no_count');
        });

        it('asks for the number of matches even when the same window was read without it', async () => {
            const get = jest.mocked((await import('../../../../src/comm/http/TableAPIRequest')).TableAPIRequest.prototype.get);
            const fresh = new TableReader({} as ServiceNowInstance);
            await fresh.read('t', 'ORDERBYsys_id', ['sys_id', 'name'], 500, 0);
            await fresh.readAll('t', '', ['name']);
            expect(get.mock.calls[0][1]).toHaveProperty('sysparm_no_count');
            expect(get.mock.calls[1][1]).not.toHaveProperty('sysparm_no_count');
        });

        it('counts the rows this user may not read, and is cut short by the total, not by a look at one row', async () => {
            fake.hidden = (_table, row) => row.name === 'row_1000' || row.name === 'row_3';
            expect(await reader.readAll('t', '', ['name'])).toMatchObject({ truncated: false, hidden: 2 });
            // The row at `max` is a hidden one: reading it alone found nothing and called the list complete.
            expect(await new TableReader({} as ServiceNowInstance).readAll('t', '', ['name'], { max: 1000 })).toMatchObject({ truncated: true, hidden: 1 });
        });

        it('is not truncated when exactly max rows exist', async () => {
            fake.rows.t = rows(1000);
            expect(await new TableReader({} as ServiceNowInstance).readAll('t', '', ['name'], { max: 1000 })).toMatchObject({ truncated: false });
        });
    });

    describe('a failed read', () => {
        it('is a TableReadError with a code for the status, never an empty result', async () => {
            for (const [status, code] of [[403, 'permission_denied'], [404, 'not_found'], [500, 'request_failed']] as const) {
                fake.failures.t = status;
                await expect(new TableReader({} as ServiceNowInstance).read('t', '', ['name'], 1)).rejects.toMatchObject({ name: 'TableReadError', warning: { code, sourceTable: 't' } });
            }
        });

        it('is fatal on 401', async () => {
            fake.failures.t = 401;
            await expect(reader.read('t', '', ['name'], 1)).rejects.toThrow(/Authentication failed \(401\)/);
        });

        it('becomes a warning through warning(), except a policy refusal and a lost connection, which are rethrown', async () => {
            fake.failures.t = 403;
            const denied = await reader.read('t', '', ['name'], 1).catch(error => error);
            expect(reader.warning(denied, 't')).toMatchObject({ code: 'permission_denied' });
            expect(reader.warning(new Error('weird'), 't')).toMatchObject({ code: 'request_failed', sourceTable: 't' });
            const refusal = refusalFor('write', '--read-only', 'Remove --read-only.');
            expect(() => reader.warning(refusal)).toThrow(refusal);
            expect(() => reader.warning(new Error('socket hang up'))).toThrow(/socket hang up/);
        });
    });

    describe('prime', () => {
        const META = id(900), SCRIPT = id(901), ACTION = id(902), ROLE = id(903);
        beforeEach(() => {
            fake.rows.sys_db_object = [
                { sys_id: META, name: 'sys_metadata', super_class: '' },
                { sys_id: SCRIPT, name: 'sys_script', super_class: META },
                { sys_id: ACTION, name: 'sys_ui_action', super_class: { link: 'x', value: META } },
                { sys_id: ROLE, name: 'sys_ui_action_role', super_class: '' },
                { sys_id: id(904), name: 'unrelated', super_class: '' }
            ];
            fake.rows.sys_dictionary = [
                { name: 'sys_metadata', element: 'sys_scope' }, { name: 'sys_metadata', element: 'sys_name' }, { name: 'sys_metadata', element: '' },
                { name: 'sys_script', element: 'collection' }, { name: 'sys_script', element: 'when' },
                { name: 'sys_ui_action', element: 'table' }, { name: 'sys_ui_action_role', element: 'sys_ui_action' },
                { name: 'unrelated', element: 'secret' }
            ];
        });

        it('reads the columns of several tables, inherited ones included, in three requests', async () => {
            await reader.prime(['sys_script', 'sys_ui_action', 'sys_ui_action_role']);
            expect(fake.calls.map(call => call.table)).toEqual(['sys_db_object', 'sys_db_object', 'sys_dictionary']);
            expect([...reader.inventory('sys_script')!].sort()).toEqual(['collection', 'sys_id', 'sys_name', 'sys_scope', 'when']);
            expect([...reader.inventory('sys_ui_action')!].sort()).toEqual(['sys_id', 'sys_name', 'sys_scope', 'table']);
            expect([...reader.inventory('sys_ui_action_role')!].sort()).toEqual(['sys_id', 'sys_ui_action']);
        });

        it('knows nothing about a table it was not asked about', async () => {
            await reader.prime(['sys_script']);
            expect(reader.inventory('unrelated')).toBeUndefined();
            expect(reader.inventory('sys_metadata')).toBeUndefined();
        });

        it('leaves out a table that does not exist, and still reads the others', async () => {
            await reader.prime(['sys_script', 'sttrm_model']);
            expect(reader.inventory('sttrm_model')).toBeUndefined();
            expect(reader.inventory('sys_script')).toBeDefined();
        });

        it('leaves out a table whose parent was not returned: its columns are then not all known', async () => {
            fake.rows.sys_db_object = fake.rows.sys_db_object.filter(row => row.name !== 'sys_metadata');
            await reader.prime(['sys_script', 'sys_ui_action_role']);
            expect(reader.inventory('sys_script')).toBeUndefined();
            expect(reader.inventory('sys_ui_action_role')).toBeDefined();
        });

        it('leaves out a table that came back without its parent field, or whose parent did', async () => {
            delete fake.rows.sys_db_object.find(row => row.name === 'sys_metadata')!.super_class;
            await reader.prime(['sys_script', 'sys_ui_action_role']);
            expect(reader.inventory('sys_script')).toBeUndefined();
            expect(reader.inventory('sys_ui_action_role')).toBeDefined();
        });

        it('counts only dictionary rows of the tables asked about, whatever the instance returns', async () => {
            const get = jest.mocked((await import('../../../../src/comm/http/TableAPIRequest')).TableAPIRequest.prototype.get);
            const answer = get.getMockImplementation()!;
            // An instance that ignored the query would return every dictionary row.
            get.mockImplementation((table: string, params: object) => answer(table, table === 'sys_dictionary' ? { ...params, sysparm_query: 'ORDERBYsys_id' } : params));
            await reader.prime(['sys_ui_action_role']);
            expect([...reader.inventory('sys_ui_action_role')!].sort()).toEqual(['sys_id', 'sys_ui_action']);
        });

        it('primes nothing when the dictionary cannot be read, and does not throw', async () => {
            fake.failures.sys_dictionary = 403;
            await expect(reader.prime(['sys_script'])).resolves.toBeUndefined();
            expect(reader.inventory('sys_script')).toBeUndefined();
        });

        it('lets a policy refusal through', async () => {
            fake.failures.sys_db_object = refusalFor('write', '--read-only') as unknown as Error;
            await expect(reader.prime(['sys_script'])).rejects.toMatchObject({ name: 'PolicyRefusalError' });
        });

        it('does not ask twice, and ignores a name that is not a table name', async () => {
            await reader.prime(['sys_script']);
            const before = fake.calls.length;
            await reader.prime(['sys_script', 'x^ORactive=true']);
            expect(fake.calls.length).toBe(before);
        });
    });
});
