/**
 * Reading every record a query matches, a page at a time, and writing them to a file as they come.
 *
 * Shared by the CLI (nex query --all --output) and the MCP server (query_table's cursor, export_records), so both
 * page the same way and say the same things about what they read.
 *
 * What decides whether more records match is the instance's total (X-Total-Count), sent with every page. A page
 * shorter than the limit, or empty, is not the end: the instance applies the limit first and then leaves out the
 * records the user may not read. Measured: a window of 20 came back with 19 rows and more behind it, and one table
 * returned no row with a total of 54. So reading moves on by the window asked for, not by the rows returned.
 *
 * Pages are read by sys_id when the order is ours: each page asks for the records after the last sys_id read.
 * Measured on a table that grows while it is read (syslog_transaction, about 15,000 rows): pages by offset repeated
 * 11 records, because a record created ahead of the offset pushes the rest along by one.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { TableAPIRequest } from '../../comm/http/TableAPIRequest';
import { totalOf } from '../internal/ListTotal';
import type { ServiceNowInstance } from '../ServiceNowInstance';

/** Where one page sits among the records a query matches. */
export interface RecordPage {
    /** Records on this page. */
    count: number;
    limit: number;
    /** True when records after this page match the query. */
    more: boolean;
    /** The offset of the next page, when there is one: the end of this window, however many rows came back. */
    nextOffset?: number;
    offset: number;
    /** Records the query matches, when the instance said. */
    total?: number;
}

/** Where a page of `count` records read at `offset` with `limit` sits among `total`. */
export function pageOf(count: number, offset: number, limit: number, total?: number): RecordPage {
    // Without a total the only sign is a full page: more may match.
    const more = total === undefined ? count >= limit : offset + limit < total;
    const page: RecordPage = { count, limit, more, offset, ...(total === undefined ? {} : { total }) };
    if (more) page.nextOffset = offset + limit;
    return page;
}

/** Count comparison for one offset window, not a statement about permissions or snapshot consistency. */
export type RecordWindowCoverage =
    | { state: 'unknown' }
    | { state: 'matched' | 'partial'; expectedInWindow: number; returned: number; unreturned: number };

/**
 * Compare records with the reported total from the SAME offset request. Never use an accumulated count,
 * a cursor from another query or an earlier total. A match does not establish completeness; changes
 * between counting and reading can also cause gaps. Pagination remains the responsibility of pageOf.
 */
export function recordWindowCoverage({ count, offset, limit, total }: RecordPage): RecordWindowCoverage {
    if (total === undefined || ![count, offset, limit, total].every(Number.isSafeInteger)
        || count < 0 || offset < 0 || limit <= 0 || total < 0) return { state: 'unknown' };
    // Subtract before bounding the window: offset + limit need not fit a safe integer.
    const expectedInWindow = Math.min(limit, Math.max(0, total - offset));
    if (count > expectedInWindow) return { state: 'unknown' };
    const unreturned = expectedInWindow - count;
    return { state: unreturned ? 'partial' : 'matched', expectedInWindow, returned: count, unreturned };
}

/** An encoded query with a sort order: ORDERBYsys_id is added when it has none, so that pages do not overlap. */
export function inStableOrder(query: string): string {
    if (/(?:^|\^)ORDERBY/.test(query)) return query;
    const open = openEnded(query);
    return open ? `${open}^ORDERBYsys_id` : 'ORDERBYsys_id';
}

/**
 * Whether pages of this query can be read by sys_id: only when it has no order of its own, and no ^NQ, where a
 * condition added at the end would bind to the last group only.
 */
export function pagesBySysId(query: string): boolean {
    return !/(?:^|\^)ORDERBY/.test(query) && !/\^NQ/.test(query);
}

/**
 * The query with nothing after its last condition: without the ^EQ that closes a stored filter (a condition after it
 * would be ignored), and without a separator at the end. Two carets are a caret in a value, and stay.
 */
