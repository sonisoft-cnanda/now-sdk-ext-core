import { prepareBatch } from './internal/PrepareBatch';
import { SessionManager } from '../../comm/http/SessionManager';
import { redactMessage, stripSecretsFromError } from '../../util/redact';
import type { ServiceNowInstance } from '../ServiceNowInstance';
import { MetadataReader, type MetadataRow } from '../metadata/internal/MetadataReader';
import { ancestry } from '../metadata/internal/MetadataTables';
import type { ImportMapsResult, ImportRunsResult, ImportSetRef, ImportSetRowRecord, TransformMapRef } from './ImportSetModels';

const BASE = 'sys_import_set_row';
const RESERVED = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype'].map(key => key.toLowerCase()));

// Encoded queries can evaluate script expressions even on reads.
function validSelector(value: string): boolean {
    return typeof value === 'string' && !!value.trim() && value.length <= 160 &&
        !/[\p{Cc}^]/u.test(value) && !/(?:javascript|dynamic)\s*:/i.test(value);
}

const CONTROL_COLUMN = /^(?:sys_|import_set_run$)/i;

function identifier(value: string): boolean {
    return typeof value === 'string' && /^[a-z_][a-z0-9_]{0,79}$/i.test(value) && !RESERVED.has(value.toLowerCase());
}

function resolveColumns(columns: string[], dictionary: MetadataRow[]): Record<string, string> {
    const mapping: Record<string, string> = Object.create(null) as Record<string, string>;
    const used = new Set<string>();
    const elements = new Set<string>();
    const labels = new Map<string, Set<string>>();
    for (const row of dictionary) {
        elements.add(row.element);
        const label = row.column_label.toLowerCase();
        const matches = labels.get(label) ?? new Set<string>();
        matches.add(row.element);
        labels.set(label, matches);
    }
    for (const column of columns) {
        let element = column;
        if (!elements.has(column)) {
            const matches = labels.get(column.toLowerCase());
            if (!matches) throw new Error('Unknown staging column');
            if (matches.size !== 1) throw new Error('Ambiguous staging column');
            [element] = matches;
        }
        if (CONTROL_COLUMN.test(element)) throw new Error('Invalid staging control column');
        if (used.has(element.toLowerCase())) throw new Error('Multiple headers resolve to the same staging column');
        used.add(element.toLowerCase());
        mapping[column] = element;
    }
    return mapping;
}

const rawId = /^[a-f0-9]{32}$/i;
const setFields = 'sys_id,number,data_source';
// Keep this allowlist minimal: data sources can also contain passwords and keys.
const sourceFields = 'sys_id,name,type,format';

async function lookup(reader: MetadataReader, table: string, field: string, value: string, fields: string): Promise<MetadataRow | undefined> {
    const rows = await reader.prefix(table, `${field}=${value}`, fields, 2);
    if (rows.length > 1) throw new Error('Ambiguous import target; use a sys_id');
    const row = rows[0];
    if (row && (!rawId.test(row.sys_id) || row[field] !== value)) throw new Error('Unexpected import target');
    return row;
}

async function errorRows(reader: MetadataReader, set: string, limit: number): Promise<ImportRunsResult['errorRows']> {
    const result = await reader.prefix(BASE, `sys_import_set=${set}^sys_import_state=error^ORDERBYsys_import_row`,
        'sys_id,sys_import_set,sys_import_state,sys_import_row,import_set_run,sys_row_error', limit + 1);
    const visible = result.slice(0, limit);
    for (const row of result) {
        if (row.sys_import_set !== set || row.sys_import_state !== 'error' || !rawId.test(row.sys_id) ||
            (row.import_set_run && !rawId.test(row.import_set_run)) || (row.sys_row_error && !rawId.test(row.sys_row_error))) {
            throw new Error('Unexpected import error row');
        }
    }
    const ids = new Set(visible.map(row => row.sys_row_error).filter(Boolean));
    const details = new Map<string, MetadataRow>();
    if (ids.size) {
        const records = await reader.prefix('sys_import_set_row_error', `sys_idIN${[...ids].join(',')}`, 'sys_id,row,error_code,error_message', ids.size + 1);
        for (const record of records) {
            if (!ids.has(record.sys_id)) throw new Error('Unexpected import error detail');
            details.set(record.sys_id, record);
        }
    }
    const rows = visible.map(({ sys_id, sys_import_row, import_set_run, sys_row_error }) => {
        const record = details.get(sys_row_error);
        if (record && record.row !== sys_id) throw new Error('Import error belongs to another row');
        const detail = record ? { code: record.error_code, message: redactMessage(record.error_message) } : null;
        return { sys_id, sys_import_row, import_set_run, sys_row_error, detail };
    });
    return { set, rows, hasMore: result.length > limit };
}

