/**
 * Live test of the knowledge article lifecycle and the marker script helper (NSE-178, NSE-188).
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { KnowledgeManager } from '../../../../src/sn/knowledge/KnowledgeManager';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`KnowledgeLifecycle_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;

(decision.run ? describe : describe.skip)('knowledge lifecycle (live)', () => {
    const marker = `nexit-kb-${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, manager: KnowledgeManager, bases: Row[];
    const read = async (name: string, query: string, fields: string): Promise<Row[]> =>
        ((await table.get<{ result: Row[] }>(name, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 50, sysparm_exclude_reference_link: 'true' })).bodyObject.result);
    const base = (approval: boolean): Row => bases.find(b => /approval/i.test(b['kb_publish_flow.name']) === approval)!;
    const draft = async (kb: Row, name: string): Promise<string> =>
        (await manager.createArticle({ shortDescription: `${marker} ${name}`, knowledgeBaseSysId: kb.sys_id, text: '<p>test only</p>' })).sys_id;

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        manager = new KnowledgeManager(live.instance);
        bases = await read('kb_knowledge_base', 'active=true^kb_version=3^kb_publish_flowISNOTEMPTY', 'sys_id,title,kb_publish_flow.name');
    }, 120000);

    afterAll(async () => {
        if (!live) return;
        const made = await read('kb_knowledge', `short_descriptionSTARTSWITH${marker}`, 'sys_id');
        const approvals = (await Promise.all(made.map(({ sys_id }) => read('sysapproval_approver', `document_id=${sys_id}`, 'sys_id,state')))).flat();
        for (const { sys_id } of made) await table.delete('kb_knowledge', sys_id);
        const left = await read('kb_knowledge', `short_descriptionSTARTSWITH${marker}`, 'sys_id');
        console.log(`knowledge cleanup: ${made.length} articles made, ${left.length} left; ${approvals.length} cancelled approval(s) stay`);
        expect(left).toEqual([]);
        // The platform refuses to delete article approvals (rule "Prevent article approval deletion"): they stay, cancelled.
        expect(approvals.filter(({ state }) => state !== 'cancelled')).toEqual([]);
    }, 180000);

    it('round-trips quotes, tags, entities and ampersands, and reports a missing marker', async () => {
        const value = { q: 'a"b<c>&d \'e\' &lt;f&gt; <br> \\ é', n: 1 };
        const runner = new MarkerScriptRunner(live.instance);
        expect(await runner.run({ script: `gs.print('NEX_IT_PROBE:' + JSON.stringify(${MarkerScriptRunner.literal(value)}));`, marker: 'NEX_IT_PROBE:' })).toMatchObject({ status: 'ok', envelope: value });
        expect((await runner.run({ script: '/* NEX_IT_PROBE: */ var a = 1;', marker: 'NEX_IT_PROBE:' })).status).toBe('no_marker');
    }, 120000);

    it('publishes, checks out, and retires in an instant-publish base', async () => {
        const id = await draft(base(false), 'instant');
        expect(await manager.previewLifecycle('publish', id)).toMatchObject({ allowed: true, process: { type: 'flow' } });
        expect((await manager.getArticle(id)).workflow_state).toBe('draft');
        expect((await manager.publishArticle(id)).workflow_state).toBe('published');
        const out = await manager.runLifecycle('checkout', id);
        expect(out).toMatchObject({ status: 'checked_out', newVersion: { state: 'draft' } });
        expect(await manager.previewLifecycle('checkout', id)).toMatchObject({ allowed: false, refusal: { code: 'already_checked_out' } });
        await table.delete('kb_knowledge', out.newVersion!.sysId);

        const second = await draft(base(false), 'retire');
        await manager.publishArticle(second);
        const retired = await manager.runLifecycle('retire', second);
        console.log('retire', JSON.stringify(retired));
        expect(retired).toMatchObject({ status: 'retired', ok: true });
        expect(await manager.runLifecycle('republish', second)).toMatchObject({ status: 'published', ok: true });
    }, 300000);

    it('sends an article for review where the base requires approval, and recalls it', async () => {
        const id = await draft(base(true), 'approval');
        const published = await manager.publishArticle(id);
        console.log('approval base publish ->', published.workflow_state);
        expect(published.workflow_state).toBe('review');
        const preview = await manager.previewLifecycle('recall', id);
        console.log('recall preview', JSON.stringify(preview));
        expect(preview.allowed).toBe(true);
        expect(await manager.runLifecycle('recall', id)).toMatchObject({ status: 'draft', ok: true });
    }, 300000);
});
