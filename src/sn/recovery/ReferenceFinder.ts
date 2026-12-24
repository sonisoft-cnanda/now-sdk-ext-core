import { Logger } from "../../util/Logger";
import { CountRunner, StoppedCount } from "../internal/CountRunner";
import { SYS_ID, TABLE_NAME, TableReader, checkedLimit } from "../internal/TableReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** Options of {@link ReferenceFinder.findReferences}. */
export interface FindReferencesOptions {
    table: string;
    sysId: string;
    /**
     * `data` (default): records of data tables whose reference and list fields hold the record. `configuration`: customizations
     * (tables under `sys_metadata`), also those whose conditions, templates and property values hold its sys_id.
     */
    where?: "data" | "configuration";
    /** With `configuration`: also search script fields for the sys_id. */
    scripts?: boolean;
    /** Only say what would be searched. */
    planOnly?: boolean;
    /** Also scan list and text fields of tables with more than 100,000 records. */
    includeLarge?: boolean;
    /** Records listed per table, 1 to 100, default 20. */
    limit?: number;
    /** Refuse a search that needs more counts than this, 1 to 5000. Default 1500. */
    maxCounts?: number;
    /** Give up on one count after this long, and cancel it on the instance. 1000 to 120000 ms, default 20000. */
    countTimeoutMs?: number;
    /** Stop, cancel the running count, and return what was found so far. */
    signal?: AbortSignal;
}

/** One table that was, or would be, searched. */
export interface ReferenceSource {
    table: string;
    fields: string[];
    /** `reference` fields equal the sys_id; `list` and `text` fields contain it. */
    kind: "reference" | "list" | "text";
    /** `skipped`: see `reason`. `not_run`: the search stopped before it. */
    status: "planned" | "counted" | "failed" | "skipped" | "not_run";
    count: number | null;
    reason?: string;
}

/** One record that holds the sys_id. */
export interface ReferringRecord {
    table: string;
    sysId: string;
    label: string;
    /** `table.field` of every field that holds it. */
    via: string[];
}

/** Result of {@link ReferenceFinder.findReferences}. */
export interface FindReferencesResult {
    record: { table: string; sysId: string; label: string };
    where: "data" | "configuration";
    /** Sum of the counts: how many times it is referred to, in what was counted. */
    total: number;
    /** Up to `limit` per table. */
    records: ReferringRecord[];
    /** Tables with a match, or that were not counted; with `planOnly`, all that would be searched. */
    sources: ReferenceSource[];
    /** How many tables were counted. */
    counted: number;
    /** True when something was skipped, failed or not reached: then "none found" does not mean none. */
    partial: boolean;
    stopped?: "interrupted" | "slow";
    /** What is never searched. */
    notSearched: string[];
}

interface Field {
    table: string;
    element: string;
    kind: ReferenceSource["kind"];
}

/** Rows of these only record or mirror what happened: logs, audit, history, versions, text indexes, database views. */
const RECORD_KEEPING = /^(?:sys_audit|sys_journal|sys_email|syslog|sys_history|sys_update_|sys_rollback|sys_delete_recovery|sys_flow_context|sys_flow_log|sys_flow_runtime|sys_replication|sys_text|text_|ts_|v_|var__m_|clone_|usageanalytics)|(?:_log|_logs|_history|_stats|\d{4})$/;
const LISTS = "glide_list";
const TEXT = ["conditions", "condition_string", "template_value"];
const SCRIPTS = ["script", "script_plain", "script_server"];
/** Plain text fields that commonly hold one sys_id. */
const VALUES: Readonly<Record<"data" | "configuration", Field[]>> = {
    configuration: [{ table: "sys_properties", element: "value", kind: "text" }],
    data: [{ table: "sc_item_option", element: "value", kind: "text" }, { table: "sys_user_preference", element: "value", kind: "text" }]
};
const LARGE = 100_000;
const MAX_SLOW = 3;
/** Counts at a time: enough to be much faster than one by one, few enough to leave the instance to its users. */
const AT_ONCE = 4;
const PAGE = 1000;
const CHUNK = 100;
const NOT_SEARCHED = [
    "Logs, audit, history, emails, journal entries and update set contents.",
    "Flow Designer flows and actions: their content is stored compressed.",
    "Places that hold the record's name, number or user name instead of its sys_id.",
    "Tables and records you may not read."
];

/**
 * Finds the records that hold a record's sys_id, before it is deleted or retired. What to search comes from the
 * instance's own dictionary. Every table is counted, a few at a time, and a count that takes too long is cancelled on the
 * instance. Reads only.
 */
export class ReferenceFinder {
    private readonly _logger: Logger = new Logger("ReferenceFinder");
    private readonly _reader: TableReader;
    private readonly _parents = new Map<string, string>();

