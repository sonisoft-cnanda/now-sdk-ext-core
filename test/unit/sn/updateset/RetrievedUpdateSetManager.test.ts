import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { RetrievedUpdateSetManager } from '../../../../src/sn/updateset/RetrievedUpdateSetManager';
import { isUpdateSetPromotionError } from '../../../../src/sn/updateset/RetrievedUpdateSetModels';
import type { UpdateSetPromotionError } from '../../../../src/sn/updateset/RetrievedUpdateSetModels';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import { ScriptStoppedError } from '../../../../src/exception/ScriptStoppedError';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { ServiceNowRequest } from '../../../../src/comm/http/ServiceNowRequest';
import type { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { XMLRecordManager } from '../../../../src/sn/xml/XMLRecordManager';
import { isPolicyRefusal, refusalFor } from '../../../../src/policy/PolicyRefusal';
import { classify } from '../../../../src/policy/internal/Classify';
import { updateSetXml } from '../../../test_utils/update_set_xml';

const hex = (digit: string): string => digit.repeat(32);
const SET = hex('a'), SECOND = hex('b'), REMOTE = hex('c'), SOURCE = hex('d'), PROBLEM = hex('e'), UPDATE = hex('1'), ACTION = hex('2'), PROGRESS = hex('3'), MEMBER = hex('4');
type Row = Record<string, string>;
let tables: Record<string, Row[] | Error>;
let sent: HTTPRequest[], start: () => unknown, polls: Array<() => unknown>;
let run: jest.SpiedFunction<MarkerScriptRunner['run']>, upload: jest.SpiedFunction<XMLRecordManager['importRecords']>;
let manager: RetrievedUpdateSetManager;
const set = (extra: Row = {}): Row => ({ sys_id: SET, name: 'My set', state: 'previewed', remote_sys_id: REMOTE, update_set: '', application_name: 'Global', ...extra });
const problem = (extra: Row = {}): Row => ({ sys_id: PROBLEM, type: 'error', description: 'Missing', status: '', remote_update: UPDATE, missing_item: '', missing_item_table: '', available_actions: ACTION, ...extra });
const tracker = (status: string, extra: object = {}) => ({ status: 200, bodyObject: { result: { status, status_label: '', status_message: '', status_detail: '', error: '', percent_complete: 50, links: { progress: { id: PROGRESS } }, ...extra } } });
const httpError = (status: number, body?: object) => new Error(`Error during request. Status: ${status} Body: ${body ? JSON.stringify(body) : '<html>'}`);
const setState = (state: string): void => { (tables['sys_remote_update_set'] as Row[])[0]['state'] = state; };
const failed = async (promise: Promise<unknown>): Promise<UpdateSetPromotionError> => {
    const error = await promise.then(() => undefined, (e: unknown) => e);
    expect(isUpdateSetPromotionError(error)).toBe(true);
    return error as UpdateSetPromotionError;
};
/** Run with the poll pauses skipped. */
const fast = async <T>(operation: () => Promise<T>): Promise<T> => {
    jest.useFakeTimers();
    try {
        const result = operation();
        result.catch(() => undefined);
        await jest.advanceTimersByTimeAsync(700_000);
        return await result;
    } finally {
        jest.useRealTimers();
    }
};

beforeEach(() => {
    SessionManager.resetInstance();
    tables = {
        sys_remote_update_set: [set()], sys_update_preview_problem: [], sys_update_preview_xml: [{ proposed_action: 'commit' }], sys_update_xml: [], sys_update_set_source: [{ sys_id: SOURCE, name: 'Dev', url: 'https://bob:pw@dev.example', type: 'dev', active: 'true' }],
        sys_ui_action: [{ sys_id: ACTION, name: 'Skip remote update', script: 'new X(action, current).skip();', condition: 'current.status.nil();' }]
    };
    sent = [];
    start = () => tracker('0');
    polls = [];
    jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string, query: Row) => {
        const rows = tables[table], q = query['sysparm_query'];
        if (rows instanceof Error) return Promise.reject(rows);
        const found = rows.filter(row => {
            const [, ids] = /^sys_id(?:=|IN)([0-9a-f,]+)/.exec(q) ?? [];
            const [, name] = /^name=(.*)$/.exec(q) ?? [];
            return (!ids || ids.split(',').includes(row['sys_id']) || (q.includes('^OR') && q.includes(row['remote_sys_id']))) && (!name || row['name'] === name);
        });
        const pairs = query['sysparm_display_value'] === 'all';
        return Promise.resolve({ status: 200, bodyObject: { result: found.slice(0, Number(query['sysparm_limit'])).map(row => pairs ? Object.fromEntries(Object.entries(row).map(([k, value]) => [k, { value, display_value: value }])) : row) } });
    }) as never);
    const answer = (make: () => unknown): Promise<never> => new Promise((resolve, reject) => { const value = make(); (value instanceof Error ? reject : resolve)(value as never); });
    jest.spyOn(ServiceNowRequest.prototype, 'post').mockImplementation(((request: HTTPRequest) => { sent.push(request); return answer(start); }) as never);
    jest.spyOn(ServiceNowRequest.prototype, 'get').mockImplementation((() => answer(polls.shift() ?? (() => tracker('2')))) as never);
    run = jest.spyOn(MarkerScriptRunner.prototype, 'run');
    upload = jest.spyOn(XMLRecordManager.prototype, 'importRecords');
    manager = new RetrievedUpdateSetManager(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());

