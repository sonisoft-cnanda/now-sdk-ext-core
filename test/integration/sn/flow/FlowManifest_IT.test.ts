import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowRemover } from '../../../../src/sn/flow/FlowRemover';
import { FlowSafeEdit } from '../../../../src/sn/flow/FlowSafeEdit';
import type { FlowManifest } from '../../../../src/sn/flow/authoring/FlowManifest';
import type { CreateFlowFromManifestResult } from '../../../../src/sn/flow/authoring/FlowManifestPlanner';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import type { UpdateSetSummary, WorkingSet } from '../../../../src/sn/updateset/WorkingSetModels';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';
import { connect, preflight, type LiveContext } from './authoring/guard';
import { CreatedRegistry, runAll, runMarker } from './authoring/markers';

/*
 * Flow authoring live suite (NSE-144), phase 2: createFlowFromManifest (NSE-123) end to end.
 *
 * Each scenario creates one draft flow (or subflow) from a manifest in an update set made for the run and checks what
 * the instance saved by reading it back. Every flow is deleted by exact sys_id at the end; the update set is set to
 * Ignore and the user's working set is restored.
 *
 * Opt-in only:  SN_CRED_STORE=file FLOW_AUTHORING_LIVE=1 SN_INSTANCE_ALIAS=dev528548 \
 *               npm run test:integration -- test/integration/sn/flow/FlowManifest_IT.test.ts
 */
const MINUTE = 60_000;
const UPDATE_RECORD = 'baf174c8c3c232002841b63b12d3aee4';
const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`[FlowManifest_IT] skipped: ${decision.reason}`);

