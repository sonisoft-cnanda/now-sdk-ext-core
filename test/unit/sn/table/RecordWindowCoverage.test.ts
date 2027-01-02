import { pageOf, recordWindowCoverage } from '../../../../src/sn/table/RecordPages';

describe('recordWindowCoverage', () => {
    it.each([
        [2, 0, 10, 3, 3], [0, 0, 20, 54, 20], [8, 10, 10, 36, 10], [2, 30, 10, 33, 3],
        [10, 10, 10, 30, 10], [3, 30, 10, 33, 3], [0, 0, 10, 0, 0], [0, 5, 10, 2, 0],
        [1, Number.MAX_SAFE_INTEGER - 2, 10, Number.MAX_SAFE_INTEGER, 2],
    ])('compares %i returned at offset %i, limit %i, total %i', (count, offset, limit, total, expected) => {
        const page = Object.freeze(pageOf(count, offset, limit, total));
        expect(recordWindowCoverage(page)).toEqual({
            state: count === expected ? 'matched' : 'partial', expectedInWindow: expected,
            returned: count, unreturned: expected - count,
        });
    });

    it('does not carry totals forward, advance by returned rows or reinterpret more', () => {
        const page = pageOf(1, 0, 10, 12);
        expect(recordWindowCoverage(page).state).toBe('partial');
        expect(page).toEqual({ count: 1, offset: 0, limit: 10, total: 12, more: true, nextOffset: 10 });
        expect(recordWindowCoverage(pageOf(1, 10, 10, 11)).state).toBe('matched');
        expect(recordWindowCoverage(pageOf(1, 10, 10))).toEqual({ state: 'unknown' });
    });

    it.each([[1, 0, 0, 2], [2, 0, 1, 3], [1, 10, 10, 9], [-1, 0, 10, 3], [1, -1, 1, 2],
        [0, 0, 1, -1], [0, 0, 1, NaN], [0, 0, 1.5, 3], [0, 0, 1, 2 ** 53]])(
        'withholds inconsistent counts %i/%i/%i/%i', (count, offset, limit, total) => {
            expect(recordWindowCoverage(pageOf(count, offset, limit, total))).toEqual({ state: 'unknown' });
        });
});
