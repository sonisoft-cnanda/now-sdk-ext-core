/**
 * Unit tests for flow logic blocks (NSE-119): the definition table, insert and update building
 * (golden against the creation mutation the instance accepted in the Phase 0 spike, wire.jsonl
 * entry 98), link resolution, whole-plan validation, top-level error handling and the preservation check.
 */

import { describe, it, expect } from '@jest/globals';
import {
    CONTAINER_LOGIC_TYPES,
    FLOW_LOGIC_DEFINITIONS,
    applyTopLevelTryParent,
    buildFlowLogicInsert,
    buildFlowLogicUpdate,
    flowLogicDefinitionById,
    flowLogicDefinitionFor,
    planErrorHandling,
    planFlowLogicInserts,
    resolveFlowLogicLink,
    validateErrorHandling,
    validateFlowLogicSpecs,
    validateStepPlan,
    verifyLogicPreserved
} from '../../../../../src/sn/flow/authoring/FlowLogic';
import {
    FlowDefinitionReadResult,
    FlowLogicSpec,
    FlowStepPlanEntry
} from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { toGraphQLInputObject } from '../../../../../src/util/GraphQLLiteral';
import { buildFlowPatchDocument } from '../../../../../src/sn/flow/authoring/FlowPatchBuilder';
import { verifyStepReadback } from '../../../../../src/sn/flow/authoring/FlowReadback';

const FLOW_ID = '46ab7fd593d51b10aacd7bfdfaba108d';
const IF_UI = 'c783c8c6-3928-43d3-81a1-25bcef706104';
const ELSE_UI = 'f68943ac-87e9-42c2-b9ce-a07a1aa3c458';
const LOG_1_UI = '4dbce828-ba56-44d4-9831-1219d025d2a3';
const LOG_3_UI = 'c41247fd-e8c9-4688-89b7-7909c68823e4';
const LOG_5_UI = 'c96df72d-a9b9-4569-b15a-f93a4de5a069';

/** wire.jsonl entry 98: the flowLogics section of the accepted creation mutation, verbatim. */
const ACCEPTED_LOGIC_SECTION = "flowLogics: {insert: [{order: \"2\", uiUniqueIdentifier: \"c783c8c6-3928-43d3-81a1-25bcef706104\", parent: \"\", par" +
    "entUiId: \"\", connectedTo: \"\", metadata: \"{\\\"predicates\\\":[]}\", flowSysId: \"46ab7fd593d51b10aacd7bfdfaba108d\", " +
    "generationSource: \"\", definitionId: \"af4e1945c3e232002841b63b12d3ae3e\", type: \"flowlogic\", inputs: [{name: \"co" +
    "ndition_name\", value: {schemaless: false, schemalessValue: \"\", value: \"\"}}, {name: \"condition\", value: {schema" +
    "less: false, schemalessValue: \"\", value: \"{{Created_1.current.priority}}=1\"}}], outputsToAssign: [], flowLogic" +
    "Definition: {id: \"af4e1945c3e232002841b63b12d3ae3e\", name: \"If\", description: \"Selectively apply one or more a" +
    "ctions only when a list of conditions is met.\", connectedTo: \"\", quiescence: \"never\", compilationClass: \"com.g" +
    "lide.flow.compiler.logic_block.IfCompiler\", order: 1, type: \"IF\", visible: true, attributes: \"allow_children=t" +
    "rue,allow_siblings=true,icon_class=diamond-if-icon,line_type=q_if_curve,pills_draggable_outside_block=false,\"," +
    " userCanRead: true, category: \"\", inputs: [], variables: \"[]\"}}, {order: \"4\", uiUniqueIdentifier: \"f68943ac-87" +
    "e9-42c2-b9ce-a07a1aa3c458\", parent: \"\", parentUiId: \"\", connectedTo: \"\", metadata: \"{\\\"predicates\\\":[]}\", flow" +
    "SysId: \"46ab7fd593d51b10aacd7bfdfaba108d\", generationSource: \"\", definitionId: \"1f781bf3c32232002841b63b12d3ae" +
    "e6\", type: \"flowlogic\", inputs: [], outputsToAssign: [], flowLogicDefinition: {id: \"1f781bf3c32232002841b63b12" +
    "d3aee6\", name: \"Else\", description: \"Else statement\", connectedTo: \"666e5545c3e232002841b63b12d3ae99,af4e1945c" +
    "3e232002841b63b12d3ae3e\", quiescence: \"never\", compilationClass: \"com.glide.flow.compiler.logic_block.ElseComp" +
    "iler\", order: 3, type: \"ELSE\", visible: true, attributes: \"allow_children=true,allow_siblings=true,disable_ope" +
    "ning=true,icon_class=else-icon,line_type=q_if_curve,pills_draggable_outside_block=false,\", userCanRead: true, " +
    "category: \"\", inputs: [], variables: \"[]\"}}]}";

