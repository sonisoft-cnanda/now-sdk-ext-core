import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BackgroundScriptExecutor, detectPlatformScriptError, isCancelledByPlatform } from '../../../../src/sn/BackgroundScriptExecutor';
import type { BackgroundScriptRunOptions } from '../../../../src/sn/BackgroundScriptExecutor';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import { OwnTransactionCanceller } from '../../../../src/sn/transaction/OwnTransactionCanceller';
import { ScriptStoppedError, isScriptStoppedError } from '../../../../src/exception/ScriptStoppedError';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { ServiceNowRequest } from '../../../../src/comm/http/ServiceNowRequest';
import type { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { isPolicyRefusal, refusalFor } from '../../../../src/policy/PolicyRefusal';
import { classify } from '../../../../src/policy/internal/Classify';

const EXECUTION = '0123456789abcdef0123456789abcdef';
const page = (output: string, link = ''): string => `<HTML><BODY>${link}<HR/><PRE>${output}</PRE></BODY></HTML>`;
const LINK = `<a href="sys_script_execution_history.do?sys_id=${EXECUTION}">x</a>`;
const CANCEL_XML = '<?xml version="1.0"?><xml><message text="Transaction successfully cancelled"/></xml>';
const reply = (data: string, status = 200) => ({ status, data, headers: { 'x-is-logged-in': 'true' } }) as never;

let get: jest.SpiedFunction<ServiceNowRequest['get']>, post: jest.SpiedFunction<ServiceNowRequest['post']>;
let instance: ServiceNowInstance, executor: BackgroundScriptExecutor;
let cancelReply: () => Promise<never>;
const cancels = (): HTTPRequest[] => get.mock.calls.map(([request]) => request).filter(({ path }) => path === '/cancel_my_transaction.do');
const form = (): Record<string, string> => Object.fromEntries((post.mock.calls[0][0].body as URLSearchParams).entries());
const run = (options?: BackgroundScriptRunOptions) => executor.executeScript('gs.print(1)', 'global', instance, options);
const pending = () => { let settle!: { resolve: (value: never) => void; reject: (error: Error) => void }; post.mockReturnValue(new Promise((resolve, reject) => { settle = { resolve, reject }; })); return settle; };
const stopped = async (promise: Promise<unknown>): Promise<ScriptStoppedError> => {
    const error = await promise.then(() => undefined, (e: unknown) => e);
    expect(isScriptStoppedError(error)).toBe(true);
    return error as ScriptStoppedError;
};

beforeEach(() => {
    SessionManager.resetInstance();
    instance = new ServiceNowInstance({ alias: 'unit-test' });
    cancelReply = () => Promise.resolve(reply(CANCEL_XML));
    get = jest.spyOn(ServiceNowRequest.prototype, 'get').mockImplementation((request: HTTPRequest) => request.path === '/cancel_my_transaction.do'
        ? cancelReply() : Promise.resolve(reply('<input name="sysparm_ck" type="hidden" value="tok">')));
    post = jest.spyOn(ServiceNowRequest.prototype, 'post').mockResolvedValue(reply(page('*** Script: 1', LINK)));
    jest.spyOn(TableAPIRequest.prototype, 'get').mockResolvedValue({ status: 200, bodyObject: { result: [{ sys_id: 'global', scope: 'global', name: 'Global' }] } } as never);
    executor = new BackgroundScriptExecutor(instance, 'global');
});
afterEach(() => jest.restoreAllMocks());

describe('run options', () => {
    it('the default form is unchanged, and no cancel is ever sent', async () => {
        const result = await run();
        expect(form()).toEqual({ script: 'gs.print(1)', sysparm_ck: 'tok', runscript: 'Run script', sys_scope: 'global', record_for_rollback: 'off', quota_managed_transaction: 'off' });
        expect(result).toMatchObject({ executionHistoryId: EXECUTION, rollbackRequested: false, platformError: null, cancelledByPlatform: false });
        expect(cancels()).toEqual([]);
    });
    it('sends each option only when true', async () => {
        await run({ recordForRollback: true, quotaManagedTransaction: true, sandbox: false });
        expect(form()).toMatchObject({ record_for_rollback: 'on', quota_managed_transaction: 'on' });
        expect(form()).not.toHaveProperty('sandbox');
        post.mockClear();
        await run({ sandbox: true, scriptlet: true });
        expect(form()).toMatchObject({ sandbox: 'on', scriptlet: 'on', record_for_rollback: 'off' });
    });
    it('reports rollbackRequested, but not for a sandbox run', async () => {
        expect((await run({ recordForRollback: true })).rollbackRequested).toBe(true);
        expect((await run({ recordForRollback: true, sandbox: true })).rollbackRequested).toBe(false);
    });
    it('a page without a history link gives null', async () => {
        post.mockResolvedValue(reply(page('*** Script: 1')));
        expect((await run()).executionHistoryId).toBeNull();
    });
    it.each([[{ sandbox: 'yes' }], [{ timeoutMs: 999 }], [{ timeoutMs: 1500.5 }], [{ timeoutMs: 14_400_001 }], [{ cancelWaitMs: -1 }], [{ cancelWaitMs: 60_001 }]])('rejects %j before any request', async options => {
        await expect(run(options as BackgroundScriptRunOptions)).rejects.toThrow(/must be a/);
        expect(get).not.toHaveBeenCalled();
    });
});

describe('a run recorded for rollback', () => {
    // A real page (dev528548): the <div> of affected records is never closed, so <PRE> is inside it.
    const recorded = `[0:00:00.092] <HTML><BODY>Script completed in scope global: script<HR/>Script execution history and recovery <A target='blank' HREF='sys_script_execution_history.do?sys_id=${EXECUTION}'>available here</A>
<div id='affected_record_summary'><table><thead><tr style='text-align: left;'><th>Operation</th><th>Table</th><th style='text-align: right;'>Row Count</th></tr></thead><tbody><tr><td style='color: #278efc;'>insert</td><td>cmn_location</td><td style='text-align: right;'><a href='sys_rollback_sequence_list.do?sysparm_query=context=${EXECUTION}^target_class_name=cmn_location^operation=insert' target='blank'>1</a></td></tr></tbody></table><HR/><PRE>[CacheFlushLog] event=cmn_location, count=1, ms=0: Flushing catalog cmn_location<BR/>*** Script: made 1 a&quot;b&lt;c&gt;&amp;d<BR/></PRE><HR/></BODY></HTML>`;
    it('keeps the script output, and the affected records without it', async () => {
        post.mockResolvedValue(reply(recorded));
        const result = await run({ recordForRollback: true });
        expect(result.executionHistoryId).toBe(EXECUTION);
        expect(result.consoleResult.join('')).toContain('made 1 a&quot;b&lt;c&gt;&amp;d');
        const affected = JSON.stringify(result.affectedRecords);
        expect(affected).toContain('cmn_location');
        expect(affected).not.toContain('made 1');
    });
    it('a marker line is readable on such a page', async () => {
        post.mockResolvedValue(reply(recorded.replace('made 1 a&quot;b&lt;c&gt;&amp;d', 'NEX_PROBE:{&quot;a&quot;:&quot;b&lt;c&quot;}')));
        expect(await new MarkerScriptRunner(instance).run({ script: "gs.print('NEX_PROBE:' + 1)", marker: 'NEX_PROBE:', recordForRollback: true }))
            .toMatchObject({ status: 'ok', envelope: { a: 'b<c' }, executionId: EXECUTION });
        expect(form().record_for_rollback).toBe('on');
    });
});

describe('output', () => {
    // A real page (dev528548) of: gs.print("one"); gs.print('two <b>&"q"'); gs.info("three\\nfour"); gs.print("  {&lt;}")
    const real = '*** Script: one<BR/>*** Script: two &lt;b&gt;&amp;&quot;q&quot;<BR/>*** Script: three\nfour<BR/>*** Script:   {&amp;lt;}<BR/>';
    it('is one plain line per line, with indentation and printed entities kept', async () => {
        post.mockResolvedValue(reply(page(real)));
        expect((await run()).output).toEqual(['one', 'two <b>&"q"', 'three', 'four', '  {&lt;}']);
    });
    it('keeps platform lines and blank lines between, and is empty for no output', async () => {
        post.mockResolvedValue(reply(page('[CacheFlushLog] x<BR/>*** Script: a<BR/><BR/>*** Script: b<BR/>')));
        expect((await run()).output).toEqual(['[CacheFlushLog] x', 'a', '', 'b']);
        post.mockResolvedValue(reply(page('')));
        expect((await run()).output).toEqual([]);
    });
    it('a marker line is found when more is printed after it on the same page line', async () => {
        post.mockResolvedValue(reply(page('*** Script: NEX_PROBE:{&quot;a&quot;:&quot;&amp;lt;&quot;}<BR/>[Log] later<BR/>')));
        expect(await new MarkerScriptRunner(instance).run({ script: "gs.print('NEX_PROBE:' + 1)", marker: 'NEX_PROBE:' })).toMatchObject({ status: 'ok', envelope: { a: '&lt;' } });
    });
    it('a platform error after printed lines on the same page line is still found', async () => {
        post.mockResolvedValue(reply(page('*** Script: started<BR/>Script execution error: boom<BR/>')));
        expect((await run()).platformError).toBe('Script execution error: boom');
    });
});

describe('output detectors', () => {
    it.each([
        ['Script execution error: Script Identifier: null.null.script, Error Description: x', true], ['Script compilation error: missing ;', true], ['Javascript compiler exception: x', true],
        ['Evaluator: com.glide.script.RhinoEcmaError: "x" is not defined', true], ['KittyScript validation failed for x with error: y', true], ['Evaluator.evaluateString() problem: x', true],
        ['ok\nScript execution error: late<BR/>', true], ['*** Script: Evaluator: com.glide.script.RhinoEcmaError: x', false], ['*** Script: TypeError: x', false], ['Evaluator: com.glide.Done', false], ['', false]
    ])('platform error in %j: %s', (output, found) => expect(detectPlatformScriptError(output) !== null).toBe(found));
    it.each([['Transaction cancelled: maximum execution time exceeded', true], [' Transaction cancelled<BR/>', true], ['*** Script: Transaction cancelled', false], ['Transaction cancelled\n*** Script: more', false], ['', false]])('cancelled %j: %s',
        (output, expected) => expect(isCancelledByPlatform(output)).toBe(expected));
    it('recognises a cancelled run with markup around the line, and stays fast on a hostile page', () => {
        expect(executor.parseScriptResult('<HTML><BODY>Transaction cancelled: user request<BR/></BODY></HTML>').cancelledByPlatform).toBe(true);
        const started = Date.now();
        try { executor.parseScriptResult(`x${'<'.repeat(200_000)}`); } catch { /* the XML parser refuses it; only the time matters */ }
        expect(Date.now() - started).toBeLessThan(3000);
    });
    it('a failed script is reported, not thrown', async () => {
        post.mockResolvedValue(reply(page('Script execution error: boom', LINK)));
        expect((await run()).platformError).toContain('boom');
    });
});

describe('timeout and abort', () => {
    it('a script that finishes in time returns normally and leaves no timer', async () => {
        const controller = new AbortController();
        expect((await run({ timeoutMs: 1000, signal: controller.signal })).executionHistoryId).toBe(EXECUTION);
        controller.abort();
        expect(cancels()).toEqual([]);
    });
    it('a failure before the stop is the usual error', async () => {
        post.mockRejectedValue(new Error('socket hang up'));
        await expect(run({ timeoutMs: 1000 })).rejects.toThrow('Error executing script: socket hang up');
        expect(cancels()).toEqual([]);
    });
    it('timeout, then the cancellation line: cancelled', async () => {
        const request = pending();
        cancelReply = () => { request.resolve(reply('Transaction cancelled: user request')); return Promise.resolve(reply(CANCEL_XML)); };
        const error = await stopped(run({ timeoutMs: 1000 }));
        expect(error).toMatchObject({ reason: 'timeout', timeoutMs: 1000, cancel: { status: 'cancelled', message: 'Transaction successfully cancelled' } });
        expect(error.message).toContain('Anything it wrote before that stays');
        expect(cancels()).toEqual([expect.objectContaining({ method: 'GET', query: { sysparm_output: 'xml' } })]);
    });
    it('abort, then the normal page: finished, with the output', async () => {
        const request = pending(), controller = new AbortController();
        cancelReply = () => { request.resolve(reply(page('*** Script: done', LINK))); return Promise.resolve(reply(CANCEL_XML)); };
        const promise = stopped(run({ signal: controller.signal, recordForRollback: true }));
        setTimeout(() => controller.abort(), 20);
        expect(await promise).toMatchObject({ reason: 'interrupt', cancel: { status: 'finished' }, result: { executionHistoryId: EXECUTION, rollbackRequested: true } });
    });
    it.each([['silence', () => undefined], ['an error page', (r: ReturnType<typeof pending>) => r.resolve(reply('<html>oops</html>', 500))], ['an unreadable page', (r: ReturnType<typeof pending>) => r.resolve(reply('x<<<<'))], ['a dropped request', (r: ReturnType<typeof pending>) => r.reject(new Error('reset'))]])(
        '%s after an accepted cancel: not_confirmed, and the message says it may still run', async (_name, settle) => {
            const request = pending();
            cancelReply = () => { settle(request); return Promise.resolve(reply(CANCEL_XML)); };
            const error = await stopped(run({ timeoutMs: 1000, cancelWaitMs: 20 }));
            expect(error.cancel.status).toBe('not_confirmed');
            expect(error.message).toMatch(/may still be running.*killTransaction/);
        });
    it('a cancel that fails: failed; the script ending anyway still counts', async () => {
        pending();
        cancelReply = () => Promise.reject(new Error('502'));
        expect((await stopped(run({ timeoutMs: 1000, cancelWaitMs: 0 }))).cancel).toEqual({ status: 'failed', message: '502' });
        const request = pending();
        cancelReply = () => { request.resolve(reply('Transaction cancelled')); return Promise.reject(new Error('502')); };
        expect((await stopped(run({ timeoutMs: 1000 }))).cancel.status).toBe('cancelled');
    });
    it('an aborted signal sends nothing', async () => {
        await expect(run({ signal: AbortSignal.abort() })).rejects.toThrow(/nothing was sent/);
        expect(get).not.toHaveBeenCalled();
    });
});

describe('executeScriptAuto', () => {
    let trigger: jest.SpiedFunction<BackgroundScriptExecutor['executeScriptViaTrigger']>;
    beforeEach(() => { trigger = jest.spyOn(executor, 'executeScriptViaTrigger').mockResolvedValue({ success: true } as never); });
    it('falls back to sys_trigger without options, but not for a rollback, the sandbox, a stop or an abort', async () => {
        post.mockRejectedValue(new Error('page unavailable'));
        await executor.executeScriptAuto('gs.print(1)');
        expect(trigger).toHaveBeenCalledTimes(1);
        for (const options of [{ recordForRollback: true }, { sandbox: true }]) await expect(executor.executeScriptAuto('gs.print(1)', 'global', options)).rejects.toThrow('page unavailable');
        await expect(executor.executeScriptAuto('gs.print(1)', 'global', { signal: AbortSignal.abort() })).rejects.toThrow(/nothing was sent/);
        pending();
        await stopped(executor.executeScriptAuto('gs.print(1)', 'global', { timeoutMs: 1000, cancelWaitMs: 0 }));
        expect(trigger).toHaveBeenCalledTimes(1);
    });
});

describe('OwnTransactionCanceller', () => {
    it('needs no permission: the request classifies as a read', async () => {
        expect(await new OwnTransactionCanceller(instance).cancel()).toEqual({ status: 'sent', message: 'Transaction successfully cancelled' });
        expect(classify(cancels()[0]).verbs).toEqual([]);
        expect(classify({ method: 'GET', path: '/cancel_my_transaction.do', headers: null, body: null, query: null }).verbs).toEqual([]);
    });
    it('an answer without a message, or an HTTP failure, is failed; only a policy refusal is thrown', async () => {
        cancelReply = () => Promise.resolve(reply('<xml/>'));
        expect((await new OwnTransactionCanceller(instance).cancel()).status).toBe('failed');
        cancelReply = () => Promise.reject(new Error('boom'));
        expect(await new OwnTransactionCanceller(instance).cancel()).toEqual({ status: 'failed', message: 'boom' });
        cancelReply = () => Promise.reject(refusalFor('write', 'test'));
        expect(isPolicyRefusal(await new OwnTransactionCanceller(instance).cancel().catch((e: unknown) => e))).toBe(true);
    });
});
