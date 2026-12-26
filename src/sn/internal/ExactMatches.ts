import type { TableAPIRequest } from '../../comm/http/TableAPIRequest';
import { totalOf } from './ListTotal';

const PAGE_SIZE = 100;
/** The most records looked through for one name. */
export const EXACT_MATCH_CAP = 1000;

/** What {@link exactMatches} found. */
export interface ExactMatches<T> {
    /** The rows that match exactly, by sys_id, each once. */
    rows: T[];
    /**
     * `complete`: every record the query matches was looked at. `stopped`: `enough` was satisfied first. `capped`:
     * EXACT_MATCH_CAP records were looked at and more match the query, so what else matches exactly is not known.
     * `failed`: a read did not return a list; `status` is its HTTP status.
     */
    outcome: 'complete' | 'stopped' | 'capped' | 'failed';
    status?: number;
}

/**
 * The records of a query that match exactly, as `isExact` decides on the values returned.
 *
 * `name=x` in an encoded query is not case-sensitive on every instance, so the exact matches can sit anywhere among
 * the rows returned: a fixed small limit can miss the second one, and the first would then look like the only one.
 */
export async function exactMatches<T extends { sys_id?: unknown }>(
    api: TableAPIRequest, table: string, query: string, isExact: (row: T) => boolean,
    options: { enough?: (rows: T[]) => boolean; fields?: string } = {}
): Promise<ExactMatches<T>> {
    const enough = options.enough ?? (rows => rows.length > 1);
    const found = new Map<unknown, T>();
    for (let offset = 0; ;) {
        const response = await api.get<{ result: T[] }>(table, {
            sysparm_query: `${query}^ORDERBYsys_id`, ...(options.fields ? { sysparm_fields: options.fields } : {}),
            sysparm_limit: PAGE_SIZE, sysparm_offset: offset
        });
        if (response?.status !== 200 || !Array.isArray(response.bodyObject?.result)) return { rows: [...found.values()], outcome: 'failed', status: response?.status };
        for (const row of response.bodyObject.result) if (isExact(row)) found.set(row.sys_id, row);
        const rows = [...found.values()];
        // The limit is applied before the rows this user may not read are left out: the number of matches decides
        // whether there are more, and the next page starts after the window, not after the rows that came back.
        const total = totalOf(response.headers);
        const more = total === undefined ? response.bodyObject.result.length >= PAGE_SIZE : offset + PAGE_SIZE < total;
        if (!more) return { rows, outcome: 'complete' };
        if (enough(rows)) return { rows, outcome: 'stopped' };
        offset += PAGE_SIZE;
        if (offset >= EXACT_MATCH_CAP) return { rows, outcome: 'capped' };
    }
}
