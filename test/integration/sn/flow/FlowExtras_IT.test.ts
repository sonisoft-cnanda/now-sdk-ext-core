import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';

import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { ActionDesigner, type ActionDefinition } from '../../../../src/sn/flow/ActionDesigner';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowCopier } from '../../../../src/sn/flow/FlowCopier';
import { FlowExecutionSettings } from '../../../../src/sn/flow/FlowExecutionSettings';
import { FlowRemover } from '../../../../src/sn/flow/FlowRemover';
import { FlowSafeEdit } from '../../../../src/sn/flow/FlowSafeEdit';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import type { UpdateSetSummary, WorkingSet } from '../../../../src/sn/updateset/WorkingSetModels';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';
import { connect, preflight, type LiveContext } from './authoring/guard';
import { CreatedRegistry, runAll, runMarker } from './authoring/markers';

/*
 * Flow authoring live suite (NSE-144), phase 5: execution settings (NSE-137), verified copy (NSE-141) and custom
 * actions (NSE-133..135).
 *
 * Opt-in only:  SN_CRED_STORE=file FLOW_AUTHORING_LIVE=1 SN_INSTANCE_ALIAS=dev528548 \
 *               npm run test:integration -- test/integration/sn/flow/FlowExtras_IT.test.ts
 */
const MINUTE = 60_000;
const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`[FlowExtras_IT] skipped: ${decision.reason}`);
type Row = Record<string, unknown>;
const clone = <T>(value: T): T => structuredClone(value);

/** A provider variable template with new identities. */
function freshVariable(template: Row): Row {
    const field = clone(template);
    const renew = (variable: Row): void => {
        variable['id'] = randomBytes(16).toString('hex');
        const attributes = variable['attributes'] as Row | undefined;
        if (attributes && typeof attributes === 'object' && attributes['uiUniqueId']) attributes['uiUniqueId'] = randomUUID();
        for (const child of (variable['children'] as Row[] | undefined) ?? []) renew(child);
    };
    renew(field);
    return field;
}

