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
    RecordPages,
    queryAfter
} from '../../../../src/sn/table/RecordPages';
import type { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';

const id = (index: number): string => `${String(index).padStart(4, '0')}${'a'.repeat(28)}`;
const make = (count: number): Array<Record<string, unknown>> =>
    Array.from({ length: count }, (_unused, index) => ({ number: `INC${String(index).padStart(3, '0')}`, short_description: index === 3 ? 'has, a "comma"' : `row ${index}`, sys_id: id(index * 10) }));

let rows: Array<Record<string, unknown>>;
let onRead: (() => void) | undefined;
let extra = 0;
/** Records the user may not read: counted, and left out of a window after the limit was applied. */
let hidden = new Set<unknown>();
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
            .filter(row => !hidden.has(row.sys_id))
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
    hidden = new Set();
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
    it('puts the condition for the next page before the end marker of a stored filter', () => {
        const next = `^sys_id>${'a'.repeat(32)}^ORDERBYsys_id`;
        expect(queryAfter('active=true^EQ', 'a'.repeat(32))).toBe(`active=true${next}`);
        expect(queryAfter('active=true^', 'a'.repeat(32))).toBe(`active=true${next}`);
        // Two carets are a caret in a value: without them the next page would have another filter.
        expect(queryAfter('short_descriptionENDSWITH^^', 'a'.repeat(32))).toBe(`short_descriptionENDSWITH^^${next}`);
        expect(queryAfter('short_description=a^^EQ', 'a'.repeat(32))).toBe(`short_description=a^^EQ${next}`);
        expect(inStableOrder('short_description=a^^')).toBe('short_description=a^^^ORDERBYsys_id');
        expect(inStableOrder('active=true^EQ')).toBe('active=true^ORDERBYsys_id');
        const escaped = `name=${'^'.repeat(100000)}`;
        expect(inStableOrder(`${escaped}^EQ^`)).toBe(`${escaped}^ORDERBYsys_id`);
        expect(inStableOrder(`${escaped}x`)).toBe(`${escaped}x^ORDERBYsys_id`);
    });

    it('stops when the instance ignored the condition for the next page, where it would read the first one for ever', async () => {
        rows = make(3);
        get.mockImplementation((async () => ({ status: 200, headers: { 'x-total-count': '90' }, bodyObject: { result: make(3) } })) as never);
        const onPage = jest.fn();
        const read = new RecordPages(instance).read({ table: 'v_view', pageSize: 3, all: false, afterSysId: id(500), onPage });
        await expect(read).rejects.toThrow('The instance did not apply the condition for the next page of v_view');
        expect(onPage).not.toHaveBeenCalled();
        serve();
    });

    it('goes by the total, not by a short page', () => {
        expect(pageOf(20, 0, 20, 59)).toEqual({ count: 20, limit: 20, more: true, nextOffset: 20, offset: 0, total: 59 });
        expect(pageOf(19, 40, 20, 59)).toMatchObject({ more: false });
        // The window decides: 5 of these 20 were hidden, and the next page starts at 20, not at 15.
        expect(pageOf(15, 0, 20, 40)).toMatchObject({ more: true, nextOffset: 20 });
        expect(pageOf(19, 40, 20, 60)).toMatchObject({ more: false });
        expect(pageOf(0, 0, 20, 54)).toMatchObject({ more: true, nextOffset: 20 });
        expect(pageOf(0, 40, 20, 54)).toMatchObject({ more: false });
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

describe('optional traversal evidence', () => {
    const options = { includeTraversal: true, pageSize: 2 };

    it('counts both short windows around one hidden record without changing the read', async () => {
        rows = make(5);
        hidden.add(id(10));
        const plain = await readAll({ pageSize: 2 });
        expect(plain.result).not.toHaveProperty('traversal');
        const requests = get.mock.calls.slice();
        get.mockClear();
        const { given, result: { traversal, ...result } } = await readAll(options);
        expect(get.mock.calls).toEqual(requests);
        expect({ given, result }).toStrictEqual(plain);
        expect(traversal).toStrictEqual({
            windowsRead: 3, windowsWithGaps: 2, gapObserved: true, initialTotal: 5, returned: 4, differenceFromInitial: -1
        });
    });

    it.each([4, 5, 6])('keeps a change to %i rows separate from per-request gaps', async size => {
        rows = make(5);
        onRead = () => { rows = make(size); };
        const { result } = await readAll(options);
        expect(result.traversal).toStrictEqual({
            windowsRead: Math.ceil(size / 2), windowsWithGaps: 0, gapObserved: false,
            initialTotal: 5, returned: size, differenceFromInitial: size - 5
        });
    });

    it('uses the starting offset after a cursor, including empty-window fallback and offset reset', async () => {
        rows = make(9);
        hidden = new Set([id(30), id(40)]);
        const { result } = await readAll({ ...options, afterSysId: id(10), offset: 1 });
        expect(get.mock.calls.map(call => (call[1] as Record<string, unknown>).sysparm_offset)).toEqual([1, 3, 0]);
        expect(result.traversal).toStrictEqual({
            windowsRead: 3, windowsWithGaps: 1, gapObserved: true, initialTotal: 7, returned: 4, differenceFromInitial: -2
        });
    });

    it('expects zero beyond the end', async () => {
        const { result } = await readAll({ ...options, offset: 50 });
        expect(result.traversal).toMatchObject({ gapObserved: false, returned: 0, differenceFromInitial: 0 });
    });

    it.each([undefined, 'invalid', '9007199254740992'])('does not infer coverage from an unusable count %s', async total => {
        get.mockResolvedValue({ status: 200, headers: { 'x-total-count': total }, bodyObject: { result: make(1) } } as never);
        const { result } = await readAll({ ...options, all: false });
        expect(result.traversal).toStrictEqual({
            windowsRead: 1, windowsWithGaps: 0, gapObserved: null, initialTotal: null, returned: 1, differenceFromInitial: null
        });
        if (total === undefined) await expect(readAll(options)).rejects.toThrow('requires X-Total-Count');
    });

    it.each([false, true])('an inconsistent final window cannot disprove earlier gaps (hidden: %s)', async hide => {
        rows = make(4);
        if (hide) hidden.add(id(0));
        onRead = () => { if (get.mock.calls.length === 2) extra = -1; };
        const { result } = await readAll(options);
        expect(result.traversal).toMatchObject({
            windowsRead: 2, windowsWithGaps: hide ? 1 : 0, gapObserved: hide ? true : null, differenceFromInitial: null
        });
    });

    it.each([{ all: false }, { maxRecords: 2 }])('withholds the difference while more remain: %j', async stop => {
        const { result } = await readAll({ ...options, ...stop });
        expect(result.traversal).toMatchObject({ returned: 2, gapObserved: false, differenceFromInitial: null });
    });

    it('compares the full raw window even on a truncated terminal export', async () => {
        rows = make(2);
        const result = await exportRecords(instance, { ...options, table: 'incident', file: path.join(dir, 'cut.jsonl'), maxRecords: 1 });
        expect(result).toMatchObject({ written: 1, more: true, next: { afterSysId: id(0) } });
        expect(result.traversal).toStrictEqual({
            windowsRead: 1, windowsWithGaps: 0, gapObserved: false, initialTotal: 2, returned: 1, differenceFromInitial: null
        });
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
        const { given, result } = await readAll({ query: 'ORDERBYnumber', includeTraversal: true });
        expect(result.traversal).toMatchObject({ windowsWithGaps: 0, gapObserved: false, returned: 45, differenceFromInitial: 0 });
        expect(get.mock.calls.map(call => (call[1] as Record<string, unknown>).sysparm_offset)).toEqual([0, 20, 40]);
        expect(new Set(given.map(row => row.number)).size).toBe(given.length);
        expect(result).toMatchObject({ bySysId: false, repeated: 1 });
    });

    it('a short page is not the end when the total says more match', async () => {
        extra = 5;
        const { result } = await readAll({ all: false });
        expect(result.more).toBe(true);
    });

    describe('with records the user may not read', () => {
        const hide = (from: number, to: number): void => {
            for (let index = from; index < to; index++) hidden.add(id(index * 10));
        };
        const asked = () => get.mock.calls.map(call => {
            const params = call[1] as Record<string, unknown>;
            return [/sys_id>(\w+)/.exec(String(params.sysparm_query))?.[1], params.sysparm_offset];
        });
        const visible = () => rows.filter(row => !hidden.has(row.sys_id)).map(row => row.number);

        it('reads past a first window with no record', async () => {
            hide(0, 25);
            const { given, result } = await readAll();
            expect(given.map(row => row.number)).toEqual(visible());
            expect(result).toMatchObject({ read: 20, more: false, total: 45 });
            expect(result.next).toBeUndefined();
        });

        it('passes empty windows after a sys_id by offset, and starts again at 0 after the next record', async () => {
            rows = make(100);
            hide(10, 70);
            const { given } = await readAll();
            expect(given.map(row => row.number)).toEqual(visible());
            expect(asked()).toEqual([[undefined, 0], [id(90), 0], [id(90), 20], [id(90), 40], [id(90), 60], [id(890), 0]]);
        });

        it('ends when every record is hidden', async () => {
            hide(0, 45);
            const { result } = await readAll();
            expect(result).toMatchObject({ read: 0, pages: 3, more: false });
        });

        it('passes hidden records in the order of the caller by the window too', async () => {
            hide(0, 25);
            const { given } = await readAll({ query: 'ORDERBYnumber' });
            expect(given.map(row => row.number)).toEqual(visible());
            expect(asked().map(([, offset]) => offset)).toEqual([0, 20, 40]);
        });

        it.each([['', 'ORDERBYsys_id'], ['ORDERBYnumber', 'its own order']])('one page at a time, next always leads on: %j (%s)', async query => {
            rows = make(100);
            hide(0, 30);
            hide(35, 80);
            const given: unknown[] = [];
            let next: Awaited<ReturnType<typeof readAll>>['result']['next'] = undefined;
            for (let page = 0; page < 20; page++) {
                const one = await readAll({ all: false, query, ...next });
                given.push(...one.given.map(row => row.number));
                expect(one.result.next === undefined).toBe(!one.result.more);
                next = one.result.next;
                if (!next) break;
            }
            expect(next).toBeUndefined();
            expect(given).toEqual(visible());
        });

        it('names both the sys_id and the offset after an empty window behind a cursor, and the offset alone before any record', async () => {
            rows = make(100);
            hide(0, 20);
            expect((await readAll({ all: false })).result).toMatchObject({ more: true, next: { offset: 20 }, read: 0 });
            hidden.clear();
            hide(10, 70);
            expect((await readAll({ all: false, afterSysId: id(90) })).result).toMatchObject({ more: true, next: { afterSysId: id(90), offset: 20 }, read: 0 });
        });

        it('does not take the many short pages of a mostly hidden table for one that never ends', async () => {
            // One visible record in eleven, so a page of 20 moves on by 11: far more pages than 1000 / 20.
            rows = make(1000);
            for (let index = 0; index < 1000; index++) if (index % 11 !== 0) hidden.add(id(index * 10));
            const { given, result } = await readAll();
            expect(given.map(row => row.number)).toEqual(visible());
            expect(result.pages).toBeGreaterThan(1000 / 20 + 10);
            expect(result.more).toBe(false);
        });
    });

    it('still stops on a table that grows faster than it is read', async () => {
        let created = 1000;
        onRead = () => {
            for (let index = 0; index < 20; index++) rows.push({ number: 'NEW', short_description: '', sys_id: id(created++) });
        };
        const { result } = await readAll({ includeTraversal: true });
        expect(result.more).toBe(true);
        expect(result.pages).toBeLessThan(20);
        expect(result.traversal).toMatchObject({ windowsRead: result.pages, gapObserved: false, differenceFromInitial: null });
    });

    it('reads a page that ends on a sys_id that is a name, and goes on by offset', async () => {
        rows.forEach((row, index) => { row.sys_id = `sysverb_${String(index).padStart(3, '0')}`; });
        const { given, result } = await readAll();
        expect(given).toHaveLength(45);
        expect(result.more).toBe(false);
    });

    it('asks for nothing more when maxRecords ends at the end of a page, and still says more match', async () => {
        const { given, result } = await readAll({ maxRecords: 20 });
        expect(get).toHaveBeenCalledTimes(1);
        expect(given).toHaveLength(20);
        expect(result).toMatchObject({ more: true, next: { afterSysId: id(190) }, read: 20 });
    });

    it('cut in the order of the caller, next starts at the first record not given', async () => {
        const { result } = await readAll({ maxRecords: 30, query: 'ORDERBYnumber' });
        expect(result).toMatchObject({ more: true, next: { offset: 30 }, read: 30 });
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
    it('does not certify an empty ACL window without a total as a complete export', async () => {
        const file = path.join(dir, 'uncounted.jsonl');
        get.mockResolvedValueOnce({ status: 200, headers: {}, bodyObject: { result: [] } } as never);
        await expect(exportRecords(instance, { table: 'incident', pageSize: 2, file })).rejects.toThrow('requires X-Total-Count');
        expect(fs.existsSync(file)).toBe(false);
    });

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
    describe('the file is held from before the first read', () => {
        const options = { table: 'incident', fields: ['number'], pageSize: 20 };
        const lines = (file: string): string[] => fs.readFileSync(file, 'utf8').trim().split('\n');
        const fds = (): number => fs.readdirSync('/proc/self/fd').length;

        it('refuses a link to nothing, whose target would have been created', async () => {
            const target = path.join(dir, 'elsewhere.jsonl');
            const link = path.join(dir, 'link.jsonl');
            fs.symlinkSync(target, link);
            await expect(exportRecords(instance, { ...options, file: link })).rejects.toMatchObject({ code: 'exists' });
            expect(get).not.toHaveBeenCalled();
            expect(fs.existsSync(target)).toBe(false);
            expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        });

        it('refuses a file that appeared after the check, and leaves it alone', () => {
            const file = path.join(dir, 'late.jsonl');
            checkRecordFile(file, 'jsonl', false);
            const out = new RecordFile(file, 'jsonl', false);
            fs.writeFileSync(file, 'theirs');
            expect(() => out.write([{ a: 1 }])).toThrow(expect.objectContaining({ code: 'exists' }));
            out.close();
            out.abort();
            expect(fs.readFileSync(file, 'utf8')).toBe('theirs');
        });

        it('does not append through a symbolic link, by the check or by the file itself', async () => {
            const target = path.join(dir, 'target.jsonl');
            const link = path.join(dir, 'link.jsonl');
            fs.writeFileSync(target, '{}\n');
            fs.symlinkSync(target, link);
            await expect(exportRecords(instance, { ...options, file: link, append: true })).rejects.toMatchObject({ code: 'symlink' });
            expect(() => new RecordFile(link, 'jsonl', true).open()).toThrow(expect.objectContaining({ code: 'symlink' }));
            expect(get).not.toHaveBeenCalled();
            expect(fs.readFileSync(target, 'utf8')).toBe('{}\n');
        });

        it('appends only to a regular file', () => {
            expect(() => new RecordFile('/dev/null', 'jsonl', true).open()).toThrow(expect.objectContaining({ code: 'not_a_file' }));
            expect(() => new RecordFile(dir, 'jsonl', true).open()).toThrow(expect.objectContaining({ code: 'is_directory' }));
        });

        it('writes every page to the file it opened, whatever takes its name meanwhile', async () => {
            const file = path.join(dir, 'moved.jsonl');
            const other = path.join(dir, 'other.jsonl');
            fs.writeFileSync(other, 'theirs\n');
            let reads = 0;
            onRead = () => {
                if (++reads === 2) {
                    fs.renameSync(file, `${file}.held`);
                    fs.symlinkSync(other, file);
                }
            };
            await exportRecords(instance, { ...options, file });
            expect(fs.readFileSync(other, 'utf8')).toBe('theirs\n');
            expect(lines(`${file}.held`)).toHaveLength(45);
        });

        it('leaves no file when the first read fails, and closes it', async () => {
            const before = fds();
            for (const [name, append] of [['a.jsonl', false], ['a.json', false], ['a.csv', true]] as const) {
                const file = path.join(dir, name);
                get.mockResolvedValueOnce({ status: 500, headers: {}, bodyObject: {} } as never);
                await expect(exportRecords(instance, { ...options, file, append })).rejects.toThrow(new RecordPageError('Reading incident failed: HTTP 500.'));
                expect(fs.existsSync(file)).toBe(false);
            }
            expect(fds()).toBe(before);
        });

        it('removes only the file it created', async () => {
            const there = path.join(dir, 'there.jsonl');
            fs.writeFileSync(there, '');
            get.mockResolvedValueOnce({ status: 500, headers: {}, bodyObject: {} } as never);
            await expect(exportRecords(instance, { ...options, file: there, append: true })).rejects.toThrow('HTTP 500');
            expect(fs.existsSync(there)).toBe(true);
            const taken = path.join(dir, 'taken.jsonl');
            const out = new RecordFile(taken, 'jsonl', false);
            out.open();
            fs.renameSync(taken, `${taken}.held`);
            fs.writeFileSync(taken, 'theirs');
            out.abort();
            expect(fs.readFileSync(taken, 'utf8')).toBe('theirs');
        });

        it('keeps what was written when a later read fails, and says how many records that is', async () => {
            const failSecond = (): void => {
                let reads = 0;
                onRead = () => { if (++reads === 2) throw new RecordPageError('The connection was lost.'); };
            };
            const file = path.join(dir, 'part.json');
            failSecond();
            const error = await exportRecords(instance, { ...options, file }).catch(e => e);
            expect(error).toBeInstanceOf(RecordPageError);
            expect(error.message).toBe(`The connection was lost. ${file} holds the 20 records read before that.`);
            expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toHaveLength(20);
            const grown = path.join(dir, 'grown.jsonl');
            fs.writeFileSync(grown, '{}\n');
            failSecond();
            await expect(exportRecords(instance, { ...options, file: grown, append: true })).rejects.toThrow(`20 records had been added to ${grown}, and are still there.`);
            expect(lines(grown)).toHaveLength(21);
        });

        it('close can be called twice, and closes the descriptor', () => {
            const before = fds();
            const file = path.join(dir, 'twice.json');
            const out = new RecordFile(file, 'json', false);
            out.write([{ a: 1 }]);
            out.close();
            out.close();
            expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([{ a: 1 }]);
            expect(fds()).toBe(before);
            expect(() => out.write([{ a: 2 }])).toThrow('is closed');
        });
    });

    it('starts a new line when the file to append to does not end with one', () => {
        const jsonl = path.join(dir, 'open.jsonl');
        fs.writeFileSync(jsonl, '{"a":1}');
        const first = new RecordFile(jsonl, 'jsonl', true);
        first.write([{ a: 2 }]);
        first.write([{ a: 3 }]);
        first.close();
        expect(fs.readFileSync(jsonl, 'utf8')).toBe('{"a":1}\n{"a":2}\n{"a":3}\n');
        for (const start of ['a,b\n1,2', 'a,b']) {
            const csv = path.join(dir, 'open.csv');
            fs.writeFileSync(csv, start);
            const out = new RecordFile(csv, 'csv', true);
            out.write([{ a: 3, b: 4 }]);
            out.close();
            expect(fs.readFileSync(csv, 'utf8')).toBe(`${start}\n3,4\n`);
        }
    });

    it('compares the CSV header without quoting what the file holds, and accepts a CRLF one', () => {
        const csv = path.join(dir, 'secret.csv');
        const content = `password hunter2${'x'.repeat(100)}\n`;
        fs.writeFileSync(csv, content);
        const out = new RecordFile(csv, 'csv', true);
        const attempt = (): unknown => {
            try {
                out.write([{ number: 'INC1' }], ['number']);
            } catch (error) {
                return error;
            }
            return undefined;
        };
        expect(attempt()).toMatchObject({ code: 'columns_differ', message: `The header of ${csv} differs from the columns of these records (number); nothing was added to it.` });
        // Tried again, it is refused again.
        expect(attempt()).toMatchObject({ code: 'columns_differ' });
        out.close();
        expect(fs.readFileSync(csv, 'utf8')).toBe(content);
        // A header that only starts the same is another header.
        fs.writeFileSync(csv, 'number,state\n');
        expect(() => new RecordFile(csv, 'csv', true).write([{ number: 'INC1' }], ['number'])).toThrow(RecordFileError);
        fs.writeFileSync(csv, 'number\r\nINC0\r\n');
        const crlf = new RecordFile(csv, 'csv', true);
        crlf.write([{ number: 'INC1' }], ['number']);
        crlf.close();
        expect(fs.readFileSync(csv, 'utf8')).toBe('number\r\nINC0\r\nINC1\n');
    });
});
