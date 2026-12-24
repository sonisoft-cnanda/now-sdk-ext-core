import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { MarkerScriptRunner } from '../../../../src/sn/script/internal/MarkerScriptRunner';
import { BackgroundScriptExecutor, ScriptExecutionOutputLine } from '../../../../src/sn/BackgroundScriptExecutor';
import type { BackgroundScriptExecutionResult } from '../../../../src/sn/BackgroundScriptExecutor';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { denyLayer, installPolicy, resetPolicyForTests } from '../../../../src/policy/Policy';
import { isPolicyRefusal, refusalFor } from '../../../../src/policy/PolicyRefusal';
import { ScriptStoppedError } from '../../../../src/exception/ScriptStoppedError';
import { ScriptScopeError } from '../../../../src/exception/ScriptScopeError';
import { decodeScriptOutput } from '../../../../src/util/ScriptOutput';

const M = 'NEX_PROBE:';
const output = (scriptLines: string[], consoleLines: string[] = []): BackgroundScriptExecutionResult => ({
    raw: '', result: '', rawResult: '', affectedRecords: '', consoleResult: consoleLines, scriptResults: scriptLines.map(line => new ScriptExecutionOutputLine(line))
});
const instance = new ServiceNowInstance({ alias: 'unit-test' });

describe('MarkerScriptRunner.extract', () => {
    it('parses the marker from scriptResults, decoding entities and <BR/>', () => {
        expect(MarkerScriptRunner.extract(output([`${M}{&quot;q&quot;:&quot;a\\&quot;b&lt;c&gt;&amp;d&quot;}<BR/>`]), M)).toEqual({ status: 'ok', envelope: { q: 'a"b<c>&d' } });
    });
    it('falls back to consoleResult', () => expect(MarkerScriptRunner.extract(output(['x'], [`*** Script: ${M}{"a":1}`]), M)).toEqual({ status: 'ok', envelope: { a: 1 } }));
    it('takes the last marker line, and keeps a marker inside a value', () => {
        expect(MarkerScriptRunner.extract(output([`${M}{"a":1}`, 'noise', `${M}{"a":"${M}2"}`]), M)).toEqual({ status: 'ok', envelope: { a: `${M}2` } });
    });
    it('tells a missing marker from bad JSON', () => {
        expect(MarkerScriptRunner.extract(output(['nothing']), M)).toEqual({ status: 'no_marker' });
        expect(MarkerScriptRunner.extract(output([`${M}{"a":`]), M)).toEqual({ status: 'malformed_json' });
        // An earlier good line does not stand in for a broken final answer.
        expect(MarkerScriptRunner.extract(output([`${M}{"a":1}`, `${M}{"a":`]), M)).toEqual({ status: 'malformed_json' });
    });
});

describe('decodeScriptOutput', () => {
    it('decodes once, so a printed entity survives', () => expect(decodeScriptOutput('&amp;lt;b&amp;gt; &#39;x&apos;<br>')).toBe("&lt;b&gt; 'x'"));
});

describe('MarkerScriptRunner.literal', () => {
    it('escapes the line separators ES5 refuses in strings', () => {
        expect(MarkerScriptRunner.literal('a\u2028b\u2029"')).toBe('"a\\u2028b\\u2029\\""');
        expect(() => MarkerScriptRunner.literal(undefined)).toThrow(/JSON/);
    });
});

describe('MarkerScriptRunner.run', () => {
    const script = `gs.print('${M}' + JSON.stringify({ n: 1 }));`;
    let execute: jest.SpiedFunction<BackgroundScriptExecutor['executeScript']>;
    beforeEach(() => { execute = jest.spyOn(BackgroundScriptExecutor.prototype, 'executeScript').mockResolvedValue(output([`${M}{"n":1}`])); });
    afterEach(() => { jest.restoreAllMocks(); resetPolicyForTests(); });

    it('runs in global by default and returns the envelope', async () => {
        const result = await new MarkerScriptRunner(instance).run<{ n: number }>({ script, marker: M });
        expect(result).toMatchObject({ status: 'ok', envelope: { n: 1 } });
        expect(execute).toHaveBeenCalledWith(script, 'global', instance, {});
    });
    it('refuses a declared write before sending; without the declaration it runs', async () => {
        installPolicy([denyLayer('test', ['write'])]);
        const error = await new MarkerScriptRunner(instance).run({ script, marker: M, declaredVerbs: ['write'] }).catch((e: unknown) => e);
        expect(isPolicyRefusal(error)).toBe(true);
        expect(execute).not.toHaveBeenCalled();
        await new MarkerScriptRunner(instance).run({ script, marker: M });
        expect(execute).toHaveBeenCalledTimes(1);
    });
    it('passes policy refusals and scope errors through unchanged', async () => {
        for (const error of [refusalFor('execute', 'test'), new ScriptScopeError({ scope: 'x', reason: 'SCOPE_NOT_FOUND', problem: 'p', remediation: 'r' })]) {
            execute.mockRejectedValueOnce(error);
            await expect(new MarkerScriptRunner(instance).run({ script, marker: M })).rejects.toBe(error);
        }
    });
    it('reads the answer of a script that completed although it was stopped, and passes every other stop on', async () => {
        const stopped = (status: 'finished' | 'cancelled' | 'not_confirmed') => new ScriptStoppedError({ reason: 'timeout', timeoutMs: 1000, cancel: { status, message: '' }, ...(status === 'finished' ? { result: output([`${M}{"n":2}`]) } : {}) });
        execute.mockRejectedValueOnce(stopped('finished'));
        expect(await new MarkerScriptRunner(instance).run({ script, marker: M })).toMatchObject({ status: 'ok', envelope: { n: 2 } });
        for (const status of ['cancelled', 'not_confirmed'] as const) {
            const error = stopped(status);
            execute.mockRejectedValueOnce(error);
            await expect(new MarkerScriptRunner(instance).run({ script, marker: M })).rejects.toBe(error);
        }
    });
    it.each([[{ script: ' ', marker: M }], [{ script, marker: 'nope' }], [{ script: 'gs.print(1)', marker: M }], [{ script, marker: M, scope: ' ' }]])('rejects invalid options %#', async options => {
        await expect(new MarkerScriptRunner(instance).run(options)).rejects.toThrow();
        expect(execute).not.toHaveBeenCalled();
    });
});