    /** @param _instance The instance to search. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
    }

    /** @throws Error when the record or the dictionary cannot be read, or the search needs more than `maxCounts` counts */
    public async findReferences(options: FindReferencesOptions): Promise<FindReferencesResult> {
        const { table, sysId, where = "data", scripts = false, signal } = options;
        const limit = checkedLimit(options.limit, 20, 100);
        const maxCounts = options.maxCounts ?? 1500, timeoutMs = options.countTimeoutMs ?? 20_000;
        if (!TABLE_NAME.test(table)) throw new Error("table must be a table name");
        if (!SYS_ID.test(sysId)) throw new Error("sysId must be a 32-character lowercase sys_id");
        if (where !== "data" && where !== "configuration") throw new Error("where must be data or configuration");
        if (scripts && where !== "configuration") throw new Error("scripts are configuration: use where: configuration");
        if (!Number.isInteger(maxCounts) || maxCounts < 1 || maxCounts > 5000) throw new Error("maxCounts must be a whole number from 1 to 5000");
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) throw new Error("countTimeoutMs must be a whole number from 1000 to 120000");

        const [row] = await this._reader.rows(table, `sys_id=${sysId}`, "sys_id,sys_class_name,number,name,sys_name,user_name,short_description", { limit: 1 });
        if (row?.["sys_id"] !== sysId) throw new Error(`${table} ${sysId} was not found, or you may not read it.`);
        const own = row["sys_class_name"] || table;
        const sources = await this._plan(own, where, scripts);
        const result: FindReferencesResult = {
            record: { table: own, sysId, label: labelOf(row) }, where, total: 0, records: [], sources, counted: 0, partial: false, notSearched: [...NOT_SEARCHED]
        };
        if (options.planOnly) return result;
        if (sources.length > maxCounts) throw new Error(`The search needs ${sources.length} counts, more than the ${maxCounts} allowed. Nothing was counted; raise maxCounts, or see the plan first.`);