function openEnded(query: string): string {
    // Walk back once per suffix. Only an odd run ends with a separator rather than an escaped value.
    const separatorBefore = (end: number): boolean => {
        let start = end;
        while (start > 0 && query[start - 1] === '^') start--;
        return (end - start) % 2 === 1;
    };
    const end = separatorBefore(query.length) ? query.length - 1 : query.length;
    if (query.endsWith('EQ', end) && separatorBefore(end - 2)) return query.slice(0, end - 3);
    return query.slice(0, end);
}

/** The query for the page after `sysId`, in sys_id order. */
export function queryAfter(query: string, sysId: string): string {
    const open = openEnded(query);
    return `${open ? `${open}^` : ''}sys_id>${sysId}^ORDERBYsys_id`;
}

/** A failure to read a page: the response was not a list of records. Says the status and shape, never the body. */
export class RecordPageError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RecordPageError';
    }
}

const SYS_ID = /^[0-9a-f]{32}$/i;
/** One that compares in code as it does in the database. */
const FULL_ID = /^[0-9a-f]{32}$/;

function text(value: unknown): string {
    if (value && typeof value === 'object') {
        const inner = (value as { value?: unknown }).value;
        return typeof inner === 'string' ? inner : '';
    }
    return typeof value === 'string' ? value : '';
}

/** What a cell says: of a reference the value, or the display value when that is what was asked for ({display_value, link}). */
function shown(value: unknown): string {
    const { display_value: display, value: stored } = (value ?? {}) as { display_value?: unknown; value?: unknown };
    return typeof stored === 'string' ? stored : typeof display === 'string' ? display : '';
}

export interface ReadPagesOptions {
    table: string;
    /** The caller's encoded query, without the order this adds. */
    query?: string;
    /** The columns to return. sys_id is asked for when they do not name it, and left out of the records given back. */
    fields?: string[];
    displayValue?: boolean;
    /** Records per page, 1 to 10000. */
    pageSize: number;
    /** Where to start, by offset. With afterSysId, the offset among the records after that sys_id. */
    offset?: number;
    /** Where to start, after this sys_id, in sys_id order: the next page a previous read named. */
    afterSysId?: string;
    /** Read every page. Without it, one page is read. */
    all: boolean;
    /** Called with each page's records, in order, with any already given dropped. */
    onPage: (records: Array<Record<string, unknown>>) => void | Promise<void>;
    /** Stop after this many records, the last page cut to fit; more is then true. */
    maxRecords?: number;
    /** Include count comparisons for this read only. Does not change pagination. */
    includeTraversal?: boolean;
}

/** Count evidence, not a snapshot or a diagnosis of why rows were absent. */
export interface RecordTraversal {
    windowsRead: number;
    /** Short windows, not missing records: cursor windows can overlap. */
    windowsWithGaps: number;
    /** True if any window was short, false if all matched, otherwise unknown. */
    gapObserved: boolean | null;
    /** First request's reported count, before subtracting the starting offset. */
    initialTotal: number | null;
    /** Rows given to onPage after deduplication and truncation. */
    returned: number;
    /** Returned minus the initial expectation from the starting offset; null if stopped or any comparison was unknown. */
    differenceFromInitial: number | null;
}

/**
 * Where the next page starts: give it back to `read` as it is, both parts when both are there.
 *
 * - `offset` alone: the order is the caller's own, or no record has been seen yet.
 * - `afterSysId`: the order is ours, and this is the last sys_id seen.
 * - `afterSysId` with `offset`: the windows after that sys_id returned no record up to that offset (the user may not
 *   read those), and the total says there are more. Without the offset the same empty window would be read again.
 */
export type NextPage = { offset: number; afterSysId?: undefined } | { afterSysId: string; offset?: number };

export interface ReadPagesResult {
    /**
     * Records the query matched when the first page was read. After afterSysId, the records left after that sys_id
     * at the time: the instance counts what the query, with the cursor, matches.
     */
    total?: number;
    /** Records given to onPage. */
    read: number;
    pages: number;
    /** Records read twice (the table changed while it was read) and given once. */
    repeated: number;
    /** True when records after the last one read match. */
    more: boolean;
    /** How to read the next page. Always there when `more` is true, also after a page with no record on it. */
    next?: NextPage;
    /** True when the order is ours (ORDERBYsys_id) and pages after the first are read by sys_id. */
    bySysId: boolean;
    /** Present only when includeTraversal was requested. */
    traversal?: RecordTraversal;
}

