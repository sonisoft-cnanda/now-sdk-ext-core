import { jest } from '@jest/globals';
import { TableAPIRequest } from '../../../../../src/comm/http/TableAPIRequest';
import { IHttpResponse } from '../../../../../src/comm/http/IHttpResponse';

export type Row = Record<string, unknown>;
export const id = (value: number): string => value.toString(16).padStart(32, '0');

/** A recorded Table API GET. */
export interface Call { table: string; query: string; fields: string[]; limit: number; offset: number; sensitive?: boolean }

/** An in-memory instance: rows by table, failures by table, and every call made. */
export interface FakeInstance {
    rows: Record<string, Row[]>;
    /** Rows this user may not read: counted in the total, and left out after the limit was applied. */
    hidden(table: string, row: Row): boolean;
    /** A status to answer with, or an error to throw, for every read of that table. */
    failures: Record<string, number | Error>;
    calls: Call[];
    /** Calls to one table. */
    callsTo(table: string): Call[];
}

/** One `^`-separated term of an encoded query. Throws on an operator the fixture does not implement. */
function term(row: Row, expression: string): boolean {
    const match = /^([\w.]+)(ISNOTEMPTY|ISEMPTY|STARTSWITH|LIKE|IN|!=|=)(.*)$/.exec(expression);
    if (!match) throw new Error(`Unsupported fixture query: ${expression}`);
    const value = String(row[match[1]] ?? '');
    switch (match[2]) {
        case 'ISNOTEMPTY': return Boolean(value);
        case 'ISEMPTY': return !value;
        case 'STARTSWITH': return value.startsWith(match[3]);
        case 'LIKE': return value.includes(match[3]);
        case 'IN': return match[3].split(',').includes(value);
        case '!=': return value !== match[3];
        default: return value === match[3];
    }
}

/** Encoded-query matching: `^NQ` separates alternatives, `^` joins terms, `^OR` joins a term to the one before. */
export function matches(row: Row, query: string): boolean {
    return query.split('^NQ').some(part => {
        const groups: string[][] = [];
        for (const piece of part.split('^')) {
            if (!piece || piece.startsWith('ORDERBY')) continue;
            if (piece.startsWith('OR') && groups.length) groups[groups.length - 1].push(piece.slice(2));
            else groups.push([piece]);
        }
        return groups.every(group => group.some(expression => term(row, expression)));
    });
}

function ordered(rows: Row[], query: string): Row[] {
    const order = /(?:^|\^)ORDERBY(DESC)?([\w.]+)/.exec(query);
    if (!order) return rows;
    const sign = order[1] ? -1 : 1;
    return [...rows].sort((a, b) => sign * String(a[order[2]] ?? '').localeCompare(String(b[order[2]] ?? '')));
}

/**
 * Replace TableAPIRequest.get with a reader over `rows`. Honours sysparm_query, sysparm_fields, sysparm_limit and
 * sysparm_offset, and returns only the fields asked for, as the Table API does.
 */
export function fakeTableApi(rows: Record<string, Row[]> = {}): FakeInstance {
    const fake: FakeInstance = { rows, failures: {}, hidden: () => false, calls: [], callsTo: table => fake.calls.filter(call => call.table === table) };
    jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(async <T>(table: string, params: object, sensitive?: boolean): Promise<IHttpResponse<T>> => {
        const query = params as { sysparm_query?: string; sysparm_fields?: string; sysparm_offset?: number; sysparm_limit?: number };
        const fields = (query.sysparm_fields ?? '').split(',').filter(Boolean);
        const limit = query.sysparm_limit ?? 10000;
        const offset = query.sysparm_offset ?? 0;
        fake.calls.push({ table, query: query.sysparm_query ?? '', fields, limit, offset, sensitive });
        const failure = fake.failures[table];
        if (failure instanceof Error) throw failure;
        if (failure !== undefined) return { status: failure, bodyObject: {} } as IHttpResponse<T>;
        const matched = ordered((fake.rows[table] ?? []).filter(row => matches(row, query.sysparm_query ?? '')), query.sysparm_query ?? '');
        // The limit first, then the rows the user may not read, as measured on an instance.
        const page = matched.slice(offset, offset + limit).filter(row => !fake.hidden(table, row));
        const selected = page.map(row => Object.fromEntries(Object.entries(row).filter(([field]) => fields.length === 0 || fields.includes(field))));
        const headers = (params as { sysparm_no_count?: string }).sysparm_no_count ? {} : { 'x-total-count': String(matched.length) };
        return { status: 200, headers, bodyObject: { result: selected } } as unknown as IHttpResponse<T>;
    });
    return fake;
}

/** sys_db_object rows for a chain of tables, child first: `tables(['incident', 'task'])` makes incident extend task. */
export function tableRows(...chains: string[][]): Row[] {
    const byName = new Map<string, Row>();
    let next = 1000;
    for (const chain of chains) {
        for (const name of chain) {
            if (!byName.has(name)) byName.set(name, { name, label: name.replace(/(^|_)(\w)/g, (_m, sep: string, ch: string) => `${sep ? ' ' : ''}${ch.toUpperCase()}`), sys_id: id(next++), super_class: '' });
        }
        chain.forEach((name, index) => {
            const parent = chain[index + 1];
            if (parent) byName.get(name)!.super_class = byName.get(parent)!.sys_id;
        });
    }
    return [...byName.values()];
}
