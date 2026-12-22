/**
 * Unit tests for the flow manifest validator and normalizer (NSE-123). Manifests: the CLI help
 * example, the 6-flow-author-revision create.yaml content, and the
 * catalog example of the story.
 */

import { describe, it, expect } from '@jest/globals';
import { validateFlowManifest, normalizeFlowManifest } from '../../../../../src/sn/flow/authoring/FlowManifest';

/** The `flows create --help` example. */
const HELP_EXAMPLE = {
    name: 'Link a problem to every P1 incident',
    scope: 'global',
    trigger: { type: 'record_create', table: 'incident', condition: 'priority=1' },
    actions: [
        { order: 1, type: 'Create Record', inputs: { table_name: 'problem', values: { short_description: 'P1 {{Created_1.current.number}}' } } },
        { order: 3, type: 'Update Record', parentOrder: 2, inputs: { table_name: 'incident', record: '{{Created_1.current}}', values: { problem_id: '{{step_1.record}}' } } }
    ],
    logic: [{ order: 2, type: 'If', condition: '{{step_1.record}}ISNOTEMPTY' }]
};

/** The story's catalog manifest (every section). */
const CATALOG_EXAMPLE = {
    name: 'Catalog approval and fulfillment',
    description: 'Approve, fulfil and close a requested item',
    scope: 'global',
    type: 'flow',
    runAs: 'system',
    trigger: { type: 'service_catalog' },
    flowVariables: [{ name: 'attempts', label: 'Attempts', type: 'integer' }],
    actions: [
        { order: 1, type: 'Ask For Approval', inputs: { record: '{{Service Catalog_1.request_item}}' } },
        { order: 3, type: 'Create Catalog Task', parentOrder: 2, inputs: { ah_table_name: 'sc_task' } },
        { order: 4, type: 'baf174c8c3c232002841b63b12d3aee4', parentOrder: 2, inputs: { values: { state: '3' } } }
    ],
    logic: [
        { order: 2, type: 'If', label: 'Approved', condition: '{{step_1.approval_state}}=approved' },
        { order: 5, type: 'Set Flow Variables', values: { attempts: '1' } }
    ],
    subflows: [{ order: 6, subflow: 'Notify requester', inputs: { ticket_number: '{{Service Catalog_1.request_item.number}}' }, waitForCompletion: true }],
    stages: [{ label: 'Waiting for Approval', componentIndexes: [1] }, { label: 'Fulfillment', componentIndexes: [3, 4] }],
    errorHandling: { actions: [{ type: 'Log', inputs: { log_level: 'error', log_message: 'Flow failed: {{error.message}}' } }] }
};