describe('retrieve', () => {
    it('sends the three options that are never on, and reads the set back; credentials are not in a source', async () => {
        expect(await manager.listSources()).toEqual([{ sysId: SOURCE, name: 'Dev', url: 'https://dev.example', type: 'dev', active: true }]);
        setState('loaded');
        expect(await fast(() => manager.retrieve(REMOTE, 'Dev'))).toMatchObject({ sysId: SET, state: 'loaded' });
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ path: '/api/sn_cicd/update_set/retrieve', query: { update_set_id: REMOTE, update_source_id: SOURCE, cleanup_retrieved: 'false', auto_preview: 'false' } });
    });
    it('refuses an unknown or inactive source, and names a set that did not arrive', async () => {
        expect((await failed(manager.retrieve(REMOTE, 'x'))).reason).toBe('not_found');
        (tables['sys_update_set_source'] as Row[])[0]['active'] = 'false';
        expect((await failed(manager.retrieve(REMOTE, SOURCE))).reason).toBe('source_inactive');
        expect(sent).toEqual([]);
        (tables['sys_update_set_source'] as Row[])[0]['active'] = 'true';
        tables['sys_remote_update_set'] = [];
        expect(await failed(fast(() => manager.retrieve(REMOTE, SOURCE)))).toMatchObject({ reason: 'outcome_unknown', progressId: PROGRESS });
    });
});

describe('preview', () => {
    it('follows the tracker, reports progress, and is clean without problems', async () => {
        polls = [() => tracker('1', { status_message: 'Working' }), () => { setState('previewed'); return tracker('2', { percent_complete: 100 }); }];
        setState('loaded');
        const progress: Array<number | undefined> = [];
        expect(await fast(() => manager.preview(SET, { onProgress: update => progress.push(update.percentComplete) }))).toMatchObject({ clean: true, undecided: 0, set: { state: 'previewed' } });
        expect(progress).toEqual([50, 50, 100]);
        expect(sent[0].path).toBe(`/api/sn_cicd/update_set/preview/${SET}`);
    });
    it('a preview that failed because it found problems is a result', async () => {
        tables['sys_update_preview_problem'] = [problem()];
        polls = [() => tracker('3', { status_message: '1 Errors', has_preview_problem: 'true' })];
        expect(await fast(() => manager.preview(SET))).toMatchObject({ clean: false, undecided: 1 });
    });
    it('a preview that did not run is not hidden by the problems of the last one', async () => {
        tables['sys_update_preview_problem'] = [problem()];
        polls = [() => tracker('3', { error: 'Worker died' })];
        const error = await failed(fast(() => manager.preview(SET)));
        expect(error.reason).toBe('failed');
        expect(error.message).toContain('Worker died');
    });
    it('needs a set that is loaded or previewed', async () => {
        setState('committed');
        expect((await failed(manager.preview(SET))).reason).toBe('wrong_state');
        expect((await failed(manager.preview(SECOND))).reason).toBe('not_found');
        await expect(manager.preview('x')).rejects.toThrow(/Nothing was sent/);
        expect(sent).toEqual([]);
    });
});

