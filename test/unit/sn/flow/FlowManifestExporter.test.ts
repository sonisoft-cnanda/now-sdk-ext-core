/**
 * Unit tests for FlowManifestExporter (NSE-136). Fixtures are real ProcessFlow read-backs from the Phase 0 spike
 * (dev528548): wire.jsonl entry 32 (flow A, in fixtures/flow-manifest-spike-a.json) and entry 127 (flow B: If/Else,
 * nested steps, a flow variable and a stage; trimmed in fixtures/flow-export-spike-b.json). The golden test replays
 * the export of flow A through planFlowFromManifest and compares the planned content patch with wire entry 27.
 */

import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
    FlowManifestExporter,
    exportDefinitionToManifest,
    exportFlowDefinition,
    toCreateManifest,
    trailingStepOrder,
    pillsByOrder,
    logicKeyOf,
    formatFlowExport
} from '../../../../src/sn/flow/FlowManifestExporter';
import type { FlowManifestStepEntry } from '../../../../src/sn/flow/FlowManifestExporter';
import type { FlowManifest } from '../../../../src/sn/flow/authoring/FlowManifest';
import { validateFlowManifest } from '../../../../src/sn/flow/authoring/FlowManifest';
import { withFlowId } from '../../../../src/sn/flow/authoring/FlowManifestPlanner';
import { buildFlowPatchDocument } from '../../../../src/sn/flow/authoring/FlowPatchBuilder';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { HTTPRequest } from '../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { policyRefusal, isPolicyRefusal } from '../../../../src/policy/PolicyRefusal';
import { resetPolicyForTests } from '../../../../src/policy/Policy';

jest.mock('../../../../src/auth/AuthenticationHandlerFactory');
jest.mock('../../../../src/comm/http/RequestHandlerFactory');

type Handler = (request: HTTPRequest) => Promise<IHttpResponse<unknown>>;

class MockRequestHandler {
    get = jest.fn<Handler>();
    post = jest.fn<Handler>();
    put = jest.fn<Handler>();
    delete = jest.fn<Handler>();
}

interface WireEntry {
    method: string;
    path: string;
    query: Record<string, string> | null;
    request: unknown;
    status: number;
    response: unknown;
}

type Definition = Record<string, unknown>;

const WIRE = (JSON.parse(readFileSync(new URL('./fixtures/flow-manifest-spike-a.json', import.meta.url), 'utf8')) as { entries: Record<string, WireEntry> }).entries;
const wire = (index: number): WireEntry => WIRE[String(index)];
const SPIKE_B = JSON.parse(readFileSync(new URL('./fixtures/flow-export-spike-b.json', import.meta.url), 'utf8')) as { definition: Definition };

const FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
const FLOW_B_ID = '46ab7fd593d51b10aacd7bfdfaba108d';
const LOG_UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';
const UPDATE_UI = 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551';
const LOG_ID = '0e0ae8c2531003003bf1d9109ec587c8';
const UPDATE_RECORD_ID = 'baf174c8c3c232002841b63b12d3aee4';
const TAG = 'nexspike-flow-20261221041230';

/** Deep copies, so a test can change a fixture freely. */
const definitionA = (): Definition => structuredClone(((wire(32).response as { result: { data: Definition } }).result.data));
const definitionB = (): Definition => structuredClone(SPIKE_B.definition);

