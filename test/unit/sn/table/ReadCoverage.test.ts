import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { policyRefusal } from '../../../../src/policy/PolicyRefusal';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { observeCell } from '../../../../src/sn/internal/ReadCoverage';
import { TableReader } from '../../../../src/sn/table/internal/TableReader';
import { id, Row } from './fixtures/fakeTableApi';

const reader = () => new TableReader({} as ServiceNowInstance);
const scan = (r = reader(), max = 20) => r.observeInventory('sys_dictionary', 'name=task', ['active'], { pageSize: 2, max });
const row = (n: number) => ({ sys_id: id(n), active: false });
const page = (rows: Row[], total?: number) => ({ status: 200, bodyObject: { result: rows }, headers: { 'x-total-count': total } } as any);
const mock = () => jest.spyOn(TableAPIRequest.prototype, 'get');
afterEach(() => { jest.restoreAllMocks(); });

describe('stored cells before presentation defaults', () => {
    it('distinguishes omitted, inherited, null, clear, malformed, false and zero', () => {
        const cell = (value: unknown) => observeCell({ active: value }, 'active');
        expect(observeCell({}, 'active')).toEqual({ state: 'missing' });
        expect(observeCell(Object.create({ active: true }), 'active')).toEqual({ state: 'missing' });
        expect(cell(null)).toEqual({ state: 'null' });
        expect(cell({ value: '' })).toEqual({ state: 'empty' });
        expect(cell({ display_value: 'True' })).toEqual({ state: 'invalid' });
        for (const value of [false, 0, 'false', '0']) expect(cell({ value })).toEqual({ state: 'observed', value });
    });
});

describe('bounded diagnostic inventory', () => {
    it('reconciles stable distinct rows and scopes handles to returned objects', async () => {
        const get = mock().mockResolvedValueOnce(page([row(1), row(2)], 3)).mockResolvedValueOnce(page([row(3)], 3));
        const result = await scan();
        expect(result.report).toEqual({ coverage: 'complete', stop: 'count', pages: 2, total: 3, seen: 3, gaps: [], unavailableFields: [] });
        expect(result.rows.map(result.ref)).toEqual(['r1', 'r2', 'r3']);
        expect(result.ref(row(1))).toBeUndefined();
        expect(get).toHaveBeenCalledTimes(2);
        expect(get.mock.calls.map(call => call[2])).toEqual([true, true]);
        expect(get.mock.calls[1][1]).toMatchObject({ sysparm_offset: 2, sysparm_fields: 'sys_id,active', sysparm_query: 'name=task^ORDERBYsys_id' });
    });
    it('distinguishes a counted empty scan from an uncounted empty page', async () => {
        mock().mockResolvedValueOnce(page([], 0)).mockResolvedValueOnce(page([]));
        expect((await scan()).report).toMatchObject({ coverage: 'complete', total: 0, seen: 0 });
        expect((await scan()).report).toMatchObject({ coverage: 'partial', stop: 'short-page', gaps: ['count-unknown'] });
    });
    it('advances across ACL-short windows and does not retain source values in the report', async () => {
        const get = mock().mockResolvedValueOnce(page([], 3)).mockResolvedValueOnce(page([{ sys_id: id(3), hint: 'private-canary' }], 3));
        const { report } = await scan();
        expect(get.mock.calls[1][1]).toMatchObject({ sysparm_offset: 2 });
        expect(report).toEqual({ coverage: 'partial', stop: 'count', total: 3, pages: 2, seen: 1,
            gaps: ['field-unavailable', 'unreturned'], unavailableFields: ['active'] });
    });
    it('never upgrades missing counts on an earlier window', async () => {
        mock().mockResolvedValueOnce(page([row(1), row(2)])).mockResolvedValueOnce(page([row(3)], 3));
        const { report } = await scan();
        expect(report).toMatchObject({ coverage: 'partial', gaps: ['count-unknown'] });
        expect(report).not.toHaveProperty('total');
    });
    it.each([
        ['duplicate', [row(1)], 3], ['out-of-order', [row(0)], 3], ['identity-missing', [{}], 3],
        ['count-changed', [row(3)], 4], ['count-invalid', [row(3)], 2], ['window-invalid', [row(3), row(4), row(5)], 3]
    ] as const)('withholds inconsistent candidates: %s', async (gap, rows, count) => {
        const first = row(1);
        mock().mockResolvedValueOnce(page([first, row(2)], 3)).mockResolvedValueOnce(page([...rows], count));
        const result = await scan();
        expect(result.report).toMatchObject({ stop: 'inconsistent', coverage: 'partial', gaps: expect.arrayContaining([gap]) });
        expect(result.rows).toEqual([]);
        expect(result.ref(first)).toBeUndefined();
    });
    it('rejects invalid bounds before dispatch and never turns request errors into an empty result', async () => {
        const get = mock().mockResolvedValueOnce({ status: 401 } as any).mockRejectedValueOnce(new Error('ECONNRESET'));
        for (const max of [0, -1, 1.5, 20001]) await expect(scan(reader(), max)).rejects.toThrow(RangeError);
        expect(get).not.toHaveBeenCalled();
        await expect(scan()).rejects.toThrow(/401/);
        await expect(scan()).rejects.toThrow(/ECONNRESET/);
    });
    it('respects a shortened last window and does not probe beyond the cap', async () => {
        const get = mock().mockResolvedValueOnce(page([row(1), row(2)], 4)).mockResolvedValueOnce(page([row(3)], 4));
        expect((await scan(reader(), 3)).report).toMatchObject({ coverage: 'partial', stop: 'limit', gaps: ['limit'] });
        expect(get).toHaveBeenCalledTimes(2);
        expect(get.mock.calls[1][1]).toMatchObject({ sysparm_limit: 1 });
    });
    it('stops after 40 windows even when all counted rows are hidden', async () => {
        const get = mock().mockResolvedValue(page([], 100));
        expect((await scan(reader(), 100)).report).toMatchObject({ stop: 'limit', pages: 40, gaps: ['limit', 'unreturned'] });
        expect(get).toHaveBeenCalledTimes(40);
    });
    it('propagates a refusal and retries from zero without cached rows or shared references', async () => {
        const denied = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'flag' } as any);
        const r = reader();
        const get = mock().mockResolvedValueOnce(page([row(1), row(2)], 3)).mockRejectedValueOnce(denied)
            .mockResolvedValueOnce(page([row(5)], 1)).mockResolvedValueOnce(page([row(5)], 1));
        await expect(scan(r)).rejects.toBe(denied);
        const [a, b] = await Promise.all([scan(r), scan(r)]);
        expect(get.mock.calls.map(c => c[1].sysparm_offset)).toEqual([0, 2, 0, 0]);
        expect(a.report).toMatchObject({ coverage: 'complete', seen: 1 });
        expect(a.ref(a.rows[0])).toBe('r1');
        expect(a.ref(b.rows[0])).toBeUndefined();
    });
});
