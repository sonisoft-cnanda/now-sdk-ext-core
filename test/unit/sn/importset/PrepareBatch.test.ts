import { describe, expect, it, jest } from '@jest/globals';
import { prepareBatch } from '../../../../src/sn/importset/internal/PrepareBatch';

describe('internal import batch preparation', () => {
    it('snapshots before metadata lookup; preserves omitted keys, whitespace, zero and false', async () => {
        const input = [{ Code: ' 001 ', Active: false }, { Code: 0, Active: null }, { Code: 1.5 }];
        const check = jest.fn(async (columns: string[]) => {
            expect(columns).toEqual(['Code', 'Active']);
            input[0].Code = 'changed';
            input.pop();
            return { maps: [], mapping: { Code: 'u_code', Active: 'u_active' } };
        });
        const { payloads } = await prepareBatch(input, 3, check);
        expect(payloads).toEqual([{ u_code: ' 001 ', u_active: 'false' }, { u_code: '0', u_active: '' }, { u_code: '1.5' }]);
        expect(Object.isFrozen(payloads)).toBe(true);
        expect(payloads.every(Object.isFrozen)).toBe(true);
        expect(check).toHaveBeenCalledTimes(1);
    });
    it('rejects sparse batches, accessor slots and a late invalid row before metadata', async () => {
        const check = jest.fn<any>();
        const getter = jest.fn();
        const accessor = Object.defineProperty([], '0', { get: getter });
        for (const rows of [Array(2), accessor, [{ Code: 'valid' }, { Code: { nested: true } }]]) {
            await expect(prepareBatch(rows, 2, check)).rejects.toThrow();
        }
        expect(check).not.toHaveBeenCalled();
        expect(getter).not.toHaveBeenCalled();
    });
    it('never overwrites a field or materializes a missing resolution', async () => {
        for (const mapping of [{ A: 'u_code' }, { A: 'u_code', B: 'u_code' }]) {
            await expect(prepareBatch([{ A: 1, B: 2 }], 1, async () => ({ mapping, maps: [] }))).rejects.toThrow('mapping');
        }
    });
});
