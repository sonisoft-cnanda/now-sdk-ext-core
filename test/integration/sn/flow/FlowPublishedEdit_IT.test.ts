import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowPublisher } from '../../../../src/sn/flow/FlowPublisher';
import { FlowRemover } from '../../../../src/sn/flow/FlowRemover';
import { FlowSafeEdit } from '../../../../src/sn/flow/FlowSafeEdit';
import { FlowUpdater } from '../../../../src/sn/flow/FlowUpdater';
import { encodeTemplateValue } from '../../../../src/sn/flow/authoring/FlowActionSteps';
import { WorkingSetManager } from '../../../../src/sn/updateset/WorkingSetManager';
import type { UpdateSetSummary, WorkingSet } from '../../../../src/sn/updateset/WorkingSetModels';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';
import { connect, preflight, type LiveContext } from './authoring/guard';
import { CreatedRegistry, runAll, runMarker } from './authoring/markers';

/*
 * Flow authoring live suite (NSE-144), phase 4: edit a PUBLISHED flow (NSE-129).
 *
 * The published snapshot keeps running until a republish: an edit changes only the working definition. Proven by a
 * real incident insert before and after republishing.
 *
 * Opt-in only:  SN_CRED_STORE=file FLOW_AUTHORING_LIVE=1 SN_INSTANCE_ALIAS=dev528548 \
 *               npm run test:integration -- test/integration/sn/flow/FlowPublishedEdit_IT.test.ts
 */
const MINUTE = 60_000;
const UPDATE_RECORD = 'baf174c8c3c232002841b63b12d3aee4';
const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`[FlowPublishedEdit_IT] skipped: ${decision.reason}`);
const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
type Row = Record<string, unknown>;

