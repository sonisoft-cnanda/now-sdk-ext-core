/**
 * Unit tests for the data pill helpers (NSE-118): pill syntax and rewriting, pill sources, binding and
 * dot-walking, label cache entries and read-back, and the flow logic condition check.
 * Fixtures are trimmed from the Phase 0 spike's wire.jsonl (entries 1, 6, 27, 32, 77, 98, 117; dev528548).
 */

import { describe, it, expect, jest } from '@jest/globals';
import {
    AmbiguousPillError,
    UnresolvedPillError,
    actionPillSource,
    bindPill,
    buildLabelCacheEntries,
    collectPatchPillUses,
    collectPillUses,
    findPills,
    logicPillSource,
    pillSourcesFromDefinition,
    planLabelCache,
    readLabelCache,
    replacePills,
    resolvePillBinding,
    rewriteStepPills,
    sourcePills,
    subflowPillSource,
    triggerPillSource,
    validateFlowCondition,
    verifyLabelCacheReadback
} from '../../../../../src/sn/flow/authoring/FlowDataPills';
import { triggerOutputFromRow } from '../../../../../src/sn/flow/authoring/FlowTriggers';
import type {
    FlowActionInsert,
    FlowDefinitionReadResult,
    FlowLogicInsert,
    FlowPillColumn,
    FlowPillColumnReader,
    FlowPillSource,
    FlowSubflowStepInsert,
    FlowTriggerInsert
} from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { toGraphQLInputObject } from '../../../../../src/util/GraphQLLiteral';

/* eslint-disable max-len */

const LOG_UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';
const UPDATE_UI = 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551';
const IF_UI = 'c783c8c6-3928-43d3-81a1-25bcef706104';
const UPDATE_UI_98 = 'c41247fd-e8c9-4688-89b7-7909c68823e4';
const CATCH_UI = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const FOREACH_UI = '1b2c3d4e-5f60-4718-9a0b-1c2d3e4f5a6b';
const LOOKUP_UI = '2c3d4e5f-6071-4829-ab1c-2d3e4f5a6b7c';

/** wire.jsonl entry 1, first row: the `current` output of the record_create trigger. */
const WIRE_1_CURRENT_ROW = {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "1e9b880ec37432002841b63b12d3ae89", "value": "1e9b880ec37432002841b63b12d3ae89"}, "column_label": {"display_value": null, "value": "Current"}, "label": {"display_value": "Current", "value": "Current"}, "internal_type": {"display_value": "Document ID", "value": "document_id"}, "element": {"display_value": "current", "value": "current"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "200", "value": "200"}};

/** wire.jsonl entry 1, second row: `table_name`. */
const WIRE_1_TABLE_NAME_ROW = {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "42aa40cac33432002841b63b12d3aea6", "value": "42aa40cac33432002841b63b12d3aea6"}, "column_label": {"display_value": null, "value": "table_name"}, "label": {"display_value": "Table Name", "value": "Table Name"}, "internal_type": {"display_value": "Table Name", "value": "table_name"}, "element": {"display_value": "table_name", "value": "table_name"}, "order": {"display_value": "101", "value": "101"}, "max_length": {"display_value": "200", "value": "200"}};

function envelope(value: string): { schemaless: boolean; schemalessValue: string; value: string } {
    return { schemaless: false, schemalessValue: '', value };
}

/** The trigger insert of wire.jsonl entry 27, trimmed to the table input. */
const TRIGGER_INSERT = {
    flowSysId: 'a96b7fd593d51b10aacd7bfdfaba1062', name: 'Created', type: 'record_create', triggerType: 'Record',
    triggerDefinitionId: '798916a0c31322002841b63b12d3ae7c', metadata: '{}',
    inputs: [{ name: 'table', value: envelope('incident'), displayValue: envelope('Incident'), displayField: 'number', scriptActive: false, label: 'Table', internalType: 'table_name', fromTemplate: false, order: 1, valueSysId: '', mandatory: true }]
} as FlowTriggerInsert;

function triggerSource(): FlowPillSource {
    return triggerPillSource({ insert: TRIGGER_INSERT, outputs: [triggerOutputFromRow(WIRE_1_CURRENT_ROW), triggerOutputFromRow(WIRE_1_TABLE_NAME_ROW)] });
}

function input(name: string, label: string, type: string, value: string): Record<string, unknown> {
    return { id: '', name, children: [], displayField: '', scriptActive: false, parameter: { label, name, type }, value: envelope(value), displayValue: envelope(value) };
}

function actionInsert(order: string, uiUniqueIdentifier: string, inputs: Array<Record<string, unknown>>): FlowActionInsert {
    return {
        actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8', flowSysId: 'a96b7fd593d51b10aacd7bfdfaba1062', generationSource: '', type: 'action',
        order, parent: '', uiUniqueIdentifier, parentUiId: '', metadata: '{}', inputs
    } as unknown as FlowActionInsert;
}

