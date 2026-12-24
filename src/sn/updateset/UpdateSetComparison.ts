import { SessionManager } from "../../comm/http/SessionManager";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { sinceClause } from "../../util/TimeWindow";
import { MetadataReader } from "../metadata/internal/MetadataReader";
import type { MetadataRow } from "../metadata/internal/MetadataReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";
import { diffPayloads, parseUpdatePayload } from "./UpdatePayload";

/**
 * - `matching`: committed on the target, with the same updates.
 * - `different`: committed, but the updates differ.
 * - `not_committed`: retrieved or loaded, but not committed.
 * - `missing`: never retrieved.
 * - `unknown`: something could not be read completely, so nothing is concluded; see `reason`.
 */
export type SetComparisonStatus = "matching" | "different" | "not_committed" | "missing" | "unknown";

/** One update that differs. */
export interface UpdateDifference {
    /** Update name, for example `sys_script_<sys_id>`. */
    name: string;
    kind: "missing_in_target" | "only_in_target" | "content_differs";
    /** For `content_differs`: `table.field` of what differs, when the payloads could be compared. */
    fields?: string[];
}

/** One complete update set of the source. */
export interface SetComparison {
    /** The set on the source. */
    sysId: string;
    name: string;
    /** The batch it belongs to, on the source. */
    parentSysId: string | null;
    /** UTC. */
    updatedOn: string;
    status: SetComparisonStatus;
    reason?: string;
    /** The Retrieved Update Sets on the target that came from it. */
    retrieved: Array<{ sysId: string; state: string }>;
    /** Number of updates on each side, when they were compared. */
    updates?: { source: number; target: number };
    differences: UpdateDifference[];
}

/** Result of {@link UpdateSetComparison.compare}. */
export interface UpdateSetComparisonReport {
    sets: SetComparison[];
    notes: string[];
}

/** Options of {@link UpdateSetComparison.compare}. */
export interface CompareUpdateSetsOptions {
    /** Complete sets that were changed since: `7d`, `48h`, or a UTC date or date-time. Default `14d`. Not with `sets`. */
    since?: string;
    /** Only these sets, by their sys_id on the source; 1 to 100. */
    sets?: string[];
}

const SYS_ID = /^[0-9a-f]{32}$/;
const CHUNK = 100;
const NOTES = [
    "Updates are compared as they were captured. What the records hold now, on either instance, was not looked at.",
    "The time is when a set was last changed, not when it was completed."
];

/**
 * Compares the complete update sets of one instance with what another one retrieved and committed. A set is found by its
 * origin, never by its name. Whatever cannot be read completely is `unknown`, never `missing` or `matching`. Reads only.
 */
export class UpdateSetComparison {
    private readonly _source: MetadataReader;
    private readonly _target: MetadataReader;

    /**
     * @param source Where the sets were made
     * @param target Where they should have arrived
     */
    public constructor(source: ServiceNowInstance, target: ServiceNowInstance) {
        this._source = new MetadataReader(SessionManager.getInstance().getRequest(source));
        this._target = new MetadataReader(SessionManager.getInstance().getRequest(target));
    }

    /** @throws Error when the sets of the source cannot be listed completely */
    public async compare(options: CompareUpdateSetsOptions = {}): Promise<UpdateSetComparisonReport> {
        const { sets, since } = options;
        if (sets && (since !== undefined || !sets.length || sets.length > 100 || !sets.every(id => SYS_ID.test(id)))) throw new Error("sets must be 1 to 100 sys_ids, without since");
        const query = sets ? `sys_idIN${sets.join(",")}` : `state=complete^${sinceClause(since ?? "14d", "sys_updated_on")}`;
        const rows = await strict("the update sets of the source", () => this._source.rows("sys_update_set", query, "sys_id,name,state,parent,sys_updated_on"));
        const absent = sets?.find(id => !rows.some(row => row["sys_id"] === id));
        if (absent) throw new Error(`The source has no update set ${absent}, or you may not read it.`);

        const arrived = new Map<string, MetadataRow[]>(), unread = new Map<string, string>();
        for (let i = 0; i < rows.length; i += CHUNK) {
            const ids = rows.slice(i, i + CHUNK).map(row => row["sys_id"]);
            try {
                for (const row of await strict("the Retrieved Update Sets of the target", () => this._target.rows("sys_remote_update_set", `remote_sys_idIN${ids.join(",")}`, "sys_id,state,remote_sys_id"))) {
                    arrived.set(row["remote_sys_id"], [...arrived.get(row["remote_sys_id"]) ?? [], row]);
                }
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                ids.forEach(id => unread.set(id, messageOf(error)));
            }
        }
        const compared: SetComparison[] = [];
        for (const row of rows) compared.push(await this._compareOne(row, arrived.get(row["sys_id"]) ?? [], unread.get(row["sys_id"])));
        return { sets: compared.sort((a, b) => b.updatedOn.localeCompare(a.updatedOn) || a.name.localeCompare(b.name)), notes: [...NOTES] };
    }