/** Reads the pages of a query through the Table API. */
export class RecordPages {
    private readonly _api: TableAPIRequest;

    constructor(instance: ServiceNowInstance) {
        this._api = new TableAPIRequest(instance);
    }

    /**
     * One page, or every page with `all`, given to `onPage` as they come. With the order this adds (ORDERBYsys_id),
     * pages after the first are read by sys_id; with the caller's own ORDERBY, by offset, and a record read twice is
     * given once.
     *
     * A page can hold fewer records than its window, or none, with more behind it. By sys_id, reading goes on after
     * the last record seen, and past a window with none by offset until a record appears or the total is passed.
     */
    public async read(options: ReadPagesOptions): Promise<ReadPagesResult> {
        if (!Number.isInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 10000) {
            throw new Error('pageSize must be an integer from 1 to 10000.');
        }
        if (options.afterSysId !== undefined && !SYS_ID.test(options.afterSysId)) throw new Error('afterSysId must be a sys_id: 32 hexadecimal characters.');
        const query = options.query ?? '';
        const bySysId = pagesBySysId(query);
        if (options.afterSysId !== undefined && !bySysId) {
            throw new Error('afterSysId reads the records after a sys_id in sys_id order; this query has its own ORDERBY or ^NQ, so read it by offset.');
        }
        const fields = options.fields?.filter(Boolean) ?? [];
        const addedSysId = fields.length > 0 && !fields.includes('sys_id');
        const seen = new Set<string>();
        const startOffset = options.offset ?? 0;
        let offset = startOffset;
        const includeTraversal = options.includeTraversal === true;
        let windowsWithGaps = 0;
        let unknownWindow = false;
        let after = options.afterSysId;
        let pages = 0;
        let read = 0;
        let repeated = 0;
        let total: number | undefined;
        // Places in the query's list that reading has passed: see the guard at the end of the loop.
        let passed = 0;
        const finish = (more: boolean): ReadPagesResult => {
            const next: NextPage | undefined = !more ? undefined : after === undefined ? { offset } : { afterSysId: after, ...(offset ? { offset } : {}) };
            const result: ReadPagesResult = { ...(total === undefined ? {} : { total }), read, pages, repeated, more, ...(next ? { next } : {}), bySysId };
            if (includeTraversal) {
                const initialTotal = Number.isSafeInteger(total) && total >= 0 ? total : null;
                result.traversal = {
                    windowsRead: pages,
                    windowsWithGaps,
                    gapObserved: windowsWithGaps > 0 ? true : unknownWindow ? null : false,
                    initialTotal,
                    returned: read,
                    differenceFromInitial: more || unknownWindow || initialTotal === null ? null : read - Math.max(0, initialTotal - startOffset)
                };
            }
            return result;
        };
        for (;;) {
            const remaining = options.maxRecords === undefined ? Number.POSITIVE_INFINITY : options.maxRecords - read;
            const params: Record<string, string | number> = {
                sysparm_query: after === undefined ? inStableOrder(query) : queryAfter(query, after),
                sysparm_limit: options.pageSize,
                sysparm_offset: offset,
                sysparm_display_value: options.displayValue ? 'true' : 'false'
            };
            if (fields.length) params.sysparm_fields = (addedSysId ? [...fields, 'sys_id'] : fields).join(',');
            const response = await this._api.get<{ result?: unknown }>(options.table, params);
            if (!response || response.status !== 200) {
                throw new RecordPageError(`Reading ${options.table} failed: HTTP ${response?.status ?? 'with no response'}.`);
            }
            const result = (response.bodyObject)?.result;
            if (!Array.isArray(result) || result.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
                const shape = result === undefined ? 'no result' : result === null ? 'result null' : Array.isArray(result) ? 'entries that are not records' : `result ${typeof result}`;
                throw new RecordPageError(`Reading ${options.table} returned no list of records (HTTP 200 with ${shape}).`);
            }
            const rows = result as Array<Record<string, unknown>>;
            pages++;
            const pageTotal = totalOf(response.headers);
            // An empty window may contain only unreadable rows. Without a count we cannot certify an export.
            if (options.all && pageTotal === undefined) {
                throw new RecordPageError(`Reading all of ${options.table} requires X-Total-Count. The response omitted a usable count, so completeness cannot be verified. Request a single page instead.`);
            }
            // The first page's total is what matched; a page after a sys_id counts only what is left after it.
            if (pages === 1) total = pageTotal;
            // An instance that ignored the condition gives the first page again, and would without end. Before anything of
            // it is passed on.
            const firstId = text(rows[0]?.sys_id);
            if (after && FULL_ID.test(after) && FULL_ID.test(firstId) && firstId <= after) {
                throw new RecordPageError(`The instance did not apply the condition for the next page of ${options.table} (records after sys_id ${after}). Give the query an order of its own, such as ORDERBYsys_created_on, to page by offset.`);
            }
            const page = pageOf(rows.length, offset, options.pageSize, pageTotal);
            if (includeTraversal) {
                // Compare the raw response before dropping repeats or cutting to maxRecords.
                const { state } = recordWindowCoverage(page);
                if (state === 'partial') windowsWithGaps++;
                if (state === 'unknown') unknownWindow = true;
            }
            const given: Array<Record<string, unknown>> = [];
            // Rows of this window dealt with: all of them, unless maxRecords cuts the page.
            let taken = 0;
            let lastId = '';
            for (const row of rows) {
                const id = text(row.sys_id);
                if (id && seen.has(id)) {
                    repeated++;
                    taken++;
                    continue;
                }
                if (given.length >= remaining) break;
                if (id) seen.add(id);
                if (addedSysId) delete row.sys_id;
                given.push(row);
                lastId = id;
                taken++;
            }
            if (given.length) await options.onPage(given);
            read += given.length;
            const cut = taken < rows.length;
            // The next window. After the last record given, when the order is ours: that also covers a cut page, and
            // re-reads at most records this user may not see. A window with nothing new in it, or whose last record has
            // no usable sys_id, is passed by offset, within the same query.
            if (bySysId && SYS_ID.test(lastId)) {
                after = lastId;
                offset = 0;
                passed += rows.length;
                // The cursor keeps earlier records out from here on.
                seen.clear();
            } else {
                // Cut in the caller's own order: which places the hidden records had is not known, so the next read may
                // repeat a record and never skips one.
                offset += cut ? taken : options.pageSize;
                passed += options.pageSize;
            }
            if (cut || !options.all || !page.more || read >= (options.maxRecords ?? Number.POSITIVE_INFINITY)) return finish(cut || page.more);
            // A table that keeps growing would never end the loop: stop well past what the first page counted. Counted
            // in places and not in pages: with many hidden records a page moves reading on by less than its window.
            // Ten pages, or as many records again as there were: a long read of a busy log is not cut off for its growth.
            if (total !== undefined && passed > total + Math.max(10 * options.pageSize, total)) return finish(true);
        }
    }
}



