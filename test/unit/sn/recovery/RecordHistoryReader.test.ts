import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { RecordHistoryReader } from '../../../../src/sn/recovery/RecordHistoryReader';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';

const ID = 'a'.repeat(32);
let tables: Record<string, Array<Record<string, string>>>;
let get: jest.SpiedFunction<TableAPIRequest['get']>;
const reader = new RecordHistoryReader(new ServiceNowInstance({ alias: 'unit-test' }));
const audit = (extra: object = {}) => ({ sys_id: 'x', tablename: 'incident', documentkey: ID, fieldname: 'state', oldvalue: '1', newvalue: '2', user: 'admin', reason: '', sys_created_on: 't', ...extra });
const note = (extra: object = {}) => ({ sys_id: 'x', element_id: ID, element: 'work_notes', value: 'hi', sys_created_on: 't', sys_created_by: 'admin', ...extra });
const sent = (table: string) => get.mock.calls.find(([name]) => name === table) as unknown as [string, Record<string, string | number>, boolean];

beforeEach(() => {
    tables = { task: [{ sys_id: ID, sys_class_name: 'incident', work_notes: '' }], incident: [], sys_audit: [audit()], sys_journal_field: [note()] };
    get = jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((name: string) => Promise.resolve({ status: 200, bodyObject: { result: tables[name] } })) as never);
});
afterEach(() => jest.restoreAllMocks());

describe('history', () => {
    it('reads under the record\'s own class, bounded, without a count, and marked sensitive', async () => {
        tables['sys_audit'] = [audit(), audit()];
        const result = await reader.history({ table: 'task', sysId: ID, field: 'state', since: '7d', limit: 1 });
        const [, query, sensitive] = sent('sys_audit');
        expect(query).toMatchObject({ sysparm_query: `tablename=incident^documentkey=${ID}^fieldname=state^sys_created_onRELATIVEGE@dayofweek@ago@7^ORDERBYDESCsys_created_on^ORDERBYDESCsys_id`, sysparm_limit: 2, sysparm_no_count: 'true' });
        expect(sensitive).toBe(true);
        expect(result).toMatchObject({ record: { table: 'incident', exists: true }, hasMore: true, notes: [], changes: [{ field: 'state', oldValue: '1', newValue: '2', user: 'admin' }] });
    });
    it('still reads a deleted record, and says when there is nothing at all', async () => {
        tables['sys_audit'] = [audit({ fieldname: 'DELETED' })];
        expect(await reader.history({ table: 'incident', sysId: ID })).toMatchObject({ record: { exists: false }, changes: [{ field: 'DELETED' }] });
        tables['sys_audit'] = [];
        await expect(reader.history({ table: 'incident', sysId: ID })).rejects.toThrow(/own class/);
        expect((await reader.history({ table: 'task', sysId: ID })).notes).toHaveLength(2);
    });
    it.each([[{ documentkey: 'other' }], [{ tablename: 'task' }], [{ fieldname: 'other' }]])('rejects a row of another record or field %j', async extra => {
        tables['sys_audit'] = [audit(extra)];
        await expect(reader.history({ table: 'task', sysId: ID, field: 'state' })).rejects.toThrow(/another record or field/);
    });
    it.each([{ table: 'a^b' }, { sysId: 'x' }, { field: 'a^b' }, { limit: 201 }])('refuses %j before any request', async extra => {
        await expect(reader.history({ table: 'task', sysId: ID, ...extra })).rejects.toThrow();
        expect(get).not.toHaveBeenCalled();
    });
});

describe('journal', () => {
    it('is keyed on the record only, never on the row\'s table name', async () => {
        expect(await reader.journal({ table: 'task', sysId: ID, element: 'work_notes' })).toMatchObject({ record: { table: 'incident' }, entries: [{ element: 'work_notes', value: 'hi', createdBy: 'admin' }], hasMore: false });
        expect(sent('sys_journal_field')[1]['sysparm_query']).toBe(`element_id=${ID}^element=work_notes^ORDERBYDESCsys_created_on^ORDERBYDESCsys_id`);
    });
    it('tells hidden entries from none', async () => {
        tables['sys_journal_field'] = [];
        expect((await reader.journal({ table: 'task', sysId: ID })).notes[0]).toMatch(/No journal entry was found/);
        tables['task'][0]['work_notes'] = '2026 - someone wrote this';
        expect((await reader.journal({ table: 'task', sysId: ID })).notes[0]).toMatch(/may not read sys_journal_field/);
    });
    it('rejects another record\'s entry and a missing record', async () => {
        tables['sys_journal_field'] = [note({ element_id: 'other' })];
        await expect(reader.journal({ table: 'task', sysId: ID })).rejects.toThrow(/another record/);
        await expect(reader.journal({ table: 'incident', sysId: ID })).rejects.toThrow(/was not found/);
    });
});
