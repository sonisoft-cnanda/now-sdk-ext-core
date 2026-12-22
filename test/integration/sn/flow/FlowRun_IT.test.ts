import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { denyLayer, grantLayer, installPolicy, resetPolicyForTests } from '../../../../src/policy/Policy';
import { isPolicyRefusal } from '../../../../src/policy/PolicyRefusal';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowHealth } from '../../../../src/sn/flow/FlowHealth';
import { FlowPublisher } from '../../../../src/sn/flow/FlowPublisher';
import { FlowRecordTester } from '../../../../src/sn/flow/FlowRecordTester';
import { FlowRemover } from '../../../../src/sn/flow/FlowRemover';
import type { FlowManifest } from '../../../../src/sn/flow/authoring/FlowManifest';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import type { UpdateSetSummary, WorkingSet } from '../../../../src/sn/updateset/WorkingSetModels';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';
import { connect, preflight, type LiveContext } from './authoring/guard';
import { CreatedRegistry, runAll, runMarker } from './authoring/markers';

/*
 * Flow authoring live suite (NSE-144), phase 3: publish a flow made from a manifest and prove it runs.
 *
 * Creates a record-triggered flow on incident whose condition matches only this run's marker, checks its health
 * before and after publishing, then inserts a marked incident through the Table API and waits for the flow's
 * context to complete and for the change it makes on that incident. Also publishes a subflow, republishes the flow,
 * and proves that --deny-execute refuses a publish before anything is sent.
 *
 * Opt-in only:  SN_CRED_STORE=file FLOW_AUTHORING_LIVE=1 SN_INSTANCE_ALIAS=dev528548 \
 *               npm run test:integration -- test/integration/sn/flow/FlowRun_IT.test.ts
 */
const MINUTE = 60_000;
const UPDATE_RECORD = 'baf174c8c3c232002841b63b12d3aee4';
const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`[FlowRun_IT] skipped: ${decision.reason}`);
const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

