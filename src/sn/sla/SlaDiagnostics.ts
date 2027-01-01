import { SYS_ID as ID, TableReader } from '../internal/TableReader';
import { MarkerScriptRunner } from '../script/internal/MarkerScriptRunner';
import type { ServiceNowInstance } from '../ServiceNowInstance';
import type {
    SlaConditionName, SlaDefinitionDetail, SlaDefinitionSummary, SlaTaskRef, SlaWhyDefinition, SlaWhyResult, TaskSlaRow,
} from './SlaModels';

const TABLE = /^[a-z][a-z0-9_]{0,79}$/;
const LIMIT = 100;
const SUMMARY = 'sys_id,name,collection,type,target,duration_type,duration,schedule_source,schedule,schedule_source_field,active,sys_scope';
const DETAIL = SUMMARY + ',relative_duration_works_on,timezone_source,timezone,retroactive,set_start_to,retroactive_pause,' +
    'start_condition,pause_condition,when_to_resume,resume_condition,stop_condition,reset_condition,reset_action,cancel_condition,when_to_cancel,condition_class,flow,workflow';
const HISTORY = 'sys_id,task,sla,stage,has_breached,active,start_time,end_time,planned_end_time,business_duration,business_percentage,business_time_left';
const NAMES: SlaConditionName[] = ['start', 'pause', 'resume', 'stop', 'cancel'];
const MARKER = 'NEX_SLA_WHY:';
const UNREADABLE = 'The SLA condition check returned no readable result.';
type Row = Record<string, unknown>;

