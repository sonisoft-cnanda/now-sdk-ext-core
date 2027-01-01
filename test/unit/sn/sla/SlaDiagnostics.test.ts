import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { runInNewContext } from 'node:vm';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import type { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SlaDiagnostics } from '../../../../src/sn/sla/SlaDiagnostics';

const id = 'a'.repeat(32), other = 'b'.repeat(32), taskId = 'c'.repeat(32);
const task = { sys_id: taskId, number: 'INC123', sys_class_name: 'incident' };
const def = { sys_id: id, name: 'One', collection: 'incident', active: 'true' };
const link = { sys_id: 'd'.repeat(32), task: taskId, sla: { value: id, display_value: 'One' }, active: 'false', stage: 'completed' };
const conditions = { start: true, pause: null, resume: true, stop: false, cancel: true };
const check = { sys_id: id, conditions, changes: [], errors: [], condition_class: 'SLAConditionBase', when_to_resume: null, when_to_cancel: null };
const envelope = { found: true, case_sensitive: false, definitions: [check] };
const manager = new SlaDiagnostics({} as ServiceNowInstance);
const why = () => manager.why({ task: task.number });

function fixture(defs: object[] = [def], links: object[] = [], checks: object[] = [check], tasks: object[] = [task]) {
    const tables = { task: tasks, task_sla: links, contract_sla: defs };
    const get = jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(async table => ({
        status: 200, bodyObject: { result: tables[table] },
    } as any));
    const run = jest.spyOn(MarkerScriptRunner.prototype, 'run').mockResolvedValue({ status: 'ok', envelope: { ...envelope, definitions: checks } } as any);
    return { get, run };
}

afterEach(() => jest.restoreAllMocks());

describe('SLA records', () => {
    it.each(['', ' ', 'INC1^ORactive=true', 'abc\r', 'a\nb', 'javascript:gs.getUserName()'])('rejects unsafe identifier %j', async task => {
        const { get } = fixture();
        await expect(manager.why({ task })).rejects.toThrow(/identifier/);
        expect(get).not.toHaveBeenCalled();
    });
    it.each([{ limit: 0 }, { limit: 201 }, { limit: 1.2 }, { offset: -1 }, { offset: 2 ** 53 }, { table: 'task^NQ' }])('rejects %j', async opts => {
        await expect(manager.listDefinitions(opts)).rejects.toThrow();
    });
    it('reads paired fields with stable order, an extra row, offset and explicit false filter', async () => {
        const { get } = fixture([{ ...def, active: { value: 'false' }, name: { value: 'One' } }, { ...def, sys_id: other }]);
        const page = await manager.listDefinitions({ table: 'incident', active: false, offset: 3, limit: 1 });
        expect(get).toHaveBeenCalledWith('contract_sla', expect.objectContaining({ sysparm_limit: 2, sysparm_offset: 3,
            sysparm_display_value: 'all', sysparm_query: 'collection=incident^active=false^ORDERBYname^ORDERBYsys_id' }), true);
        expect(page).toEqual({ hasMore: true, records: [expect.objectContaining({ active: false, name: 'One' })] });
    });
    it('reads definition conditions and duration settings', async () => {
        fixture([{ ...def, start_condition: 'active=true', retroactive: 'false', duration_type: 'normal' }]);
        expect(await manager.getDefinition(id)).toMatchObject({ startCondition: 'active=true', retroactive: false, durationType: 'normal' });
    });
    it('rejects ambiguous task numbers and mismatched identifiers', async () => {
        const { run } = fixture([], [], [], [task, task]);
        await expect(why()).rejects.toThrow(/use a sys_id/);
        await expect(manager.getDefinition('missing')).rejects.toThrow(/No visible/);
        expect(run).not.toHaveBeenCalled();
    });
    it('rejects a returned task with a different number', async () => {
        fixture();
        await expect(manager.findTask('INC2')).rejects.toThrow(/mismatched/);
    });
    it('rejects a task SLA belonging to another task', async () => {
        fixture([], [{ ...link, task: other }]);
        await expect(why()).rejects.toThrow(/different task/);
    });
    it('does not coerce missing or unknown breach state to false', async () => {
        fixture([], [link, { ...link, stage: 'breached', has_breached: 'false' }, { ...link, has_breached: 'false' }, { ...link, has_breached: 'true' }]);
        expect((await manager.getTaskSlas(taskId)).records.map(r => r.hasBreached)).toEqual([null, true, false, true]);
    });
});

