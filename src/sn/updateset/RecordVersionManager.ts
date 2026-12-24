import { RecordRevertError } from "../../exception/RecordRevertError";
import { Logger } from "../../util/Logger";
import { SYS_ID, TABLE_NAME, TableReader, checkedLimit } from "../internal/TableReader";
import type { FieldPair } from "../internal/TableReader";
import { MarkerScriptRunner } from "../script/internal/MarkerScriptRunner";
import type { ServiceNowInstance } from "../ServiceNowInstance";
import type { RecordCapture, RecordVersion, RecordVersionsResult, RevertCheck, RevertPlan, RevertResult, VersionComparison, VersionedRecord } from "./RecordVersionModels";
import { diffPayloads, parseUpdatePayload } from "./UpdatePayload";
import type { PayloadRecord } from "./UpdatePayload";

const VERSIONS = "sys_update_version";
const FIELDS = "sys_id,name,state,action,source_table,source,application,reverted_from,sys_created_on,sys_created_by";
const NEWEST_FIRST = "^ORDERBYDESCsys_recorded_at^ORDERBYDESCsys_id";
const UPDATE_NAME = /^[A-Za-z0-9_.$-]+$/;
const MARKER = "NEX_REVERT:";
const CHUNK = 100;

/** Options of `RecordVersionManager.applyRevert`. */
export interface ApplyRevertOptions {
    /** Cancel the revert on the instance after this long, 1000 to 14400000 ms. Default 240000. */
    timeoutMs?: number;
    signal?: AbortSignal;
}

/**
 * The versions of a customization record (a business rule, a script include, a form layout): who changed it, what
 * changed, and back to an earlier one, as "Compare to Current" and "Revert to this version" do.
 */
export class RecordVersionManager {
    private readonly _logger: Logger = new Logger("RecordVersionManager");
    private readonly _reader: TableReader;

    /** @param _instance The instance that holds the record. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
    }

    /**
     * Versions of a record, newest first, and the update sets it is captured in. Reads only.
     *
     * @param limit 1 to 200, default 20
     */
    public async listVersions(table: string, sysId: string, limit?: number): Promise<RecordVersionsResult> {
        const max = checkedLimit(limit, 20, 200);
        const record = await this._record(table, sysId);
        const versions = await this._versions(record, `name=${record.updateName}${NEWEST_FIRST}`, max + 1);
        const captures = await this._reader.pairs("sys_update_xml", `name=${record.updateName}^update_setISNOTEMPTY^ORDERBYDESCsys_updated_on^ORDERBYDESCsys_id`,
            "sys_id,name,update_set,update_set.state,action,sys_updated_on,sys_updated_by", { limit: 20, noCount: true });
        this._assertName(record, captures);
        return {
            record, versions: versions.slice(0, max), hasMore: versions.length > max,
            captures: captures.map((row): RecordCapture => ({
                sysId: row["sys_id"].value, updateSet: { sysId: row["update_set"].value, name: row["update_set"].display_value, state: row["update_set.state"]?.value ?? "" },
                action: row["action"].value, updatedOn: row["sys_updated_on"].value, updatedBy: row["sys_updated_by"].value
            })),
            notes: versions.length ? [] : ["No version was found, which does not prove the record was never changed: versions are kept only for customizations that " +
                "someone changed or an upgrade or application installed, some tables keep none, and you may not be allowed to read them."]
        };
    }

    /**
     * What changed from an earlier version to the one in use. Reads only.
     *
     * @param version A number of {@link listVersions}, or a version's sys_id
     */
    public async compareVersion(table: string, sysId: string, version: number | string): Promise<VersionComparison> {
        const record = await this._record(table, sysId);
        const current = await this._current(record);
        const older = await this._target(record, version);
        if (older.version.sysId === current.version.sysId) throw new Error("That version is the one in use; compare an earlier one.");
        return { record, version: older.version, current: current.version, changes: diffPayloads(older.payload, current.payload) };
    }