/** The two action inserts of wire.jsonl entry 27, trimmed to the inputs the pills sit in. */
const LOG_INSERT = actionInsert('1', LOG_UI, [
    input('log_level', 'Level', 'choice', 'info'),
    input('log_message', 'Message', 'string', 'nexspike-flow-20261221041230 saw {{Created_1.current.number}}')
]);
const UPDATE_INSERT = actionInsert('2', UPDATE_UI, [
    input('record', 'Record', 'document_id', '{{Created_1.current}}'),
    input('table_name', 'Table', 'table_name', 'incident'),
    input('values', 'Fields', 'template_value', 'description=flow ran nexspike-flow-20261221041230')
]);

/** wire.jsonl entry 4 outputs of Update Record, trimmed. */
const UPDATE_RECORD_OUTPUTS = [{ id: 'a3d270ccc3c632002841b63b12d3aea5', label: 'Record', name: 'record', type: 'document_id' }];

function logicInsert(order: string, uiUniqueIdentifier: string, definitionId: string, name: string, inputs: Array<{ name: string; value: string }>): FlowLogicInsert {
    return {
        order, uiUniqueIdentifier, parent: '', parentUiId: '', connectedTo: '', metadata: '{"predicates":[]}', flowSysId: '46ab7fd593d51b10aacd7bfdfaba108d',
        generationSource: '', definitionId, type: 'flowlogic', inputs: inputs.map(entry => ({ name: entry.name, value: envelope(entry.value) })),
        outputsToAssign: [], flowLogicDefinition: { id: definitionId, name } as FlowLogicInsert['flowLogicDefinition']
    };
}

/** The If block of wire.jsonl entry 98. */
const IF_INSERT = logicInsert('2', IF_UI, 'af4e1945c3e232002841b63b12d3ae3e', 'If', [
    { name: 'condition_name', value: '' },
    { name: 'condition', value: '{{Created_1.current.priority}}=1' }
]);

/** wire.jsonl entries 6 and 77: number and priority come from task (incident inherits them). */
const COLUMNS: Record<string, FlowPillColumn> = {
    'incident.number': { table: 'task', element: 'number', label: 'Number', internalType: 'string', choice: '0', reference: '' },
    'incident.priority': { table: 'task', element: 'priority', label: 'Priority', internalType: 'integer', choice: '1', reference: '' },
    'incident.caller_id': { table: 'incident', element: 'caller_id', label: 'Caller', internalType: 'reference', choice: '0', reference: 'sys_user' },
    'sys_user.name': { table: 'sys_user', element: 'name', label: 'Name', internalType: 'string', choice: '0', reference: '' }
};

function fakeReader(): jest.Mock<FlowPillColumnReader> {
    return jest.fn<FlowPillColumnReader>(async (table: string, element: string) => COLUMNS[`${table}.${element}`] ?? null);
}

function catchSource(): FlowPillSource {
    return logicPillSource(logicInsert('3', CATCH_UI, '35d60003e6022010a5e40cdd1254dd21', 'Catch', []));
}

function lookupSource(): FlowPillSource {
    return actionPillSource(actionInsert('4', LOOKUP_UI, [input('table', 'Table', 'table_name', 'incident')]),
        { name: 'Look Up Records', outputs: [{ name: 'Records', label: 'Records', type: 'records' }] });
}

function forEachSource(): FlowPillSource {
    return logicPillSource(logicInsert('5', FOREACH_UI, '098e1dc5c3e232002841b63b12d3ae33', 'For Each', [{ name: 'items', value: `{{${LOOKUP_UI}.Records}}` }]));
}

/** A saved definition, trimmed from wire.jsonl entry 32's read-back (trigger output label `Record`, Log and Update Record). */
const SAVED_DEFINITION: FlowDefinitionReadResult = {
    success: true,
    triggerInstances: [{
        id: '5fabbb1993d51b10aacd7bfdfaba10d7', name: 'Created', type: 'record_create',
        inputs: [{ name: 'table', value: 'incident', displayValue: 'Incident', parameter: { label: 'Table', name: 'table', type: 'table_name' } }],
        outputs: [{ name: 'current', parameter: { id: '1e9b880ec37432002841b63b12d3ae89', label: 'Record', name: 'current', type: 'document_id', reference: '' } }]
    }],
    actionInstances: [
        { name: 'Log', internalName: 'log', order: '1', uiUniqueIdentifier: LOG_UI, inputs: [{ name: 'log_message', value: 'x', parameter: { label: 'Message', name: 'log_message', type: 'string' } }],
            outputs: null, actionType: { outputs: [{ label: 'Action Status', name: '__action_status__', type: 'object' }] } },
        { name: 'Update Record', internalName: 'update_record', order: '2', uiUniqueIdentifier: UPDATE_UI,
            inputs: [{ name: 'table_name', value: 'incident', parameter: { label: 'Table', name: 'table_name', type: 'table_name' } }],
            outputs: null, actionType: { outputs: [{ id: 'a3d270ccc3c632002841b63b12d3aea5', label: 'Record', name: 'record', type: 'document_id' }] } }
    ],
    flowLogicInstances: [
        { name: 'If: {{Created_1.current.priority}}=1', order: '3', definitionId: 'af4e1945c3e232002841b63b12d3ae3e', uiUniqueIdentifier: IF_UI, inputs: [] },
        { name: 'Catch', order: '4', definitionId: '35d60003e6022010a5e40cdd1254dd21', uiUniqueIdentifier: CATCH_UI, inputs: [] }
    ],
    subFlowInstances: [],
    labelCache: []
};

