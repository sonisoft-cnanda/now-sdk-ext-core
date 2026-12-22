/**
 * Unit tests for the action step builders (NSE-116): input schema extraction, typed inputs, the
 * action insert, and a golden comparison with the creation mutation the instance accepted in the
 * Phase 0 spike (wire.jsonl entry 27).
 */

import { describe, it, expect } from '@jest/globals';
import {
    actionInputParameter,
    actionInputSchema,
    buildActionInsert,
    buildTypedInputs,
    encodeTemplateValue,
    textInput
} from '../../../../../src/sn/flow/authoring/FlowActionSteps';
import { FLOW_DESIGN_PARAMETER_FIELDS } from '../../../../../src/sn/flow/authoring/FlowDesignParameter';
import { FlowActionInputSchemaEntry } from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { toGraphQLInputObject } from '../../../../../src/util/GraphQLLiteral';
import { buildFlowPatchDocument } from '../../../../../src/sn/flow/authoring/FlowPatchBuilder';

/** wire.jsonl entry 3: GET processflow/action/action_types/<Log>; outputs trimmed, inputs whole. */
const LOG_DEFINITION_REPLY = {
    "result": {
        "id": "0e0ae8c2531003003bf1d9109ec587c8",
        "name": "Log",
        "displayName": "Log",
        "internal_name": "log",
        "scope": "global",
        "state": "published",
        "active": true,
        "latest_snapshot": "5bc1bcc6531003003bf1d9109ec587d4",
        "inputs": [
            {
                "uiDisplayTypeLabel": null,
                "searchField": null,
                "defaultValue": "info",
                "show_ref_finder": false,
                "use_dependent": false,
                "type": "choice",
                "mandatory": true,
                "extended": false,
                "local": false,
                "sys_class_name": "",
                "reference": "",
                "dependent_on": "",
                "data_structure": "",
                "readonly": false,
                "children": [],
                "dynamic": null,
                "id": "8f4aa006531003003bf1d9109ec587aa",
                "type_label": "Choice",
                "placeholder": null,
                "table": "",
                "order": 0,
                "internal_link": null,
                "ref_qual": "",
                "defaultDisplayValue": "Info",
                "reference_display": "",
                "comments": null,
                "choiceOption": "3",
                "label": "Level",
                "help": "",
                "defaultChoices": [
                    {
                        "label": "Info",
                        "value": "info",
                        "order": 1
                    },
                    {
                        "label": "Warning",
                        "value": "warn",
                        "order": 2
                    },
                    {
                        "label": "Error",
                        "value": "error",
                        "order": 3
                    }
                ],
                "hint": "",
                "name": "log_level",
                "attributes": {
                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper"
                },
                "maxsize": 40,
                "choices": [
                    {
                        "label": "Info",
                        "value": "info",
                        "order": 0
                    },
                    {
                        "label": "Warning",
                        "value": "warn",
                        "order": 1
                    },
                    {
                        "label": "Error",
                        "value": "error",
                        "order": 2
                    }
                ],
                "complexObjectAsJson": null,
                "columnName": "",
                "uiDisplayType": null
            },
            {
                "uiDisplayTypeLabel": null,
                "searchField": null,
                "defaultValue": "",
                "show_ref_finder": false,
                "use_dependent": false,
                "type": "string",
                "mandatory": true,
                "extended": false,
                "local": false,
                "sys_class_name": "",
                "reference": "",
                "dependent_on": "",
                "data_structure": "",
                "readonly": false,
                "children": [],
                "dynamic": null,
                "id": "c34aa006531003003bf1d9109ec587c4",
                "type_label": "String",
                "placeholder": null,
                "table": "",
                "order": 1,
                "internal_link": null,
                "ref_qual": "",
                "defaultDisplayValue": null,
                "reference_display": "",
                "comments": null,
                "choiceOption": "",
                "label": "Message",
                "help": "",
                "hint": "",
                "name": "log_message",
                "attributes": {
                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper"
                },
                "maxsize": 255,
                "complexObjectAsJson": null,
                "columnName": "",
                "uiDisplayType": null
            }
        ],
        "outputs": [
            {
                "type": "object",
                "label": "Action Status",
                "name": "__action_status__"
            },
            {
                "type": "boolean",
                "label": "Don't Treat as Error",
                "name": "__dont_treat_as_error__"
            }
        ]
    }
};