/** The manifest the spike's flow A was created from (FlowManifestCreate.test.ts `manifestA`). */
function manifestA(): FlowManifest {
    return {
        name: `${TAG} A`,
        description: `NSE-108 phase 0 spike (test only, do not promote). ${TAG}`,
        scope: 'global',
        trigger: { type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${TAG}` },
        actions: [
            { order: 1, type: 'Log', inputs: { log_level: 'info', log_message: `${TAG} saw {{Created_1.current.number}}` } },
            { order: 2, type: UPDATE_RECORD_ID, inputs: { record: '{{Created_1.current}}', table_name: 'incident', values: { description: `flow ran ${TAG}` } } }
        ]
    };
}

function reply(body: unknown, status = 200): IHttpResponse<unknown> {
    return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
}

function httpError(status: number): Error {
    return new Error(`Error during request. Status: ${status} Body: {"error":{"message":"x"}}`);
}

function cell(value: string): { display_value: string; value: string } {
    return { display_value: value, value };
}

/** A minimal saved step. */
function action(order: string, ui: string, extra: Definition = {}): Definition {
    return { id: `id-${ui}`, order, uiUniqueIdentifier: ui, parent: '', actionTypeSysId: LOG_ID, actionType: { name: 'Log' }, inputs: [], ...extra };
}

function logic(order: string, ui: string, key: string, extra: Definition = {}): Definition {
    const definitions: Record<string, { id: string; name: string; type: string }> = {
        if: { id: 'af4e1945c3e232002841b63b12d3ae3e', name: 'If', type: 'IF' },
        else: { id: '1f781bf3c32232002841b63b12d3aee6', name: 'Else', type: 'ELSE' },
        'set flow variables': { id: '4f787d1e0f9b0010ecf0cc52ff767ea0', name: 'Set Flow Variables', type: 'SETFLOWVARIABLES' },
        'top level try': { id: 'e9060aa2c3013010ace8b740ad40dd51', name: 'Top Level Try', type: 'TOP_LEVEL_TRY' },
        'top level catch': { id: '35d60003e6022010a5e40cdd1254dd23', name: 'Top Level Catch', type: 'TOP_LEVEL_CATCH' }
    };
    const row = definitions[key] ?? { id: 'f'.repeat(32), name: key, type: key.toUpperCase() };
    return { id: `id-${ui}`, order, uiUniqueIdentifier: ui, parent: '', connectedTo: '', definitionId: row.id, flowLogicDefinition: row, inputs: [], ...extra };
}

function input(name: string, value: string, type = 'string', defaultValue = ''): Definition {
    return { name, value, displayValue: value, parameter: { type, defaultValue } };
}

function flowDefinition(extra: Definition): Definition {
    return { id: 'b'.repeat(32), name: 'Synthetic', scope: 'global', type: 'flow', status: 'draft', active: false, runAs: 'user', ...extra };
}

describe('exportDefinitionToManifest', () => {
    describe('golden: spike flow A (wire entry 32)', () => {
        it('exports the manifest the flow was created from', () => {
            const result = exportDefinitionToManifest(definitionA());
            const expected = manifestA();
            expected.actions[0].type = LOG_ID;
            expect(result.manifest).toEqual({ ...expected, type: 'flow', runAs: 'user' });
            expect(result.unsupported).toEqual([]);
            expect(result.warnings).toEqual([]);
            expect(result.flow).toEqual({ sysId: FLOW_ID, name: `${TAG} A`, type: 'flow', scope: 'global', active: false, status: 'draft' });
        });

        it('writes action types by name with actionTypeBy name', () => {
            const result = exportDefinitionToManifest(definitionA(), {}, { actionTypeBy: 'name' });
            expect(result.manifest.actions?.map(entry => entry.type)).toEqual(['Log', 'Update Record']);
        });

        it('is accepted by validateFlowManifest', () => {
            const normalized = validateFlowManifest(exportDefinitionToManifest(definitionA()).manifest);
            expect(normalized.actions).toHaveLength(2);
            expect(normalized.warnings).toEqual([]);
        });
    });

    describe('trigger', () => {
        it('record trigger lifts table and condition', () => {
            const trigger = exportDefinitionToManifest(definitionA()).manifest.trigger;
            expect(trigger).toEqual({ type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${TAG}` });
        });

        it('keeps a record trigger input that differs from its declared default, and strips a closing ^EQ', () => {
            const definition = definitionA();
            const inputs = (definition['triggerInstances'] as Definition[])[0]['inputs'] as Definition[];
            const extended = inputs.find(entry => entry['name'] === 'run_on_extended');
            extended['value'] = 'true';
            const condition = inputs.find(entry => entry['name'] === 'condition');
            condition['value'] = `short_descriptionSTARTSWITH${TAG}^EQ`;
            const trigger = exportDefinitionToManifest(definition).manifest.trigger;
            expect(trigger).toEqual({ type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${TAG}`, inputs: { run_on_extended: 'true' } });
        });

        it('service_catalog trigger keeps inputs', () => {
            const definition = flowDefinition({
                triggerInstances: [{ id: 't1', name: 'Service Catalog', type: 'service_catalog', inputs: [input('catalog_item', 'c'.repeat(32)), input('blank', '')] }],
                actionInstances: []
            });
            const result = exportDefinitionToManifest(definition);
            expect(result.manifest.trigger).toEqual({ type: 'service_catalog', inputs: { catalog_item: 'c'.repeat(32) } });
            expect(result.unsupported).toEqual([]);
        });

        it('unsupported trigger type is written and reported', () => {
            const definition = flowDefinition({
                triggerInstances: [{ id: 't2', name: 'Inbound REST', type: 'rest', inputs: [input('path', '/x')] }],
                actionInstances: []
            });
            const result = exportDefinitionToManifest(definition);
            expect(result.manifest.trigger).toEqual({ type: 'rest', inputs: { path: '/x' } });
            expect(result.unsupported).toEqual([expect.objectContaining({ kind: 'trigger', type: 'rest', name: 'Inbound REST', id: 't2' })]);
            expect(result.warnings[0]).toContain('"rest" is not supported');
        });

        it('a condition creation cannot take is written and reported', () => {
            const definition = definitionA();
            const inputs = (definition['triggerInstances'] as Definition[])[0]['inputs'] as Definition[];
            inputs.find(entry => entry['name'] === 'condition')['value'] = 'priority=1^state=2';
            const result = exportDefinitionToManifest(definition);
            expect(result.manifest.trigger?.condition).toBe('priority=1^state=2');
            expect(result.unsupported).toEqual([expect.objectContaining({ kind: 'trigger', type: 'record_create' })]);
        });

        it('no trigger is reported as missing', () => {
            const result = exportDefinitionToManifest(flowDefinition({ triggerInstances: [], actionInstances: [] }));
            expect(result.manifest.trigger).toBeUndefined();
            expect(result.unsupported).toEqual([{ kind: 'trigger', type: 'missing', name: 'missing', id: '', reason: expect.any(String) }]);
        });
    });

    describe('steps and pills', () => {
        it('spike flow B (wire entry 127): If/Else, nested steps, a flow variable and a stage', () => {
            const result = exportDefinitionToManifest(definitionB());
            expect(result.manifest).toEqual({
                name: `${TAG} B full`,
                description: expect.any(String),
                scope: 'global',
                type: 'flow',
                runAs: 'user',
                trigger: { type: 'record_create', table: 'incident', condition: `short_descriptionSTARTSWITH${TAG}-never` },
                actions: [
                    { type: LOG_ID, order: 1, inputs: { log_level: 'info', log_message: `${TAG} B` } },
                    { type: UPDATE_RECORD_ID, order: 3, parentOrder: 2, inputs: { record: '{{Created_1.current}}', values: { description: 'if branch' }, table_name: 'incident' } },
                    { type: LOG_ID, order: 5, parentOrder: 4, inputs: { log_level: 'warn', log_message: 'else branch' } }
                ],
                logic: [
                    { type: 'if', order: 2, condition: '{{Created_1.current.priority}}=1' },
                    { type: 'else', order: 4 }
                ],
                stages: [{ label: 'Spike stage', value: 'spike_stage', order: 1, componentIndexes: [1] }],
                flowVariables: [{ name: 'spike_note', label: 'Spike note', type: 'string', order: 1, uiUniqueIdentifier: 'c7296558-f4c8-45cd-b42b-4d6a8b2d614e' }]
            });
            expect(result.unsupported).toEqual([]);
            expect(result.warnings).toEqual([]);
            expect(() => validateFlowManifest(result.manifest)).not.toThrow();
        });

        it('nested order 2➛1 exports order 1 with parentOrder 2', () => {
            const definition = flowDefinition({
                triggerInstances: (definitionA()['triggerInstances'] as Definition[]),
                flowLogicInstances: [logic('2', 'if-ui', 'if', { inputs: [input('condition', '{{Created_1.current.priority}}=1')] })],
                actionInstances: [action('2➛1', 'nested-ui', { parent: 'if-ui' })]
            });
            const result = exportDefinitionToManifest(definition);
            expect(result.manifest.actions).toEqual([{ type: LOG_ID, order: 1, parentOrder: 2 }]);
            expect(trailingStepOrder('2➛1')).toBe(1);
            expect(trailingStepOrder('0')).toBeNull();
            expect(trailingStepOrder({ display_value: '3', value: '3' })).toBe(3);
        });

        it('identity pill becomes step_N pill only when the order is unique', () => {
            const definition = flowDefinition({
                triggerInstances: (definitionA()['triggerInstances'] as Definition[]),
                flowLogicInstances: [logic('1', 'if-a', 'if'), logic('3', 'if-b', 'if')],
                actionInstances: [
                    action('2', 'lookup-ui'),
                    action('1➛1', 'shared-a', { parent: 'if-a' }),
                    action('3➛1', 'shared-b', { parent: 'if-b' }),
                    action('4', 'reader-ui', { inputs: [input('log_message', 'got {{lookup-ui.record}} and {{shared-a.record}} and {{Created_1.current}}')] })
                ]
            });
            const result = exportDefinitionToManifest(definition);
            const reader = result.manifest.actions?.find(entry => entry.order === 4);
            expect(reader?.inputs).toEqual({ log_message: 'got {{step_2.record}} and {{shared-a.record}} and {{Created_1.current}}' });
            expect(result.warnings.some(warning => warning.startsWith('Order 1 is shared by 3'))).toBe(true);
            expect(pillsByOrder('{{x.a}} {{y.b}}', [{ ui: 'x', order: 7 }])).toBe('{{step_7.a}} {{y.b}}');
        });

        it('if block exports label and condition', () => {
            const definition = flowDefinition({
                triggerInstances: (definitionA()['triggerInstances'] as Definition[]),
                actionInstances: [action('1', 'first-ui')],
                flowLogicInstances: [logic('2', 'if-ui', 'if', { inputs: [input('condition', '{{first-ui.record.priority}}=1'), input('condition_name', 'P1')] })]
            });
            expect(exportDefinitionToManifest(definition).manifest.logic).toEqual([
                { type: 'if', order: 2, label: 'P1', condition: '{{step_1.record.priority}}=1' }
            ]);
        });

        it('set flow variables exports values', () => {
            const definition = flowDefinition({
                triggerInstances: (definitionA()['triggerInstances'] as Definition[]),
                actionInstances: [],
                flowLogicInstances: [logic('1', 'set-ui', 'set flow variables', { flowVariables: [{ name: 'spike_note', value: '{{Created_1.current.number}}' }, { name: 'count', value: 3 }] })]
            });
            expect(exportDefinitionToManifest(definition).manifest.logic).toEqual([
                { type: 'set flow variables', order: 1, values: { spike_note: '{{Created_1.current.number}}', count: '3' } }
            ]);
        });

        it('unknown logic is reported and omitted', () => {
            const definition = flowDefinition({
                triggerInstances: (definitionA()['triggerInstances'] as Definition[]),
                actionInstances: [action('2➛1', 'child-ui', { parent: 'mystery-ui' })],
                flowLogicInstances: [logic('2', 'mystery-ui', 'Go back to', { definitionId: 'e'.repeat(32), flowLogicDefinition: { id: 'e'.repeat(32), name: 'Go back to', type: 'GOBACKTO' } })]
            });
            const result = exportDefinitionToManifest(definition);
            expect(result.manifest.logic).toBeUndefined();
            expect(result.unsupported).toEqual([{
                kind: 'logic', order: 2, type: 'GOBACKTO', name: 'Go back to', id: 'e'.repeat(32), reason: expect.stringContaining('1 step(s) inside it keep parentOrder 2')
            }]);
            expect(result.warnings).toContain(result.unsupported[0].reason);
            expect(logicKeyOf({ flowLogicDefinition: { type: 'ELSEIF' } })).toBe('else if');
            expect(logicKeyOf({ name: 'For Each' })).toBe('for each');
        });

        it('an action with no resolvable type is reported and omitted', () => {
            const definition = flowDefinition({
                triggerInstances: (definitionA()['triggerInstances'] as Definition[]),
                actionInstances: [action('1', 'x-ui', { actionTypeSysId: '', actionType: {} })]
            });
            const result = exportDefinitionToManifest(definition);
            expect(result.manifest.actions).toEqual([]);
            expect(result.unsupported).toEqual([expect.objectContaining({ kind: 'action', order: 1, id: 'id-x-ui' })]);
        });

        it('a template_value that is not plain field assignments stays a string', () => {
            const definition = definitionA();
            const update = (definition['actionInstances'] as Definition[])[1];
            const values = (update['inputs'] as Definition[]).find(entry => entry['name'] === 'values');
            values['value'] = 'description=a^EQ';
            expect(exportDefinitionToManifest(definition).manifest.actions?.[1].inputs?.['values']).toBe('description=a^EQ');
            values['value'] = 'description=a^^b^state=2';
            expect(exportDefinitionToManifest(definition).manifest.actions?.[1].inputs?.['values']).toEqual({ description: 'a^b', state: '2' });
        });

        it('subflow calls export target, inputs, comment and waitForCompletion', () => {
            const definition = flowDefinition({
                triggerInstances: (definitionA()['triggerInstances'] as Definition[]),
                actionInstances: [action('1', 'first-ui')],
                subFlowInstances: [{
                    id: 's1', order: '2', uiUniqueIdentifier: 'call-ui', parent: '', subFlow: { name: 'Notify owner', id: 'd'.repeat(32) },
                    comment: 'tell them', waitForCompletion: { name: 'wait_for_completion', value: 'true' }, inputs: [input('record', '{{first-ui.record}}')]
                }]
            });
            expect(exportDefinitionToManifest(definition).manifest.subflows).toEqual([
                { subflow: 'Notify owner', order: 2, inputs: { record: '{{step_1.record}}' }, comment: 'tell them', waitForCompletion: true }
            ]);
        });

        it('fills origins with the entry each saved step produced', () => {
            const definition = definitionB();
            const origins = new Map<Definition, FlowManifestStepEntry>();
            const result = exportFlowDefinition(definition, {}, { origins });
            const saved = definition['actionInstances'] as Definition[];
            expect(origins.get(saved[1])).toBe(result.manifest.actions?.[1]);
            expect(origins.size).toBe(5);
        });
    });

    describe('subflows and variables', () => {
        it('subflow inputs and outputs export', () => {
            const definition = {
                id: 'c'.repeat(32), name: 'Notify owner', scope: 'global', type: 'subflow', status: 'draft', active: true, runAs: 'system',
                inputs: [
                    { name: 'priority', label: 'Priority', type: 'choice', order: 2, mandatory: false, choices: [{ label: 'High', value: '1', order: 0 }, { label: '2', value: '2' }], defaultValue: '1' },
                    { name: 'record', label: 'Record', type: 'reference', reference: 'incident', order: 1, mandatory: true, defaultValue: '' }
                ],
                outputs: [{ name: 'done', label: 'done', type: 'boolean', order: 1, mandatory: true }],
                actionInstances: []
            };
            const result = exportDefinitionToManifest(definition);
            expect(result.manifest).toEqual({
                name: 'Notify owner', scope: 'global', type: 'subflow', runAs: 'system', actions: [],
                inputs: [
                    { name: 'record', label: 'Record', type: 'reference', mandatory: true, reference: 'incident' },
                    { name: 'priority', label: 'Priority', type: 'choice', defaultValue: '1', choices: [{ value: '1', label: 'High' }, { value: '2' }] }
                ],
                outputs: [{ name: 'done', type: 'boolean' }]
            });
            expect(result.unsupported).toEqual([]);
            expect(() => validateFlowManifest(result.manifest)).not.toThrow();
        });

        it('flow variable rows use element and attributes', () => {
            const rows = [{
                sys_id: cell('9'.repeat(32)),
                name: cell(`var__m_sys_hub_flow_variable_${'b'.repeat(32)}`),
                element: cell('approver_count'),
                label: cell('Approver count'),
                internal_type: cell('integer'),
                order: cell('2'),
                mandatory: cell('true'),
                read_only: cell('false'),
                attributes: cell('uiType=integer,uiTypeLabel=Integer,uiUniqueId=0b0e6d1a-1111-4222-8333-444455556666,')
            }];
            const result = exportDefinitionToManifest(flowDefinition({ triggerInstances: definitionA()['triggerInstances'], actionInstances: [] }), {}, { flowVariableRows: rows });
            expect(result.manifest.flowVariables).toEqual([
                { name: 'approver_count', label: 'Approver count', type: 'integer', order: 2, mandatory: true, uiUniqueIdentifier: '0b0e6d1a-1111-4222-8333-444455556666' }
            ]);
        });
    });
});

describe('toCreateManifest', () => {
    const handled = (): FlowManifest => ({
        name: 'x', scope: 'global', type: 'flow', trigger: { type: 'record_create', table: 'incident' },
        actions: [
            { type: 'Log', order: 1, inputs: { log_message: 'a' } },
            { type: 'Log', order: 3, parentOrder: 2, inputs: { log_message: '{{error.message}}' } }
        ],
        logic: [
            { type: 'top level try' } as FlowManifest['logic'][number],
            { type: 'top level catch', order: 2, inputs: { enabled: '1' } }
        ]
    });

    it('toCreateManifest converts a trailing enabled catch of actions', () => {
        expect(toCreateManifest(handled())).toEqual({
            name: 'x', scope: 'global', type: 'flow', trigger: { type: 'record_create', table: 'incident' },
            actions: [{ type: 'Log', order: 1, inputs: { log_message: 'a' } }],
            errorHandling: { actions: [{ type: 'Log', inputs: { log_message: '{{error.message}}' } }] }
        });
        expect(validateFlowManifest(toCreateManifest(handled())).errorHandling?.actions).toHaveLength(1);
    });

    it('toCreateManifest leaves a catch containing logic unchanged', () => {
        const manifest = handled();
        manifest.logic.push({ type: 'if', order: 4, parentOrder: 2, condition: '{{Created_1.current.priority}}=1' });
        expect(toCreateManifest(manifest)).toBe(manifest);
    });

    it('leaves a disabled catch, or a manifest without the blocks, unchanged; unwraps an export result', () => {
        const disabled = handled();
        disabled.logic[1].inputs = { enabled: 'false' };
        expect(toCreateManifest(disabled)).toBe(disabled);
        const plain = manifestA();
        expect(toCreateManifest(plain)).toBe(plain);
        const exported = exportDefinitionToManifest(definitionA());
        expect(toCreateManifest(exported)).toBe(exported.manifest);
    });

    it('formatFlowExport prints the manifest and the warnings', () => {
        expect(formatFlowExport({ manifest: manifestA(), warnings: ['w1'] })).toBe(`${JSON.stringify(manifestA(), null, 2)}\n\nWarnings:\n  - w1`);
    });
});

describe('FlowManifestExporter', () => {
    let handler: MockRequestHandler;
    let instance: ServiceNowInstance;

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        resetPolicyForTests();
        SessionManager.resetInstance();
        handler = new MockRequestHandler();
        const auth = new MockAuthenticationHandler();
        jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
            .mockReturnValue(auth as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
        jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
            .mockReturnValue(handler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);
        instance = {
            getAlias: jest.fn().mockReturnValue('test-instance'),
            getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
        } as unknown as ServiceNowInstance;
    });

    describe('planFlowFromManifest replay (golden)', () => {
        /** Read-only routes of FlowManifestCreate.test.ts, wire entries 0-11; Log is also resolved by sys_id. */
        function routeDefinitionReads(): void {
            handler.get.mockImplementation(async (request: HTTPRequest) => {
                const path = request.path;
                const query = (request.query ?? {}) as Record<string, string>;
                const q = query.sysparm_query ?? '';
                if (path === '/api/now/table/sys_hub_trigger_definition') return reply(wire(0).response);
                if (path === '/api/now/table/sys_hub_trigger_output') return reply(wire(1).response);
                if (path === '/api/now/table/sys_hub_trigger_input') return reply(wire(7).response);
                if (path === '/api/now/table/sys_hub_action_type_definition') {
                    if (q === 'name=Log^ORf_name=Log^active=true' || q === `sys_id=${LOG_ID}`) return reply(wire(2).response);
                    if (q === `sys_id=${UPDATE_RECORD_ID}`) {
                        return reply({ result: [{ sys_id: cell(UPDATE_RECORD_ID), name: cell('Update Record'), internal_name: cell('update_record'), active: cell('true'), sys_scope: { display_value: 'Global', value: 'global' } }] });
                    }
                    return reply({ result: [] });
                }
                if (path.endsWith(`/action/action_types/${LOG_ID}`)) return reply(wire(3).response);
                if (path.endsWith(`/action/action_types/${UPDATE_RECORD_ID}`)) return reply(wire(4).response);
                if (path === '/api/now/table/sys_db_object') {
                    if (query.sysparm_limit === '1') return reply(wire(5).response);
                    if (q === 'name=incident') return reply(wire(8).response);
                    return reply(wire(10).response);
                }
                if (path === '/api/now/table/sys_dictionary') {
                    if (q.startsWith('nameIN')) return reply(wire(6).response);
                    if (q === 'name=incident^display=true') return reply(wire(9).response);
                    return reply(wire(11).response);
                }
                throw new Error(`unexpected GET ${path} ${q}`);
            });
        }

        it('the export of flow A plans the creation mutation of wire entry 27', async () => {
            routeDefinitionReads();
            const manifest = exportDefinitionToManifest(definitionA()).manifest;
            const queue = [LOG_UI, UPDATE_UI];
            const plan = await new FlowAuthoringManager(instance).planFlowFromManifest(manifest, { newId: () => queue.shift() ?? 'unexpected' });
            const live = withFlowId(plan, FLOW_ID, plan.placeholderFlowId);
            expect(buildFlowPatchDocument(live.contentPatch, { style: 'create' })).toBe((wire(27).request as { query: string }).query);
            expect(handler.post).not.toHaveBeenCalled();
        });
    });

    describe('export', () => {
        let flowRow: () => Promise<IHttpResponse<unknown>>;
        let definitionRead: () => Promise<IHttpResponse<unknown>>;
        let versionRead: () => Promise<IHttpResponse<unknown>>;
        let variableRead: () => Promise<IHttpResponse<unknown>>;
        const reads = (): string[] => handler.get.mock.calls.map(([request]) => request.path);

        beforeEach(() => {
            flowRow = async () => reply({ result: [{ sys_id: FLOW_ID, name: `${TAG} A`, type: 'flow', active: 'false', status: 'draft', sys_scope: 'global' }] });
            definitionRead = async () => reply(wire(32).response);
            versionRead = async () => reply({ result: [] });
            variableRead = async () => reply({ result: [] });
            handler.get.mockImplementation(async (request: HTTPRequest) => {
                const path = request.path;
                if (path === '/api/now/table/sys_hub_flow') return flowRow();
                if (path.endsWith(`/processflow/flow/${FLOW_ID}`)) return definitionRead();
                if (path === '/api/now/table/sys_hub_flow_version') return versionRead();
                if (path === '/api/now/table/sys_hub_flow_variable') return variableRead();
                throw new Error(`unexpected GET ${path}`);
            });
        });

        it('reads the flow row, the definition and the variables, and exports', async () => {
            const result = await new FlowManifestExporter(instance).export(FLOW_ID);
            expect(result.success).toBe(true);
            expect(result.source).toBe('processflow');
            expect(result.manifest).toEqual(exportDefinitionToManifest(definitionA()).manifest);
            expect(result.flow).toEqual({ sysId: FLOW_ID, name: `${TAG} A`, type: 'flow', scope: 'global', active: false, status: 'draft' });
            expect(reads()).toEqual(['/api/now/table/sys_hub_flow', `/api/now/processflow/flow/${FLOW_ID}`, '/api/now/table/sys_hub_flow_variable']);
            const variableQuery = handler.get.mock.calls[2][0].query as Record<string, string>;
            expect(variableQuery.sysparm_query).toBe(`model=${FLOW_ID}^ORDERBYorder`);
            expect(handler.post).not.toHaveBeenCalled();
            expect(handler.put).not.toHaveBeenCalled();
            expect(handler.delete).not.toHaveBeenCalled();
        });

        it('passes flow variable rows to the exporter when the definition has none', async () => {
            variableRead = async () => reply({ result: [{ sys_id: '9'.repeat(32), name: 'var__m_x', element: 'spike_note', label: 'Spike note', internal_type: 'string', order: '1', mandatory: 'false', read_only: 'false', attributes: 'uiType=string,uiUniqueId=u-1,' }] });
            const result = await new FlowManifestExporter(instance).export(FLOW_ID, { scope: 'global' });
            expect(result.manifest?.flowVariables).toEqual([{ name: 'spike_note', label: 'Spike note', type: 'string', order: 1, uiUniqueIdentifier: 'u-1' }]);
            expect(reads()).not.toContain('/api/now/table/sys_hub_flow');
        });

        it('does not read variables when the definition has them', async () => {
            const definition = definitionB();
            definitionRead = async () => reply({ result: { data: { ...definition, id: FLOW_ID } } });
            const result = await new FlowManifestExporter(instance).export(FLOW_ID);
            expect(result.manifest?.flowVariables).toHaveLength(1);
            expect(reads()).not.toContain('/api/now/table/sys_hub_flow_variable');
        });

        it('falls back to the newest version payload when the ProcessFlow read is not found', async () => {
            definitionRead = async () => { throw httpError(404); };
            versionRead = async () => reply({ result: [{ sys_id: 'a'.repeat(32), payload: JSON.stringify(definitionA()) }] });
            const result = await new FlowManifestExporter(instance).export(FLOW_ID);
            expect(result.success).toBe(true);
            expect(result.source).toBe('version_payload');
            expect(result.manifest).toEqual(exportDefinitionToManifest(definitionA()).manifest);
            expect(result.warnings[0]).toContain(`row ${'a'.repeat(32)}`);
            const versionQuery = handler.get.mock.calls.find(([request]) => request.path === '/api/now/table/sys_hub_flow_version')[0].query as Record<string, string>;
            expect(versionQuery.sysparm_query).toBe(`flow=${FLOW_ID}^ORDERBYDESCsys_updated_on`);
        });

        it('surfaces a permission denial instead of falling back', async () => {
            definitionRead = async () => { throw httpError(403); };
            const result = await new FlowManifestExporter(instance).export(FLOW_ID);
            expect(result).toEqual(expect.objectContaining({ success: false, failureReason: 'permission_denied', httpStatus: 403 }));
            expect(reads()).not.toContain('/api/now/table/sys_hub_flow_version');
        });

        it('reports not_found for a missing flow row, and unreadable when no fallback exists', async () => {
            flowRow = async () => reply({ result: [] });
            expect(await new FlowManifestExporter(instance).export(FLOW_ID)).toEqual(expect.objectContaining({ success: false, failureReason: 'not_found' }));
            flowRow = async () => reply({ result: [{ sys_id: FLOW_ID, sys_scope: 'global' }] });
            definitionRead = async () => reply({ result: { status: 'error', error: { message: 'boom' } } });
            versionRead = async () => reply({ result: [{ sys_id: 'a'.repeat(32), payload: 'not json' }] });
            const result = await new FlowManifestExporter(instance).export(FLOW_ID);
            expect(result).toEqual(expect.objectContaining({ success: false, failureReason: 'unreadable' }));
            expect(result.errorMessage).toContain('has no readable payload');
        });

        it('rethrows a policy refusal and refuses bad input before any request', async () => {
            const exporter = new FlowManifestExporter(instance);
            await expect(exporter.export('not-a-sys-id')).rejects.toThrow('32-character');
            await expect(exporter.export(FLOW_ID, { scope: 'Global' })).rejects.toThrow('display name');
            expect(handler.get).not.toHaveBeenCalled();
            flowRow = async () => { throw policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'test', remediation: 'no' } as never); };
            const error = await exporter.export(FLOW_ID).catch((caught: unknown) => caught);
            expect(isPolicyRefusal(error)).toBe(true);
        });
    });
});
