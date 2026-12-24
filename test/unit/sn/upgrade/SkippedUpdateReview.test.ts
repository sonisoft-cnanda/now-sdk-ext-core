import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { SkippedUpdateReview, isSkippedUpdateError } from '../../../../src/sn/upgrade/SkippedUpdateReview';
import type { SkippedReview, SkippedUpdateError } from '../../../../src/sn/upgrade/SkippedUpdateReview';
import { RecordRevertError } from '../../../../src/exception/RecordRevertError';
import { RecordVersionManager } from '../../../../src/sn/updateset/RecordVersionManager';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { isPolicyRefusal, refusalFor } from '../../../../src/policy/PolicyRefusal';

const FINDING = 'a'.repeat(32), RECORD = 'b'.repeat(32);
type Row = Record<string, string>;
let log: Row[], metadata: Row[];
let get: jest.SpiedFunction<TableAPIRequest['get']>, patch: jest.SpiedFunction<TableAPIRequest['patch']>;
let plan: jest.SpiedFunction<RecordVersionManager['planRevert']>, apply: jest.SpiedFunction<RecordVersionManager['applyRevert']>;
let review: SkippedUpdateReview;
const row = (extra: Row = {}): Row => ({ sys_id: FINDING, file_name: `sys_script_${RECORD}`, target_name: 'My rule', type: 'Business Rule', disposition: '4', resolution_status: 'not_reviewed', upgrade_history: 'u', changed: 'true', sys_mod_count: '1', ...extra });
const failed = async (promise: Promise<unknown>): Promise<SkippedUpdateError> => {
    const error = await promise.then(() => undefined, (e: unknown) => e);
    expect(isSkippedUpdateError(error)).toBe(true);
    return error as SkippedUpdateError;
};

beforeEach(() => {
    log = [row()];
    metadata = [{ sys_id: RECORD, sys_class_name: 'sys_script', sys_update_name: `sys_script_${RECORD}` }];
    get = jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string) => Promise.resolve({ status: 200, bodyObject: { result: table === 'sys_metadata' ? metadata
        : log.map(entry => Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, { value, display_value: value }]))) } })) as never);
    patch = jest.spyOn(TableAPIRequest.prototype, 'patch').mockImplementation(((_table: string, _id: string, body: Row) => { Object.assign(log[0], body); return Promise.resolve({ status: 200 }); }) as never);
    plan = jest.spyOn(RecordVersionManager.prototype, 'planRevert').mockResolvedValue({ changedFields: ['script'] } as never);
    apply = jest.spyOn(RecordVersionManager.prototype, 'applyRevert').mockResolvedValue({ reverted: true } as never);
    review = new SkippedUpdateReview(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());
const query = (): string => (get.mock.calls[0][1] as Row)['sysparm_query'];

describe('list', () => {
    it('asks for open findings, and by default only for those that differ', async () => {
        expect(await review.list({ limit: 1 })).toMatchObject({ hasMore: false, findings: [{ sysId: FINDING, disposition: '4', changed: true, modCount: '1' }] });
        expect(query()).toBe('dispositionIN4,104,9,10,11^resolution_statusIN,not_reviewed^changed=true^ORDERBYDESCsys_created_on^ORDERBYsys_id');
        get.mockClear();
        await review.list({ includeUnchanged: true });
        expect(query()).not.toContain('changed=true');
    });
    it.each([[{ resolution_status: 'reviewed_retained' }], [{ disposition: '2' }], [{ changed: 'false' }]])('refuses an answer that ignored the query, %j', async extra => {
        log = [row(extra)];
        await expect(review.list()).rejects.toThrow(/not asked for/);
    });
});