/** Read-only staging metadata checks. Does not create an import set or run a transform. */
export class ImportSetManager {
    public constructor(private _instance: ServiceNowInstance) {}

    /** Read visible row statuses for one exact import set, not staging payloads. */
    public async readImportSet(numberOrSysId: string, rowLimit = 50): Promise<{ set: ImportSetRef; rows: ImportSetRowRecord[]; hasMore: boolean }> {
        if (typeof numberOrSysId !== 'string' || !(rawId.test(numberOrSysId) || /^ISET\d+$/i.test(numberOrSysId))) {
            throw new Error('Expected an import set number or sys_id');
        }
        if (!Number.isSafeInteger(rowLimit) || rowLimit < 1 || rowLimit > 100) throw new Error('Expected row limit 1–100');
        try {
            const reader = new MetadataReader(SessionManager.getInstance().getRequest(this._instance));
            const byId = rawId.test(numberOrSysId);
            const record = await lookup(reader, 'sys_import_set', byId ? 'sys_id' : 'number',
                byId ? numberOrSysId.toLowerCase() : numberOrSysId.toUpperCase(), `${setFields},table_name,state,mode,sys_created_on`);
            if (!record) throw new Error('No visible import set');
            const { sys_id, number, table_name, state, mode, data_source, sys_created_on } = record;
            if (!identifier(table_name) || (data_source && !rawId.test(data_source))) throw new Error('Unexpected import set identity');
            const set = { sys_id, number, table_name, state, mode, data_source, sys_created_on };
            const page = await reader.prefix(BASE, `sys_import_set=${sys_id}^ORDERBYsys_import_row`,
                'sys_id,sys_import_set,sys_import_row,sys_import_state,sys_target_sys_id,sys_target_table,sys_transform_map,import_set_run,sys_row_error', rowLimit + 1);
            const rows = page.map(row => {
                const { sys_import_row, sys_import_state, sys_target_sys_id, sys_target_table, sys_transform_map, import_set_run, sys_row_error } = row;
                if (row.sys_import_set !== sys_id || !rawId.test(row.sys_id) || (sys_target_table && !identifier(sys_target_table)) ||
                    [sys_target_sys_id, sys_transform_map, import_set_run, sys_row_error].some(id => id && !rawId.test(id))) {
                    throw new Error('Unexpected import set row identity');
                }
                return { sys_id: row.sys_id, sys_import_row, sys_import_state, sys_target_sys_id, sys_target_table, sys_transform_map, import_set_run, sys_row_error };
            });
            return { set, rows: rows.slice(0, rowLimit), hasMore: rows.length > rowLimit };
        } catch (error) {
            throw stripSecretsFromError(error);
        }
    }

    /** Validate the entire batch before metadata reads. Never sends row values to the instance. */
    public async checkRows(table: string, rows: Array<Record<string, string | number | boolean | null>>, options: { maxRows?: number } = {}) {
        const max = options.maxRows === undefined ? 500 : options.maxRows;
        const { preflight } = await prepareBatch(rows, max, columns => this.checkStagingTable(table, columns));
        return preflight;
    }