/** wire.jsonl entry 4: GET processflow/action/action_types/<global Update Record>; outputs trimmed, inputs whole. */
const UPDATE_RECORD_DEFINITION_REPLY = {
    "result": {
        "id": "baf174c8c3c232002841b63b12d3aee4",
        "name": "Update Record",
        "displayName": "Update Record",
        "internal_name": "update_record",
        "scope": "global",
        "state": "published",
        "active": true,
        "latest_snapshot": "f9d01dd2c31332002841b63b12d3aea1",
        "inputs": [
            {
                "uiDisplayTypeLabel": null,
                "searchField": null,
                "defaultValue": "",
                "show_ref_finder": false,
                "use_dependent": true,
                "type": "document_id",
                "mandatory": true,
                "extended": false,
                "local": false,
                "sys_class_name": "",
                "reference": "",
                "dependent_on": "table_name",
                "data_structure": "",
                "readonly": false,
                "children": [],
                "dynamic": null,
                "id": "e3d270ccc3c632002841b63b12d3ae98",
                "type_label": "Document ID",
                "placeholder": null,
                "table": "",
                "order": 10,
                "internal_link": null,
                "ref_qual": "",
                "defaultDisplayValue": null,
                "reference_display": "",
                "comments": null,
                "choiceOption": "",
                "label": "Record",
                "help": "",
                "hint": "",
                "name": "record",
                "attributes": {
                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper"
                },
                "maxsize": 40,
                "complexObjectAsJson": null,
                "columnName": "",
                "uiDisplayType": null
            },
            {
                "uiDisplayTypeLabel": null,
                "searchField": null,
                "defaultValue": "",
                "show_ref_finder": false,
                "use_dependent": false,
                "type": "table_name",
                "mandatory": true,
                "extended": false,
                "local": false,
                "sys_class_name": "",
                "reference": "",
                "dependent_on": "",
                "data_structure": "",
                "readonly": false,
                "children": [],
                "dynamic": null,
                "id": "1fd27c8cc3c632002841b63b12d3aeb9",
                "type_label": "Table Name",
                "placeholder": null,
                "table": "",
                "order": 50,
                "internal_link": null,
                "ref_qual": "",
                "defaultDisplayValue": null,
                "reference_display": "",
                "comments": null,
                "choiceOption": "",
                "label": "Table",
                "help": "",
                "hint": "",
                "name": "table_name",
                "attributes": {
                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper",
                    "is_scriptable": "false"
                },
                "maxsize": 80,
                "complexObjectAsJson": null,
                "columnName": "",
                "uiDisplayType": null
            },
            {
                "uiDisplayTypeLabel": null,
                "searchField": null,
                "defaultValue": "",
                "show_ref_finder": false,
                "use_dependent": true,
                "type": "template_value",
                "mandatory": true,
                "extended": false,
                "local": false,
                "sys_class_name": "",
                "reference": "",
                "dependent_on": "inputs.table_name",
                "data_structure": "",
                "readonly": false,
                "children": [],
                "dynamic": null,
                "id": "e7d270ccc3c632002841b63b12d3ae8b",
                "type_label": "Template Value",
                "placeholder": null,
                "table": "",
                "order": 100,
                "internal_link": null,
                "ref_qual": "",
                "defaultDisplayValue": null,
                "reference_display": "",
                "comments": null,
                "choiceOption": "",
                "label": "Fields",
                "help": "",
                "hint": "",
                "name": "values",
                "attributes": {
                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper"
                },
                "maxsize": 16000000,
                "complexObjectAsJson": null,
                "columnName": "",
                "uiDisplayType": null
            }
        ],
        "outputs": [
            {
                "type": "document_id",
                "label": "Record",
                "name": "record"
            },
            {
                "type": "table_name",
                "label": "table_name",
                "name": "table_name"
            },
            {
                "type": "object",
                "label": "Action Status",
                "name": "__action_status__"
            },
            {
                "type": "boolean",
                "label": "Don't Treat as Error",
                "name": "__dont_treat_as_error__"
            }
        ]
    }
};

