import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { AccessAnalyzer } from '../../../../src/sn/security/AccessAnalyzer';
import { isAccessAnalyzerError } from '../../../../src/sn/security/AccessAnalyzerModels';
import type { AccessAnalyzerError, CheckAccessOptions } from '../../../../src/sn/security/AccessAnalyzerModels';
import { ImpersonationError } from '../../../../src/auth/SessionImpersonation';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { UserImpersonation } from '../../../../src/sn/security/UserImpersonation';
import { isPolicyRefusal, refusalFor } from '../../../../src/policy/PolicyRefusal';

const hex = (digit: string): string => digit.repeat(32);
const USER = hex('a'), ROLE = hex('b'), RECORD = hex('c'), RULE = hex('d'), SAVED = hex('e');
type Row = Record<string, string>;
let tables: Record<string, Row[] | Error>, seenAsUser: Row[] | Error;
let run: jest.SpiedFunction<MarkerScriptRunner['run']>, impersonate: jest.SpiedFunction<UserImpersonation['withImpersonation']>;
const instance = new ServiceNowInstance({ alias: 'unit-test' }), other = new ServiceNowInstance({ alias: 'as-user' });
const acl = (extra: object = {}, checks: object = {}) => ({ id: RULE, path: 'record/incident/read', type: 'ALLOW_IF', roles: ['itil'], checks: { applies_to: 'TRUE', roles: 'TRUE', condition: 'TRUE', script: 'TRUE', security_attribute: 'TRUE', reference: 'TRUE', ...checks }, ...extra });
const failing = (extra: object = {}) => acl(extra, { roles: 'FALSE', condition: 'NOT_EVALUATED', script: 'NOT_EVALUATED' });
const operation = (status: boolean, ...acls: object[]) => ({ status, empty: !acls.length, rules: [RULE], acls });
const answers = (envelope: object | undefined, raw: object = {}) => run.mockResolvedValue({ status: envelope ? 'ok' : 'no_marker', envelope, raw: { platformError: null, ...raw } } as never);
const user = (ops: object, extra: object = {}) => ({ tables: ['incident', 'task'], user: { error: 0, message: '', ops, ...extra } });
const check = (options: Partial<CheckAccessOptions> = {}) => new AccessAnalyzer(instance).checkAccess({ user: 'abel.tuter', table: 'incident', record: RECORD, operations: ['read'], ...options });
const failed = async (promise: Promise<unknown>): Promise<AccessAnalyzerError> => {
    const error = await promise.then(() => undefined, (e: unknown) => e);
    expect(isAccessAnalyzerError(error)).toBe(true);
    return error as AccessAnalyzerError;
};
const sent = () => run.mock.calls[0][0];

beforeEach(() => {
    tables = { sys_user: [{ sys_id: USER, user_name: 'abel.tuter' }], sys_user_role: [{ sys_id: ROLE, name: 'itil' }], sys_user_has_role: [], sys_script: [{ sys_id: RULE, name: 'incident query', collection: 'incident' }], sn_access_analyzer_request: [{ sys_id: SAVED, user: USER, target_table: 'incident' }] };
    seenAsUser = [{ sys_id: RECORD }];
    jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation((function (this: { snInstance: ServiceNowInstance }, table: string, query: Row) {
        const rows = this.snInstance === other ? seenAsUser : tables[table];
        if (rows instanceof Error) return Promise.reject(rows);
        const pairs = query['sysparm_display_value'] === 'all';
        return Promise.resolve({ status: 200, bodyObject: { result: (rows ?? []).slice(0, Number(query['sysparm_limit'])).map(row => pairs ? Object.fromEntries(Object.entries(row).map(([key, value]) => [key, { value, display_value: `${value}!` }])) : row) } });
    }) as never);
    run = jest.spyOn(MarkerScriptRunner.prototype, 'run');
    answers(user({ read: operation(true, acl()) }));
    impersonate = jest.spyOn(UserImpersonation.prototype, 'withImpersonation').mockImplementation(((_user: string, work: (as: ServiceNowInstance) => Promise<unknown>) => work(other)) as never);
});
afterEach(() => jest.restoreAllMocks());

