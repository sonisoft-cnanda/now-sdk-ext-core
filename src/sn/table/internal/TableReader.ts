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

/** Errors that mean the whole operation cannot continue: nothing read after them would be trustworthy. */
const FATAL = /401|authentication|unauthorized|session|csrf|token|stale|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|No response|Body not XML/i;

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
    private readonly _reads = new Map<string, Promise<Row[]>>();

    private readonly _instance: ServiceNowInstance;

    public constructor(instance: ServiceNowInstance) {
        this._api = new TableAPIRequest(instance);
        this._instance = instance;
    }

    /** Up to `limit` rows. */
    public read(table: string, query: string, fields: string[], limit: number, offset = 0): Promise<Row[]> {
        const cacheKey = JSON.stringify([table, query, fields, limit, offset]);
        let pending = this._reads.get(cacheKey);
        if (pending === undefined) {
            pending = this._fetch(table, query, fields, limit, offset);
            this._reads.set(cacheKey, pending);
        }
        return pending;
    }

    /**
     * Every matching row, read in pages ordered by sys_id. Stops at `max` rows and reports that it did: a result
     * cut short must never look complete.
     */
    public async readAll(table: string, query: string, fields: string[], options: { pageSize?: number; max?: number } = {}): Promise<{ rows: Row[]; truncated: boolean }> {
        const pageSize = options.pageSize ?? 500;
        const max = options.max ?? 20000;
        const selected = fields.includes('sys_id') ? fields : ['sys_id', ...fields];
        const ordered = `${query}${query ? '^' : ''}ORDERBYsys_id`;
        const rows: Row[] = [];
        for (let offset = 0; offset < max; offset += pageSize) {
            // The last page may be shorter than pageSize when max is not a multiple of it: compare with what was asked for.
            const size = Math.min(pageSize, max - offset);
            const page = await this.read(table, ordered, selected, size, offset);
            rows.push(...page);
            if (page.length < size) return { rows, truncated: false };
        }
        // Exactly `max` rows read: one more row decides whether anything was left behind.
        const next = await this.read(table, ordered, ['sys_id'], 1, max);
        return { rows, truncated: next.length > 0 };
    }

    /** The warning for a failed read, or a rethrow when the failure is not one to carry on from. */
    public warning(error: unknown, sourceTable?: string): TableWarning {
        if (isPolicyRefusal(error)) throw error;
        const clean = stripSecretsFromError(error);
        if (isTableReadError(clean)) return clean.warning;
        if (clean instanceof Error && FATAL.test(clean.message)) throw clean;
        return { code: 'request_failed', message: `Read failed${sourceTable ? ` for ${sourceTable}` : ''}. Check the connection and access to that table.`, sourceTable };
    }

    private async _fetch(table: string, query: string, fields: string[], limit: number, offset: number): Promise<Row[]> {
        // A few at a time, and a read the instance put off (202) is asked again: see RequestGate.
        const response = await gatedRead(this._instance, () => this._api.get<{ result: unknown }>(table, {
            sysparm_query: query, sysparm_fields: fields.join(','), sysparm_limit: limit, sysparm_offset: offset,
            sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true', sysparm_no_count: 'true'
        }));
        if (response?.status === 401) throw new Error(`Authentication failed (401) while reading ${table}.`);
        if (response?.status !== 200) {
            const status = response?.status;
            throw new TableReadError({
                code: status === 403 ? 'permission_denied' : status === 404 ? 'not_found' : 'request_failed',
                message: status === 202
                    ? `Reading ${table} was put off by the instance (HTTP 202) and did not complete after ${REQUEST_GATE.retryDelays.length} more tries. The instance is busy with this session's other requests; ask again.`
                    : `Reading ${table} failed (HTTP ${status ?? 'no response'}).`,
                sourceTable: table
            });
        }
        const rows = response.bodyObject?.result;
        if (!Array.isArray(rows) || rows.some(row => row === null || typeof row !== 'object' || Array.isArray(row))) {
            throw new TableReadError({ code: 'malformed_response', message: `Invalid table response from ${table}.`, sourceTable: table });
        }
        return rows as Row[];
    }
}
