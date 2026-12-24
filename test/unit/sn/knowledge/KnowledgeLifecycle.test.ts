import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { KnowledgeManager } from '../../../../src/sn/knowledge/KnowledgeManager';
import { buildLifecycleScript, isLifecycleEnvelope, lifecycleResult } from '../../../../src/sn/knowledge/KnowledgeLifecycle';
import type { KnowledgeLifecycleAction, KnowledgeLifecycleEnvelope } from '../../../../src/sn/knowledge/KnowledgeLifecycle';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import type { MarkerScriptOptions } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { requirementForScript } from '../../../../src/policy/ScanScript';

const ID = 'a'.repeat(32), NEW = 'b'.repeat(32), REP = 'c'.repeat(32);
const ACTIONS: KnowledgeLifecycleAction[] = ['checkout', 'publish', 'retire', 'republish', 'recall'];
const row = (state: string, extra: object = {}) => ({ sys_id: ID, number: 'KB001', workflow_state: state, version: NEW, latest: 'true', ...extra });
const snap = (state: string, sysId = ID) => ({ sysId, number: 'KB001', version: '1.0', state, latest: true });
const facts = (before: string, extra: Partial<KnowledgeLifecycleEnvelope> = {}): KnowledgeLifecycleEnvelope => ({
    found: true, user: 'admin', before: snap(before), versioning: true, block: false, allowed: true, ran: true, ...extra
});

let get: jest.SpiedFunction<TableAPIRequest['get']>, put: jest.SpiedFunction<TableAPIRequest['put']>, post: jest.SpiedFunction<TableAPIRequest['post']>;
let run: jest.SpiedFunction<MarkerScriptRunner['run']>;
let manager: KnowledgeManager;
const rows = (...result: object[]) => get.mockResolvedValue({ status: 200, bodyObject: { result } } as never);
const answers = (envelope: unknown, status = 'ok') => run.mockResolvedValue({ status, envelope, raw: {} } as never);
const sent = (): MarkerScriptOptions => run.mock.calls[0][0];

