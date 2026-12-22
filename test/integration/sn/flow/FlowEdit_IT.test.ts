import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';

import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowManifestExporter, toCreateManifest } from '../../../../src/sn/flow/FlowManifestExporter';
import { FlowPublisher } from '../../../../src/sn/flow/FlowPublisher';
import { FlowRemover } from '../../../../src/sn/flow/FlowRemover';
import { FlowSafeEdit } from '../../../../src/sn/flow/FlowSafeEdit';
import { FlowUpdater } from '../../../../src/sn/flow/FlowUpdater';
import { FlowManifestUpdater } from '../../../../src/sn/flow/FlowUpdatePlanner';
import { buildActionInsert, buildTypedInputs } from '../../../../src/sn/flow/authoring/FlowActionSteps';
import type { FlowManifest } from '../../../../src/sn/flow/authoring/FlowManifest';
import { flowDesignParameter } from '../../../../src/sn/flow/authoring/FlowDesignParameter';
import { DEFAULT_TRIGGER_METADATA } from '../../../../src/sn/flow/authoring/FlowTriggers';
import type { FlowPatch } from '../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import type { UpdateSetSummary, WorkingSet } from '../../../../src/sn/updateset/WorkingSetModels';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';
import { connect, preflight, type LiveContext } from './authoring/guard';
import { CreatedRegistry, runAll, runMarker } from './authoring/markers';

/*
 * Flow authoring live suite (NSE-144), phase 4: edit a draft flow (NSE-127) and export flows as manifests (NSE-136).
 *
 * The first live use of the `update` patch document. Every edit runs inside the edit lease FlowUpdater acquires and
 * is verified by read-back, Autosave and update-set capture.
 *
 * Opt-in only:  SN_CRED_STORE=file FLOW_AUTHORING_LIVE=1 SN_INSTANCE_ALIAS=dev528548 \
 *               npm run test:integration -- test/integration/sn/flow/FlowEdit_IT.test.ts
 */
const MINUTE = 60_000;
const UPDATE_RECORD = 'baf174c8c3c232002841b63b12d3aee4';
const LOG = '0e0ae8c2531003003bf1d9109ec587c8';
const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`[FlowEdit_IT] skipped: ${decision.reason}`);
const env = (value: string) => ({ schemaless: false, schemalessValue: '', value });
type Row = Record<string, unknown>;
const raw = (input: Row): string => {
    const value = input['value'];
    return value && typeof value === 'object' ? String((value as Row)['value'] ?? '') : String(value ?? '');
};