    /** Newest visible runs for an import set number/id or exact data source name/id. */
    public async listRuns(target: string, options: { limit?: number; errorLimit?: number } = {}): Promise<ImportRunsResult> {
        const { limit = 10, errorLimit = 10 } = options;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(errorLimit) || errorLimit < 0 || errorLimit > 100) {
            throw new Error('Expected run limit 1–100 and error limit 0–100');
        }
        if (!validSelector(target)) throw new Error('Invalid import target');
        try {
            const reader = new MetadataReader(SessionManager.getInstance().getRequest(this._instance));
            const byId = rawId.test(target);
            const key = byId ? target.toLowerCase() : target;
            const set = byId || /^ISET\d+$/i.test(key)
                ? await lookup(reader, 'sys_import_set', byId ? 'sys_id' : 'number', byId ? key : key.toUpperCase(), setFields) : undefined;
            if (set?.data_source && !rawId.test(set.data_source)) throw new Error('Invalid data source reference');
            const data = set && !set.data_source ? undefined : await lookup(reader, 'sys_data_source',
                set || byId ? 'sys_id' : 'name', set ? set.data_source : key, sourceFields);
            if (!set && !data) throw new Error('No visible import target');
            const source = data ? { sys_id: data.sys_id, name: data.name, type: data.type, format: data.format } : null;
            const scope = set ? `set=${set.sys_id}` : `set.data_source=${source.sys_id}`;
            const page = await reader.prefix('sys_import_set_run', `${scope}^ORDERBYDESCsys_created_on^ORDERBYDESCnumber`,
                'sys_id,number,set,sys_transform_map,state,total,processed,inserts,updates,ignored,skipped,errors,completed,run_time,sys_created_on', limit + 1);
            if (page.some(row => !rawId.test(row.sys_id) || !rawId.test(row.set) || (set && row.set !== set.sys_id))) {
                throw new Error('Unexpected import run identity');
            }
            const visible = page.slice(0, limit);
            const ids = new Set(visible.map(row => row.set));
            const sets = new Map<string, string>();
            if (set) sets.set(set.sys_id, set.number);
            else if (ids.size) {
                for (const row of await reader.prefix('sys_import_set', `sys_idIN${[...ids].join(',')}`, setFields, ids.size + 1)) {
                    if (!ids.has(row.sys_id) || row.data_source !== source.sys_id) throw new Error('Unexpected import run source');
                    sets.set(row.sys_id, row.number);
                }
                if (sets.size !== ids.size) throw new Error('Cannot verify import run source');
            }
            const runs = visible.map(row => {
                const { sys_id, number, sys_transform_map, state, total, processed, inserts, updates, ignored, skipped, errors, completed, run_time, sys_created_on } = row;
                return { sys_id, number, set: row.set, setNumber: sets.get(row.set), sys_transform_map, state, total, processed,
                    inserts, updates, ignored, skipped, errors, completed, run_time, sys_created_on };
            });
            return {
                target: set ? { type: 'import_set', sys_id: set.sys_id, name: set.number } : { type: 'data_source', sys_id: source.sys_id, name: source.name },
                source, runs, hasMore: page.length > limit,
                errorRows: errorLimit && runs.length ? await errorRows(reader, runs[0].set, errorLimit) : null,
            };
        } catch (error) {
            throw stripSecretsFromError(error);
        }
    }

    /** Inspect visible configuration, including inactive maps. Script text is opt-in and never executed. */
    public async listMaps(target: string, options: { includeScripts?: boolean } = {}): Promise<ImportMapsResult> {
        if (!validSelector(target)) throw new Error('Invalid transform map selector');
        const bodies = options.includeScripts === true;
        const rawId = /^[a-f0-9]{32}$/i;
        const selector = rawId.test(target) ? target.toLowerCase() : target;
        let matchedBy: ImportMapsResult['matchedBy'] = rawId.test(target) ? 'sys_id' : identifier(target) ? 'source_table' : 'name';
        try {
            const reader = new MetadataReader(SessionManager.getInstance().getRequest(this._instance));
            const fields = 'sys_id,name,source_table,target_table,active,order,run_script' + (bodies ? ',script' : '');
            let parents = await reader.rows('sys_transform_map', `${matchedBy}=${selector}^ORDERBYorder`, fields);
            if (!parents.length && matchedBy === 'source_table') {
                matchedBy = 'name';
                parents = await reader.rows('sys_transform_map', `name=${selector}^ORDERBYorder`, fields);
            }
            const maps: ImportMapsResult['maps'] = [];
            if (parents.length > 50) throw new Error('Too many visible transform maps; narrow the selector');
            for (const row of parents) {
                const { sys_id, name, source_table, target_table, active, order, run_script } = row;
                if (row[matchedBy] !== selector || !rawId.test(sys_id) || !identifier(source_table) || !identifier(target_table)) {
                    throw new Error('Invalid transform map identity');
                }
                maps.push({ sys_id, name, source_table, target_table, active, order, run_script,
                    ...(bodies ? { script: row.script } : {}), entries: [], scripts: [] });
            }
            if (!maps.length) return { matchedBy, maps };
            const index = new Map(maps.map(map => [map.sys_id, map]));
            const children = async (table: string, sort: string, projection: string) => {
                const rows = await reader.rows(table, `mapIN${[...index.keys()].join(',')}^${sort}`, projection);
                return rows.map(row => {
                    const parent = index.get(row.map);
                    if (!parent || !rawId.test(row.sys_id)) throw new Error('Invalid transform map child identity');
                    return { parent, row };
                });
            };
            const entries = await children('sys_transform_entry', 'ORDERBYDESCcoalesce^ORDERBYtarget_field',
                'sys_id,map,source_field,target_field,coalesce,coalesce_empty_fields,use_source_script,choice_action,date_format' +
                (bodies ? ',source_script' : ''));
            for (const { parent, row } of entries) {
                const { sys_id, map, source_field, target_field, coalesce, coalesce_empty_fields, use_source_script, choice_action, date_format } = row;
                parent.entries.push({ sys_id, map, source_field, target_field, coalesce, coalesce_empty_fields, use_source_script,
                    choice_action, date_format, ...(bodies ? { source_script: row.source_script } : {}) });
            }
            const events = await children('sys_transform_script', 'ORDERBYorder', 'sys_id,map,when,order,active' + (bodies ? ',script' : ''));
            for (const { parent, row } of events) {
                const { sys_id, map, when, order, active } = row;
                parent.scripts.push({ sys_id, map, when, order, active, ...(bodies ? { script: row.script } : {}) });
            }
            return { matchedBy, maps };
        } catch (error) {
            throw stripSecretsFromError(error);
        }
    }

    /** Resolve input headers locally and return visible active maps in execution order. */
    public async checkStagingTable(table: string, columns: string[]): Promise<{ maps: TransformMapRef[]; mapping: Record<string, string> }> {
        if (!identifier(table) || table === BASE) throw new Error('Expected a staging table extending sys_import_set_row');
        if (!Array.isArray(columns) || !columns.length) throw new Error('Expected staging columns');
        // Snapshot before awaiting metadata. Labels are never interpolated into encoded queries.
        const headers = [...columns];
        for (const header of headers) {
            if (typeof header !== 'string' || !header.trim() || /[\p{Cc}^]/u.test(header) ||
                CONTROL_COLUMN.test(header.trim()) || RESERVED.has(header.trim().toLowerCase())) {
                throw new Error('Invalid staging column header');
            }
        }
        try {
            const reader = new MetadataReader(SessionManager.getInstance().getRequest(this._instance));
            const hierarchy = await ancestry(reader, table, { allowSchemaTables: true });
            const names = hierarchy.map(row => row.name);
            if (!names.slice(1).includes(BASE) || !names.every(identifier)) throw new Error('Expected a descendant of sys_import_set_row');
            const dictionary = await reader.rows('sys_dictionary', `nameIN${names.join(',')}^elementISNOTEMPTY^active=true`,
                'sys_id,name,element,column_label,active');
            if (dictionary.some(row => row.active !== 'true' || !names.includes(row.name) || !identifier(row.element))) throw new Error('Invalid staging dictionary');
            const mapping = resolveColumns(headers, dictionary);

            // MetadataReader checks counts, page boundaries and unique ids and appends ORDERBYsys_id for ties.
            const rows = await reader.rows('sys_transform_map', `source_table=${table}^active=true^ORDERBYorder`,
                'sys_id,name,target_table,source_table,active,order');
            if (!rows.length) throw new Error('No visible active transform maps for staging table');
            rows.sort((a, b) => Number(a.order) - Number(b.order));
            const maps = rows.map(({ sys_id, name, target_table, source_table, active, order }) => {
                if (source_table !== table || active !== 'true' || !/^[a-f0-9]{32}$/i.test(sys_id) || !name.trim() ||
                    !identifier(target_table) || !/^-?\d+$/.test(order) || !Number.isSafeInteger(Number(order))) {
                    throw new Error('Invalid staging transform map');
                }
                return { sys_id, name, target_table };
            });
            return { maps, mapping };
        } catch (error) {
            throw stripSecretsFromError(error);
        }
    }
}
