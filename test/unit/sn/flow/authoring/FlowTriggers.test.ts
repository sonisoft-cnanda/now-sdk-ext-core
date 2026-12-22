/**
 * Unit tests for the pure trigger helpers (NSE-117): condition parsing, spec checks, declared input rows,
 * input building, template inputs, the trigger insert and the read-back checks.
 * Fixtures are the Phase 0 spike's wire.jsonl entries 0, 1, 7-11 and 27 (dev528548).
 */

import { describe, it, expect } from '@jest/globals';
import {
    BUILTIN_RECORD_TRIGGER_DEFINITIONS,
    CONDITION_INPUT_NAMES,
    EXCLUDED_TRIGGER_TYPES,
    SUPPORTED_TRIGGER_TYPES,
    TABLE_INPUT_NAMES,
    buildTemplateTriggerInputs,
    buildTriggerInputs,
    buildTriggerInsert,
    conditionInputFor,
    flowOutputType,
    parseSimpleCondition,
    predicateMetadataMatches,
    tableInputFor,
    triggerFamily,
    triggerInputFromRow,
    triggerOutputFromRow,
    validateTriggerSpec,
    verifyTriggerReadback
} from '../../../../../src/sn/flow/authoring/FlowTriggers';
import { buildFlowPatchDocument } from '../../../../../src/sn/flow/authoring/FlowPatchBuilder';
import type {
    FlowTableDescriptor,
    FlowTriggerDefinition,
    FlowTriggerInputDefinition,
    FlowTriggerSpec
} from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { toGraphQLInputObject } from '../../../../../src/util/GraphQLLiteral';

/* eslint-disable max-len */

/** wire.jsonl entry 0: sys_hub_trigger_definition lookup for record_create (display_value=all). */
const WIRE_0_DEFINITION = {
    result: [
        {"sys_id": {"display_value": "798916a0c31322002841b63b12d3ae7c", "value": "798916a0c31322002841b63b12d3ae7c"}, "name": {"display_value": "Created", "value": "Created"}, "active": {"display_value": "true", "value": "true"}, "type": {"display_value": "record_create", "value": "record_create"}, "category": {"display_value": "Record", "value": "8886dd64c3d322002841b63b12d3aed4"}}
    ]
};

/** wire.jsonl entry 1: sys_hub_trigger_output rows of the record_create definition. */
const WIRE_1_OUTPUTS = {
    result: [
        {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "1e9b880ec37432002841b63b12d3ae89", "value": "1e9b880ec37432002841b63b12d3ae89"}, "column_label": {"display_value": null, "value": "Current"}, "label": {"display_value": "Current", "value": "Current"}, "internal_type": {"display_value": "Document ID", "value": "document_id"}, "element": {"display_value": "current", "value": "current"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "200", "value": "200"}},
        {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "42aa40cac33432002841b63b12d3aea6", "value": "42aa40cac33432002841b63b12d3aea6"}, "column_label": {"display_value": null, "value": "table_name"}, "label": {"display_value": "Table Name", "value": "Table Name"}, "internal_type": {"display_value": "Table Name", "value": "table_name"}, "element": {"display_value": "table_name", "value": "table_name"}, "order": {"display_value": "101", "value": "101"}, "max_length": {"display_value": "200", "value": "200"}},
        {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "788cb3f2c33332002841b63b12d3ae6a", "value": "788cb3f2c33332002841b63b12d3ae6a"}, "column_label": {"display_value": null, "value": "table_name"}, "label": {"display_value": "Run Start Time", "value": "Run Start Time"}, "internal_type": {"display_value": "Date/Time", "value": "glide_date_time"}, "element": {"display_value": "run_start_time", "value": "run_start_time"}, "order": {"display_value": "110", "value": "110"}, "max_length": {"display_value": "200", "value": "200"}},
        {"reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "bdd0520777133010ecf06097bd5a9918", "value": "bdd0520777133010ecf06097bd5a9918"}, "column_label": {"display_value": null, "value": "Run Start Date/Time"}, "label": {"display_value": "Run Start Date/Time", "value": "Run Start Date/Time"}, "internal_type": {"display_value": "Date/Time", "value": "glide_date_time"}, "element": {"display_value": "run_start_date_time", "value": "run_start_date_time"}, "order": {"display_value": "110", "value": "110"}, "max_length": {"display_value": "200", "value": "200"}}
    ]
};