/** wire.jsonl entry 27 (the creation mutation the instance accepted): its `actions` section, verbatim. */
const ACCEPTED_ACTIONS_SECTION = "actions: {insert: [{actionTypeSysId: \"0e0ae8c2531003003bf1d9109ec587c8\", flowSysId: \"a96b7fd593d51b10aacd7bfdfaba1062\", generationSource: \"\", type: \"action\", order: \"1\", parent: \"\", uiUniqueIdentifier: \"4285e9f2-538b-4bf2-8f0a-f1e411ec691a\", parentUiId: \"\", metadata: \"{}\", inputs: [{id: \"8f4aa006531003003bf1d9109ec587aa\", name: \"log_level\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"8f4aa006531003003bf1d9109ec587aa\", label: \"Level\", name: \"log_level\", type: \"choice\", type_label: \"Choice\", hint: \"\", order: 0, extended: false, mandatory: true, readonly: false, maxsize: 40, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"info\", defaultDisplayValue: \"Info\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\", sys_class_name: \"\", choices: [{label: \"Info\", value: \"info\", order: 0}, {label: \"Warning\", value: \"warn\", order: 1}, {label: \"Error\", value: \"error\", order: 2}], defaultChoices: [{label: \"Info\", value: \"info\", order: 1}, {label: \"Warning\", value: \"warn\", order: 2}, {label: \"Error\", value: \"error\", order: 3}], uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"info\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"info\"}}, {id: \"c34aa006531003003bf1d9109ec587c4\", name: \"log_message\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"c34aa006531003003bf1d9109ec587c4\", label: \"Message\", name: \"log_message\", type: \"string\", type_label: \"String\", hint: \"\", order: 1, extended: false, mandatory: true, readonly: false, maxsize: 255, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", defaultDisplayValue: null, use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\", sys_class_name: \"\", uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"nexspike-flow-20261221041230 saw {{Created_1.current.number}}\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"nexspike-flow-20261221041230 saw {{Created_1.current.number}}\"}}]}, {actionTypeSysId: \"baf174c8c3c232002841b63b12d3aee4\", flowSysId: \"a96b7fd593d51b10aacd7bfdfaba1062\", generationSource: \"\", type: \"action\", order: \"2\", parent: \"\", uiUniqueIdentifier: \"c9caa899-afae-4a0b-8aa8-fc2a26fdb551\", parentUiId: \"\", metadata: \"{}\", inputs: [{id: \"e3d270ccc3c632002841b63b12d3ae98\", name: \"record\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"e3d270ccc3c632002841b63b12d3ae98\", label: \"Record\", name: \"record\", type: \"document_id\", type_label: \"Document ID\", hint: \"\", order: 10, extended: false, mandatory: true, readonly: false, maxsize: 40, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", defaultDisplayValue: null, use_dependent: true, dependent_on: \"table_name\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\", sys_class_name: \"\", uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current}}\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current}}\"}}, {id: \"1fd27c8cc3c632002841b63b12d3aeb9\", name: \"table_name\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"1fd27c8cc3c632002841b63b12d3aeb9\", label: \"Table\", name: \"table_name\", type: \"table_name\", type_label: \"Table Name\", hint: \"\", order: 50, extended: false, mandatory: true, readonly: false, maxsize: 80, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", defaultDisplayValue: null, use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper,is_scriptable=false\", sys_class_name: \"\", uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"incident\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"incident\"}}, {id: \"e7d270ccc3c632002841b63b12d3ae8b\", name: \"values\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"e7d270ccc3c632002841b63b12d3ae8b\", label: \"Fields\", name: \"values\", type: \"template_value\", type_label: \"Template Value\", hint: \"\", order: 100, extended: false, mandatory: true, readonly: false, maxsize: 16000000, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", defaultDisplayValue: null, use_dependent: true, dependent_on: \"inputs.table_name\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\", sys_class_name: \"\", uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"description=flow ran nexspike-flow-20261221041230\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"description=flow ran nexspike-flow-20261221041230\"}}]}]}";

const FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
const MARKER = 'nexspike-flow-20261221041230';
const LOG_UI_ID = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';
const UPDATE_UI_ID = 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551';
const ACTION_TYPE_ID = '0e0ae8c2531003003bf1d9109ec587c8';

/** A flat schema entry (story NSE-116). */
function flatEntry(overrides: Record<string, unknown> = {}): FlowActionInputSchemaEntry {
    return {
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        name: 'approval_reason',
        label: 'Approval Reason',
        type: 'string',
        type_label: 'String',
        maxsize: 160,
        order: 2,
        mandatory: false,
        attributes: {
            uiTypeLabel: 'String',
            element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper',
            uiType: 'string',
            uiUniqueId: '62b6908d-df0b-4835-ace0-e615e5d6c513'
        },
        ...overrides
    };
}

function sequence(ids: string[]): () => string {
    const queue = [...ids];
    return () => {
        const next = queue.shift();
        if (next === undefined) throw new Error('id factory exhausted');
        return next;
    };
}

describe('FlowActionSteps', () => {
    describe('golden: wire.jsonl entry 27', () => {
        function buildSpikeInserts(): ReturnType<typeof buildActionInsert>[] {
            const idFactory = sequence([LOG_UI_ID, UPDATE_UI_ID]);
            const logDefinition = LOG_DEFINITION_REPLY.result as unknown as Record<string, unknown>;
            const updateDefinition = UPDATE_RECORD_DEFINITION_REPLY.result as unknown as Record<string, unknown>;
            const log = buildActionInsert({
                flowSysId: FLOW_ID,
                actionTypeSysId: LOG_DEFINITION_REPLY.result.id,
                order: 1,
                metadata: logDefinition['metadata'],
                inputs: buildTypedInputs('Log', {
                    log_level: 'info',
                    log_message: `${MARKER} saw {{Created_1.current.number}}`
                }, actionInputSchema(logDefinition))
            }, { idFactory });
            const update = buildActionInsert({
                flowSysId: FLOW_ID,
                actionTypeSysId: UPDATE_RECORD_DEFINITION_REPLY.result.id,
                order: 2,
                metadata: updateDefinition['metadata'],
                inputs: buildTypedInputs('Update Record', {
                    record: '{{Created_1.current}}',
                    table_name: 'incident',
                    values: { description: `flow ran ${MARKER}` }
                }, actionInputSchema(updateDefinition))
            }, { idFactory });
            return [log, update];
        }

        it('inserts_equal_the_accepted_mutation_byte_for_byte', () => {
            const inserts = buildSpikeInserts();
            const serialized = inserts.map(insert => toGraphQLInputObject(insert as unknown as Record<string, unknown>));
            expect(`actions: {insert: [${serialized.join(', ')}]}`).toBe(ACCEPTED_ACTIONS_SECTION);
        });

        it('patch_document_carries_the_accepted_section', () => {
            const document = buildFlowPatchDocument({ flowId: FLOW_ID, actions: { insert: buildSpikeInserts() } });
            expect(document).toContain(ACCEPTED_ACTIONS_SECTION);
        });

        it('both_definitions_are_flat_shape', () => {
            for (const reply of [LOG_DEFINITION_REPLY, UPDATE_RECORD_DEFINITION_REPLY]) {
                const schema = actionInputSchema(reply.result as unknown as Record<string, unknown>);
                expect(schema.length).toBeGreaterThan(0);
                expect(schema.every(entry => entry.parameter === undefined)).toBe(true);
            }
            expect(actionInputSchema(LOG_DEFINITION_REPLY.result as unknown as Record<string, unknown>).map(e => e.name))
                .toEqual(['log_level', 'log_message']);
        });
    });

    describe('actionInputSchema', () => {
        it('default_from_defaultValue_and_type_normalized', () => {
            const schema = actionInputSchema({ inputs: [{ id: 'x', name: 'a', defaultValue: 'd' }, { id: 'y', name: 'a' }] });
            expect(schema).toHaveLength(1);
            expect(schema[0]).toMatchObject({ name: 'a', type: 'string', default: 'd' });
        });

        it('deep_walk_when_no_top_level_inputs', () => {
            const schema = actionInputSchema({ data: { inputSchema: [{ id: 'x', element: 'el', type: 'boolean' }] } });
            expect(schema).toEqual([{ id: 'x', element: 'el', name: 'el', type: 'boolean', default: undefined }]);
        });

        it('top_level_inputs_preferred_over_nested', () => {
            const schema = actionInputSchema({ inputs: [{ id: 'x', name: 'top' }], nested: { fields: [{ id: 'y', name: 'deep' }] } });
            expect(schema.map(e => e.name)).toEqual(['top']);
        });
    });

    describe('buildTypedInputs', () => {
        it('unknown_input_refused', () => {
            expect(() => buildTypedInputs('Log', { nope: 'x' }, [flatEntry()])).toThrow('Unsupported input "nope" for action Log');
        });

        it('every_declared_input_is_written', () => {
            const schema = [flatEntry(), flatEntry({ id: 'b'.repeat(32), name: 'other', order: 3 })];
            const inputs = buildTypedInputs('Ask', { other: 'x' }, schema);
            expect(inputs.map(input => input.name)).toEqual(['approval_reason', 'other']);
            expect(inputs[0].value.value).toBe('');
            expect(inputs[1].value.value).toBe('x');
        });

        it('default_used_when_not_supplied', () => {
            const [input] = buildTypedInputs('Ask', {}, [flatEntry({ default: 'fallback' })]);
            expect(input.value.value).toBe('fallback');
            expect(input.displayValue.value).toBe('fallback');
        });

        it('mandatory_missing_refused', () => {
            expect(() => buildTypedInputs('Ask', {}, [flatEntry({ mandatory: true })]))
                .toThrow('Missing required input "approval_reason" for action Ask');
            expect(() => buildTypedInputs('Ask', {}, [flatEntry({ parameter: { required: true } })]))
                .toThrow(/Missing required input/);
            expect(buildTypedInputs('Ask', { approval_reason: '' }, [flatEntry({ mandatory: true })])[0].value.value).toBe('');
        });

        it('boolean_true_becomes_1', () => {
            const schema = [flatEntry({ type: 'boolean' })];
            expect(buildTypedInputs('Ask', { approval_reason: true }, schema)[0].value.value).toBe('1');
            expect(buildTypedInputs('Ask', { approval_reason: 'FALSE' }, schema)[0].value.value).toBe('0');
            expect(textInput('maybe', { type: 'boolean' })).toBe('maybe');
            expect(textInput(true, { type: 'string', parameter: { type: 'boolean' } })).toBe('1');
            expect(textInput(5, { type: 'integer' })).toBe('5');
        });

        it('template_value_object_encoded', () => {
            const [input] = buildTypedInputs('Create Record', { approval_reason: { short_description: 'x', priority: 1, empty: null } },
                [flatEntry({ type: 'template_value' })]);
            expect(input.value.value).toBe('short_description=x^priority=1^empty=');
            expect(encodeTemplateValue('a=b^c=d', 'T', 'values')).toBe('a=b^c=d');
            expect(encodeTemplateValue(undefined, 'T', 'values')).toBeUndefined();
        });

        it('template_value_caret_doubled', () => {
            expect(encodeTemplateValue({ description: 'a^b' }, 'T', 'values')).toBe('description=a^^b');
        });

        it('template_value_empty_object_refused', () => {
            expect(() => encodeTemplateValue({}, 'T', 'values')).toThrow(/at least one field/);
            expect(() => encodeTemplateValue({ 'a=b': 'x' }, 'T', 'values')).toThrow(/invalid field name "a=b"/);
            expect(() => encodeTemplateValue({ 'a^b': 'x' }, 'T', 'values')).toThrow(/invalid field name/);
            expect(() => encodeTemplateValue({ a: { nested: 1 } }, 'T', 'values')).toThrow(/must be a scalar value, got object/);
            expect(() => encodeTemplateValue(['a'], 'T', 'values')).toThrow(/got array/);
            expect(() => encodeTemplateValue(5, 'T', 'values')).toThrow(/got number/);
        });

        it('object_for_string_input_refused', () => {
            expect(() => buildTypedInputs('Ask', { approval_reason: { a: 1 } }, [flatEntry()])).toThrow(/must be a scalar value, got object/);
            expect(() => buildTypedInputs('Ask', { approval_reason: ['a'] }, [flatEntry()])).toThrow(/got array/);
            expect(() => buildTypedInputs('Ask', 'x' as unknown as Record<string, unknown>, [flatEntry()])).toThrow(/plain object/);
        });

        it('entry_has_exactly_eight_keys', () => {
            const [input] = buildTypedInputs('Ask', { approval_reason: 'Needs approval' }, [flatEntry()]);
            expect(input).toEqual({
                id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                name: 'approval_reason',
                children: [],
                displayField: '',
                scriptActive: false,
                parameter: {
                    id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', label: 'Approval Reason', name: 'approval_reason', type: 'string',
                    type_label: 'String', order: 2, mandatory: false, maxsize: 160,
                    attributes: 'uiTypeLabel=String,element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper,uiType=string,uiUniqueId=62b6908d-df0b-4835-ace0-e615e5d6c513'
                },
                value: { schemaless: false, schemalessValue: '', value: 'Needs approval' },
                displayValue: { schemaless: false, schemalessValue: '', value: 'Needs approval' }
            });
            expect(Object.keys(input)).toEqual(['id', 'name', 'children', 'displayField', 'scriptActive', 'parameter', 'value', 'displayValue']);
        });

        it('display_value_and_display_field_echoed', () => {
            const [input] = buildTypedInputs('Ask', { approval_reason: 'abc' },
                [flatEntry({ display_value: 'ABC', display_field: 'number', children: [{ a: 1 }] })]);
            expect(input.displayValue.value).toBe('ABC');
            expect(input.value.value).toBe('abc');
            expect(input.displayField).toBe('number');
            expect(input.children).toEqual([{ a: 1 }]);
        });

        it('parameter_narrowed_to_allowed_fields', () => {
            const [input] = buildTypedInputs('Ask', {}, [flatEntry({ default: 'x', scriptActive: true, help: 'h', fieldFacetMap: {}, value: 'v' })]);
            for (const key of Object.keys(input.parameter)) {
                expect(FLOW_DESIGN_PARAMETER_FIELDS).toContain(key);
            }
            expect(input.parameter).not.toHaveProperty('default');
            expect(input.parameter).not.toHaveProperty('help');
        });

        it('attributes_map_becomes_string', () => {
            const [input] = buildTypedInputs('Ask', {}, [flatEntry({ attributes: { a: '1', b: 'two' } })]);
            expect(input.parameter['attributes']).toBe('a=1,b=two');
            const [bare] = buildTypedInputs('Ask', {}, [flatEntry({ attributes: undefined })]);
            expect(bare.parameter['attributes']).toBe('');
        });

        it('nested_parameter_wins_over_flat', () => {
            const parameter = actionInputParameter(flatEntry({
                label: 'Flat label',
                hint: 'flat hint',
                parameter: { id: 'p'.repeat(32), label: 'Nested label', hint: '', attributes: { k: 'v' }, bogus: 1 }
            }));
            expect(parameter['label']).toBe('Nested label');
            expect(parameter['hint']).toBe('flat hint');
            expect(parameter['id']).toBe('p'.repeat(32));
            expect(parameter['attributes']).toBe('k=v');
            expect(parameter).not.toHaveProperty('bogus');
        });

        it('schema_entry_without_id_refused', () => {
            expect(() => buildTypedInputs('Ask', {}, [flatEntry({ id: undefined })]))
                .toThrow('Action Ask returned an incomplete input schema; refusing to invent input metadata for "approval_reason"');
            expect(() => buildTypedInputs('Ask', {}, [flatEntry({ parameter: 'x' as unknown as Record<string, unknown> })]))
                .toThrow(/malformed parameter block/);
        });
    });

    describe('buildActionInsert', () => {
        it('ten_keys_order_string_parent_equals_parentUiId', () => {
            const insert = buildActionInsert({
                flowSysId: FLOW_ID, actionTypeSysId: ACTION_TYPE_ID, order: 3,
                uiUniqueIdentifier: LOG_UI_ID, parentUiId: UPDATE_UI_ID, metadata: '{"a": 1}', inputs: []
            });
            expect(Object.keys(insert)).toEqual(['actionTypeSysId', 'flowSysId', 'generationSource', 'type', 'order', 'parent',
                'uiUniqueIdentifier', 'parentUiId', 'metadata', 'inputs']);
            expect(insert).toMatchObject({ order: '3', parent: UPDATE_UI_ID, parentUiId: UPDATE_UI_ID, metadata: '{"a":1}', type: 'action', generationSource: '' });
        });

        it('defaults_top_level_new_uuid_and_empty_metadata', () => {
            const insert = buildActionInsert({ flowSysId: FLOW_ID, actionTypeSysId: ACTION_TYPE_ID, order: '1', inputs: [] });
            expect(insert.parent).toBe('');
            expect(insert.parentUiId).toBe('');
            expect(insert.metadata).toBe('{}');
            expect(insert.uiUniqueIdentifier).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
            expect(buildActionInsert({ flowSysId: FLOW_ID, actionTypeSysId: ACTION_TYPE_ID, order: 1, metadata: 'not json', inputs: [] }).metadata).toBe('{}');
            expect(buildActionInsert({ flowSysId: FLOW_ID, actionTypeSysId: ACTION_TYPE_ID, order: 1, metadata: { b: true }, inputs: [] }).metadata).toBe('{"b":true}');
        });

        it('refuses_invalid_arguments', () => {
            const base = { flowSysId: FLOW_ID, actionTypeSysId: ACTION_TYPE_ID, order: 1, inputs: [] };
            for (const order of [0, -1, 1.5, '0', '01', '1a', '', null]) {
                expect(() => buildActionInsert({ ...base, order: order as unknown as number })).toThrow(/positive integer/);
            }
            expect(() => buildActionInsert({ ...base, flowSysId: 'x' })).toThrow(/Flow sys_id/);
            expect(() => buildActionInsert({ ...base, actionTypeSysId: 'Log' })).toThrow(/Action type sys_id/);
            expect(() => buildActionInsert({ ...base, inputs: {} as unknown as [] })).toThrow(/inputs must be an array/);
            expect(() => buildActionInsert({ ...base, uiUniqueIdentifier: ' ' })).toThrow(/uiUniqueIdentifier/);
            expect(() => buildActionInsert({ ...base, parentUiId: 5 as unknown as string })).toThrow(/parentUiId/);
        });
    });
});
