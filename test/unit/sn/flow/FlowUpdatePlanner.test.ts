/**
 * Unit tests for FlowUpdatePlanner (NSE-128). Fixtures are real ProcessFlow read-backs from the Phase 0 spike
 * (dev528548), reused from FlowManifestExporter.test.ts: wire entry 32 (flow A: record trigger, Log, Update Record)
 * and fixtures/flow-export-spike-b.json (flow B: If/Else, nested steps, a flow variable and a stage).
 */

import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
    FlowManifestUpdater,
    maskSensitiveChanges,
    planFlowUpdate,
    reduceFlowManifest,
    validateFlowUpdateManifest
} from '../../../../src/sn/flow/FlowUpdatePlanner';
import type { FlowChange, FlowUpdatePlanReader } from '../../../../src/sn/flow/FlowUpdatePlanner';
import { exportDefinitionToManifest } from '../../../../src/sn/flow/FlowManifestExporter';
import { FlowUpdateError, FlowUpdater } from '../../../../src/sn/flow/FlowUpdater';
import type { FlowUpdateTarget } from '../../../../src/sn/flow/FlowUpdater';
import { DEFAULT_TRIGGER_METADATA } from '../../../../src/sn/flow/authoring/FlowTriggers';
import { flowDesignParameter } from '../../../../src/sn/flow/authoring/FlowDesignParameter';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../src/comm/http/SessionManager';
import { resetPolicyForTests } from '../../../../src/policy/Policy';

type Definition = Record<string, unknown>;
type Manifest = Record<string, unknown>;

interface WireEntry { response: unknown }
const WIRE = (JSON.parse(readFileSync(new URL('./fixtures/flow-manifest-spike-a.json', import.meta.url), 'utf8')) as { entries: Record<string, WireEntry> }).entries;
const SPIKE_B = JSON.parse(readFileSync(new URL('./fixtures/flow-export-spike-b.json', import.meta.url), 'utf8')) as { definition: Definition };

const FLOW_A = 'a96b7fd593d51b10aacd7bfdfaba1062';
const FLOW_B = '46ab7fd593d51b10aacd7bfdfaba108d';
const LOG_UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';
const UPDATE_UI = 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551';
const LOG_ID = '0e0ae8c2531003003bf1d9109ec587c8';
const TRIGGER_A = '4b6bbfd593d51b10aacd7bfdfaba108b';
const IF_UI = 'c783c8c6-3928-43d3-81a1-25bcef706104';
const STAGE_ID = '076d6158-6b26-47bf-8d8c-56ff27c04ca7';
const env = (value: string) => ({ schemaless: false, schemalessValue: '', value });

const definitionA = (): Definition => structuredClone((WIRE['32'].response as { result: { data: Definition } }).result.data);
const definitionB = (): Definition => structuredClone(SPIKE_B.definition);
const exportOf = (definition: Definition): Manifest => structuredClone(exportDefinitionToManifest(definition).manifest) as unknown as Manifest;
const actions = (manifest: Manifest): Array<Record<string, unknown>> => manifest['actions'] as Array<Record<string, unknown>>;