describe('starting and following', () => {
    it.each<[string, Error, string, RegExp]>([
        ['403', httpError(403, { error: {} }), 'forbidden', /sn_cicd\.sys_ci_automation.*Nothing was started/], ['409 with a reason', httpError(409, { result: { status: '3', status_message: '', error: 'unresolved preview problems' } }), 'rejected', /unresolved preview problems/],
        ['404 with a reason', httpError(404, { result: { error: 'cannot be found' } }), 'rejected', /cannot be found/], ['404 without', httpError(404), 'unavailable', /continuousdelivery/],
        ['500', httpError(500), 'outcome_unknown', /may have been started/], ['a lost answer', new Error('socket hang up'), 'outcome_unknown', /before you commit again/]
    ])('%s', async (_name, error, reason, message) => {
        start = () => error;
        const caught = await failed(manager.commit(SET));
        expect(caught.reason).toBe(reason);
        expect(caught.message).toMatch(message);
        expect(sent).toHaveLength(1);
    });
    it('gives up after the time, on a signal, or when the progress stays unreadable: always unknown, never sent twice', async () => {
        const endless = Array.from({ length: 1000 }, () => () => tracker('1'));
        polls = [...endless];
        expect((await failed(fast(() => manager.commit(SET, { timeoutMs: 5000 })))).message).toMatch(/did not end in 5000 ms/);
        polls = [...endless];
        const controller = new AbortController();
        const stopped = failed(manager.commit(SET, { signal: controller.signal }));
        setTimeout(() => controller.abort(), 20);
        expect(await stopped).toMatchObject({ reason: 'outcome_unknown', progressId: PROGRESS });
        polls = [() => new Error('x'), () => tracker('1'), () => new Error('x'), () => new Error('x'), () => new Error('x')];
        expect((await failed(fast(() => manager.commit(SET)))).message).toMatch(/no longer be read/);
        expect(sent).toHaveLength(3);
    });
    it('passes a policy refusal on, and a refused operation is a write whatever is declared', async () => {
        start = () => refusalFor('write', 'test');
        expect(isPolicyRefusal(await manager.commit(SET).catch((e: unknown) => e))).toBe(true);
        for (const path of ['retrieve', `preview/${SET}`, `commit/${SET}`, 'commitMultiple']) {
            expect(classify({ path: `/api/sn_cicd/update_set/${path}`, method: 'POST', requires: { verbs: [], target: 'instance' } } as never).verbs).toEqual(['write']);
        }
        expect(classify({ path: `/api/sn_cicd/progress/${SET}`, method: 'GET' } as never).verbs).toEqual([]);
    });
});

