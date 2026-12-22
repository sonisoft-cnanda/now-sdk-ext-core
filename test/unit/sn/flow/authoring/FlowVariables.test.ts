/**
 * Unit tests for flow variables (NSE-121): validation, insert building (golden against the creation
 * mutation the instance accepted in the Phase 0 spike, wire.jsonl entry 98) and the read-back check
 * (against the definition read in wire.jsonl entry 127).
 */

import { describe, it, expect, jest } from '@jest/globals';
import {
    FLOW_VARIABLE_TYPES,
    buildFlowVariableInserts,
    existingFlowVariableConflicts,
    flowVariableIdentity,
    validateFlowVariableSpecs,
    verifyFlowVariablesReadback
} from '../../../../../src/sn/flow/authoring/FlowVariables';
import { FlowDefinitionReadResult, FlowVariableSpec } from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { toGraphQLInputObject } from '../../../../../src/util/GraphQLLiteral';
import { buildFlowPatchDocument } from '../../../../../src/sn/flow/authoring/FlowPatchBuilder';

const FLOW_ID = '46ab7fd593d51b10aacd7bfdfaba108d';
const SPIKE_VARIABLE_ID = 'c7296558-f4c8-45cd-b42b-4d6a8b2d614e';

/** wire.jsonl entry 98: the flowVariables section of the accepted creation mutation, verbatim. */
const ACCEPTED_VARIABLES_SECTION = 'flowVariables: {insert: [{label: "Spike note", name: "spike_note", type: "string", ' +
    'type_label: "String", order: 1, mandatory: false, readonly: false, ' +
    'attributes: "sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=c7296558-f4c8-45cd-b42b-4d6a8b2d614e,", ' +
    'uiDisplayType: "string", uiDisplayTypeLabel: "String"}]}';

/** wire.jsonl entry 127: the saved variable as the definition reads it back (whole entry). */
const SAVED_SPIKE_VARIABLE: Record<string, unknown> = {
    id: '63abbb1993d51b10aacd7bfdfaba10dc',
    label: 'Spike note',
    name: 'spike_note',
    type: 'string',
    type_label: 'String',
    hint: '',
    order: 1,
    extended: false,
    mandatory: false,
    readonly: false,
    maxsize: 65000,
    data_structure: '',
    reference: '',
    reference_display: '',
    ref_qual: '',
    choiceOption: '',
    table: '',
    columnName: '',
    defaultValue: '',
    use_dependent: false,
    dependent_on: '',
    show_ref_finder: false,
    local: false,
    attributes: {
        element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper',
        uiType: 'string',
        uiUniqueId: SPIKE_VARIABLE_ID
    },
    value: '',
    display_value: '',
    sys_class_name: '',
    scriptActive: false
};

function definitionWith(flowVariables: Record<string, unknown>[]): FlowDefinitionReadResult {
    return { success: true, definition: { flowVariables }, flowVariables };
}

function ids(...values: string[]): () => string {
    const queue = [...values];
    return () => {
        const next = queue.shift();
        if (next === undefined) throw new Error('id factory exhausted');
        return next;
    };
}

