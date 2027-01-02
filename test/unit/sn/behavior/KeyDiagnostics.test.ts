import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import type { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { inspectKeys } from '../../../../src/sn/behavior/internal/KeyDiagnostics';
import { suggestionTiers } from '../../../../src/sn/behavior/internal/FieldSuggestions';
import { id, type Row } from '../table/fixtures/fakeTableApi';

const page = (result: Row[], total?: number) => ({ status: 200, bodyObject: { result }, headers: { 'x-total-count': total } } as any);
const incident = { sys_id: id(101), name: 'incident', super_class: { value: id(102), display_value: 'ignored' } };
const task = { sys_id: id(102), name: 'task', super_class: '' };
const col = (n: number, element: string, extra: Row = {}) => ({ sys_id: id(n), name: 'task', active: true, element, internal_type: 'string', ...extra });
const sentinel = col(1, 'sys_id');
const mock = () => jest.spyOn(TableAPIRequest.prototype, 'get');
const hierarchy = () => mock().mockResolvedValueOnce(page([incident])).mockResolvedValueOnce(page([task]));
const inspect = (...fields: string[]) => inspectKeys({} as ServiceNowInstance, 'incident', fields);
afterEach(() => { jest.restoreAllMocks(); });

describe('internal key diagnostics', () => {
    it('uses a single counted projection after a verified walk, without collapsing inactive shadows', async () => {
        const get = hierarchy().mockResolvedValueOnce(page([sentinel, col(2, 'state', { name: 'incident', active: { value: '0' } }),
            col(3, 'state', { active: { value: '1' } }), col(4, 'old', { active: false })], 4));
        const result = await inspect('state', 'old', 'statee');
        expect(result.scope.tables).toEqual(['incident', 'task']);
        expect(result.inventory).toMatchObject({ coverage: 'complete', seen: 4 });
        expect(result.eligibleNames).toBe(2);
        expect(result.decisions).toMatchObject([
            { membership: 'present', observations: [{ row: 'r2', owner: 'incident', active: false }, { row: 'r3', owner: 'task', active: true }] },
            { membership: 'absent-in-scope', observations: [{ active: false }] },
            { membership: 'absent-in-scope', suggestions: { names: ['state'], uniqueness: 'unique' } }
        ]);
        expect(get).toHaveBeenCalledTimes(3);
        expect(get.mock.calls[1][1]).toMatchObject({ sysparm_query: `sys_id=${task.sys_id}` });
        expect(get.mock.calls[2]).toEqual(['sys_dictionary', expect.objectContaining({
            sysparm_query: 'nameINincident,task^elementISNOTEMPTY^ORDERBYsys_id', sysparm_fields: 'sys_id,name,element,internal_type,active'
        }), true]);
        expect(get.mock.calls[2][1]).not.toHaveProperty('sysparm_no_count');
    });

    it('advances past an ACL-short window but never certifies absence or uniqueness from it', async () => {
        const get = hierarchy().mockResolvedValueOnce(page([sentinel], 501)).mockResolvedValueOnce(page([col(501, 'state')], 501));
        const result = await inspect('state', 'statee');
        expect(get.mock.calls[3][1]).toMatchObject({ sysparm_offset: 500 });
        expect(result.inventory.gaps).toEqual(['unreturned']);
        expect(result.decisions).toMatchObject([{ membership: 'present' }, { membership: 'unknown', suggestions: { names: ['state'], uniqueness: 'unknown' } }]);
    });

    it.each([undefined, null, '', 'perhaps', { display_value: 'True' }])('does not default activity %j to true', async active => {
        hierarchy().mockResolvedValueOnce(page([sentinel, col(2, 'state', { active })], 2));
        const result = await inspect('state', 'other', 'sys_id');
        expect(result.gaps).toContain('unknown-activity');
        expect(result.decisions).toMatchObject([{ membership: 'unknown', observations: [{ active: 'unknown' }] }, { membership: 'unknown' }, { membership: 'present' }]);
    });

    it('keeps legacy input order but ranks diagnostic ties across distinct names before capping', async () => {
        const names = ['abc_other', 'abcx_z', 'abcx_d', 'abcx_c', 'abcx_b', 'abcx_a'];
        expect(suggestionTiers('ABCX', names).flat().slice(0, 3)).toEqual(['abcx_z', 'abcx_d', 'abcx_c']);
        for (const order of [names, [...names].reverse()]) {
            hierarchy().mockResolvedValueOnce(page([sentinel, ...order.map((name, i) => col(i + 2, name)), col(8, 'abcx_a', { name: 'incident' })], 8));
            const result = await inspect('abcx');
            expect(result.decisions[0].suggestions).toEqual({ names: ['abcx_a', 'abcx_b', 'abcx_c'], matched: 6, bestCount: 5, uniqueness: 'tied' });
        }
    });

    it('does not pick a winner for conflicting definitions or suggest out-of-scope names', async () => {
        hierarchy().mockResolvedValueOnce(page([sentinel, col(2, 'state'), col(3, 'state', { active: false }), col(4, 'state_private', { name: 'other' })], 4));
        const result = await inspect('state');
        expect(result.gaps).toEqual(['conflict', 'invalid-definition']);
        expect(result.decisions[0]).toMatchObject({ membership: 'unknown', suggestions: { names: [], uniqueness: 'unknown' } });
        expect(JSON.stringify(result)).not.toContain('state_private');
    });

    it('withholds negatives for missing counts, missing sentinel, inconsistent IDs and capped scans', async () => {
        hierarchy().mockResolvedValueOnce(page([sentinel]));
        expect((await inspect('miss')).decisions[0].membership).toBe('unknown');
        hierarchy().mockResolvedValueOnce(page([], 0));
        expect(await inspect('miss')).toMatchObject({ gaps: ['missing-sentinel'], decisions: [{ membership: 'unknown' }] });
        hierarchy().mockResolvedValueOnce(page([sentinel, sentinel], 2));
        expect((await inspect('sys_id')).decisions[0].membership).toBe('unknown');
        const get = hierarchy().mockResolvedValue(page([], 20001));
        const result = await inspect('miss');
        expect(result.inventory).toMatchObject({ stop: 'limit', pages: 40 });
        expect(result.decisions[0].membership).toBe('unknown');
        expect(get.mock.calls.at(-1)[1]).toMatchObject({ sysparm_offset: 19500 });
    });

    it.each([[], [{ ...task, sys_id: id(103) }], [{ ...task, super_class: undefined }], [{ ...task, super_class: { value: null } }]]
        .map(parent => ({ parent })))('rejects missing or unverified parents before scanning: %j', async ({ parent }) => {
        const get = mock().mockResolvedValueOnce(page([incident])).mockResolvedValueOnce(page(parent));
        await expect(inspect('state')).rejects.toMatchObject({ name: 'TableReadError' });
        expect(get).toHaveBeenCalledTimes(2);
    });

    it('rejects unsafe scope without dispatch, skips empty requests and projects names only', async () => {
        const get = mock();
        await expect(inspectKeys({} as ServiceNowInstance, 'incident^OR', ['state'])).rejects.toThrow();
        const unsafe = ['constructor', 'prototype', '__proto__', 'toString', 'x\ncanary', 'a'.repeat(32), 'b'.repeat(81), 'script.canary'];
        expect((await inspect(...unsafe)).omitted.unsafe).toBe(unsafe.length);
        expect(get).not.toHaveBeenCalled();
        hierarchy().mockResolvedValueOnce(page([sentinel, col(2, 'state', { internal_type: 'canary', hint: 'private' }), col(3, 'unrequested')], 3));
        const payload = Object.create({ inherited: 'canary' });
        Object.defineProperty(payload, 'state', { enumerable: true, get() { throw new Error('value accessed'); } });
        const result = await inspect(...Object.keys(payload), ...unsafe);
        expect(result.decisions.map(d => d.field)).toEqual(['state']);
        expect(JSON.stringify(result)).not.toMatch(/canary|private|unrequested|inherited|[a-f0-9]{32}/);
    });

    it('caps decisions and whole dependent groups by bytes', async () => {
        const names = Array.from({ length: 45 }, (_, i) => `field_${i}`);
        hierarchy().mockResolvedValueOnce(page([sentinel], 1));
        const small = await inspect(...names);
        expect(small.decisions).toHaveLength(32);
        expect(small.omitted.budget).toBe(13);
        const long = names.map(name => name.padEnd(80, 'a'));
        const inactive = long.map((name, i) => col(i + 47, name.slice(0, 79), { name: 'incident', active: false }));
        hierarchy().mockResolvedValueOnce(page([sentinel, ...long.map((name, i) => col(i + 2, name)), ...inactive], 91));
        const result = await inspect(...long.map(name => name.slice(0, 79)));
        expect(result.decisions.length).toBeLessThan(32);
        expect(result.decisions.length + result.omitted.budget).toBe(45);
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16384);
    });
});