describe('review', () => {
    it('plans a revert to the installed version', async () => {
        expect(await review.review(FINDING)).toMatchObject({ record: { table: 'sys_script', sysId: RECORD }, revert: { changedFields: ['script'] } });
        expect(plan).toHaveBeenCalledWith('sys_script', RECORD);
        expect(patch).not.toHaveBeenCalled();
    });
    it('says why there is nothing to revert', async () => {
        plan.mockRejectedValue(new RecordRevertError('no_base', 'No base.'));
        expect(await review.review(FINDING)).toMatchObject({ revert: null, problem: expect.stringContaining('No base.') });
        metadata = [];
        expect(await review.review(FINDING)).toMatchObject({ record: null, revert: null, problem: expect.stringContaining('not on the instance') });
        plan.mockRejectedValue(new Error('502'));
        metadata = [{ sys_id: RECORD, sys_class_name: 'sys_script', sys_update_name: `sys_script_${RECORD}` }];
        await expect(review.review(FINDING)).rejects.toThrow('502');
    });
    it('refuses what was not skipped, a missing finding and a bad id', async () => {
        log = [row({ disposition: '2' })];
        expect((await failed(review.review(FINDING))).reason).toBe('not_found');
        log = [];
        expect((await failed(review.review(FINDING))).reason).toBe('not_found');
        await expect(review.review('x')).rejects.toThrow(/sys_id/);
    });
});

describe('deciding', () => {
    let seen: SkippedReview;
    beforeEach(async () => { seen = await review.review(FINDING); });
    it('retains: marks the finding, reads it back, and reverts nothing', async () => {
        expect(await review.retain(seen)).toMatchObject({ decision: 'retain', finding: { resolution: 'reviewed_retained', disposition: '4' } });
        expect(patch).toHaveBeenCalledWith('sys_upgrade_history_log', FINDING, { resolution_status: 'reviewed_retained' }, true);
        expect(apply).not.toHaveBeenCalled();
    });
    it('reverts the planned revert first, then marks the finding', async () => {
        const order: string[] = [];
        apply.mockImplementation((async () => { order.push('revert'); return { reverted: true }; }) as never);
        patch.mockImplementation(((_table: string, _id: string, body: Row) => { order.push('mark'); Object.assign(log[0], body); return Promise.resolve({ status: 200 }); }) as never);
        expect(await review.revert(seen, { timeoutMs: 5000 })).toMatchObject({ decision: 'revert', reverted: { reverted: true }, finding: { disposition: '5', resolution: 'reviewed_reverted' } });
        expect(order).toEqual(['revert', 'mark']);
        expect(apply).toHaveBeenCalledWith(seen.revert, { timeoutMs: 5000 });
    });
    it.each<[string, Row, string]>([['reviewed meanwhile', { resolution_status: 'reviewed' }, 'already_reviewed'], ['changed meanwhile', { sys_mod_count: '2' }, 'changed_since_review']])('writes nothing when it was %s', async (_name, extra, reason) => {
        log = [row(extra)];
        expect((await failed(review.retain(seen))).reason).toBe(reason);
        expect((await failed(review.revert(seen))).reason).toBe(reason);
        expect([patch.mock.calls.length, apply.mock.calls.length]).toEqual([0, 0]);
    });
    it('does not revert without a plan or a finding that was not simply skipped', async () => {
        expect((await failed(review.revert({ ...seen, revert: null, problem: 'No base.' }))).message).toContain('No base.');
        expect((await failed(review.revert({ ...seen, finding: { ...seen.finding, disposition: '10', dispositionLabel: 'Manual' } }))).reason).toBe('not_revertable');
        expect(apply).not.toHaveBeenCalled();
    });
    it('a failed revert leaves the finding alone', async () => {
        apply.mockRejectedValue(new RecordRevertError('outcome_unknown', 'It ran.'));
        await expect(review.revert(seen)).rejects.toMatchObject({ reason: 'outcome_unknown' });
        expect(patch).not.toHaveBeenCalled();
    });
    it('a decision that does not read back is unknown; after a revert it says that the file was reverted', async () => {
        patch.mockRejectedValue(new Error('403'));
        expect((await failed(review.retain(seen))).reason).toBe('outcome_unknown');
        const error = await failed(review.revert(seen));
        expect(error.reason).toBe('reverted_not_marked');
        expect(error.message).toMatch(/was reverted, but its finding .* is not marked/);
        patch.mockRejectedValue(refusalFor('write', 'test'));
        expect(isPolicyRefusal(await review.retain(seen).catch((e: unknown) => e))).toBe(true);
    });
});
