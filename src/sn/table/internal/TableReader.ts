import { SessionAuthError } from '../../../auth/SessionAuthError';
import { StaleInstanceError } from '../../../exception/StaleInstanceError';
import { totalOf } from '../../internal/ListTotal';
import { InventoryObservation, type ReadCoverage } from '../../internal/ReadCoverage';
import { TableAPIRequest } from '../../../comm/http/TableAPIRequest';
import { gatedRead, REQUEST_GATE } from './RequestGate';
import { isPolicyRefusal } from '../../../policy/PolicyRefusal';
import { stripSecretsFromError } from '../../../util/redact';
import { ServiceNowInstance } from '../../ServiceNowInstance';
import type { TableWarning } from '../TableModels';
import { isTableReadError, TableReadError } from '../TableReadError';

export type Row = Record<string, unknown>;

export const TABLE_NAME = /^[a-zA-Z][a-zA-Z0-9_]*$/;
export const SYS_ID = /^[a-f0-9]{32}$/i;

/** The stored value of a field, whether the Table API returned it bare or as `{value, link}`. */
export const text = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && 'value' in value) return text(value.value);
    return typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
};

/** A ServiceNow boolean: `true`/`false`, `1`/`0`, or undefined when the field was not returned. */
export const flag = (value: unknown): boolean | undefined => {
    const raw = text(value);
    return ['true', '1'].includes(raw) ? true : ['false', '0'].includes(raw) ? false : undefined;
};

/**
 * Whether a sys_db_object row came without its super_class, as it does when an access control on the field hides it.
 * That is not a root table, whose super_class is there and empty: what the table inherits is then not known.
 */
export const parentHidden = (row: Row): boolean => row.super_class === undefined || row.super_class === null;

/** Errors that mean the whole operation cannot continue: nothing read after them would be trustworthy. */
const FATAL = /401|authentication|unauthorized|session|csrf|token|stale|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|No response|Body not XML/i;

/** The rows of one read, and how many the query matches when that was asked for. */
export interface Window { rows: Row[]; total?: number }

/** Every row a query matches, as far as this user may read them. */
export interface AllRows {
    rows: Row[];
    /** True when more match than were asked for. */
    truncated: boolean;
    /** Rows the instance counted and did not return: this user may not read them. */
    hidden: number;
}

/** The warning for rows of `table` that were counted and not returned, or none. `what` names them in the message. */
export function hiddenRows(found: AllRows, table: string, what: string): TableWarning[] {
    return found.hidden
        ? [{ code: 'permission_denied', sourceTable: table, message: `${found.hidden} of the ${what} cannot be read by this user (${table}); they are not included.` }]
        : [];
}

/** More levels than any table hierarchy has; a guard against a loop in the data. */
const MAX_DEPTH = 25;

/**
 * Reads configuration tables for the table module: explicit fields, stored values, no reference links, and one
 * request per distinct read however many callers ask for it.
 *
 * Every read is a Table API GET, so a read-only policy permits it. A policy refusal and an authentication or
 * connection failure are rethrown; anything else becomes a TableReadError the caller can turn into a warning.
 * An empty result always means the instance returned no rows, never that the read failed.
 */
export class TableReader {
    private readonly _api: TableAPIRequest;
    private readonly _reads = new Map<string, Promise<Window>>();
    private readonly _inventories = new Map<string, Set<string>>();

    private readonly _instance: ServiceNowInstance;

    public constructor(instance: ServiceNowInstance) {
        this._api = new TableAPIRequest(instance);
        this._instance = instance;
    }

    /** Up to `limit` rows. */
    public async read(table: string, query: string, fields: string[], limit: number, offset = 0): Promise<Row[]> {
        return (await this._window(table, query, fields, limit, offset, false)).rows;
    }

    /** Up to `limit` rows, and how many match in all when the instance says. */
    public page(table: string, query: string, fields: string[], limit: number): Promise<Window> {
        return this._window(table, query, fields, limit, 0, true);
    }

    /** One window of a query, asked for once however often it is read. `count` asks for the number of matches too. */
    private _window(table: string, query: string, fields: string[], limit: number, offset: number, count: boolean): Promise<Window> {
        const cacheKey = JSON.stringify([table, query, fields, limit, offset, count]);
        let pending = this._reads.get(cacheKey);
        if (pending === undefined) {
            pending = this._fetch(table, query, fields, limit, offset, count);
            this._reads.set(cacheKey, pending);
            // A failure is not an answer: the next caller asks again.
            pending.catch(() => this._reads.delete(cacheKey));
        }
        return pending;
    }