/** wire.jsonl entry 7: sys_hub_trigger_input rows of the record_create definition. */
const WIRE_7_INPUTS = {
    result: [
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "Table"}, "default_value": {"display_value": "", "value": ""}, "label": {"display_value": "Table", "value": "Table"}, "mandatory": {"display_value": "true", "value": "true"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "cfca92e0c31322002841b63b12d3ae00", "value": "cfca92e0c31322002841b63b12d3ae00"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "filter_table_source=RECORD_WATCHER_RESTRICTED", "value": "filter_table_source=RECORD_WATCHER_RESTRICTED"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "", "value": ""}, "internal_type": {"display_value": "Table Name", "value": "table_name"}, "element": {"display_value": "table", "value": "table"}, "order": {"display_value": "1", "value": "1"}, "max_length": {"display_value": "80", "value": "80"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_on_extended"}, "default_value": {"display_value": "false", "value": "false"}, "label": {"display_value": "Run On Extended Tables", "value": "Run On Extended Tables"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "11ffbef2072200103bf10705afd300c2", "value": "11ffbef2072200103bf10705afd300c2"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "Dropdown without -- None -- (must specify a default value)", "value": "3"}, "internal_type": {"display_value": "Choice", "value": "choice"}, "element": {"display_value": "run_on_extended", "value": "run_on_extended"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "40", "value": "40"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_when_setting"}, "default_value": {"display_value": "both", "value": "both"}, "label": {"display_value": "Run When Session Setting", "value": "Run When Session Setting"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "1e4859f3c7002300f4eba1425a9763f9", "value": "1e4859f3c7002300f4eba1425a9763f9"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "Dropdown without -- None -- (must specify a default value)", "value": "3"}, "internal_type": {"display_value": "Choice", "value": "choice"}, "element": {"display_value": "run_when_setting", "value": "run_when_setting"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "40", "value": "40"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_flow_in"}, "default_value": {"display_value": "any", "value": "any"}, "label": {"display_value": "Run flow In", "value": "Run flow In"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "3f1b9e4e0f103300b599bca2ff767e21", "value": "3f1b9e4e0f103300b599bca2ff767e21"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "Dropdown without -- None -- (must specify a default value)", "value": "3"}, "internal_type": {"display_value": "Choice", "value": "choice"}, "element": {"display_value": "run_flow_in", "value": "run_flow_in"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "40", "value": "40"}},
        {"use_dependent_field": {"display_value": "true", "value": "true"}, "column_label": {"display_value": null, "value": "Condition"}, "default_value": {"display_value": "", "value": ""}, "label": {"display_value": "Condition", "value": "Condition"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "66aadea0c31322002841b63b12d3aebf", "value": "66aadea0c31322002841b63b12d3aebf"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "modelDependent=trigger_inputs,wants_to_add_conditions=true", "value": "modelDependent=trigger_inputs,wants_to_add_conditions=true"}, "dependent_on_field": {"display_value": "table", "value": "table"}, "choice": {"display_value": "", "value": ""}, "internal_type": {"display_value": "Conditions", "value": "conditions"}, "element": {"display_value": "condition", "value": "condition"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "4,000", "value": "4000"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_when_user_setting"}, "default_value": {"display_value": "any", "value": "any"}, "label": {"display_value": "Run When User Setting", "value": "Run When User Setting"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "", "value": ""}, "sys_id": {"display_value": "ed7a5537c7002300f4eba1425a976391", "value": "ed7a5537c7002300f4eba1425a976391"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "Dropdown without -- None -- (must specify a default value)", "value": "3"}, "internal_type": {"display_value": "Choice", "value": "choice"}, "element": {"display_value": "run_when_user_setting", "value": "run_when_user_setting"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "40", "value": "40"}},
        {"use_dependent_field": {"display_value": "false", "value": "false"}, "column_label": {"display_value": null, "value": "run_when_user_list"}, "default_value": {"display_value": "", "value": ""}, "label": {"display_value": "Run When User List", "value": "Run When User List"}, "mandatory": {"display_value": "false", "value": "false"}, "reference": {"display_value": "User", "value": "sys_user"}, "sys_id": {"display_value": "f89c5177c7002300f4eba1425a976385", "value": "f89c5177c7002300f4eba1425a976385"}, "read_only": {"display_value": "false", "value": "false"}, "hint": {"display_value": "", "value": ""}, "attributes": {"display_value": "advanced=true", "value": "advanced=true"}, "dependent_on_field": {"display_value": "", "value": ""}, "choice": {"display_value": "", "value": ""}, "internal_type": {"display_value": "List", "value": "glide_list"}, "element": {"display_value": "run_when_user_list", "value": "run_when_user_list"}, "order": {"display_value": "100", "value": "100"}, "max_length": {"display_value": "4,000", "value": "4000"}}
    ]
};

/** wire.jsonl entry 8: sys_db_object name=incident. */
const WIRE_8_INCIDENT = {
    result: [
        {"name": {"display_value": "incident", "value": "incident"}, "super_class": {"display_value": "Task", "value": "1727030b60601310850b62161f06bb89"}, "label": {"display_value": "Incident", "value": "Incident"}}
    ]
};

/** wire.jsonl entry 9: sys_dictionary name=incident^display=true (none). */
const WIRE_9_INCIDENT_DISPLAY = { result: [] };

/** wire.jsonl entry 10: sys_db_object for incident's super_class (task). */
const WIRE_10_TASK = {
    result: [
        {"name": {"display_value": "task", "value": "task"}, "super_class": {"display_value": "", "value": ""}}
    ]
};

/** wire.jsonl entry 11: sys_dictionary name=task^display=true. */
const WIRE_11_TASK_DISPLAY = {
    result: [
        {"element": {"display_value": "number", "value": "number"}}
    ]
};

/** The trigger insert object inside wire.jsonl entry 27 (the accepted creation mutation), verbatim. */
const WIRE_27_TRIGGER_LITERAL = "{flowSysId: \"a96b7fd593d51b10aacd7bfdfaba1062\", name: \"Created\", type: \"record_create\", triggerType: \"Record\", triggerDefinitionId: \"798916a0c31322002841b63b12d3ae7c\", metadata: \"{}\", inputs: [{name: \"table\", value: {schemaless: false, schemalessValue: \"\", value: \"incident\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"Incident\"}, displayField: \"number\", scriptActive: false, label: \"Table\", internalType: \"table_name\", fromTemplate: false, order: 1, valueSysId: \"\", mandatory: true, parameter: {id: \"cfca92e0c31322002841b63b12d3ae00\", label: \"Table\", name: \"table\", type: \"table_name\", hint: \"\", order: 1, extended: false, mandatory: true, readonly: false, maxsize: 80, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"filter_table_source=RECORD_WATCHER_RESTRICTED\"}}, {name: \"run_on_extended\", value: {schemaless: false, schemalessValue: \"\", value: \"false\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"false\"}, displayField: \"\", scriptActive: false, label: \"Run On Extended Tables\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"11ffbef2072200103bf10705afd300c2\", label: \"Run On Extended Tables\", name: \"run_on_extended\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"false\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"run_when_setting\", value: {schemaless: false, schemalessValue: \"\", value: \"both\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"both\"}, displayField: \"\", scriptActive: false, label: \"Run When Session Setting\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"1e4859f3c7002300f4eba1425a9763f9\", label: \"Run When Session Setting\", name: \"run_when_setting\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"both\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"run_flow_in\", value: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayField: \"\", scriptActive: false, label: \"Run flow In\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"3f1b9e4e0f103300b599bca2ff767e21\", label: \"Run flow In\", name: \"run_flow_in\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"any\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"condition\", value: {schemaless: false, schemalessValue: \"\", value: \"short_descriptionSTARTSWITHnexspike-flow-20261221041230\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"short_descriptionSTARTSWITHnexspike-flow-20261221041230\"}, displayField: \"\", scriptActive: false, label: \"Condition\", internalType: \"conditions\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"66aadea0c31322002841b63b12d3aebf\", label: \"Condition\", name: \"condition\", type: \"conditions\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 4000, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", use_dependent: true, dependent_on: \"table\", show_ref_finder: false, local: false, attributes: \"modelDependent=trigger_inputs,wants_to_add_conditions=true\"}}, {name: \"run_when_user_setting\", value: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayField: \"\", scriptActive: false, label: \"Run When User Setting\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"ed7a5537c7002300f4eba1425a976391\", label: \"Run When User Setting\", name: \"run_when_user_setting\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"any\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"run_when_user_list\", value: {schemaless: false, schemalessValue: \"\", value: \"\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"\"}, displayField: \"\", scriptActive: false, label: \"Run When User List\", internalType: \"glide_list\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"f89c5177c7002300f4eba1425a976385\", label: \"Run When User List\", name: \"run_when_user_list\", type: \"glide_list\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 4000, children: [], reference: \"User\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}]}";

const FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
const CONDITION = 'short_descriptionSTARTSWITHnexspike-flow-20261221041230';
const INCIDENT: FlowTableDescriptor = { table: 'incident', label: 'Incident', displayField: 'number' };
const CREATED: FlowTriggerDefinition = {
    sysId: '798916a0c31322002841b63b12d3ae7c', name: 'Created', type: 'record_create', triggerType: 'Record'
};
const TEMPLATE_ID = '0123456789abcdef0123456789abcdef';
const PUBLISHED_ID = 'fedcba9876543210fedcba9876543210';

function declaredRecordInputs(): FlowTriggerInputDefinition[] {
    return WIRE_7_INPUTS.result.map(row => triggerInputFromRow(row));
}

/** A declared input built from a minimal row. */
function declared(name: string, options: { mandatory?: boolean; defaultValue?: string; type?: string; order?: number } = {}): FlowTriggerInputDefinition {
    return triggerInputFromRow({
        sys_id: { value: `${name.padEnd(32, '0').replace(/[^0-9a-f]/g, 'a').slice(0, 32)}` },
        element: { value: name },
        label: { display_value: name.toUpperCase(), value: name.toUpperCase() },
        internal_type: { display_value: 'X', value: options.type ?? 'string' },
        mandatory: { value: options.mandatory ? 'true' : 'false' },
        default_value: { value: options.defaultValue ?? '' },
        order: { value: String(options.order ?? 100) }
    });
}

function savedTrigger(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: '4b6bbfd593d51b10aacd7bfdfaba108b',
        type: 'record_create',
        triggerType: 'Record',
        triggerDefinitionId: CREATED.sysId,
        inputs: [
            { name: 'table', value: 'incident' },
            { name: 'condition', value: CONDITION }
        ],
        metadata: JSON.stringify({
            query_parse: { predicates: [{ type: 'comparison', field: 'short_description', operator: 'STARTSWITH',
                term: CONDITION, value: 'nexspike-flow-20261221041230' }] }
        }),
        ...overrides
    };
}

describe('FlowTriggers', () => {
    describe('constants', () => {
        it('supports_the_thirteen_verified_families', () => {
            expect(SUPPORTED_TRIGGER_TYPES.size).toBe(13);
            expect(EXCLUDED_TRIGGER_TYPES.get('analytics')).toMatch(/inactive/);
            expect(EXCLUDED_TRIGGER_TYPES.get('rest')).toMatch(/no resolvable trigger category/);
            expect(BUILTIN_RECORD_TRIGGER_DEFINITIONS.record_create).toBe('798916a0c31322002841b63b12d3ae7c');
            expect(TABLE_INPUT_NAMES).toEqual(['table', 'u_table', 'target_table']);
            expect(CONDITION_INPUT_NAMES).toEqual(['condition', 'email_conditions', 'business_calendar_condition']);
        });
    });

    describe('parseSimpleCondition', () => {
        it.each([
            ['short_descriptionSTARTSWITHabc', 'short_description', 'STARTSWITH', 'abc'],
            ['numberENDSWITH01', 'number', 'ENDSWITH', '01'],
            ['descriptionNOT LIKEfoo', 'description', 'NOT LIKE', 'foo'],
            ['descriptionLIKEfoo', 'description', 'LIKE', 'foo'],
            ['assigned_toISNOTEMPTY', 'assigned_to', 'ISNOTEMPTY', ''],
            ['assigned_toISEMPTY', 'assigned_to', 'ISEMPTY', ''],
            ['state!=6', 'state', '!=', '6'],
            ['priority=1', 'priority', '=', '1'],
            ['caller_id.nameINbob', 'caller_id.name', 'IN', 'bob']
        ])('simple_condition_accepts_each_operator %s', (condition, field, operator, term) => {
            expect(parseSimpleCondition(condition)).toEqual({ field, operator, term });
        });

        it('empty_condition_is_null', () => {
            expect(parseSimpleCondition('')).toBeNull();
            expect(parseSimpleCondition(undefined)).toBeNull();
        });

        it.each([
            'priority=1^state=2',
            'priority=1^ORpriority=2',
            'priorityIN1,2',
            '1priority=1',
            'priority',
            'priority>1'
        ])('simple_condition_refuses_two_predicates %s', condition => {
            expect(() => parseSimpleCondition(condition)).toThrow(/unsupported encoded-query condition subset/);
        });

        it('operator_inside_value_not_misparsed', () => {
            expect(parseSimpleCondition('short_descriptionSTARTSWITHINC0010')).toEqual(
                { field: 'short_description', operator: 'STARTSWITH', term: 'INC0010' });
            expect(parseSimpleCondition('descriptionLIKEMAINTENANCE')).toEqual(
                { field: 'description', operator: 'LIKE', term: 'MAINTENANCE' });
            expect(parseSimpleCondition('short_description=a=b')).toEqual(
                { field: 'short_description', operator: '=', term: 'a=b' });
            expect(parseSimpleCondition(CONDITION)).toEqual(
                { field: 'short_description', operator: 'STARTSWITH', term: 'nexspike-flow-20261221041230' });
        });
    });

    describe('validateTriggerSpec', () => {
        it('accepts_type_and_template_specs', () => {
            expect(() => validateTriggerSpec({ type: 'record_create', table: 'incident', condition: 'priority=1' })).not.toThrow();
            expect(() => validateTriggerSpec({ type: 'daily' })).not.toThrow();
            expect(() => validateTriggerSpec({ template: 'My template', inputs: { run_flow_in: 'background', n: 1, b: true, x: null } })).not.toThrow();
        });

        it.each([
            [{ type: 'record_create', template: 'x' }, /either template or type/],
            [{}, /needs a type or a template/],
            [{ type: 'analytics' }, /Proactive Analytics trigger definition is inactive/],
            [{ type: 'rest' }, /no resolvable trigger category/],
            [{ type: 'record_delete' }, /no verified creation contract/],
            [{ type: 'record_create', tabel: 'incident' }, /"tabel" is unsupported/],
            [{ type: 'record_create', table: ' ' }, /table must be a non-empty string/],
            [{ template: '' }, /template must be a non-empty string/],
            [{ type: 'record_create', condition: 'a=1^b=2' }, /unsupported encoded-query condition subset/],
            [{ type: 'record_create', inputs: [] }, /inputs must be an object/],
            [{ type: 'record_create', inputs: { table: { value: 'x' } } }, /must be a string, a finite number/]
        ])('refuses_invalid_spec %#', (spec, message) => {
            expect(() => validateTriggerSpec(spec as FlowTriggerSpec)).toThrow(message);
        });
    });

    describe('declared rows', () => {
        it('input_row_parameter_has_editor_keys_in_order', () => {
            const table = declaredRecordInputs()[0];
            expect(table).toMatchObject({ id: 'cfca92e0c31322002841b63b12d3ae00', name: 'table', label: 'Table', type: 'table_name',
                mandatory: true, order: 1, defaultValue: '', reference: '' });
            expect(Object.keys(table.parameter)).toEqual(['id', 'label', 'name', 'type', 'hint', 'order', 'extended', 'mandatory',
                'readonly', 'maxsize', 'children', 'reference', 'reference_display', 'ref_qual', 'choiceOption', 'table', 'columnName',
                'defaultValue', 'use_dependent', 'dependent_on', 'show_ref_finder', 'local', 'attributes']);
        });

        it('input_row_uses_raw_internal_type_and_reference_display', () => {
            const inputs = declaredRecordInputs();
            const userList = inputs.find(input => input.name === 'run_when_user_list');
            expect(userList?.type).toBe('glide_list');
            expect(userList?.reference).toBe('User');
            expect(userList?.parameter['maxsize']).toBe(4000);
            const condition = inputs.find(input => input.name === 'condition');
            expect(condition?.parameter).toMatchObject({ use_dependent: true, dependent_on: 'table',
                attributes: 'modelDependent=trigger_inputs,wants_to_add_conditions=true' });
        });

        it('output_type_mapping', () => {
            expect(flowOutputType('String (Full UTF-8)')).toBe('string_full_utf8');
            expect(flowOutputType({ display_value: 'Table Name', value: 'table_name' })).toBe('table_name');
            expect(flowOutputType('Date/Time')).toBe('glide_date_time');
            expect(flowOutputType('True/False')).toBe('boolean');
            expect(flowOutputType('Floating Point Number')).toBe('float');
            expect(flowOutputType('Some Odd -- Type!')).toBe('some_odd_type');
            const outputs = WIRE_1_OUTPUTS.result.map(row => triggerOutputFromRow(row));
            expect(outputs.map(output => [output.name, output.type, output.order])).toEqual([
                ['current', 'document_id', 100],
                ['table_name', 'table_name', 101],
                ['run_start_time', 'glide_date_time', 110],
                ['run_start_date_time', 'glide_date_time', 110]
            ]);
            expect(outputs[0].parameter).toEqual({ id: '1e9b880ec37432002841b63b12d3ae89', name: 'current', label: 'Current',
                type: 'document_id', maxsize: 200, reference: '' });
        });

        it('condition_shortcut_maps_to_email_conditions', () => {
            const emailInputs = [declared('target_table'), declared('email_conditions'), declared('other')];
            expect(conditionInputFor(emailInputs)?.name).toBe('email_conditions');
            expect(tableInputFor(emailInputs)?.name).toBe('target_table');
        });

        it('shortcut_without_declared_input_refused_finds_nothing', () => {
            const daily = [declared('time'), declared('run_flow_in')];
            expect(tableInputFor(daily)).toBeUndefined();
            expect(conditionInputFor(daily)).toBeUndefined();
        });
    });

    describe('buildTriggerInputs', () => {
        it('wire_27_trigger_insert_reproduced_exactly', () => {
            const inputs = buildTriggerInputs(declaredRecordInputs(), { table: 'incident', condition: CONDITION }, INCIDENT);
            const insert = buildTriggerInsert(FLOW_ID, CREATED, inputs);
            expect(toGraphQLInputObject(insert as unknown as Record<string, unknown>)).toBe(WIRE_27_TRIGGER_LITERAL);
            const document = buildFlowPatchDocument({ flowId: FLOW_ID, triggerInstances: { insert: [insert] } });
            expect(document).toContain(`triggerInstances: {insert: [${WIRE_27_TRIGGER_LITERAL}]}`);
        });

        it('every_declared_input_written_with_default', () => {
            const inputs = buildTriggerInputs(declaredRecordInputs(), { table: 'incident' }, INCIDENT);
            expect(inputs.map(input => [input.name, input.value.value])).toEqual([
                ['table', 'incident'],
                ['run_on_extended', 'false'],
                ['run_when_setting', 'both'],
                ['run_flow_in', 'any'],
                ['condition', ''],
                ['run_when_user_setting', 'any'],
                ['run_when_user_list', '']
            ]);
            expect(inputs.every(input => input.fromTemplate === false && input.scriptActive === false && input.valueSysId === '')).toBe(true);
        });

        it('undeclared_input_refused', () => {
            expect(() => buildTriggerInputs(declaredRecordInputs(), { table: 'incident', tabel: 'x' }, INCIDENT))
                .toThrow('Trigger input "tabel" is not declared by this trigger definition.');
        });

        it('mandatory_empty_refused', () => {
            expect(() => buildTriggerInputs(declaredRecordInputs(), {})).toThrow(/"table" \(Table\) is required/);
            expect(() => buildTriggerInputs(declaredRecordInputs(), { table: null })).toThrow(/is required/);
            expect(() => buildTriggerInputs([declared('time', { mandatory: true, defaultValue: '08:00:00' })], {})).not.toThrow();
        });

        it('table_input_uses_label_and_display_field', () => {
            const [table, ...rest] = buildTriggerInputs(declaredRecordInputs(), { table: 'incident' }, INCIDENT);
            expect(table).toMatchObject({
                value: { schemaless: false, schemalessValue: '', value: 'incident' },
                displayValue: { schemaless: false, schemalessValue: '', value: 'Incident' },
                displayField: 'number', label: 'Table', internalType: 'table_name', mandatory: true, order: 1
            });
            expect(rest.every(input => input.displayField === '')).toBe(true);
            expect(() => buildTriggerInputs(declaredRecordInputs(), { table: 'problem' }, INCIDENT)).toThrow(/descriptor is for "incident"/);
        });

        it('values_are_strings', () => {
            const inputs = buildTriggerInputs(
                [declared('count', { type: 'integer' }), declared('flag', { type: 'boolean' }), declared('text')],
                { count: 5, flag: true, text: 'x' });
            expect(inputs.map(input => input.value.value)).toEqual(['5', 'true', 'x']);
            expect(inputs.map(input => input.displayValue.value)).toEqual(['5', 'true', 'x']);
            expect(() => buildTriggerInputs([declared('text')], { text: { a: 1 } })).toThrow(/must be a string, a finite number/);
        });

        it('refuses_input_without_provider_identity', () => {
            const input = declared('text');
            input.parameter = { ...input.parameter, id: '' };
            expect(() => buildTriggerInputs([input], {})).toThrow(/missing its provider identity/);
        });

        it('does_not_mutate_declared_inputs', () => {
            const inputs = declaredRecordInputs();
            const before = JSON.stringify(inputs);
            buildTriggerInputs(inputs, { table: 'incident' }, INCIDENT);
            expect(JSON.stringify(inputs)).toBe(before);
        });
    });

    describe('buildTriggerInsert', () => {
        it('insert_has_metadata_empty_object_string', () => {
            const insert = buildTriggerInsert(FLOW_ID, CREATED, []);
            expect(insert).toEqual({ flowSysId: FLOW_ID, name: 'Created', type: 'record_create', triggerType: 'Record',
                triggerDefinitionId: CREATED.sysId, metadata: '{}', inputs: [] });
            expect(Object.keys(insert)).not.toContain('publishedVersion');
        });

        it('template_insert_carries_publishedVersion', () => {
            const template: FlowTriggerDefinition = { sysId: TEMPLATE_ID, name: 'Incident created', type: 'record_create',
                triggerType: 'Record', isTemplate: true, publishedVersion: PUBLISHED_ID, triggerValues: [] };
            const insert = buildTriggerInsert(FLOW_ID, template, []);
            expect(Object.keys(insert)).toEqual(['flowSysId', 'name', 'type', 'triggerType', 'triggerDefinitionId', 'publishedVersion', 'metadata', 'inputs']);
            expect(insert.publishedVersion).toBe(PUBLISHED_ID);
            expect(insert.triggerDefinitionId).toBe(TEMPLATE_ID);
            expect(buildFlowPatchDocument({ flowId: FLOW_ID, triggerInstances: { insert: [insert] } }))
                .toContain(`triggerDefinitionId: "${TEMPLATE_ID}", publishedVersion: "${PUBLISHED_ID}", metadata: "{}"`);
            expect(() => buildTriggerInsert(FLOW_ID, { ...template, publishedVersion: '' }, [])).toThrow(/publishedTriggerId/);
        });

        it.each([
            ['not-a-flow', CREATED, /flow's 32-character/],
            [FLOW_ID.toUpperCase(), CREATED, /flow's 32-character/],
            [FLOW_ID, { ...CREATED, sysId: 'x' }, /resolved trigger definition/],
            [FLOW_ID, { ...CREATED, type: '' }, /resolved trigger definition/]
        ])('refuses_invalid_insert %#', (flowId, definition, message) => {
            expect(() => buildTriggerInsert(flowId, definition, [])).toThrow(message);
        });
    });

    describe('buildTemplateTriggerInputs', () => {
        const VALUES: Record<string, unknown>[] = [
            { name: 'table', label: 'Table', type: 'table_name', displayValue: 'Incident', value: 'incident' },
            { name: 'condition', label: 'Condition', type: 'conditions', displayValue: 'priority=1', value: 'priority=1' },
            { name: 'run_flow_in', label: 'run_flow_in', internalType: 'choice', order: 7, mandatory: true,
                value: { schemaless: false, schemalessValue: '', value: 'background' },
                displayValue: { schemaless: false, schemalessValue: '', value: 'Run flow in background (default)' },
                parameter: { id: 'p1', name: 'run_flow_in', attributes: { advanced: 'true' }, value: 'dropped' } },
            { name: 'plain' }
        ];

        it('template_inputs_keep_template_values', () => {
            const inputs = buildTemplateTriggerInputs(VALUES);
            expect(inputs[0]).toEqual({
                name: 'table',
                value: { schemaless: false, schemalessValue: '', value: 'incident' },
                displayValue: { schemaless: false, schemalessValue: '', value: 'Incident' },
                displayField: '', scriptActive: false, label: 'Table', internalType: 'table_name', fromTemplate: true,
                order: 1, valueSysId: '', mandatory: false
            });
            expect(inputs[2]).toMatchObject({ internalType: 'choice', order: 7, mandatory: true,
                value: { value: 'background' }, displayValue: { value: 'Run flow in background (default)' },
                parameter: { id: 'p1', name: 'run_flow_in', attributes: 'advanced=true' } });
            expect(inputs[2].parameter).not.toHaveProperty('value');
            expect(inputs[3]).toMatchObject({ label: 'plain', internalType: 'string', order: 4, value: { value: '' } });
            expect(inputs[3]).not.toHaveProperty('parameter');
        });

        it('template_overrides_by_name', () => {
            const inputs = buildTemplateTriggerInputs(VALUES, { condition: 'priority=2', run_flow_in: 'foreground' });
            expect(inputs.map(input => [input.name, input.value.value, input.displayValue.value])).toEqual([
                ['table', 'incident', 'Incident'],
                ['condition', 'priority=2', 'priority=2'],
                ['run_flow_in', 'foreground', 'foreground'],
                ['plain', '', '']
            ]);
            expect(() => buildTemplateTriggerInputs(VALUES, { nope: 'x' })).toThrow('Trigger template has no input "nope" to override.');
            expect(() => buildTemplateTriggerInputs([{ label: 'no name' }])).toThrow(/has no name/);
        });
    });

    describe('read-back', () => {
        it('family_read_prefers_type', () => {
            expect(triggerFamily({ type: 'record_create', triggerType: 'Record' })).toBe('record_create');
            expect(triggerFamily({ trigger_type: 'daily', triggerType: 'Scheduled' })).toBe('daily');
            expect(triggerFamily({ triggerType: 'Record', metadata: '{"type":"record_update"}' })).toBe('record_update');
            expect(triggerFamily({ triggerType: 'Record', metadata: { trigger_type: 'record_create_or_update' } })).toBe('record_create_or_update');
            expect(triggerFamily({ type: { value: 'weekly', display_value: 'Weekly' } })).toBe('weekly');
            expect(triggerFamily({ triggerType: 'record_create' })).toBe('record_create');
            expect(triggerFamily({})).toBe('');
            expect(triggerFamily(null)).toBe('');
        });

        it('predicate_readback_uses_value_then_term', () => {
            const byValue = { query_parse: { predicates: [{ type: 'comparison', field: 'short_description', operator: 'STARTSWITH',
                term: CONDITION, value: 'nexspike-flow-20261221041230' }] } };
            expect(predicateMetadataMatches(JSON.stringify(byValue), CONDITION)).toBe(true);
            expect(predicateMetadataMatches(byValue, CONDITION)).toBe(true);
            const byTerm = { predicates: [{ type: 'COMPARISON', field: 'priority', operator: '=', term: '1' }] };
            expect(predicateMetadataMatches(byTerm, 'priority=1')).toBe(true);
            // `value` wins over `term`: the whole condition in `term` must not satisfy the check on its own.
            const wholeTermOnly = { predicates: [{ type: 'comparison', field: 'priority', operator: '=', term: 'priority=1', value: '2' }] };
            expect(predicateMetadataMatches(wholeTermOnly, 'priority=1')).toBe(false);
            expect(predicateMetadataMatches('{}', 'priority=1')).toBe(false);
            expect(predicateMetadataMatches('not json', 'priority=1')).toBe(false);
            expect(predicateMetadataMatches('{}', '')).toBe(true);
        });

        it('verifies_matching_trigger', () => {
            const insert = buildTriggerInsert(FLOW_ID, CREATED,
                buildTriggerInputs(declaredRecordInputs(), { table: 'incident', condition: CONDITION }, INCIDENT));
            const saved = savedTrigger({ inputs: insert.inputs.map(input => ({ name: input.name, value: input.value.value })) });
            expect(verifyTriggerReadback([saved], insert, '4b6bbfd593d51b10aacd7bfdfaba108b', { condition: CONDITION })).toEqual([]);
        });

        it('reports_each_mismatch', () => {
            const insert = buildTriggerInsert(FLOW_ID, CREATED, [
                { name: 'table', value: { schemaless: false, schemalessValue: '', value: 'incident' },
                    displayValue: { schemaless: false, schemalessValue: '', value: 'Incident' }, displayField: 'number',
                    scriptActive: false, label: 'Table', internalType: 'table_name', fromTemplate: false, order: 1, valueSysId: '', mandatory: true },
                { name: 'run_flow_in', value: { schemaless: false, schemalessValue: '', value: 'any' },
                    displayValue: { schemaless: false, schemalessValue: '', value: 'any' }, displayField: '',
                    scriptActive: false, label: 'Run flow In', internalType: 'choice', fromTemplate: false, order: 100, valueSysId: '', mandatory: false }
            ]);
            expect(verifyTriggerReadback([], insert, 'x')).toEqual(['The flow read back 0 trigger instances; expected one.']);
            const problems = verifyTriggerReadback(
                [savedTrigger({ id: 'other', triggerDefinitionId: 'zzz', type: 'record_update', inputs: [{ name: 'table', value: 'problem' }] })],
                insert, '4b6bbfd593d51b10aacd7bfdfaba108b', { condition: 'priority=1' });
            expect(problems).toHaveLength(6);
            expect(problems.join('\n')).toMatch(/id other differs/);
            expect(problems.join('\n')).toMatch(/definition zzz differs/);
            expect(problems.join('\n')).toMatch(/type record_update differs/);
            expect(problems.join('\n')).toMatch(/input "table" is "problem", not the requested "incident"/);
            expect(problems.join('\n')).toMatch(/has no input "run_flow_in"/);
            expect(problems.join('\n')).toMatch(/predicate metadata does not match/);
        });

        it('template_skips_predicate_unless_condition_set', () => {
            const template: FlowTriggerDefinition = { sysId: TEMPLATE_ID, name: 'T', type: 'record_create', triggerType: 'Record',
                isTemplate: true, publishedVersion: PUBLISHED_ID };
            const insert = buildTriggerInsert(FLOW_ID, template, []);
            const saved = savedTrigger({ triggerDefinitionId: TEMPLATE_ID, publishedVersion: PUBLISHED_ID, metadata: '{}' });
            expect(verifyTriggerReadback([saved], insert, '4b6bbfd593d51b10aacd7bfdfaba108b', { isTemplate: true })).toEqual([]);
            expect(verifyTriggerReadback([saved], insert, '4b6bbfd593d51b10aacd7bfdfaba108b', { isTemplate: true, condition: 'priority=1' }))
                .toEqual(["The saved trigger's predicate metadata does not match the requested field, operator and term."]);
            expect(verifyTriggerReadback([{ ...saved, publishedVersion: 'other' }], insert, '4b6bbfd593d51b10aacd7bfdfaba108b', { isTemplate: true }))
                .toEqual([`The saved trigger's publishedVersion other differs from the requested ${PUBLISHED_ID}.`]);
        });
    });
});
