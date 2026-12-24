import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { CustomizationInventory, compareCustomizations } from '../../../../src/sn/upgrade/CustomizationInventory';
import { CountRunner } from '../../../../src/sn/internal/CountRunner';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';

type Row = Record<string, string>;
let versions: Row[], base: Row[], findings: Row[];
let get: jest.SpiedFunction<TableAPIRequest['get']>, count: jest.SpiedFunction<CountRunner['count']>;
const inventory = new CustomizationInventory(new ServiceNowInstance({ alias: 'unit-test' }));
const version = (name: string, extra: Row = {}): Row => ({ sys_id: `v-${name}`, name, record_name: name, type: 'Business Rule', action: 'INSERT_OR_UPDATE', application: 'global', source: 's', source_table: 'sys_update_set', state: 'current', sys_created_on: 't', sys_created_by: 'admin', ...extra });
const queries = (): string[] => get.mock.calls.map(([, query]) => (query as Row)['sysparm_query']);

beforeEach(() => {
    versions = [version('a'), version('b', { action: 'DELETE' }), version('c')];
    base = [{ sys_id: '1', name: 'a' }];
    findings = [{ sys_id: 'f1', file_name: 'a' }];
    count = jest.spyOn(CountRunner.prototype, 'count').mockImplementation(() => Promise.resolve(versions.length));
    get = jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string, query: Row) => {
        const offset = Number(query['sysparm_offset'] ?? 0), pairs = query['sysparm_display_value'] === 'all';
        const rows = (table === 'sys_upgrade_history_log' ? findings : pairs ? versions : base).slice(offset, offset + Number(query['sysparm_limit']));
        return Promise.resolve({ status: 200, bodyObject: { result: pairs ? rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, { value, display_value: key === 'source' ? `Update Set: ${value}` : value }]))) : rows } });
    }) as never);
});
afterEach(() => jest.restoreAllMocks());

describe('list', () => {
    it('tells changed installed files from new ones, with their open findings', async () => {
        const report = await inventory.list();
        expect(report).toMatchObject({ total: 3, read: 3, complete: true });
        expect(report.customizations.map(({ updateName, kind, deleted, openFindings }) => [updateName, kind, deleted, openFindings])).toEqual([['a', 'modified', false, ['f1']], ['b', 'created', true, []], ['c', 'created', false, []]]);
        expect(report.customizations[0].updateSet).toEqual({ sysId: 's', name: 's' });
        expect(queries()[1]).toBe('nameINa,b,c^source_tableINsys_upgrade_history,sys_store_app^ORDERBYsys_id');
        expect(queries()[2]).toContain('file_nameINa^');
    });
    it('narrows by application, time and kind', async () => {
        const report = await inventory.list({ application: 'x_acme', since: '7d', kind: 'modified' });
        expect(count).toHaveBeenCalledWith('sys_update_version', 'state=current^source_table=sys_update_set^application.scope=x_acme^sys_created_onRELATIVEGE@dayofweek@ago@7');
        expect(report.customizations.map(file => file.updateName)).toEqual(['a']);
        await inventory.list({ application: 'd'.repeat(32) });
        expect(count.mock.calls[1][1]).toContain(`application=${'d'.repeat(32)}`);
    });
    it('pages through everything, and says when it stopped before the end', async () => {
        versions = Array.from({ length: 1200 }, (_, index) => version(`n${index}`));
        base = [];
        expect(await inventory.list()).toMatchObject({ read: 1200, complete: true });
        const part = await inventory.list({ maxRead: 700 });
        expect(part).toMatchObject({ total: 1200, read: 700, complete: false });
        expect(part.notes[0]).toContain('Only 700 of 1200');
    });
    it('refuses an answer that ignored the query, and bad options', async () => {
        versions = [version('a', { state: 'previous' })];
        await expect(inventory.list()).rejects.toThrow(/not asked for/);
        count.mockClear();
        for (const bad of [{ maxRead: 0 }, { kind: 'x' as never }, { application: 'a^b' }, { since: 'x' }]) await expect(inventory.list(bad)).rejects.toThrow();
        expect(count).not.toHaveBeenCalled();
    });
});

it('compareCustomizations tells what came, went and changed, and when that is not reliable', async () => {
    const before = await inventory.list();
    versions = [version('a', { sys_id: 'v2' }), version('b', { action: 'DELETE' }), version('d')];
    const after = await inventory.list(), names = (files: Array<{ updateName: string }>) => files.map(file => file.updateName);
    const result = compareCustomizations(before, after);
    expect([names(result.added), names(result.removed), names(result.changed), result.reliable]).toEqual([['d'], ['c'], ['a'], true]);
    expect(compareCustomizations({ ...before, complete: false }, after).reliable).toBe(false);
});