function ids(): () => string {
    let next = 0;
    return () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`;
}

/** Runs `fn` and returns the FlowUpdateError it throws. */
async function refusal(fn: () => unknown): Promise<FlowUpdateError> {
    try {
        await fn();
    } catch (error) {
        expect(error).toBeInstanceOf(FlowUpdateError);
        const flowError = error as FlowUpdateError;
        expect(flowError.code).toBe('invalid_input');
        expect(flowError.message).toMatch(/Nothing was written\.$/);
        return flowError;
    }
    throw new Error('expected a refusal');
}

/** A reader stub that knows the Log action and nothing else. */
function stubReader(): FlowUpdatePlanReader & { calls: string[] } {
    const calls: string[] = [];
    return {
        calls,
        resolveActionType: async (name: string) => {
            calls.push(`resolveActionType ${name}`);
            return { success: true, sysId: LOG_ID, name: 'Log' };
        },
        readActionDefinition: async (sysId: string, scope: string) => {
            calls.push(`readActionDefinition ${sysId} ${scope}`);
            return {
                success: true, name: 'Log', outputs: [], metadata: {},
                schema: [
                    { id: 'i1', name: 'log_level', type: 'choice', default: 'info' },
                    { id: 'i2', name: 'log_message', type: 'string' }
                ]
            };
        },
        resolveSubflow: async () => { throw new Error('no subflows here'); },
        resolveStageTemplate: async () => [],
        readTableDescriptor: async (table: string) => {
            calls.push(`readTableDescriptor ${table}`);
            return { table, label: 'Problem', displayField: 'number' };
        },
        pillColumnReader: () => async () => null,
        planLabelCache: async uses => {
            calls.push(`planLabelCache ${uses.map(use => use.name).join(',')}`);
            return { insert: uses.map(use => ({ name: use.name, label: `label ${use.name}`, usedInstances: [{ uiUniqueIdentifier: use.uiUniqueIdentifier, inputName: use.inputName }] })), update: [] };
        }
    };
}

describe('validateFlowUpdateManifest', () => {
    it('refuses a key outside the allowed list', async () => {
        const error = await refusal(() => validateFlowUpdateManifest({ actions: [], owner: 'me' }));
        expect(error.message).toContain('"owner"');
    });

    it('normalises the alias keys and refuses two spellings of one concept', async () => {
        const manifest = validateFlowUpdateManifest({ flowLogics: [], subFlows: [], variables: [], deleteOrders: [3], errorHandler: { actions: [] }, stageSet: 'x' } as unknown as Manifest);
        expect(Object.keys(manifest).sort()).toEqual(['deleteSteps', 'errorHandling', 'flowVariables', 'logic', 'stageTemplate', 'subflows']);
        expect(manifest.deleteSteps).toEqual(['3']);
        await refusal(() => validateFlowUpdateManifest({ delete: [1], deleteSteps: [2] }));
        await refusal(() => validateFlowUpdateManifest({ logic: [], flowLogics: [] }));
    });

    it('refuses the rule violations listed in the story', async () => {
        await refusal(() => validateFlowUpdateManifest({ name: 'only a name' }));
        await refusal(() => validateFlowUpdateManifest({ actions: [{ order: 1, id: 'x' }] }));
        await refusal(() => validateFlowUpdateManifest({ actions: [{ inputs: {} }] }));
        await refusal(() => validateFlowUpdateManifest({ trigger: { when: 'now' } }));
        await refusal(() => validateFlowUpdateManifest({ trigger: { inputs: { run_on_extended: ['x'] } } }));
        await refusal(() => validateFlowUpdateManifest({ trigger: { condition: 'active=true', inputs: { condition: 'x=1' } } }));
        await refusal(() => validateFlowUpdateManifest({ inputs: [{ label: 'no name' }] }));
        await refusal(() => validateFlowUpdateManifest({ deleteInputs: [''] }));
        await refusal(() => validateFlowUpdateManifest({ subflows: [{ order: 2, subflow: 'a', insert: true }, { order: 3, subflow: 'b', insert: true }] }));
        await refusal(() => validateFlowUpdateManifest({ stages: [{ label: 'x' }], stageTemplate: 'set' }));
        await refusal(() => validateFlowUpdateManifest({ errorHandling: { actions: [{ inputs: {} }] } }));
    });
});

describe('planFlowUpdate (pure)', () => {
    it('an unchanged export plans nothing (round trip, flows A and B)', async () => {
        for (const definition of [definitionA(), definitionB()]) {
            const plan = await planFlowUpdate(definition, exportOf(definition));
            expect(plan.unchanged).toBe(true);
            expect(plan.patch).toEqual({ flowId: definition['id'] });
            expect(plan.changes).toEqual([]);
            expect(plan.keptSteps).toEqual([]);
            expect(plan.reduced).toEqual({});
        }
    });

    it('a changed action input yields one action update with only that input', async () => {
        const manifest = exportOf(definitionA());
        actions(manifest)[0]['inputs'] = { ...(actions(manifest)[0]['inputs'] as object), log_level: 'warn' };
        const plan = await planFlowUpdate(definitionA(), manifest);
        expect(plan.unchanged).toBe(false);
        expect(plan.patch).toEqual({ flowId: FLOW_A, actions: { update: [{ uiUniqueIdentifier: LOG_UI, type: 'action', inputs: [{ name: 'log_level', value: env('warn') }] }] } });
        expect(plan.changes).toEqual([{ component: 'action', order: 1, type: 'Log', input: 'log_level', before: 'info', after: 'warn' }]);
    });

    it('a partial manifest addresses a step by order, or by its name when it has no order', async () => {
        const byOrder = await planFlowUpdate(definitionA(), { actions: [{ order: 1, inputs: { log_level: 'warn' } }] });
        const byName = await planFlowUpdate(definitionA(), { actions: [{ type: 'Log', inputs: { log_level: 'warn' } }] });
        expect(byName.patch).toEqual(byOrder.patch);
    });

    it('an unknown input name is refused', async () => {
        const error = await refusal(() => planFlowUpdate(definitionA(), { actions: [{ order: 1, inputs: { log_colour: 'red' } }] }));
        expect(error.message).toContain('refusing to add an input');
    });

    it('name change is refused', async () => {
        const manifest = exportOf(definitionA());
        manifest['name'] = 'renamed';
        const error = await refusal(() => planFlowUpdate(definitionA(), manifest));
        expect(error.message).toContain("does not change a flow's name");
    });

    it('trigger family change is refused', async () => {
        const error = await refusal(() => planFlowUpdate(definitionA(), { trigger: { type: 'record_update' } }));
        expect(error.message).toContain('family change would replace the trigger instance');
    });

    it('condition outside the simple subset is refused', async () => {
        const error = await refusal(() => planFlowUpdate(definitionA(), { trigger: { condition: 'active=true^priority=1' } }));
        expect(error.message).toContain('simple subset');
    });

    it('a changed trigger condition is the live-verified update with only that input', async () => {
        const definition = definitionA();
        const saved = ((definition['triggerInstances'] as Definition[])[0]['inputs'] as Definition[]).find(input => input['name'] === 'condition')!;
        const plan = await planFlowUpdate(definition, { trigger: { condition: 'priority=1' } });
        expect(plan.patch).toEqual({ flowId: FLOW_A, triggerInstances: { update: [{ id: TRIGGER_A, metadata: DEFAULT_TRIGGER_METADATA, inputs: [{
            name: 'condition', displayField: '', scriptActive: false, parameter: flowDesignParameter(saved['parameter']),
            value: env('priority=1'), displayValue: env('priority=1')
        }] }] } });
        expect(plan.changes).toEqual([{ component: 'trigger', input: 'condition', before: saved['value'], after: 'priority=1' }]);
    });

    it('a trigger table change reads the table descriptor, and needs a reader', async () => {
        await refusal(() => planFlowUpdate(definitionA(), { trigger: { table: 'problem' } }));
        const reader = stubReader();
        const plan = await planFlowUpdate(definitionA(), { trigger: { table: 'problem' } }, { reader });
        const input = plan.patch.triggerInstances!.update![0].inputs[0];
        expect(input).toMatchObject({ name: 'table', displayField: 'number', value: env('problem'), displayValue: env('Problem') });
        expect(reader.calls).toEqual(['readTableDescriptor problem']);
    });

    it('logic values change is refused with the replace instruction', async () => {
        const definition = definitionB();
        (definition['flowLogicInstances'] as Definition[]).push({
            id: 'aa'.repeat(16), order: '6', uiUniqueIdentifier: 'set-ui', parent: '', connectedTo: '',
            definitionId: '4f787d1e0f9b0010ecf0cc52ff767ea0', flowLogicDefinition: { id: '4f787d1e0f9b0010ecf0cc52ff767ea0', name: 'Set Flow Variables', type: 'SETFLOWVARIABLES' },
            inputs: [], flowVariables: [{ name: 'spike_note', value: 'old' }]
        });
        expect((await planFlowUpdate(definition, exportOf(definition))).unchanged).toBe(true);
        const error = await refusal(() => planFlowUpdate(definition, { logic: [{ order: 6, type: 'set flow variables', values: { spike_note: 'new' } }] }));
        expect(error.message).toContain('values');
        expect(error.message).toContain('adding 6 to deleteSteps and keeping this entry');
    });

    it('a logic block condition changes in place', async () => {
        const reader = stubReader();
        const plan = await planFlowUpdate(definitionB(), { logic: [{ order: 2, type: 'If', condition: '{{Created_1.current.priority}}=2' }] }, { reader });
        // Flow B's fixture carries no label cache, so the pill is bound on the instance.
        expect(reader.calls).toEqual(['planLabelCache Created_1.current.priority']);
        expect(plan.patch.labelCache!.insert).toHaveLength(1);
        expect(plan.patch.flowLogics).toEqual({ update: [{ uiUniqueIdentifier: IF_UI, type: 'flowlogic', inputs: [{ name: 'condition', value: env('{{Created_1.current.priority}}=2') }] }] });
    });

    it('deleteSteps of an unknown order is refused', async () => {
        const error = await refusal(() => planFlowUpdate(definitionA(), { deleteSteps: [99] }));
        expect(error.message).toContain('no step 99 to delete');
    });

    it('a kept step that uses a deleted step is refused', async () => {
        const error = await refusal(() => planFlowUpdate(definitionB(), { deleteSteps: [2] }));
        expect(error.message).toMatch(/Step 3 Update Record uses step 2 If, which deleteSteps removes/);
    });

    it('deletes a step by order, and a step pill naming it is refused', async () => {
        const plan = await planFlowUpdate(definitionA(), { deleteSteps: ['1'] });
        const logId = String((definitionA()['actionInstances'] as Definition[])[0]['id']);
        expect(plan.patch).toEqual({ flowId: FLOW_A, actions: { delete: [logId] } });
        expect(plan.changes).toEqual([expect.objectContaining({ component: 'action', input: 'delete', order: 1 })]);
        const definition = definitionA();
        const log = (definition['actionInstances'] as Definition[])[0];
        ((definition['actionInstances'] as Definition[])[1]['inputs'] as Definition[])[2]['value'] = `{{${LOG_UI}.log_message}}`;
        expect(log['uiUniqueIdentifier']).toBe(LOG_UI);
        await refusal(() => planFlowUpdate(definition, { deleteSteps: [1] }));
    });

    it('whole-flow manifest reports kept steps instead of deleting them', async () => {
        const manifest = exportOf(definitionB());
        manifest['actions'] = actions(manifest).filter(entry => entry['order'] !== 5);
        delete (manifest['trigger'] as Record<string, unknown>)['condition'];
        const plan = await planFlowUpdate(definitionB(), manifest);
        expect(plan.unchanged).toBe(true);
        expect(plan.patch).toEqual({ flowId: FLOW_B });
        expect(plan.keptSteps).toEqual([{ order: 5, kind: 'action', name: 'Log' }]);
        expect(plan.keptValues).toContain('trigger condition');
    });

    it('a stage insert re-lists unchanged stages', async () => {
        const manifest = exportOf(definitionB());
        manifest['stages'] = [...(manifest['stages'] as unknown[]), { label: 'Second stage', order: 2, componentIndexes: [3] }];
        const plan = await planFlowUpdate(definitionB(), manifest, { newId: ids() });
        expect(plan.patch.stages!.update).toEqual([{ stageId: STAGE_ID, label: 'Spike stage' }]);
        expect(plan.patch.stages!.insert).toEqual([expect.objectContaining({ label: 'Second stage', order: 2, componentIndexes: [3], flow: FLOW_B })]);
        expect(Object.keys(plan.patch).sort()).toEqual(['flowId', 'stages']);
    });

    it('a stage insert that leaves a saved stage out is refused', async () => {
        const error = await refusal(() => planFlowUpdate(definitionB(), { stages: [{ label: 'Only new' }] }, { newId: ids() }));
        expect(error.message).toContain('replaces the flow\'s stage list');
    });

    it('flow variables can only be added', async () => {
        const plan = await planFlowUpdate(definitionB(), { flowVariables: [{ name: 'spike_note', label: 'Spike note' }, { name: 'extra' }] }, { newId: ids() });
        expect(plan.patch.flowVariables!.insert).toEqual([expect.objectContaining({ name: 'extra', order: 2 })]);
        await refusal(() => planFlowUpdate(definitionB(), { flowVariables: [{ name: 'spike_note', type: 'integer' }] }));
    });

    it('duplicate order in the final plan is refused', async () => {
        const error = await refusal(() => planFlowUpdate(definitionA(), {
            logic: [{ order: 9, type: 'If', condition: '{{Created_1.current.priority}}=1' }],
            actions: [{ order: 9, type: 'Log', inputs: { log_message: 'x' } }]
        }, { reader: stubReader() }));
        expect(error.message).toMatch(/order 9/);
    });

    it('a Catch connected to the wrong Try kind is refused', async () => {
        const error = await refusal(() => planFlowUpdate(definitionB(), { logic: [{ order: 7, type: 'Catch', connectedToOrder: 2 }] }));
        expect(error.message).toMatch(/Catch must connect to a Try/);
    });

    it('subflow insert combined with another change is refused', async () => {
        const error = await refusal(() => planFlowUpdate(definitionA(), {
            subflows: [{ order: 2, subflow: 'Some subflow', insert: true }],
            actions: [{ order: 1, inputs: { log_level: 'warn' } }]
        }));
        expect(error.message).toContain('cannot be combined with actions');
    });

    it('template_value object is encoded with doubled carets', async () => {
        const plan = await planFlowUpdate(definitionA(), { actions: [{ order: 2, inputs: { values: { description: 'a^b', priority: '1' } } }] });
        expect(plan.patch.actions!.update).toEqual([{ uiUniqueIdentifier: UPDATE_UI, type: 'action', inputs: [{ name: 'values', value: env('description=a^^b^priority=1') }] }]);
    });

    it('an inserted action with a saved pill sends the live-verified label cache update', async () => {
        const reader = stubReader();
        const newId = ids();
        const plan = await planFlowUpdate(definitionA(), {
            actions: [{ order: 3, type: 'Log', inputs: { log_level: 'info', log_message: 'number {{Created_1.current.number}} after {{step_1.log_message}}' } }]
        }, { reader, newId });
        const ui = '00000000-0000-4000-8000-000000000001';
        const insert = plan.patch.actions!.insert![0];
        expect(insert).toMatchObject({ actionTypeSysId: LOG_ID, flowSysId: FLOW_A, order: '3', uiUniqueIdentifier: ui, parent: '' });
        expect(insert.inputs.find(input => input.name === 'log_message')!.value.value).toBe(`number {{Created_1.current.number}} after {{${LOG_UI}.log_message}}`);
        expect(plan.patch.labelCache).toEqual({
            insert: [{ name: `${LOG_UI}.log_message`, label: `label ${LOG_UI}.log_message`, usedInstances: [{ uiUniqueIdentifier: ui, inputName: 'log_message' }] }],
            update: [{ name: 'Created_1.current.number', usedInstances: [{ uiUniqueIdentifier: ui, inputName: 'log_message' }] }]
        });
        expect(reader.calls).toEqual(['resolveActionType Log', `readActionDefinition ${LOG_ID} global`, `planLabelCache ${LOG_UI}.log_message`]);
    });

    it('an inserted action using only a saved pill sends {name, usedInstances}', async () => {
        const plan = await planFlowUpdate(definitionA(), {
            actions: [{ order: 3, type: 'Log', inputs: { log_message: 'number {{Created_1.current.number}}' } }]
        }, { reader: stubReader(), newId: ids() });
        expect(plan.patch.labelCache).toEqual({ update: [{ name: 'Created_1.current.number', usedInstances: [{ uiUniqueIdentifier: '00000000-0000-4000-8000-000000000001', inputName: 'log_message' }] }] });
    });

    it('an insert without a reader is refused before anything is read', async () => {
        const error = await refusal(() => planFlowUpdate(definitionA(), { actions: [{ order: 3, type: 'Log' }] }));
        expect(error.message).toContain('reads the instance');
    });

    it('a manifest scope other than the flow\'s is refused', async () => {
        await refusal(() => planFlowUpdate(definitionA(), { scope: 'a'.repeat(32), actions: [{ order: 1, inputs: { log_level: 'warn' } }] }));
    });
});

describe('FlowChange.sensitive', () => {
    const PASSWORD2 = { type: 'password2', type_label: 'Password (2 Way Encrypted)' };
    const savedInput = (definition: Definition, step: number, name: string): Definition =>
        (((definition['actionInstances'] as Definition[])[step]['inputs'] as Definition[]).find(input => input['name'] === name))!;

    it('a password2 action input with a neutral name is sensitive; before is the saved value', async () => {
        const definition = definitionA();
        const field = savedInput(definition, 0, 'log_message');
        field['parameter'] = { ...(field['parameter'] as object), ...PASSWORD2 };
        field['value'] = 'saved-value-1';
        const plan = await planFlowUpdate(definition, { actions: [{ order: 1, inputs: { log_message: 'new-value-2' } }] });
        expect(plan.changes).toEqual([{ component: 'action', order: 1, type: 'Log', input: 'log_message', before: 'saved-value-1', after: 'new-value-2', sensitive: true }]);
    });

    it.each([
        ['saved side', 'name=Bob^user_password=saved-value-9', { name: 'Bob' }, true],
        ['new side', 'name=Bob', { name: 'Bob', user_password: 'new-value-9' }, true],
        ['new side, encoded', 'name=Bob', 'name=Al^user_password=new-value-9', true],
        ['only a pill', 'name=Bob', { name: 'Al', user_password: '{{Created_1.current.number}}' }, false],
        ['no credential field', 'name=Bob', { name: 'Al' }, false]
    ])('a template_value field map with a credential field is sensitive: %s', async (_case, saved, next, expected) => {
        const definition = definitionA();
        const field = savedInput(definition, 0, 'log_message');
        field['parameter'] = { ...(field['parameter'] as object), type: 'template_value', type_label: 'Template Value' };
        field['value'] = saved;
        const { changes } = await planFlowUpdate(definition, { actions: [{ order: 1, inputs: { log_message: next } }] });
        expect(changes).toHaveLength(1);
        expect(changes[0].sensitive === true).toBe(expected);
        expect(JSON.stringify(maskSensitiveChanges(changes))).not.toMatch(/(saved|new)-value-9/);
    });

    it('an ordinary input is not sensitive', async () => {
        const plan = await planFlowUpdate(definitionA(), { actions: [{ order: 1, inputs: { log_level: 'warn' } }] });
        expect(plan.changes).toHaveLength(1);
        expect(plan.changes[0].sensitive).toBeUndefined();
    });

    it('an input whose saved type cannot be determined is sensitive', async () => {
        const definition = definitionA();
        delete savedInput(definition, 0, 'log_message')['parameter'];
        const plan = await planFlowUpdate(definition, { actions: [{ order: 1, inputs: { log_message: 'x' } }] });
        expect(plan.changes[0]).toMatchObject({ input: 'log_message', sensitive: true });
    });

    it('a password2 subflow input retyped to string without a default is sensitive (the saved default is kept)', async () => {
        const definition = definitionB();
        (definition['inputs'] as Definition[]).push({ id: 'cc'.repeat(16), label: 'Endpoint value', name: 'endpoint_value', ...PASSWORD2, order: 102, mandatory: false, readonly: false, reference: '', defaultValue: 'saved-value-3' });
        const plan = await planFlowUpdate(definition, { inputs: [{ name: 'endpoint_value', type: 'string', type_label: 'String' } as never] });
        expect(plan.changes).toEqual([{ component: 'input', input: 'endpoint_value', before: 'saved-value-3', after: 'saved-value-3', sensitive: true }]);
    });

    it('a string input with a credential-like name is sensitive', async () => {
        const definition = definitionB();
        (definition['inputs'] as Definition[]).push({ id: 'dd'.repeat(16), label: 'Service token', name: 'service_token', type: 'string', type_label: 'String', order: 102, mandatory: false, readonly: false, reference: '', defaultValue: 'a' });
        const plan = await planFlowUpdate(definition, { inputs: [{ name: 'service_token', defaultValue: 'b' }] });
        expect(plan.changes).toEqual([{ component: 'input', input: 'service_token', before: 'a', after: 'b', sensitive: true }]);
        const ordinary = await planFlowUpdate(definitionB(), { inputs: [{ name: 'table_name', defaultValue: 'incident' }] });
        expect(ordinary.changes[0].sensitive).toBeUndefined();
    });

    it('a trigger input of a password type is sensitive', async () => {
        const definition = definitionA();
        const input = ((definition['triggerInstances'] as Definition[])[0]['inputs'] as Definition[]).find(entry => entry['name'] === 'run_when_setting')!;
        input['parameter'] = { ...(input['parameter'] as object), type: 'password' };
        const plan = await planFlowUpdate(definition, { trigger: { inputs: { run_when_setting: 'value-4' } } });
        expect(plan.changes).toEqual([expect.objectContaining({ component: 'trigger', input: 'run_when_setting', after: 'value-4', sensitive: true })]);
    });

    it('an inserted action input is sensitive by the new field\'s type from the action definition', async () => {
        const reader = stubReader();
        reader.readActionDefinition = async () => ({
            success: true, name: 'Log', outputs: [], metadata: {},
            schema: [
                { id: 'i1', name: 'log_level', type: 'choice', default: 'info' },
                { id: 'i2', name: 'log_message', type: 'password2', type_label: 'Password (2 Way Encrypted)' }
            ]
        } as never);
        const plan = await planFlowUpdate(definitionA(), { actions: [{ order: 3, type: 'Log', inputs: { log_level: 'warn', log_message: 'value-5' } }] }, { reader, newId: ids() });
        const byInput = Object.fromEntries(plan.changes.map(change => [change.input, change]));
        expect(byInput['log_message']).toMatchObject({ before: null, after: 'value-5', sensitive: true });
        expect(byInput['log_level'].sensitive).toBeUndefined();
    });

    it('maskSensitiveChanges masks only sensitive entries and does not mutate its input', () => {
        const changes: FlowChange[] = [
            { component: 'action', order: 1, type: 'Log', input: 'log_message', before: 'saved-value-1', after: 'new-value-2', sensitive: true },
            { component: 'action', order: 1, type: 'Log', input: 'log_level', before: 'info', after: 'warn' }
        ];
        const snapshot = structuredClone(changes);
        const masked = maskSensitiveChanges(changes);
        expect(masked).toEqual([
            { ...changes[0], before: '[redacted]', after: '[redacted]' },
            changes[1]
        ]);
        expect(masked[1]).not.toBe(changes[1]);
        expect(changes).toEqual(snapshot);
        expect(maskSensitiveChanges(changes, '***')[0]).toMatchObject({ before: '***', after: '***' });
    });
});

describe('reduceFlowManifest', () => {
    it('compares step pills by order or identity, and booleans as 1/0', () => {
        const definition = definitionA();
        const manifest = exportOf(definition);
        actions(manifest)[1]['inputs'] = { ...(actions(manifest)[1]['inputs'] as object), record: '{{Created_1.current}}' };
        expect(reduceFlowManifest(definition, manifest).manifest).toEqual({});
    });

    it('a whole manifest keeps the values it leaves out', () => {
        const manifest = exportOf(definitionA());
        delete actions(manifest)[1]['inputs'];
        const reduced = reduceFlowManifest(definitionA(), manifest);
        expect(reduced.keptValues).toEqual(expect.arrayContaining(['step 2 record', 'step 2 values', 'step 2 table_name']));
        expect(reduced.manifest).toEqual({});
    });
});

describe('FlowManifestUpdater', () => {
    let instance: ServiceNowInstance;
    const target: FlowUpdateTarget = {
        sysId: FLOW_A, name: 'flow A', scope: 'global', type: 'flow', active: false, status: 'draft', draft: true,
        updatedOn: '', masterSnapshot: '', latestSnapshot: '', versionRecord: ''
    };

    beforeEach(() => {
        jest.restoreAllMocks();
        resetPolicyForTests();
        SessionManager.resetInstance();
        instance = { getAlias: jest.fn().mockReturnValue('test-instance'), getHost: jest.fn().mockReturnValue('<servicenow_instance_url>') } as unknown as ServiceNowInstance;
    });

    it('an unchanged export returns unchanged without calling apply', async () => {
        jest.spyOn(FlowUpdater.prototype, 'resolveTarget').mockResolvedValue(target);
        jest.spyOn(FlowUpdater.prototype, 'readDefinition').mockResolvedValue(definitionA());
        const apply = jest.spyOn(FlowUpdater.prototype, 'apply');
        const result = await new FlowManifestUpdater(instance).updateFlowFromManifest(FLOW_A, exportOf(definitionA()));
        expect(result).toMatchObject({ unchanged: true, version: null, lock: 'not_acquired', changes: [] });
        expect(apply).not.toHaveBeenCalled();
    });

    it('passes the planned change set and the options to apply', async () => {
        jest.spyOn(FlowUpdater.prototype, 'resolveTarget').mockResolvedValue(target);
        jest.spyOn(FlowUpdater.prototype, 'readDefinition').mockResolvedValue(definitionA());
        const apply = jest.spyOn(FlowUpdater.prototype, 'apply').mockResolvedValue({
            flow: { sysId: FLOW_A, name: 'flow A', status: 'draft', active: false }, preview: true, unchanged: false, version: null,
            lock: 'not_acquired', warnings: [], patchDocument: 'doc'
        });
        const result = await new FlowManifestUpdater(instance).updateFlowFromManifest(FLOW_A, { actions: [{ order: 1, inputs: { log_level: 'warn' } }] }, { preview: true, newId: ids() });
        expect(apply).toHaveBeenCalledTimes(1);
        const [calledTarget, before, changeSet, options] = apply.mock.calls[0];
        expect(calledTarget).toBe(target);
        expect(before['id']).toBe(FLOW_A);
        expect(changeSet).toEqual({ patch: { flowId: FLOW_A, actions: { update: [{ uiUniqueIdentifier: LOG_UI, type: 'action', inputs: [{ name: 'log_level', value: env('warn') }] }] } } });
        expect(options).toEqual({ preview: true });
        expect(result.changes).toHaveLength(1);
        expect(result.patchDocument).toBe('doc');
    });

    it('the planned change sets pass FlowUpdater.apply\'s own checks (preview: nothing sent)', async () => {
        const updater = new FlowUpdater(instance);
        const manifests: Manifest[] = [
            { actions: [{ order: 1, inputs: { log_level: 'warn' } }], trigger: { condition: 'priority=1' } },
            { actions: [{ order: 3, type: 'Log', inputs: { log_message: 'n {{Created_1.current.number}}' } }] },
            { deleteSteps: [1] }
        ];
        for (const manifest of manifests) {
            const plan = await planFlowUpdate(definitionA(), manifest, { reader: stubReader(), newId: ids() });
            const result = await updater.apply(target, definitionA(), plan.changeSet, { preview: true });
            expect(result).toMatchObject({ preview: true, unchanged: false, lock: 'not_acquired' });
            expect(result.patchDocument).toContain('flowPatch');
        }
    });

    it('a malformed manifest is refused before anything is resolved', async () => {
        const resolve = jest.spyOn(FlowUpdater.prototype, 'resolveTarget');
        await refusal(() => new FlowManifestUpdater(instance).updateFlowFromManifest(FLOW_A, { bogus: 1 }));
        expect(resolve).not.toHaveBeenCalled();
    });

    it('a refusal in planning happens before apply', async () => {
        jest.spyOn(FlowUpdater.prototype, 'resolveTarget').mockResolvedValue(target);
        jest.spyOn(FlowUpdater.prototype, 'readDefinition').mockResolvedValue(definitionA());
        const apply = jest.spyOn(FlowUpdater.prototype, 'apply');
        await refusal(() => new FlowManifestUpdater(instance).updateFlowFromManifest(FLOW_A, { deleteSteps: [42] }));
        expect(apply).not.toHaveBeenCalled();
    });
});
