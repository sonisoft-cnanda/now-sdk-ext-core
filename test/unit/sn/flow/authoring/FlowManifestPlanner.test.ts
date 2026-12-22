/**
 * Unit tests for the manifest planner (NSE-123) with a stubbed reader: no instance, no HTTP. Action
 * schemas and trigger outputs are the spike's replies (fixtures/flow-manifest-spike-a.json, wire.jsonl
 * entries 1, 3 and 4); the rest is shaped after them.
 */

import { readFileSync } from 'node:fs';
import { describe, it, expect, jest } from '@jest/globals';
import {
    FLOW_ID_PLACEHOLDER,
    FlowManifestPlanReader,
    planFlowCreation,
    withFlowId
} from '../../../../../src/sn/flow/authoring/FlowManifestPlanner';
import { actionInputSchema } from '../../../../../src/sn/flow/authoring/FlowActionSteps';
import { triggerOutputFromRow } from '../../../../../src/sn/flow/authoring/FlowTriggers';
import { planLabelCache } from '../../../../../src/sn/flow/authoring/FlowDataPills';
import { FLOW_LOGIC_DEFINITIONS } from '../../../../../src/sn/flow/authoring/FlowLogic';
import type {
    FlowActionDefinitionResult,
    FlowPillColumnReader,
    FlowTriggerBuild,
    ResolvedActionType,
    ResolvedSubflow
} from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { FlowAuthoringManager } from '../../../../../src/sn/flow/FlowAuthoringManager';
import { ServiceNowInstance } from '../../../../../src/sn/ServiceNowInstance';

const WIRE = (JSON.parse(readFileSync(new URL('../fixtures/flow-manifest-spike-a.json', import.meta.url), 'utf8')) as {
    entries: Record<string, { response: { result: Record<string, unknown> | Array<Record<string, unknown>> } }>
}).entries;

const LOG_ID = '0e0ae8c2531003003bf1d9109ec587c8';
const UPDATE_ID = 'baf174c8c3c232002841b63b12d3aee4';
const SUBFLOW_ID = '1234567890abcdef1234567890abcdef';
const REAL_FLOW = 'a96b7fd593d51b10aacd7bfdfaba1062';

function env(value: string) {
    return { schemaless: false, schemalessValue: '', value };
}

function definitionOf(entry: string): FlowActionDefinitionResult {
    const definition = WIRE[entry].response.result as Record<string, unknown>;
    return {
        success: true,
        name: definition['name'] as string,
        schema: actionInputSchema(definition),
        outputs: (definition['outputs'] as Array<Record<string, unknown>>) ?? [],
        metadata: definition['metadata'],
        definition
    };
}

function triggerBuild(flowSysId: string): FlowTriggerBuild {
    return {
        insert: {
            flowSysId, name: 'Created', type: 'record_create', triggerType: 'Record', triggerDefinitionId: '798916a0c31322002841b63b12d3ae7c', metadata: '{}',
            inputs: [{
                name: 'table', value: env('incident'), displayValue: env('Incident'), displayField: 'number', scriptActive: false, label: 'Table',
                internalType: 'table_name', fromTemplate: false, order: 1, valueSysId: '', mandatory: true
            }]
        },
        definition: { sysId: '798916a0c31322002841b63b12d3ae7c', name: 'Created', type: 'record_create', triggerType: 'Record' },
        outputs: (WIRE['1'].response.result as Array<Record<string, unknown>>).map(row => triggerOutputFromRow(row))
    };
}

const SUBFLOW: ResolvedSubflow = {
    sysId: SUBFLOW_ID,
    subflowSysId: SUBFLOW_ID,
    name: 'Notify requester',
    scope: 'global',
    inputSchema: [{ id: 'ticket_number', name: 'ticket_number', type: 'string', label: 'Ticket number' }],
    outputs: [{ name: 'summary', label: 'Summary', type: 'string' }],
    published: false
};

function reader(overrides: Partial<FlowManifestPlanReader> = {}): FlowManifestPlanReader {
    const manager = new FlowAuthoringManager({ getAlias: () => 'x', getHost: () => 'x' } as unknown as ServiceNowInstance);
    const readColumn: FlowPillColumnReader = async (_table, element) =>
        ({ table: 'task', element, label: element.charAt(0).toUpperCase() + element.slice(1), internalType: 'string', choice: '0', reference: '' });
    return {
        buildFlowProperties: options => manager.buildFlowProperties(options),
        buildTrigger: async flowSysId => triggerBuild(flowSysId),
        resolveActionType: async (type): Promise<ResolvedActionType> => {
            if (type === 'Log' || type === LOG_ID) return { success: true, sysId: LOG_ID, name: 'Log' };
            if (type === 'Update Record' || type === UPDATE_ID) return { success: true, sysId: UPDATE_ID, name: 'Update Record' };
            if (type === 'Twice') return { success: false, errorMessage: 'Action type is ambiguous: Twice names 2 action types.', candidates: [] };
            return { success: false, errorMessage: `Published action type not found: ${type}` };
        },
        readActionDefinition: async id => definitionOf(id === LOG_ID ? '3' : '4'),
        resolveSubflow: async () => SUBFLOW,
        resolveStageTemplate: async () => [{ label: 'Request Cancelled', system: true, order: 0, componentIndexes: [] }, { label: 'Fulfilment', order: 1, componentIndexes: [1] }],
        pillColumnReader: () => readColumn,
        planLabelCache: async (uses, sources, options = {}) => planLabelCache(uses, sources, options.readColumn ?? readColumn, options),
        ...overrides
    };
}