// ---- Writing records to a file.

export const RECORD_FILE_FORMATS = ['jsonl', 'json', 'csv'] as const;
export type RecordFileFormat = (typeof RECORD_FILE_FORMATS)[number];

const FORMAT_NAME: Record<RecordFileFormat, string> = { csv: 'CSV', json: 'a JSON array', jsonl: 'JSON Lines' };

/** The format a path names by its extension: .csv, .json, and anything else JSON Lines. */
export function recordFileFormat(file: string, given?: string): RecordFileFormat {
    if (given) {
        // An unknown one would write a file with nothing in it.
        if (!(RECORD_FILE_FORMATS as readonly string[]).includes(given)) throw new RecordFileError('format_name', `"${given}" is not a file format. Use one of: ${RECORD_FILE_FORMATS.join(', ')}.`);
        return given as RecordFileFormat;
    }
    const extension = path.extname(file).toLowerCase();
    if (extension === '.csv') return 'csv';
    if (extension === '.json') return 'json';
    return 'jsonl';
}

export function describeRecordFileFormat(format: RecordFileFormat): string {
    return FORMAT_NAME[format];
}

export type RecordFileProblem = 'format_name' | 'no_directory' | 'is_directory' | 'append_json' | 'exists' | 'columns_differ' | 'symlink' | 'not_a_file';

