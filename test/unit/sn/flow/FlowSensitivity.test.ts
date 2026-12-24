import { readFileSync } from 'node:fs';
import { describe, it, expect } from '@jest/globals';
import { holdsCredentialField, isSensitiveFlowField, maskSensitiveDefinition, maskSensitiveOutputs, sensitiveOutputNames } from '../../../../src/sn/flow/FlowSensitivity';
import { exportDefinitionToManifest, toCreateManifest } from '../../../../src/sn/flow/FlowManifestExporter';

type Rec = Record<string, unknown>;
const SECRET = 'synthetic-value-1';
const M = '[redacted]';
const input = (name: string, value: unknown, type?: string): Rec => ({ name, value: { schemaless: false, schemalessValue: '', value }, ...(type ? { parameter: { type } } : {}) });
const fixture = (file: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'));

describe('isSensitiveFlowField', () => {
    it.each([
        ['pin', [{ type: 'password2' }], true], ['pin', [{ parameter: { type_label: 'Password (2 Way Encrypted)' } }], true],
        ['api_token', [{ type: 'string' }], true], ['pin', [{}], true], ['pin', [undefined], true], ['pin', [], true],
        ['pin', [{ type: 'password2' }, { type: 'string' }], true], ['note', [{ type: 'string' }], false]
    ])('%s %j -> %s', (name, fields, expected) => expect(isSensitiveFlowField(name, ...fields)).toBe(expected));
});

describe('holdsCredentialField', () => {
    it.each([
        ['user_password=x^name=Bob', true], ['name=a^^b^api_token=x', true], [{ user_password: 'x' }, true], [{ value: 'password=x' }, true],
        ['name=user_password', false], ['name=a^^user_password=x', false], ['user_password=^name=Bob', false], [{ user_password: '' }, false], ['plain text', false], [null, false], [3, false]
    ])('%j -> %s', (value, expected) => expect(holdsCredentialField(value)).toBe(expected));
});

describe('maskSensitive export', () => {
    const definition = (): Rec => ({
        name: 'Sub', type: 'subflow', scope: 'global',
        inputs: [{ name: 'pin', type: 'password2', defaultValue: SECRET }, { name: 'count', type: 'integer', defaultValue: '3' }, { name: 'note', type: 'string', defaultValue: 'hello' }],
        outputs: [{ name: 'code', type: 'password2' }],
        flowVariables: [{ name: 'held', type: 'password2' }, { name: 'plain', type: 'string' }],
        actionInstances: [{ order: '1', uiUniqueIdentifier: 'a1', actionTypeSysId: 'a'.repeat(32), inputs: [
            input('pin', SECRET, 'password2'), input('from', '{{subflow.pin}}', 'password2'), input('level', 'info', 'choice'), input('odd', SECRET),
            input('values', `name=Bob^user_password=${SECRET}^^x^city=Rome`, 'template_value')] }],
        subFlowInstances: [{ order: '2', uiUniqueIdentifier: 's2', subflow: { name: 'Other' }, inputs: [input('key2', SECRET, 'password2'), input('note', 'n1', 'string')] }],
        flowLogicInstances: [
            { order: '3', uiUniqueIdentifier: 'l3', flowLogicDefinition: { name: 'Set Flow Variables' }, flowVariables: [{ name: 'held', value: SECRET }, { name: 'plain', value: 'ok' }] },
            { order: '4', uiUniqueIdentifier: 'l4', flowLogicDefinition: { name: 'Assign Subflow Outputs' }, outputsToAssign: [{ name: 'code', value: SECRET }] },
            { order: '5', uiUniqueIdentifier: 'l5', flowLogicDefinition: { name: 'If' }, inputs: [{ name: 'condition_name', value: 'Check' }, { name: 'condition', value: 'a=b' }] }]
    });

    it('masks every password-typed, credential-named or untyped value and keeps the rest', () => {
        const source = definition();
        const before = JSON.stringify(source);
        const result = exportDefinitionToManifest(source, {}, { maskSensitive: true });
        expect(JSON.stringify(result)).not.toContain(SECRET);
        expect(JSON.stringify(source)).toBe(before);
        const { manifest } = result;
        expect(manifest.inputs.map(i => i.defaultValue)).toEqual([M, '3', 'hello']);
        expect(manifest.actions[0].inputs).toEqual({ pin: M, from: '{{subflow.pin}}', level: 'info', odd: M, values: { name: 'Bob', user_password: M, city: 'Rome' } });
        expect(manifest.subflows[0].inputs).toEqual({ key2: M, note: 'n1' });
        expect(manifest.logic.map(l => l.values)).toEqual([{ held: M, plain: 'ok' }, { code: M }, undefined]);
        expect(manifest.logic[2]).toMatchObject({ label: 'Check', condition: 'a=b' });
        expect(result.masked).toEqual(['action 1 input "pin"', 'action 1 input "odd"', 'action 1 input "values" field "user_password"',
            'subflow step 2 input "key2"', 'logic 3 variable "held"', 'logic 4 output "code"', 'subflow input "pin" default']);
    });

    it('does not mask without the option, and refuses origins with it', () => {
        const plain = exportDefinitionToManifest(definition());
        expect(plain.masked).toBeUndefined();
        expect(JSON.stringify(plain)).toContain(SECRET);
        expect(() => exportDefinitionToManifest(definition(), {}, { maskSensitive: true, origins: new Map() })).toThrow(/origins/);
    });

    it('masks trigger inputs but keeps an untyped table and condition', () => {
        const flow = { name: 'F', type: 'flow', triggerInstances: [{ type: 'record_create', inputs: [
            { name: 'table', value: 'incident' }, { name: 'condition', value: 'a=b' }, input('pin', SECRET, 'password2')] }] };
        const { manifest } = exportDefinitionToManifest(flow, {}, { maskSensitive: true });
        expect(manifest.trigger).toEqual({ type: 'record_create', table: 'incident', condition: 'a=b', inputs: { pin: M } });
    });

    it('types variables from sys_hub_flow_variable rows, and masks untyped input maps', () => {
        const rows = [{ name: 'var__m_1', element: 'plain', internal_type: 'string' }];
        const { definition: copy, masked } = maskSensitiveDefinition({
            actionInstances: [{ order: 1, inputs: { x: SECRET, y: '' } }], flowLogicInstances: [{ order: 2, flowVariables: [{ name: 'plain', value: 'ok' }] }]
        }, undefined, rows);
        expect((copy['actionInstances'] as Rec[])[0]['inputs']).toEqual({ x: M, y: '' });
        expect(masked).toEqual(['action 1 input "x"']);
    });

    it.each([
        ['spike A', () => ((fixture('flow-manifest-spike-a.json') as { entries: Record<string, { response: { result: { data: Rec } } }> }).entries['32'].response.result.data)],
        ['spike B', () => (fixture('flow-export-spike-b.json') as { definition: Rec }).definition]
    ])('leaves a real read-back without credentials unchanged: %s', (_name, load) => {
        const masked = exportDefinitionToManifest(load(), {}, { maskSensitive: true });
        expect(masked.masked).toEqual([]);
        expect(toCreateManifest(masked)).toEqual(toCreateManifest(exportDefinitionToManifest(load())));
    });
});

describe('test outputs', () => {
    it('classifies by declared type, name, or absence of a declaration', () => {
        const outputs = { pin: { value: SECRET }, note: { value: 'n' }, extra: 1, my_token: 2 };
        const names = sensitiveOutputNames(outputs, [{ name: 'pin', type: 'password2' }, { name: 'note', type: 'string' }, { name: 'my_token', type: 'string' }]);
        expect(names).toEqual(['pin', 'extra', 'my_token']);
        expect(maskSensitiveOutputs(outputs, names)).toEqual({ pin: M, note: { value: 'n' }, extra: M, my_token: M });
        expect(maskSensitiveOutputs({ a: 1 }, undefined)).toEqual({ a: M });
        expect(maskSensitiveOutputs(null, [])).toBeNull();
        expect(sensitiveOutputNames(null, [])).toEqual([]);
    });
});
