import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ReferenceFinder } from '../../../../src/sn/recovery/ReferenceFinder';
import type { FindReferencesOptions } from '../../../../src/sn/recovery/ReferenceFinder';
import { CountRunner } from '../../../../src/sn/internal/CountRunner';
import { OwnTransactionCanceller } from '../../../../src/sn/transaction/OwnTransactionCanceller';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { ServiceNowRequest } from '../../../../src/comm/http/ServiceNowRequest';
import type { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';

const ID = 'a'.repeat(32), INC = 'b'.repeat(32);
type Row = Record<string, string>;
type Answer = number | Error | Promise<number>;
let dictionary: Row[], parents: Record<string, string>, counts: Record<string, Answer>, rows: Record<string, Row[] | Error>;
let sent: string[], cancel: jest.SpiedFunction<OwnTransactionCanceller['cancel']>;
const field = (name: string, element: string, internal_type = 'reference', reference = 'sys_user_group'): Row => ({ name, element, internal_type, reference });
const statsQuery = (request: HTTPRequest): string => (request.query as Row)['sysparm_query'] ?? '';
let instance: ServiceNowInstance;
const find = (options: Partial<FindReferencesOptions> = {}) => new ReferenceFinder(instance).findReferences({ table: 'sys_user_group', sysId: ID, ...options });

beforeEach(() => {
    SessionManager.resetInstance();
    instance = new ServiceNowInstance({ alias: 'unit-test' });
    sent = [];
    counts = {};
    dictionary = [field('sysapproval_approver', 'document_id', 'document_id', ''), field('task', 'assignment_group'), field('incident', 'assignment_group'), field('incident', 'u_team'), field('sys_script', 'u_owner')];
    parents = { sys_user_group: '', sysapproval_approver: '', task: '', incident: 'task', sys_script: 'sys_metadata', sys_metadata: '', sys_properties: 'sys_metadata', sc_item_option: '', sys_user_preference: '' };
    rows = { sys_user_group: [{ sys_id: ID, name: 'Team' }] };
    jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string, query: Row) => {
        const q = query['sysparm_query'];
        let result = rows[table];
        if (table === 'sys_dictionary') {
            const types = /internal_type(?:IN|=)([^^]+)/.exec(q)![1].split(','), to = /referenceIN([^^]+)/.exec(q)?.[1].split(',');
            result = dictionary.filter(row => types.includes(row['internal_type']) && (!to || to.includes(row['reference'])));
        }
        if (table === 'sys_db_object') result = /nameIN(.*)/.exec(q)![1].split(',').filter(name => name in parents).map(name => ({ name, 'super_class.name': parents[name] }));
        return result instanceof Error ? Promise.reject(result) : Promise.resolve({ status: 200, bodyObject: { result: result ?? [] } });
    }) as never);
    jest.spyOn(ServiceNowRequest.prototype, 'get').mockImplementation((async (request: HTTPRequest) => {
        const table = request.path.split('/').pop()!, key = statsQuery(request) ? table : `size:${table}`;
        sent.push(`${table}?${statsQuery(request)}`);
        const answer = counts[key] ?? 0;
        if (answer instanceof Error) throw answer;
        return { status: 200, bodyObject: { result: { stats: { count: String(await answer) } } } };
    }) as never);
    cancel = jest.spyOn(OwnTransactionCanceller.prototype, 'cancel').mockResolvedValue({ status: 'sent', message: 'ok' });
});
afterEach(() => jest.restoreAllMocks());

describe('planning', () => {
    it('searches data tables, counts an inherited field once on its parent, and sends nothing with planOnly', async () => {
        const plan = await find({ planOnly: true });
        expect(plan.sources.map(({ table, fields, kind, status }) => [table, fields.join(), kind, status])).toEqual([
            ['incident', 'u_team', 'reference', 'planned'], ['sysapproval_approver', 'document_id', 'reference', 'planned'], ['task', 'assignment_group', 'reference', 'planned'],
            ['sc_item_option', 'value', 'text', 'planned'], ['sys_user_preference', 'value', 'text', 'planned']
        ]);
        expect(sent).toEqual([]);
        expect(plan.notSearched.length).toBeGreaterThan(0);
    });
    it('configuration is what descends from sys_metadata, with scripts only when asked', async () => {
        dictionary.push(field('sys_script', 'condition', 'conditions', ''), field('sys_script', 'script', 'script', ''));
        const names = async (scripts: boolean) => (await find({ where: 'configuration', scripts, planOnly: true })).sources.map(({ table, fields, kind }) => `${table}:${fields.join()}:${kind}`);
        expect(await names(false)).toEqual(['sys_script:u_owner:reference', 'sys_properties:value:text', 'sys_script:condition:text']);
        expect(await names(true)).toContain('sys_script:condition,script:text');
    });
    it('finds fields that refer to a parent of the record\'s class, and leaves out logs and history', async () => {
        rows['incident'] = [{ sys_id: INC, sys_class_name: 'incident', number: 'INC1' }];
        dictionary = [field('sysapproval_approver', 'document_id', 'document_id', ''), field('u_link', 'work', 'reference', 'task'), field('syslog_app', 'task', 'reference', 'task'), field('u_import_2026', 'task', 'reference', 'task')];
        expect((await find({ table: 'incident', sysId: INC, planOnly: true })).sources.map(source => source.table)).toEqual(['sysapproval_approver', 'u_link', 'sc_item_option', 'sys_user_preference']);
    });
    it('refuses when the dictionary is hidden, the record is missing, or there is too much to count', async () => {
        await expect(find({ maxCounts: 2 })).rejects.toThrow(/5 counts, more than the 2 allowed. Nothing was counted/);
        dictionary = [];
        await expect(find()).rejects.toThrow(/sys_dictionary/);
        rows['sys_user_group'] = [];
        await expect(find()).rejects.toThrow(/was not found/);
        expect(sent).toEqual([]);
    });
    it.each([{ table: 'a^b' }, { sysId: 'x' }, { scripts: true }, { limit: 101 }, { maxCounts: 0 }, { countTimeoutMs: 10 }, { where: 'all' as never }])('refuses %j before any request', async options => {
        await expect(find(options)).rejects.toThrow();
        expect(TableAPIRequest.prototype.get).not.toHaveBeenCalled();
    });
});

