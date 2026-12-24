import { sinceClause } from "../../util/TimeWindow";
import { SYS_ID, TABLE_NAME, TableReader, checkedLimit } from "../internal/TableReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** Options of {@link RecordHistoryReader.history}. */
export interface RecordHistoryOptions {
    table: string;
    sysId: string;
    /** Only changes of this field. */
    field?: string;
    /** `30m`, `2h`, `7d`, or a UTC date or date-time. */
    since?: string;
    /** 1 to 200, default 20. */
    limit?: number;
}

/** One change of one field. */
export interface FieldChange {
    sysId: string;
    /** UTC. */
    changedOn: string;
    /** User name. */
    user: string;
    field: string;
    /** Raw values. */
    oldValue: string;
    newValue: string;
    reason: string;
}

/** Result of {@link RecordHistoryReader.history}. */
export interface RecordHistoryResult {
    /** `table` is the record's own class. */
    record: { table: string; sysId: string; exists: boolean };
    /** Newest first. */
    changes: FieldChange[];
    hasMore: boolean;
    /** What an empty result does and does not say. */
    notes: string[];
}

/** Options of {@link RecordHistoryReader.journal}. */
export interface RecordJournalOptions {
    table: string;
    sysId: string;
    /** Only this journal field, for example `work_notes` or `comments`. */
    element?: string;
    /** 1 to 200, default 20. */
    limit?: number;
}

/** One comment or work note. */
export interface JournalEntry {
    sysId: string;
    element: string;
    /** UTC. */
    createdOn: string;
    /** User name. */
    createdBy: string;
    value: string;
}

/** Result of {@link RecordHistoryReader.journal}. */
export interface RecordJournalResult {
    record: { table: string; sysId: string };
    /** Newest first. */
    entries: JournalEntry[];
    hasMore: boolean;
    notes: string[];
}

/** Reads what changed on one record (`sys_audit`) and who wrote what on it (`sys_journal_field`), as rows. Reads only. */
export class RecordHistoryReader {
    private readonly _reader: TableReader;

    /** @param instance The instance that holds the record. */
    public constructor(instance: ServiceNowInstance) {
        this._reader = new TableReader(instance);
    }

    /**
     * Field changes of a record, newest first. Also works for a deleted record, whose audit rows stay.
     *
     * @throws Error when the record does not exist and has no audit rows
     */
    public async history(options: RecordHistoryOptions): Promise<RecordHistoryResult> {
        const limit = this._check(options, options.field);
        const record = await this._record(options.table, options.sysId, "sys_id,sys_class_name");
        const table = record?.["sys_class_name"] || options.table;
        const query = [
            `tablename=${table}`, `documentkey=${options.sysId}`, options.field && `fieldname=${options.field}`, options.since !== undefined && sinceClause(options.since),
            "ORDERBYDESCsys_created_on", "ORDERBYDESCsys_id"
        ].filter(Boolean).join("^");
        const rows = await this._reader.rows("sys_audit", query, "sys_id,tablename,documentkey,fieldname,oldvalue,newvalue,user,reason,sys_created_on", { limit: limit + 1, noCount: true });
        if (rows.some(row => row["documentkey"] !== options.sysId || row["tablename"] !== table || (options.field && row["fieldname"] !== options.field))) {
            throw new Error("sys_audit answered about another record or field.");
        }
        if (!record && !rows.length) {
            throw new Error(`${options.table} ${options.sysId} was not found and has no audit rows. Pass the record's own class (incident, not task); you may also not be allowed to read it.`);
        }
        return {
            record: { table, sysId: options.sysId, exists: record !== undefined },
            changes: rows.slice(0, limit).map(row => ({
                sysId: row["sys_id"], changedOn: row["sys_created_on"] ?? "", user: row["user"] ?? "", field: row["fieldname"] ?? "",
                oldValue: row["oldvalue"] ?? "", newValue: row["newvalue"] ?? "", reason: row["reason"] ?? ""
            })),
            hasMore: rows.length > limit,
            notes: rows.length ? [] : [
                "No audit row was found, which does not prove nothing changed: only admins can read sys_audit, and only audited tables and fields are recorded.",
                "Changes by import sets, update sets, XML imports and upgrades are never audited."
            ]
        };
    }

    /** Journal entries (comments, work notes) of a record, newest first. */
    public async journal(options: RecordJournalOptions): Promise<RecordJournalResult> {
        const limit = this._check(options, options.element);
        const record = await this._record(options.table, options.sysId, "sys_id,sys_class_name,comments,work_notes,comments_and_work_notes");
        if (!record) throw new Error(`${options.table} ${options.sysId} was not found, or you may not read it.`);
        // Keyed on element_id only: the row's table is not always the record's own class.
        const query = [`element_id=${options.sysId}`, options.element && `element=${options.element}`, "ORDERBYDESCsys_created_on", "ORDERBYDESCsys_id"].filter(Boolean).join("^");
        const rows = await this._reader.rows("sys_journal_field", query, "sys_id,element_id,element,value,sys_created_on,sys_created_by", { limit: limit + 1, noCount: true });
        if (rows.some(row => row["element_id"] !== options.sysId)) throw new Error("sys_journal_field answered about another record.");
        const shown = options.element ? [record[options.element]] : [record["comments"], record["work_notes"], record["comments_and_work_notes"]];
        return {
            record: { table: record["sys_class_name"] || options.table, sysId: options.sysId },
            entries: rows.slice(0, limit).map(row => ({
                sysId: row["sys_id"], element: row["element"] ?? "", createdOn: row["sys_created_on"] ?? "", createdBy: row["sys_created_by"] ?? "", value: row["value"] ?? ""
            })),
            hasMore: rows.length > limit,
            notes: rows.length ? [] : [shown.some(text => text?.trim())
                ? "The record shows journal text, so there are entries: you may not read sys_journal_field."
                : "No journal entry was found; entries you may not read are not reported."]
        };
    }

    private _check(options: { table: string; sysId: string; limit?: number }, field: string | undefined): number {
        if (!TABLE_NAME.test(options.table)) throw new Error("table must be a table name");
        if (!SYS_ID.test(options.sysId)) throw new Error("sysId must be a 32-character lowercase sys_id");
        if (field !== undefined && !TABLE_NAME.test(field)) throw new Error("the field must be a field name");
        return checkedLimit(options.limit, 20, 200);
    }

    private async _record(table: string, sysId: string, fields: string): Promise<Record<string, string> | undefined> {
        const [row] = await this._reader.rows(table, `sys_id=${sysId}`, fields, { limit: 1 });
        return row?.["sys_id"] === sysId ? row : undefined;
    }
}
