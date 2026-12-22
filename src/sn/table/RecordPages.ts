/**
 * Reading every record a query matches, a page at a time, and writing them to a file as they come.
 *
 * Shared by the CLI (nex query --all --output) and the MCP server (query_table's cursor, export_records), so both
 * page the same way and say the same things about what they read.
 *
 * What decides whether more records match is the instance's total (X-Total-Count), sent with every page. A page
 * shorter than the limit is not the end: the instance leaves out records the user may not read after counting them.
 *
 * Pages are read by sys_id when the order is ours: each page asks for the records after the last sys_id read.
 * Measured on a table that grows while it is read (syslog_transaction, about 15,000 rows): pages by offset repeated
 * 11 records, because a record created ahead of the offset pushes the rest along by one.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { TableAPIRequest } from '../../comm/http/TableAPIRequest';
import type { ServiceNowInstance } from '../ServiceNowInstance';

/** Where one page sits among the records a query matches. */
export interface RecordPage {
    /** Records on this page. */
    count: number;
    limit: number;
    /** True when records after this page match the query. */
    more: boolean;
    /** The offset of the next page, when there is one. */
    nextOffset?: number;
    offset: number;
    /** Records the query matches, when the instance said. */
    total?: number;
}

/** Where a page of `count` records read at `offset` with `limit` sits among `total`. */
export function pageOf(count: number, offset: number, limit: number, total?: number): RecordPage {
    // Without a total the only sign is a full page: more may match.
    const more = total === undefined ? count >= limit : offset + count < total && count > 0;
    const page: RecordPage = { count, limit, more, offset, ...(total === undefined ? {} : { total }) };
    if (more) page.nextOffset = offset + Math.max(count, 1);
    return page;
}

/** An encoded query with a sort order: ORDERBYsys_id is added when it has none, so that pages do not overlap. */
export function inStableOrder(query: string): string {
    if (/(?:^|\^)ORDERBY/.test(query)) return query;
    return query ? `${query}^ORDERBYsys_id` : 'ORDERBYsys_id';
}

/**
 * Whether pages of this query can be read by sys_id: only when it has no order of its own, and no ^NQ, where a
 * condition added at the end would bind to the last group only.
 */
export function pagesBySysId(query: string): boolean {
    return !/(?:^|\^)ORDERBY/.test(query) && !/\^NQ/.test(query);
}

/** The query for the page after `sysId`, in sys_id order. */
export function queryAfter(query: string, sysId: string): string {
    return `${query ? `${query}^` : ''}sys_id>${sysId}^ORDERBYsys_id`;
}

/** A failure to read a page: the response was not a list of records. Says the status and shape, never the body. */
export class RecordPageError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RecordPageError';
    }
}

const SYS_ID = /^[0-9a-f]{32}$/i;

function text(value: unknown): string {
    if (value && typeof value === 'object') {
        const inner = (value as { value?: unknown }).value;
        return typeof inner === 'string' ? inner : '';
    }
    return typeof value === 'string' ? value : '';
}

function totalOf(headers: unknown): number | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const raw = (headers as Record<string, unknown>)['x-total-count'] ?? (headers as Record<string, unknown>)['X-Total-Count'];
    const value: unknown = Array.isArray(raw) ? (raw as unknown[])[0] : raw;
    return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : typeof value === 'number' ? value : undefined;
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
    /** Where to start, by offset: for the first page only. */
    offset?: number;
    /** Where to start, after this sys_id, in sys_id order: the next page a previous read named. */
    afterSysId?: string;
    /** Read every page. Without it, one page is read. */
    all: boolean;
    /** Called with each page's records, in order, with any already given dropped. */
    onPage: (records: Array<Record<string, unknown>>) => void | Promise<void>;
    /** Stop after this many records, the last page cut to fit; more is then true. */
    maxRecords?: number;
}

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
    /** How to read the next page, when more match: after a sys_id when the order is ours, otherwise by offset. */
    next?: { offset: number } | { afterSysId: string };
    /** True when the order is ours (ORDERBYsys_id) and pages after the first are read by sys_id. */
    bySysId: boolean;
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
        let offset = options.offset ?? 0;
        let after = options.afterSysId;
        let pages = 0;
        let read = 0;
        let repeated = 0;
        let total: number | undefined;
        const finish = (more: boolean, lastId: string): ReadPagesResult => {
            // The next page: after the last sys_id given when the order is ours, otherwise by offset.
            const next = !more ? undefined : bySysId && SYS_ID.test(lastId) ? { afterSysId: lastId } : { offset };
            return { ...(total === undefined ? {} : { total }), read, pages, repeated, more, ...(next ? { next } : {}), bySysId };
        };
        for (;;) {
            const remaining = options.maxRecords === undefined ? Number.POSITIVE_INFINITY : options.maxRecords - read;
            const params: Record<string, string | number> = {
                sysparm_query: after === undefined ? inStableOrder(query) : queryAfter(query, after),
                sysparm_limit: options.pageSize,
                sysparm_offset: after === undefined ? offset : 0,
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
            // The first page's total is what matched; a page after a sys_id counts only what is left after it.
            if (pages === 1) total = pageTotal;
            const page = pageOf(rows.length, after === undefined ? offset : 0, options.pageSize, pageTotal);
            const fresh: Array<{ id: string; row: Record<string, unknown> }> = [];
            for (const row of rows) {
                const id = text(row.sys_id);
                if (id && seen.has(id)) {
                    repeated++;
                    continue;
                }
                if (id) seen.add(id);
                if (addedSysId) delete row.sys_id;
                fresh.push({ id, row });
            }
            const given = fresh.length > remaining ? fresh.slice(0, remaining) : fresh;
            if (given.length) await options.onPage(given.map(entry => entry.row));
            read += given.length;
            const lastId = given.length ? given[given.length - 1].id : (after ?? '');
            if (after === undefined) offset += given.length + (rows.length - fresh.length);
            const cut = given.length < fresh.length;
            if (cut || !options.all || !page.more) return finish(cut || page.more, lastId);
            if (bySysId) {
                if (!SYS_ID.test(lastId)) return finish(true, lastId);
                after = lastId;
            }
            // A table that keeps growing would never end the loop: stop well past what the first page counted.
            if (total !== undefined && pages > Math.ceil(total / options.pageSize) + 10) return finish(true, lastId);
        }
    }
}