(decision.run ? describe : describe.skip)(`publish and run a flow (${SN_INSTANCE_ALIAS}, live)`, () => {
    const marker = runMarker();
    const registry = new CreatedRegistry();
    let live: LiveContext;
    let manager: FlowAuthoringManager;
    let sets: WorkingSetManager;
    let previous: WorkingSet | undefined;
    let runSet: UpdateSetSummary | undefined;
    let flowSysId = '';
    const description = `NSE-144 live suite (test only, do not promote). ${marker}`;
    const rows = (table: string, query: string, fields = 'sys_id'): Promise<Array<Record<string, string>>> =>
        live.reader.rows(table, query, fields) as Promise<Array<Record<string, string>>>;
    const insertIncident = async (suffix: string): Promise<string> => {
        const response = await new TableAPIRequest(live.instance).post<{ result: { sys_id: string } }>('incident', {},
            { short_description: `${marker} ${suffix}`, description: 'before the flow' });
        const sysId = (response.bodyObject ?? response.data).result.sys_id;
        registry.add('incident', sysId, `incident ${suffix}`);
        return sysId;
    };
    const waitForContext = async (incident: string): Promise<Record<string, string>> => {
        for (let attempt = 1; attempt <= 30; attempt++) {
            const contexts = await rows('sys_flow_context', `flow=${flowSysId}^source_record=${incident}`, 'sys_id,state,error_message');
            for (const context of contexts) registry.add('sys_flow_context', context.sys_id, 'context');
            const done = contexts.find(context => ['COMPLETE', 'ERROR', 'CANCELLED'].includes(String(context.state).toUpperCase()));
            if (done) return done;
            await pause(2000);
        }
        throw new Error(`no finished flow context for incident ${incident} after 60 s`);
    };
    const manifest = (comment: string): FlowManifest => ({
        name: `${marker} run`, description, scope: 'global',
        trigger: { type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${marker}` },
        actions: [
            { order: 1, type: 'Log', inputs: { log_level: 'info', log_message: `${marker} saw {{Created_1.current.number}}` } },
            { order: 2, type: UPDATE_RECORD, inputs: { record: '{{Created_1.current}}', table_name: 'incident', values: { description: comment } } },
        ],
    });

    beforeAll(async () => {
        live = await connect(SN_INSTANCE_ALIAS);
        manager = new FlowAuthoringManager(live.instance);
        sets = new WorkingSetManager(live.instance);
        previous = await sets.getWorkingSet();
        runSet = await sets.createUpdateSet({ application: 'global', name: `nex-it flow ${marker} (test only, do not promote)`,
            description: 'NSE-144 flow authoring live suite. Test only, do not promote.' });
        await sets.useUpdateSet(runSet.sysId);
    }, 2 * MINUTE);

    afterAll(async () => {
        resetPolicyForTests();
        if (!live) return;
        const remover = new FlowRemover(live.instance);
        const table = new TableAPIRequest(live.instance);
        const request = SessionManager.getInstance().getRequest(live.instance);
        await runAll([
            ...registry.inDeleteOrder().map(record => async () => {
                if (!(await rows(record.table, `sys_id=${record.sysId}`)).length) return;
                if (record.table === 'sys_hub_flow') await remover.delete({ flowSysId: record.sysId, allowActive: true });
                else await table.delete(record.table, record.sysId);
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
        expect(await rows('sys_hub_flow_snapshot', `nameSTARTSWITH${marker}`)).toEqual([]);
        expect(await rows('incident', `short_descriptionSTARTSWITH${marker}`)).toEqual([]);
    }, 5 * MINUTE);

    it('creates the flow, which is not yet runnable', async () => {
        const result = await manager.createFlowFromManifest(manifest(`flow ran ${marker}`));
        if (result.flowSysId) registry.add('sys_hub_flow', result.flowSysId, 'run flow');
        expect(result.success).toBe(true);
        flowSysId = result.flowSysId!;
        const status = await new FlowHealth(live.instance).getStatus(flowSysId);
        expect(status.ok).toBe(false);
        expect(status.checks.find(check => check.name === 'Published')?.ok).toBe(false);
        const trigger = await new FlowHealth(live.instance).getStoredTrigger(flowSysId);
        expect(trigger?.table).toBe('incident');
    }, 3 * MINUTE);

    it('test-runs the draft against a record (full payload shape) and the flow changes that record', async () => {
        const incident = await insertIncident('test full');
        const outcome = await new FlowRecordTester(live.instance).testFlowWithRecord({ flowId: flowSysId, recordSysId: incident, wait: true, payloadShape: 'full' });
        if (outcome.execution?.sysId) registry.add('sys_flow_context', outcome.execution.sysId, 'test context full');
        console.warn(`[FlowRun_IT] test (full shape): ${JSON.stringify({ success: outcome.success, status: outcome.status, passed: outcome.passed, state: outcome.execution?.state, error: outcome.errorMessage })}`);
        expect(outcome.success).toBe(true);
        expect(outcome.passed).toBe(true);
        const [after] = await rows('incident', `sys_id=${incident}`, 'sys_id,description');
        expect(after.description).toBe(`flow ran ${marker}`);
    }, 3 * MINUTE);

    it('records whether the test endpoint also accepts core\'s payload shape', async () => {
        const incident = await insertIncident('test core');
        const outcome = await new FlowRecordTester(live.instance).testFlowWithRecord({ flowId: flowSysId, recordSysId: incident, wait: true, payloadShape: 'core' });
        if (outcome.execution?.sysId) registry.add('sys_flow_context', outcome.execution.sysId, 'test context core');
        const [after] = await rows('incident', `sys_id=${incident}`, 'sys_id,description');
        console.warn(`[FlowRun_IT] test (core shape): ${JSON.stringify({ success: outcome.success, status: outcome.status, passed: outcome.passed, state: outcome.execution?.state, error: outcome.errorMessage, changed: after.description === `flow ran ${marker}` })}`);
        expect(typeof outcome.success).toBe('boolean');
    }, 3 * MINUTE);

    it('the instance can publish', async () => {
        const readiness = await new FlowHealth(live.instance).checkPublishReadiness();
        console.warn(`[FlowRun_IT] publish readiness: ${JSON.stringify(readiness.checks.map(check => [check.name, check.ok, check.informational ?? false]))}`);
        expect(readiness.ok).toBe(true);
    }, MINUTE);

    it('refuses to publish under --deny-execute before anything is sent', async () => {
        installPolicy([denyLayer('test-deny-execute', ['execute']), grantLayer('test-grant', ['write'])]);
        try {
            const refused = await new FlowPublisher(live.instance).publish({ flowSysId }).then(() => undefined, (error: unknown) => error);
            expect(isPolicyRefusal(refused)).toBe(true);
        } finally {
            resetPolicyForTests();
        }
        expect((await rows('sys_hub_flow', `sys_id=${flowSysId}`, 'sys_id,active'))[0]?.active).toBe('false');
    }, MINUTE);

    it('publishes: active, a master snapshot, an Activate/Publish version, captured, no lease left', async () => {
        const result = await new FlowPublisher(live.instance).publish({ flowSysId });
        expect(result.active).toBe(true);
        expect(result.masterSnapshot).toMatch(/^[0-9a-f]{32}$/);
        expect(result.version.type).toBe('Activate/Publish');
        expect(result.lease.status).toBe('absent');
        if (result.capture?.status !== 'captured') {
            const rows2 = await rows('sys_update_xml', `name=sys_hub_flow_${flowSysId}`, 'sys_id,update_set,action,sys_updated_on');
            console.warn(`[FlowRun_IT] capture: ${JSON.stringify({ snapshot: result.masterSnapshot, report: result.capture, rows: rows2 })}`);
        }
        expect(result.capture?.status).toBe('captured');
        const snapshots = await rows('sys_hub_flow_snapshot', `parent_flow=${flowSysId}`);
        for (const snapshot of snapshots) registry.add('sys_hub_flow_snapshot', snapshot.sys_id, 'snapshot');
        const status = await new FlowHealth(live.instance).getStatus(flowSysId);
        expect(status.ok).toBe(true);
    }, 3 * MINUTE);

    it('runs for a real incident insert and changes that incident', async () => {
        const incident = await insertIncident('first');
        const context = await waitForContext(incident);
        expect(context.state).toBe('COMPLETE');
        expect(context.error_message).toBe('');
        const [after] = await rows('incident', `sys_id=${incident}`, 'sys_id,description');
        expect(after.description).toBe(`flow ran ${marker}`);
    }, 3 * MINUTE);

    it('does not run for an incident that does not match the condition', async () => {
        const response = await new TableAPIRequest(live.instance).post<{ result: { sys_id: string } }>('incident', {},
            { short_description: `other ${marker}`, description: 'before the flow' });
        const incident = (response.bodyObject ?? response.data).result.sys_id;
        registry.add('incident', incident, 'non-matching incident');
        await pause(8000);
        expect(await rows('sys_flow_context', `flow=${flowSysId}^source_record=${incident}`)).toEqual([]);
        await new TableAPIRequest(live.instance).delete('incident', incident);
    }, 2 * MINUTE);

    it('republishes: a second Activate/Publish version, still active', async () => {
        const result = await new FlowPublisher(live.instance).publish({ flowSysId, verifyCapture: false });
        expect(result.active).toBe(true);
        const versions = await rows('sys_hub_flow_version', `flow=${flowSysId}^type=Activate/Publish`);
        expect(versions.length).toBe(2);
        for (const snapshot of await rows('sys_hub_flow_snapshot', `parent_flow=${flowSysId}`)) registry.add('sys_hub_flow_snapshot', snapshot.sys_id, 'snapshot');
    }, 3 * MINUTE);

    it('publishes a subflow through the subflow endpoint', async () => {
        const created = await manager.createFlowFromManifest({ name: `${marker} subflow`, description, scope: 'global', type: 'subflow',
            inputs: [{ name: 'ticket_number', label: 'Ticket number', mandatory: true }], outputs: [{ name: 'summary', label: 'Summary' }],
            logic: [{ order: 1, type: 'Assign Subflow Outputs', values: { summary: '{{subflow.ticket_number}}' } }] });
        if (created.flowSysId) registry.add('sys_hub_flow', created.flowSysId, 'subflow');
        expect(created.success).toBe(true);
        const published = await new FlowPublisher(live.instance).publish({ flowSysId: created.flowSysId!, verifyCapture: false });
        expect(published.type).toBe('subflow');
        expect(published.via).toBe('processflow/subflow');
        expect(published.active).toBe(true);
        for (const snapshot of await rows('sys_hub_flow_snapshot', `parent_flow=${created.flowSysId}`)) registry.add('sys_hub_flow_snapshot', snapshot.sys_id, 'subflow snapshot');
    }, 3 * MINUTE);
});