/** wire.jsonl entry 117 (inspectB): the saved If, trimmed to the fields the read-back compares. */
const SAVED_IF: Record<string, unknown> = {
    id: 'ebabfb1993d51b10aacd7bfdfaba1001',
    flowSysId: FLOW_ID,
    order: '2',
    displayText: '',
    uiUniqueIdentifier: IF_UI,
    metadata: {},
    parent: '',
    inputs: [
        { name: 'condition', value: '{{Created_1.current.priority}}=1', displayValue: '{{Created_1.current.priority}}=1', scriptActive: false },
        { name: 'condition_name', value: '', displayValue: '', scriptActive: false }
    ],
    connectedTo: '',
    definitionId: 'af4e1945c3e232002841b63b12d3ae3e',
    flowLogicDefinition: { id: 'af4e1945c3e232002841b63b12d3ae3e', name: 'If', type: 'IF' }
};

const SPIKE_SPECS: FlowLogicSpec[] = [
    { order: 2, type: 'If', condition: '{{Created_1.current.priority}}=1' },
    { order: 4, type: 'Else' }
];

function ids(...values: string[]): () => string {
    const queue = [...values];
    return () => {
        const next = queue.shift();
        if (next === undefined) throw new Error('id factory exhausted');
        return next;
    };
}

function definitionWith(flowLogicInstances: Record<string, unknown>[]): FlowDefinitionReadResult {
    return { success: true, definition: { flowLogicInstances }, flowLogicInstances };
}

function insertFor(spec: FlowLogicSpec, extra: { parentUiId?: string; connectedToUiId?: string } = {}) {
    return buildFlowLogicInsert({ flowSysId: FLOW_ID, spec, uiUniqueIdentifier: 'blk-' + spec.order, ...extra });
}

function action(order: number, ui: string, extra: Partial<FlowStepPlanEntry> = {}): FlowStepPlanEntry {
    return { kind: 'action', order: String(order), uiUniqueIdentifier: ui, ...extra };
}

function logic(order: number, ui: string, type: string, extra: Partial<FlowStepPlanEntry> = {}): FlowStepPlanEntry {
    return { kind: 'logic', order: String(order), uiUniqueIdentifier: ui, definitionId: flowLogicDefinitionFor(type)!.id, ...extra };
}