/** wire.jsonl entry 32 `labelCacheAsJsonString`, verbatim. */
const WIRE_32_LABEL_CACHE = '[{"name":"Created_1.current","label":"Trigger - Created➛Current","type":"document_id","base_type":"document_id","usedInstances":{"c9caa899-afae-4a0b-8aa8-fc2a26fdb551":["record"]}},{"name":"Created_1.current.number","label":"Trigger - Created➛Current➛Number","type":"string","base_type":"string","usedInstances":{"4285e9f2-538b-4bf2-8f0a-f1e411ec691a":["log_message"]}}]';

/** The `labelCache` section of wire.jsonl entry 27 (the accepted creation mutation), verbatim. */
const WIRE_27_LABEL_CACHE = 'insert: [{name: "Created_1.current.number", usedInstances: [{uiUniqueIdentifier: "4285e9f2-538b-4bf2-8f0a-f1e411ec691a", inputName: "log_message"}], label: "Trigger - Created➛Current➛Number", type: "string", base_type: "string"}, {name: "Created_1.current", usedInstances: [{uiUniqueIdentifier: "c9caa899-afae-4a0b-8aa8-fc2a26fdb551", inputName: "record"}], label: "Trigger - Created➛Current", type: "document_id", base_type: "document_id"}]';

/** The `labelCache` section of wire.jsonl entry 98 (If on priority, Update Record on current), verbatim. */
const WIRE_98_LABEL_CACHE = 'insert: [{name: "Created_1.current.priority", usedInstances: [{uiUniqueIdentifier: "c783c8c6-3928-43d3-81a1-25bcef706104", inputName: "condition"}], label: "Trigger - Created➛Current➛Priority", type: "choice", base_type: "choice"}, {name: "Created_1.current", usedInstances: [{uiUniqueIdentifier: "c41247fd-e8c9-4688-89b7-7909c68823e4", inputName: "record"}], label: "Trigger - Created➛Current", type: "document_id", base_type: "document_id"}]';

function serialize(entries: Array<Record<string, unknown>>): string {
    return `insert: [${entries.map(entry => toGraphQLInputObject(entry)).join(', ')}]`;
}

function caught(run: () => unknown): Error {
    try {
        run();
    } catch (error) {
        return error as Error;
    }
    throw new Error('expected a throw');
}

