import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { DeletedRecordManager } from '../../../../src/sn/recovery/DeletedRecordManager';
import type { DeletedRecordAuditEntry } from '../../../../src/sn/recovery/DeletedRecordModels';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import type { MarkerScriptOptions } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import { RollbackWorkerClient } from '../../../../src/sn/rollback/internal/RollbackWorkerClient';
import { isRollbackOutcomeUnknownError } from '../../../../src/exception/RollbackOutcomeUnknownError';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { sinceClause } from '../../../../src/util/TimeWindow';

const ID = 'a'.repeat(32), AUDIT = 'b'.repeat(32), RECOVERY = 'c'.repeat(32), CONTEXT = 'd'.repeat(32), RUN = 'e'.repeat(32);
type Row = Record<string, string>;
type Query = Record<string, string | number>;
let tables: Record<string, Row[] | Error>;
let get: jest.SpiedFunction<TableAPIRequest['get']>;
let run: jest.SpiedFunction<MarkerScriptRunner['run']>, start: jest.SpiedFunction<RollbackWorkerClient['start']>, count: jest.SpiedFunction<RollbackWorkerClient['countOperations']>;
let admin: jest.SpiedFunction<RollbackWorkerClient['requireAdmin']>;
let manager: DeletedRecordManager;
const deletion = (extra: Row = {}): Row => ({ sys_id: AUDIT, tablename: 'incident', documentkey: ID, display_value: 'INC1', delete_recovery: '', sys_created_by: 'admin', sys_created_on: '2026-12-24 10:00:00',
  payload: '<incident><sys_scope display_value="Global">global</sys_scope><secret>hunter2</secret></incident>', ...extra });
const entry: DeletedRecordAuditEntry = { sysId: AUDIT, table: 'incident', documentKey: ID, displayValue: 'INC1', deletedOn: '2026-12-24 10:00:00', deletedBy: 'admin', deleteRecoverySysId: RECOVERY, scope: 'global' };
const queries = (table: string): Query[] => get.mock.calls.filter(([name]) => name === table).map(([, query]) => query as Query);
const answers = (status: string, envelope?: object, raw: object = {}) => run.mockImplementation((async () => {
    if ((envelope as { dispatched?: boolean } | undefined)?.dispatched !== false) tables['incident'] = tables['restored'] as Row[];
    return { status, envelope, executionId: RUN, raw: { platformError: null, ...raw } };
}) as never);