beforeEach(() => {
    get = jest.spyOn(TableAPIRequest.prototype, 'get');
    put = jest.spyOn(TableAPIRequest.prototype, 'put').mockResolvedValue({ status: 200, bodyObject: { result: row('draft') } } as never);
    post = jest.spyOn(TableAPIRequest.prototype, 'post').mockResolvedValue({ status: 201, bodyObject: { result: row('draft') } } as never);
    run = jest.spyOn(MarkerScriptRunner.prototype, 'run');
    manager = new KnowledgeManager(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());

describe('publishArticle', () => {
    it('runs the platform publish method and never writes workflow_state through the Table API', async () => {
        rows(row('draft'));
        answers(facts('draft', { process: { type: 'flow', name: 'Instant' }, after: snap('published') }));
        await manager.publishArticle(ID);
        expect(put).not.toHaveBeenCalled();
        expect(sent().script).toContain('new global.KnowledgeUIAction().publish(gr)');
        expect(sent()).toMatchObject({ declaredVerbs: ['write'], recordForRollback: true });
    });
    it('returns an article sent for review instead of throwing', async () => {
        get.mockResolvedValueOnce({ status: 200, bodyObject: { result: [row('draft')] } } as never).mockResolvedValueOnce({ status: 200, bodyObject: { result: [row('review')] } } as never);
        answers(facts('draft', { process: { type: 'flow' }, after: snap('review') }));
        expect((await manager.publishArticle(ID)).workflow_state).toBe('review');
    });
    it.each([
        ['wrong state, without a script', 'published', undefined, /must be draft/],
        ['no publish process', 'draft', { allowed: false, ran: false, process: { type: 'none' as const } }, /no publish flow or workflow/],
        ['duplicates', 'draft', { allowed: false, ran: false, duplicates: true }, /Duplicate articles/],
        ['the platform says no', 'draft', { allowed: false, ran: false }, /does not allow admin to publish/],
        ['unchanged', 'draft', { after: snap('draft') }, /still 'draft'/],
        ['the method threw', 'draft', { after: snap('draft'), error: 'boom' }, /boom/]
    ])('throws when %s', async (_name, state, envelope, message) => {
        rows(row(state));
        if (envelope) answers(facts(state, envelope));
        await expect(manager.publishArticle(ID)).rejects.toThrow(message);
        expect(run).toHaveBeenCalledTimes(envelope ? 1 : 0);
        expect(put).not.toHaveBeenCalled();
    });
});

describe('runLifecycle and previewLifecycle', () => {
    it.each(ACTIONS)('%s is refused from a state outside its list without a script', async action => {
        rows(row('outdated'));
        expect(await manager.runLifecycle(action, ID)).toMatchObject({ status: 'refused', ok: false, allowed: false, refusal: { code: 'wrong_state' }, after: null });
        expect(await manager.previewLifecycle(action, ID)).toMatchObject({ allowed: false, refusal: { code: 'wrong_state' } });
        expect(run).not.toHaveBeenCalled();
    });
    it('a preview declares no write and sends no act', async () => {
        rows(row('draft'));
        answers(facts('draft', { ran: false, process: { type: 'flow', name: 'Approval' } }));
        const preview = await manager.previewLifecycle('publish', ID);
        expect(preview).toMatchObject({ allowed: true, refusal: null, process: { type: 'flow', name: 'Approval' } });
        expect(sent().declaredVerbs).toBeUndefined();
        expect(sent().recordForRollback).toBeUndefined();
        expect(sent().script).not.toContain('.publish(gr)');
    });
    it('finds the latest version of a number, and refuses an ambiguous one', async () => {
        rows(row('draft', { sys_id: NEW, latest: 'false' }), row('draft'));
        answers(facts('draft', { after: snap('published') }));
        await manager.runLifecycle('publish', 'KB001');
        expect(sent().script).toContain(`var id = "${ID}"`);
        rows(row('draft', { latest: 'false' }), row('draft', { latest: 'false' }));
        await expect(manager.runLifecycle('publish', 'KB001')).rejects.toThrow(/2 versions and 0 marked latest/);
        rows();
        await expect(manager.runLifecycle('publish', 'KB001')).rejects.toThrow(/not found/);
    });
    it.each([['publish', 'KB1^ORactive=true'], ['publish', ''], ['delete', ID]])('refuses %s %s before any request', async (action, id) => {
        await expect(manager.runLifecycle(action as KnowledgeLifecycleAction, id)).rejects.toThrow();
        expect(get).not.toHaveBeenCalled();
    });
    it('retire with a replacement uses the ByIds method; a replacement is refused elsewhere', async () => {
        rows(row('published'));
        answers(facts('published', { replacement: { enabled: true, valid: true }, after: snap('retired') }));
        expect(await manager.runLifecycle('retire', ID, { replacement: REP })).toMatchObject({ status: 'retired', ok: true });
        expect(sent().script).toContain(`retireKnowledgeWithReplacementByIds(id, "${REP}")`);
        expect(sent().script).not.toContain('retireKnowledgeRecord');
        await expect(manager.runLifecycle('publish', ID, { replacement: REP })).rejects.toThrow(/only for retire/);
    });
    it.each([['no_marker', undefined], ['malformed_json', undefined], ['ok', { found: true, before: snap('draft', NEW), allowed: true }]])('an unreadable answer (%s) is an unknown outcome when acting', async (status, envelope) => {
        rows(row('draft'));
        answers(envelope, status);
        await expect(manager.runLifecycle('publish', ID)).rejects.toThrow(/outcome is unknown/);
        await expect(manager.previewLifecycle('publish', ID)).rejects.toThrow(/Nothing was changed/);
    });
});

describe('lifecycleResult', () => {
    it.each([
        ['publish', 'draft', 'published', 'published', true], ['publish', 'draft', 'review', 'in_review', true], ['publish', 'draft', 'scheduled_publish', 'scheduled', true],
        ['retire', 'published', 'pending_retirement', 'pending_retirement', true], ['retire', 'published', 'retired', 'retired', true],
        ['republish', 'retired', 'published', 'published', true], ['recall', 'review', 'draft', 'draft', true],
        ['publish', 'draft', 'draft', 'unchanged', false], ['publish', 'draft', 'legal_check', 'other_state', false]
    ] as const)('%s from %s to %s is %s', (action, before, after, status, ok) => {
        expect(lifecycleResult(action, facts(before, { after: snap(after) }))).toMatchObject({ status, ok, after: { state: after } });
    });
    it('checkout succeeds only with a new draft record', () => {
        expect(lifecycleResult('checkout', facts('published', { after: snap('published'), made: snap('draft', NEW) }))).toMatchObject({ status: 'checked_out', ok: true, newVersion: { sysId: NEW } });
        expect(lifecycleResult('checkout', facts('published', { after: snap('published'), made: snap('draft') }))).toMatchObject({ status: 'unchanged', ok: false });
        expect(lifecycleResult('checkout', facts('published', { after: snap('published') }))).toMatchObject({ status: 'unchanged' });
    });
    it('an error keeps where the article is now; an unreadable article is failed', () => {
        expect(lifecycleResult('publish', facts('draft', { error: 'x', after: snap('review') }))).toMatchObject({ status: 'failed', after: { state: 'review' } });
        expect(lifecycleResult('publish', facts('draft', { after: null }))).toMatchObject({ status: 'failed', ok: false });
    });
    it.each([
        ['checkout', { versioning: false }, 'versioning_off'], ['checkout', { checkedOut: true }, 'already_checked_out'], ['retire', { block: true }, 'knowledge_block'],
        ['retire', { replacement: { enabled: false, valid: true } }, 'replacement_off'], ['retire', { replacement: { enabled: true, valid: false } }, 'replacement_invalid'],
        ['retire', { before: { ...snap('published'), latest: false } }, 'not_latest'], ['retire', {}, 'not_allowed']
    ] as const)('%s refusal %j is %s', (action, extra, code) => {
        expect(lifecycleResult(action, facts('published', { ...extra, allowed: false, ran: false })).refusal?.code).toBe(code);
    });
});

describe('buildLifecycleScript', () => {
    it.each(ACTIONS)('%s: valid script, checks before it acts, never sets workflow_state; the preview scans as no write', action => {
        const act = buildLifecycleScript(action, ID, true), preview = buildLifecycleScript(action, ID, false);
        for (const script of [act, preview]) {
            expect(() => new Function(script)).not.toThrow();
            expect(script).not.toMatch(/setValue|workflow_state\s*=[^=]/);
            expect(script).toContain(`indexOf(out.before.state) >= 0`);
        }
        expect(act.indexOf('out.allowed =')).toBeLessThan(act.indexOf('out.ran = true'));
        expect(preview).not.toContain('out.ran = true');
        expect(requirementForScript(preview).verbs).toEqual(['execute']);
    });
    it('checks the envelope against the article it was sent for', () => {
        expect(isLifecycleEnvelope({ found: false, user: 'x' }, ID)).toBe(true);
        expect(isLifecycleEnvelope(facts('draft'), ID)).toBe(true);
        for (const bad of [null, {}, { found: true }, facts('draft', { before: snap('draft', NEW) }), { ...facts('draft'), allowed: 'yes' }]) expect(isLifecycleEnvelope(bad, ID)).toBe(false);
    });
});

describe('workflow_state through create and update', () => {
    it.each([[{ workflowState: 'published' }], [{ additionalFields: { workflow_state: 'published' } }]])('createArticle refuses %j', async extra => {
        await expect(manager.createArticle({ shortDescription: 'x', knowledgeBaseSysId: NEW, ...extra })).rejects.toThrow(/created as a draft/);
        expect(post).not.toHaveBeenCalled();
    });
    it.each([[{ workflowState: 'published' }], [{ additionalFields: { workflow_state: 'published' } }]])('updateArticle refuses a change: %j', async extra => {
        rows(row('draft'));
        await expect(manager.updateArticle(ID, { text: 'x', ...extra })).rejects.toThrow(/runLifecycle/);
        expect(put).not.toHaveBeenCalled();
    });
    it('updateArticle accepts the saved state and does not write it', async () => {
        rows(row('draft'));
        await manager.updateArticle(ID, { text: 'x', workflowState: 'draft' });
        expect(put).toHaveBeenCalledWith('kb_knowledge', ID, { text: 'x' });
        put.mockClear();
        expect((await manager.updateArticle(ID, { workflowState: 'draft' })).workflow_state).toBe('draft');
        expect(put).not.toHaveBeenCalled();
    });
});