    /**
     * What reverting a record to a version would change. Reads only.
     *
     * @param version A number of {@link listVersions}, a version's sys_id, or nothing for the newest one that an upgrade or
     *        application installed
     * @throws RecordRevertError when it cannot be reverted to that version; see its `reason`
     */
    public async planRevert(table: string, sysId: string, version?: number | string): Promise<RevertPlan> {
        const record = await this._record(table, sysId);
        if (record.table === "sys_choice") throw new RecordRevertError("choice_row", "A choice is versioned as part of its field's choice list; revert the list (sys_choice_set) instead.");
        const from = await this._current(record);
        const to = await this._target(record, version);
        if (to.version.sysId === from.version.sysId) throw new RecordRevertError("at_target", "The record is at that version already.");
        // By class: a layout is made anew with each save, so an older version holds it under another sys_id.
        const held = (payload: PayloadRecord[]): PayloadRecord | undefined =>
            payload.find(row => row.sysId === sysId) ?? payload.find(row => row.table === record.table);
        const target = held(to.payload);
        if (to.version.action.toUpperCase() === "DELETE" || target?.action.toUpperCase() === "DELETE" || (!target && held(from.payload))) {
            throw new RecordRevertError("deletes_record", "That version does not hold the record: going back to it would delete it.");
        }
        const changes = diffPayloads(from.payload, to.payload);
        // A payload leaves fields it does not hold alone, so only a field that both hold changes.
        const changed = (id: string, of: string): RevertPlan["changes"][number]["fields"] =>
            changes.find(change => change.sysId === id && change.table === of && change.status === "changed")?.fields.filter(field => field.status === "changed" && !field.field.startsWith("(")) ?? [];
        const own = changed(sysId, record.table);
        if (!own.length && !changes.some(change => change.sysId !== sysId)) throw new RecordRevertError("at_target", "That version does not differ from the one in use.");

        const checks = changes.filter(change => SYS_ID.test(change.sysId) && TABLE_NAME.test(change.table)).map((change): RevertCheck => {
            if (change.status === "removed") return { table: change.table, sysId: change.sysId, gone: true };
            // The platform sets sys_ fields itself.
            const fields = changed(change.sysId, change.table).filter(field => !field.field.startsWith("sys_") && TABLE_NAME.test(field.field));
            return { table: change.table, sysId: change.sysId, fields: Object.fromEntries(fields.map(field => [field.field, field.after])) };
        });
        const live = await this._live(checks);
        const hidden = checks.filter(check => check.gone && !live.has(check.sysId));
        // It would read as removed afterwards, whether it was or not.
        if (hidden.length) throw new RecordRevertError("hidden_row", `The revert would remove ${hidden.map(check => `${check.table} ${check.sysId}`).join(", ")}, which cannot be read.`);
        const now = live.get(sysId);
        const drift = own.filter(field => now?.[field.field] !== undefined && !same(now[field.field], field.before)).map(field => field.field);
        return {
            record, restoredSysId: target?.sysId || sysId, from: from.version, to: to.version, changes, changedFields: own.map(field => field.field), drift, checks,
            notes: [
                "The revert is a change like any other: it is captured in your current update set.",
                "It restores this record only, not other records that were changed with it. What the restored version does was not tested."
            ]
        };
    }