beforeEach(() => {
    tables = {
        sys_audit_delete: [deletion()], incident: [], restored: [{ sys_id: ID }],
        sys_delete_recovery: [{ sys_id: RECOVERY, state: 'finished', rollback_context: CONTEXT }], sys_rollback_context: [{ sys_id: CONTEXT, number: 'BAK1', state: 'recorded' }]
    };
    get = jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((name: string) => {
        const rows = tables[name];
        return rows instanceof Error ? Promise.reject(rows) : Promise.resolve({ status: 200, bodyObject: { result: rows ?? [] } });
    }) as never);
    run = jest.spyOn(MarkerScriptRunner.prototype, 'run');
    answers('ok', { dispatched: true });
    admin = jest.spyOn(RollbackWorkerClient.prototype, 'requireAdmin').mockResolvedValue();
    count = jest.spyOn(RollbackWorkerClient.prototype, 'countOperations').mockResolvedValue([{ table: 'incident', operation: 'delete', count: 1 }, { table: 'incident_task', operation: 'update', count: 2 }]);
    start = jest.spyOn(RollbackWorkerClient.prototype, 'start').mockImplementation(() => { tables['incident'] = [{ sys_id: ID }]; count.mockResolvedValue([]); return Promise.resolve(RUN); });
    manager = new DeletedRecordManager(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());

describe('sinceClause', () => {
    it.each([['30m', 'sys_created_onRELATIVEGE@minute@ago@30'], ['2h', 'sys_created_onRELATIVEGE@hour@ago@2'], ['7d', 'sys_created_onRELATIVEGE@dayofweek@ago@7'],
        ['2026-05-01', 'sys_created_on>=2026-05-01'], ['2026-05-01T10:00:00Z', 'sys_created_on>=2026-05-01 10:00:00']])('%s', (value, clause) => expect(sinceClause(value)).toBe(clause));
    it.each(['', '7w', '0d', '2026-25-11', '2026-02-30', '2026-05-01 25:00:00', '1d^ORactive=true'])('refuses %j', value => expect(() => sinceClause(value)).toThrow(/time window/));
});

describe('listDeleted', () => {
    it('builds the query in order, asks for one more, and reports back and recovery', async () => {
        tables['sys_audit_delete'] = [deletion({ delete_recovery: RECOVERY }), deletion({ sys_id: RUN, documentkey: CONTEXT }), deletion({ sys_id: CONTEXT })];
        tables['incident'] = [{ sys_id: CONTEXT }];
        const result = await manager.listDeleted({ table: 'incident', deletedBy: 'abel.tuter', since: '7d', query: 'display_valueLIKEINC', limit: 2 });
        expect(result.query).toBe('tablename=incident^sys_created_by=abel.tuter^sys_created_onRELATIVEGE@dayofweek@ago@7^display_valueLIKEINC^ORDERBYDESCsys_created_on');
        expect(queries('sys_audit_delete')[0]).toMatchObject({ sysparm_limit: 3 });
        expect(result.hasMore).toBe(true);
        expect(result.records.map(record => record.back)).toEqual([false, true]);
        expect(result.records[0].deleteRecovery).toEqual({ sysId: RECOVERY, found: true, state: 'finished', rollbackContext: { sysId: CONTEXT, number: 'BAK1', state: 'recorded' }, recoverable: true });
        expect(result.records[1].deleteRecovery).toBeNull();
        expect(JSON.stringify(result)).not.toContain('hunter2');
    });
    it('an unreadable table is unknown, not deleted; a purged recovery is reported', async () => {
        tables['incident'] = new Error('Request failed with status 403');
        tables['sys_delete_recovery'] = [];
        tables['sys_audit_delete'] = [deletion({ delete_recovery: RECOVERY })];
        expect((await manager.listDeleted()).records[0]).toMatchObject({ back: null, backError: expect.stringContaining('403'), deleteRecovery: { found: false, recoverable: false } });
    });
    it.each([['recovered', 'recorded'], ['finished', 'rolled_back']])('recovery %s with context %s is not recoverable', async (state, context) => {
        tables['sys_audit_delete'] = [deletion({ delete_recovery: RECOVERY })];
        tables['sys_delete_recovery'] = [{ sys_id: RECOVERY, state, rollback_context: CONTEXT }];
        tables['sys_rollback_context'] = [{ sys_id: CONTEXT, number: 'B', state: context }];
        expect((await manager.listDeleted()).records[0].deleteRecovery?.recoverable).toBe(false);
    });
    it('an empty list says it proves nothing', async () => {
        tables['sys_audit_delete'] = [];
        expect((await manager.listDeleted()).visibility).toContain('does not prove');
    });
    it.each([{ limit: 0 }, { limit: 201 }, { table: 'a^b' }, { deletedBy: 'a^ORb' }, { deletedBy: 'javascript:gs.log(1)' }, { since: 'x' }])('refuses %j before any request', async options => {
        await expect(manager.listDeleted(options)).rejects.toThrow();
        expect(get).not.toHaveBeenCalled();
    });
});

describe('findDeleted', () => {
    it('returns the newest deletion without its payload', async () => {
        tables['sys_audit_delete'] = [deletion({ delete_recovery: RECOVERY })];
        expect(await manager.findDeleted('incident', ID)).toEqual(entry);
    });
    it('says the record exists before it looks for a deletion', async () => {
        tables['incident'] = [{ sys_id: ID }];
        tables['sys_audit_delete'] = [];
        await expect(manager.findDeleted('incident', ID)).rejects.toThrow(/already exists/);
    });
    it('refuses no entry, another record, and bad ids', async () => {
        tables['sys_audit_delete'] = [deletion({ documentkey: AUDIT })];
        await expect(manager.findDeleted('incident', ID)).rejects.toThrow(/another record/);
        tables['sys_audit_delete'] = [];
        await expect(manager.findDeleted('incident', ID)).rejects.toThrow(/own class/);
        get.mockClear();
        await expect(manager.findDeleted('incident', 'x')).rejects.toThrow(/sys_id/);
        await expect(manager.findDeleted('a^b', ID)).rejects.toThrow(/table name/);
        expect(get).not.toHaveBeenCalled();
    });
});

describe('undelete', () => {
    it('runs one guarded script and reports success only from the read-back', async () => {
        expect(await manager.undelete(entry)).toMatchObject({ restored: true, table: 'incident', sysId: ID, executionId: RUN });
        const sent: MarkerScriptOptions = run.mock.calls[0][0];
        expect(sent).toMatchObject({ declaredVerbs: ['write'], timeoutMs: 240000 });
        expect(() => new Function(sent.script)).not.toThrow();
        for (const guard of ["gs.hasRole('admin')", `record.get("${ID}")`, `entry.get("${AUDIT}")`]) expect(sent.script.indexOf(guard)).toBeLessThan(sent.script.indexOf('GlideAuditDelete'));
    });
    it('a refusal by the script changed nothing', async () => {
        answers('ok', { dispatched: false, refusal: 'the admin role is required' });
        await expect(manager.undelete(entry)).rejects.toThrow(/not restored: the admin role is required\. Nothing was changed/);
    });
    it('a record that is not there afterwards is a failure, or unknown without an answer', async () => {
        tables['restored'] = [];
        answers('ok', { dispatched: true, error: 'boom' });
        const error = await manager.undelete(entry).catch((e: unknown) => e);
        expect(isRollbackOutcomeUnknownError(error)).toBe(true);
        expect(error).toMatchObject({ checkTable: 'incident', checkSysId: ID, message: expect.stringMatching(/is not there after the restore ran \(boom\)/) });
        answers('no_marker', undefined, { platformError: 'Script execution error: x' });
        await expect(manager.undelete(entry)).rejects.toThrow(/no readable answer \(Script execution error/);
    });
    it('a record that is there is restored, whatever the script answered', async () => {
        answers('no_marker');
        expect((await manager.undelete(entry)).restored).toBe(true);
    });
    it('a failed read-back says to look first', async () => {
        run.mockImplementation((async () => { tables['incident'] = new Error('502'); return { status: 'ok', envelope: { dispatched: true }, raw: {} }; }) as never);
        const error = await manager.undelete(entry).catch((e: unknown) => e);
        expect(isRollbackOutcomeUnknownError(error)).toBe(true);
        expect((error as Error).message).toMatch(/could not be read back/);
    });
    it.each([{ table: "x'); gs.log('" }, { documentKey: 'x' }, { sysId: "'" }])('refuses a tampered entry %j before anything is sent', async extra => {
        await expect(manager.undelete({ ...entry, ...extra })).rejects.toThrow(/Nothing was changed/);
        expect(run).not.toHaveBeenCalled();
    });
});

describe('undelete with related records', () => {
    it('previews what is pending with the exact query', async () => {
        const plan = await manager.previewUndeleteWithRelated(entry);
        expect(plan).toMatchObject({ total: 3, deleteRecovery: { sysId: RECOVERY, state: 'finished' }, rollbackContext: { sysId: CONTEXT, number: 'BAK1', state: 'recorded' } });
        expect(count).toHaveBeenCalledWith(`context=${CONTEXT}^audit_delete=${AUDIT}^ORaudit_delete_pathLIKE${AUDIT}^recovered!=true^ORrecoveredISEMPTY`);
        expect(start).not.toHaveBeenCalled();
    });
    it.each<[string, () => DeletedRecordAuditEntry, RegExp]>([
        ['no recovery', () => ({ ...entry, deleteRecoverySysId: null }), /server-side script/],
        ['a purged recovery', () => { tables['sys_delete_recovery'] = []; return entry; }, /no longer be read/],
        ['a purged context', () => { tables['sys_rollback_context'] = []; return entry; }, /rollback context/],
        ['nothing pending', () => { count.mockResolvedValue([]); return entry; }, /left to restore/]
    ])('refuses %s', async (_name, arrange, message) => { await expect(manager.previewUndeleteWithRelated(arrange())).rejects.toThrow(message); });

    it('starts the worker once with the audit id, and needs the record and nothing pending', async () => {
        const plan = await manager.previewUndeleteWithRelated(entry);
        expect(await manager.undeleteWithRelated(plan)).toMatchObject({ restored: true, progressId: RUN });
        expect(start).toHaveBeenCalledTimes(1);
        expect(start.mock.calls[0].slice(0, 2)).toEqual([{ sysparm_ajax_processor_audit_delete_id: AUDIT }, { table: 'sys_delete_recovery', sysId: RECOVERY }]);
    });
    it('refuses a changed plan, a tampered id and a user without admin before it starts', async () => {
        const plan = await manager.previewUndeleteWithRelated(entry);
        await expect(manager.undeleteWithRelated({ ...plan, auditDeleteSysId: 'x' })).rejects.toThrow(/Nothing was changed/);
        await expect(manager.undeleteWithRelated({ ...plan, operations: [] })).rejects.toThrow(/differs from the plan/);
        admin.mockRejectedValue(new Error('A rollback needs the admin role. Nothing was changed.'));
        await expect(manager.undeleteWithRelated(plan)).rejects.toThrow(/admin role/);
        expect(start).not.toHaveBeenCalled();
    });
    it.each<[string, () => void, RegExp]>([
        ['the record is missing', () => { tables['incident'] = []; count.mockResolvedValue([]); }, /is not there/],
        ['something is left', () => { tables['incident'] = [{ sys_id: ID }]; }, /incident delete 1, incident_task update 2 left/],
        ['the check fails', () => { tables['incident'] = new Error('502'); }, /could not be checked/]
    ])('is an unknown outcome when %s', async (_name, after, message) => {
        const plan = await manager.previewUndeleteWithRelated(entry);
        start.mockImplementation(() => { after(); return Promise.resolve(RUN); });
        const error = await manager.undeleteWithRelated(plan).catch((e: unknown) => e);
        expect(isRollbackOutcomeUnknownError(error)).toBe(true);
        expect((error as Error).message).toMatch(message);
        expect(error).toMatchObject({ checkTable: 'sys_delete_recovery', checkSysId: RECOVERY, progressId: RUN });
    });
});