(decision.run ? describe : describe.skip)(`edit a published flow (${SN_INSTANCE_ALIAS}, live)`, () => {
    const marker = runMarker();
    const registry = new CreatedRegistry();
    let live: LiveContext;
    let sets: WorkingSetManager;
    let previous: WorkingSet | undefined;
    let runSet: UpdateSetSummary | undefined;
    let flowSysId = '';
    let publishedSnapshot = '';
    const rows = (table: string, query: string, fields = 'sys_id'): Promise<Array<Record<string, string>>> =>
        live.reader.rows(table, query, fields) as Promise<Array<Record<string, string>>>;
    const record = async () => (await rows('sys_hub_flow', `sys_id=${flowSysId}`, 'sys_id,status,active,master_snapshot,latest_snapshot,version_record'))[0];
    const runFor = async (suffix: string): Promise<string> => {
        const response = await new TableAPIRequest(live.instance).post<{ result: { sys_id: string } }>('incident', {},
            { short_description: `${marker} ${suffix}`, description: 'before the flow' });
        const incident = (response.bodyObject ?? response.data).result.sys_id;
        registry.add('incident', incident, suffix);
        for (let attempt = 1; attempt <= 30; attempt++) {
            const contexts = await rows('sys_flow_context', `flow=${flowSysId}^source_record=${incident}`, 'sys_id,state');
            for (const context of contexts) registry.add('sys_flow_context', context.sys_id, 'context');
            if (contexts.some(context => context.state === 'COMPLETE')) break;
            await pause(2000);
        }
        return (await rows('incident', `sys_id=${incident}`, 'sys_id,description'))[0].description;
    };

    beforeAll(async () => {
        live = await connect(SN_INSTANCE_ALIAS);
        sets = new WorkingSetManager(live.instance);
        previous = await sets.getWorkingSet();
        runSet = await sets.createUpdateSet({ application: 'global', name: `nex-it flow ${marker} (test only, do not promote)`,
            description: 'NSE-144 flow authoring live suite. Test only, do not promote.' });
        await sets.useUpdateSet(runSet.sysId);
        const created = await new FlowAuthoringManager(live.instance).createFlowFromManifest({
            name: `${marker} published edit`, description: `NSE-144 live suite (test only, do not promote). ${marker}`, scope: 'global',
            trigger: { type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${marker}` },
            actions: [{ order: 1, type: UPDATE_RECORD, inputs: { record: '{{Created_1.current}}', table_name: 'incident', values: { description: 'OLD' } } }] });
        if (created.flowSysId) registry.add('sys_hub_flow', created.flowSysId, 'flow');
        if (!created.success) throw new Error(`create failed: ${created.errorMessage}`);
        flowSysId = created.flowSysId!;
        const published = await new FlowPublisher(live.instance).publish({ flowSysId, verifyCapture: false });
        publishedSnapshot = published.masterSnapshot;
    }, 4 * MINUTE);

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
        expect(await rows('sys_hub_flow_snapshot', `nameSTARTSWITH${marker}`)).toEqual([]);
        expect(await rows('incident', `short_descriptionSTARTSWITH${marker}`)).toEqual([]);
    }, 5 * MINUTE);

    const updateValues = async (allowPublished: boolean, value: string) => {
        const updater = new FlowUpdater(live.instance);
        const target = await updater.resolveTarget(flowSysId);
        const before = await updater.readDefinition(target);
        const step = ((before['actionInstances'] as Row[]) ?? [])[0];
        const encoded = encodeTemplateValue({ description: value }, 'Update Record', 'values') as string;
        return updater.apply(target, before, { flowId: flowSysId, actions: { update: [{ uiUniqueIdentifier: String(step['uiUniqueIdentifier']), type: 'action',
            inputs: [{ name: 'values', value: { schemaless: false, schemalessValue: '', value: encoded } }] }] } }, { allowPublished });
    };

    it('runs the published flow: OLD', async () => {
        expect(await runFor('first')).toBe('OLD');
        expect(await new FlowSafeEdit(live.instance).readStatus(flowSysId)).toMatchObject({ canUserEdit: false, currentEditor: null });
    }, 3 * MINUTE);

    it('refuses to edit the published flow without allowPublished, and adds no version', async () => {
        const versions = (await rows('sys_hub_flow_version', `flow=${flowSysId}`)).length;
        const refused = await updateValues(false, 'NEW').then(() => undefined, (error: unknown) => error as { code?: string });
        expect(refused?.code).toBe('flow_published');
        expect((await rows('sys_hub_flow_version', `flow=${flowSysId}`)).length).toBe(versions);
    }, 2 * MINUTE);

    it('edits the published flow with allowPublished; the published snapshot and active flag are untouched', async () => {
        const result = await updateValues(true, 'NEW');
        console.warn(`[FlowPublishedEdit_IT] runtime: ${JSON.stringify(result.runtime?.designTimeChanges)} warnings ${JSON.stringify(result.warnings)}`);
        expect(result.runtime?.verified).toBe(true);
        const after = await record();
        expect(after.master_snapshot).toBe(publishedSnapshot);
        expect(after.active).toBe('true');
        expect(await new FlowSafeEdit(live.instance).readStatus(flowSysId)).toMatchObject({ canUserEdit: false, currentEditor: null });
    }, 3 * MINUTE);

    it('a new incident still gets the published behaviour: OLD', async () => {
        expect(await runFor('after edit')).toBe('OLD');
    }, 3 * MINUTE);

    it('after republishing, a new incident gets the edited behaviour: NEW', async () => {
        const republished = await new FlowPublisher(live.instance).publish({ flowSysId, verifyCapture: false });
        console.warn(`[FlowPublishedEdit_IT] republish: snapshot ${publishedSnapshot} -> ${republished.masterSnapshot}`);
        expect(republished.active).toBe(true);
        expect((await record()).status).toBe('published');
        for (const snapshot of await rows('sys_hub_flow_snapshot', `parent_flow=${flowSysId}`)) registry.add('sys_hub_flow_snapshot', snapshot.sys_id, 'snapshot');
        expect(await runFor('after republish')).toBe('NEW');
    }, 3 * MINUTE);
});