describe('what is asked', () => {
    it('evaluates the user on the record with one script that saves nothing', async () => {
        await check();
        expect(sent()).toMatchObject({ declaredVerbs: [], timeoutMs: 120000 });
        expect(() => new Function(sent().script)).not.toThrow();
        const requests = [...sent().script.matchAll(/evaluate\(JSON\.parse\((".*")\)\);/g)].map(([, text]) => JSON.parse(JSON.parse(text) as string) as object);
        expect(requests).toEqual([{ entitySysId: USER, entityType: 'User', targetResource: 'record', targetName: 'incident', targetRecord: RECORD, targetOperations: ['read'], shouldPersistResult: false }]);
        expect(impersonate).toHaveBeenCalledWith(USER, expect.any(Function));
    });
    it.each<[Partial<CheckAccessOptions>, string[]]>([[{ operations: undefined }, ['read', 'write', 'delete']], [{ operations: undefined, field: 'state' }, ['read', 'write']], [{ operations: undefined, record: undefined }, ['create', 'read', 'write', 'delete']]])('default operations for %j', async (options, operations) => {
        answers(user(Object.fromEntries(operations.map(name => [name, operation(true, acl())]))));
        expect((await check(options)).operations.map(entry => entry.operation)).toEqual(operations);
    });
    it.each<[Partial<CheckAccessOptions>, RegExp]>([[{ table: "x'); gs.log('" }, /table name/], [{ record: 'x' }, /sys_id/], [{ field: 'a.b' }, /field/], [{ field: 'state', record: undefined }, /together with a record/], [{ operations: ['create'] }, /leave the record out/], [{ operations: ['read', 'read'] }, /each once/],
        [{ operations: [] }, /each once/], [{ user: 'a^ORb' }, /not usable/], [{ user: '' }, /not usable/]])('refuses %j before the script', async (options, message) => {
        await expect(check(options)).rejects.toThrow(message);
        expect(run).not.toHaveBeenCalled();
    });
});

describe('the decision', () => {
    it('is allowed only for a record, and says so without one', async () => {
        expect((await check()).operations[0]).toMatchObject({ decision: 'allowed', blocks: [] });
        const table = await check({ record: undefined });
        expect(table).toMatchObject({ operations: [{ decision: 'depends_on_record' }], readAsUser: null });
        expect(table.notes[0]).toContain('Name a record');
        expect(impersonate).toHaveBeenCalledTimes(1);
    });
    it('concludes nothing from an empty evaluation of a table', async () => {
        answers(user({ read: operation(true) }));
        const report = await check({ record: undefined });
        expect(report.operations[0].decision).toBe('not_evaluated');
        expect(report.notes.join()).toContain('as it does for administrators');
    });
    it('names, path by path, the rules that have to pass', async () => {
        const deny = acl({ type: 'DENY_UNLESS', roles: [] }, { script: 'FALSE' });
        answers(user({ read: operation(false, acl(), failing({ roles: ['other'] }), deny, failing({ path: 'record/incident.state/read' }), acl({ path: 'record/incident.state/read' }, { applies_to: 'FALSE', roles: 'FALSE' })) }));
        const [{ blocks, acls, decision }] = (await check()).operations;
        expect(decision).toBe('refused');
        expect(blocks.map(block => [block.path, block.reason, block.acls.length])).toEqual([['record/incident/read', 'deny_unless', 1], ['record/incident.state/read', 'no_rule_allows', 1]]);
        expect(blocks[0].acls[0].failedChecks).toEqual(['script']);
        expect(acls.map(entry => entry.result)).toEqual(['passed', 'failed', 'failed', 'failed', 'not_applicable']);
    });
    it('says when nothing explains a refusal', async () => {
        answers(user({ read: operation(false, acl()) }));
        expect((await check()).notes.join()).toContain('refused without a rule');
    });
    it.each([[user({ read: operation(true, acl()) }, { error: 99, message: 'Invalid <b>target</b>' }), /Invalid\s+target/], [user({}), /no usable answer for read/], [user({ read: { status: 'maybe', acls: [] } }), /no usable answer/], [{ tables: [] }, /could not evaluate/]])('an unusable evaluation is an error %#', async (envelope, message) => {
        answers(envelope);
        const error = await failed(check());
        expect(error.reason).toBe('evaluation_failed');
        expect(error.message).toMatch(message);
    });
    it.each([['analyzer', 'analyzer_unavailable'], ['table', 'table_not_found'], ['record', 'record_not_found']])('missing %s', async (missing, reason) => {
        answers({ missing });
        expect((await failed(check())).reason).toBe(reason);
    });
    it('no answer of the script is an error with the platform\'s reason', async () => {
        answers(undefined, { platformError: 'Script execution error: x' });
        expect((await failed(check())).message).toContain('Script execution error: x');
    });
});