describe('validateFlowManifest', () => {
    it('minimal_flow_manifest_accepted', () => {
        const manifest = validateFlowManifest({
            name: 'nse_minimal', scope: 'global',
            trigger: { type: 'record_create_or_update', table: 'incident', condition: 'active=true' },
            actions: []
        });
        expect(manifest).toMatchObject({ name: 'nse_minimal', type: 'flow', runAs: 'user', description: '', actions: [], logic: [], subflows: [] });
        expect(manifest.trigger).toEqual({ type: 'record_create_or_update', table: 'incident', condition: 'active=true' });
    });

    it('help_example_accepted', () => {
        const manifest = validateFlowManifest(HELP_EXAMPLE);
        expect(manifest.actions.map(action => [action.order, action.parentOrder])).toEqual([[1, undefined], [3, 2]]);
        expect(manifest.logic).toEqual([{ order: 2, type: 'If', condition: '{{step_1.record}}ISNOTEMPTY' }]);
    });

    it('catalog_example_accepted_with_every_section', () => {
        const manifest = validateFlowManifest(CATALOG_EXAMPLE);
        expect(manifest.runAs).toBe('system');
        expect(manifest.variables).toEqual([{ name: 'attempts', label: 'Attempts', type: 'integer' }]);
        expect(manifest.logic[0]).toMatchObject({ order: 2, type: 'If', label: 'Approved' });
        expect(manifest.subflows).toEqual([{ subflow: 'Notify requester', order: 6, inputs: { ticket_number: '{{Service Catalog_1.request_item.number}}' }, waitForCompletion: true }]);
        expect(manifest.stages).toHaveLength(2);
        expect(manifest.errorHandling?.actions).toHaveLength(1);
    });

    it('normalizeFlowManifest is the same function', () => {
        expect(normalizeFlowManifest).toBe(validateFlowManifest);
    });

    it('subflow_with_trigger_refused', () => {
        expect(() => validateFlowManifest({ name: 'S', scope: 'global', type: 'subflow', trigger: { type: 'record_create' } })).toThrow(/must not specify a trigger/);
    });

    it('flow_without_trigger_refused', () => {
        expect(() => validateFlowManifest({ name: 'F', scope: 'global', actions: [] })).toThrow(/requires a trigger/);
    });

    it('flow_without_actions_refused, subflow_without_actions_accepted', () => {
        expect(() => validateFlowManifest({ name: 'F', scope: 'global', trigger: { type: 'record_create', table: 'incident' } })).toThrow(/actions array/);
        expect(validateFlowManifest({ name: 'S', scope: 'global', type: 'subflow', inputs: [{ name: 'ticket_number' }] }).inputs).toHaveLength(1);
    });

    it('trigger_type_and_template_refused', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, trigger: { type: 'record_create', template: 'T' } })).toThrow(/either template or type/);
    });

    it('unsupported_trigger_type_refused', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, trigger: { type: 'rest' } })).toThrow(/not supported/);
    });

    it('two_aliases_refused', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, flowLogics: [] })).toThrow(/logic or flowLogics, not both/);
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, subflows: [], subFlows: [] })).toThrow(/subflows or subFlows/);
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, flowVariables: [], variables: [] })).toThrow(/flowVariables or variables/);
    });

    it('aliases_are_folded', () => {
        const manifest = validateFlowManifest({
            ...HELP_EXAMPLE,
            logic: undefined,
            flowLogics: [{ order: 2, name: 'if', conditionName: 'Has record', condition: '{{step_1.record}}ISNOTEMPTY' }],
            variables: [{ label: 'counter', type_label: 'Count' }],
            stageSet: 'Approval'
        });
        expect(manifest.logic).toEqual([{ order: 2, type: 'if', label: 'Has record', condition: '{{step_1.record}}ISNOTEMPTY' }]);
        expect(manifest.variables).toEqual([{ name: 'counter', label: 'counter', typeLabel: 'Count' }]);
        expect(manifest.stageTemplate).toBe('Approval');
    });

    it('conflicting_label_aliases_refused', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, logic: [{ order: 2, type: 'If', label: 'A', condition_name: 'B', condition: '{{step_1.record}}ISNOTEMPTY' }] }))
            .toThrow(/conflicting condition label aliases/);
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, logic: [{ order: 2, type: 'If', name: 'Else' }] })).toThrow(/conflicting type and name/);
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, stageTemplate: 'A', stageSet: 'B' })).toThrow(/different stage sets/);
    });

    it('conflicting_parent_aliases_refused', () => {
        const actions = [{ order: 1, type: 'Log', parent: 2, parentOrder: 3 }];
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, actions })).toThrow(/conflicting parent aliases/);
        const folded = validateFlowManifest({ ...HELP_EXAMPLE, actions: [{ order: 3, type: 'Log', parent: '2' }] });
        expect(folded.actions[0]).toMatchObject({ parentOrder: 2 });
    });

    it('unknown_top_level_key_refused', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, triggers: [] })).toThrow(/Flow manifest field "triggers" is not supported/);
    });

    it('unknown_action_key_refused', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, actions: [{ type: 'Log', uiUniqueIdentifier: 'x' }] })).toThrow(/Action 1 field "uiUniqueIdentifier"/);
    });

    it('stage_states_and_stage_id_refused_at_creation', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, stages: [{ label: 'A', states: { a: 'A' } }] })).toThrow(/states are not accepted/);
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, stages: [{ label: 'A', stageId: 'x' }] })).toThrow(/stageId/);
    });

    it('variable_name_changed_by_sanitizing_refused', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, flowVariables: [{ name: 'Counter' }] })).toThrow(/would be stored as "counter"/);
    });

    it('subflow_io_on_a_flow_refused', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, inputs: [{ name: 'x' }] })).toThrow(/subflow only/);
    });

    it('subflow_step_insert_true_refused_at_creation', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, subflows: [{ subflow: 'S', insert: true }] })).toThrow(/insert applies to a flow update/);
    });

    it('stage_template_beside_stages_is_ignored_with_a_warning', () => {
        const manifest = validateFlowManifest({ ...HELP_EXAMPLE, stages: [{ label: 'A' }], stageTemplate: 'T' });
        expect(manifest.stageTemplate).toBeUndefined();
        expect(manifest.warnings[0]).toMatch(/stageTemplate "T" was ignored/);
    });

    it('action_orders_default_to_position', () => {
        const manifest = validateFlowManifest({ ...HELP_EXAMPLE, logic: [], actions: [{ type: 'Log' }, { type: 'Log' }] });
        expect(manifest.actions.map(action => action.order)).toEqual([1, 2]);
    });

    it('subflow_step_order_defaults_after_actions_and_logic', () => {
        const manifest = validateFlowManifest({ ...HELP_EXAMPLE, subflows: [{ subflow: 'A' }, { subflowSysId: 'B' }] });
        expect(manifest.subflows.map(step => [step.subflow, step.order])).toEqual([['A', 4], ['B', 5]]);
    });

    it('default_order_collision_with_logic_refused', () => {
        expect(() => validateFlowManifest({ ...HELP_EXAMPLE, actions: [{ type: 'Log' }, { type: 'Log' }], logic: [{ order: 2, type: 'If', condition: '{{step_1.x}}ISNOTEMPTY' }] }))
            .toThrow(/Ambiguous step identity or order 2/);
    });

    it.each([
        [{ ...HELP_EXAMPLE, name: '' }, /requires name/],
        [{ ...HELP_EXAMPLE, name: 'A^ORname=B' }, /encoded-query/],
        [{ ...HELP_EXAMPLE, scope: 'Global' }, /not a display name/],
        [{ ...HELP_EXAMPLE, type: 'workflow' }, /Unsupported flow type/],
        [{ ...HELP_EXAMPLE, runAs: 'admin' }, /Unsupported flow runAs/],
        [[], /JSON object/]
    ])('refuses invalid top level %#', (manifest, message) => {
        expect(() => validateFlowManifest(manifest)).toThrow(message);
    });
});