    /**
     * Revert a record as planned, with the platform's own method, once. The script refuses when the version in use changed
     * since the plan. It is recorded for rollback. Success needs the new version, and every changed value read back.
     * Needs `execute` and `write`.
     *
     * @throws RecordRevertError; with reason `outcome_unknown` the record may have been changed
     */
    public async applyRevert(plan: RevertPlan, options: ApplyRevertOptions = {}): Promise<RevertResult> {
        const { record, from, to } = plan;
        const ids = [record.sysId, plan.restoredSysId, from.sysId, to.sysId, ...plan.checks.map(check => check.sysId)], tables = [record.table, ...plan.checks.map(check => check.table)];
        if (!UPDATE_NAME.test(record.updateName) || !ids.every(id => SYS_ID.test(id)) || !tables.every(table => TABLE_NAME.test(table))) throw new Error("The plan is not valid. Nothing was changed.");
        const literal = (value: string): string => MarkerScriptRunner.literal(value);
        const script = `(function () {
  var out = { started: false };
  var target = new GlideRecord('sys_update_version'), current = new GlideRecord('sys_update_version');
  current.addQuery('name', ${literal(record.updateName)});
  current.addQuery('state', 'current');
  current.query();
  if (!target.get(${literal(to.sysId)}) || target.getValue('name') != ${literal(record.updateName)}) out.refusal = 'the target version cannot be read';
  else if (current.getRowCount() != 1 || !current.next() || current.getUniqueValue() != ${literal(from.sysId)}) out.changed = true;
  else if (!GlideappUpdateVersion.canWriteRecordInVersion(${literal(to.sysId)})) out.refusal = 'you may not write the record in that version';
  else {
    out.started = true;
    try { out.reverted = String(new GlideappUpdateVersion().revert(${literal(to.sysId)})) == 'true'; } catch (e) { out.error = String(e && e.message ? e.message : e); }
  }
  gs.print(${literal(MARKER)} + JSON.stringify(out));
})();`;
        this._logger.info(`Reverting ${record.updateName} to version ${to.sysId}`);
        const run = await new MarkerScriptRunner(this._instance).run<{ started?: boolean; changed?: boolean; refusal?: string; reverted?: boolean; error?: string }>({
            script, marker: MARKER, declaredVerbs: ["write"], recordForRollback: true, timeoutMs: options.timeoutMs ?? 240_000, signal: options.signal
        });
        const { executionId } = run, answer = run.status === "ok" ? run.envelope : undefined;
        const unknown = (message: string, cause?: unknown): RecordRevertError => new RecordRevertError("outcome_unknown", message, { executionId, cause });
        if (answer?.changed) throw new RecordRevertError("changed_since_plan", "The record got another version since the plan; plan again.");
        if (answer?.refusal) throw new RecordRevertError("refused_by_platform", `The revert was refused: ${answer.refusal}.`);
        if (answer?.started && answer.reverted === false && !answer.error) {
            throw new RecordRevertError("refused_by_platform", "The platform refused the revert. Of the versions an upgrade installed only the newest can be restored, and that needs the upgrade_admin or delegated_developer role.");
        }
        if (!answer?.reverted) throw unknown(`The revert gave no clear answer${answer?.error ?? run.raw.platformError ? ` (${answer?.error ?? run.raw.platformError})` : ""}.`);

        let now: RecordVersion, live: Map<string, Record<string, string>>;
        try {
            [now, live] = [(await this._current(record)).version, await this._live(plan.checks)];
        } catch (error) {
            throw unknown("The revert ran but its result could not be read back.", error);
        }
        if (now.revertedFrom !== to.sysId) throw unknown("The revert ran but the version in use does not say it was restored from the target.");
        const problems: string[] = [], unverified: string[] = [];
        for (const { table, sysId, gone, fields = {} } of plan.checks) {
            const row = live.get(sysId);
            if (gone) {
                if (row) problems.push(`${table} ${sysId} is still there`);
                continue;
            }
            if (!row) problems.push(`${table} ${sysId} is not there`);
            else for (const [field, value] of Object.entries(fields)) {
                if (row[field] === undefined) unverified.push(`${table}.${field}`);
                else if (!same(row[field], value)) problems.push(`${table}.${field} differs`);
            }
        }
        if (problems.length) throw unknown(`The revert ran but not everything reads back as planned: ${problems.slice(0, 10).join("; ")}${problems.length > 10 ? `; and ${problems.length - 10} more` : ""}.`);
        return { reverted: true, record: { ...record, sysId: plan.restoredSysId }, from, to, changedFields: plan.changedFields, newVersion: now.sysId, unverified, executionId: executionId ?? null };
    }

    private async _record(table: string, sysId: string): Promise<VersionedRecord> {
        if (!TABLE_NAME.test(table)) throw new Error("table must be a table name");
        if (!SYS_ID.test(sysId)) throw new Error("sysId must be a 32-character lowercase sys_id");
        const [row] = await this._reader.rows(table, `sys_id=${sysId}`, "sys_id,sys_class_name,sys_update_name,sys_name,name", { limit: 1 });
        if (row?.["sys_id"] !== sysId) throw new Error(`${table} ${sysId} was not found, or you may not read it.`);
        const own = row["sys_class_name"] || table, updateName = row["sys_update_name"] || `${own}_${sysId}`;
        if (!UPDATE_NAME.test(updateName) || !TABLE_NAME.test(own)) throw new Error(`The update name of ${table} ${sysId} is not usable.`);
        return { table: own, sysId, updateName, label: row["sys_name"] || row["name"] || updateName };
    }

