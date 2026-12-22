import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowExecutionReporter } from '../../../../src/sn/flow/FlowExecutionReport';
import { FlowPublisher } from '../../../../src/sn/flow/FlowPublisher';
import { FlowRemover } from '../../../../src/sn/flow/FlowRemover';
import { FlowWhy } from '../../../../src/sn/flow/FlowWhy';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import type { UpdateSetSummary, WorkingSet } from '../../../../src/sn/updateset/WorkingSetModels';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';
import { connect, preflight, type LiveContext } from './authoring/guard';
import { CreatedRegistry, runAll, runMarker } from './authoring/markers';

/*
 * Flow authoring live suite (NSE-144), phase 5: explain why a flow did or did not run (NSE-138) and report a run
 * (NSE-139). Both are read-only; the suite creates and publishes one flow and three incidents to explain.
 *
 * Opt-in only:  SN_CRED_STORE=file FLOW_AUTHORING_LIVE=1 SN_INSTANCE_ALIAS=dev528548 \
 *               npm run test:integration -- test/integration/sn/flow/FlowDiagnose_IT.test.ts
 */
const MINUTE = 60_000;
const UPDATE_RECORD = 'baf174c8c3c232002841b63b12d3aee4';
const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`[FlowDiagnose_IT] skipped: ${decision.reason}`);
const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

