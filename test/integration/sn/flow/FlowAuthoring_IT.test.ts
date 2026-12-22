import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';

import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowCaptureVerifier } from '../../../../src/sn/flow/FlowCaptureVerifier';
import { FlowRemover } from '../../../../src/sn/flow/FlowRemover';
import { FlowSafeEdit } from '../../../../src/sn/flow/FlowSafeEdit';
import { FlowVersions } from '../../../../src/sn/flow/FlowVersions';
import type { FlowVariableInsert, FlowStageInsert } from '../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { isFlowPatchError } from '../../../../src/sn/flow/authoring/FlowPatchBuilder';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import type { UpdateSetSummary, WorkingSet } from '../../../../src/sn/updateset/WorkingSetModels';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';
import { connect, preflight, type LiveContext } from './authoring/guard';
import { CreatedRegistry, runAll, runMarker } from './authoring/markers';

/*
 * Flow authoring live suite (NSE-144), phase 1: the primitives.
 *
 * Creates a draft flow in an update set made for the run, writes a flow variable with the lease the creation grants,
 * versions it, proves the update-set capture, proves a second patch without a lease is refused, adds a stage under an
 * acquired lease, then deletes the flow and proves nothing it owned is left. Later phases add triggers, actions,
 * publishing and a run by a real record.
 *
 * Opt-in only:  SN_CRED_STORE=file FLOW_AUTHORING_LIVE=1 SN_INSTANCE_ALIAS=dev528548 \
 *               npm run test:integration -- test/integration/sn/flow/FlowAuthoring_IT.test.ts
 * See ./authoring/guard.ts for the allow-list and the production and admin checks.
 */
const MINUTE = 60_000;
const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`[FlowAuthoring_IT] skipped: ${decision.reason}`);

const variable = (name: string): FlowVariableInsert => ({
    label: 'Run note', name, type: 'string', type_label: 'String', order: 1, mandatory: false, readonly: false,
    attributes: `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=${randomUUID()},`, uiDisplayType: 'string', uiDisplayTypeLabel: 'String',
});
const STAGE_STATES = [
    { label: 'Pending - has not started', name: 'pending' }, { label: 'In progress', name: 'in_progress' },
    { label: 'Skipped', name: 'skipped' }, { label: 'Completed', name: 'complete' }, { label: 'Error', name: 'error' },
];