describe('counting', () => {
    it('lists the records of tables with matches and merges the fields that hold the id', async () => {
        dictionary.push(field('task', 'u_second'));
        Object.assign(counts, { task: 1, incident: 1 });
        rows['task'] = [{ sys_id: INC, sys_class_name: 'incident', number: 'INC1', short_description: 'x', assignment_group: ID, u_second: 'other' }];
        rows['incident'] = [{ sys_id: INC, sys_class_name: 'incident', number: 'INC1', u_team: ID }];
        const result = await find();
        expect(sent).toContain(`task?assignment_group=${ID}^ORu_second=${ID}`);
        expect(result).toMatchObject({ total: 2, counted: 5, partial: false, records: [{ table: 'incident', sysId: INC, via: ['incident.u_team', 'task.assignment_group'] }] });
        expect(result.sources.map(source => source.table).sort()).toEqual(['incident', 'task']);
        expect(result.stopped).toBeUndefined();
    });
    it('scans with LIKE, but not a large table unless asked', async () => {
        Object.assign(counts, { 'size:sc_item_option': 100_001, sys_user_preference: 0 });
        const result = await find();
        expect(sent).toContain(`sys_user_preference?valueLIKE${ID}`);
        expect(sent).not.toContain(`sc_item_option?valueLIKE${ID}`);
        expect(result).toMatchObject({ partial: true, sources: [{ table: 'sc_item_option', status: 'skipped', reason: expect.stringContaining('includeLarge') }] });
        sent = [];
        expect((await find({ includeLarge: true })).partial).toBe(false);
        expect(sent).not.toContain('sc_item_option?');
    });
    it('a table that may not be read, or whose rows are hidden, makes the result partial', async () => {
        counts['task'] = new Error('Request failed with status 403');
        expect(await find()).toMatchObject({ partial: true, sources: [{ table: 'task', status: 'failed', reason: 'you may not read it' }] });
        counts['task'] = 2;
        expect(await find()).toMatchObject({ partial: true, total: 2, records: [], sources: [{ table: 'task', reason: expect.stringContaining('not readable') }] });
    });
    it('cancels counts that take too long, and stops after three of them', async () => {
        const never = new Promise<number>(() => undefined);
        jest.useFakeTimers();
        try {
            for (const name of ['u_a', 'u_b', 'u_c', 'u_d', 'u_e']) {
                dictionary.push(field(name, 'team'));
                parents[name] = '';
                counts[name] = never;
            }
            Object.assign(counts, { incident: never, task: never, sysapproval_approver: never });
            const search = find({ countTimeoutMs: 1000 });
            await jest.advanceTimersByTimeAsync(20_000);
            const result = await search;
            // Four run at once, and two more start before the third slow one ends the search: 6 of the 10. All are cancelled.
            expect(sent).toHaveLength(6);
            expect(cancel).toHaveBeenCalledTimes(6);
            expect(result.sources.filter(source => source.status === 'not_run')).toHaveLength(4);
            expect(result).toMatchObject({ stopped: 'slow', partial: true });
            expect(result.sources.filter(source => source.status === 'failed').every(source => source.reason === 'no answer in 1000 ms; cancelled on the instance')).toBe(true);
        } finally {
            jest.useRealTimers();
        }
    });
    it('an abort cancels what runs, keeps what was found, and starts nothing new', async () => {
        const controller = new AbortController();
        Object.assign(counts, { incident: 1, task: new Promise<number>(() => undefined) });
        setTimeout(() => controller.abort(), 30);
        cancel.mockResolvedValue({ status: 'failed', message: 'nope' });
        const result = await find({ signal: controller.signal });
        expect(result).toMatchObject({ stopped: 'interrupted', partial: true });
        expect(result.sources.find(source => source.table === 'task')).toMatchObject({ status: 'failed', reason: expect.stringContaining('may still be running') });
    }, 15000);
});

describe('CountRunner', () => {
    it('lets healthy counts finish before it cancels, and holds new ones back', async () => {
        let finish!: (count: number) => void;
        Object.assign(counts, { slow: new Promise<number>(() => undefined), healthy: new Promise<number>(resolve => { finish = resolve; }) });
        jest.useFakeTimers();
        try {
            const runner = new CountRunner(instance, 1000);
            const slow = runner.count('slow', 'q').catch((error: Error) => error.message);
            await jest.advanceTimersByTimeAsync(500);
            const healthy = runner.count('healthy', 'q');
            await jest.advanceTimersByTimeAsync(600);
            const later = runner.count('later', 'q');
            await jest.advanceTimersByTimeAsync(100);
            expect(cancel).not.toHaveBeenCalled();
            expect(sent).not.toContain('later?q');
            finish(7);
            expect(await healthy).toBe(7);
            await jest.advanceTimersByTimeAsync(3000);
            expect(await slow).toContain('cancelled on the instance');
            expect(await later).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });
});
