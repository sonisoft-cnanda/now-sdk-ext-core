import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { RecordVersionManager } from '../../../../src/sn/updateset/RecordVersionManager';
import { isRecordRevertError } from '../../../../src/exception/RecordRevertError';
import type { RecordRevertError } from '../../../../src/exception/RecordRevertError';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';

const id = (digit: string): string => digit.repeat(32);
const REC = id('a'), OTHER = id('b'), V1 = id('1'), V2 = id('2'), V3 = id('3'), NEW = id('4'), RUN = id('5');
const NAME = `sys_script_${REC}`;
type Row = Record<string, string>;
interface Version { sys_id: string; state: string; payload: string; source_table: string; action: string; reverted_from: string; name: string }
let versions: Version[], live: Record<string, Row[]>, captures: Row[];
let get: jest.SpiedFunction<TableAPIRequest['get']>, run: jest.SpiedFunction<MarkerScriptRunner['run']>;
let manager: RecordVersionManager;

const row = (sysId: string, fields: string, action = 'INSERT_OR_UPDATE', table = 'sys_script'): string => `<${table} action="${action}">${fields}<sys_id>${sysId}</sys_id></${table}>`;
const payload = (...rows: string[]): string => `<record_update>${rows.join('')}</record_update>`;
const version = (sys_id: string, state: string, body: string, extra: Partial<Version> = {}): Version =>
    ({ sys_id, state, payload: body, source_table: 'sys_update_set', action: 'INSERT_OR_UPDATE', reverted_from: '', name: NAME, ...extra });
const answer = (status: string, envelope?: object, after?: () => void): void => {
    run.mockImplementation((async () => { after?.(); return { status, envelope, executionId: RUN, raw: { platformError: null } }; }) as never);
};
const reverted = (): void => {
    versions.forEach(entry => { entry.state = 'previous'; });
    versions.unshift(version(NEW, 'current', versions[1].payload, { reverted_from: V1 }));
    live['sys_script'] = [{ sys_id: REC, script: 'v1', sys_update_name: NAME, sys_class_name: 'sys_script' }];
};
const reason = async (promise: Promise<unknown>): Promise<RecordRevertError> => {
    const error = await promise.then(() => undefined, (e: unknown) => e);
    expect(isRecordRevertError(error)).toBe(true);
    return error as RecordRevertError;
};

beforeEach(() => {
    versions = [version(V2, 'current', payload(row(REC, '<script>v2</script><kept>1</kept>'))), version(V1, 'previous', payload(row(REC, '<script>v1</script>')))];
    live = { sys_script: [{ sys_id: REC, script: 'v2', sys_update_name: NAME, sys_class_name: 'sys_script', name: 'Rule' }] };
    captures = [];
    get = jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string, query: Row) => {
        const q = query['sysparm_query'], limit = Number(query['sysparm_limit']);
        const pairs = (entry: object): object => Object.fromEntries(Object.entries({ source: '', application: '', sys_created_on: '', sys_created_by: 'admin', ...entry }).map(([key, value]) => [key, { value, display_value: `${value}` }]));
        let result: object[];
        if (table === 'sys_update_version') {
            result = versions.filter(entry => (!/state=current/.test(q) || entry.state === 'current') && (!/sys_id=/.test(q) || q.includes(`sys_id=${entry.sys_id}`)) && (!/source_tableIN/.test(q) || entry.source_table !== 'sys_update_set'));
            if (query['sysparm_display_value'] === 'all') result = result.map(pairs);
        } else if (table === 'sys_update_xml') result = captures.map(pairs);
        else result = (live[table] ?? []).filter(entry => q.includes(entry['sys_id']));
        return Promise.resolve({ status: 200, bodyObject: { result: result.slice(0, limit) } });
    }) as never);
    run = jest.spyOn(MarkerScriptRunner.prototype, 'run');
    answer('ok', { started: true, reverted: true }, reverted);
    manager = new RecordVersionManager(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());

