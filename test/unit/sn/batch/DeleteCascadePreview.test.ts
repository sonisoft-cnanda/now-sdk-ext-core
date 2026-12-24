import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { DeleteCascadePreview } from '../../../../src/sn/batch/DeleteCascadePreview';
import { QueryBatchOperations } from '../../../../src/sn/batch/QueryBatchOperations';
import { AggregateQuery } from '../../../../src/sn/aggregate/AggregateQuery';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { ServiceNowRequest } from '../../../../src/comm/http/ServiceNowRequest';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { isPolicyRefusal, refusalFor } from '../../../../src/policy/PolicyRefusal';

const JOB = 'a'.repeat(32), BROKER = '2a397460ff603210755cffffffffffab';
type Row = Record<string, string>;
let tables: Record<string, Row[]>, output: { rows: unknown[]; messages: string[] };
let create: jest.SpiedFunction<TableAPIRequest['post']>, remove: jest.SpiedFunction<TableAPIRequest['delete']>, broker: jest.SpiedFunction<ServiceNowRequest['post']>;
let instance: ServiceNowInstance;
const run = (expectedCount = 2) => new DeleteCascadePreview(instance).preview({ table: 'incident', query: 'active=false', expectedCount });

beforeEach(() => {
    SessionManager.resetInstance();
    instance = new ServiceNowInstance({ alias: 'unit-test' });
    tables = { sys_ux_data_broker_transform: [{ sys_id: BROKER }], sys_dm_delete: [], sys_dm_delete_count: [{ table: 'incident', preview_record_count: '2' }, { table: 'task_sla', preview_record_count: '5' }], incident: [{ sys_id: JOB }, { sys_id: BROKER }] };
    output = { rows: [{}, {}], messages: ['lag'] };
    jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string) => Promise.resolve({ status: 200, bodyObject: { result: tables[table] } })) as never);
    create = jest.spyOn(TableAPIRequest.prototype, 'post').mockResolvedValue({ status: 201, bodyObject: { result: { sys_id: JOB, number: 'DM1' } } } as never);
    remove = jest.spyOn(TableAPIRequest.prototype, 'delete').mockResolvedValue({ status: 204 } as never);
    broker = jest.spyOn(ServiceNowRequest.prototype, 'post').mockImplementation((() => Promise.resolve({ status: 200, bodyObject: { result: [{ status: 200, errors: [], executionResult: { output } }] } })) as never);
});
afterEach(() => jest.restoreAllMocks());

describe('DeleteCascadePreview', () => {
    it('previews with a job that is removed again, and names the tables', async () => {
        expect(await run()).toEqual({ tables: [{ table: 'task_sla', count: 5 }, { table: 'incident', count: 2 }], cascaded: 5, moreLevels: false, messages: ['lag'], job: { sysId: JOB, number: 'DM1', status: 'deleted' } });
        expect(create.mock.calls[0][2]).toMatchObject({ table: 'incident', condition: 'active=false' });
        expect(broker.mock.calls[0][0]).toMatchObject({ path: '/api/now/uxf/databroker/exec', json: [{ definitionSysId: BROKER, inputValues: { ruleId: { type: 'JSON_LITERAL', value: JOB } } }] });
        expect(remove).toHaveBeenCalledWith('sys_dm_delete', JOB, true);
    });
    it('says when deeper levels were not counted', async () => {
        output.messages = ['more levels', 'lag'];
        expect((await run()).moreLevels).toBe(true);
    });
    it('creates nothing on an instance without the preview', async () => {
        tables['sys_ux_data_broker_transform'] = [];
        await expect(run()).rejects.toThrow(/No delete job was created/);
        expect(create).not.toHaveBeenCalled();
    });
    it.each<[string, () => void, RegExp]>([
        ['an empty preview', () => { output.rows = []; }, /empty preview/], ['counts that do not add up', () => { output.rows = [{}]; }, /read completely/],
        ['an unreadable count', () => { tables['sys_dm_delete_count'][1]['preview_record_count'] = ''; }, /read completely/],
        ['another match count', () => { tables['sys_dm_delete_count'][0]['preview_record_count'] = '3'; }, /counted 3 incident record\(s\) where 2 match/],
        ['a failed broker', () => { broker.mockRejectedValue(new Error('Request failed with status 500')); }, /status 500/]
    ])('%s is an error, and the job is still removed', async (_name, arrange, message) => {
        arrange();
        const error = await run().catch((e: unknown) => e as Error);
        expect((error as Error).message).toMatch(message);
        expect((error as Error).message).toContain('Its delete job was removed.');
        expect(remove).toHaveBeenCalledTimes(1);
    });
    it('names a job that was left behind, in the result and in an error', async () => {
        remove.mockRejectedValue(new Error('Request failed with status 403'));
        expect((await run()).job).toEqual({ sysId: JOB, number: 'DM1', status: 'left behind', problem: 'Request failed with status 403' });
        output.rows = [];
        await expect(run()).rejects.toThrow(/DM1 \(sys_dm_delete a{32}\) was left behind/);
        remove.mockResolvedValue({ status: 204 } as never);
        tables['sys_dm_delete'] = [{ sys_id: JOB }];
        await expect(run()).rejects.toThrow(/still there after the delete/);
    });
    it('passes a policy refusal of the preview on, after removing the job', async () => {
        broker.mockRejectedValue(refusalFor('write', 'test'));
        expect(isPolicyRefusal(await run().catch((e: unknown) => e))).toBe(true);
        expect(remove).toHaveBeenCalled();
    });
});

describe('queryDelete with previewCascade', () => {
    let count: jest.SpiedFunction<AggregateQuery['count']>;
    beforeEach(() => { count = jest.spyOn(AggregateQuery.prototype, 'count').mockResolvedValue(2); });
    const dryRun = (extra: object = {}) => new QueryBatchOperations(instance).queryDelete({ table: 'incident', query: 'active=false', ...extra });

    it('adds the cascade to a dry run, for all matches and not only the limit', async () => {
        const result = await dryRun({ previewCascade: true, limit: 1 });
        expect(count).toHaveBeenCalledWith({ table: 'incident', query: 'active=false' });
        expect(result).toMatchObject({ dryRun: true, success: true, cascade: { cascaded: 5 } });
    });
    it('a failed preview does not fail the dry run', async () => {
        output.rows = [];
        const result = await dryRun({ previewCascade: true });
        expect(result).toMatchObject({ success: true, matchCount: 2, cascadeError: expect.stringContaining('empty preview') });
        expect(result.cascade).toBeUndefined();
    });
    it('a refusal by policy is not hidden in the result', async () => {
        create.mockRejectedValue(refusalFor('write', 'test'));
        expect(isPolicyRefusal(await dryRun({ previewCascade: true }).catch((e: unknown) => e))).toBe(true);
    });
    it('does nothing more without the option or without a match', async () => {
        expect(await dryRun()).not.toHaveProperty('cascade');
        tables['incident'] = [];
        expect(await dryRun({ previewCascade: true })).not.toHaveProperty('cascade');
        expect(create).not.toHaveBeenCalled();
    });
});