function counter(): () => string {
    let n = 0;
    return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
}

const base = {
    name: 'nse plan',
    scope: 'global',
    trigger: { type: 'record_create', table: 'incident' }
};

describe('planFlowCreation', () => {
    it('forward_reference_to_later_step_resolves and parents resolve by order', async () => {
        const plan = await planFlowCreation(reader(), {
            ...base,
            actions: [
                { order: 1, type: 'Log', inputs: { log_level: 'info', log_message: 'later {{step_3.record}}' } },
                { order: 3, type: 'Update Record', parentOrder: 2, inputs: { table_name: 'incident', record: '{{Created_1.current}}', values: { description: 'x' } } }
            ],
            logic: [{ order: 2, type: 'If', condition: '{{Created_1.current.priority}}=1' }]
        }, { newId: counter() });
        const [ifBlock] = plan.contentPatch.flowLogics?.insert ?? [];
        const [log, update] = plan.contentPatch.actions?.insert ?? [];
        // Identities: logic first, then actions.
        expect(ifBlock.uiUniqueIdentifier).toBe('00000000-0000-4000-8000-000000000001');
        expect(update.uiUniqueIdentifier).toBe('00000000-0000-4000-8000-000000000003');
        expect(log.inputs.find(input => input.name === 'log_message')?.value.value).toBe(`later {{${update.uiUniqueIdentifier}.record}}`);
        expect(update.parent).toBe(ifBlock.uiUniqueIdentifier);
        expect(update.parentUiId).toBe(ifBlock.uiUniqueIdentifier);
        expect(log.parent).toBe('');
        expect(plan.steps.map(step => [step.kind, step.order, step.name])).toEqual([['logic', '2', 'If'], ['action', '1', 'Log'], ['action', '3', 'Update Record']]);
    });

    it('label_cache_has_one_entry_per_pill', async () => {
        const plan = await planFlowCreation(reader(), {
            ...base,
            actions: [
                { order: 1, type: 'Log', inputs: { log_level: 'info', log_message: '{{Created_1.current.number}} and {{Created_1.current.number}}' } },
                { order: 2, type: 'Update Record', inputs: { table_name: 'incident', record: '{{Created_1.current}}', values: 'description={{Created_1.current.number}}' } }
            ]
        }, { newId: counter() });
        const entries = plan.contentPatch.labelCache?.insert ?? [];
        expect(entries.map(entry => entry.name)).toEqual(['Created_1.current.number', 'Created_1.current']);
        expect(entries[0].usedInstances).toHaveLength(2);
        expect(entries.every(entry => entry.label)).toBe(true);
    });

    it('unresolved_pill_stops_before_draft', async () => {
        await expect(planFlowCreation(reader(), {
            ...base, actions: [{ order: 1, type: 'Log', inputs: { log_level: 'info', log_message: '{{Created_1.nothing_here}}' } }]
        })).rejects.toThrow(/has no output "nothing_here"/);
    });

    it('ambiguous_action_type_stops_before_draft', async () => {
        await expect(planFlowCreation(reader(), { ...base, actions: [{ type: 'Twice' }] }))
            .rejects.toThrow(/Action 1 \(order 1\): Action type is ambiguous/);
    });

    it('stage_patch_is_separate and flow_id_placeholder_replaced_everywhere', async () => {
        const plan = await planFlowCreation(reader(), {
            ...base,
            actions: [{ order: 1, type: 'Log', inputs: { log_level: 'info', log_message: 'x' } }],
            flowVariables: [{ name: 'attempts', type: 'integer' }],
            stages: [{ label: 'Triage', componentIndexes: [1], system: false }]
        }, { newId: counter() });
        expect(plan.contentPatch.stages).toBeUndefined();
        expect(plan.stagePatch?.stages?.insert?.[0]).toMatchObject({ label: 'Triage', flow: FLOW_ID_PLACEHOLDER, componentIndexes: [1] });
        expect(plan.contentPatch.flowVariables?.insert?.[0]).toMatchObject({ name: 'attempts', type: 'integer' });
        expect(JSON.stringify(plan.contentPatch)).toContain(FLOW_ID_PLACEHOLDER);
        const live = withFlowId(plan, REAL_FLOW);
        expect(JSON.stringify(live.contentPatch)).not.toContain(FLOW_ID_PLACEHOLDER);
        expect(JSON.stringify(live.stagePatch)).not.toContain(FLOW_ID_PLACEHOLDER);
        expect(live.contentPatch.flowId).toBe(REAL_FLOW);
        expect(live.trigger?.insert.flowSysId).toBe(REAL_FLOW);
        expect(live.stagePatch?.stages?.insert?.[0].flow).toBe(REAL_FLOW);
        expect(plan.contentPatch.flowId).toBe(FLOW_ID_PLACEHOLDER);
    });

    it('stage template resolved when stages are absent', async () => {
        const resolveStageTemplate = jest.fn(async () => [{ label: 'Fulfilment', order: 0, componentIndexes: [1] }]);
        const plan = await planFlowCreation(reader({ resolveStageTemplate }), {
            ...base, actions: [{ type: 'Log', inputs: { log_level: 'info', log_message: 'x' } }], stageTemplate: 'Approval'
        });
        expect(resolveStageTemplate).toHaveBeenCalledWith('Approval');
        expect(plan.stagePatch?.stages?.insert).toHaveLength(1);
    });

    it('error handling wraps the steps in a Top Level Try and resolves error pills to the Catch', async () => {
        const plan = await planFlowCreation(reader(), {
            ...base,
            actions: [{ order: 1, type: 'Log', inputs: { log_level: 'info', log_message: 'x' } }],
            errorHandling: { actions: [{ type: 'Log', inputs: { log_level: 'error', log_message: 'Flow failed: {{error.message}}' } }] }
        }, { newId: counter() });
        const logic = plan.contentPatch.flowLogics?.insert ?? [];
        const tryBlock = logic.find(insert => insert.definitionId === FLOW_LOGIC_DEFINITIONS['top level try'].id);
        const catchBlock = logic.find(insert => insert.definitionId === FLOW_LOGIC_DEFINITIONS['top level catch'].id);
        expect(tryBlock?.order).toBe('0');
        expect(catchBlock?.order).toBe('2');
        expect(catchBlock?.connectedTo).toBe(tryBlock?.uiUniqueIdentifier);
        const [main, onError] = plan.contentPatch.actions?.insert ?? [];
        expect(main.parent).toBe(tryBlock?.uiUniqueIdentifier);
        expect(onError.order).toBe('3');
        expect(onError.parent).toBe(catchBlock?.uiUniqueIdentifier);
        expect(onError.inputs.find(input => input.name === 'log_message')?.value.value).toBe(`Flow failed: {{${catchBlock?.uiUniqueIdentifier}.__status__.message}}`);
        expect(plan.contentPatch.labelCache?.insert?.[0].label).toBeTruthy();
    });

    it('subflow step goes after actions and logic, binds inputs and warns when unpublished', async () => {
        const plan = await planFlowCreation(reader(), {
            ...base,
            actions: [{ type: 'Log', inputs: { log_level: 'info', log_message: 'x' } }],
            subflows: [{ subflow: 'Notify requester', inputs: { ticket_number: '{{Created_1.current.number}}' }, waitForCompletion: true }]
        }, { newId: counter() });
        const [step] = plan.contentPatch.subflows?.insert ?? [];
        expect(step).toMatchObject({ subflowSysId: SUBFLOW_ID, order: '2', waitForCompletion: { name: 'wait_for_completion', value: 'true' } });
        expect(plan.subflowChangedInputs[step.uiUniqueIdentifier]).toEqual(['ticket_number']);
        expect(plan.warnings.join(' ')).toMatch(/not published/);
    });

    it('a subflow manifest sends its inputs and outputs and resolves {{subflow.x}}', async () => {
        const plan = await planFlowCreation(reader(), {
            name: 'nse sub', scope: 'global', type: 'subflow',
            inputs: [{ name: 'ticket_number', label: 'Ticket number', mandatory: true }],
            outputs: [{ name: 'summary' }],
            logic: [{ order: 1, type: 'Assign Subflow Outputs', values: { summary: '{{subflow.ticket_number}}' } }]
        }, { newId: counter() });
        expect(plan.trigger).toBeUndefined();
        expect(plan.contentPatch.triggerInstances).toBeUndefined();
        expect(plan.contentPatch.inputs?.insert?.[0].name).toBe('ticket_number');
        expect(plan.contentPatch.outputs?.insert?.[0].name).toBe('summary');
        expect(plan.contentPatch.labelCache?.insert?.[0]).toMatchObject({ name: 'subflow.ticket_number', label: 'Input - Ticket number' });
    });

    it('a stageful manifest without content is refused', async () => {
        await expect(planFlowCreation(reader(), { name: 'nse sub', scope: 'global', type: 'subflow', stages: [{ label: 'A', componentIndexes: [0] }] }))
            .rejects.toThrow(/needs content/);
    });

    it('plan_makes_no_write_calls: only reader methods are used', async () => {
        const stub = reader();
        const calls: string[] = [];
        const spied = Object.fromEntries(Object.entries(stub).map(([key, fn]) => [key, (...args: unknown[]) => {
            calls.push(key);
            return (fn as (...a: unknown[]) => unknown)(...args);
        }])) as unknown as FlowManifestPlanReader;
        await planFlowCreation(spied, { ...base, actions: [{ type: 'Log', inputs: { log_level: 'info', log_message: '{{Created_1.current.number}}' } }] });
        expect(new Set(calls)).toEqual(new Set(['buildFlowProperties', 'buildTrigger', 'resolveActionType', 'readActionDefinition', 'pillColumnReader', 'planLabelCache']));
    });
});