describe('listVersions', () => {
    it('numbers the newest first, with sources and captures', async () => {
        captures = [{ sys_id: V3, name: NAME, update_set: OTHER, 'update_set.state': 'in progress', action: 'INSERT_OR_UPDATE', sys_updated_on: 't', sys_updated_by: 'admin' }];
        const result = await manager.listVersions('sys_script', REC, 1);
        expect(result).toMatchObject({ record: { table: 'sys_script', updateName: NAME, label: 'Rule' }, hasMore: true, versions: [{ number: 1, sysId: V2, state: 'current', revertedFrom: null }], captures: [{ updateSet: { sysId: OTHER, state: 'in progress' } }], notes: [] });
    });
    it('builds the update name when the record has none, and says what an empty list proves', async () => {
        delete live['sys_script'][0]['sys_update_name'];
        versions = [];
        const result = await manager.listVersions('sys_script', REC);
        expect(result.record.updateName).toBe(NAME);
        expect(result.notes[0]).toContain('does not prove');
    });
    it('rejects versions of another record, an unusable update name and bad ids', async () => {
        versions[0].name = 'other';
        await expect(manager.listVersions('sys_script', REC)).rejects.toThrow(/another record/);
        live['sys_script'][0]['sys_update_name'] = 'a^b';
        await expect(manager.listVersions('sys_script', REC)).rejects.toThrow(/not usable/);
        await expect(manager.listVersions('sys_script', 'x')).rejects.toThrow(/sys_id/);
    });
});

describe('compareVersion', () => {
    it('compares an earlier version with the one in use', async () => {
        const result = await manager.compareVersion('sys_script', REC, 2);
        expect(result.changes[0].fields).toEqual([{ field: 'kept', status: 'added', before: null, after: '1' }, { field: 'script', status: 'changed', before: 'v1', after: 'v2' }]);
        await expect(manager.compareVersion('sys_script', REC, 1)).rejects.toThrow(/in use/);
        await expect(manager.compareVersion('sys_script', REC, 201)).rejects.toThrow(/1 to 200/);
    });
    it('two versions in use is an error', async () => {
        versions[1].state = 'current';
        await expect(manager.compareVersion('sys_script', REC, 2)).rejects.toThrow(/more than one/);
    });
});

describe('planRevert', () => {
    it('lists only fields both versions hold, with what to read back, and runs nothing', async () => {
        const plan = await manager.planRevert('sys_script', REC, V1);
        expect(plan).toMatchObject({ changedFields: ['script'], drift: [], restoredSysId: REC, from: { sysId: V2 }, to: { sysId: V1, number: 2 }, checks: [{ table: 'sys_script', sysId: REC, fields: { script: 'v1' } }] });
        expect(run).not.toHaveBeenCalled();
    });
    it('names fields whose live value has no version', async () => {
        live['sys_script'][0]['script'] = 'changed by a script';
        expect((await manager.planRevert('sys_script', REC, 2)).drift).toEqual(['script']);
    });
    it('goes to the installed version by default, or says there is none', async () => {
        expect((await reason(manager.planRevert('sys_script', REC))).reason).toBe('no_base');
        versions[1].source_table = 'sys_upgrade_history';
        expect((await manager.planRevert('sys_script', REC)).to.sysId).toBe(V1);
    });
    it.each<[string, () => void, number | string]>([
        ['at_target', () => undefined, 1], ['at_target', () => { versions[1].payload = versions[0].payload; }, 2], ['no_such_version', () => undefined, 5], ['no_such_version', () => undefined, V3],
        ['no_versions', () => { versions = []; }, 1], ['deletes_record', () => { versions[1].payload = payload(row(REC, '', 'DELETE')); }, 2],
        ['deletes_record', () => { versions[1].payload = payload(row(OTHER, '', 'INSERT_OR_UPDATE', 'sys_other')); }, 2]
    ])('refuses with %s', async (expected, arrange, wanted) => {
        arrange();
        const error = await reason(manager.planRevert('sys_script', REC, wanted));
        expect(error.reason).toBe(expected);
        expect(error.message).toContain('Nothing was changed.');
    });
    it('refuses a choice', async () => {
        live['sys_choice'] = [{ sys_id: REC, sys_class_name: 'sys_choice', sys_update_name: 'x' }];
        expect((await reason(manager.planRevert('sys_choice', REC, 2))).reason).toBe('choice_row');
    });
    it('a layout under another sys_id: the old rows go, the target\'s come, and a hidden row is refused', async () => {
        versions[1].payload = payload(row(OTHER, '<name>x</name>'));
        expect(await manager.planRevert('sys_script', REC, 2)).toMatchObject({ restoredSysId: OTHER, changedFields: [], checks: [{ sysId: REC, gone: true }, { sysId: OTHER, fields: {} }] });
        versions[0].payload = payload(row(REC, ''), row(V3, '', 'INSERT_OR_UPDATE', 'sys_part'));
        expect((await reason(manager.planRevert('sys_script', REC, 2))).reason).toBe('hidden_row');
    });
});