function object(value: unknown): value is Row {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(row: Row, key: string, display = false): string | null {
    const cell = row[key];
    const value = object(cell) ? cell[display ? 'display_value' : 'value'] : display ? null : cell;
    return typeof value === 'string' && value ? value : null;
}

function required(row: Row, key: string): string {
    const value = field(row, key);
    if (!value?.trim()) throw new Error(`Malformed SLA read: missing ${key}.`);
    return value;
}

function active(row: Row): boolean {
    const value = field(row, 'active');
    if (value !== 'true' && value !== 'false') throw new Error('Malformed SLA read: invalid active flag.');
    return value === 'true';
}

function flag(value: string | null): boolean | null {
    return value === 'true' ? true : value === 'false' ? false : null;
}

function tableName(value: string): string {
    if (typeof value !== 'string' || !TABLE.test(value)) throw new Error('Invalid SLA table name.');
    return value;
}

function sysId(value: string): string {
    if (typeof value !== 'string' || !ID.test(value)) throw new Error('Malformed SLA read: invalid sys_id.');
    return value;
}

function summary(row: Row): SlaDefinitionSummary {
    return {
        sysId: field(row, 'sys_id'), name: required(row, 'name'), table: tableName(required(row, 'collection')), active: active(row),
        type: field(row, 'type'), target: field(row, 'target'), durationType: field(row, 'duration_type'), duration: field(row, 'duration'),
        scheduleSource: field(row, 'schedule_source'), schedule: field(row, 'schedule'),
        scheduleSourceField: field(row, 'schedule_source_field'), scope: field(row, 'sys_scope'),
    };
}

interface Check {
    sys_id: string;
    condition_class: string;
    when_to_resume: string | null;
    when_to_cancel: string | null;
    conditions: Record<SlaConditionName, boolean | null>;
    errors: SlaConditionName[];
    changes: SlaConditionName[];
}

function validCheck(value: unknown, id: string): value is Check {
    if (!object(value) || value.sys_id !== id || typeof value.condition_class !== 'string' || !value.condition_class.trim()) return false;
    const conditions = value.conditions;
    return [value.when_to_resume, value.when_to_cancel].every(v => v === null || typeof v === 'string') &&
        object(conditions) && NAMES.every(n => conditions[n] === null || typeof conditions[n] === 'boolean') &&
        [value.errors, value.changes].every(list => Array.isArray(list) && list.every((n: unknown) => NAMES.some(name => name === n)));
}

function script(task: SlaTaskRef, ids: string[]): string {
    return `(function () {
    var out = { definitions: [] }, ids = ${MarkerScriptRunner.literal(ids.map(sysId))}, names = ${MarkerScriptRunner.literal(NAMES)};
    var task = new GlideRecord('${tableName(task.table)}');
    out.found = task.get('${sysId(task.sysId)}');
    out.case_sensitive = gs.getProperty('com.snc.sla.condition.case_sensitive', 'false') == 'true';
    var defaultClass = gs.getProperty('com.snc.sla.default_conditionclass', 'SLAConditionBase');
    for (var i = 0; out.found && i < ids.length; i++) {
        var sla = new GlideRecord('contract_sla');
        if (!sla.get(ids[i])) continue;
        var row = { sys_id: ids[i], condition_class: defaultClass, when_to_cancel: sla.getValue('when_to_cancel'),
            when_to_resume: sla.getValue('when_to_resume'), conditions: {}, errors: [], changes: [] };
        var classId = sla.getValue('condition_class');
        if (classId) {
            var cls = new GlideRecord('sla_condition_class'), include = new GlideRecord('sys_script_include');
            row.condition_class = cls.get(classId) && cls.getValue('class_name') && include.get(cls.getValue('class_name'))
                ? include.getValue('name') : 'unresolved';
        }
        for (var n = 0; n < names.length; n++) {
            var name = names[n], query = sla.getValue(name + '_condition');
            row.conditions[name] = null;
            if (!query) continue;
            if (/VALCHANGES|CHANGESFROM|CHANGESTO/.test(query)) row.changes.push(name);
            try { row.conditions[name] = !!SNC.Filter.checkRecord(task, query, true, out.case_sensitive); }
            catch (e) { row.conditions[name] = false; row.errors.push(name); }
        }
        out.definitions.push(row);
    }
    gs.print('${MARKER}' + JSON.stringify(out));
})();`;
}

type Decision = Pick<SlaWhyDefinition, 'verdict' | 'reason' | 'nextCheck'>;

function decide(def: SlaDefinitionSummary, table: string, check: Check, linked: TaskSlaRow[], incomplete: boolean): Decision {
    if (linked.some(row => row.active)) return { verdict: 'attached', reason: 'attached', nextCheck: 'inspect_task_sla' };
    if (incomplete) return { verdict: 'indeterminate', reason: 'incomplete_evidence', nextCheck: 'verify_visibility_and_limits' };
    if (linked.length) return { verdict: 'historically_attached', reason: 'historically_attached', nextCheck: 'inspect_task_sla' };
    if (!def.active) return { verdict: 'definition_inactive', reason: 'definition_inactive', nextCheck: 'review_definition' };
    if (def.table !== table) return { verdict: 'other_table', reason: 'other_table', nextCheck: 'review_definition' };
    if (check.condition_class !== 'SLAConditionBase') return { verdict: 'indeterminate', reason: 'custom_class', nextCheck: 'inspect_condition_class' };
    if (check.errors.length) return { verdict: 'indeterminate', reason: 'condition_error', nextCheck: 'inspect_condition_errors' };
    if (check.changes.length) return { verdict: 'indeterminate', reason: 'change_dependent', nextCheck: 'review_task_history' };
    const { start, stop, cancel } = check.conditions;
    if (start === null) return { verdict: 'no_start_condition', reason: 'no_start_condition', nextCheck: 'review_definition' };
    if (!start) return { verdict: 'start_no_match', reason: 'start_no_match', nextCheck: 'review_task_history' };
    if (stop) return { verdict: 'stop_matches', reason: 'stop_matches', nextCheck: 'review_task_history' };
    if (check.when_to_cancel === 'on_condition' && cancel) return { verdict: 'cancel_matches', reason: 'cancel_matches', nextCheck: 'review_task_history' };
    return { verdict: 'should_attach', reason: 'matches_now', nextCheck: 'review_engine_processing' };
}

/** Visible SLA records and current filter evidence. Does not replay task updates or run the SLA engine. */
export class SlaDiagnostics {
    private readonly _api: TableReader;
    private readonly _runner: MarkerScriptRunner;

    public constructor(instance: ServiceNowInstance) {
        this._api = new TableReader(instance);
        this._runner = new MarkerScriptRunner(instance);
    }

    private async _rows(table: string, query: string, fields: string, limit: number, offset = 0): Promise<Row[]> {
        const rows = await this._api.pairs(table, query, fields, { limit, offset });
        for (const row of rows) {
            if (!object(row)) throw new Error(`Malformed ${table} record.`);
            sysId(field(row, 'sys_id'));
        }
        return rows;
    }

    private async _one(table: string, fields: string, key: string, identifier: string): Promise<Row> {
        if (typeof identifier !== 'string' || !identifier.trim() || /[\r\n^]|javascript:/i.test(identifier)) throw new Error('Invalid SLA lookup identifier.');
        const by = ID.test(identifier) ? 'sys_id' : key;
        const rows = await this._rows(table, `${by}=${identifier}^ORDERBYsys_id`, fields, 2);
        if (!rows.length) throw new Error(`No visible ${table} record for that ${by}.`);
        if (rows.length > 1) throw new Error(`Ambiguous ${table} ${by}; use a sys_id.`);
        if (field(rows[0], by) !== identifier) throw new Error(`Malformed ${table} response: mismatched ${by}.`);
        return rows[0];
    }

    public async listDefinitions(options: { table?: string; active?: boolean; limit?: number; offset?: number } = {}): Promise<{ records: SlaDefinitionSummary[]; hasMore: boolean }> {
        const { table, active, limit = LIMIT, offset = 0 } = options;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be an integer from 1 to 200.');
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative safe integer.');
        if (active !== undefined && typeof active !== 'boolean') throw new Error('active must be boolean.');
        const filters: string[] = [];
        if (table !== undefined) filters.push(`collection=${tableName(table)}`);
        if (active !== undefined) filters.push(`active=${active}`);
        const query = [...filters, 'ORDERBYname', 'ORDERBYsys_id'].join('^');
        const rows = await this._rows('contract_sla', query, SUMMARY, limit + 1, offset);
        return { records: rows.slice(0, limit).map(summary), hasMore: rows.length > limit };
    }

    public async getDefinition(nameOrSysId: string): Promise<SlaDefinitionDetail> {
        const row = await this._one('contract_sla', DETAIL, 'name', nameOrSysId);
        return {
            ...summary(row), relativeDurationWorksOn: field(row, 'relative_duration_works_on'),
            timezoneSource: field(row, 'timezone_source'), timezone: field(row, 'timezone'),
            retroactive: flag(field(row, 'retroactive')), setStartTo: field(row, 'set_start_to'), retroactivePause: flag(field(row, 'retroactive_pause')),
            startCondition: field(row, 'start_condition'), pauseCondition: field(row, 'pause_condition'),
            whenToResume: field(row, 'when_to_resume'), resumeCondition: field(row, 'resume_condition'), stopCondition: field(row, 'stop_condition'),
            resetCondition: field(row, 'reset_condition'), resetAction: field(row, 'reset_action'), cancelCondition: field(row, 'cancel_condition'),
            whenToCancel: field(row, 'when_to_cancel'), conditionClass: field(row, 'condition_class'), flow: field(row, 'flow'), workflow: field(row, 'workflow'),
        };
    }

    public async findTask(numberOrSysId: string): Promise<SlaTaskRef> {
        const row = await this._one('task', 'sys_id,number,sys_class_name', 'number', numberOrSysId);
        return { sysId: field(row, 'sys_id'), number: required(row, 'number'), table: tableName(required(row, 'sys_class_name')) };
    }

    public async getTaskSlas(numberOrSysId: string): Promise<{ task: SlaTaskRef; records: TaskSlaRow[]; more: boolean }> {
        const task = await this.findTask(numberOrSysId);
        const rows = await this._rows('task_sla', `task=${task.sysId}^ORDERBYstart_time^ORDERBYsys_id`, HISTORY, LIMIT + 1);
        const records = rows.map(row => {
            if (field(row, 'task') !== task.sysId) throw new Error('Malformed task_sla read: different task.');
            const definition = field(row, 'sla');
            const stage = field(row, 'stage');
            return {
                sysId: field(row, 'sys_id'), stage, active: active(row),
                definition: definition ? { sysId: sysId(definition), name: field(row, 'sla', true) } : null,
                hasBreached: stage === 'breached' || flag(field(row, 'has_breached')),
                startTime: field(row, 'start_time'), endTime: field(row, 'end_time'), plannedEndTime: field(row, 'planned_end_time'),
                businessDuration: field(row, 'business_duration'), businessPercentage: field(row, 'business_percentage'), businessTimeLeft: field(row, 'business_time_left'),
            };
        });
        return { task, records: records.slice(0, LIMIT), more: records.length > LIMIT };
    }

    public async why(options: { task: string; definition?: string }): Promise<SlaWhyResult> {
        const { task, records, more } = await this.getTaskSlas(options.task);
        const page = options.definition === undefined ? await this.listDefinitions({ table: task.table, active: true, limit: LIMIT })
            : { records: [await this.getDefinition(options.definition)], hasMore: false };
        const result: SlaWhyResult = {
            task, definitions: [], caseSensitive: null, attached: records.filter(row => row.active).length,
            moreDefinitions: page.hasMore, moreTaskSlas: more,
        };
        if (!page.records.length) return { ...result, visibilityNote: 'No active definitions visible on this task table. Check access and table selection.' };
        const missingLinks = records.some(row => !row.definition);
        const incomplete = more || page.hasMore || missingLinks;
        if (incomplete) result.visibilityNote = 'Evidence is truncated or a task SLA definition is not visible. Check access and limits.';
        const ids = page.records.map(def => def.sysId);
        const { status, envelope } = await this._runner.run<unknown>({ script: script(task, ids), marker: MARKER, scope: 'global', recordForRollback: false });
        if (status !== 'ok' || !object(envelope)) throw new Error(UNREADABLE);
        if (envelope.found === false) throw new Error(`Task ${task.table} ${task.sysId} not found during SLA condition check.`);
        const checks = envelope.definitions;
        if (envelope.found !== true || typeof envelope.case_sensitive !== 'boolean' || !Array.isArray(checks) || checks.length !== ids.length) throw new Error(UNREADABLE);
        result.caseSensitive = envelope.case_sensitive;
        result.definitions = page.records.map((def, index) => {
            const check: unknown = checks[index];
            if (!validCheck(check, def.sysId)) throw new Error(UNREADABLE);
            const conditions: SlaWhyDefinition['conditions'] = {};
            for (const name of NAMES) {
                if (name === 'resume' && check.when_to_resume !== 'on_condition') continue;
                if (name === 'cancel' && check.when_to_cancel !== 'on_condition') continue;
                conditions[name] = check.errors.includes(name) ? false : check.conditions[name];
            }
            const taskSlas = records.filter(row => row.definition?.sysId === def.sysId);
            return {
                sysId: def.sysId, name: def.name, table: def.table, active: def.active, conditionClass: check.condition_class,
                conditions, untestable: check.changes, errored: check.errors, taskSlas,
                attachment: taskSlas.some(row => row.active) ? 'active' : taskSlas.length ? 'historical' : more || missingLinks ? 'unknown' : 'not_observed',
                ...decide(def, task.table, check, taskSlas, incomplete),
            };
        });
        return result;
    }
}
