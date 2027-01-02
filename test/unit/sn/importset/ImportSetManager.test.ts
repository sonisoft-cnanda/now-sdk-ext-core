import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal } from '../../../../src/policy/PolicyRefusal';
import { READ_ONLY } from '../../../../src/policy/PolicyTypes';
import type { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { ImportSetManager } from '../../../../src/sn/importset/ImportSetManager';

const table = 'u_stage', base = 'sys_import_set_row';
const id = (n: number) => String(n).padStart(32, '0');
const stage = { sys_id: id(1), name: table, super_class: id(2), sys_scope: 'global' };
const parent = { ...stage, sys_id: id(2), name: 'u_parent', super_class: id(3) };
const root = { ...stage, sys_id: id(3), name: base, super_class: '' };
const field = { sys_id: id(4), name: table, element: 'u_email', column_label: 'Email Address', active: 'true' };
const inherited = { sys_id: id(5), name: parent.name, element: 'u_code', column_label: 'Code', active: 'true' };
const map = { sys_id: id(6), name: 'People', target_table: 'sys_user', active: 'true', source_table: table, order: '10' };
const page = (result: unknown[], count = result.length) => ({ status: 200, headers: { 'x-total-count': String(count) }, bodyObject: { result } });
let get: jest.Mock<any>;
let manager: ImportSetManager;

beforeEach(() => {
    get = jest.fn<any>();
    jest.spyOn(SessionManager.getInstance(), 'getRequest').mockReturnValue({ get } as any);
    manager = new ImportSetManager({} as ServiceNowInstance);
});
afterEach(() => { jest.restoreAllMocks(); });

function metadata(fields = [field, inherited]) {
    for (const rows of [[stage], [parent], [root], fields]) get.mockResolvedValueOnce(page(rows));
}

it.each(['javascript:example', 'prefixJaVaScRiPt:example', 'prefix JavaScript  :example', 'prefixDYNAMIC :example'])(
    'rejects script tokens anywhere in inspection selectors before reads: %j', async target => {
        await expect(manager.listRuns(target)).rejects.toThrow('target');
        await expect(manager.listMaps(target)).rejects.toThrow('selector');
        expect(get).not.toHaveBeenCalled();
    });

it.each(['import_set_run', 'sys_import_state'])('blocks framework column %s by raw header and resolved label', async element => {
    await expect(manager.checkStagingTable(table, [element])).rejects.toThrow('header');
    expect(get).not.toHaveBeenCalled();
    metadata([field, { ...inherited, name: base, element, column_label: 'Framework Field' }]);
    await expect(manager.checkRows(table, [{ 'framework field': 'value' }])).rejects.toThrow('control column');
    expect(get).toHaveBeenCalledTimes(4);
});

describe('ImportSetManager.readImportSet', () => {
    const set = { sys_id: id(12), number: 'ISET0012', table_name: table, state: 'loaded', mode: 'asynchronous', data_source: '', sys_created_on: '', private: 'excluded' };
    const row = { sys_id: id(13), sys_import_set: set.sys_id, sys_import_row: '1', sys_import_state: 'pending', sys_target_sys_id: '',
        sys_target_table: '', sys_transform_map: '', import_set_run: '', sys_row_error: '', u_email: 'excluded' };
    it('returns only status fields, with a bounded lookahead and no payload', async () => {
        get.mockResolvedValueOnce(page([set])).mockResolvedValueOnce(page([row, { ...row, sys_id: id(14) }]));
        const result = await manager.readImportSet('iset0012', 1);
        expect(result.hasMore).toBe(true);
        expect(result.rows).toHaveLength(1);
        expect(JSON.stringify(result)).not.toContain('excluded');
        expect(get.mock.calls[1][0].query).toMatchObject({ sysparm_limit: '2', sysparm_query: `sys_import_set=${set.sys_id}^ORDERBYsys_import_row^ORDERBYsys_id` });
    });
    it('checks the lookahead identity and never broadens a missing id', async () => {
        get.mockResolvedValueOnce(page([set])).mockResolvedValueOnce(page([row, { ...row, sys_id: id(14), sys_import_set: id(99) }]));
        await expect(manager.readImportSet(set.sys_id, 1)).rejects.toThrow('identity');
        get.mockResolvedValueOnce(page([]));
        await expect(manager.readImportSet(set.sys_id)).rejects.toThrow('No visible');
        await expect(manager.readImportSet('ISET0012^OR')).rejects.toThrow('number');
        await expect(manager.readImportSet(set.number, 101)).rejects.toThrow('limit');
        expect(get).toHaveBeenCalledTimes(3);
    });
});

describe('ImportSetManager.checkRows', () => {
    it('validates every row before requesting metadata without invoking getters', async () => {
        const getter = jest.fn();
        for (const invalid of [{}, [], null, { a: [] }, { a: {} }, { a: NaN }, { a: Infinity }, { a: undefined },
            Object.defineProperty({}, 'u_email', { enumerable: true, get: getter }), { constructor: 'hidden' }]) {
            await expect(manager.checkRows(table, [{ u_code: 'ok' }, invalid as any])).rejects.toThrow();
        }
        await expect(manager.checkRows(table, Array(501).fill({ u_code: 0 }))).rejects.toThrow('count');
        expect(getter).not.toHaveBeenCalled();
        expect(get).not.toHaveBeenCalled();
    });
    it('resolves the union of headers and never transmits row values', async () => {
        metadata();
        get.mockResolvedValueOnce(page([map]));
        const checked = await manager.checkRows(table, [{ 'Email Address': 'private-value' }, { u_code: 0 }, { u_code: false }, { u_code: null }]);
        expect(checked.mapping).toEqual({ 'Email Address': 'u_email', u_code: 'u_code' });
        expect(JSON.stringify(get.mock.calls)).not.toContain('private-value');
    });
});

describe('ImportSetManager.listRuns', () => {
    const source = { sys_id: id(11), name: 'People file', type: 'File', format: 'CSV', password: 'never-return' };
    const set = { sys_id: id(12), number: 'ISET0000012', data_source: source.sys_id };
    const run = { sys_id: id(13), number: 'RUN13', set: set.sys_id, sys_transform_map: map.sys_id, state: 'complete', total: '1',
        processed: '1', inserts: '0', updates: '0', ignored: '0', skipped: '0', errors: '1', completed: '', run_time: '', sys_created_on: '2026-12-30' };
    const row = { sys_id: id(14), sys_import_set: set.sys_id, sys_import_state: 'error', sys_import_row: '3', import_set_run: id(9), sys_row_error: id(15) };
    const error = { sys_id: id(15), row: row.sys_id, error_code: 'date', error_message: 'Invalid date' };
    const queue = (...pages: unknown[][]) => pages.forEach(rows => get.mockResolvedValueOnce(page(rows)));
    it('verifies source joins and keeps older row failures scoped to the newest set', async () => {
        queue([source], [{ ...run, extra: 'never-return' }, { ...run, sys_id: id(20) }], [set], [row, { ...row, sys_id: id(30) }], [error]);
        const result = await manager.listRuns(source.name, { limit: 1, errorLimit: 1 });
        expect(result.hasMore).toBe(true);
        expect(result.runs).toHaveLength(1);
        expect(result.runs[0].setNumber).toBe(set.number);
        expect(result.errorRows).toMatchObject({ set: set.sys_id, hasMore: true, rows: [{ import_set_run: id(9), detail: { code: 'date', message: 'Invalid date' } }] });
        expect(JSON.stringify(result)).not.toContain('never-return');
        expect(get.mock.calls[0][0].query.sysparm_fields).toBe('sys_id,name,type,format');
        expect(get.mock.calls[1][0].query).toMatchObject({ sysparm_query: `set.data_source=${source.sys_id}^ORDERBYDESCsys_created_on^ORDERBYDESCnumber^ORDERBYsys_id`, sysparm_limit: '2' });
        for (const [req] of get.mock.calls) {
            expect(req.requires).toEqual(READ_ONLY);
            expect(req.sensitive).toBe(true);
        }
    });
    it('distinguishes a hidden source and missing details from an empty error list', async () => {
        queue([set], [], [run], [row], []);
        const result = await manager.listRuns(set.number);
        expect(result.source).toBeNull();
        expect(result.errorRows.rows[0].detail).toBeNull();
        expect(get.mock.calls[2][0].query.sysparm_query).toMatch(/^set=/);
    });
    it('skips error requests when disabled and supports bounded reads of large histories', async () => {
        queue([set], [source]);
        get.mockResolvedValueOnce(page([run, { ...run, sys_id: id(21) }], 30000));
        expect(await manager.listRuns(set.sys_id, { limit: 1, errorLimit: 0 })).toMatchObject({ hasMore: true, errorRows: null });
        expect(get).toHaveBeenCalledTimes(3);
    });
    it('rejects missing, mismatched or ambiguous relationships', async () => {
        queue([source], [run], []);
        await expect(manager.listRuns(source.name)).rejects.toThrow('verify');
        queue([source], [run], [{ ...set, data_source: id(99) }]);
        await expect(manager.listRuns(source.name)).rejects.toThrow('source');
        queue([set], [], [run], [row], [{ ...error, row: id(99) }]);
        await expect(manager.listRuns(set.number)).rejects.toThrow('another row');
        queue([source, { ...source, sys_id: id(99) }]);
        await expect(manager.listRuns(source.name)).rejects.toThrow('Ambiguous');
        queue([set], []);
        get.mockResolvedValueOnce(page([run], 5));
        await expect(manager.listRuns(set.number)).rejects.toThrow();
    });
    it('rejects invalid bounds and selectors locally', async () => {
        await expect(manager.listRuns('file^ORname=a')).rejects.toThrow('target');
        await expect(manager.listRuns('file', { limit: 0 })).rejects.toThrow('limit');
        await expect(manager.listRuns('file', { errorLimit: -1 })).rejects.toThrow('limit');
        expect(get).not.toHaveBeenCalled();
    });
});

describe('ImportSetManager.listMaps', () => {
    const first = { ...map, run_script: 'true', script: 'private' };
    const second = { ...first, sys_id: id(7), active: 'false' };
    const entry = { sys_id: id(8), map: second.sys_id, source_field: 'u_birth', target_field: 'birth_date', coalesce: 'false',
        coalesce_empty_fields: 'false', use_source_script: 'false', choice_action: '', date_format: 'dd/MM/yyyy', source_script: 'private' };
    const event = { sys_id: id(9), map: first.sys_id, active: 'true', order: '100', when: 'onBefore', script: 'private' };
    it('joins by raw id, preserves dates and never requests or returns script bodies by default', async () => {
        get.mockResolvedValueOnce(page([first, second])).mockResolvedValueOnce(page([entry])).mockResolvedValueOnce(page([event]));
        const result = await manager.listMaps(table);
        expect(result.maps[0].entries).toEqual([]);
        expect(result.maps[1].entries[0].date_format).toBe('dd/MM/yyyy');
        expect(result.maps[0].scripts[0].when).toBe('onBefore');
        expect(JSON.stringify(result)).not.toContain('private');
        expect(get.mock.calls.map(([r]) => r.query.sysparm_query)).toEqual([
            `source_table=${table}^ORDERBYorder^ORDERBYsys_id`,
            `mapIN${id(6)},${id(7)}^ORDERBYDESCcoalesce^ORDERBYtarget_field^ORDERBYsys_id`,
            `mapIN${id(6)},${id(7)}^ORDERBYorder^ORDERBYsys_id`,
        ]);
        for (const [r] of get.mock.calls) {
            expect(r.requires).toEqual(READ_ONLY);
            expect(r.sensitive).toBe(true);
            expect(r.path).not.toContain('sys_data_source');
            expect(r.query.sysparm_fields.split(',')).not.toContain('script');
            expect(r.query.sysparm_fields.split(',')).not.toContain('source_script');
        }
    });
    it('falls back to name and returns bodies only on explicit opt-in', async () => {
        get.mockResolvedValueOnce(page([])).mockResolvedValueOnce(page([first])).mockResolvedValueOnce(page([])).mockResolvedValueOnce(page([event]));
        const result = await manager.listMaps('People', { includeScripts: true });
        expect(result.matchedBy).toBe('name');
        expect(result.maps[0].script).toBe('private');
        expect(result.maps[0].scripts[0].script).toBe('private');
    });
    it('does not broaden a missing id or accept foreign child records', async () => {
        get.mockResolvedValueOnce(page([]));
        expect((await manager.listMaps(id(7))).maps).toEqual([]);
        expect(get).toHaveBeenCalledTimes(1);
        get.mockResolvedValueOnce(page([first])).mockResolvedValueOnce(page([entry]));
        await expect(manager.listMaps(id(6))).rejects.toThrow('child identity');
    });
    it('rejects unsafe selectors before requests', async () => {
        for (const bad of ['', 'abc^ORname=abc', 'javascript:example', 'a\nb']) await expect(manager.listMaps(bad)).rejects.toThrow('selector');
        expect(get).not.toHaveBeenCalled();
    });
});

describe('ImportSetManager.checkStagingTable', () => {
    it('reads the hierarchy and exact active maps only, projecting references in numeric order', async () => {
        metadata();
        const first = { ...map, sys_id: id(7), name: 'Teams', order: '2', target_table: 'sys_user_group' };
        get.mockResolvedValueOnce(page([map, first]));
        const result = await manager.checkStagingTable(table, ['eMAIL Address', 'u_code']);
        expect(result.mapping).toEqual({ 'eMAIL Address': 'u_email', u_code: 'u_code' });
        expect(Object.getPrototypeOf(result.mapping)).toBeNull();
        expect(result.maps).toEqual([{ sys_id: id(7), name: 'Teams', target_table: 'sys_user_group' },
            { sys_id: id(6), name: 'People', target_table: 'sys_user' }]);
        expect(get.mock.calls.map(([r]) => [r.path, r.query.sysparm_query])).toEqual([
            ['/api/now/table/sys_db_object', `name=${table}^ORDERBYsys_id`],
            ['/api/now/table/sys_db_object', `sys_id=${parent.sys_id}^ORDERBYsys_id`],
            ['/api/now/table/sys_db_object', `sys_id=${root.sys_id}^ORDERBYsys_id`],
            ['/api/now/table/sys_dictionary', `nameIN${table},u_parent,${base}^elementISNOTEMPTY^active=true^ORDERBYsys_id`],
            ['/api/now/table/sys_transform_map', `source_table=${table}^active=true^ORDERBYorder^ORDERBYsys_id`],
        ]);
        for (const [r] of get.mock.calls) expect(r.requires).toEqual(READ_ONLY);
    });

    it.each(['', 'u_stage^ORactive=true', 'u_stage.name', 'u_stage,task', 'u_stage\n', '__proto__', 'constructor', base])(
        'rejects unsafe or base table %j before reading', async value => {
            await expect(manager.checkStagingTable(value, ['u_email'])).rejects.toThrow();
            expect(get).not.toHaveBeenCalled();
        });
    it.each([' ', '__proto__', 'prototype', 'constructor', 'toString', 'a^NQ', 'a\n'])(
        'rejects unsafe header %j before reading', async value => {
            await expect(manager.checkStagingTable(table, [value])).rejects.toThrow();
            expect(get).not.toHaveBeenCalled();
        });
    it('refuses unrelated tables', async () => {
        get.mockResolvedValueOnce(page([{ ...stage, super_class: '' }]));
        await expect(manager.checkStagingTable(table, ['u_email'])).rejects.toThrow(/descendant/);
        expect(get).toHaveBeenCalledTimes(1);
    });
    it.each([['unknown'], ['u_email', 'Email Address'], ['u_email', 'u_email']])('refuses unknown or colliding headers %s', async (...columns) => {
        metadata();
        await expect(manager.checkStagingTable(table, columns)).rejects.toThrow(/column/);
        expect(get).toHaveBeenCalledTimes(4);
    });
    it('rejects conflicting labels ignoring case', async () => {
        metadata([field, { ...inherited, column_label: 'EMAIL ADDRESS' }]);
        await expect(manager.checkStagingTable(table, ['Email Address'])).rejects.toThrow(/Ambiguous/);
    });
    it('prefers an exact element to another field’s label', async () => {
        metadata([field, { ...inherited, column_label: 'u_email' }]);
        get.mockResolvedValueOnce(page([map]));
        expect((await manager.checkStagingTable(table, ['u_email'])).mapping.u_email).toBe('u_email');
    });
    it('refuses inactive dictionary rows', async () => {
        metadata([{ ...field, active: 'false' }]);
        await expect(manager.checkStagingTable(table, ['u_email'])).rejects.toThrow(/dictionary/);
    });
    it('refuses prototype keys from the dictionary', async () => {
        metadata([{ ...field, element: '__proto__' }]);
        await expect(manager.checkStagingTable(table, ['Email Address'])).rejects.toThrow(/dictionary/);
    });
    it.each([{ active: 'false' }, { source_table: parent.name }, { target_table: 'task^OR' }, { name: '' }, { order: '' }, { sys_id: 'bad' }])(
        'refuses unexpected map evidence %j', async patch => {
            metadata();
            get.mockResolvedValueOnce(page([{ ...map, ...patch }]));
            await expect(manager.checkStagingTable(table, ['u_email'])).rejects.toThrow(/transform map/);
        });
    it.each([page([]), page([map], 2), page([map, map]), { ...page([map]), headers: {} }, page([{ ...map, target_table: undefined }])])(
        'refuses empty, incomplete or duplicate map evidence %#', async response => {
            metadata();
            get.mockResolvedValueOnce(response);
            await expect(manager.checkStagingTable(table, ['u_email'])).rejects.toThrow();
        });
    it('propagates policy refusal without fallback', async () => {
        const refusal = policyRefusal({ verbs: ['read'] } as any);
        metadata();
        get.mockRejectedValueOnce(refusal);
        await expect(manager.checkStagingTable(table, ['u_email'])).rejects.toBe(refusal);
        expect(get).toHaveBeenCalledTimes(5);
    });
});