/** A file that cannot be written as asked. Raised before anything is read from the instance, except columns_differ. */
export class RecordFileError extends Error {
    constructor(
        public readonly code: RecordFileProblem,
        message: string,
        public readonly suggestions: string[] = []
    ) {
        super(message);
        this.name = 'RecordFileError';
    }
}

/**
 * What can be refused before anything is read: a bare format name taken for a file name, a directory that does not
 * exist, a directory named as the file, --append to a JSON array, and a file that exists when append was not asked.
 *
 * A check of the path, for an early answer. What decides is RecordFile.open, which holds the file from then on.
 */
export function checkRecordFile(file: string, format: RecordFileFormat, append: boolean): void {
    if ((RECORD_FILE_FORMATS as readonly string[]).includes(file.toLowerCase())) {
        throw new RecordFileError('format_name', `The output file "${file}" looks like a format, not a file name.`, [
            `A file in that format: records.${file.toLowerCase()}`,
            `For a file whose name does not say its format, give the format separately: ${file.toLowerCase()}`
        ]);
    }
    const resolved = path.resolve(file);
    const directory = path.dirname(resolved);
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
        throw new RecordFileError('no_directory', `The directory of the output file does not exist: ${directory}.`, ['Create it first, or write to a directory that exists.']);
    }
    const exists = fs.existsSync(resolved);
    if (exists && fs.statSync(resolved).isDirectory()) {
        throw new RecordFileError('is_directory', `The output file names a directory: ${resolved}. Give a file name.`);
    }
    if (append && format === 'json') {
        throw appendJsonError();
    }
    if (exists && !append) {
        throw existsError(resolved);
    }
    if (append && fs.lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) throw symlinkError(resolved);
}