describe('SLA diagnosis', () => {
    it('reports visibility without running a script for no definitions', async () => {
        const { run } = fixture([]);
        expect(await why()).toMatchObject({ definitions: [], visibilityNote: expect.any(String), caseSensitive: null });
        expect(run).not.toHaveBeenCalled();
    });
    it.each([[{ ...task, sys_class_name: "incident');" }, def], [{ ...task, sys_id: 'bad' }, def], [task, { ...def, sys_id: 'bad' }]])('rejects unsafe server data before execution: %j', async (t, d) => {
        const { run } = fixture([d], [], [], [t]);
        await expect(why()).rejects.toThrow();
        expect(run).not.toHaveBeenCalled();
    });
    it('embeds only validated identifiers and evaluates changes and errors in the generated script', async () => {
        const name = "untrusted ' definition";
        const { run } = fixture([{ ...def, name }]);
        await manager.why({ task: task.number, definition: name });
        const options = run.mock.calls[0][0];
        expect(options).toMatchObject({ scope: 'global', recordForRollback: false, marker: 'NEX_SLA_WHY:' });
        expect(options.declaredVerbs).toBeUndefined();
        expect(options.script).not.toContain(name);
        expect(options.script).not.toContain(task.number);
        const fields = { start_condition: 'aVALCHANGES', pause_condition: 'bCHANGESFROM1', stop_condition: 'cCHANGESTO2', cancel_condition: 'bad' };
        const print = jest.fn();
        runInNewContext(options.script, {
            GlideRecord: class {
                constructor(private table: string) {}
                get(value: string) { return this.table === 'incident' ? value === taskId : this.table === 'contract_sla' && value === id; }
                getValue(key: string) { return fields[key] ?? null; }
            },
            gs: { print, getProperty: (_: string, fallback: string) => fallback },
            SNC: { Filter: { checkRecord: (_: unknown, query: string) => { if (query === 'bad') throw Error(); return true; } } },
        });
        const actual = JSON.parse(String(print.mock.calls[0][0]).slice(options.marker.length));
        expect(actual.definitions[0]).toMatchObject({ changes: ['start', 'pause', 'stop'], errors: ['cancel'], conditions: { cancel: false, resume: null } });
    });
    it.each([
        [{ active: 'false' }, {}, 'definition_inactive'], [{ collection: 'problem' }, {}, 'other_table'],
        [{}, { start: null }, 'no_start_condition'], [{}, { start: false, stop: true }, 'start_no_match'],
        [{}, { stop: true }, 'stop_matches'], [{}, { cancel: true }, 'cancel_matches'], [{}, { cancel: false }, 'should_attach'],
    ] as const)('orders verdicts for %j %j: %s', async (record, values, verdict) => {
        fixture([{ ...def, ...record }], [], [{ ...check, when_to_cancel: 'on_condition', conditions: { ...conditions, ...values } }]);
        const result = await manager.why({ task: task.number, definition: id });
        expect(result.definitions[0]).toMatchObject({ verdict, attachment: 'not_observed', nextCheck: expect.any(String) });
    });
    it('omits disabled resume and cancel, labels only a current match', async () => {
        fixture();
        const [row] = (await why()).definitions;
        expect(row.conditions).toEqual({ start: true, stop: false, pause: null });
        expect(row.reason).toBe('matches_now');
    });
    it.each([
        [{ changes: ['start'] }, 'change_dependent'], [{ errors: ['stop'] }, 'condition_error'], [{ condition_class: 'Custom' }, 'custom_class'],
    ] as const)('does not infer attachment from uncertain checks %j', async (changes, reason) => {
        fixture([def], [], [{ ...check, ...changes }]);
        const [row] = (await why()).definitions;
        expect(row).toMatchObject({ verdict: 'indeterminate', reason });
        if (reason === 'condition_error') expect(row).toMatchObject({ errored: ['stop'], conditions: { stop: false } });
        if (reason === 'change_dependent') expect(row.untestable).toEqual(['start']);
    });
    it('links all history by definition id, separates past from active and counts actual active rows', async () => {
        fixture([def, { ...def, sys_id: other }], [{ ...link, end_time: '2025-01-01' }, { ...link, sys_id: other, sla: other, active: 'true' }], [check, { ...check, sys_id: other }]);
        const result = await why();
        expect(result.attached).toBe(1);
        expect(result.definitions[0]).toMatchObject({ attachment: 'historical', verdict: 'historically_attached', taskSlas: [{ sysId: link.sys_id, endTime: '2025-01-01' }] });
        expect(result.definitions[1]).toMatchObject({ attachment: 'active', verdict: 'attached', taskSlas: [{ sysId: other }] });
    });
    it.each([101, 1])('treats truncated or unlinked history as unknown (%i)', async size => {
        fixture([def], Array.from({ length: size }, (_, i) => ({ ...link, sys_id: i.toString(16).padStart(32, '0'), sla: size === 1 ? null : other })));
        const result = await why();
        expect(result.moreTaskSlas).toBe(size === 101);
        expect(result.definitions[0]).toMatchObject({ verdict: 'indeterminate', attachment: 'unknown', reason: 'incomplete_evidence' });
    });
    it('bounds script input and withholds predictions when definitions are truncated', async () => {
        const defs = Array.from({ length: 101 }, (_, i) => ({ ...def, sys_id: i.toString(16).padStart(32, '0') }));
        const { run } = fixture(defs, [], defs.slice(0, 100).map(d => ({ ...check, sys_id: d.sys_id })));
        const result = await why();
        expect(result.moreDefinitions).toBe(true);
        expect(result.definitions.every(d => d.verdict === 'indeterminate')).toBe(true);
        expect(run.mock.calls[0][0].script).not.toContain(defs[100].sys_id);
    });
    it.each([{ status: 'no_marker' }, { status: 'malformed_json' }, { status: 'ok', envelope: { ...envelope, definitions: [] } },
        { status: 'ok', envelope: { ...envelope, case_sensitive: 0 } }, { status: 'ok', envelope: { ...envelope, definitions: [{ ...check, sys_id: other }] } },
        { status: 'ok', envelope: { ...envelope, definitions: [{ ...check, conditions: { start: true } }] } }])('rejects unreadable or partial checks %j', async response => {
        fixture().run.mockResolvedValue(response as any);
        await expect(why()).rejects.toThrow('The SLA condition check returned no readable result.');
    });
    it('identifies task disappearing between reads', async () => {
        fixture().run.mockResolvedValue({ status: 'ok', envelope: { found: false } } as any);
        await expect(why()).rejects.toThrow(`incident ${taskId}`);
    });
});
