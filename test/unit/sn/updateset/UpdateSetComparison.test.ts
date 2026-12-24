import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { UpdateSetComparison } from '../../../../src/sn/updateset/UpdateSetComparison';
import { MetadataReader } from '../../../../src/sn/metadata/internal/MetadataReader';
import { MetadataScopeError } from '../../../../src/sn/metadata/MetadataScopeError';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { isPolicyRefusal, refusalFor } from '../../../../src/policy/PolicyRefusal';

const hex = (digit: string): string => digit.repeat(32);
const SET = hex('a'), OTHER = hex('b'), REMOTE = hex('c');
type Row = Record<string, string>;
const update = (name: string, value: string, action = 'INSERT_OR_UPDATE', extra = ''): Row =>
    ({ sys_id: name, name, action, payload: `<record_update><sys_x action="${action}"><value>${value}</value><sys_updated_on>${extra}</sys_updated_on><sys_id>1</sys_id></sys_x></record_update>` });
let sets: Row[], remote: Row[] | Error, source: Row[] | Error, target: Row[] | Error;
let rows: jest.SpiedFunction<MetadataReader['rows']>;
let comparison: UpdateSetComparison;
const one = async () => (await comparison.compare({ sets: [SET] })).sets[0];

beforeEach(() => {
    SessionManager.resetInstance();
    sets = [{ sys_id: SET, name: 'Sprint', state: 'complete', parent: '', sys_updated_on: '2026-12-24 10:00:00' }];
    remote = [{ sys_id: REMOTE, state: 'committed', remote_sys_id: SET }];
    source = [update('u1', 'x')];
    target = [update('u1', 'x')];
    rows = jest.spyOn(MetadataReader.prototype, 'rows').mockImplementation(((table: string, query: string) => {
        const answer = table === 'sys_update_set' ? sets : table === 'sys_remote_update_set' ? remote : query.startsWith('update_set=') ? source : target;
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    }) as never);
    comparison = new UpdateSetComparison(new ServiceNowInstance({ alias: 'one' }), new ServiceNowInstance({ alias: 'two' }));
});
afterEach(() => jest.restoreAllMocks());

describe('UpdateSetComparison', () => {
    it('finds a set by its origin and compares its updates', async () => {
        expect(await one()).toEqual({ sysId: SET, name: 'Sprint', parentSysId: null, updatedOn: '2026-12-24 10:00:00', status: 'matching', retrieved: [{ sysId: REMOTE, state: 'committed' }], updates: { source: 1, target: 1 }, differences: [] });
        expect(rows.mock.calls.map(([table, query]) => `${table}?${query}`)).toEqual([`sys_update_set?sys_idIN${SET}`, `sys_remote_update_set?remote_sys_idIN${SET}`, `sys_update_xml?update_set=${SET}`, `sys_update_xml?remote_update_set=${REMOTE}`]);
    });
    it('lists complete sets of a time by default, newest first', async () => {
        sets.push({ sys_id: OTHER, name: 'Later', state: 'complete', parent: SET, sys_updated_on: '2026-12-24 11:00:00' });
        expect((await comparison.compare()).sets.map(({ name, status, parentSysId }) => [name, status, parentSysId])).toEqual([['Later', 'missing', SET], ['Sprint', 'matching', null]]);
        expect(rows.mock.calls[0][1]).toBe('state=complete^sys_updated_onRELATIVEGE@dayofweek@ago@14');
        await comparison.compare({ since: '2026-12-01' });
        expect(rows.mock.calls.some(([, query]) => query === 'state=complete^sys_updated_on>=2026-12-01')).toBe(true);
    });
    it('names every kind of difference, and the fields', async () => {
        source = [update('same', 'x', undefined, '1'), update('changed', 'x'), update('only', 'x'), update('gone', 'x')];
        target = [update('same', 'x', undefined, '2'), update('changed', 'y'), update('extra', 'x'), update('gone', 'x', 'DELETE')];
        expect(await one()).toMatchObject({ status: 'different', updates: { source: 4, target: 4 }, differences: [
            { name: 'changed', kind: 'content_differs', fields: ['sys_x.value'] }, { name: 'extra', kind: 'only_in_target' }, { name: 'gone', kind: 'content_differs', fields: ['(action)'] }, { name: 'only', kind: 'missing_in_target' }] });
    });
    it('payloads that cannot be parsed and differ are different', async () => {
        source = [{ ...update('u1', 'x'), payload: 'a' }];
        target = [{ ...update('u1', 'x'), payload: 'b' }];
        expect((await one()).differences).toEqual([{ name: 'u1', kind: 'content_differs' }]);
    });
    it.each<[string, () => void, string, RegExp | undefined]>([
        ['nothing arrived', () => { remote = []; }, 'missing', undefined], ['it was not committed', () => { remote = [{ sys_id: REMOTE, state: 'previewed', remote_sys_id: SET }]; }, 'not_committed', undefined],
        ['it arrived twice', () => { remote = [{ sys_id: REMOTE, state: 'committed', remote_sys_id: SET }, { sys_id: OTHER, state: 'loaded', remote_sys_id: SET }]; }, 'unknown', /more than one/],
        ['the target cannot be listed', () => { remote = new MetadataScopeError('evidence_unavailable'); }, 'unknown', /Retrieved Update Sets of the target completely/],
        ['the updates cannot be read', () => { target = new MetadataScopeError('evidence_unavailable'); }, 'unknown', /updates on the target completely/],
        ['an update is there twice', () => { source = [update('u1', 'x'), { ...update('u1', 'x'), sys_id: 'z' }]; }, 'unknown', /u1 twice/], ['a payload is hidden', () => { target = [{ ...update('u1', 'x'), payload: '' }]; }, 'unknown', /may not read it/]
    ])('when %s', async (_name, arrange, status, reason) => {
        arrange();
        const result = await one();
        expect(result.status).toBe(status);
        if (reason) expect(result.reason).toMatch(reason);
        else expect(result).not.toHaveProperty('reason');
    });
    it('refuses an unknown set and bad options, and passes a policy refusal on', async () => {
        await expect(comparison.compare({ sets: [OTHER] })).rejects.toThrow(/no update set b{32}/);
        rows.mockClear();
        for (const bad of [{ sets: [] }, { sets: ['x'] }, { sets: [SET], since: '7d' }, { since: 'x' }]) await expect(comparison.compare(bad)).rejects.toThrow();
        expect(rows).not.toHaveBeenCalled();
        target = refusalFor('write', 'test');
        expect(isPolicyRefusal(await one().catch((e: unknown) => e))).toBe(true);
    });
});