(decision.run ? describe : describe.skip)(`createFlowFromManifest (${SN_INSTANCE_ALIAS}, live)`, () => {
    const marker = runMarker();
    const registry = new CreatedRegistry();
    let live: LiveContext;
    let manager: FlowAuthoringManager;
    let sets: WorkingSetManager;
    let previous: WorkingSet | undefined;
    let runSet: UpdateSetSummary | undefined;
    const description = `NSE-144 live suite (test only, do not promote). ${marker}`;

    const create = async (manifest: FlowManifest): Promise<CreateFlowFromManifestResult> => {
        const result = await manager.createFlowFromManifest(manifest, { capture: { pollDelayMs: 1500, polls: 14 } });
        if (result.flowSysId) registry.add('sys_hub_flow', result.flowSysId, manifest.name);
        if (!result.success) console.warn(`[FlowManifest_IT] ${manifest.name}: ${result.stage} ${result.errorMessage ?? ''} ${JSON.stringify(result.verificationProblems ?? [])}`);
        return result;
    };
    const flowA = (suffix: string): FlowManifest => ({
        name: `${marker} ${suffix}`, description, scope: 'global',
        trigger: { type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${marker}` },
        actions: [
            { order: 1, type: 'Log', inputs: { log_level: 'info', log_message: `${marker} saw {{Created_1.current.number}}` } },
            { order: 2, type: UPDATE_RECORD, inputs: { record: '{{Created_1.current}}', table_name: 'incident', values: { description: `flow ran ${marker}` } } },
        ],
    });
    const rows = (table: string, query: string, fields = 'sys_id'): Promise<Array<Record<string, string>>> =>
        live.reader.rows(table, query, fields) as Promise<Array<Record<string, string>>>;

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
        if (!live) return;
        const remover = new FlowRemover(live.instance);
        const request = SessionManager.getInstance().getRequest(live.instance);
        await runAll([
            ...registry.inDeleteOrder().filter(record => record.table === 'sys_hub_flow').map(record => async () => {
                if ((await rows('sys_hub_flow', `sys_id=${record.sysId}`)).length) await remover.delete({ flowSysId: record.sysId, allowActive: true });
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
    }, 5 * MINUTE);

    it('dry run plans everything and writes nothing', async () => {
        const result = await manager.createFlowFromManifest(flowA('dry run'), { dryRun: true });
        expect(result.success).toBe(true);
        expect(result.plan).toBeDefined();
        expect(result.flowSysId).toBeUndefined();
        expect(await rows('sys_hub_flow', `name=${marker} dry run`)).toEqual([]);
    }, 2 * MINUTE);

    it('refuses an undeclared action input before creating anything', async () => {
        const manifest = flowA('bad input');
        manifest.actions![0].inputs = { loglevel: 'info', log_message: 'x' };
        const result = await create(manifest);
        expect(result.success).toBe(false);
        expect(result.draftDisposition).toBe('not_created');
        expect(await rows('sys_hub_flow', `name=${marker} bad input`)).toEqual([]);
    }, 2 * MINUTE);

    it('creates the spike flow: trigger, two actions, pills, Autosave, capture, lease released', async () => {
        const result = await create(flowA('A'));
        expect(result.success).toBe(true);
        expect(result.stage).toBe('complete');
        expect(result.version?.type).toBe('Autosave');
        expect(result.editLock?.status).toBe('released');
        expect(result.capture?.status).toBe('captured');
        const back = await manager.readFlowDefinition(result.flowSysId!, 'global');
        expect(back.actionInstances).toHaveLength(2);
        expect(back.triggerInstances).toHaveLength(1);
        expect((back.labelCache ?? []).map(entry => entry['name']).sort()).toEqual(['Created_1.current', 'Created_1.current.number']);
        expect(await new FlowSafeEdit(live.instance).readStatus(result.flowSysId!)).toMatchObject({ canUserEdit: false, currentEditor: null });
    }, 3 * MINUTE);

    it('creates the help example: Create Record, If on its output, Update Record nested in the If', async () => {
        const result = await create({
            name: `${marker} nested`, description, scope: 'global',
            trigger: { type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${marker}-never` },
            actions: [
                { order: 1, type: 'Create Record', inputs: { table_name: 'problem', values: { short_description: '{{Created_1.current.short_description}}' } } },
                { order: 3, type: UPDATE_RECORD, parentOrder: 2, inputs: { table_name: 'incident', record: '{{Created_1.current}}', values: { parent: '{{step_1.record}}' } } },
            ],
            logic: [{ order: 2, type: 'If', condition: '{{step_1.record}}ISNOTEMPTY' }],
        });
        expect(result.success).toBe(true);
        const back = await manager.readFlowDefinition(result.flowSysId!, 'global');
        const ifBlock = (back.flowLogicInstances ?? [])[0];
        const nested = (back.actionInstances ?? []).find(action => String(action['order']) === '3');
        expect(nested?.['parent']).toBe(ifBlock?.['uiUniqueIdentifier']);
    }, 3 * MINUTE);

    it('places stages with a second patch under the lease the creation granted', async () => {
        const result = await create({ ...flowA('stages'), stages: [{ label: 'Triage', componentIndexes: [1] }, { label: 'Update', componentIndexes: [2] }] });
        expect(result.success).toBe(true);
        expect(result.stage).toBe('complete');
        const back = await manager.readFlowDefinition(result.flowSysId!, 'global');
        expect((back.stages ?? []).map(stage => stage['label']).sort()).toEqual(['Triage', 'Update']);
    }, 3 * MINUTE);

    it('wraps the steps in top-level error handling with an error Log in the Catch', async () => {
        const result = await create({ ...flowA('errors'),
            errorHandling: { actions: [{ type: 'Log', inputs: { log_level: 'error', log_message: 'failed {{error.message}}' } }] } });
        expect(result.success).toBe(true);
        const back = await manager.readFlowDefinition(result.flowSysId!, 'global');
        const types = (back.flowLogicInstances ?? []).map(block => String((block['flowLogicDefinition'] as Record<string, unknown> | undefined)?.['type'] ?? block['type']));
        expect(types).toEqual(expect.arrayContaining(['TOP_LEVEL_TRY', 'TOP_LEVEL_CATCH']));
        expect(back.actionInstances).toHaveLength(3);
    }, 3 * MINUTE);

    it('adds a typed flow variable in the creation patch', async () => {
        const result = await create({ ...flowA('variables'), flowVariables: [{ name: 'attempts', label: 'Attempts', type: 'integer' }] });
        expect(result.success).toBe(true);
        const back = await manager.readFlowDefinition(result.flowSysId!, 'global');
        expect((back.flowVariables ?? []).map(variable => [variable['name'], variable['type']])).toEqual([['attempts', 'integer']]);
    }, 3 * MINUTE);

    it('creates a subflow with an input and an output, and a flow that calls it', async () => {
        const subflowName = `${marker} subflow`;
        const subflow = await create({ name: subflowName, description, scope: 'global', type: 'subflow',
            inputs: [{ name: 'ticket_number', label: 'Ticket number', mandatory: true }],
            outputs: [{ name: 'summary', label: 'Summary' }],
            logic: [{ order: 1, type: 'Assign Subflow Outputs', values: { summary: '{{subflow.ticket_number}}' } }] });
        expect(subflow.success).toBe(true);
        const back = await manager.readFlowDefinition(subflow.flowSysId!, 'global');
        expect(back.inputs?.map(input => input['name'])).toEqual(['ticket_number']);
        expect(back.outputs?.map(output => output['name'])).toEqual(['summary']);

        const caller = await create({ ...flowA('caller'), actions: [],
            subflows: [{ subflow: subflow.flowSysId!, inputs: { ticket_number: '{{Created_1.current.number}}' } }] });
        expect(caller.success).toBe(true);
        const callerBack = await manager.readFlowDefinition(caller.flowSysId!, 'global');
        expect(callerBack.subFlowInstances).toHaveLength(1);
    }, 4 * MINUTE);
});
