/**
 * Live test of the visibility checks and of field behaviour (NSE-166, NSE-167). It creates a user, user criteria, a
 * catalog item, an article and an incident, and removes them. Nobody can delete a knowledge base, so one is kept for this
 * test: created once, reused, and inactive in between.
 * Guarded like the flow suites: FLOW_AUTHORING_LIVE=1 and an allow-listed developer alias.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { FieldBehavior } from '../../../../src/sn/behavior/FieldBehavior';
import { VisibilityCheck } from '../../../../src/sn/security/VisibilityCheck';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { connect, preflight } from '../flow/authoring/guard';
import type { LiveContext } from '../flow/authoring/guard';
import { SN_INSTANCE_ALIAS } from '../../../test_utils/test_config';

const decision = preflight(process.env, SN_INSTANCE_ALIAS);
if (!decision.run) console.warn(`Visibility_IT skipped: ${decision.reason}`);
type Row = Record<string, string>;
const KNOWLEDGE_BASE = 'Automated test knowledge base (now-sdk-ext)';

(decision.run ? describe : describe.skip)('visibility and field behaviour (live)', () => {
    const name = `nexit.vis.${Date.now()}`;
    let live: LiveContext, table: TableAPIRequest, check: VisibilityCheck, user: string, matching: string, other: string, item: string, base: string, article: string, incident: string;
    const made: Array<[string, string]> = [];
    const read = async (from: string, query: string, fields: string): Promise<Row[]> =>
        (await table.get<{ result: Row[] }>(from, { sysparm_query: query, sysparm_fields: fields, sysparm_limit: 20, sysparm_exclude_reference_link: 'true' })).bodyObject.result;
    const create = async (to: string, body: Row): Promise<string> => {
        const id = (await table.post<{ result: Row }>(to, {}, body)).bodyObject.result['sys_id'];
        made.unshift([to, id]);
        return id;
    };

    beforeAll(async () => {
        live = await connect();
        table = new TableAPIRequest(live.instance);
        check = new VisibilityCheck(live.instance);
        user = await create('sys_user', { user_name: name, last_name: 'Visibility', active: 'true' });
        matching = await create('user_criteria', { name: `${name} is the user`, active: 'true', user });
        other = await create('user_criteria', { name: `${name} is nobody`, active: 'true', role: (await read('sys_user_role', 'name=itil', 'sys_id'))[0]['sys_id'] });
        item = await create('sc_cat_item', { name: `${name} item`, active: 'true' });
        base = (await read('kb_knowledge_base', `title=${KNOWLEDGE_BASE}`, 'sys_id'))[0]?.['sys_id'] ?? (await table.post<{ result: Row }>('kb_knowledge_base', {}, { title: KNOWLEDGE_BASE })).bodyObject.result['sys_id'];
        await table.patch('kb_knowledge_base', base, { active: 'true' });
        article = await create('kb_knowledge', { short_description: `${name} article`, kb_knowledge_base: base, workflow_state: 'published' });
        incident = await create('incident', { short_description: `${name} incident`, state: '3', hold_reason: '1' });
    }, 180000);
    afterAll(async () => {
        if (!live) return;
        if (base) await table.patch('kb_knowledge_base', base, { active: 'false' });
        for (const [from, id] of made) if ((await read(from, `sys_id=${id}`, 'sys_id')).length) await table.delete(from, id).catch((error: Error) => { console.log('could not delete', from, id, error.message.slice(0, 160)); });
        for (const [from, id] of made) for (const { sys_id } of await read('sys_update_xml', `name=${from}_${id}`, 'sys_id')) await table.delete('sys_update_xml', sys_id);
        for (const [from, field] of [['sys_user', 'user_name'], ['user_criteria', 'name'], ['sc_cat_item', 'name'], ['kb_knowledge', 'short_description'], ['incident', 'short_description']]) {
            expect([from, await read(from, `${field}STARTSWITHnexit.vis`, 'sys_id')]).toEqual([from, []]);
        }
    }, 180000);

    it('says whether the user sees a catalog item, and which criteria decide', async () => {
        const link = await create('sc_cat_item_user_criteria_mtom', { sc_cat_item: item, user_criteria: other });
        const hidden = await check.catalogItem(item, name);
        console.log('hidden', JSON.stringify(hidden));
        expect(hidden).toMatchObject({ visible: false, availableFor: [{ sysId: other, matches: false }], notes: [expect.stringContaining('no criterion under Available for')] });
        await table.patch('sc_cat_item_user_criteria_mtom', link, { user_criteria: matching });
        expect(await check.catalogItem(`${name} item`, user)).toMatchObject({ visible: true, availableFor: [{ sysId: matching, matches: true }] });
        await create('sc_cat_item_user_criteria_no_mtom', { sc_cat_item: item, user_criteria: matching });
        const blocked = await check.catalogItem(item, user);
        console.log('blocked', JSON.stringify(blocked.notes));
        expect(blocked).toMatchObject({ visible: false, notes: [expect.stringContaining('Not available for')] });
    }, 180000);

    it('says whether the user can read or contribute to a knowledge base and article', async () => {
        const link = await create('kb_uc_can_read_mtom', { kb_knowledge_base: base, user_criteria: matching });
        const readable = await check.knowledge({ article }, name);
        console.log('readable', JSON.stringify(readable));
        expect(readable).toMatchObject({ access: 'read', byRole: false, article: { sysId: article } });
        expect(readable.baseCriteria.canRead).toContainEqual({ sysId: matching, name: `${name} is the user`, matches: true });
        await create('kb_uc_cannot_read_mtom', { kb_knowledge_base: base, user_criteria: matching });
        const none = await check.knowledge({ knowledgeBase: KNOWLEDGE_BASE }, name);
        console.log('none', JSON.stringify([none.access, none.notes]));
        expect(none).toMatchObject({ access: 'none', article: null });
        expect(none.notes.join()).toContain('Cannot read');
        expect(link).toMatch(/^[0-9a-f]{32}$/);
        expect(await check.knowledge({ knowledgeBase: base }, 'admin')).toMatchObject({ access: 'contribute', byRole: true });
    }, 180000);

    it('explains hold_reason on an incident that is on hold and on one that is not', async () => {
        const behavior = new FieldBehavior(live.instance), held = await behavior.explain('incident', incident, 'hold_reason');
        console.log('held', JSON.stringify(held));
        expect(held).toMatchObject({ mandatory: { onForm: 'yes' }, hidden: { onForm: 'no' } });
        await table.patch('incident', incident, { state: '2', hold_reason: '' });
        const free = await behavior.explain('incident', incident, 'hold_reason');
        console.log('free', JSON.stringify([free.mandatory, free.hidden, free.effects.filter(effect => effect.source === 'ui_policy')]));
        expect(free).toMatchObject({ mandatory: { onForm: 'no' }, hidden: { onForm: 'yes' } });
        await expect(behavior.explain('incident', incident, 'nexit_no_field')).rejects.toThrow(/no field/);
    }, 180000);

    it('finds names that a write would drop', async () => {
        const result = await new FieldBehavior(live.instance).checkFields('sys_ui_policy', { condition: 'active=true', conditions: 'Active = true .and. Priority = 1', short_description: 'x' });
        console.log('fields', JSON.stringify(result));
        expect(result).toMatchObject({ unknown: [{ name: 'condition', suggestions: expect.arrayContaining(['conditions']) }], displayConditions: ['conditions'] });
    }, 60000);
});