describe('the real read', () => {
    it('names the business rule that hides an allowed record', async () => {
        seenAsUser = [];
        const report = await check();
        expect(report.readAsUser).toEqual({ result: 'not_returned' });
        expect(report.queryRules).toEqual([{ sysId: RULE, name: 'incident query', table: 'incident', ran: true }]);
        expect(report.notes.join()).toContain('"incident query"');
    });
    it('tells a field that came back from one that did not', async () => {
        seenAsUser = [{ sys_id: RECORD, state: '' }];
        expect((await check({ field: 'state' })).readAsUser).toEqual({ result: 'returned', fieldReturned: true });
        seenAsUser = [{ sys_id: RECORD }];
        expect((await check({ field: 'state' })).readAsUser).toEqual({ result: 'returned', fieldReturned: false });
    });
    it('contradicts an evaluation that refuses', async () => {
        answers(user({ read: operation(false, failing()) }));
        expect((await check()).notes.join()).toContain('Trust the read');
    });
    it('is refused, not possible, or not asked for', async () => {
        seenAsUser = new Error('Request failed with status 403');
        expect((await check()).readAsUser).toEqual({ result: 'refused' });
        impersonate.mockRejectedValue(new ImpersonationError('not_permitted'));
        expect((await check()).readAsUser).toMatchObject({ result: 'not_checked', reason: expect.stringContaining('not_permitted') });
        impersonate.mockRejectedValue(refusalFor('write', 'test'));
        expect((await check()).readAsUser).toMatchObject({ result: 'not_checked' });
        impersonate.mockClear();
        expect((await check({ readAsUser: false })).readAsUser).toEqual({ result: 'not_checked', reason: 'not asked for' });
        expect(impersonate).not.toHaveBeenCalled();
    });
    it('reads on the own session for the own user, and never hides a session that did not end', async () => {
        impersonate.mockRejectedValue(new ImpersonationError('invalid_user', 'abel.tuter'));
        tables['incident'] = [{ sys_id: RECORD }];
        expect((await check()).readAsUser).toEqual({ result: 'returned' });
        impersonate.mockRejectedValue(new ImpersonationError('not_ended'));
        await expect(check()).rejects.toMatchObject({ code: 'not_ended' });
    });
});

describe('a role beside the user', () => {
    it('is evaluated by itself, with whether the user holds it', async () => {
        answers({ ...user({ read: operation(false, failing()) }), role: { error: 0, ops: { read: operation(true, acl()) } } });
        seenAsUser = [];
        expect(await check({ withRole: 'itil' })).toMatchObject({ role: { name: 'itil', heldByUser: false, operations: [{ decision: 'allowed' }] }, notes: [expect.stringContaining('by itself')] });
        tables['sys_user_has_role'] = [{ sys_id: 'x' }];
        expect((await check({ withRole: 'itil' })).role?.heldByUser).toBe(true);
        tables['sys_user_role'] = [];
        expect((await failed(check({ withRole: 'nope' }))).reason).toBe('role_not_found');
    });
});

describe('saved analyses', () => {
    it('saves with write only, and proves it', async () => {
        answers(user({ read: operation(true, acl()) }, { request: SAVED }));
        expect((await check({ save: true })).savedAs).toBe(SAVED);
        expect(sent().declaredVerbs).toEqual(['write']);
        expect(sent().script).toContain('shouldPersistResult\\":true');
        tables['sn_access_analyzer_request'] = [{ sys_id: SAVED, user: ROLE, target_table: 'incident' }];
        expect((await failed(check({ save: true }))).reason).toBe('save_not_proven');
        answers(user({ read: operation(true, acl()) }));
        expect((await failed(check({ save: true }))).reason).toBe('save_not_proven');
    });
    it('lists and shows them', async () => {
        const analyzer = new AccessAnalyzer(instance);
        tables['sn_access_analyzer_request'] = [{ sys_id: SAVED, user: '', group: '', role: ROLE, target_table: 'incident', target_record: RECORD, target_field: '', operations: 'read', last_run: 't' }, { sys_id: RULE, user: USER }];
        tables['sn_access_analyzer_access_result'] = [{ sys_id: RULE, access_analyzer_request: SAVED, operation: 'read', overall_access: 'passed', acl_result: 'passed', datafiltration_result: '', accesshandler_result: '' }];
        expect(await analyzer.listAnalyses({ limit: 1 })).toMatchObject({ hasMore: true, analyses: [{ sysId: SAVED, subject: { kind: 'role', sysId: ROLE, name: `${ROLE}!` } }] });
        expect(await analyzer.getAnalysis(SAVED)).toMatchObject({ results: [{ operation: 'read!', overall: 'passed!' }] });
        tables['sn_access_analyzer_access_result'] = [{ sys_id: RULE, access_analyzer_request: RULE }];
        await expect(analyzer.getAnalysis(SAVED)).rejects.toThrow(/another analysis/);
        tables['sn_access_analyzer_request'] = [];
        expect((await failed(analyzer.getAnalysis(SAVED))).reason).toBe('analysis_not_found');
        tables['sn_access_analyzer_request'] = new Error('Request failed with status 400');
        expect((await failed(analyzer.listAnalyses())).reason).toBe('analyzer_unavailable');
    });
});

it('passes a policy refusal on', async () => {
    run.mockRejectedValue(refusalFor('execute', 'test'));
    expect(isPolicyRefusal(await check().catch((e: unknown) => e))).toBe(true);
});