(decision.run ? describe : describe.skip)(`edit and export flows (${SN_INSTANCE_ALIAS}, live)`, () => {
    const marker = runMarker();
    const registry = new CreatedRegistry();
    let live: LiveContext;
    let manager: FlowAuthoringManager;
    let updater: FlowUpdater;
    let sets: WorkingSetManager;
    let previous: WorkingSet | undefined;
    let runSet: UpdateSetSummary | undefined;
    let flowSysId = '';
    const description = `NSE-144 live suite (test only, do not promote). ${marker}`;
    const rows = (table: string, query: string, fields = 'sys_id'): Promise<Array<Record<string, string>>> =>
        live.reader.rows(table, query, fields) as Promise<Array<Record<string, string>>>;
    const manifestA = (name: string): FlowManifest => ({
        name, description, scope: 'global',
        trigger: { type: 'record_create_or_update', table: 'incident', condition: 'active=true' },
        actions: [
            { order: 1, type: LOG, inputs: { log_level: 'info', log_message: `${marker} saw {{Created or Updated_1.current.number}}` } },
            { order: 2, type: UPDATE_RECORD, inputs: { record: '{{Created or Updated_1.current}}', table_name: 'incident', values: { description: `flow ran ${marker}` } } },
        ],
    });
    const create = async (manifest: FlowManifest): Promise<string> => {
        const result = await manager.createFlowFromManifest(manifest);
        if (result.flowSysId) registry.add('sys_hub_flow', result.flowSysId, manifest.name);
        if (!result.success) throw new Error(`create ${manifest.name}: ${result.stage} ${result.errorMessage ?? ''}`);
        return result.flowSysId!;
    };
    const target = async () => {
        const resolved = await updater.resolveTarget(flowSysId);
        return { resolved, before: await updater.readDefinition(resolved) };
    };
    const triggerOf = (definition: Row): Row => ((definition['triggerInstances'] as Row[]) ?? [])[0];
    const actionsOf = (definition: Row): Row[] => (definition['actionInstances'] as Row[]) ?? [];
    const inputsOf = (step: Row): Row[] => (step['inputs'] as Row[]) ?? [];

    beforeAll(async () => {
        live = await connect(SN_INSTANCE_ALIAS);
        manager = new FlowAuthoringManager(live.instance);
        updater = new FlowUpdater(live.instance);
        sets = new WorkingSetManager(live.instance);
        previous = await sets.getWorkingSet();
        runSet = await sets.createUpdateSet({ application: 'global', name: `nex-it flow ${marker} (test only, do not promote)`,
            description: 'NSE-144 flow authoring live suite. Test only, do not promote.' });
        await sets.useUpdateSet(runSet.sysId);
        flowSysId = await create(manifestA(`${marker} edit`));
    }, 3 * MINUTE);

    afterAll(async () => {
        if (!live) return;
        const remover = new FlowRemover(live.instance);
        const request = SessionManager.getInstance().getRequest(live.instance);
        await runAll([
            ...registry.inDeleteOrder().map(record => async () => {
                if (!(await rows(record.table, `sys_id=${record.sysId}`)).length) return;
                await remover.delete({ flowSysId: record.sysId, allowActive: true });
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

    it('preview and an empty change set send nothing and take no lock', async () => {
        const { resolved, before } = await target();
        const empty = await updater.apply(resolved, before, { flowId: flowSysId });
        expect(empty.unchanged).toBe(true);
        const preview = await updater.apply(resolved, before, { flowId: flowSysId, actions: { update: [{ uiUniqueIdentifier: String(actionsOf(before)[0]['uiUniqueIdentifier']), type: 'action', inputs: [{ name: 'log_level', value: env('warn') }] }] } }, { preview: true });
        expect(preview.preview).toBe(true);
        expect(preview.patchDocument).toContain('actions: {update:');
        expect(await new FlowSafeEdit(live.instance).readStatus(flowSysId)).toMatchObject({ canUserEdit: false, currentEditor: null });
        const [log] = actionsOf(await updater.readDefinition(resolved));
        expect(raw(inputsOf(log).find(input => input['name'] === 'log_level')!)).toBe('info');
    }, 2 * MINUTE);

    it('changes one action input under the lease: read back, Autosave, captured, lease released', async () => {
        const { resolved, before } = await target();
        const log = actionsOf(before).find(action => String(action['order']) === '1')!;
        const result = await updater.apply(resolved, before, { flowId: flowSysId,
            actions: { update: [{ uiUniqueIdentifier: String(log['uiUniqueIdentifier']), type: 'action', inputs: [{ name: 'log_level', value: env('warn') }] }] } });
        expect(result.version?.type).toBe('Autosave');
        expect(result.lock).toBe('released');
        expect(result.capture?.status).toBe('captured');
        const after = await updater.readDefinition(await updater.resolveTarget(flowSysId));
        const saved = actionsOf(after).find(action => action['uiUniqueIdentifier'] === log['uiUniqueIdentifier'])!;
        expect(raw(inputsOf(saved).find(input => input['name'] === 'log_level')!)).toBe('warn');
        expect(await new FlowSafeEdit(live.instance).readStatus(flowSysId)).toMatchObject({ canUserEdit: false, currentEditor: null });
    }, 3 * MINUTE);

    it('changes the trigger condition, and the instance re-derives its predicate', async () => {
        const { resolved, before } = await target();
        const trigger = triggerOf(before);
        const condition = inputsOf(trigger).find(input => input['name'] === 'condition')!;
        const patch: FlowPatch = { flowId: flowSysId, triggerInstances: { update: [{ id: String(trigger['id']), metadata: DEFAULT_TRIGGER_METADATA, inputs: [{
            ...(condition['id'] ? { id: String(condition['id']) } : {}), name: 'condition', displayField: String(condition['displayField'] ?? ''),
            scriptActive: Boolean(condition['scriptActive']), ...(condition['parameter'] ? { parameter: flowDesignParameter(condition['parameter']) } : {}),
            value: env('priority=1'), displayValue: env('priority=1') }] }] } };
        const result = await updater.apply(resolved, before, patch);
        expect(result.version?.type).toBe('Autosave');
        const after = await updater.readDefinition(await updater.resolveTarget(flowSysId));
        expect(raw(inputsOf(triggerOf(after)).find(input => input['name'] === 'condition')!)).toBe('priority=1');
        expect(JSON.stringify(triggerOf(after)['metadata'])).toContain('priority');
    }, 3 * MINUTE);

    it('inserts a Log action that uses a trigger pill, leaving the other steps as they were', async () => {
        const { resolved, before } = await target();
        const definition = await manager.readActionDefinition(LOG, 'global');
        const ui = randomUUID();
        const insert = buildActionInsert({ flowSysId, actionTypeSysId: LOG, order: 3, metadata: definition.metadata,
            uiUniqueIdentifier: ui, inputs: buildTypedInputs('Log', { log_level: 'info', log_message: 'number {{Created or Updated_1.current.number}}' }, definition.schema!) });
        const result = await updater.apply(resolved, before, { flowId: flowSysId, actions: { insert: [insert] },
            labelCache: { update: [{ name: 'Created or Updated_1.current.number', usedInstances: [{ uiUniqueIdentifier: ui, inputName: 'log_message' }] }] } });
        expect(result.inserted?.actions).toHaveLength(1);
        const after = await updater.readDefinition(await updater.resolveTarget(flowSysId));
        expect(actionsOf(after)).toHaveLength(3);
        expect(actionsOf(after).find(action => action['uiUniqueIdentifier'] === ui)?.['order']).toBe('3');
    }, 3 * MINUTE);

    it('exports the edited flow as a manifest that carries the edits', async () => {
        const exported = await new FlowManifestExporter(live.instance).export(flowSysId);
        expect(exported.success).toBe(true);
        expect(exported.unsupported).toEqual([]);
        const manifest = exported.manifest!;
        expect(manifest.trigger).toMatchObject({ type: 'record_create_or_update', table: 'incident', condition: 'priority=1' });
        expect(manifest.actions?.map(action => [action.order, action.type])).toEqual([[1, LOG], [2, UPDATE_RECORD], [3, LOG]]);
        expect(manifest.actions?.[0].inputs?.['log_level']).toBe('warn');
        expect(manifest.actions?.[1].inputs?.['values']).toEqual({ description: `flow ran ${marker}` });
    }, 2 * MINUTE);

    it('re-creates the export under a new name and the copy exports the same', async () => {
        const first = (await new FlowManifestExporter(live.instance).export(flowSysId)).manifest!;
        const copyName = `${marker} copy`;
        const copyId = await create({ ...toCreateManifest(first), name: copyName });
        const second = (await new FlowManifestExporter(live.instance).export(copyId)).manifest!;
        expect({ ...second, name: '' }).toEqual({ ...first, name: '' });
    }, 4 * MINUTE);

    it('an unchanged export fed back changes nothing and writes no version', async () => {
        const exported = (await new FlowManifestExporter(live.instance).export(flowSysId)).manifest!;
        const versions = (await rows('sys_hub_flow_version', `flow=${flowSysId}`)).length;
        const result = await new FlowManifestUpdater(live.instance).updateFlowFromManifest(flowSysId, exported);
        expect(result.unchanged).toBe(true);
        expect((await rows('sys_hub_flow_version', `flow=${flowSysId}`)).length).toBe(versions);
    }, 3 * MINUTE);

    it('an export with one input changed becomes exactly that one change', async () => {
        const exported = (await new FlowManifestExporter(live.instance).export(flowSysId)).manifest!;
        exported.actions![0].inputs = { ...exported.actions![0].inputs, log_level: 'error' };
        const updater = new FlowManifestUpdater(live.instance);
        const preview = await updater.updateFlowFromManifest(flowSysId, exported, { preview: true });
        expect(preview.changes).toHaveLength(1);
        expect(preview.changes[0]).toMatchObject({ input: 'log_level', after: 'error' });
        const result = await updater.updateFlowFromManifest(flowSysId, exported);
        expect(result.version?.type).toBe('Autosave');
        const again = (await new FlowManifestExporter(live.instance).export(flowSysId)).manifest!;
        expect(again).toEqual(exported);
    }, 3 * MINUTE);

    it('a whole export with a step left out keeps that step', async () => {
        const exported = (await new FlowManifestExporter(live.instance).export(flowSysId)).manifest!;
        const result = await new FlowManifestUpdater(live.instance).updateFlowFromManifest(flowSysId, { ...exported, actions: exported.actions!.slice(0, 2) });
        expect(result.unchanged).toBe(true);
        expect(result.keptSteps.map(step => step.order)).toEqual([3]);
        const back = await updater.readDefinition(await updater.resolveTarget(flowSysId));
        expect(actionsOf(back)).toHaveLength(3);
    }, 3 * MINUTE);

    it('a partial manifest changes only the trigger condition', async () => {
        const result = await new FlowManifestUpdater(live.instance).updateFlowFromManifest(flowSysId, { trigger: { condition: 'priority=2' } } as never);
        expect(result.changes.map(change => change.component)).toEqual(['trigger']);
        const back = await updater.readDefinition(await updater.resolveTarget(flowSysId));
        expect(raw(inputsOf(triggerOf(back)).find(input => input['name'] === 'condition')!)).toBe('priority=2');
    }, 3 * MINUTE);

    it('refuses to edit a published flow before reading or locking anything', async () => {
        const published = await create(manifestA(`${marker} published`));
        await new FlowPublisher(live.instance).publish({ flowSysId: published, verifyCapture: false });
        for (const snapshot of await rows('sys_hub_flow_snapshot', `parent_flow=${published}`)) registry.add('sys_hub_flow_snapshot', snapshot.sys_id, 'snapshot');
        const resolved = await updater.resolveTarget(published);
        const refused = await updater.apply(resolved, { id: published, updated: resolved.updatedOn }, { flowId: published, actions: { delete: ['x'] } })
            .then(() => undefined, (error: unknown) => error as { code?: string });
        expect(refused?.code).toBe('flow_published');
    }, 4 * MINUTE);
});