describe('commit', () => {
    it('commits a decided set and reads it back', async () => {
        tables['sys_update_preview_problem'] = [problem({ status: 'skipped' })];
        polls = [() => { tables['sys_remote_update_set'] = [set({ state: 'committed', update_set: SECOND })]; return tracker('2'); }];
        expect(await fast(() => manager.commit(SET))).toMatchObject({ state: 'committed', localUpdateSet: SECOND });
        expect(sent[0].path).toBe(`/api/sn_cicd/update_set/commit/${SET}`);
    });
    it('refuses undecided or too many problems, and a set that is not previewed, before anything is sent', async () => {
        tables['sys_update_preview_problem'] = [problem()];
        expect((await failed(manager.commit(SET))).reason).toBe('undecided_problems');
        tables['sys_update_preview_problem'] = Array.from({ length: 501 }, () => problem({ status: 'ignored' }));
        expect((await failed(manager.commit(SET))).message).toMatch(/more preview problems than can be checked/);
        setState('loaded');
        expect((await failed(manager.commit(SET))).reason).toBe('wrong_state');
        expect(sent).toEqual([]);
    });
    it('a commit that failed or left the set as it was may have been applied in part', async () => {
        polls = [() => tracker('3', { error: 'half way' })];
        const error = await failed(fast(() => manager.commit(SET)));
        expect(error).toMatchObject({ reason: 'outcome_unknown', setSysId: SET, progressId: PROGRESS });
        expect(error.message).toMatch(/failed \(half way\).*"My set" is previewed.*may have been applied/);
    });
    it('commits several in the given order, only when all are ready', async () => {
        tables['sys_remote_update_set'] = [set(), set({ sys_id: SECOND, name: 'Second' })];
        polls = [() => { (tables['sys_remote_update_set'] as Row[]).forEach(row => { row['state'] = 'committed'; }); return tracker('2'); }];
        expect((await fast(() => manager.commitOrdered([SECOND, SET]))).map(entry => entry.sysId)).toEqual([SECOND, SET]);
        expect(sent[0]).toMatchObject({ path: '/api/sn_cicd/update_set/commitMultiple', query: { remote_update_set_ids: `${SECOND},${SET}` }, json: { force_commit: false } });
        await expect(manager.commitOrdered([SET, SET])).rejects.toThrow(/different/);
        expect((await failed(manager.commitOrdered([SET, SECOND]))).reason).toBe('wrong_state');
        expect(sent).toHaveLength(1);
    });
});

describe('loadFromXml', () => {
    const member = { sysId: MEMBER, name: 'sys_script_x', table: 'sys_script', recordSysId: UPDATE, body: '<name>x</name>' };
    const xml = updateSetXml({ sysId: SET, remoteSysId: REMOTE, name: 'My set' }, [member]);
    const arrive = (rows: Row[] = [{ sys_id: MEMBER, name: 'sys_script_x', action: 'INSERT_OR_UPDATE' }]) => { tables['sys_remote_update_set'] = [set({ state: 'loaded' })]; tables['sys_update_xml'] = rows; };
    beforeEach(() => {
        tables['sys_remote_update_set'] = [];
        upload.mockImplementation(() => { arrive(); return Promise.resolve({ success: true, targetTable: 'x' }); });
    });
    it('uploads once and reads every update back', async () => {
        expect(await manager.loadFromXml(xml)).toMatchObject({ alreadyLoaded: false, recoveredAfterError: false, membersVerified: true, set: { sysId: SET } });
        expect(upload).toHaveBeenCalledWith({ xmlContent: xml, targetTable: 'sys_remote_update_set' });
        expect(await manager.loadFromXml(xml)).toMatchObject({ alreadyLoaded: true, membersVerified: true });
        expect(upload).toHaveBeenCalledTimes(1);
    });
    it('a lost answer with the set there is a success; without it, it is not', async () => {
        upload.mockImplementation(() => { arrive(); return Promise.reject(new Error('socket hang up')); });
        expect(await manager.loadFromXml(xml)).toMatchObject({ recoveredAfterError: true });
        tables['sys_remote_update_set'] = [];
        tables['sys_update_xml'] = [];
        upload.mockRejectedValue(new Error('Failed to obtain CSRF token'));
        const error = await failed(manager.loadFromXml(xml));
        expect(error.reason).toBe('load_failed');
        expect(error.message).toContain('CSRF');
    });
    it.each<[string, () => void]>([['another number', () => arrive([])], ['another action', () => arrive([{ sys_id: MEMBER, name: 'sys_script_x', action: 'DELETE' }])]])('%s of updates than the file is a mismatch', async (_name, landed) => {
        upload.mockImplementation(() => { landed(); return Promise.resolve({ success: true, targetTable: 'x' }); });
        expect((await failed(manager.loadFromXml(xml))).reason).toBe('load_mismatch');
    });
    it('refuses a bad file, another set of the same identity and an update that is taken, before the upload', async () => {
        expect((await failed(manager.loadFromXml('<x/>'))).reason).toBe('invalid_xml');
        tables['sys_update_xml'] = [{ sys_id: MEMBER, name: 'sys_script_x' }];
        expect((await failed(manager.loadFromXml(xml))).reason).toBe('update_exists');
        tables['sys_remote_update_set'] = [set({ name: 'Renamed' })];
        expect((await failed(manager.loadFromXml(xml))).reason).toBe('identity_conflict');
        expect(upload).not.toHaveBeenCalled();
    });
    it('passes a policy refusal on', async () => {
        upload.mockRejectedValue(refusalFor('write', 'test'));
        expect(isPolicyRefusal(await manager.loadFromXml(xml).catch((e: unknown) => e))).toBe(true);
    });
});

