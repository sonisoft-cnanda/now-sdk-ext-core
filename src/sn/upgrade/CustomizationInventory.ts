import { sinceClause } from "../../util/TimeWindow";
import { CountRunner } from "../internal/CountRunner";
import { SYS_ID, TableReader } from "../internal/TableReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** Options of {@link CustomizationInventory.list}. */
export interface CustomizationOptions {
    /** Only files of this application: `global`, a scope name, or the application's sys_id. */
    application?: string;
    /** Only files changed since: `30m`, `2h`, `7d`, or a UTC date or date-time. */
    since?: string;
    /** `modified`: something an upgrade or application installed was changed. `created`: it was made on this instance. */
    kind?: "modified" | "created";
    /** Read at most this many files, 1 to 20000. Default 5000. */
    maxRead?: number;
}

/** One customized file. */
export interface Customization {
    /** For example `sys_script_<sys_id>`. */
    updateName: string;
    name: string;
    /** For example "Business Rule". */
    type: string;
    kind: "modified" | "created";
    /** True when the customization deleted it. */
    deleted: boolean;
    application: { sysId: string; name: string };
    /** The version in use (`sys_update_version`). */
    versionSysId: string;
    /** The update set it was changed in. */
    updateSet: { sysId: string; name: string };
    changedBy: string;
    /** UTC. */
    changedOn: string;
    /** Upgrades that skipped it and wait for a review: sys_ids for `SkippedUpdateReview.review`. */
    openFindings: string[];
}

/** Result of {@link CustomizationInventory.list}. */
export interface CustomizationInventoryReport {
    customizations: Customization[];
    /** Files that match, before `kind`. */
    total: number;
    /** Files that were read. */
    read: number;
    /** True when every matching file was read. */
    complete: boolean;
    /** What the list cannot show. */
    notes: string[];
}

/** Result of {@link compareCustomizations}. */
export interface CustomizationComparison {
    added: Customization[];
    /** No longer customized, for example reverted. */
    removed: Customization[];
    /** Changed again. */
    changed: Customization[];
    /** False when one of the reports is not complete: then a difference may only mean that a file was not read. */
    reliable: boolean;
}

const VERSIONS = "sys_update_version";
const PAGE = 500;
const CHUNK = 50;
const NOTES = [
    "Records of tables that keep no versions, and changes made without a version (for example by a script that turned them off), are not here.",
    "Files you may not read are not reported."
];

/**
 * Lists every file that was customized on an instance, from the versions the platform keeps: a file is customized when its
 * version in use came from an update set, and it was installed when an older version came from an upgrade or application.
 * Reads only.
 */
export class CustomizationInventory {
    private readonly _reader: TableReader;

    /** @param _instance The instance to look at. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
    }

    public async list(options: CustomizationOptions = {}): Promise<CustomizationInventoryReport> {
        const { application, since, kind, maxRead = 5000 } = options;
        if (!Number.isInteger(maxRead) || maxRead < 1 || maxRead > 20_000) throw new Error("maxRead must be a whole number from 1 to 20000");
        if (kind !== undefined && kind !== "modified" && kind !== "created") throw new Error("kind must be modified or created");
        if (application !== undefined && !/^[A-Za-z0-9_]{1,40}$/.test(application)) throw new Error("application must be global, a scope name or a sys_id");
        const query = [
            "state=current", "source_table=sys_update_set", application && (SYS_ID.test(application) ? `application=${application}` : `application.scope=${application}`),
            since !== undefined && sinceClause(since)
        ].filter(Boolean).join("^");
        const total = await new CountRunner(this._instance, 60_000).count(VERSIONS, query);
        const files = new Map<string, Customization>();
        let read = 0;
        while (read < Math.min(total, maxRead)) {
            const rows = await this._reader.pairs(VERSIONS, `${query}^ORDERBYsys_id`, "sys_id,name,record_name,type,action,application,source,source_table,state,sys_created_on,sys_created_by",
                { limit: Math.min(PAGE, maxRead - read), offset: read, noCount: true });
            if (!rows.length) break;
            read += rows.length;
            for (const row of rows) {
                const value = (field: string): string => row[field]?.value ?? "", label = (field: string): string => row[field]?.display_value ?? "";
                if (value("state") !== "current" || value("source_table") !== "sys_update_set") throw new Error(`${VERSIONS} answered with versions that were not asked for; you may not read all its fields.`);
                files.set(value("name"), {
                    updateName: value("name"), name: value("record_name"), type: value("type"), kind: "created", deleted: value("action") === "DELETE", versionSysId: value("sys_id"),
                    application: { sysId: value("application"), name: label("application") }, updateSet: { sysId: value("source"), name: label("source").replace(/^Update Set: /, "") },
                    changedBy: value("sys_created_by"), changedOn: value("sys_created_on"), openFindings: []
                });
            }
        }
        const names = [...files.keys()].filter(name => /^[^,^]+$/.test(name));
        await this._inChunks(VERSIONS, names, chunk => `nameIN${chunk}^source_tableINsys_upgrade_history,sys_store_app`, "sys_id,name", row => {
            const file = files.get(row["name"]);
            if (file) file.kind = "modified";
        });
        const modified = names.filter(name => files.get(name)?.kind === "modified");
        await this._inChunks("sys_upgrade_history_log", modified, chunk => `file_nameIN${chunk}^dispositionIN4,104,9,10,11^resolution_statusIN,not_reviewed`, "sys_id,file_name", row => {
            files.get(row["file_name"])?.openFindings.push(row["sys_id"]);
        });
        const customizations = [...files.values()].filter(file => kind === undefined || file.kind === kind).sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
        return {
            customizations, total, read, complete: read >= total,
            notes: [...(read < total ? [`Only ${read} of ${total} files were read; raise maxRead or narrow the search.`] : []), ...NOTES]
        };
    }

    private async _inChunks(table: string, names: string[], query: (chunk: string) => string, fields: string, use: (row: Record<string, string>) => void): Promise<void> {
        for (let i = 0; i < names.length; i += CHUNK) {
            const clause = `${query(names.slice(i, i + CHUNK).join(","))}^ORDERBYsys_id`;
            for (let offset = 0; ;) {
                const rows = await this._reader.rows(table, clause, fields, { limit: PAGE, offset, noCount: true });
                rows.forEach(use);
                offset += rows.length;
                if (rows.length < PAGE) break;
            }
        }
    }
}

/** What changed between two reports of the same instance and with the same options. Pure. */
export function compareCustomizations(before: CustomizationInventoryReport, after: CustomizationInventoryReport): CustomizationComparison {
    const [old, now] = [before, after].map(report => new Map(report.customizations.map(file => [file.updateName, file])));
    return {
        added: after.customizations.filter(file => !old.has(file.updateName)), removed: before.customizations.filter(file => !now.has(file.updateName)),
        changed: after.customizations.filter(file => old.has(file.updateName) && old.get(file.updateName)?.versionSysId !== file.versionSysId), reliable: before.complete && after.complete
    };
}
