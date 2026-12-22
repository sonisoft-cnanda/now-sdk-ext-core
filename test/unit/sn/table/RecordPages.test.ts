/**
 * RecordPages and RecordFile: reading every page of a query, and writing records to a file a page at a time.
 * TableAPIRequest.get is answered here as the instance answers: sorted by sys_id, sys_id>X honoured, and the total
 * (X-Total-Count) is what the query matches at the time of the read.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import {
    checkRecordFile,
    exportRecords,
    inStableOrder,
    pageOf,
    pagesBySysId,
    RecordFile,
    RecordFileError,
    RecordPageError,
    RecordPages
} from '../../../../src/sn/table/RecordPages';
import type { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';

const id = (index: number): string => `${String(index).padStart(4, '0')}${'a'.repeat(28)}`;
const make = (count: number): Array<Record<string, unknown>> =>
    Array.from({ length: count }, (_unused, index) => ({ number: `INC${String(index).padStart(3, '0')}`, short_description: index === 3 ? 'has, a "comma"' : `row ${index}`, sys_id: id(index * 10) }));

let rows: Array<Record<string, unknown>>;
let onRead: (() => void) | undefined;
let extra = 0;
const get = jest.spyOn(TableAPIRequest.prototype, 'get');
const instance = { getAlias: () => 'test' } as unknown as ServiceNowInstance;

function serve(): void {
    get.mockImplementation(async (_table: string, query: object) => {
        const q = query as Record<string, unknown>;
        const after = /sys_id>(\w+)/.exec(String(q.sysparm_query))?.[1];
        const orderBy = /ORDERBY(DESC)?(\w+)/.exec(String(q.sysparm_query));
        const field = orderBy?.[2] ?? 'sys_id';
        const matched = rows.filter(row => after === undefined || String(row.sys_id) > after).sort((a, b) => String(a[field]).localeCompare(String(b[field])));
        const offset = Number(q.sysparm_offset ?? 0);
        const fields = q.sysparm_fields ? String(q.sysparm_fields).split(',') : undefined;
        const page = matched
            .slice(offset, offset + Number(q.sysparm_limit))
            .map(row => (fields ? Object.fromEntries(fields.map(name => [name, row[name]])) : { ...row }));
        onRead?.();
        return { status: 200, headers: { 'x-total-count': String(matched.length + extra) }, bodyObject: { result: page } } as never;
    });
}

let dir: string;
beforeEach(() => {
    rows = make(45);
    onRead = undefined;
    extra = 0;
    get.mockReset();
    serve();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-record-pages-'));
});
afterEach(() => fs.rmSync(dir, { force: true, recursive: true }));

async function readAll(options: Partial<Parameters<RecordPages['read']>[0]> = {}) {
    const given: Array<Record<string, unknown>> = [];
    const result = await new RecordPages(instance).read({
        table: 'incident',
        pageSize: 20,
        all: true,
        onPage: records => {
            given.push(...records);
        },
        ...options
    });
    return { given, result };
}

describe('pageOf, inStableOrder, pagesBySysId', () => {
    it('goes by the total, not by a short page', () => {
        expect(pageOf(20, 0, 20, 59)).toEqual({ count: 20, limit: 20, more: true, nextOffset: 20, offset: 0, total: 59 });
        expect(pageOf(19, 40, 20, 59)).toMatchObject({ more: false });
        expect(pageOf(15, 0, 20, 40)).toMatchObject({ more: true, nextOffset: 15 });
        expect(pageOf(20, 0, 20)).toMatchObject({ more: true });
    });

    it('adds an order only when the query has none, and pages by sys_id only then and without ^NQ', () => {
        expect(inStableOrder('active=true')).toBe('active=true^ORDERBYsys_id');
        expect(inStableOrder('ORDERBYDESCnumber')).toBe('ORDERBYDESCnumber');
        expect(pagesBySysId('active=true')).toBe(true);
        expect(pagesBySysId('active=true^ORDERBYnumber')).toBe(false);
        expect(pagesBySysId('a=1^NQb=2')).toBe(false);
    });
});

describe('RecordPages.read', () => {
    it('reads every page by sys_id until the total says nothing follows', async () => {
        const { given, result } = await readAll();
        expect(get.mock.calls.map(call => (call[1] as Record<string, unknown>).sysparm_query)).toEqual(['ORDERBYsys_id', `sys_id>${id(190)}^ORDERBYsys_id`, `sys_id>${id(390)}^ORDERBYsys_id`]);
        expect(given).toHaveLength(45);
        expect(result).toEqual({ total: 45, read: 45, pages: 3, repeated: 0, more: false, bySysId: true });
    });

    it('one page names the next as the sys_id after which it starts, and that read starts there', async () => {
        const first = await readAll({ all: false });
        expect(first.result).toMatchObject({ more: true, next: { afterSysId: id(190) }, read: 20, total: 45 });
        const second = await readAll({ all: false, afterSysId: id(190) });
        expect(second.given[0].number).toBe('INC020');
        // The total of a read after a sys_id is what is left after it.
        expect(second.result).toMatchObject({ more: true, next: { afterSysId: id(390) }, total: 25 });
    });

    it('asks for sys_id when the fields do not name it, and leaves it out of the records given', async () => {
        const { given } = await readAll({ fields: ['number'] });
        expect((get.mock.calls[0][1] as Record<string, unknown>).sysparm_fields).toBe('number,sys_id');
        expect(given[44]).toEqual({ number: 'INC044' });
    });

    it('repeats nothing when a record is created during the read', async () => {
        let reads = 0;
        onRead = () => {
            reads++;
            if (reads === 1) rows.push({ number: 'NEW', short_description: 'meanwhile', sys_id: id(5) });
        };
        const { given, result } = await readAll();
        expect(new Set(given.map(row => row.number)).size).toBe(given.length);
        expect(result.repeated).toBe(0);
    });

    it("pages by offset under the caller's own order, and gives a record read twice once", async () => {
        let reads = 0;
        onRead = () => {
            reads++;
            if (reads === 1) rows.unshift({ number: 'A000', short_description: 'meanwhile', sys_id: id(5) });
        };
        const { given, result } = await readAll({ query: 'ORDERBYnumber' });
        expect(get.mock.calls.map(call => (call[1] as Record<string, unknown>).sysparm_offset)).toEqual([0, 20, 40]);
        expect(new Set(given.map(row => row.number)).size).toBe(given.length);
        expect(result).toMatchObject({ bySysId: false, repeated: 1 });
    });

    it('a short page is not the end when the total says more match', async () => {
        extra = 5;
        const { result } = await readAll({ all: false });
        expect(result.more).toBe(true);
    });

    it('stops at maxRecords and says more match', async () => {
        const { given, result } = await readAll({ maxRecords: 30 });
        expect(given).toHaveLength(30);
        expect(result).toMatchObject({ more: true, next: { afterSysId: id(290) }, read: 30 });
    });

    it('refuses a response that is not a list of records, and a cursor with a query that has its own order', async () => {
        get.mockResolvedValueOnce({ status: 200, headers: {}, bodyObject: { result: null } } as never);
        await expect(readAll()).rejects.toThrow(new RecordPageError('Reading incident returned no list of records (HTTP 200 with result null).'));
        await expect(readAll({ query: 'ORDERBYnumber', afterSysId: id(1) })).rejects.toThrow('this query has its own ORDERBY or ^NQ');
        await expect(readAll({ pageSize: 0 })).rejects.toThrow('pageSize must be an integer from 1 to 10000.');
    });
});

describe('RecordFile and exportRecords', () => {
    it('writes every page to JSON Lines and returns how many, the first three and the file', async () => {
        const file = path.join(dir, 'out.jsonl');
        const result = await exportRecords(instance, { table: 'incident', fields: ['number', 'short_description'], pageSize: 20, file });
        expect(result).toMatchObject({ file, format: 'jsonl', written: 45, total: 45, more: false, pages: 3 });
        expect(result.preview).toHaveLength(3);
        expect(fs.readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(45);
    });

    it('writes CSV with one header and quoted values, and a JSON array', async () => {
        const csv = path.join(dir, 'out.csv');
        await exportRecords(instance, { table: 'incident', fields: ['number', 'short_description'], pageSize: 20, file: csv });
        const lines = fs.readFileSync(csv, 'utf8').trim().split('\n');
        expect(lines[0]).toBe('number,short_description');
        expect(lines[4]).toBe('INC003,"has, a ""comma"""');
        const array = path.join(dir, 'out.json');
        await exportRecords(instance, { table: 'incident', pageSize: 20, file: array });
        expect(JSON.parse(fs.readFileSync(array, 'utf8'))).toHaveLength(45);
    });

    it('refuses what cannot work before anything is read', async () => {
        const existing = path.join(dir, 'there.jsonl');
        fs.writeFileSync(existing, '');
        const cases: Array<[string, boolean, string]> = [
            ['json', false, 'format_name'],
            [path.join(dir, 'no', 'x.jsonl'), false, 'no_directory'],
            [dir, false, 'is_directory'],
            [path.join(dir, 'x.json'), true, 'append_json'],
            [existing, false, 'exists']
        ];
        for (const [file, append, code] of cases) {
            await expect(exportRecords(instance, { table: 'incident', pageSize: 20, file, append })).rejects.toMatchObject({ code });
        }
        expect(get).not.toHaveBeenCalled();
    });

    it('appends to an existing file, and refuses CSV whose columns differ', async () => {
        const file = path.join(dir, 'grow.jsonl');
        await exportRecords(instance, { table: 'incident', pageSize: 20, file, maxRecords: 10 });
        await exportRecords(instance, { table: 'incident', pageSize: 20, file, append: true, maxRecords: 5 });
        expect(fs.readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(15);
        const csv = path.join(dir, 'cols.csv');
        fs.writeFileSync(csv, 'other\n');
        const out = new RecordFile(csv, 'csv', true);
        expect(() => out.write([{ number: 'INC1' }], ['number'])).toThrow(RecordFileError);
        expect(() => checkRecordFile(csv, 'csv', true)).not.toThrow();
    });
});