describe('deciding a problem', () => {
    const decided = (status: string, action: string): void => { tables['sys_update_preview_problem'] = [problem({ status })]; tables['sys_update_preview_xml'] = [{ proposed_action: action }]; };
    beforeEach(() => {
        tables['sys_update_preview_problem'] = [problem(), problem({ sys_id: SECOND, remote_update: MEMBER })];
        run.mockImplementation((async () => { decided('skipped', 'skip'); return { status: 'ok', envelope: { ran: true }, raw: {} }; }) as never);
    });
    it('plans with the one action the problem offers, and changes nothing', async () => {
        const plan = await manager.planDecision(SET, PROBLEM, 'skip');
        expect(plan).toMatchObject({ alreadyDecided: false, sameUpdate: [], action: { sysId: ACTION, name: 'Skip remote update', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
        expect(JSON.stringify(plan)).not.toContain('new X');
        expect(run).not.toHaveBeenCalled();
    });
    it('runs that action with its own condition, once, and reads the result from the records', async () => {
        const result = await manager.applyDecision(await manager.planDecision(SET, PROBLEM, 'skip'));
        expect(result).toMatchObject({ decision: 'skip', proposedAction: 'skip', undecided: 0, problem: { status: 'skipped' } });
        expect(run).toHaveBeenCalledTimes(1);
        const { script, declaredVerbs } = run.mock.calls[0][0];
        expect(declaredVerbs).toEqual(['write']);
        expect(script).toContain('new X(action, current).skip();');
        expect(script).toContain('return (current.status.nil()\n);');
        expect(() => new Function(script)).not.toThrow();
        expect(await manager.planDecision(SET, PROBLEM, 'skip')).toMatchObject({ alreadyDecided: true });
        await manager.applyDecision(await manager.planDecision(SET, PROBLEM, 'skip'));
        expect(run).toHaveBeenCalledTimes(1);
    });
    it.each<[string, () => void, 'accept' | 'skip', string]>([
        ['a problem that is gone', () => { tables['sys_update_preview_problem'] = []; }, 'skip', 'not_found'], ['a problem of the whole set', () => { tables['sys_update_preview_problem'] = [problem({ remote_update: '' })]; }, 'skip', 'not_decidable'],
        ['an action that is not offered', () => { tables['sys_ui_action'] = []; }, 'skip', 'not_decidable'], ['one decided differently', () => decided('ignored', 'commit'), 'skip', 'decided_otherwise'],
        ['accepting what another problem skipped', () => { tables['sys_update_preview_xml'] = [{ proposed_action: 'skip' }]; }, 'accept', 'not_decidable'], ['a status that the update does not agree with', () => decided('skipped', 'commit'), 'skip', 'decided_otherwise'],
        ['a set that is not previewed', () => setState('committed'), 'skip', 'wrong_state']
    ])('refuses %s', async (_name, arrange, decision, reason) => {
        arrange();
        expect((await failed(manager.planDecision(SET, PROBLEM, decision))).reason).toBe(reason);
    });
    it('refuses a plan whose action changed on the instance', async () => {
        const plan = await manager.planDecision(SET, PROBLEM, 'skip');
        (tables['sys_ui_action'] as Row[])[0]['script'] = 'other();';
        expect((await failed(manager.applyDecision(plan))).reason).toBe('changed_since_plan');
        expect(run).not.toHaveBeenCalled();
    });
    it('trusts the records and not the script', async () => {
        const plan = await manager.planDecision(SET, PROBLEM, 'skip');
        const answers = (envelope: object | undefined, after?: () => void) => run.mockImplementation((async () => { after?.(); return { status: envelope ? 'ok' : 'no_marker', envelope, raw: {} }; }) as never);
        answers({ refusal: 'the platform does not offer this decision now' });
        expect((await failed(manager.applyDecision(plan))).reason).toBe('not_decidable');
        answers({ ran: true, error: 'boom' });
        expect((await failed(manager.applyDecision(plan))).message).toMatch(/not decided \(boom\)/);
        run.mockRejectedValue(new ScriptStoppedError({ reason: 'timeout', timeoutMs: 1, cancel: { status: 'not_confirmed', message: '' } }));
        expect((await failed(manager.applyDecision(plan))).reason).toBe('outcome_unknown');
        run.mockImplementation(() => { decided('skip_collision', 'skip_collision'); return Promise.reject(new Error('socket hang up')); });
        expect((await manager.applyDecision(plan)).proposedAction).toBe('skip_collision');
    });
    it('passes a policy refusal on', async () => {
        const plan = await manager.planDecision(SET, PROBLEM, 'skip');
        run.mockRejectedValue(refusalFor('execute', 'test'));
        expect(isPolicyRefusal(await manager.applyDecision(plan).catch((e: unknown) => e))).toBe(true);
    });
});

it('contents says what a commit applies and leaves out', async () => {
    const update = (sysId: string, type: string, action = 'INSERT_OR_UPDATE'): Row => ({ sys_id: sysId, name: `n${sysId}`, type, target_name: 't', action });
    tables['sys_update_xml'] = [update('1', 'Business Rule'), update('2', 'Business Rule'), update('3', 'Business Rule', 'DELETE'), update('4', 'Script Include')];
    tables['sys_update_preview_xml'] = [{ sys_id: 'p1', remote_update: '1', proposed_action: 'commit' }, { sys_id: 'p2', remote_update: '2', proposed_action: 'skip_collision' }];
    const contents = await manager.contents(SET);
    expect(contents).toMatchObject({ skipped: 1, truncated: false, summary: [{ type: 'Business Rule', action: 'DELETE', count: 1 }, { type: 'Business Rule', action: 'INSERT_OR_UPDATE', count: 1 }, { type: 'Script Include', count: 1 }] });
    expect(contents.updates.map(entry => entry.proposedAction)).toEqual(['commit', 'skip_collision', null, null]);
});

it('list and get check their input', async () => {
    expect(await manager.list({ state: 'previewed', limit: 5 })).toHaveLength(1);
    await expect(manager.list({ limit: 0 })).rejects.toThrow(/limit/);
    expect((await manager.get('My set')).sysId).toBe(SET);
    await expect(manager.get('a^ORb')).rejects.toThrow(/not usable/);
    tables['sys_remote_update_set'] = [set(), set({ sys_id: SECOND })];
    expect((await failed(manager.get('My set'))).reason).toBe('ambiguous');
});