describe('FlowLogic', () => {
    describe('definition table', () => {
        it('table_has_seventeen_entries', () => {
            expect(Object.keys(FLOW_LOGIC_DEFINITIONS)).toHaveLength(17);
            expect(Object.isFrozen(FLOW_LOGIC_DEFINITIONS)).toBe(true);
            expect(Object.isFrozen(FLOW_LOGIC_DEFINITIONS['if'])).toBe(true);
        });

        it('every_id_is_32_hex_and_unique', () => {
            const all = Object.values(FLOW_LOGIC_DEFINITIONS).map(row => row.id);
            for (const id of all) expect(id).toMatch(/^[0-9a-f]{32}$/);
            expect(new Set(all).size).toBe(17);
        });

        it('lookup_is_case_insensitive', () => {
            expect(flowLogicDefinitionFor('  ELSE IF ')?.type).toBe('ELSEIF');
            expect(flowLogicDefinitionFor('Do The Following Until')?.id).toBe('eaeb040687210300e6c2c88fc0e3ec89');
            expect(flowLogicDefinitionFor('decision')?.type).toBe('DECISIONBLOCK');
            expect(flowLogicDefinitionFor('toString')).toBeUndefined();
            expect(flowLogicDefinitionById('d176605ea76103004f27b0d2187901c7')?.name).toBe('End Flow');
        });

        it('names_lower_case_equal_their_keys_and_connections_name_table_ids', () => {
            const known = new Set(Object.values(FLOW_LOGIC_DEFINITIONS).map(row => row.id));
            for (const [key, row] of Object.entries(FLOW_LOGIC_DEFINITIONS)) {
                expect(row.name.toLowerCase()).toBe(key);
                for (const id of row.connectedTo.split(',').filter(Boolean)) expect(known.has(id)).toBe(true);
            }
            expect(CONTAINER_LOGIC_TYPES).toHaveLength(11);
        });

        it('reproduces_editor_values_for_catch_and_decision', () => {
            expect(FLOW_LOGIC_DEFINITIONS['top level catch']).toEqual({
                id: '35d60003e6022010a5e40cdd1254dd23',
                name: 'Top Level Catch',
                type: 'TOP_LEVEL_CATCH',
                description: 'Catch and handle an error',
                compilationClass: 'com.glide.flow.compiler.logic_block.CatchCompiler',
                order: 17,
                connectedTo: '07223332de022010ec58424b73829721,e9060aa2c3013010ace8b740ad40dd51',
                attributes: 'allow_siblings=true,draw_curve=true,line_type=q_curve,visible_in_picker=false,visible_in_ui=false,'
            });
            expect(FLOW_LOGIC_DEFINITIONS['decision'].order).toBe(-1);
            expect(FLOW_LOGIC_DEFINITIONS['parallel branch'].compilationClass).toBe('');
        });
    });

    describe('golden: wire.jsonl entry 98', () => {
        it('inserts_equal_the_accepted_mutation_byte_for_byte', () => {
            const inserts = [
                buildFlowLogicInsert({ flowSysId: FLOW_ID, spec: SPIKE_SPECS[0], uiUniqueIdentifier: IF_UI }),
                buildFlowLogicInsert({ flowSysId: FLOW_ID, spec: SPIKE_SPECS[1], uiUniqueIdentifier: ELSE_UI })
            ];
            const serialized = inserts.map(insert => toGraphQLInputObject(insert as unknown as Record<string, unknown>));
            expect(`flowLogics: {insert: [${serialized.join(', ')}]}`).toBe(ACCEPTED_LOGIC_SECTION);
        });

        it('plan_reproduces_the_section_and_resolves_nested_actions', () => {
            const plan = planFlowLogicInserts({
                flowSysId: FLOW_ID,
                specs: SPIKE_SPECS,
                steps: [action(1, LOG_1_UI), action(3, LOG_3_UI, { parentOrder: 2 }), action(5, LOG_5_UI, { parentOrder: 4 })],
                newId: ids(IF_UI, ELSE_UI)
            });
            const document = buildFlowPatchDocument({ flowId: FLOW_ID, flowLogics: { insert: plan.inserts } });
            expect(document).toContain(ACCEPTED_LOGIC_SECTION);
            const byUi = new Map(plan.steps.map(step => [step.uiUniqueIdentifier, step]));
            expect(byUi.get(LOG_1_UI)?.parentUiId).toBeUndefined();
            expect(byUi.get(LOG_3_UI)).toMatchObject({ parent: IF_UI, parentUiId: IF_UI });
            expect(byUi.get(LOG_5_UI)).toMatchObject({ parent: ELSE_UI, parentUiId: ELSE_UI });
            expect(byUi.get(LOG_3_UI)?.parentOrder).toBeUndefined();
            expect(plan.uiIdByOrder).toEqual({ 2: IF_UI, 4: ELSE_UI });
        });

        it('readback_of_the_spike_if_verifies', () => {
            const insert = buildFlowLogicInsert({ flowSysId: FLOW_ID, spec: SPIKE_SPECS[0], uiUniqueIdentifier: IF_UI });
            const problems = verifyStepReadback(definitionWith([SAVED_IF]), [insert as unknown as Record<string, unknown>], 'logic');
            expect(problems).toEqual([]);
        });
    });

    describe('inserts', () => {
        it('if_insert_has_condition_name_then_condition', () => {
            const insert = insertFor({ order: 3, type: 'If', label: 'Problem was created', condition: '{{step_2.record}}ISNOTEMPTY' });
            expect(insert.inputs.map(input => input.name)).toEqual(['condition_name', 'condition']);
            expect(insert.inputs[0].value.value).toBe('Problem was created');
            expect(insert.inputs[1].value).toEqual({ schemaless: false, schemalessValue: '', value: '{{step_2.record}}ISNOTEMPTY' });
            const until = insertFor({ order: 4, type: 'do the following until' });
            expect(until.inputs.map(input => input.name)).toEqual(['condition_name', 'condition']);
        });

        it('metadata_is_predicates_string_and_keys_in_editor_order', () => {
            const insert = insertFor({ order: 3, type: 'For Each', inputs: { items: '{{step_1.Records}}' } });
            expect(insert.metadata).toBe('{"predicates":[]}');
            expect(insert.type).toBe('flowlogic');
            expect(Object.keys(insert)).toEqual(['order', 'uiUniqueIdentifier', 'parent', 'parentUiId', 'connectedTo', 'metadata',
                'flowSysId', 'generationSource', 'definitionId', 'type', 'inputs', 'outputsToAssign', 'flowLogicDefinition']);
            expect(insert.inputs).toEqual([{ name: 'items', value: { schemaless: false, schemalessValue: '', value: '{{step_1.Records}}' } }]);
        });

        it('definition_copy_has_fourteen_keys', () => {
            const copy = insertFor({ order: 1, type: 'End Flow' }).flowLogicDefinition;
            expect(Object.keys(copy)).toEqual(['id', 'name', 'description', 'connectedTo', 'quiescence', 'compilationClass', 'order',
                'type', 'visible', 'attributes', 'userCanRead', 'category', 'inputs', 'variables']);
        });

        it('resolve_value_rewrites_condition_label_and_inputs', () => {
            const insert = buildFlowLogicInsert({
                flowSysId: FLOW_ID,
                spec: { order: 2, type: 'Else If', label: 'L', condition: '{{step_1.record}}ISEMPTY', inputs: { extra: null } },
                uiUniqueIdentifier: 'x',
                resolveValue: value => value.replace('step_1', 'abc')
            });
            expect(insert.inputs.map(input => [input.name, input.value.value])).toEqual([
                ['condition_name', 'L'], ['condition', '{{abc.record}}ISEMPTY'], ['extra', '']
            ]);
        });

        it('catch_enabled_defaults_to_1_and_false_is_0', () => {
            expect(insertFor({ order: 2, type: 'Catch', connectedToOrder: 1 }, { connectedToUiId: 't' }).inputs)
                .toEqual([{ name: 'enabled', value: { schemaless: false, schemalessValue: '', value: '1' } }]);
            expect(insertFor({ order: 2, type: 'Catch', connectedToOrder: 1, inputs: { enabled: false } }, { connectedToUiId: 't' }).inputs[0].value.value).toBe('0');
        });

        it('catch_insert_without_identity_refused', () => {
            expect(() => insertFor({ order: 2, type: 'Catch', connectedToOrder: 1 })).toThrow(/needs the identity/);
        });

        it('set_flow_variables_builds_flowVariables', () => {
            const insert = insertFor({ order: 2, type: 'Set Flow Variables', values: { counter: '1', note: '{{step_1.record}}' } });
            expect(insert.flowVariables).toEqual([
                { id: '', name: 'counter', children: [], displayValue: { value: '' }, value: { schemaless: false, schemalessValue: '', value: '1' } },
                { id: '', name: 'note', children: [], displayValue: { value: '' }, value: { schemaless: false, schemalessValue: '', value: '{{step_1.record}}' } }
            ]);
            expect(insert.outputsToAssign).toEqual([]);
            expect(Object.keys(insert)).toHaveLength(14);
            expect(Object.keys(insert).slice(-3)).toEqual(['outputsToAssign', 'flowVariables', 'flowLogicDefinition']);
            expect(insertFor({ order: 2, type: 'Set Flow Variables' }).flowVariables).toBeUndefined();
        });

        it('assign_subflow_outputs_builds_outputsToAssign', () => {
            const insert = insertFor({ order: 2, type: 'Assign Subflow Outputs', values: { result: 'done' } });
            expect(insert.outputsToAssign).toEqual([
                { name: 'result', children: [], displayValue: { value: '' }, value: { schemaless: false, schemalessValue: '', value: 'done' } }
            ]);
            expect(insert.flowVariables).toBeUndefined();
        });

        it('invalid_condition_refused_before_any_write', () => {
            expect(() => insertFor({ order: 2, type: 'If', condition: 'priority=1' })).toThrow(/will not resolve/);
            expect(() => validateFlowLogicSpecs([{ order: 2, type: 'If', inputs: { condition: 'x == 1' } }])).toThrow(/will not resolve/);
        });
    });

    describe('spec validation', () => {
        it('condition_on_for_each_refused', () => {
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'For Each', condition: '{{a.b}}=1' }])).toThrow(/only on If/);
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'For Each', label: 'x' }])).toThrow(/only on If/);
        });

        it('values_only_on_assignment_blocks', () => {
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'If', values: { a: 'b' } }])).toThrow(/values are supported only/);
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'Set Flow Variables', values: { a: 1 as unknown as string } }])).toThrow(/must be a string/);
        });

        it('unknown_fields_types_and_orders_refused', () => {
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'If', uiUniqueIdentifier: 'x' } as unknown as FlowLogicSpec])).toThrow(/caller identities/);
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'Switch' }])).toThrow(/unsupported flow logic type/);
            expect(() => validateFlowLogicSpecs([{ order: 0, type: 'If' }])).toThrow(/positive integer/);
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'If' }, { order: 1, type: 'Else' }])).toThrow(/more than once/);
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'End Flow', inputs: { a: {} as unknown as string } }])).toThrow(/string, number, boolean or null/);
        });

        it('condition_aliases_must_agree', () => {
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'If', condition: '{{a.b}}=1', inputs: { condition: '{{a.b}}=2' } }])).toThrow(/conflict/);
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'If', label: 'a', inputs: { condition_name: 'b' } }])).toThrow(/conflict/);
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'If', label: 'a', inputs: { condition_name: 'a' } }])).not.toThrow();
        });

        it('catch_requires_connection', () => {
            expect(() => validateFlowLogicSpecs([{ order: 2, type: 'Catch' }])).toThrow(/set connectedToOrder to the Try/);
            expect(() => validateFlowLogicSpecs([{ order: 2, type: 'Top Level Catch' }])).toThrow(/Top Level Try/);
        });

        it('explicit_top_level_blocks_conflict_with_error_handling', () => {
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'Top Level Try' }], { hasErrorHandling: true })).toThrow(/conflicts with errorHandling/);
            expect(() => validateFlowLogicSpecs([{ order: 1, type: 'Top Level Try' }])).not.toThrow();
        });
    });

    describe('links', () => {
        const plan = (specs: FlowLogicSpec[], steps: FlowStepPlanEntry[] = []) =>
            planFlowLogicInserts({ flowSysId: FLOW_ID, specs, steps, newId: ids('u1', 'u2', 'u3', 'u4', 'u5') });

        it('catch_must_connect_to_try', () => {
            expect(() => plan([{ order: 1, type: 'If' }, { order: 2, type: 'Catch', connectedToOrder: 1 }])).toThrow(/must connect to a Try/);
            const ok = plan([{ order: 1, type: 'Try' }, { order: 2, type: 'Catch', connectedToOrder: 1 }]);
            expect(ok.inserts[1].connectedTo).toBe('u1');
        });

        it('parallel_branch_requires_parallel_parent_block', () => {
            expect(() => plan([{ order: 1, type: 'Parallel Branch' }])).toThrow(/Do the following in Parallel/);
            expect(() => plan([{ order: 1, type: 'If' }, { order: 2, type: 'Parallel Branch', connectedToOrder: 1 }])).toThrow(/Do the following in Parallel/);
            const ok = plan([{ order: 1, type: 'Do the following in Parallel' }, { order: 2, type: 'Parallel Branch', connectedToOrder: 1 }]);
            expect(ok.inserts[1].connectedTo).toBe('u1');
        });

        it('decision_requires_make_a_decision', () => {
            expect(() => plan([{ order: 1, type: 'Decision' }])).toThrow(/Make a decision/);
            expect(() => plan([{ order: 1, type: 'For Each' }, { order: 2, type: 'Decision', connectedToOrder: 1 }])).toThrow(/Make a decision/);
            expect(() => plan([{ order: 1, type: 'Make a decision' }, { order: 2, type: 'Decision', connectedToOrder: 1 }])).not.toThrow();
        });

        it('else_connection_optional_and_must_name_if_or_else_if', () => {
            const ok = plan([{ order: 1, type: 'If' }, { order: 2, type: 'Else', connectedToOrder: 1 }]);
            expect(ok.inserts[1].connectedTo).toBe('u1');
            expect(plan([{ order: 1, type: 'If' }, { order: 2, type: 'Else' }]).inserts[1].connectedTo).toBe('');
            expect(() => plan([{ order: 1, type: 'For Each' }, { order: 2, type: 'Else', connectedToOrder: 1 }])).toThrow(/If or Else If|Else If or If/);
            expect(() => plan([{ order: 1, type: 'If' }, { order: 2, type: 'For Each', connectedToOrder: 1 }])).toThrow(/does not pair/);
        });

        it('parent_must_be_container', () => {
            expect(() => plan([{ order: 1, type: 'End Flow' }, { order: 2, type: 'If', parentOrder: 1 }])).toThrow(/cannot contain children/);
            const ok = plan([{ order: 1, type: 'For Each' }, { order: 2, type: 'If', parentOrder: 1 }]);
            expect(ok.inserts[1]).toMatchObject({ parent: 'u1', parentUiId: 'u1' });
        });

        it('action_parent_refused', () => {
            expect(() => plan([{ order: 2, type: 'If', parentOrder: 1 }], [action(1, 'a1')])).toThrow(/not a flow logic block/);
            expect(() => plan([{ order: 2, type: 'If', parentOrder: 2 }])).toThrow(/the step itself/);
        });

        it('parent_aliases_must_agree', () => {
            expect(() => plan([{ order: 1, type: 'If' }, { order: 2, type: 'Else' }, { order: 3, type: 'If', parentOrder: 1, parentUiId: 'u2' }]))
                .toThrow(/Conflicting parent aliases/);
            expect(() => plan([{ order: 1, type: 'If' }, { order: 3, type: 'If', parentOrder: 1, parentUiId: 'u1' }])).not.toThrow();
        });

        it('duplicate_order_across_kinds_refused', () => {
            expect(() => plan([{ order: 1, type: 'If' }], [action(1, 'a1')])).toThrow(/already used by the action step a1/);
            expect(() => validateStepPlan([action(1, 'a1'), { kind: 'subflow', order: '1', uiUniqueIdentifier: 's1' }])).toThrow(/orders must be unique/);
            expect(() => validateStepPlan([action(1, 'a1'), action(2, 'a1')])).toThrow(/identity a1 is used more than once/);
        });

        it('resolve_link_by_identity', () => {
            const steps = [logic(1, 'if-1', 'if')];
            expect(resolveFlowLogicLink(steps, ['if-1'], 'parent', 'x')).toBe('if-1');
            expect(resolveFlowLogicLink(steps, [undefined], 'parent', 'x')).toBe('');
        });
    });

    describe('validateStepPlan', () => {
        it('parent_cycle_refused', () => {
            expect(() => validateStepPlan([
                logic(1, 'a', 'if', { parent: 'b', parentUiId: 'b' }),
                logic(2, 'b', 'for each', { parent: 'a', parentUiId: 'a' })
            ])).toThrow(/Cyclic/);
        });

        it('try_with_two_catches_refused', () => {
            expect(() => validateStepPlan([
                logic(1, 't', 'try'),
                logic(2, 'c1', 'catch', { connectedTo: 't' }),
                logic(3, 'c2', 'catch', { connectedTo: 't' })
            ])).toThrow(/already has a Catch/);
        });

        it('catch_and_try_must_be_siblings', () => {
            expect(() => validateStepPlan([
                logic(1, 'i', 'if'),
                logic(2, 't', 'try', { parentUiId: 'i' }),
                logic(3, 'c', 'catch', { connectedTo: 't' })
            ])).toThrow(/siblings/);
            expect(() => validateStepPlan([
                logic(1, 'i', 'if'),
                logic(2, 't', 'try', { parentUiId: 'i' }),
                logic(3, 'c', 'catch', { connectedTo: 't', parent: 'i', parentUiId: 'i' })
            ])).not.toThrow();
        });

        it('top_level_catch_must_connect_to_top_level_try', () => {
            expect(() => validateStepPlan([logic(1, 't', 'try'), logic(2, 'c', 'top level catch', { connectedTo: 't' })])).toThrow(/Top Level Try/);
        });

        it('non_container_and_missing_parents_refused', () => {
            expect(() => validateStepPlan([logic(1, 'e', 'end flow'), action(2, 'a', { parentUiId: 'e' })])).toThrow(/cannot contain children/);
            expect(() => validateStepPlan([action(1, 'p'), action(2, 'a', { parentUiId: 'p' })])).toThrow(/cannot contain children/);
            expect(() => validateStepPlan([action(2, 'a', { parentUiId: 'ghost' })])).toThrow(/not a step of the flow/);
            expect(() => validateStepPlan([logic(1, 'i', 'if'), action(2, 'a', { parent: 'i', parentUiId: 'x' })])).toThrow(/conflicting parent/);
            expect(() => validateStepPlan([action(2, 'a', { parentOrder: 1 })])).toThrow(/unresolved parentOrder/);
        });

        it('unknown_saved_block_definition_is_not_judged', () => {
            expect(() => validateStepPlan([
                { kind: 'logic', order: '1', uiUniqueIdentifier: 'w', definitionId: '0123456789abcdef0123456789abcdef' },
                action(2, 'a', { parentUiId: 'w' })
            ])).not.toThrow();
        });

        it('parallel_branch_connection_checked_on_the_plan', () => {
            expect(() => validateStepPlan([logic(1, 'p', 'if'), logic(2, 'b', 'parallel branch', { connectedTo: 'p' })])).toThrow(/Do the following in Parallel/);
        });
    });

    describe('updates', () => {
        it('update_changes_named_inputs_and_parent', () => {
            const update = buildFlowLogicUpdate({
                step: SAVED_IF,
                inputs: { condition: '{{Created_1.current.priority}}=2', condition_name: 'P2' },
                parentUiId: 'blk'
            });
            expect(update).toEqual({
                uiUniqueIdentifier: IF_UI,
                type: 'flowlogic',
                inputs: [
                    { name: 'condition', value: { schemaless: false, schemalessValue: '', value: '{{Created_1.current.priority}}=2' } },
                    { name: 'condition_name', value: { schemaless: false, schemalessValue: '', value: 'P2' } }
                ],
                parent: 'blk',
                parentUiId: 'blk'
            });
        });

        it('update_refuses_unknown_input_bad_condition_and_no_change', () => {
            expect(() => buildFlowLogicUpdate({ step: SAVED_IF, inputs: { items: 'x' } })).toThrow(/has no input "items"; it has condition, condition_name/);
            expect(() => buildFlowLogicUpdate({ step: SAVED_IF, inputs: { condition: 'priority=1' } })).toThrow(/will not resolve/);
            expect(() => buildFlowLogicUpdate({ step: SAVED_IF })).toThrow(/changes nothing/);
            expect(buildFlowLogicUpdate({ step: SAVED_IF, order: 7 }).order).toBe('7');
        });
    });

    describe('error handling', () => {
        const steps = [
            action(1, 'a1'),
            logic(2, 'if-2', 'if'),
            action(3, 'a3', { parent: 'if-2', parentUiId: 'if-2' }),
            { kind: 'subflow' as const, order: '4', uiUniqueIdentifier: 's4' }
        ];

        it('error_handling_inserts_try_at_order_zero', () => {
            const plan = planErrorHandling({ flowSysId: FLOW_ID, steps, newId: ids('try', 'catch') });
            expect(plan.tryInsert).toMatchObject({
                order: '0', uiUniqueIdentifier: 'try', parent: '', parentUiId: '', connectedTo: '', inputs: [],
                definitionId: 'e9060aa2c3013010ace8b740ad40dd51', type: 'flowlogic', metadata: '{"predicates":[]}'
            });
            expect(plan.tryInsert.flowLogicDefinition).toMatchObject({ name: 'Top Level Try', connectedTo: '', type: 'TOP_LEVEL_TRY' });
        });

        it('error_handling_reparents_top_level_steps', () => {
            const plan = planErrorHandling({ flowSysId: FLOW_ID, steps, newId: ids('try', 'catch') });
            expect(plan.reparent).toEqual(['a1', 'if-2', 's4']);
            const inserts = [{ uiUniqueIdentifier: 'a1', parent: '', parentUiId: '' }, { uiUniqueIdentifier: 'a3', parent: 'if-2', parentUiId: 'if-2' }];
            applyTopLevelTryParent(inserts, plan);
            expect(inserts).toEqual([{ uiUniqueIdentifier: 'a1', parent: 'try', parentUiId: 'try' }, { uiUniqueIdentifier: 'a3', parent: 'if-2', parentUiId: 'if-2' }]);
        });

        it('error_handling_catch_after_last_step', () => {
            const plan = planErrorHandling({ flowSysId: FLOW_ID, steps: [...steps, action(9, 'a9', { order: '2➛9' } as Partial<FlowStepPlanEntry>)], newId: ids('try', 'catch') });
            expect(plan.catchOrder).toBe(5);
            expect(plan.firstErrorOrder).toBe(6);
            expect(plan.catchInsert).toMatchObject({
                order: '5', uiUniqueIdentifier: 'catch', parent: '', connectedTo: 'try',
                definitionId: '35d60003e6022010a5e40cdd1254dd23',
                inputs: [{ name: 'enabled', value: { schemaless: false, schemalessValue: '', value: '1' } }]
            });
            expect(plan.catchInsert.flowLogicDefinition.connectedTo).toBe('07223332de022010ec58424b73829721,e9060aa2c3013010ace8b740ad40dd51');
            const whole = [
                ...steps.map(step => (plan.reparent.includes(step.uiUniqueIdentifier) ? { ...step, parent: 'try', parentUiId: 'try' } : step)),
                logic(0, 'try', 'top level try'),
                logic(5, 'catch', 'top level catch', { connectedTo: 'try' }),
                action(6, 'err', { parentUiId: 'catch' })
            ];
            expect(() => validateStepPlan(whole)).not.toThrow();
        });

        it('error_handling_on_empty_flow_and_refusals', () => {
            expect(planErrorHandling({ flowSysId: FLOW_ID, steps: [], newId: ids('t', 'c') }).catchOrder).toBe(1);
            expect(() => planErrorHandling({ flowSysId: FLOW_ID, steps: [logic(0, 't', 'top level try')] })).toThrow(/already has a top-level/);
            expect(() => planErrorHandling({ flowSysId: FLOW_ID, steps: [action(1, 'a'), action(1, 'b')] })).toThrow(/Ambiguous/);
        });

        it('validate_error_handling', () => {
            expect(() => validateErrorHandling({ actions: [{ type: 'Log', inputs: { message: '{{error.message}}' } }] })).not.toThrow();
            expect(() => validateErrorHandling([])).toThrow(/must be an object/);
            expect(() => validateErrorHandling({ handler: 1 })).toThrow(/Unsupported errorHandling field/);
            expect(() => validateErrorHandling({ actions: [{ type: 'Log', order: 3 }] })).toThrow(/identities are allocated/);
            expect(() => validateErrorHandling({ actions: [{ inputs: {} }] })).toThrow(/requires type/);
            expect(() => validateErrorHandling({ actions: [{ type: 'Log', inputs: 'x' }] })).toThrow(/inputs must be an object/);
        });
    });

    describe('verifyLogicPreserved', () => {
        it('accepts_updated_inputs_and_new_blocks_and_flags_other_changes', () => {
            const update = buildFlowLogicUpdate({ step: SAVED_IF, inputs: { condition: '{{Created_1.current.priority}}=2' } });
            const after = {
                ...SAVED_IF,
                metadata: { predicates: ['x'] },
                inputs: [
                    { name: 'condition_name', value: '', displayValue: '', scriptActive: false },
                    { name: 'condition', value: '{{Created_1.current.priority}}=2', displayValue: '{{Created_1.current.priority}}=2', scriptActive: false }
                ]
            };
            const added = { uiUniqueIdentifier: 'new', order: '9' };
            expect(verifyLogicPreserved(definitionWith([SAVED_IF]), definitionWith([after, added]), [{ uiUniqueIdentifier: 'new' }], [update])).toEqual([]);
            const moved = { ...SAVED_IF, order: '7' };
            expect(verifyLogicPreserved(definitionWith([SAVED_IF]), definitionWith([moved]), [], [])).toHaveLength(1);
            expect(verifyLogicPreserved(definitionWith([SAVED_IF]), definitionWith([]), [], [], ['ebabfb1993d51b10aacd7bfdfaba1001'])).toEqual([]);
        });
    });
});