    /**
     * Every matching row, read in pages ordered by sys_id. Stops at `max` rows and reports that it did: a result
     * cut short must never look complete.
     *
     * The instance applies the limit before it leaves out the rows the user may not read (it does so for
     * sys_dictionary), so a short page is not the end: the number of matches it reports with the page decides.
     */
    public async readAll(table: string, query: string, fields: string[], options: { pageSize?: number; max?: number } = {}): Promise<AllRows> {
        const pageSize = options.pageSize ?? 500;
        const max = options.max ?? 20000;
        const selected = fields.includes('sys_id') ? fields : ['sys_id', ...fields];
        const ordered = `${query}${query ? '^' : ''}ORDERBYsys_id`;
        const rows: Row[] = [];
        let total: number | undefined;
        for (let offset = 0; offset < max; offset += pageSize) {
            // The last page may be shorter than pageSize when max is not a multiple of it: compare with what was asked for.
            const size = Math.min(pageSize, max - offset);
            const page = await this._window(table, ordered, selected, size, offset, true);
            rows.push(...page.rows);
            total = page.total;
            // What the instance counted and did not return is hidden from this user: the answer is not the whole one.
            if (total === undefined ? page.rows.length < size : offset + size >= total) return { rows, truncated: false, hidden: Math.max((total ?? 0) - rows.length, 0) };
        }
        // The number of matches settles it. The row at `max` may be a hidden one, with more behind it.
        if (total !== undefined) return { rows, truncated: total > max, hidden: Math.max(Math.min(total, max) - rows.length, 0) };
        // Exactly `max` rows read: one more row decides whether anything was left behind.
        const next = await this.read(table, ordered, ['sys_id'], 1, max);
        return { rows, truncated: next.length > 0, hidden: 0 };
    }

    /**
     * Internal diagnostic scan. Unlike readAll, a short uncounted page cannot prove absence.
     * Do not reuse a cached prefix after a failed attempt. _fetch retains the request gate and
     * error semantics; a failed scan rejects rather than returning an empty inventory.
     */
    public async observeInventory(table: string, query: string, fields: string[], options: { pageSize?: number; max?: number } = {}):
        Promise<{ rows: Row[]; report: ReadCoverage; ref: (row: Row) => string | undefined }> {
        const pageSize = options.pageSize ?? 500;
        const max = options.max ?? 20000;
        if (![pageSize, max].every(n => Number.isSafeInteger(n) && n > 0 && n <= 20000)) throw new RangeError('Invalid inventory bounds');
        const selected = [...new Set(['sys_id', ...fields])];
        const ordered = `${query}${query ? '^' : ''}ORDERBYsys_id`;
        const observation = new InventoryObservation(selected);
        const rows: Row[] = [];
        // An inconsistent scan cannot supply candidates, even from a seemingly valid prefix.
        const finish = (stop: ReadCoverage['stop']) => ({
            rows: stop === 'inconsistent' ? [] : rows, report: observation.finish(stop),
            ref: stop === 'inconsistent' ? () => undefined : observation.ref
        });
        for (let offset = 0, page = 0; offset < max && page < 40; offset += pageSize, page++) {
            const size = Math.min(pageSize, max - offset);
            const window = await this._fetch(table, ordered, selected, size, offset, true, true);
            if (!observation.page(offset, size, window.rows, window.total)) return finish('inconsistent');
            rows.push(...window.rows);
            if (window.total === undefined) {
                if (window.rows.length < size) return finish('short-page');
            } else if (offset + size >= window.total) return finish('count');
        }
        return finish('limit');
    }