    private async _compareOne(row: MetadataRow, retrieved: MetadataRow[], unread: string | undefined): Promise<SetComparison> {
        const set = {
            sysId: row["sys_id"], name: row["name"], parentSysId: row["parent"] || null, updatedOn: row["sys_updated_on"],
            retrieved: retrieved.map(entry => ({ sysId: entry["sys_id"], state: entry["state"] })), differences: []
        };
        if (unread) return { ...set, status: "unknown", reason: unread };
        if (!retrieved.length) return { ...set, status: "missing" };
        if (retrieved.length > 1) return { ...set, status: "unknown", reason: "The target has more than one Retrieved Update Set from it." };
        if (retrieved[0]["state"] !== "committed") return { ...set, status: "not_committed" };
        try {
            const [source, target] = [
                await contents("the updates on the source", this._source, `update_set=${set.sysId}`), await contents("the updates on the target", this._target, `remote_update_set=${retrieved[0]["sys_id"]}`)
            ];
            const differences = [...new Set([...source.keys(), ...target.keys()])].sort().flatMap(name => difference(name, source.get(name), target.get(name)));
            return { ...set, status: differences.length ? "different" : "matching", updates: { source: source.size, target: target.size }, differences };
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            return { ...set, status: "unknown", reason: messageOf(error) };
        }
    }
}

interface Update {
    action: string;
    payload: string;
}

/** The updates of one set by name. A name that is there twice, or a hidden payload, makes the set unusable. */
async function contents(what: string, reader: MetadataReader, query: string): Promise<Map<string, Update>> {
    const updates = new Map<string, Update>();
    for (const row of await strict(what, () => reader.rows("sys_update_xml", query, "sys_id,name,action,payload"))) {
        if (!row["name"] || !row["payload"]) throw new Error(`${what} include one without a name or payload; you may not read it.`);
        if (updates.has(row["name"])) throw new Error(`${what} hold ${row["name"]} twice.`);
        updates.set(row["name"], { action: row["action"], payload: row["payload"] });
    }
    return updates;
}

function difference(name: string, source: Update | undefined, target: Update | undefined): UpdateDifference[] {
    if (!source || !target) return [{ name, kind: source ? "missing_in_target" : "only_in_target" }];
    if (source.action === target.action && source.payload === target.payload) return [];
    if (source.action !== target.action) return [{ name, kind: "content_differs", fields: ["(action)"] }];
    let fields: string[];
    try {
        // A payload can be written differently and mean the same.
        fields = diffPayloads(parseUpdatePayload(source.payload), parseUpdatePayload(target.payload)).flatMap(change => change.fields.length ? change.fields.map(field => `${change.table}.${field.field}`) : [change.table]);
    } catch {
        return [{ name, kind: "content_differs" }];
    }
    return fields.length ? [{ name, kind: "content_differs", fields: [...new Set(fields)] }] : [];
}

/** The reader proves that it read every row; its error does not say what it was reading. */
async function strict<T>(what: string, read: () => Promise<T>): Promise<T> {
    try {
        return await read();
    } catch (error) {
        if (isPolicyRefusal(error)) throw error;
        throw new Error(`Could not read ${what} completely.`, { cause: error });
    }
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : "unknown error";
}
