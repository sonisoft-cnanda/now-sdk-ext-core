import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import type { ServiceNowInstance } from "../ServiceNowInstance";

export const SYS_ID = /^[0-9a-f]{32}$/;
export const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A field read with `sysparm_display_value=all`. */
export interface FieldPair {
    value: string;
    display_value: string;
}

/** Options of {@link TableReader.rows}. */
export interface RowsOptions {
    limit?: number;
    /** `false` (default) for raw values, `all` for {@link FieldPair}s. */
    display?: "false" | "all";
    /** Skip the count behind `X-Total-Count`, which repeats the whole query on a large table. */
    noCount?: boolean;
    offset?: number;
}

/**
 * Bounded Table API reads for managers that look at record contents. Requests are marked sensitive, so a failure
 * logs no query or body. Anything but a 200 with a row list throws: "no rows" is never a guess.
 */
export class TableReader {
    private readonly _table: TableAPIRequest;

    public constructor(instance: ServiceNowInstance) {
        this._table = new TableAPIRequest(instance);
    }

    /** Raw rows. */
    public async rows(table: string, query: string, fields: string, options: RowsOptions = {}): Promise<Array<Record<string, string>>> {
        return this._rows<Record<string, string>>(table, query, fields, { ...options, display: "false" });
    }

    /** Rows with raw and display values. */
    public async pairs(table: string, query: string, fields: string, options: RowsOptions = {}): Promise<Array<Record<string, FieldPair>>> {
        return this._rows<Record<string, FieldPair>>(table, query, fields, { ...options, display: "all" });
    }

    /** Whether a record exists, as far as this user can see. */
    public async exists(table: string, sysId: string): Promise<boolean> {
        const [row] = await this.rows(table, `sys_id=${sysId}`, "sys_id", { limit: 1 });
        return row?.["sys_id"] === sysId;
    }

    private async _rows<T>(table: string, query: string, fields: string, options: RowsOptions): Promise<T[]> {
        const response = await this._table.get<{ result?: T[] }>(table, {
            sysparm_query: query, sysparm_fields: fields, sysparm_limit: options.limit ?? 100, sysparm_display_value: options.display,
            sysparm_exclude_reference_link: "true", ...(options.noCount ? { sysparm_no_count: "true" } : {}), ...(options.offset ? { sysparm_offset: options.offset } : {})
        }, true);
        const result = response?.status === 200 ? response.bodyObject?.result : undefined;
        if (!Array.isArray(result)) throw new Error(`Could not read ${table} (status ${response?.status ?? "unknown"}).`);
        return result;
    }
}

/** A limit within 1 to `max`, or an error. */
export function checkedLimit(value: number | undefined, byDefault: number, max: number): number {
    const limit = value ?? byDefault;
    if (!Number.isInteger(limit) || limit < 1 || limit > max) throw new Error(`limit must be a whole number from 1 to ${max}`);
    return limit;
}