        const counts = new CountRunner(this._instance, timeoutMs, signal), waiting = [...sources];
        let slow = 0;
        const work = async (): Promise<void> => {
            for (let source = waiting.shift(); source; source = waiting.shift()) {
                if (signal?.aborted) result.stopped = "interrupted";
                else if (slow >= MAX_SLOW) result.stopped ??= "slow";
                if (result.stopped) {
                    source.status = "not_run";
                    continue;
                }
                try {
                    const size = source.kind === "reference" || options.includeLarge ? 0 : await counts.count(source.table);
                    if (size > LARGE) Object.assign(source, { status: "skipped", reason: `it has ${size} records; pass includeLarge to scan it` });
                    else Object.assign(source, { count: await counts.count(source.table, queryOf(source, sysId)), status: "counted" });
                } catch (error) {
                    if (error instanceof StoppedCount) {
                        if (error.interrupted) result.stopped = "interrupted";
                        else slow++;
                    }
                    Object.assign(source, { status: "failed", reason: error instanceof Error ? error.message : "unknown error" });
                }
            }
        };
        await Promise.all(Array.from({ length: AT_ONCE }, work));
        await this._list(result, sources, limit, signal);
        const counted = sources.filter(source => source.status === "counted");
        this._logger.info(`Counted ${counted.length} of ${sources.length} tables for references`);
        return {
            ...result, counted: counted.length, total: counted.reduce((sum, source) => sum + (source.count ?? 0), 0),
            sources: sources.filter(source => source.status !== "counted" || source.count),
            partial: result.partial || counted.length < sources.length
        };
    }

    /** One source per table and kind of field; exact matches first, scans after. */
    private async _plan(own: string, where: "data" | "configuration", scripts: boolean): Promise<ReferenceSource[]> {
        const classes = await this._ancestors(own);
        const dictionary = async (query: string): Promise<Array<Record<string, string>>> => {
            const rows: Array<Record<string, string>> = [];
            for (;;) {
                const page = await this._reader.rows("sys_dictionary", `active=true^elementISNOTEMPTY^${query}^ORDERBYsys_id`, "name,element,internal_type", { limit: PAGE, offset: rows.length, noCount: true });
                rows.push(...page);
                if (page.length < PAGE) return rows;
            }
        };
        const documents = await dictionary("internal_type=document_id");
        // Every instance has some, for example on approvals; without them the rest of the dictionary is not readable either.
        if (!documents.length) throw new Error("The dictionary (sys_dictionary) cannot be read, so what refers to the record cannot be known.");
        const found = [
            ...documents, ...await dictionary(`internal_typeINreference,${LISTS}^referenceIN${classes.join(",")}`),
            ...(where === "configuration" ? await dictionary(`internal_typeIN${[...TEXT, ...(scripts ? SCRIPTS : [])].join(",")}`) : [])
        ];
        const fields: Field[] = found.map(row => ({
            table: row["name"], element: row["element"], kind: row["internal_type"] === LISTS ? "list" : ["reference", "document_id"].includes(row["internal_type"]) ? "reference" : "text"
        }));
        fields.push(...VALUES[where]);
        await this._loadParents(fields.map(field => field.table));

        const defined = new Set(fields.map(field => `${field.table}.${field.element}`));
        const sources = new Map<string, ReferenceSource>();
        for (const field of fields) {
            const lineage = this._lineage(field.table);
            if (RECORD_KEEPING.test(field.table) || !TABLE_NAME.test(field.table) || !TABLE_NAME.test(field.element)) continue;
            if (lineage.includes("sys_metadata") !== (where === "configuration")) continue;
            // A count on the parent table covers its children.
            if (lineage.slice(1).some(parent => defined.has(`${parent}.${field.element}`))) continue;
            const key = `${field.kind}:${field.table}`;
            const source = sources.get(key) ?? { table: field.table, fields: [], kind: field.kind, status: "planned", count: null };
            if (!source.fields.includes(field.element)) source.fields.push(field.element);
            sources.set(key, source);
        }
        const order: Record<ReferenceSource["kind"], number> = { reference: 0, list: 1, text: 2 };
        return [...sources.values()].sort((a, b) => order[a.kind] - order[b.kind] || a.table.localeCompare(b.table));
    }

    /** Read the records of every source with matches, and merge those found through several fields. */
    private async _list(result: FindReferencesResult, sources: ReferenceSource[], limit: number, signal?: AbortSignal): Promise<void> {
        const { sysId } = result.record, records = new Map<string, ReferringRecord>();
        for (const source of sources) {
            if (!source.count || source.status !== "counted") continue;
            if (signal?.aborted) {
                Object.assign(result, { stopped: "interrupted", partial: true });
                break;
            }
            let rows: Array<Record<string, string>> = [];
            try {
                rows = await this._reader.rows(source.table, queryOf(source, sysId), `sys_id,sys_class_name,number,name,sys_name,user_name,short_description,${source.fields.join(",")}`, { limit, noCount: true });
            } catch (error) {
                source.reason = `its records could not be listed: ${error instanceof Error ? error.message : "unknown error"}`;
            }
            if (!rows.length) {
                source.reason ??= "its records are not readable for you";
                result.partial = true;
            }
            for (const row of rows) {
                const id = row["sys_id"], record = records.get(id) ?? { table: row["sys_class_name"] || source.table, sysId: id, label: labelOf(row), via: [] };
                const via = source.fields.filter(field => row[field]?.includes(sysId)).map(field => `${source.table}.${field}`);
                record.via.push(...via.filter(entry => !record.via.includes(entry)));
                records.set(id, record);
            }
        }
        result.records = [...records.values()];
    }

    private async _ancestors(table: string): Promise<string[]> {
        await this._loadParents([table]);
        if (!this._parents.has(table)) throw new Error(`The class of the record (${table}) cannot be read in sys_db_object.`);
        return this._lineage(table);
    }

    /** The table and its ancestors, as far as they are known. */
    private _lineage(table: string): string[] {
        const lineage: string[] = [];
        for (let next: string | undefined = table; next && !lineage.includes(next); next = this._parents.get(next)) lineage.push(next);
        return lineage;
    }

    private async _loadParents(tables: string[]): Promise<void> {
        const asked = new Set<string>();
        for (let wanted = tables; ;) {
            wanted = [...new Set(wanted)].filter(name => TABLE_NAME.test(name) && !this._parents.has(name) && !asked.has(name));
            if (!wanted.length) return;
            const next: string[] = [];
            for (let i = 0; i < wanted.length; i += CHUNK) {
                const chunk = wanted.slice(i, i + CHUNK);
                chunk.forEach(name => asked.add(name));
                for (const row of await this._reader.rows("sys_db_object", `nameIN${chunk.join(",")}`, "name,super_class.name", { limit: CHUNK, noCount: true })) {
                    this._parents.set(row["name"], row["super_class.name"] ?? "");
                    next.push(row["super_class.name"] ?? "");
                }
            }
            wanted = next;
        }
    }
}

function queryOf(source: ReferenceSource, sysId: string): string {
    return source.fields.map(field => `${field}${source.kind === "reference" ? "=" : "LIKE"}${sysId}`).join("^OR");
}

function labelOf(row: Record<string, string>): string {
    const id = row["number"] || row["name"] || row["sys_name"] || row["user_name"] || "";
    return [id, row["short_description"]].filter(Boolean).join(": ") || row["sys_id"];
}