function csvCell(value: unknown): string {
    const cell = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : value && typeof value === 'object' ? shown(value) : '';
    return /[",\n\r]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

const appendJsonError = (): RecordFileError =>
    new RecordFileError('append_json', 'A JSON array cannot be added to: appending works with JSON Lines (.jsonl) and CSV.');

const existsError = (file: string): RecordFileError =>
    new RecordFileError('exists', `${file} already exists, and is not overwritten.`, ['Add these records to it (append).', 'Or write to another file.']);
const symlinkError = (file: string): RecordFileError =>
    new RecordFileError('symlink', `${file} is a symbolic link, and records are not added through one.`, ['Name the file it points to.']);
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/** 0 where the platform has no such flag (Windows): the link is then looked for before opening. */
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
/** Without it, opening a named pipe would wait for its other end. It changes nothing for a regular file. */
const NON_BLOCK = fs.constants.O_NONBLOCK ?? 0;

/**
 * A file that records are added to a page at a time: JSON Lines (one record per line; the one to append to), a JSON
 * array, or CSV (one header; a reference written as its stored value).
 *
 * `open` it before the first record is read, so that a refusal costs nothing; write every page; then `close`, or
 * `abort` when the work failed. The file is opened once and every write goes to that descriptor: what the path names
 * later does not matter.
 */
export class RecordFile {
    public readonly format: RecordFileFormat;
    public readonly path: string;
    private _columns?: string[];
    private _written = 0;
    private _fd?: number;
    private _created = false;
    private _closed = false;

    constructor(
        file: string,
        format: RecordFileFormat,
        private readonly _append: boolean
    ) {
        this.path = path.resolve(file);
        this.format = format;
    }

    /** The number of records written so far. */
    public get count(): number {
        return this._written;
    }

    /**
     * Opens the file: a new one, which must not exist (a symbolic link counts, also one to nothing), or with append
     * the regular file that is there. `write` and `close` call it when it was not called.
     */
    public open(): void {
        if (this._fd !== undefined) return;
        if (this._closed) throw new Error(`${this.path} is closed.`);
        if (this._append && this.format === 'json') throw appendJsonError();
        try {
            this._fd = (this._append ? this._openExisting() : undefined) ?? this._create();
        } catch (error) {
            this._closed = true;
            throw error;
        }
    }

    /** Adds one page. `fields` are the columns asked for, in that order; without them, the columns of the first record. */
    public write(records: Array<Record<string, unknown>>, fields?: string[]): void {
        if (records.length === 0) return;
        this.open();
        let out = '';
        let columnsNow = this._columns;
        switch (this.format) {
            case 'csv': {
                if (!this._columns) {
                    const wanted = fields?.length ? fields : Object.keys(records[0]);
                    const header = wanted.map(column => csvCell(column)).join(',');
                    if (this._size() === 0) out += `${header}\n`;
                    else if (!this._startsWithLine(header)) {
                        throw new RecordFileError('columns_differ', `The header of ${this.path} differs from the columns of these records (${header}); nothing was added to it.`);
                    }
                    columnsNow = wanted;
                }
                const columns = columnsNow;
                for (const record of records) out += `${columns.map(column => csvCell(record[column])).join(',')}\n`;
                break;
            }
            case 'json': {
                for (const record of records) out += `${this._written === 0 && out === '' ? '[\n' : ',\n'}${JSON.stringify(record)}`;
                break;
            }
            case 'jsonl': {
                for (const record of records) out += `${JSON.stringify(record)}\n`;
                break;
            }
        }
        // The first record must not continue the last line of a file that does not end in a line break.
        if (this._written === 0 && this.format !== 'json' && this._endsMidLine()) out = `\n${out}`;
        this._put(out);
        // Only now: after a write that failed, the header is still to be written.
        this._columns = columnsNow;
        this._written += records.length;
    }

    /** Ends the file and closes it. With no record written, a new file is an empty one: "no records" is a file too. */
    public close(): void {
        if (this._closed) return;
        this.open();
        try {
            if (this.format === 'json') this._put(this._written === 0 ? '[\n]\n' : '\n]\n');
        } finally {
            this._release();
        }
    }

    /**
     * Closes the file after a failure: what was written stays, and a JSON array is ended so that it can be read. A
     * file this object created and wrote no record to is removed. Never throws: the failure is what matters.
     */
    public abort(): void {
        if (this._closed) return;
        const unused = this._created && this._written === 0;
        try {
            if (this._written > 0 && this.format === 'json') this._put('\n]\n');
            // Only the file that was created: another one may have taken its name.
            if (unused && this._isAtPath()) fs.unlinkSync(this.path);
        } catch {
            // The caller has the error that led here.
        }
        try {
            this._release();
        } catch {
            // As above.
        }
    }

    private _create(): number {
        try {
            // Exclusive ('x'), so that nothing that appeared since the check is written to, and no link is followed.
            // 'a' and not 'w', so that a write after a failed one was taken back lands at the end of the file.
            // For this user only: it holds instance data, often in a shared directory such as /tmp.
            const fd = fs.openSync(this.path, 'ax+', 0o600);
            this._created = true;
            return fd;
        } catch (error) {
            if (codeOf(error) === 'EEXIST') throw existsError(this.path);
            throw error;
        }
    }

    /** The descriptor of the file to append to, or undefined when there is none. */
    private _openExisting(): number | undefined {
        let fd: number;
        try {
            if (!NO_FOLLOW && fs.lstatSync(this.path).isSymbolicLink()) throw symlinkError(this.path);
            // Read as well as append: the header and the last character are looked at through this descriptor.
            fd = fs.openSync(this.path, fs.constants.O_RDWR | fs.constants.O_APPEND | NO_FOLLOW | NON_BLOCK);
        } catch (error) {
            if (codeOf(error) === 'ENOENT') return undefined;
            if (codeOf(error) === 'ELOOP') throw symlinkError(this.path);
            if (codeOf(error) === 'EISDIR') throw new RecordFileError('is_directory', `The output file names a directory: ${this.path}. Give a file name.`);
            throw error;
        }
        if (fs.fstatSync(fd).isFile()) return fd;
        fs.closeSync(fd);
        throw new RecordFileError('not_a_file', `${this.path} is not a regular file; records are only added to one.`);
    }

    private _size(): number {
        return fs.fstatSync(this._fd).size;
    }

    /** Whether the first line of the file is `line`. Reads no more than that line would take. */
    private _startsWithLine(line: string): boolean {
        const wanted = Buffer.from(line, 'utf8');
        const buffer = Buffer.alloc(wanted.length + 2);
        const length = fs.readSync(this._fd, buffer, 0, buffer.length, 0);
        if (length < wanted.length || !buffer.subarray(0, wanted.length).equals(wanted)) return false;
        const rest = buffer.toString('latin1', wanted.length, length);
        return rest === '' || rest.startsWith('\n') || rest === '\r\n' || (rest === '\r' && this._size() === length);
    }

    private _endsMidLine(): boolean {
        const size = this._size();
        if (size === 0) return false;
        const last = Buffer.alloc(1);
        fs.readSync(this._fd, last, 0, 1, size - 1);
        return last[0] !== 0x0a;
    }

    /** Writes all of it, or leaves the file as it was: half a record would make the count wrong. */
    private _put(content: string): void {
        const data = Buffer.from(content, 'utf8');
        const before = this._size();
        let done = 0;
        try {
            while (done < data.length) done += fs.writeSync(this._fd, data, done, data.length - done);
        } catch (error) {
            // Not when something else wrote to the file meanwhile: that would be cut off with it.
            if (done > 0 && this._size() === before + done) fs.ftruncateSync(this._fd, before);
            throw error;
        }
    }

    private _isAtPath(): boolean {
        const mine = fs.fstatSync(this._fd);
        const there = fs.lstatSync(this.path);
        return mine.dev === there.dev && mine.ino === there.ino;
    }

    private _release(): void {
        this._closed = true;
        const fd = this._fd;
        this._fd = undefined;
        if (fd !== undefined) fs.closeSync(fd);
    }
}

/** Says how many records a failed export left in the file, on the error itself, so that what kind it is stays known. */
function withRecordCount(error: unknown, out: RecordFile, append: boolean): unknown {
    if (out.count > 0 && error instanceof Error) {
        const count = `${out.count} ${out.count === 1 ? 'record' : 'records'}`;
        error.message = `${error.message} ${append ? `${count} had been added to ${out.path}, and are still there.` : `${out.path} holds the ${count} read before that.`}`;
    }
    return error;
}

/**
 * Reads every page of a query into a file: what an export does. The file is opened before anything is read, and
 * closed whatever happens. A failure before the first record leaves no new file; a later one leaves the records
 * written, and its message says how many.
 */
export async function exportRecords(
    instance: ServiceNowInstance,
    options: Omit<ReadPagesOptions, 'onPage' | 'all'> & { file: string; format?: RecordFileFormat; append?: boolean; preview?: number }
): Promise<ReadPagesResult & { file: string; format: RecordFileFormat; written: number; preview: Array<Record<string, unknown>> }> {
    const format = recordFileFormat(options.file, options.format);
    checkRecordFile(options.file, format, Boolean(options.append));
    const out = new RecordFile(options.file, format, Boolean(options.append));
    out.open();
    const preview: Array<Record<string, unknown>> = [];
    const keep = options.preview ?? 3;
    try {
        const result = await new RecordPages(instance).read({
            ...options,
            all: true,
            onPage: records => {
                out.write(records, options.fields);
                for (const record of records) if (preview.length < keep) preview.push(record);
            }
        });
        out.close();
        return { ...result, file: out.path, format, written: out.count, preview };
    } catch (error) {
        out.abort();
        throw withRecordCount(error, out, Boolean(options.append));
    }
}