(decision.run ? describe : describe.skip)(`settings, copy and custom actions (${SN_INSTANCE_ALIAS}, live)`, () => {
    const marker = runMarker();
    const registry = new CreatedRegistry();
    let live: LiveContext;
    let sets: WorkingSetManager;
    let previous: WorkingSet | undefined;
    let runSet: UpdateSetSummary | undefined;
    let flowSysId = '';
    let actionSysId = '';
    const rows = (table: string, query: string, fields = 'sys_id'): Promise<Array<Record<string, string>>> =>
        live.reader.rows(table, query, fields) as Promise<Array<Record<string, string>>>;

    beforeAll(async () => {
        live = await connect(SN_INSTANCE_ALIAS);
        sets = new WorkingSetManager(live.instance);
        previous = await sets.getWorkingSet();
        runSet = await sets.createUpdateSet({ application: 'global', name: `nex-it flow ${marker} (test only, do not promote)`,
            description: 'NSE-144 flow authoring live suite. Test only, do not promote.' });
        await sets.useUpdateSet(runSet.sysId);
        const created = await new FlowAuthoringManager(live.instance).createFlowFromManifest({
            name: `${marker} extras`, description: `NSE-144 live suite (test only, do not promote). ${marker}`, scope: 'global',
            trigger: { type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${marker}` },
            actions: [{ order: 1, type: 'Log', inputs: { log_level: 'info', log_message: `${marker} {{Created_1.current.number}}` } }] });
        if (created.flowSysId) registry.add('sys_hub_flow', created.flowSysId, 'flow');
        if (!created.success) throw new Error(`create failed: ${created.errorMessage}`);
        flowSysId = created.flowSysId!;
    }, 4 * MINUTE);

    afterAll(async () => {
        if (!live) return;
        const remover = new FlowRemover(live.instance);
        const table = new TableAPIRequest(live.instance);
        const request = SessionManager.getInstance().getRequest(live.instance);
        await runAll([
            async () => { if (actionSysId && (await rows('sys_hub_action_type_definition', `sys_id=${actionSysId}`)).length) await new ActionDesigner(live.instance).deleteAction(actionSysId); },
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
        expect(await rows('sys_hub_action_type_definition', `nameSTARTSWITH${marker}`)).toEqual([]);
    }, 5 * MINUTE);

    it('execution settings: none, preview, set FULL with read-back, set back to BASIC', async () => {
        const settings = new FlowExecutionSettings(live.instance);
        const target = { sysId: flowSysId, kind: 'flow' as const };
        expect(await settings.get(target)).toBeNull();
        const preview = await settings.set(target, { reporting: 'FULL' });
        expect(preview.written).toBe(false);
        expect(await settings.get(target)).toBeNull();
        const full = await settings.set(target, { reporting: 'FULL', write: true });
        expect(full.written).toBe(true);
        expect(full.verified).toBe(true);
        registry.add('sys_flow_execution_setting', full.after!.sysId, 'setting');
        const captured = await rows('sys_update_xml', `update_set=${runSet!.sysId}^nameLIKE${full.after!.sysId}`, 'sys_id,name');
        console.warn(`[FlowExtras_IT] settings row ${full.after!.sysId} captured as: ${JSON.stringify(captured.map(row => row.name))}`);
        const basic = await settings.set(target, { reporting: 'BASIC', write: true });
        expect(basic.verified).toBe(true);
        expect((await settings.get(target))?.reporting).toBe('BASIC');
    }, 3 * MINUTE);

    it('copies a flow, saves and versions the copy, releases its lease, and proves it captured and equal', async () => {
        const result = await new FlowCopier(live.instance).copyVerified({ sourceFlowId: flowSysId, name: `${marker} copy` });
        registry.add('sys_hub_flow', result.newFlowSysId, 'copy');
        console.warn(`[FlowExtras_IT] copy: ${JSON.stringify({ verified: result.verified, notVerified: result.notVerified, capture: result.capture.status, version: result.version.type })}`);
        expect(result.version.type).toBe('Save');
        expect(result.capture.status).toBe('captured');
        expect(result.sourceUnchanged).toBe(true);
        expect(result.verified).toEqual(expect.arrayContaining(['action_type_ids', 'trigger_types']));
        expect(await new FlowSafeEdit(live.instance).readStatus(result.newFlowSysId)).toMatchObject({ canUserEdit: false, currentEditor: null });
    }, 4 * MINUTE);

    it('creates, reads, updates, tests and deletes a custom action with a script step', async () => {
        const designer = new ActionDesigner(live.instance);
        const types = await designer.getStepTypes('global');
        const script = types.find(type => (type['step_type'] ?? type['type']) === 'SCRIPT')!;
        const template = (script['outputs'] as Row[]).flatMap(output => [output, ...((output['children'] as Row[]) ?? [])]).find(field => field['type'] === 'string')!;
        const variable = (name: string): Row => {
            const field = freshVariable(template);
            field['name'] = name; field['label'] = name; field['mandatory'] = false;
            delete field['value']; delete field['display_value'];
            return field;
        };
        const cid = randomUUID();
        const step: Row = { ...clone(script), cid, step_type: script['step_type'] ?? script['type'], step_type_id: script['step_type_id'] ?? script['id'], order: 1,
            inputs: clone(script['inputs']), outputs: clone(script['outputs']), extended_inputs: [], extended_outputs: [] };
        delete step['id']; delete step['step_id']; delete step['action'];
        for (const input of step['inputs'] as Row[]) input['value'] = input['name'] === 'script'
            ? '(function execute(inputs, outputs) { outputs.result = "seen " + inputs.message; })(inputs, outputs);'
            : (input['defaultValue'] ?? '');
        (step['extended_inputs'] as Row[]).push({ ...variable('message'), extended: true, value: '{{action.message}}' });
        (step['extended_outputs'] as Row[]).push({ ...variable('result'), extended: true });
        const definition = { scope: 'global', name: `${marker} action`, description: `NSE-144 live suite (test only). ${marker}`,
            inputs: [variable('message')], outputs: [{ ...variable('result'), extended: false, value: `{{step[${cid}].result}}` }], steps: [step] } as unknown as ActionDefinition;

        const created = await designer.createAction('global', definition).catch((error: unknown) => {
            const detail = (error as { detail?: { sysId?: string; mismatches?: unknown }; cause?: { detail?: { mismatches?: unknown } } });
            if (detail.detail?.sysId) actionSysId = detail.detail.sysId;
            console.warn(`[FlowExtras_IT] create failed: ${JSON.stringify(detail.detail?.mismatches ?? detail.cause?.detail?.mismatches)}`);
            throw error;
        });
        actionSysId = created.sysId;
        console.warn(`[FlowExtras_IT] action created ${created.status} capture ${created.capture?.status} warnings ${JSON.stringify(created.warnings)}`);
        expect(created.status).toBe('verified');

        const read = await designer.getDefinition(actionSysId);
        expect(read.steps).toHaveLength(1);
        const updated = clone(read) as unknown as Row;
        updated['description'] = `updated ${marker}`;
        const saved = await designer.updateAction(actionSysId, updated as unknown as ActionDefinition);
        expect(saved.status).toBe('verified');
        expect((await designer.getDefinition(actionSysId)).description).toBe(`updated ${marker}`);

        const test = await designer.testAction({ actionSysId, inputs: { message: marker }, wait: true } as never);
        console.warn(`[FlowExtras_IT] action test: ${JSON.stringify(test).slice(0, 600)}`);
        const testRow = test as unknown as { contextId?: string; context?: string; outputs?: Record<string, { value?: string }> };
        const context = testRow.contextId ?? testRow.context;
        if (context && /^[0-9a-f]{32}$/.test(context)) registry.add('sys_flow_context', context, 'action test');
        expect(JSON.stringify(testRow.outputs ?? {})).toContain(`seen ${marker}`);

        const deleted = await designer.deleteAction(actionSysId);
        expect(deleted.deleted).toBe(true);
        console.warn(`[FlowExtras_IT] step instances remaining after delete: ${JSON.stringify(deleted.stepInstancesRemaining)}`);
        actionSysId = deleted.stepInstancesRemaining.length ? actionSysId : '';
    }, 5 * MINUTE);
});
