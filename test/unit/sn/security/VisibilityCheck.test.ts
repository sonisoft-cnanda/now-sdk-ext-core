import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { VisibilityCheck } from '../../../../src/sn/security/VisibilityCheck';

const hex = (digit: string): string => digit.repeat(32);
const USER = hex('a'), ITEM = hex('b'), BASE = hex('c'), ARTICLE = hex('d'), YES = hex('1'), NO = hex('2');
type Row = Record<string, string>;
let tables: Record<string, Row[]>, run: jest.SpiedFunction<MarkerScriptRunner['run']>;
let check: VisibilityCheck;
const yes = { id: YES, name: 'yes' }, no = { id: NO, name: 'no' };
const answers = (envelope: object | undefined, output: string[] = []) => run.mockResolvedValue({ status: envelope ? 'ok' : 'no_marker', envelope, raw: { platformError: null, output } } as never);
const catalog = (visible: unknown, availableFor: object[] = [], notAvailableFor: object[] = []) => ({ visible, matched: [YES], lists: { availableFor, notAvailableFor } });
const knowledge = (summary: unknown, lists: object = {}) => ({ summary, matched: [YES], lists: { canRead: [], cannotRead: [], canContribute: [], cannotContribute: [], articleCanRead: [], articleCannotRead: [], ...lists } });

beforeEach(() => {
    tables = {
        sys_user: [{ sys_id: USER, user_name: 'abel.tuter' }], sc_cat_item: [{ sys_id: ITEM, name: 'Laptop', active: 'true' }], kb_knowledge_base: [{ sys_id: BASE, title: 'IT', active: 'true' }],
        kb_knowledge: [{ sys_id: ARTICLE, number: 'KB1', short_description: 'a', workflow_state: 'published', kb_knowledge_base: BASE, roles: '', can_read_user_criteria: '', cannot_read_user_criteria: '' }]
    };
    jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string) => Promise.resolve({ status: 200, bodyObject: { result: tables[table] } })) as never);
    run = jest.spyOn(MarkerScriptRunner.prototype, 'run');
    check = new VisibilityCheck(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());

describe('catalogItem', () => {
    it.each<[string, object, boolean, RegExp | undefined]>([
        ['a met criterion shows it', catalog(true, [yes, no]), true, undefined],
        ['no criteria show it', catalog(true), true, undefined],
        ['no met criterion hides it', catalog(false, [no]), false, /no criterion under Available for/],
        ['Not available for goes first', catalog(false, [yes], [yes]), false, /Not available for, which goes before/],
        ['hidden although criteria would show it', catalog(false, [yes]), false, /would show it.*roles on the item/],
        ['shown although criteria would hide it', catalog(true, [no]), true, /would hide it.*admin/]
    ])('%s', async (_name, envelope, visible, note) => {
        answers(envelope);
        const result = await check.catalogItem('Laptop', 'abel.tuter');
        expect(result.visible).toBe(visible);
        if (note) expect(result.notes.join()).toMatch(note);
        else expect(result.notes).toEqual([]);
    });
    it('changes nothing, and names a criterion whose script failed', async () => {
        answers(catalog(false, [no]), [`Script execution error: Script Identifier: user_criteria.${NO}`]);
        const result = await check.catalogItem(ITEM, USER);
        expect(result.availableFor).toEqual([{ sysId: NO, name: 'no', matches: null }]);
        expect(result.notes.join()).toContain('"no" failed');
        expect(run.mock.calls[0][0].declaredVerbs).toEqual([]);
        expect(() => new Function(run.mock.calls[0][0].script)).not.toThrow();
    });
    it('says that an item is not active, and refuses unusable answers', async () => {
        tables['sc_cat_item'][0]['active'] = 'false';
        answers(catalog(true));
        expect((await check.catalogItem(ITEM, USER)).notes[0]).toContain('not active');
        answers(catalog('yes'));
        await expect(check.catalogItem(ITEM, USER)).rejects.toThrow(/no usable answer/);
        answers(undefined);
        await expect(check.catalogItem(ITEM, USER)).rejects.toThrow(/no readable answer/);
        answers(catalog(true, Array.from({ length: 101 }, () => no)));
        await expect(check.catalogItem(ITEM, USER)).rejects.toThrow(/more than 100/);
    });
    it('needs one item and one user, by usable names', async () => {
        await expect(check.catalogItem('a^ORb', USER)).rejects.toThrow(/not usable/);
        tables['sc_cat_item'].push({ sys_id: NO, name: 'Laptop', active: 'true' });
        await expect(check.catalogItem('Laptop', USER)).rejects.toThrow(/use the sys_id/);
        tables['sys_user'] = [];
        await expect(check.catalogItem('Laptop', USER)).rejects.toThrow(/no sys_user/);
        expect(run).not.toHaveBeenCalled();
    });
});

describe('knowledge', () => {
    it.each([[0, 'contribute', true], [1, 'read', false], [2, 'contribute', false], [3, 'none', false], [4, 'none', false], [5, 'none', false]])('summary %d is %s', async (summary, access, byRole) => {
        answers(knowledge(summary));
        expect(await check.knowledge({ knowledgeBase: 'IT' }, USER)).toMatchObject({ access, byRole, article: null, articleCriteria: null });
        expect(run.mock.calls[0][0].script).toContain(`new KBDiagnostics(false, USER, "${BASE}")`);
    });
    it.each([[undefined], [null], [6], ['x']])('summary %s is no answer', async summary => {
        answers(knowledge(summary));
        await expect(check.knowledge({ knowledgeBase: 'IT' }, USER)).rejects.toThrow(/no usable answer/);
    });
    it('explains an article, with its own criteria, state and roles', async () => {
        Object.assign(tables['kb_knowledge'][0], { workflow_state: 'draft', roles: 'itil', cannot_read_user_criteria: YES });
        answers(knowledge(4, { canRead: [yes], articleCannotRead: [yes] }));
        const result = await check.knowledge({ article: 'kb1' }, USER);
        expect(result).toMatchObject({ access: 'none', article: { number: 'KB1', state: 'draft' }, articleCriteria: { cannotRead: [{ matches: true }] } });
        for (const part of ['Cannot read criterion', 'state "draft"', 'roles itil']) expect(result.notes.join()).toContain(part);
        expect(run.mock.calls[0][0].script).toContain(`listed("${YES}")`);
    });
    it('takes the published version of an article', async () => {
        tables['kb_knowledge'].unshift({ ...tables['kb_knowledge'][0], sys_id: NO, workflow_state: 'draft' });
        answers(knowledge(1));
        expect((await check.knowledge({ article: 'KB1' }, USER)).article?.sysId).toBe(ARTICLE);
        await expect(check.knowledge({ article: 'x^y' }, USER)).rejects.toThrow(/number or sys_id/);
        tables['kb_knowledge'] = [];
        await expect(check.knowledge({ article: 'KB1' }, USER)).rejects.toThrow(/no article/);
    });
});