describe('FlowVariables', () => {
    describe('golden: wire.jsonl entry 98', () => {
        const spec: FlowVariableSpec = { name: 'spike_note', label: 'Spike note', type: 'string' };

        it('insert_equals_the_accepted_mutation_byte_for_byte', () => {
            const inserts = buildFlowVariableInserts([spec], { newId: ids(SPIKE_VARIABLE_ID) });
            const serialized = inserts.map(insert => toGraphQLInputObject(insert as unknown as Record<string, unknown>));
            expect(`flowVariables: {insert: [${serialized.join(', ')}]}`).toBe(ACCEPTED_VARIABLES_SECTION);
        });

        it('patch_document_carries_the_accepted_section', () => {
            const document = buildFlowPatchDocument({
                flowId: FLOW_ID,
                flowVariables: { insert: buildFlowVariableInserts([spec], { newId: ids(SPIKE_VARIABLE_ID) }) }
            });
            expect(document).toContain(ACCEPTED_VARIABLES_SECTION);
        });

        it('readback_of_the_spike_variable_verifies', () => {
            const inserts = buildFlowVariableInserts([spec], { newId: ids(SPIKE_VARIABLE_ID) });
            expect(verifyFlowVariablesReadback(definitionWith([SAVED_SPIKE_VARIABLE]), inserts)).toEqual([]);
        });
    });

    describe('buildFlowVariableInserts', () => {
        it('insert_has_ten_keys', () => {
            const [insert] = buildFlowVariableInserts([{ name: 'counter', type: 'int' }], { newId: ids('7d3e9f10-2b4c-4a5d-8e6f-0a1b2c3d4e5f') });
            expect(Object.keys(insert)).toEqual([
                'label', 'name', 'type', 'type_label', 'order', 'mandatory', 'readonly', 'attributes', 'uiDisplayType', 'uiDisplayTypeLabel'
            ]);
            expect(insert).toEqual({
                label: 'counter',
                name: 'counter',
                type: 'integer',
                type_label: 'Integer',
                order: 1,
                mandatory: false,
                readonly: false,
                attributes: 'sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=7d3e9f10-2b4c-4a5d-8e6f-0a1b2c3d4e5f,',
                uiDisplayType: 'integer',
                uiDisplayTypeLabel: 'Integer'
            });
        });

        const ALIASES: Array<[string, string, string]> = [
            ['string', 'string', 'String'],
            ['boolean', 'boolean', 'True/False'],
            ['true/false', 'boolean', 'True/False'],
            ['bool', 'boolean', 'True/False'],
            ['integer', 'integer', 'Integer'],
            ['int', 'integer', 'Integer'],
            ['decimal', 'decimal', 'Decimal'],
            ['float', 'float', 'Floating Point Number'],
            ['date', 'glide_date', 'Date'],
            ['glide_date', 'glide_date', 'Date'],
            ['date/time', 'glide_date_time', 'Date/Time'],
            ['datetime', 'glide_date_time', 'Date/Time'],
            ['glide_date_time', 'glide_date_time', 'Date/Time'],
            ['reference', 'reference', 'Reference'],
            ['choice', 'choice', 'Choice'],
            ['array.string', 'array.string', 'Array.String'],
            ['array.reference', 'array.reference', 'Array.Reference'],
            ['array.integer', 'array.integer', 'Array.Integer'],
            ['array.boolean', 'array.boolean', 'Array.True/False'],
            ['json', 'json', 'JSON'],
            ['html', 'html', 'HTML']
        ];

        it.each(ALIASES)('each_alias_maps_to_type_and_label: %s', (alias, type, label) => {
            const [insert] = buildFlowVariableInserts([{ name: 'v', type: alias }], { newId: ids('a') });
            expect([insert.type, insert.type_label, insert.uiDisplayType, insert.uiDisplayTypeLabel]).toEqual([type, label, type, label]);
            const [upper] = buildFlowVariableInserts([{ name: 'v', type: alias.toUpperCase() }], { newId: ids('a') });
            expect(upper.type).toBe(type);
        });

        it('alias_table_has_exactly_the_listed_aliases', () => {
            expect(Object.keys(FLOW_VARIABLE_TYPES).sort()).toEqual(ALIASES.map(([alias]) => alias).sort());
        });

        it('default_type_is_string', () => {
            const [insert] = buildFlowVariableInserts([{ name: 'v' }], { newId: ids('a') });
            expect([insert.type, insert.type_label]).toEqual(['string', 'String']);
        });

        it('unknown_type_passed_through', () => {
            const [plain, labelled] = buildFlowVariableInserts(
                [{ name: 'a', type: 'GLIDE_LIST' }, { name: 'b', type: 'Currency', typeLabel: 'Money' }],
                { newId: ids('x', 'y') }
            );
            expect([plain.type, plain.type_label]).toEqual(['glide_list', 'Glide_list']);
            expect([labelled.type, labelled.type_label, labelled.uiDisplayTypeLabel]).toEqual(['currency', 'Money', 'Money']);
        });

        it('type_label_overrides_alias_label', () => {
            const [insert] = buildFlowVariableInserts([{ name: 'v', type: 'int', typeLabel: 'Whole number' }], { newId: ids('a') });
            expect([insert.type, insert.type_label]).toEqual(['integer', 'Whole number']);
        });

        it('order_continues_after_existing', () => {
            const inserts = buildFlowVariableInserts(
                [{ name: 'a' }, { name: 'b', order: 9 }, { name: 'c' }],
                { existingCount: 2, newId: ids('1', '2', '3') }
            );
            expect(inserts.map(insert => insert.order)).toEqual([3, 9, 5]);
        });

        it('supplied_identity_used_in_attributes', () => {
            const newId = jest.fn(() => 'generated');
            const [insert] = buildFlowVariableInserts([{ name: 'v', uiUniqueIdentifier: 'replayed-id' }], { newId });
            expect(insert.attributes).toBe('sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=replayed-id,');
            expect(flowVariableIdentity(insert)).toBe('replayed-id');
            expect(newId).not.toHaveBeenCalled();
            expect(Object.keys(insert)).not.toContain('uiUniqueIdentifier');
        });

        it('flags_are_booleans_and_label_kept', () => {
            const [insert] = buildFlowVariableInserts([{ name: 'v', label: 'Visible', mandatory: true, readonly: true }], { newId: ids('a') });
            expect([insert.label, insert.mandatory, insert.readonly]).toEqual(['Visible', true, true]);
        });

        it('default_identity_is_a_uuid', () => {
            const [insert] = buildFlowVariableInserts([{ name: 'v' }]);
            expect(flowVariableIdentity(insert)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        });

        it('invalid_existing_count_refused', () => {
            expect(() => buildFlowVariableInserts([{ name: 'v' }], { existingCount: -1 })).toThrow(/existingCount/);
        });
    });

    describe('validateFlowVariableSpecs', () => {
        it('duplicate_name_ignoring_case_refused', () => {
            // Names must already be lower case (sanitizer rule), so a case-only duplicate cannot reach this check.
            expect(() => validateFlowVariableSpecs([{ name: 'counter' }, { name: 'counter' }])).toThrow(/Duplicate flow variable name "counter"/);
        });

        it('duplicate_name_differing_in_case_refused_before_anything_else_matters', () => {
            // An upper-case name is refused by the sanitizer rule, which also keeps case duplicates out.
            expect(() => validateFlowVariableSpecs([{ name: 'counter' }, { name: 'Counter' }])).toThrow(/would be stored as "counter"/);
        });

        it.each(['1abc', 'has space', 'dash-name', '', '   ', 'é'])('invalid_name_refused: %p', name => {
            expect(() => validateFlowVariableSpecs([{ name }])).toThrow(/Flow variable 1 (requires a non-empty name|name)/);
        });

        it('missing_name_refused', () => {
            expect(() => validateFlowVariableSpecs([{ label: 'Only label' } as unknown as FlowVariableSpec])).toThrow(/requires a non-empty name/);
        });

        it('name_changed_by_sanitizing_refused', () => {
            expect(() => validateFlowVariableSpecs([{ name: 'myCounter' }])).toThrow(/"myCounter" would be stored as "mycounter"/);
        });

        it('unsupported_key_refused', () => {
            expect(() => validateFlowVariableSpecs([{ name: 'v', default: 'x' } as unknown as FlowVariableSpec]))
                .toThrow(/field "default" is unsupported/);
            expect(() => validateFlowVariableSpecs([{ name: 'v', type_label: 'X' } as unknown as FlowVariableSpec]))
                .toThrow(/use typeLabel/);
        });

        it.each([
            [{ name: 'v', order: 0 }, /order must be a positive integer/],
            [{ name: 'v', order: 1.5 }, /order must be a positive integer/],
            [{ name: 'v', mandatory: 'yes' }, /mandatory must be a boolean/],
            [{ name: 'v', readonly: 1 }, /readonly must be a boolean/],
            [{ name: 'v', label: ' ' }, /label must be a non-empty string/],
            [{ name: 'v', type: '' }, /type must be a non-empty string/],
            [{ name: 'v', uiUniqueIdentifier: 'a,b' }, /uiUniqueIdentifier/],
            [{ name: 'v', uiUniqueIdentifier: 'a=b' }, /uiUniqueIdentifier/]
        ])('bad_field_refused %#', (spec, message) => {
            expect(() => validateFlowVariableSpecs([spec as unknown as FlowVariableSpec])).toThrow(message);
        });

        it('non_array_and_non_object_refused', () => {
            expect(() => validateFlowVariableSpecs({} as unknown as FlowVariableSpec[])).toThrow(/must be an array/);
            expect(() => validateFlowVariableSpecs([null as unknown as FlowVariableSpec])).toThrow(/must be an object/);
        });

        it('builder_validates_before_building', () => {
            const newId = jest.fn(() => 'x');
            expect(() => buildFlowVariableInserts([{ name: 'ok' }, { name: 'Bad' }], { newId })).toThrow();
            expect(newId).not.toHaveBeenCalled();
        });
    });

    describe('existingFlowVariableConflicts', () => {
        it('reports_requested_names_already_saved_ignoring_case', () => {
            const definition = definitionWith([SAVED_SPIKE_VARIABLE, { name: 'Counter' }]);
            expect(existingFlowVariableConflicts(definition, [{ name: 'spike_note' }, { name: 'counter' }, { name: 'fresh' }]))
                .toEqual(['spike_note', 'counter']);
        });

        it('no_variables_means_no_conflicts', () => {
            expect(existingFlowVariableConflicts({ success: true, flowVariables: [] }, [{ name: 'a' }])).toEqual([]);
        });
    });

    describe('verifyFlowVariablesReadback', () => {
        const inserts = buildFlowVariableInserts(
            [{ name: 'counter', label: 'Counter', type: 'integer' }, { name: 'note', type: 'string' }],
            { newId: ids('id-counter', 'id-note') }
        );

        it('readback_missing_variable_reported', () => {
            const problems = verifyFlowVariablesReadback(definitionWith([{ name: 'counter', label: 'Counter', type: 'integer' }]), inserts);
            expect(problems).toEqual(['Flow variable "note" was not persisted (absent from the read-back).']);
        });

        it('empty_readback_reports_every_variable', () => {
            expect(verifyFlowVariablesReadback(definitionWith([]), inserts)).toHaveLength(2);
        });

        it('readback_type_mismatch_reported', () => {
            const problems = verifyFlowVariablesReadback(definitionWith([
                { name: 'counter', label: 'Counter', type: 'string' },
                { name: 'note', label: 'note', type: 'string' }
            ]), inserts);
            expect(problems).toEqual(['Flow variable "counter" was saved with type string, not the requested integer.']);
        });

        it('readback_label_mismatch_reported', () => {
            const problems = verifyFlowVariablesReadback(definitionWith([
                { name: 'counter', label: 'Count', type: 'integer' },
                { name: 'note' }
            ]), inserts);
            expect(problems).toEqual(['Flow variable "counter" was saved with label "Count", not the requested "Counter".']);
        });

        it('readback_tolerates_missing_type_on_saved_entry', () => {
            expect(verifyFlowVariablesReadback(definitionWith([{ name: 'counter' }, { name: 'note', label: '' }]), inserts)).toEqual([]);
        });

        it('readback_identity_mismatch_reported', () => {
            const problems = verifyFlowVariablesReadback(definitionWith([
                { name: 'counter', attributes: { uiUniqueId: 'someone-else' } },
                { name: 'note', attributes: 'uiUniqueId=id-note,' }
            ]), inserts);
            expect(problems).toEqual(['Flow variable "counter" was saved with identity someone-else, not the sent id-counter.']);
        });

        it('duplicate_saved_entry_reported', () => {
            const problems = verifyFlowVariablesReadback(definitionWith([{ name: 'counter' }, { name: 'counter' }, { name: 'note' }]), inserts);
            expect(problems).toEqual(['Flow variable "counter" appears 2 times in the read-back.']);
        });

        it('failed_read_and_non_list_reported', () => {
            expect(verifyFlowVariablesReadback({ success: false, errorMessage: 'HTTP 500' }, inserts))
                .toEqual(['Flow variable read-back failed: HTTP 500.']);
            expect(verifyFlowVariablesReadback({ success: true, flowVariables: {} as unknown as Record<string, unknown>[] }, inserts))
                .toEqual(['Flow variable read-back was not a list.']);
        });

        it('nothing_expected_nothing_checked', () => {
            expect(verifyFlowVariablesReadback({ success: false }, [])).toEqual([]);
        });
    });
});