describe('FlowDataPills', () => {
    describe('syntax and rewriting', () => {
        it('finds_all_pills_in_a_value', () => {
            expect(findPills('Incident {{Created_1.current.number}} priority {{ Created_1.current.priority }} again {{Created_1.current.number}}'))
                .toEqual(['Created_1.current.number', 'Created_1.current.priority']);
            expect(findPills({ a: ['{{x.y}}', 3, null], b: { c: 'no pill', d: '{{z.w}}' } })).toEqual(['x.y', 'z.w']);
            expect(findPills(42)).toEqual([]);
            expect(replacePills('a {{ p.q }} b', (pill, match) => `[${pill}|${match}]`)).toBe('a [p.q|{{ p.q }}] b');
        });

        it('step_order_token_rewritten_to_identity', () => {
            const sources = [triggerSource(), actionPillSource(LOG_INSERT, { name: 'Log' }), actionPillSource(UPDATE_INSERT, { name: 'Update Record', outputs: UPDATE_RECORD_OUTPUTS })];
            expect(rewriteStepPills('see {{step_2.record}}', { sources })).toBe(`see {{${UPDATE_UI}.record}}`);
        });

        it('step_order_prefers_action_then_logic_then_subflow', () => {
            const subflow = subflowPillSource({ order: '2', uiUniqueIdentifier: 'sub-ui' } as FlowSubflowStepInsert, { name: 'Child' });
            const logic = logicPillSource(logicInsert('2', 'logic-ui', 'af4e1945c3e232002841b63b12d3ae3e', 'If', []));
            expect(rewriteStepPills('{{2.x}}', { sources: [subflow, logic] })).toBe('{{logic-ui.x}}');
            expect(rewriteStepPills('{{2.x}}', { sources: [subflow] })).toBe('{{sub-ui.x}}');
        });

        it('bare_number_token_rewritten', () => {
            const sources = [triggerSource(), actionPillSource(UPDATE_INSERT, { name: 'Update Record' })];
            expect(rewriteStepPills({ value: '{{2.record}}', list: ['{{2.record.number}}'] }, { sources }))
                .toEqual({ value: `{{${UPDATE_UI}.record}}`, list: [`{{${UPDATE_UI}.record.number}}`] });
        });

        it('step_name_token_rewritten_when_unique', () => {
            const sources = [triggerSource(), actionPillSource(UPDATE_INSERT, { name: 'Update Record' }, ['update_record'])];
            expect(rewriteStepPills('{{Update Record_1.record}}', { sources })).toBe(`{{${UPDATE_UI}.record}}`);
            expect(rewriteStepPills('{{update_record_1.record}}', { sources })).toBe(`{{${UPDATE_UI}.record}}`);
            expect(rewriteStepPills('{{Nobody_1.record}}', { sources })).toBe('{{Nobody_1.record}}');
        });

        it('step_name_with_underscores_matches_spaces', () => {
            const sources = [actionPillSource(UPDATE_INSERT, { name: 'Update  Record' })];
            expect(rewriteStepPills('{{Update_Record_1.record}}', { sources })).toBe(`{{${UPDATE_UI}.record}}`);
            expect(rewriteStepPills('{{UPDATE__record_3.record}}', { sources })).toBe(`{{${UPDATE_UI}.record}}`);
        });

        it('ambiguous_step_name_lists_orders', () => {
            const sources = [actionPillSource(LOG_INSERT, { name: 'Log' }), actionPillSource(actionInsert('3', 'other-ui', []), { name: 'Log' })];
            const error = caught(() => rewriteStepPills('{{Log_1.message}}', { sources }));
            expect(error).toBeInstanceOf(AmbiguousPillError);
            expect(error.message).toBe('Data pill {{Log_1.message}} names 2 steps. Use the order of the one you mean: {{step_1.message}} or {{step_3.message}}. No content write attempted.');
            expect((error as AmbiguousPillError).alternatives).toEqual(['{{step_1.message}}', '{{step_3.message}}']);
        });

        it('trigger_alias_left_as_written', () => {
            const sources = [triggerSource(), actionPillSource(actionInsert('1', 'created-ui', []), { name: 'Created' })];
            expect(rewriteStepPills('{{ Created_1.current }} {{Created_12.current}}', { sources })).toBe('{{Created_1.current}} {{Created_12.current}}');
        });

        it('registered_pill_left_as_written', () => {
            const sources = [actionPillSource(LOG_INSERT, { name: 'Log' })];
            expect(rewriteStepPills('{{Log_1.message}}', { sources, registered: ['Log_1.message'] })).toBe('{{Log_1.message}}');
        });

        it('unknown_order_throws_with_available_pills', () => {
            const sources = [triggerSource(), actionPillSource(UPDATE_INSERT, { name: 'Update Record', outputs: UPDATE_RECORD_OUTPUTS })];
            const error = caught(() => rewriteStepPills('{{step_9.record}}', { sources }));
            expect(error).toBeInstanceOf(UnresolvedPillError);
            expect((error as UnresolvedPillError).available).toEqual(['{{Created_1.current}}', '{{Created_1.table_name}}', '{{step_2.record}}']);
            expect(error.message).toBe('Data pill {{step_9.record}} does not resolve: no step has order 9. Pills that do: {{Created_1.current}}, {{Created_1.table_name}}, {{step_2.record}}. No content write attempted.');
        });

        it('error_message_token_uses_catch_identity', () => {
            const sources = [catchSource()];
            expect(rewriteStepPills('failed: {{error.message}} ({{error.code}})', { sources, catchUiId: CATCH_UI }))
                .toBe(`failed: {{${CATCH_UI}.__status__.message}} ({{${CATCH_UI}.__status__.code}})`);
            expect(rewriteStepPills('{{error.message}}', { sources })).toBe('{{error.message}}');
        });
    });

    describe('binding', () => {
        it('binding_for_trigger_output', () => {
            expect(resolvePillBinding('Created_1.current', [triggerSource()])).toEqual({ label: 'Trigger - Created➛Current', type: 'document_id', table: 'incident' });
            expect(resolvePillBinding('Created_1.table_name', [triggerSource()])).toEqual({ label: 'Trigger - Created➛Table Name', type: 'table_name', table: '' });
        });

        it('binding_for_saved_trigger_uses_saved_label', () => {
            const sources = pillSourcesFromDefinition(SAVED_DEFINITION);
            expect(resolvePillBinding('Created_1.current', sources)).toEqual({ label: 'Trigger - Created➛Record', type: 'document_id', table: 'incident' });
            expect(resolvePillBinding('Created_1.table', sources)).toEqual({ label: 'Trigger - Created➛Table', type: 'table_name', table: '' });
        });

        it('binding_for_action_output', () => {
            const sources = [triggerSource(), actionPillSource(UPDATE_INSERT, { name: 'Update Record', outputs: UPDATE_RECORD_OUTPUTS })];
            // The step's own input `record` is found before its output of the same name.
            expect(resolvePillBinding(`${UPDATE_UI}.record`, sources)).toEqual({ label: '2 - Update Record➛Record', type: 'document_id', table: 'incident' });
            const saved = pillSourcesFromDefinition(SAVED_DEFINITION);
            expect(resolvePillBinding(`${UPDATE_UI}.record`, saved)).toEqual({ label: '2 - Update Record➛Record', type: 'document_id', table: 'incident' });
            expect(resolvePillBinding('Update Record_1.record', saved).label).toBe('2 - Update Record➛Record');
        });

        it('binding_for_subflow_input', () => {
            const inputs = [{ name: 'caller', label: 'Caller', type: 'reference', reference: 'sys_user' }, { name: 'note' }];
            expect(resolvePillBinding('subflow.caller', [], inputs)).toEqual({ label: 'Input - Caller', type: 'reference', table: 'sys_user' });
            expect(resolvePillBinding('subflow.note.length', [], inputs)).toEqual({ label: 'Input - note➛length', type: 'string', table: '' });
            const error = caught(() => resolvePillBinding('subflow.nope', [], inputs)) as UnresolvedPillError;
            expect(error.reason).toBe('the subflow has no input "nope"');
            expect(error.available).toEqual(['{{subflow.caller}}', '{{subflow.note}}']);
        });

        it('binding_for_catch_status', () => {
            const sources = [triggerSource(), catchSource()];
            expect(resolvePillBinding(`${CATCH_UI}.__status__.message`, sources)).toEqual({ label: '3 - Catch➛Error Status➛Message', type: 'string', table: '' });
            expect(resolvePillBinding(`${CATCH_UI}.__status__.code`, sources)).toEqual({ label: '3 - Catch➛Error Status➛Code', type: 'integer', table: '' });
            expect(sourcePills(catchSource())).toEqual(['{{step_3.__status__.message}}', '{{step_3.__status__.code}}']);
        });

        it('binding_for_for_each_item', () => {
            const sources = [triggerSource(), lookupSource(), forEachSource()];
            expect(resolvePillBinding(`${FOREACH_UI}.item`, sources)).toEqual({ label: '5 - For Each➛Record', type: 'reference', table: 'incident' });
        });

        it('step_without_field_lists_its_own_pills', () => {
            const sources = [triggerSource(), actionPillSource(UPDATE_INSERT, { name: 'Update Record', outputs: UPDATE_RECORD_OUTPUTS })];
            const error = caught(() => resolvePillBinding(`${UPDATE_UI}.nope`, sources)) as UnresolvedPillError;
            expect(error.message).toBe('Data pill {{step_2.nope}} does not resolve: step 2 (Update Record) has no output "nope". Pills that do: {{step_2.record}}. No content write attempted.');
            const missing = caught(() => resolvePillBinding('Ghost_1.x', sources)) as UnresolvedPillError;
            expect(missing.reason).toBe('no step or trigger is called "Ghost_1"');
        });

        it('hidden_outputs_not_listed', () => {
            const saved = pillSourcesFromDefinition(SAVED_DEFINITION);
            expect(saved.flatMap(sourcePills)).toEqual(['{{Created_1.current}}', '{{step_2.record}}', '{{step_4.__status__.message}}', '{{step_4.__status__.code}}']);
        });

        it('flow_variable_pill_refused', async () => {
            const reader = fakeReader();
            for (const key of ['flow_variable', 'flowVariables', 'flow_variables']) {
                const error = caught(() => resolvePillBinding(`${key}.counter`, [triggerSource()])) as UnresolvedPillError;
                expect(error).toBeInstanceOf(UnresolvedPillError);
                expect(error.message).toContain('the data pill name Flow Designer uses for a flow variable is not verified');
            }
            await expect(bindPill('flow_variable.counter', [triggerSource()], reader)).rejects.toThrow(UnresolvedPillError);
            expect(reader).not.toHaveBeenCalled();
        });
    });

    describe('dot-walk', () => {
        it('a reference trigger output resolves against its table name, not the display value Flow Designer stores', async () => {
            // sys_hub_trigger_output row for a reference output (as sysparm_display_value=all returns it).
            const row = { sys_id: { value: 'ab'.repeat(16), display_value: 'ab'.repeat(16) }, element: { value: 'requested_for', display_value: 'requested_for' },
                label: { value: 'Requested for', display_value: 'Requested for' }, internal_type: { value: 'reference', display_value: 'Reference' },
                order: { value: '3', display_value: '3' }, max_length: { value: '32', display_value: '32' },
                reference: { value: 'sys_user', display_value: 'User' } };
            const output = triggerOutputFromRow(row);
            expect(output.reference).toBe('User');
            expect(output.referenceTable).toBe('sys_user');
            const source = triggerPillSource({ insert: TRIGGER_INSERT, outputs: [output] });
            const reader = jest.fn<FlowPillColumnReader>(async (table: string, element: string) =>
                table === 'sys_user' && element === 'name' ? { table: 'sys_user', element: 'name', label: 'Name', internalType: 'string', reference: '' } as never : null);
            await expect(bindPill('Created_1.requested_for.name', [source], reader)).resolves.toMatchObject({ type: 'string' });
            expect(reader).toHaveBeenCalledWith('sys_user', 'name');
        });

        it('record_field_takes_its_own_type', async () => {
            const reader = fakeReader();
            await expect(bindPill('Created_1.current.number', [triggerSource()], reader)).resolves.toEqual({ label: 'Trigger - Created➛Current➛Number', type: 'string' });
            await expect(bindPill('Created_1.current.priority', [triggerSource()], reader)).resolves.toEqual({ label: 'Trigger - Created➛Current➛Priority', type: 'choice' });
            await expect(bindPill('Created_1.current.caller_id.name', [triggerSource()], reader)).resolves.toEqual({ label: 'Trigger - Created➛Current➛Caller➛Name', type: 'string' });
            expect(reader.mock.calls).toEqual([['incident', 'number'], ['incident', 'priority'], ['incident', 'caller_id'], ['sys_user', 'name']]);
        });

        it('missing_column_falls_back', async () => {
            const reader = fakeReader();
            await expect(bindPill('Created_1.current.nope', [triggerSource()], reader)).resolves.toEqual({ label: 'Trigger - Created➛Current', type: 'string' });
            await expect(bindPill('Created_1.table_name.x', [triggerSource()], reader)).resolves.toEqual({ label: 'Trigger - Created➛Table Name', type: 'table_name' });
            expect(reader.mock.calls).toEqual([['incident', 'nope']]);
        });

        it('status_pill_not_walked_and_bad_segment_refused', async () => {
            const reader = fakeReader();
            await expect(bindPill(`${CATCH_UI}.__status__.message`, [catchSource()], reader)).resolves.toEqual({ label: '3 - Catch➛Error Status➛Message', type: 'string' });
            await expect(bindPill('Created_1.current.number^ORactive=true', [triggerSource()], reader)).rejects.toThrow('is not a column name');
            expect(reader).not.toHaveBeenCalled();
        });

        it('subflow_input_walks_from_reference', async () => {
            const reader = fakeReader();
            const inputs = [{ name: 'caller', label: 'Caller', type: 'reference', reference: 'sys_user' }];
            await expect(bindPill('subflow.caller.name', [], reader, inputs)).resolves.toEqual({ label: 'Input - Caller➛Name', type: 'string' });
            await expect(bindPill('subflow.caller.nope.deeper', [], reader, inputs)).resolves.toEqual({ label: 'Input - Caller➛nope.deeper', type: 'string' });
        });
    });

    describe('label cache', () => {
        it('label_cache_entry_merges_uses', () => {
            const uses = [
                ...collectPillUses('{{a.b}} and {{a.b}}', 'ui-1', 'message'),
                ...collectPillUses('{{a.b}}', 'ui-2', 'record'),
                ...collectPillUses('{{a.b}}', 'ui-1', 'message'),
                ...collectPillUses('{{c.d}}', 'ui-1', 'message')
            ];
            const entries = buildLabelCacheEntries(uses, new Map([['a.b', { label: 'A➛B', type: 'string' }], ['c.d', { label: 'C➛D', type: 'integer' }]]));
            expect(entries).toEqual([
                { name: 'a.b', usedInstances: [{ uiUniqueIdentifier: 'ui-1', inputName: 'message' }, { uiUniqueIdentifier: 'ui-2', inputName: 'record' }], label: 'A➛B', type: 'string', base_type: 'string' },
                { name: 'c.d', usedInstances: [{ uiUniqueIdentifier: 'ui-1', inputName: 'message' }], label: 'C➛D', type: 'integer', base_type: 'integer' }
            ]);
        });

        it('label_cache_omits_empty_label', () => {
            const entries = buildLabelCacheEntries(collectPillUses('{{a.b}}', 'ui-1', 'm'), new Map([['a.b', { label: '', type: '' }]]));
            expect(entries).toEqual([{ name: 'a.b', usedInstances: [{ uiUniqueIdentifier: 'ui-1', inputName: 'm' }] }]);
            expect(Object.keys(entries[0])).toEqual(['name', 'usedInstances']);
        });

        it('collect_patch_uses_logic_then_actions', () => {
            const uses = collectPatchPillUses({ actions: { insert: [LOG_INSERT, UPDATE_INSERT] }, flowLogics: { insert: [IF_INSERT] } });
            expect(uses).toEqual([
                { name: 'Created_1.current.priority', uiUniqueIdentifier: IF_UI, inputName: 'condition' },
                { name: 'Created_1.current.number', uiUniqueIdentifier: LOG_UI, inputName: 'log_message' },
                { name: 'Created_1.current', uiUniqueIdentifier: UPDATE_UI, inputName: 'record' }
            ]);
        });

        it('golden_wire_27_label_cache_insert', async () => {
            const uses = collectPatchPillUses({ actions: { insert: [LOG_INSERT, UPDATE_INSERT] } });
            const sources = [triggerSource(), actionPillSource(LOG_INSERT, { name: 'Log' }), actionPillSource(UPDATE_INSERT, { name: 'Update Record', outputs: UPDATE_RECORD_OUTPUTS })];
            const plan = await planLabelCache(uses, sources, fakeReader());
            expect(plan.update).toEqual([]);
            expect(serialize(plan.insert as unknown as Array<Record<string, unknown>>)).toBe(WIRE_27_LABEL_CACHE);
        });

        it('golden_wire_98_label_cache_insert', async () => {
            const update = actionInsert('3', UPDATE_UI_98, [input('record', 'Record', 'document_id', '{{Created_1.current}}'), input('table_name', 'Table', 'table_name', 'incident')]);
            const uses = collectPatchPillUses({ actions: { insert: [update] }, flowLogics: { insert: [IF_INSERT] } });
            const sources = [triggerSource(), logicPillSource(IF_INSERT), actionPillSource(update, { name: 'Update Record', outputs: UPDATE_RECORD_OUTPUTS })];
            const plan = await planLabelCache(uses, sources, fakeReader());
            expect(serialize(plan.insert as unknown as Array<Record<string, unknown>>)).toBe(WIRE_98_LABEL_CACHE);
        });

        it('unresolved_pill_throws_before_any_entry', async () => {
            const uses = collectPillUses('{{Created_1.current.number}} {{Ghost_1.x}}', LOG_UI, 'log_message');
            await expect(planLabelCache(uses, [triggerSource()], fakeReader())).rejects.toThrow('Data pill {{Ghost_1.x}} does not resolve: no step or trigger is called "Ghost_1"');
        });

        it('existing_entry_becomes_update_with_merged_uses', async () => {
            const reader = fakeReader();
            const existing = readLabelCache({ labelCacheAsJsonString: WIRE_32_LABEL_CACHE });
            const uses = [
                ...collectPillUses('{{Created_1.current.number}}', 'new-ui', 'log_message'),
                ...collectPillUses('{{Created_1.current.priority}}', 'new-ui', 'log_message')
            ];
            const plan = await planLabelCache(uses, [triggerSource()], reader, { existing });
            expect(plan.update).toEqual([{
                name: 'Created_1.current.number',
                usedInstances: [{ uiUniqueIdentifier: LOG_UI, inputName: 'log_message' }, { uiUniqueIdentifier: 'new-ui', inputName: 'log_message' }],
                label: 'Trigger - Created➛Current➛Number', type: 'string', base_type: 'string'
            }]);
            expect(plan.insert.map(entry => [entry.name, entry.type])).toEqual([['Created_1.current.priority', 'choice']]);
            // The saved entry kept its label and type, so only the new pill was walked.
            expect(reader.mock.calls).toEqual([['incident', 'priority']]);
        });

        it('read_label_cache_parses_json_string', () => {
            expect(readLabelCache({ labelCacheAsJsonString: WIRE_32_LABEL_CACHE, label_cache: [] })).toEqual([
                { name: 'Created_1.current', label: 'Trigger - Created➛Current', type: 'document_id', baseType: 'document_id', usedInstances: { [UPDATE_UI]: ['record'] } },
                { name: 'Created_1.current.number', label: 'Trigger - Created➛Current➛Number', type: 'string', baseType: 'string', usedInstances: { [LOG_UI]: ['log_message'] } }
            ]);
            expect(readLabelCache({ labelCacheAsJsonString: 'not json' })).toEqual([]);
            expect(readLabelCache({ labelCacheAsJsonString: '' })).toEqual([]);
            expect(readLabelCache({})).toEqual([]);
        });

        it('read_label_cache_accepts_map_and_array', () => {
            const parsed = readLabelCache({ label_cache: [
                { name: 'a.b', label: 'A', type: 't', baseType: 't', usedInstances: [{ uiUniqueIdentifier: 'u1', inputName: 'x' }, { uiUniqueIdentifier: 'u1', inputName: 'x' }, { uiUniqueIdentifier: 'u1', inputName: 'y' }] },
                { name: 'c.d', usedInstances: { u2: ['p', 'q'], u3: 'r' } },
                { label: 'no name' }
            ] });
            expect(parsed).toEqual([
                { name: 'a.b', label: 'A', type: 't', baseType: 't', usedInstances: { u1: ['x', 'y'] } },
                { name: 'c.d', label: '', type: '', baseType: '', usedInstances: { u2: ['p', 'q'], u3: ['r'] } }
            ]);
            const readResult: FlowDefinitionReadResult = { success: true, labelCache: JSON.parse(WIRE_32_LABEL_CACHE) as Array<Record<string, unknown>> };
            expect(readLabelCache(readResult).map(entry => entry.name)).toEqual(['Created_1.current', 'Created_1.current.number']);
        });

        it('readback_requires_name_and_label', () => {
            const expected = [{ name: 'Created_1.current', usedInstances: [] }, { name: 'Created_1.current.number', usedInstances: [] }, { name: 'Created_1.current.priority', usedInstances: [] }];
            expect(verifyLabelCacheReadback({ labelCacheAsJsonString: WIRE_32_LABEL_CACHE }, expected.slice(0, 2))).toEqual([]);
            expect(verifyLabelCacheReadback({ labelCacheAsJsonString: '[{"name":"Created_1.current","label":""}]' }, expected)).toEqual([
                'Label cache entry Created_1.current was saved without a label.',
                'Label cache entry Created_1.current.number was not saved.',
                'Label cache entry Created_1.current.priority was not saved.'
            ]);
        });
    });

    describe('conditions', () => {
        it('condition_accepts_each_allowed_operator', () => {
            for (const operator of ['=1', '!=1', '<1', '>1', '<=1', '>=1', 'LIKEabc', 'NOT LIKEabc', 'ISEMPTY', 'ISNOTEMPTY']) {
                expect(validateFlowCondition(`{{Created_1.current.priority}}${operator}`)).toBeNull();
            }
            expect(validateFlowCondition('{{step_1.record}}ISNOTEMPTY^{{Created_1.current.active}}=true')).toBeNull();
            expect(validateFlowCondition('{{Created_1.current.priority}}=1^EQ')).toBeNull();
        });

        it('condition_refuses_startswith', () => {
            expect(validateFlowCondition('{{Created_1.current.short_description}}STARTSWITHabc')).toMatch(/will not resolve\. Write each part/);
            expect(validateFlowCondition('{{Created_1.current.priority}}IN1,2')).not.toBeNull();
            expect(validateFlowCondition('{{Created_1.current.priority}}==1')).not.toBeNull();
        });

        it('condition_refuses_pill_dot_field', () => {
            expect(validateFlowCondition('{{Created_1.current}}.priority=1')).not.toBeNull();
            expect(validateFlowCondition('{{Created_1.current}} is empty')).not.toBeNull();
        });

        it('condition_refuses_script_and', () => {
            const message = validateFlowCondition('{{a.b}}=1 && {{c.d}}=2^{{e.f}}=3');
            expect(message).toBe('Condition "{{a.b}}=1 && {{c.d}}=2^{{e.f}}=3" will not resolve at "{{a.b}}=1 && {{c.d}}=2". Write each part as a data pill followed directly by =, !=, <, >, <=, >=, LIKE, NOT LIKE, ISEMPTY or ISNOTEMPTY, such as {{step_1.record}}ISNOTEMPTY or {{Created_1.current.priority}}=1, and join parts with ^ or ^OR.');
            expect(validateFlowCondition('{{a.b}}=1 || !{{c.d}}')).not.toBeNull();
            expect(validateFlowCondition('current.priority == 1')).not.toBeNull();
        });

        it('condition_accepts_or_join', () => {
            expect(validateFlowCondition('{{a.b}}=1^OR{{a.b}}=2')).toBeNull();
            expect(validateFlowCondition('{{a.b}}=1^NQ{{c.d}}ISEMPTY')).toBeNull();
            expect(validateFlowCondition('{{a.b}}=1^^{{c.d}}=2')).toBeNull();
        });

        it('empty_condition_passes', () => {
            expect(validateFlowCondition('')).toBeNull();
            expect(validateFlowCondition('^')).not.toBeNull();
        });
    });
});