    private async _versions(record: VersionedRecord, query: string, limit: number): Promise<RecordVersion[]> {
        const rows = await this._reader.pairs(VERSIONS, query, FIELDS, { limit, noCount: true });
        this._assertName(record, rows);
        return rows.map((row, index) => ({
            number: index + 1, sysId: row["sys_id"].value, state: row["state"].value, action: row["action"].value,
            source: { table: row["source_table"].value, sysId: row["source"].value, name: row["source"].display_value }, application: row["application"].display_value,
            revertedFrom: row["reverted_from"].value || null, createdOn: row["sys_created_on"].value, createdBy: row["sys_created_by"].value
        }));
    }

    private async _current(record: VersionedRecord): Promise<{ version: RecordVersion; payload: PayloadRecord[] }> {
        const all = await this._versions(record, `name=${record.updateName}^state=current${NEWEST_FIRST}`, 2);
        if (!all.length) throw new RecordRevertError("no_versions", "The record has no version in use, or you may not read it.");
        if (all.length > 1) throw new Error("The record has more than one version in use.");
        return this._withPayload(record, all[0]);
    }

    private async _target(record: VersionedRecord, wanted: number | string | undefined): Promise<{ version: RecordVersion; payload: PayloadRecord[] }> {
        let found: RecordVersion | undefined;
        if (wanted === undefined) {
            [found] = await this._versions(record, `name=${record.updateName}^source_tableINsys_upgrade_history,sys_store_app${NEWEST_FIRST}`, 1);
            if (!found) throw new RecordRevertError("no_base", "No upgrade or application installed this record, so it has no version to go back to by default; name one.");
        } else if (typeof wanted === "number") {
            const number = checkedLimit(wanted, 1, 200);
            found = (await this._versions(record, `name=${record.updateName}${NEWEST_FIRST}`, number))[number - 1];
        } else {
            if (!SYS_ID.test(wanted)) throw new Error("version must be a version number or a 32-character lowercase sys_id");
            [found] = await this._versions(record, `sys_id=${wanted}^name=${record.updateName}`, 1);
        }
        if (!found) throw new RecordRevertError("no_such_version", `The record has no version ${wanted}, or you may not read it.`);
        return this._withPayload(record, { ...found, number: typeof wanted === "number" ? wanted : await this._numberOf(record, found.sysId) });
    }

    /** The version's place in the list, 0 when it is not among the newest 200. */
    private async _numberOf(record: VersionedRecord, sysId: string): Promise<number> {
        return (await this._reader.rows(VERSIONS, `name=${record.updateName}${NEWEST_FIRST}`, "sys_id", { limit: 200, noCount: true })).findIndex(row => row["sys_id"] === sysId) + 1;
    }

    private async _withPayload(record: VersionedRecord, version: RecordVersion): Promise<{ version: RecordVersion; payload: PayloadRecord[] }> {
        const [row] = await this._reader.rows(VERSIONS, `sys_id=${version.sysId}^name=${record.updateName}`, "sys_id,payload", { limit: 1 });
        return { version, payload: parseUpdatePayload(row?.["payload"] ?? "") };
    }

    /** The records of the checks as they are now, by sys_id; those that do not exist are missing. */
    private async _live(checks: RevertCheck[]): Promise<Map<string, Record<string, string>>> {
        const live = new Map<string, Record<string, string>>();
        for (const table of new Set(checks.map(check => check.table))) {
            const own = checks.filter(check => check.table === table);
            const fields = [...new Set(["sys_id", ...own.flatMap(check => Object.keys(check.fields ?? {}))])].join(",");
            for (let i = 0; i < own.length; i += CHUNK) {
                const chunk = own.slice(i, i + CHUNK);
                for (const row of await this._reader.rows(table, `sys_idIN${chunk.map(check => check.sysId).join(",")}`, fields, { limit: chunk.length, noCount: true })) live.set(row["sys_id"], row);
            }
        }
        return live;
    }

    private _assertName(record: VersionedRecord, rows: Array<Record<string, FieldPair>>): void {
        if (rows.some(row => row["name"]?.value !== record.updateName)) throw new Error("The instance answered about the versions of another record.");
    }
}

/** Line endings are stored as they were sent, and XML does not keep `\r`. */
function same(a: string, b: string | null): boolean {
    return a.replace(/\r\n?/g, "\n") === (b ?? "").replace(/\r\n?/g, "\n");
}