    /**
     * Read the column names of several tables ahead, in a few requests: one or two for where each table sits,
     * one for the dictionary of all of them. `inventory` then answers from memory.
     *
     * A reader that is about to query twenty metadata tables, and checks before each query that the table has
     * the column it filters on, otherwise spends two or three requests per table finding out: thirty of the
     * fifty-seven a table profile made on a real instance.
     *
     * A table that is not found, or whose columns could not all be read, is left out, so the caller's own
     * lookup still runs for it and reports the failure as it always did. Only a policy refusal or a lost session
     * is thrown.
     */
    public async prime(tables: string[]): Promise<void> {
        const wanted = [...new Set(tables)].filter(name => TABLE_NAME.test(name) && !this._inventories.has(name));
        if (!wanted.length) return;
        try {
            // Where each table sits: the tables asked for, then their parents, level by level.
            const byId = new Map<string, Row>();
            const byName = new Map<string, Row>();
            const keep = (rows: Row[]): void => {
                for (const row of rows) {
                    if (SYS_ID.test(text(row.sys_id)) && TABLE_NAME.test(text(row.name))) {
                        byId.set(text(row.sys_id), row);
                        byName.set(text(row.name), row);
                    }
                }
            };
            keep(await this.read('sys_db_object', `nameIN${wanted.join(',')}`, ['sys_id', 'name', 'super_class'], wanted.length + 1));
            for (let level = 0; level < MAX_DEPTH; level++) {
                const parents = [...new Set([...byId.values()].map(row => text(row.super_class)).filter(id => SYS_ID.test(id) && !byId.has(id)))];
                if (!parents.length) break;
                const before = byId.size;
                keep(await this.read('sys_db_object', `sys_idIN${parents.join(',')}`, ['sys_id', 'name', 'super_class'], parents.length + 1));
                if (byId.size === before) break;
            }
            const chain = (name: string): string[] | undefined => {
                const names: string[] = [];
                let row = byName.get(name);
                while (row && names.length <= MAX_DEPTH) {
                    names.push(text(row.name));
                    if (parentHidden(row)) return undefined;
                    const parent = text(row.super_class);
                    if (!parent) return names;
                    row = byId.get(parent);
                }
                // A parent that was not returned, as a row or as the reference to it: the chain is not known, so neither are the columns.
                return undefined;
            };
            const chains = new Map(wanted.map(name => [name, chain(name)] as const).filter((entry): entry is readonly [string, string[]] => entry[1] !== undefined));
            const all = [...new Set([...chains.values()].flat())];
            if (!all.length) return;
            const dictionary = await this.readAll('sys_dictionary', `nameIN${all.join(',')}^elementISNOTEMPTY`, ['name', 'element'], { pageSize: 2000, max: 20000 });
            if (dictionary.truncated) return;
            const own = new Map<string, Set<string>>();
            for (const row of dictionary.rows) {
                const name = text(row.name);
                const element = text(row.element);
                // Checked on the values returned: only a row for a table that was asked about counts.
                if (!all.includes(name) || !element) continue;
                if (!own.has(name)) own.set(name, new Set());
                own.get(name).add(element);
            }
            for (const [name, names] of chains) {
                const fields = new Set<string>(['sys_id']);
                for (const ancestor of names) for (const element of own.get(ancestor) ?? []) fields.add(element);
                this._inventories.set(name, fields);
            }
        } catch (error) {
            // Throws for a refusal or a lost session. Anything else: nothing is primed, and each table's own lookup reports it.
            this.warning(error, 'sys_dictionary');
        }
    }

    /** The column names of a table read ahead with `prime`, its inherited ones included; undefined when it was not. */
    public inventory(table: string): Set<string> | undefined {
        return this._inventories.get(table);
    }

    /** The warning for a failed read, or a rethrow when the failure is not one to carry on from. */
    public warning(error: unknown, sourceTable?: string): TableWarning {
        if (isPolicyRefusal(error)) throw error;
        const clean = stripSecretsFromError(error);
        if (isTableReadError(clean)) return clean.warning;
        if (clean instanceof SessionAuthError || clean instanceof StaleInstanceError || (clean instanceof Error && FATAL.test(clean.message))) throw clean;
        return { code: 'request_failed', message: `Read failed${sourceTable ? ` for ${sourceTable}` : ''}. Check the connection and access to that table.`, sourceTable };
    }

    // Hierarchy reads carry parent IDs; diagnostic inventories can include raw defaults and scripts.
    private async _fetch(table: string, query: string, fields: string[], limit: number, offset: number, count: boolean, sensitive = table === 'sys_db_object'): Promise<Window> {
        // A few at a time, and a read the instance put off (202) is asked again: see RequestGate.
        const response = await gatedRead(this._instance, () => this._api.get<{ result: unknown }>(table, {
            sysparm_query: query, sysparm_fields: fields.join(','), sysparm_limit: limit, sysparm_offset: offset,
            sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true',
            ...(count ? {} : { sysparm_no_count: 'true' })
        }, sensitive));
        if (response?.status === 401) throw new Error(`Authentication failed (401) while reading ${table}.`);
        if (response?.status !== 200) {
            const status = response?.status;
            throw new TableReadError({
                code: status === 403 ? 'permission_denied' : status === 404 ? 'not_found' : 'request_failed',
                message: status === 202
                    ? `Reading ${table} was put off by the instance (HTTP 202) and did not complete after ${REQUEST_GATE.retryDelays.length} more tries. The instance is busy with this user's other requests; ask again.`
                    : `Reading ${table} failed (HTTP ${status ?? 'no response'}).`,
                sourceTable: table
            });
        }
        const rows = response.bodyObject?.result;
        if (!Array.isArray(rows) || rows.some(row => row === null || typeof row !== 'object' || Array.isArray(row))) {
            throw new TableReadError({ code: 'malformed_response', message: `Invalid table response from ${table}.`, sourceTable: table });
        }
        return { rows: rows as Row[], total: count ? totalOf(response.headers) : undefined };
    }
}