(decision.run ? describe : describe.skip)(`flow authoring primitives (${SN_INSTANCE_ALIAS}, live)`, () => {
    const marker = runMarker();
    const registry = new CreatedRegistry();
    let live: LiveContext;
    let sets: WorkingSetManager;
    let previous: WorkingSet | undefined;
    let runSet: UpdateSetSummary | undefined;
    let flowSysId = '';
    let versionSysId = '';

    beforeAll(async () => {
        live = await connect(SN_INSTANCE_ALIAS);
        sets = new WorkingSetManager(live.instance);
        previous = await sets.getWorkingSet();
        runSet = await sets.createUpdateSet({ application: 'global', name: `nex-it flow ${marker} (test only, do not promote)`,
            description: 'NSE-144 flow authoring live suite. Test only, do not promote.' });
        await sets.useUpdateSet(runSet.sysId);
        const context = await new FlowCaptureVerifier(live.instance).resolveContext();
        expect(context.intended.sysId).toBe(runSet.sysId);
    }, 2 * MINUTE);

    afterAll(async () => {
        if (!live) return;
        const remover = new FlowRemover(live.instance);
        const request = SessionManager.getInstance().getRequest(live.instance);
        await runAll([
            ...registry.inDeleteOrder().filter(record => record.table === 'sys_hub_flow').map(record => async () => {
                const present = await live.reader.rows('sys_hub_flow', `sys_id=${record.sysId}`, 'sys_id');
                if (present.length) await remover.delete({ flowSysId: record.sysId, allowActive: true });
            }),
            async () => {
                if (!runSet || (await sets.getUpdateSet(runSet.sysId)).state !== 'in progress') return;
                await sets.useUpdateSet(runSet.sysId);
                await request.put({ path: `/api/now/table/sys_update_set/${runSet.sysId}`, method: 'PUT', query: null, body: null,
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, json: { state: 'ignore' } });
                if ((await sets.getUpdateSet(runSet.sysId)).state !== 'ignore') throw new Error(`could not set ${runSet.sysId} to Ignore`);
            },
            async () => { if (previous) await sets.restoreWorkingSet(previous); },
        ]);
        if (previous) expect(await sets.getWorkingSet()).toEqual(previous);
    }, 3 * MINUTE);

    it('creates a draft flow shell with no trigger or steps', async () => {
        const result = await new FlowAuthoringManager(live.instance).createFlowDraft({
            name: `${marker} primitives`, scope: 'global', description: `NSE-144 live suite (test only, do not promote). ${marker}` });
        expect(result.outcome).toBe('created');
        flowSysId = result.flowSysId!;
        registry.add('sys_hub_flow', flowSysId, 'primitives flow');
        expect(result.definition?.['triggerInstances']).toEqual([]);
        expect(result.definition?.['status']).toBe('draft');
    }, MINUTE);

    it('writes the first patch with the creation lease and reads it back', async () => {
        const manager = new FlowAuthoringManager(live.instance);
        const patch = await manager.applyFlowPatch({ flowId: flowSysId, flowVariables: { insert: [variable('run_note')] } },
            FlowSafeEdit.creationLease(flowSysId));
        expect(patch.outcome).toBe('saved');
        expect(patch.inserted.flowVariables).toHaveLength(1);
        const read = await manager.readFlowDefinition(flowSysId, 'global');
        expect(read.success).toBe(true);
        expect(read.flowVariables?.map(entry => entry['name'])).toEqual(['run_note']);
    }, MINUTE);

    it('saves an Autosave version and finds it captured in the run update set', async () => {
        const { version } = await new FlowVersions(live.instance).createVerified({ flowSysId, scope: 'global', type: 'Autosave',
            annotation: `NSE-144 live suite ${marker}` });
        versionSysId = version.sysId;
        expect(version.type).toBe('Autosave');
        const report = await new FlowCaptureVerifier(live.instance).verify({ flowSysId, versionSysId, updateSetSysId: runSet!.sysId });
        expect(report.status).toBe('captured');
    }, 2 * MINUTE);

    it('releases the lease the creation granted, after which a patch without a lease is refused', async () => {
        const safeEdit = new FlowSafeEdit(live.instance);
        const released = await safeEdit.releaseAfterCreate(flowSysId);
        expect(released.status).toBe('released');
        expect(await safeEdit.readStatus(flowSysId)).toMatchObject({ canUserEdit: false, currentEditor: null });
        const refused = await new FlowAuthoringManager(live.instance)
            .applyFlowPatch({ flowId: flowSysId, flowVariables: { insert: [variable('refused_note')] } }, FlowSafeEdit.creationLease(flowSysId))
            .then(() => undefined, (error: unknown) => error);
        expect(isFlowPatchError(refused) && refused.code).toBe('lease_missing');
    }, MINUTE);

    it('adds a stage under an acquired lease and always releases it', async () => {
        const manager = new FlowAuthoringManager(live.instance);
        const before = await manager.readFlowDefinition(flowSysId, 'global');
        const stage: FlowStageInsert = { stageId: randomUUID(), label: 'Run stage', value: 'run_stage', type: 'standard',
            duration: '1970-01-01 00:00:00', ancestorArrPos: '0', flow: flowSysId, alwaysShow: true, order: 1, componentIndexes: [],
            states: STAGE_STATES };
        const safeEdit = new FlowSafeEdit(live.instance);
        const result = await safeEdit.withEdit(flowSysId, String(before.definition?.['updated']),
            lease => manager.applyFlowPatch({ flowId: flowSysId, stages: { insert: [stage] } }, lease, { style: 'stages' }));
        expect(result.outcome).toBe('saved');
        expect(result.inserted.stages).toHaveLength(1);
        const after = await manager.readFlowDefinition(flowSysId, 'global');
        expect(after.stages?.map(entry => entry['label'])).toEqual(['Run stage']);
        expect(await safeEdit.readStatus(flowSysId)).toMatchObject({ canUserEdit: false, currentEditor: null });
    }, MINUTE);

    it('deletes the flow and leaves nothing it owned behind', async () => {
        const result = await new FlowRemover(live.instance).delete({ flowSysId });
        expect(result.success).toBe(true);
        expect(result.owned.versions).toBeGreaterThanOrEqual(2);
        expect(result.orphaned).toBe(false);
        expect(Object.values(result.remaining).every(count => count === 0)).toBe(true);
        const rows = await live.reader.rows('sys_update_xml', `update_set=${runSet!.sysId}^name=sys_hub_flow_${flowSysId}`, 'sys_id,action');
        expect(rows.map(row => row.action)).toEqual(['DELETE']);
    }, 2 * MINUTE);
});