describe('applyRevert', () => {
    const plan = () => manager.planRevert('sys_script', REC, 2);

    it('runs one guarded script, recorded for rollback, and reads the result back', async () => {
        expect(await manager.applyRevert(await plan())).toMatchObject({ reverted: true, newVersion: NEW, unverified: [], changedFields: ['script'], executionId: RUN, record: { sysId: REC } });
        const sent = run.mock.calls[0][0];
        expect(sent).toMatchObject({ declaredVerbs: ['write'], recordForRollback: true, timeoutMs: 240000 });
        expect(() => new Function(sent.script)).not.toThrow();
        for (const guard of ['canWriteRecordInVersion', `getUniqueValue() != "${V2}"`, `getValue('name') != "${NAME}"`]) expect(sent.script.indexOf(guard)).toBeLessThan(sent.script.indexOf('.revert('));
    });
    it.each([[{ started: false, changed: true }, 'changed_since_plan'], [{ started: false, refusal: 'no' }, 'refused_by_platform'], [{ started: true, reverted: false }, 'refused_by_platform']])('%j changed nothing: %s', async (envelope, expected) => {
        answer('ok', envelope);
        const error = await reason(manager.applyRevert(await plan()));
        expect([error.reason, error.message.includes('Nothing was changed')]).toEqual([expected, true]);
    });
    it.each<[string, () => void, RegExp]>([
        ['no answer', () => answer('no_marker'), /no clear answer/], ['an error in the method', () => answer('ok', { started: true, error: 'boom' }), /boom/],
        ['no new version', () => answer('ok', { started: true, reverted: true }), /does not say it was restored/],
        ['a value that differs', () => answer('ok', { started: true, reverted: true }, () => { reverted(); live['sys_script'][0]['script'] = 'other'; }), /sys_script\.script differs/],
        ['a missing record', () => answer('ok', { started: true, reverted: true }, () => { reverted(); live['sys_script'] = []; }), /is not there/]
    ])('%s is an unknown outcome with the run to look at', async (_name, arrange, message) => {
        arrange();
        const error = await reason(manager.applyRevert(await plan()));
        expect(error).toMatchObject({ reason: 'outcome_unknown', executionId: RUN });
        expect(error.message).toMatch(message);
    });
    it('names a value it may not read, instead of guessing', async () => {
        answer('ok', { started: true, reverted: true }, () => { reverted(); delete live['sys_script'][0]['script']; });
        expect((await manager.applyRevert(await plan())).unverified).toEqual(['sys_script.script']);
    });
    it('a row the revert should have removed is a problem', async () => {
        const layout = await plan();
        layout.checks.push({ table: 'sys_script', sysId: REC, gone: true });
        expect((await reason(manager.applyRevert(layout))).message).toContain('is still there');
    });
    it('refuses a tampered plan before anything is sent', async () => {
        const good = await plan();
        get.mockClear();
        for (const bad of [{ ...good, record: { ...good.record, updateName: "x'); gs.log('" } }, { ...good, to: { ...good.to, sysId: 'x' } }, { ...good, restoredSysId: '' }]) await expect(manager.applyRevert(bad)).rejects.toThrow(/Nothing was changed/);
        expect([run.mock.calls.length, get.mock.calls.length]).toEqual([0, 0]);
    });
});
