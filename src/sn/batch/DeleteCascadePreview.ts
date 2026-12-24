import { ServiceNowRequest } from "../../comm/http/ServiceNowRequest";
import { SessionManager } from "../../comm/http/SessionManager";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { SYS_ID, TABLE_NAME, TableReader } from "../internal/TableReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** The platform's "Preview Cascade Delete Records" data broker, behind the preview in the Data Management console. */
const BROKER = "2a397460ff603210755cffffffffffab";
const JOBS = "sys_dm_delete";

/** Options of {@link DeleteCascadePreview.preview}. */
export interface CascadePreviewOptions {
    table: string;
    /** Encoded query of the records to delete. */
    query: string;
    /** How many records match now. A preview that disagrees is refused. */
    expectedCount: number;
}

/** What deleting the matching records would delete in all. */
export interface CascadePreviewResult {
    /** Records that would be deleted, by table, largest first. Includes the table itself. An estimate by the platform. */
    tables: Array<{ table: string; count: number }>;
    /** Records in other tables. */
    cascaded: number;
    /** True when the platform says there are deeper levels it did not count. */
    moreLevels: boolean;
    /** The platform's own notes. */
    messages: string[];
    /** The preview job and what became of it: anything but `deleted` means it is still on the instance. */
    job: { sysId: string; number: string; status: "deleted" | "left behind"; problem?: string };
}

interface BrokerAnswer {
    result?: Array<{ status?: number; errors?: unknown[]; executionResult?: { output?: { rows?: unknown[]; messages?: unknown[] } } }>;
}

/**
 * Shows what a bulk delete would cascade to, with the platform's own preview: a Data Management delete job that is
 * created, previewed and removed again, and never run. So it needs `write`, although it deletes nothing. References that
 * a delete only clears are not in it.
 */
export class DeleteCascadePreview {
    private readonly _reader: TableReader;
    private readonly _table: TableAPIRequest;

    /** @param _instance The instance to preview on. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
        this._table = new TableAPIRequest(_instance);
    }

    /**
     * @throws Error when the instance has no cascade preview (nothing was created), or the preview is empty, incomplete or
     *         disagrees with `expectedCount`; the message then also says what became of the job
     */
    public async preview(options: CascadePreviewOptions): Promise<CascadePreviewResult> {
        const { table, query, expectedCount } = options;
        if (!TABLE_NAME.test(table)) throw new Error("table must be a table name");
        if (typeof query !== "string" || !query.trim()) throw new Error("query must not be empty");
        if (!Number.isSafeInteger(expectedCount) || expectedCount < 1) throw new Error("expectedCount must be a whole number, 1 or more");
        if (!await this._reader.exists("sys_ux_data_broker_transform", BROKER)) throw new Error("This instance has no cascade preview, or you may not read it. No delete job was created.");

        const name = `nex cascade preview: ${table}`;
        const created = (await this._table.post<{ result?: { sys_id?: string; number?: string } }>(JOBS, {}, {
            table, condition: query, name, description: "Created by now-sdk-ext-core to preview a delete. It is removed after the preview and deletes nothing unless someone runs it."
        }, true)).bodyObject?.result;
        const sysId = created?.sys_id ?? "";
        if (!SYS_ID.test(sysId)) throw new Error(`The instance did not say which delete job it created. Look for "${name}" in ${JOBS} and remove it.`);
        const job = { sysId, number: created?.number ?? "" };

        let counts: Pick<CascadePreviewResult, "tables" | "messages"> | undefined, failure: unknown, why = "";
        try {
            counts = await this._run(sysId, table, expectedCount);
        } catch (error) {
            failure = error;
            why = error instanceof Error ? error.message : "unknown error.";
        }
        const problem = await this._remove(sysId);
        const left = problem ? ` Its delete job ${job.number} (${JOBS} ${sysId}) was left behind (${problem}): remove it.` : " Its delete job was removed.";
        if (!counts) {
            if (isPolicyRefusal(failure)) throw failure;
            throw new Error(`The cascade preview failed: ${why}${left}`, { cause: failure });
        }
        return {
            ...counts, cascaded: counts.tables.reduce((sum, entry) => sum + (entry.table === table ? 0 : entry.count), 0),
            // The platform always adds one note about replication lag, and puts a warning about deeper levels before it.
            moreLevels: counts.messages.length > 1,
            job: { ...job, status: problem ? "left behind" : "deleted", ...(problem ? { problem } : {}) }
        };
    }

    private async _run(jobId: string, table: string, expected: number): Promise<Pick<CascadePreviewResult, "tables" | "messages">> {
        const request: ServiceNowRequest = SessionManager.getInstance().getRequest(this._instance);
        const response = await request.post<BrokerAnswer>({
            method: "POST", path: "/api/now/uxf/databroker/exec", headers: { "Content-Type": "application/json", Accept: "application/json" }, query: null, body: null,
            json: [{ definitionSysId: BROKER, inputValues: { ruleId: { type: "JSON_LITERAL", value: jobId } } }], sensitive: true
        });
        const answer = response?.bodyObject?.result?.[0];
        const output = answer?.executionResult?.output;
        if (answer?.status !== 200 || answer.errors?.length || !Array.isArray(output?.rows) || !Array.isArray(output.messages)) throw new Error("the platform gave no usable answer.");
        // An unknown job is answered with no rows too, so an empty preview never means "nothing cascades".
        if (!output.rows.length) throw new Error("the platform returned an empty preview.");
        // The answer labels its tables for display; the stored counts name them.
        const rows = await this._reader.rows("sys_dm_delete_count", `dm_delete=${jobId}`, "table,preview_record_count", { limit: 1000 });
        const tables = rows.map(row => ({ table: row["table"] ?? "", count: /^\d+$/.test(row["preview_record_count"] ?? "") ? Number(row["preview_record_count"]) : NaN }));
        if (rows.length !== output.rows.length || tables.some(entry => !entry.table || !Number.isSafeInteger(entry.count))) throw new Error("the preview could not be read completely.");
        const own = tables.find(entry => entry.table === table)?.count;
        if (own !== expected) throw new Error(`it counted ${own ?? "no"} ${table} record(s) where ${expected} match; the records may have changed meanwhile.`);
        return { tables: tables.sort((a, b) => b.count - a.count || a.table.localeCompare(b.table)), messages: output.messages.map(message => typeof message === "string" ? message : JSON.stringify(message)) };
    }

    /** Undefined once the job is gone, else why it may not be. */
    private async _remove(sysId: string): Promise<string | undefined> {
        try {
            await this._table.delete(JOBS, sysId, true);
            return await this._reader.exists(JOBS, sysId) ? "it is still there after the delete" : undefined;
        } catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
    }
}