(decision.run ? describe : describe.skip)(`why and run report (${SN_INSTANCE_ALIAS}, live)`, () => {
    const marker = runMarker();
    const registry = new CreatedRegistry();
    let live: LiveContext;
    let sets: WorkingSetManager;
    let previous: WorkingSet | undefined;
    let runSet: UpdateSetSummary | undefined;
    let flowSysId = '';
    const incidents: Record<string, string> = {};
    let contextSysId = '';
    const rows = (table: string, query: string, fields = 'sys_id'): Promise<Array<Record<string, string>>> =>
        live.reader.rows(table, query, fields) as Promise<Array<Record<string, string>>>;
    const insert = async (label: string, shortDescription: string): Promise<string> => {
        const response = await new TableAPIRequest(live.instance).post<{ result: { sys_id: string } }>('incident', {}, { short_description: shortDescription });
        const sysId = (response.bodyObject ?? response.data).result.sys_id;
        registry.add('incident', sysId, label);
        incidents[label] = sysId;
        return sysId;
    };

    beforeAll(async () => {
        live = await connect(SN_INSTANCE_ALIAS);
        sets = new WorkingSetManager(live.instance);
        previous = await sets.getWorkingSet();
        runSet = await sets.createUpdateSet({ application: 'global', name: `nex-it flow ${marker} (test only, do not promote)`,
            description: 'NSE-144 flow authoring live suite. Test only, do not promote.' });
        await sets.useUpdateSet(runSet.sysId);
        const created = await new FlowAuthoringManager(live.instance).createFlowFromManifest({
            name: `${marker} why`, description: `NSE-144 live suite (test only, do not promote). ${marker}`, scope: 'global',
            trigger: { type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${marker}` },
            actions: [{ order: 1, type: UPDATE_RECORD, inputs: { record: '{{Created_1.current}}', table_name: 'incident', values: { description: 'flow ran' } } }] });
        if (created.flowSysId) registry.add('sys_hub_flow', created.flowSysId, 'flow');
        if (!created.success) throw new Error(`create failed: ${created.errorMessage}`);
        flowSysId = created.flowSysId!;
        await insert('before publish', `${marker} before publish`);
        await new FlowPublisher(live.instance).publish({ flowSysId, verifyCapture: false });
        for (const snapshot of await rows('sys_hub_flow_snapshot', `parent_flow=${flowSysId}`)) registry.add('sys_hub_flow_snapshot', snapshot.sys_id, 'snapshot');
        const matching = await insert('matching', `${marker} matching`);
        await insert('not matching', `other ${marker}`);
        for (let attempt = 1; attempt <= 30 && !contextSysId; attempt++) {
            const contexts = await rows('sys_flow_context', `flow=${flowSysId}^source_record=${matching}`, 'sys_id,state');
            for (const context of contexts) registry.add('sys_flow_context', context.sys_id, 'context');
            const done = contexts.find(context => context.state === 'COMPLETE');
            if (done) contextSysId = done.sys_id; else await pause(2000);
        }
        if (!contextSysId) throw new Error('the matching incident did not run the flow');
    }, 5 * MINUTE);

    afterAll(async () => {
        if (!live) return;
        const remover = new FlowRemover(live.instance);
        const table = new TableAPIRequest(live.instance);
        const request = SessionManager.getInstance().getRequest(live.instance);
        await runAll([
            ...registry.inDeleteOrder().map(entry => async () => {
                if (!(await rows(entry.table, `sys_id=${entry.sysId}`)).length) return;
                if (entry.table === 'sys_hub_flow') await remover.delete({ flowSysId: entry.sysId, allowActive: true });
                else await table.delete(entry.table, entry.sysId);
            }),
            async () => {
                if (!runSet || (await sets.getUpdateSet(runSet.sysId)).state !== 'in progress') return;
                await sets.useUpdateSet(runSet.sysId);
                await request.put({ path: `/api/now/table/sys_update_set/${runSet.sysId}`, method: 'PUT', query: null, body: null,
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, json: { state: 'ignore' } });
            },
            async () => { if (previous) await sets.restoreWorkingSet(previous); },
        ]);
        expect(await rows('sys_hub_flow', `nameSTARTSWITH${marker}`)).toEqual([]);
        expect(await rows('incident', `short_descriptionLIKE${marker}`)).toEqual([]);
    }, 5 * MINUTE);

    it('a matching incident that ran: eligible now, condition matched, one completed execution', async () => {
        const why = await new FlowWhy(live.instance).explain({ flow: flowSysId, recordTable: 'incident', record: incidents['matching'] });
        expect(why.verdict).toBe('eligible_now');
        expect(why.condition).toMatchObject({ tested: true, matched: true });
        expect(why.executions.count).toBeGreaterThanOrEqual(1);
        expect(why.executions.latest[0]?.state).toBe('COMPLETE');
    }, 2 * MINUTE);

    it('a non-matching incident: would not run, the condition is the reason, no execution', async () => {
        const why = await new FlowWhy(live.instance).explain({ flow: flowSysId, recordTable: 'incident', record: incidents['not matching'] });
        expect(why.verdict).toBe('would_not_run');
        expect(why.reasons.join(' ')).toContain('trigger condition did not match');
        expect(why.executions.count).toBe(0);
    }, 2 * MINUTE);

    it('a matching incident created before publishing: eligible now, but no execution', async () => {
        const why = await new FlowWhy(live.instance).explain({ flow: flowSysId, recordTable: 'incident', record: incidents['before publish'] });
        expect(why.verdict).toBe('eligible_now');
        expect(why.executions.count).toBe(0);
        const list = await new FlowExecutionReporter(live.instance).listFlowExecutions({ sourceRecord: incidents['before publish'] });
        expect(list.executions).toEqual([]);
    }, 2 * MINUTE);

    it('reports the run: complete, latest snapshot, no failed step', async () => {
        const report = await new FlowExecutionReporter(live.instance).getFlowExecutionReport(contextSysId);
        console.warn(`[FlowDiagnose_IT] report: ${JSON.stringify({ execution: report.execution?.state, version: report.version, stepData: report.stepData, log: report.log && { count: report.log.count, readable: report.log.readable } })}`);
        expect(report.success).toBe(true);
        expect(report.execution?.state).toBe('COMPLETE');
        expect(report.execution?.sourceRecord).toBe(incidents['matching']);
        expect(report.version?.isLatest).toBe(true);
        expect(report.failedSteps).toEqual([]);
        const list = await new FlowExecutionReporter(live.instance).listFlowExecutions({ flowSysId });
        expect(list.executions.map(execution => execution.sysId)).toContain(contextSysId);
    }, 2 * MINUTE);
});