// ---- Writing records to a file.

export const RECORD_FILE_FORMATS = ['jsonl', 'json', 'csv'] as const;
export type RecordFileFormat = (typeof RECORD_FILE_FORMATS)[number];

const FORMAT_NAME: Record<RecordFileFormat, string> = { csv: 'CSV', json: 'a JSON array', jsonl: 'JSON Lines' };

/** The format a path names by its extension: .csv, .json, and anything else JSON Lines. */
export function recordFileFormat(file: string, given?: string): RecordFileFormat {
    if (given) return given as RecordFileFormat;
    const extension = path.extname(file).toLowerCase();
    if (extension === '.csv') return 'csv';
    if (extension === '.json') return 'json';
    return 'jsonl';
}

export function describeRecordFileFormat(format: RecordFileFormat): string {
    return FORMAT_NAME[format];
}

export type RecordFileProblem = 'format_name' | 'no_directory' | 'is_directory' | 'append_json' | 'exists' | 'columns_differ';

/** A file that cannot be written as asked. Raised before anything is read, except columns_differ. */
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
        throw new RecordFileError('append_json', 'A JSON array cannot be added to: appending works with JSON Lines (.jsonl) and CSV.');
    }
    if (exists && !append) {
        throw new RecordFileError('exists', `${resolved} already exists, and is not overwritten.`, ['Add these records to it (append).', 'Or write to another file.']);
    }
}

function csvCell(value: unknown): string {
    const cell = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : value && typeof value === 'object' ? text(value) : '';
    return /[",\n\r]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

function firstLine(file: string): string {
    const content = fs.readFileSync(file, 'utf8');
    const end = content.indexOf('\n');
    return (end === -1 ? content : content.slice(0, end)).replace(/\r$/, '');
}

/**
 * A file that records are added to a page at a time: JSON Lines (one record per line; the one to append to), a JSON
 * array, or CSV (one header; a reference written as its stored value). Open it once, write every page, then close.
 */
export class RecordFile {
    public readonly format: RecordFileFormat;
    public readonly path: string;
    private _columns?: string[];
    private _written = 0;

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

    /** Adds one page. `fields` are the columns asked for, in that order; without them, the columns of the first record. */
    public write(records: Array<Record<string, unknown>>, fields?: string[]): void {
        if (records.length === 0) return;
        let out = '';
        switch (this.format) {
            case 'csv': {
                if (!this._columns) {
                    this._columns = fields?.length ? fields : Object.keys(records[0]);
                    const header = this._columns.map(column => csvCell(column)).join(',');
                    const existing = this._append && fs.existsSync(this.path) ? firstLine(this.path) : '';
                    if (existing && existing !== header) {
                        throw new RecordFileError('columns_differ', `${this.path} has other columns (${existing}) than these records (${header}); nothing was added to it.`);
                    }
                    if (!existing) out += `${header}\n`;
                }
                const columns = this._columns;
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
        fs.appendFileSync(this.path, out);
        this._written += records.length;
    }

    public close(): void {
        if (this.format === 'json') {
            if (this._written === 0) fs.appendFileSync(this.path, '[');
            fs.appendFileSync(this.path, '\n]\n');
        }
        // Nothing was written and nothing was there: leave an empty file, so that "no records" is a file too.
        if (!fs.existsSync(this.path)) fs.writeFileSync(this.path, '');
    }
}

/** Reads every page of a query into a file: what an export does. Closes the file whatever happens. */
export async function exportRecords(
    instance: ServiceNowInstance,
    options: Omit<ReadPagesOptions, 'onPage' | 'all'> & { file: string; format?: RecordFileFormat; append?: boolean; preview?: number }
): Promise<ReadPagesResult & { file: string; format: RecordFileFormat; written: number; preview: Array<Record<string, unknown>> }> {
    const format = recordFileFormat(options.file, options.format);
    checkRecordFile(options.file, format, Boolean(options.append));
    const out = new RecordFile(options.file, format, Boolean(options.append));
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
        return { ...result, file: out.path, format, written: out.count, preview };
    } finally {
        out.close();
    }
}
