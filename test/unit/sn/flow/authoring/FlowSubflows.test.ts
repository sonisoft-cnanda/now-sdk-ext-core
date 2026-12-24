/**
 * Unit tests for subflows (NSE-120): input and output inserts, the subflow step insert, subflow
 * resolution, `{{subflow.<input>}}` pills in the same patch, and read-back helpers.
 *
 * NOT LIVE-VERIFIED. No subflow was created in the Phase 0 spike, so there is no wire
 * golden. The EDITOR_* constants below are the expected objects and mutation text of the editor's
 * mutation builders, recorded once, for the fixed manifest in this file (a subflow with a mandatory
 * string input `note`, a choice input `priority` with two choices and a string output `result`; a flow
 * step calling it). They were recorded with the same deterministic ids and pasted here. The callee's
 * `flowInputs` (EDITOR_STEP_SCHEMA) are fabricated: no subflow definition was read live.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
    SUBFLOW_IO_TYPES,
    assignSubflowStepOrders,
    buildSubflowInputInserts,
    buildSubflowOutputInserts,
    buildSubflowStepInputs,
    buildSubflowStepInsert,
    planSubflowStep,
    resolveSubflow,
    subflowIOType,
    subflowIOUiUniqueId,
    subflowInputSchema,
    subflowInputsForPills,
    subflowOutputDefinitions,
    subflowStepChangedInputs,
    validateSubflowInputSpecs,
    validateSubflowOutputSpecs,
    validateSubflowStepSpecs,
    verifySubflowIOReadback
} from '../../../../../src/sn/flow/authoring/FlowSubflows';
import {
    FlowDefinitionReadResult,
    FlowPatch,
    ResolvedSubflow,
    SubflowInputSpec,
    SubflowOutputSpec,
    SubflowStepSpec
} from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { buildFlowPatchDocument } from '../../../../../src/sn/flow/authoring/FlowPatchBuilder';
import { collectPillUses, planLabelCache } from '../../../../../src/sn/flow/authoring/FlowDataPills';
import { verifyStepReadback } from '../../../../../src/sn/flow/authoring/FlowReadback';
import { HTTPRequest } from '../../../../../src/comm/http/HTTPRequest';
import { IHttpResponse } from '../../../../../src/comm/http/IHttpResponse';
import { MockAuthenticationHandler } from '../../../__mocks__/servicenow-sdk-mocks';
import { AuthenticationHandlerFactory } from '../../../../../src/auth/AuthenticationHandlerFactory';
import { RequestHandlerFactory } from '../../../../../src/comm/http/RequestHandlerFactory';
import { ServiceNowInstance } from '../../../../../src/sn/ServiceNowInstance';
import { SessionManager } from '../../../../../src/comm/http/SessionManager';
import { policyRefusal } from '../../../../../src/policy/PolicyRefusal';

jest.mock('../../../../../src/auth/AuthenticationHandlerFactory');
jest.mock('../../../../../src/comm/http/RequestHandlerFactory');

// ---------------------------------------------------------------- editor goldens (recorded, see header)

const EDITOR_INPUT_INSERTS = [
    {
        "label": "Note",
        "name": "note",
        "type": "string",
        "type_label": "String",
        "order": 1,
        "mandatory": true,
        "readonly": false,
        "reference": "",
        "reference_display": "",
        "ref_qual": "",
        "table": "",
        "defaultValue": "",
        "attributes": "sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=11111111-1111-4111-8111-111111111111,"
    },
    {
        "label": "Priority",
        "name": "priority",
        "type": "choice",
        "type_label": "Choice",
        "order": 2,
        "mandatory": false,
        "readonly": false,
        "reference": "",
        "reference_display": "",
        "ref_qual": "",
        "table": "",
        "defaultValue": "low",
        "attributes": "sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=22222222-2222-4222-8222-222222222222,",
        "id": "22222222-2222-4222-8222-222222222222",
        "hint": "",
        "maxsize": 32,
        "choiceOption": "3",
        "columnName": "",
        "choices": [
            {
                "label": "low",
                "order": 1,
                "value": "low"
            },
            {
                "label": "High",
                "order": 2,
                "value": "high"
            }
        ],
        "defaultChoices": [
            {
                "label": "low",
                "order": 1,
                "value": "low"
            },
            {
                "label": "High",
                "order": 2,
                "value": "high"
            }
        ]
    }
];

const EDITOR_OUTPUT_INSERTS = [
    {
        "label": "Result",
        "name": "result",
        "type": "string",
        "type_label": "String",
        "order": 1,
        "readonly": false,
        "reference": "",
        "reference_display": "",
        "ref_qual": "",
        "choiceOption": "",
        "table": "",
        "defaultValue": "",
        "attributes": "sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=33333333-3333-4333-8333-333333333333,",
        "uiDisplayType": "string",
        "uiDisplayTypeLabel": "String",
        "value": ""
    }
];

const EDITOR_SUBFLOW_MUTATION = "mutation { global { snFlowDesigner { flow(flowPatch: {flowId: \"d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9\", inputs: {insert: [{label: \"Note\", name: \"note\", type: \"string\", type_label: \"String\", order: 1, mandatory: true, readonly: false, reference: \"\", reference_display: \"\", ref_qual: \"\", table: \"\", defaultValue: \"\", attributes: \"sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=11111111-1111-4111-8111-111111111111,\"}, {label: \"Priority\", name: \"priority\", type: \"choice\", type_label: \"Choice\", order: 2, mandatory: false, readonly: false, reference: \"\", reference_display: \"\", ref_qual: \"\", table: \"\", defaultValue: \"low\", attributes: \"sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=22222222-2222-4222-8222-222222222222,\", id: \"22222222-2222-4222-8222-222222222222\", hint: \"\", maxsize: 32, choiceOption: \"3\", columnName: \"\", choices: [{label: \"low\", order: 1, value: \"low\"}, {label: \"High\", order: 2, value: \"high\"}], defaultChoices: [{label: \"low\", order: 1, value: \"low\"}, {label: \"High\", order: 2, value: \"high\"}]}]}, outputs: {insert: [{label: \"Result\", name: \"result\", type: \"string\", type_label: \"String\", order: 1, readonly: false, reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", defaultValue: \"\", attributes: \"sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=33333333-3333-4333-8333-333333333333,\", uiDisplayType: \"string\", uiDisplayTypeLabel: \"String\", value: \"\"}]}}) { inputs { inserts { sysId uiUniqueIdentifier } } outputs { inserts { sysId uiUniqueIdentifier } } } } } }";

const EDITOR_STEP_SCHEMA = [
    {
        "id": "aa11aa11aa11aa11aa11aa11aa11aa11",
        "name": "note",
        "label": "Note",
        "type": "string",
        "type_label": "String",
        "order": 1,
        "mandatory": true,
        "readonly": false,
        "attributes": {
            "sourceUiUniqueId": "",
            "sourceType": "",
            "sourceId": "",
            "uiUniqueId": "11111111-1111-4111-8111-111111111111"
        },
        "defaultValue": "",
        "value": ""
    },
    {
        "id": "bb22bb22bb22bb22bb22bb22bb22bb22",
        "name": "priority",
        "label": "Priority",
        "type": "choice",
        "type_label": "Choice",
        "order": 2,
        "mandatory": false,
        "readonly": false,
        "choiceOption": "3",
        "maxsize": 32,
        "choices": [
            {
                "label": "low",
                "order": 1,
                "value": "low"
            },
            {
                "label": "High",
                "order": 2,
                "value": "high"
            }
        ],
        "attributes": {
            "uiUniqueId": "22222222-2222-4222-8222-222222222222"
        },
        "defaultValue": "low"
    }
];

const EDITOR_STEP_INSERT = {
    "subflowSysId": "c0ffee00c0ffee00c0ffee00c0ffee00",
    "flowSysId": "a96b7fd593d51b10aacd7bfdfaba1062",
    "generationSource": "",
    "type": "subflow",
    "order": "1",
    "parent": "",
    "uiUniqueIdentifier": "55555555-5555-4555-8555-555555555555",
    "parentUiId": "",
    "comment": "",
    "inputs": [
        {
            "id": "aa11aa11aa11aa11aa11aa11aa11aa11",
            "name": "note",
            "children": [],
            "displayField": "",
            "scriptActive": false,
            "parameter": {
                "id": "aa11aa11aa11aa11aa11aa11aa11aa11",
                "label": "Note",
                "name": "note",
                "type": "string",
                "type_label": "String",
                "order": 1,
                "mandatory": true,
                "readonly": false,
                "defaultValue": "",
                "attributes": "sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=11111111-1111-4111-8111-111111111111"
            },
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "{{Created_1.current.number}}"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "{{Created_1.current.number}}"
            }
        },
        {
            "id": "bb22bb22bb22bb22bb22bb22bb22bb22",
            "name": "priority",
            "children": [],
            "displayField": "",
            "scriptActive": false,
            "parameter": {
                "id": "bb22bb22bb22bb22bb22bb22bb22bb22",
                "label": "Priority",
                "name": "priority",
                "type": "choice",
                "type_label": "Choice",
                "order": 2,
                "mandatory": false,
                "readonly": false,
                "maxsize": 32,
                "choiceOption": "3",
                "defaultValue": "low",
                "attributes": "uiUniqueId=22222222-2222-4222-8222-222222222222",
                "choices": [
                    {
                        "label": "low",
                        "order": 1,
                        "value": "low"
                    },
                    {
                        "label": "High",
                        "order": 2,
                        "value": "high"
                    }
                ]
            },
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": ""
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": ""
            }
        }
    ],
    "waitForCompletion": {
        "name": "wait_for_completion",
        "value": "true"
    }
};

const EDITOR_STEP_MUTATION = "mutation { global { snFlowDesigner { flow(flowPatch: {flowId: \"a96b7fd593d51b10aacd7bfdfaba1062\", subflows: {insert: [{subflowSysId: \"c0ffee00c0ffee00c0ffee00c0ffee00\", flowSysId: \"a96b7fd593d51b10aacd7bfdfaba1062\", generationSource: \"\", type: \"subflow\", order: \"1\", parent: \"\", uiUniqueIdentifier: \"55555555-5555-4555-8555-555555555555\", parentUiId: \"\", comment: \"\", inputs: [{id: \"aa11aa11aa11aa11aa11aa11aa11aa11\", name: \"note\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"aa11aa11aa11aa11aa11aa11aa11aa11\", label: \"Note\", name: \"note\", type: \"string\", type_label: \"String\", order: 1, mandatory: true, readonly: false, defaultValue: \"\", attributes: \"sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=11111111-1111-4111-8111-111111111111\"}, value: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current.number}}\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current.number}}\"}}, {id: \"bb22bb22bb22bb22bb22bb22bb22bb22\", name: \"priority\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"bb22bb22bb22bb22bb22bb22bb22bb22\", label: \"Priority\", name: \"priority\", type: \"choice\", type_label: \"Choice\", order: 2, mandatory: false, readonly: false, maxsize: 32, choiceOption: \"3\", defaultValue: \"low\", attributes: \"uiUniqueId=22222222-2222-4222-8222-222222222222\", choices: [{label: \"low\", order: 1, value: \"low\"}, {label: \"High\", order: 2, value: \"high\"}]}, value: {schemaless: false, schemalessValue: \"\", value: \"\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"\"}}], waitForCompletion: {name: \"wait_for_completion\", value: \"true\"}}]}}) { subflows { inserts { sysId uiUniqueIdentifier } } } } } }";

// ---------------------------------------------------------------- fixture

const SUBFLOW_ID = 'd4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9';
const FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
const SNAPSHOT_ID = 'c0ffee00c0ffee00c0ffee00c0ffee00';
const STEP_UI_ID = '55555555-5555-4555-8555-555555555555';
const IDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];

const INPUT_SPECS: SubflowInputSpec[] = [
    { name: 'note', label: 'Note', type: 'string', mandatory: true },
    { name: 'priority', label: 'Priority', type: 'choice', choices: ['low', { label: 'High', value: 'high' }] }
];
const OUTPUT_SPECS: SubflowOutputSpec[] = [{ name: 'result', label: 'Result', type: 'string' }];

/** Hands out the given ids in order. */
function ids(...values: string[]): () => string {
    let index = 0;
    return () => values[index++];
}

const RESOLVED: ResolvedSubflow = {
    sysId: SUBFLOW_ID,
    subflowSysId: SNAPSHOT_ID,
    name: 'NSE golden subflow',
    scope: 'global',
    inputSchema: subflowInputSchema({ flowInputs: JSON_CLONE(EDITOR_STEP_SCHEMA) }),
    outputs: [{ name: 'result', label: 'Result', type: 'string' }],
    published: true
};

function JSON_CLONE<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------- tests

describe('FlowSubflows', () => {
    describe('golden: editor builders (not live)', () => {
        it('input_inserts_equal_editor', () => {
            const inserts = buildSubflowInputInserts(INPUT_SPECS, ids(IDS[0], IDS[1]));
            expect(JSON.stringify(inserts)).toBe(JSON.stringify(EDITOR_INPUT_INSERTS));
        });

        it('output_inserts_equal_editor', () => {
            const inserts = buildSubflowOutputInserts(OUTPUT_SPECS, ids(IDS[2]));
            expect(JSON.stringify(inserts)).toBe(JSON.stringify(EDITOR_OUTPUT_INSERTS));
        });

        it('subflow_creation_mutation_equals_editor', () => {
            const newId = ids(...IDS);
            const patch: FlowPatch = {
                flowId: SUBFLOW_ID,
                inputs: { insert: buildSubflowInputInserts(INPUT_SPECS, newId) },
                outputs: { insert: buildSubflowOutputInserts(OUTPUT_SPECS, newId) }
            };
            expect(buildFlowPatchDocument(patch)).toBe(EDITOR_SUBFLOW_MUTATION);
        });

        it('step_insert_equals_editor', () => {
            const insert = buildSubflowStepInsert({
                flowSysId: FLOW_ID,
                subflowSysId: RESOLVED.subflowSysId,
                order: 1,
                uiUniqueIdentifier: STEP_UI_ID,
                waitForCompletion: true,
                inputs: buildSubflowStepInputs(RESOLVED, { note: '{{Created_1.current.number}}' })
            });
            expect(JSON.stringify(insert)).toBe(JSON.stringify(EDITOR_STEP_INSERT));
        });

        it('step_mutation_equals_editor', () => {
            const plan = planSubflowStep({
                flowSysId: FLOW_ID,
                spec: { subflow: 'NSE golden subflow', inputs: { note: '{{Created_1.current.number}}' }, waitForCompletion: true },
                subflow: RESOLVED,
                order: assignSubflowStepOrders([{}], 0)[0].order,
                uiUniqueIdentifier: STEP_UI_ID
            });
            expect(buildFlowPatchDocument({ flowId: FLOW_ID, subflows: { insert: [plan.insert] } })).toBe(EDITOR_STEP_MUTATION);
        });
    });

    describe('input and output inserts', () => {
        it('input_insert_has_thirteen_keys_in_order', () => {
            const [insert] = buildSubflowInputInserts([{ name: 'ticket_number', label: 'Ticket number', mandatory: true }], ids(IDS[0]));
            expect(Object.keys(insert)).toEqual([
                'label', 'name', 'type', 'type_label', 'order', 'mandatory', 'readonly', 'reference', 'reference_display',
                'ref_qual', 'table', 'defaultValue', 'attributes'
            ]);
            expect(insert).toMatchObject({ type: 'string', type_label: 'String', order: 1, mandatory: true, readonly: false, defaultValue: '' });
        });

        it('attributes_string_carries_generated_id', () => {
            const inserts = buildSubflowInputInserts([{ name: 'a' }, { name: 'b' }], ids('id-a', 'id-b'));
            expect(inserts.map(insert => insert.attributes)).toEqual([
                'sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=id-a,',
                'sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=id-b,'
            ]);
            expect(subflowIOUiUniqueId(inserts[1])).toBe('id-b');
            expect(subflowIOUiUniqueId({ attributes: '' })).toBe('');
            const fresh = buildSubflowInputInserts([{ name: 'a' }, { name: 'b' }]);
            expect(subflowIOUiUniqueId(fresh[0])).toMatch(/^[0-9a-f-]{36}$/);
            expect(subflowIOUiUniqueId(fresh[0])).not.toBe(subflowIOUiUniqueId(fresh[1]));
        });

        it('choice_input_adds_choice_keys', () => {
            const [, choice] = buildSubflowInputInserts(INPUT_SPECS, ids(IDS[0], IDS[1]));
            expect(Object.keys(choice).slice(13)).toEqual(['id', 'hint', 'maxsize', 'choiceOption', 'columnName', 'choices', 'defaultChoices']);
            expect(choice).toMatchObject({ id: IDS[1], hint: '', maxsize: 32, choiceOption: '3', columnName: '' });
            expect(choice.defaultChoices).toEqual(choice.choices);
            const [custom] = buildSubflowInputInserts([{ name: 'p', type: 'choice', choices: ['x'], hint: 'pick', maxsize: 8 }], ids('u'));
            expect(custom).toMatchObject({ hint: 'pick', maxsize: 8 });
        });

        it('string_choices_expanded', () => {
            const [insert] = buildSubflowInputInserts([{ name: 'p', type: 'choice', choices: ['a', { value: 'b' }, { label: 'C', value: 'c', order: 7 }] }], ids('u'));
            expect(insert.choices).toEqual([
                { label: 'a', order: 1, value: 'a' },
                { label: 'b', order: 2, value: 'b' },
                { label: 'C', order: 7, value: 'c' }
            ]);
        });

        it('choice_default_is_first_value', () => {
            const [first] = buildSubflowInputInserts([{ name: 'p', type: 'choice', choices: ['low', 'high'] }], ids('u'));
            expect(first.defaultValue).toBe('low');
            const [explicit] = buildSubflowInputInserts([{ name: 'p', type: 'choice', choices: ['low', 'high'], defaultValue: 'high' }], ids('u'));
            expect(explicit.defaultValue).toBe('high');
        });

        it('output_insert_has_sixteen_keys', () => {
            const [insert] = buildSubflowOutputInserts([{ name: 'summary', label: 'Summary', defaultValue: 5 }], ids(IDS[2]));
            expect(Object.keys(insert)).toEqual([
                'label', 'name', 'type', 'type_label', 'order', 'readonly', 'reference', 'reference_display', 'ref_qual',
                'choiceOption', 'table', 'defaultValue', 'attributes', 'uiDisplayType', 'uiDisplayTypeLabel', 'value'
            ]);
            expect(insert).toMatchObject({ choiceOption: '', defaultValue: '5', value: '5', uiDisplayType: 'string', uiDisplayTypeLabel: 'String' });
        });

        it('unknown_type_passed_through_with_capitalized_label', () => {
            expect(subflowIOType(' Glide_Date_Time ')).toEqual({ type: 'glide_date_time', label: 'Glide_date_time' });
            expect(subflowIOType(undefined)).toEqual({ type: 'string', label: 'String' });
            expect(subflowIOType('BOOLEAN')).toEqual({ type: 'boolean', label: 'True/False' });
            expect(Object.keys(SUBFLOW_IO_TYPES)).toEqual(['string', 'integer', 'boolean', 'choice', 'reference']);
            const [output] = buildSubflowOutputInserts([{ name: 'when', type: 'glide_date_time' }], ids('u'));
            expect(output).toMatchObject({ type: 'glide_date_time', type_label: 'Glide_date_time', uiDisplayTypeLabel: 'Glide_date_time' });
        });

        it('order_label_and_reference_defaults', () => {
            const [, second] = buildSubflowInputInserts([{ name: 'a' }, { name: 'b', type: 'reference', reference: 'incident', order: 9 }], ids('1', '2'));
            expect(second).toMatchObject({ label: 'b', order: 9, type: 'reference', type_label: 'Reference', reference: 'incident' });
            expect(buildSubflowInputInserts([{ name: 'flag', type: 'boolean', defaultValue: false }], ids('1'))[0].defaultValue).toBe('false');
        });
    });

    describe('validation (our rules)', () => {
        it('duplicate_input_name_refused', () => {
            expect(() => buildSubflowInputInserts([{ name: 'a' }, { name: 'a' }])).toThrow('Subflow input 2 name "a" is used more than once.');
            expect(() => validateSubflowOutputSpecs([{ name: 'x' }, { name: 'x' }])).toThrow(/Subflow output 2 name "x" is used more than once/);
        });

        it('reference_input_without_table_refused', () => {
            expect(() => validateSubflowInputSpecs([{ name: 'rec', type: 'reference' }])).toThrow(/is a reference and needs reference/);
            expect(() => validateSubflowOutputSpecs([{ name: 'rec', type: 'Reference', reference: ' ' }])).toThrow(/needs reference/);
        });

        it('choice_input_without_choices_refused', () => {
            expect(() => validateSubflowInputSpecs([{ name: 'p', type: 'choice' }])).toThrow(/is a choice and needs at least one choice/);
            expect(() => validateSubflowInputSpecs([{ name: 'p', type: 'choice', choices: [] }])).toThrow(/at least one choice/);
            expect(() => validateSubflowInputSpecs([{ name: 'p', choices: ['a'] }])).toThrow(/type is not choice/);
            expect(() => validateSubflowInputSpecs([{ name: 'p', type: 'choice', choices: ['a', 'a'] }])).toThrow(/value "a" is used more than once/);
            expect(() => validateSubflowInputSpecs([{ name: 'p', type: 'choice', choices: [{ value: '' }] }])).toThrow(/non-empty string value/);
        });

        it('name_pattern_and_types_checked', () => {
            for (const name of ['', '1a', 'a-b', 'a b', 'ticket.number']) {
                expect(() => validateSubflowInputSpecs([{ name }])).toThrow(/Subflow input 1/);
            }
            expect(() => validateSubflowInputSpecs([{ name: '_ok9' }])).not.toThrow();
            const bad = [
                { name: 'a', order: 0 }, { name: 'a', mandatory: 'yes' }, { name: 'a', defaultValue: {} }, { name: 'a', maxsize: 1.5 },
                { name: 'a', label: 3 }, { name: 'a', unknown: true }
            ] as unknown as SubflowInputSpec[];
            for (const spec of bad) expect(() => validateSubflowInputSpecs([spec])).toThrow(/Subflow input 1/);
            expect(() => validateSubflowOutputSpecs([{ name: 'a', mandatory: true } as unknown as SubflowOutputSpec])).toThrow(/"mandatory" is not supported/);
            expect(() => validateSubflowInputSpecs(null as unknown as SubflowInputSpec[])).toThrow('Subflow inputs must be an array.');
            expect(() => validateSubflowInputSpecs([null as unknown as SubflowInputSpec])).toThrow('Subflow input 1 must be an object.');
        });
    });

    describe('subflow step', () => {
        const base = { flowSysId: FLOW_ID, subflowSysId: SNAPSHOT_ID, order: 3, uiUniqueIdentifier: STEP_UI_ID, inputs: [] };

        it('step_insert_omits_waitForCompletion_when_unset', () => {
            const insert = buildSubflowStepInsert(base);
            expect(Object.keys(insert)).toEqual([
                'subflowSysId', 'flowSysId', 'generationSource', 'type', 'order', 'parent', 'uiUniqueIdentifier', 'parentUiId', 'comment', 'inputs'
            ]);
            expect(insert).toMatchObject({ generationSource: '', type: 'subflow', order: '3', parent: '', parentUiId: '', comment: '' });
            expect('waitForCompletion' in insert).toBe(false);
        });

        it('step_insert_wait_value_is_string', () => {
            expect(buildSubflowStepInsert({ ...base, waitForCompletion: true }).waitForCompletion).toEqual({ name: 'wait_for_completion', value: 'true' });
            expect(buildSubflowStepInsert({ ...base, waitForCompletion: false }).waitForCompletion).toEqual({ name: 'wait_for_completion', value: 'false' });
        });

        it('parent_and_comment_carried', () => {
            const insert = buildSubflowStepInsert({ ...base, order: '12', parentUiId: 'block-ui', comment: 'note' });
            expect(insert).toMatchObject({ order: '12', parent: 'block-ui', parentUiId: 'block-ui', comment: 'note' });
        });

        it('step_insert_refuses_invalid_arguments', () => {
            expect(() => buildSubflowStepInsert({ ...base, flowSysId: 'x' })).toThrow(/Flow sys_id/);
            expect(() => buildSubflowStepInsert({ ...base, subflowSysId: SNAPSHOT_ID.toUpperCase() })).toThrow(/Subflow sys_id/);
            expect(() => buildSubflowStepInsert({ ...base, order: 0 })).toThrow(/order/);
            expect(() => buildSubflowStepInsert({ ...base, order: '2➛1' })).toThrow(/order/);
            expect(() => buildSubflowStepInsert({ ...base, uiUniqueIdentifier: ' ' })).toThrow(/uiUniqueIdentifier/);
            expect(() => buildSubflowStepInsert({ ...base, waitForCompletion: 'true' as unknown as boolean })).toThrow(/waitForCompletion/);
            expect(() => buildSubflowStepInsert({ ...base, inputs: null })).toThrow(/inputs/);
        });

        it('step_inputs_follow_action_input_rules', () => {
            expect(() => buildSubflowStepInputs(RESOLVED, { nope: 'x' })).toThrow('Unsupported input "nope" for action subflow NSE golden subflow');
            expect(() => buildSubflowStepInputs(RESOLVED, {})).toThrow('Missing required input "note"');
            const inputs = buildSubflowStepInputs(RESOLVED, { note: 7, priority: 'high' });
            expect(inputs.map(input => [input.name, input.value.value])).toEqual([['note', '7'], ['priority', 'high']]);
            const rewritten = buildSubflowStepInputs(RESOLVED, { note: '{{x}}' }, value => value.replace('x', 'y'));
            expect(rewritten[0].value.value).toBe('{{y}}');
        });

        it('default_order_after_actions_and_logic', () => {
            expect(assignSubflowStepOrders([{}, { order: 2 }, {}], 4).map(spec => spec.order)).toEqual([5, 2, 7]);
            expect(() => assignSubflowStepOrders([{}], -1)).toThrow();
        });

        it('step_specs_validated', () => {
            expect(() => validateSubflowStepSpecs([{ subflow: 'A' }, { subflow: 'B', order: 2 }])).not.toThrow();
            const bad = [
                { subflow: '' }, { subflow: 'A', order: 1.5 }, { subflow: 'A', inputs: [] }, { subflow: 'A', comment: 1 },
                { subflow: 'A', waitForCompletion: 'yes' }, { subflow: 'A', parentOrder: 0 }, { subflow: 'A', parentUiId: '' },
                { subflow: 'A', insert: true }, { subflowSysId: SUBFLOW_ID }
            ] as unknown as SubflowStepSpec[];
            for (const spec of bad) expect(() => validateSubflowStepSpecs([spec])).toThrow(/Subflow step 1/);
            expect(() => validateSubflowStepSpecs([{ subflow: 'A', order: 2 }, { subflow: 'B', order: 2 }])).toThrow(/order 2 is used by another/);
        });

        it('plan_gives_pill_source_and_supplied_inputs', () => {
            const plan = planSubflowStep({
                flowSysId: FLOW_ID,
                spec: { subflow: 'NSE golden subflow', order: 4, inputs: { note: 'x' }, parentUiId: 'block' },
                subflow: RESOLVED,
                newId: ids('step-ui')
            });
            expect(plan.insert).toMatchObject({ order: '4', uiUniqueIdentifier: 'step-ui', parentUiId: 'block' });
            expect(plan.suppliedInputs).toEqual(['note']);
            expect(plan.pillSource).toMatchObject({ kind: 'subflow', name: 'NSE golden subflow', order: '4', uiUniqueIdentifier: 'step-ui' });
            expect(plan.pillSource.outputs).toEqual(RESOLVED.outputs);
            const changed = subflowStepChangedInputs([plan]);
            expect([...changed.get('step-ui')]).toEqual(['note']);
        });
    });

    describe('subflow pills in the same patch', () => {
        it('subflow_input_pill_resolves_from_pending_inputs', async () => {
            const inserts = buildSubflowInputInserts([{ name: 'ticket_number', label: 'Ticket number', mandatory: true }], ids(IDS[0]));
            const uses = collectPillUses('Handled {{subflow.ticket_number}}', 'logic-ui', 'summary');
            const readColumn = jest.fn(async () => null);
            const plan = await planLabelCache(uses, [], readColumn, { subflowInputs: subflowInputsForPills(inserts) });
            expect(plan.insert).toEqual([{
                name: 'subflow.ticket_number',
                usedInstances: [{ uiUniqueIdentifier: 'logic-ui', inputName: 'summary' }],
                label: 'Input - Ticket number',
                type: 'string',
                base_type: 'string'
            }]);
        });

        it('pending_input_replaces_saved_one', () => {
            const inserts = buildSubflowInputInserts([{ name: 'a', label: 'New A' }], ids('u'));
            const fields = subflowInputsForPills(inserts, [{ name: 'a', label: 'Old A' }, { name: 'b', label: 'B', type: 'integer' }, { label: 'nameless' }]);
            expect(fields).toEqual([
                { name: 'b', label: 'B', type: 'integer', reference: '' },
                { name: 'a', label: 'New A', type: 'string', reference: '' }
            ]);
        });
    });

    describe('read-back', () => {
        function definition(extra: Partial<FlowDefinitionReadResult>, raw: Record<string, unknown> = {}): FlowDefinitionReadResult {
            return { success: true, definition: raw, inputs: [], outputs: [], subFlowInstances: [], ...extra };
        }

        it('io_names_found_in_inputs_or_flowInputs', () => {
            const read = definition({ inputs: [{ name: 'note' }] }, { flowOutputs: [{ name: 'result' }] });
            expect(verifySubflowIOReadback(read, [{ name: 'note' }], [{ name: 'result' }])).toEqual([]);
            expect(verifySubflowIOReadback(read, [{ name: 'priority' }], [{ name: 'other' }])).toEqual([
                'Subflow input "priority" was not saved.',
                'Subflow output "other" was not saved.'
            ]);
            expect(verifySubflowIOReadback({ success: false }, [{ name: 'note' }], [])).toHaveLength(1);
            expect(verifySubflowIOReadback({ success: false }, [], [])).toEqual([]);
        });

        it('step_readback_compares_only_supplied_inputs_and_ignores_parameter_id', () => {
            const insert = JSON_CLONE(EDITOR_STEP_INSERT) as unknown as Record<string, unknown>;
            const savedInputs = (JSON_CLONE(EDITOR_STEP_INSERT.inputs) as Array<Record<string, unknown>>).map(input => ({
                ...input,
                // the read side unwraps envelopes and the snapshot's parameter.id differs
                value: (input.value as { value: string }).value,
                parameter: { ...(input.parameter as Record<string, unknown>), id: 'ffffffffffffffffffffffffffffffff' }
            }));
            savedInputs[1].value = 'low'; // the instance defaulted the omitted optional input
            const read = definition({ subFlowInstances: [{ ...insert, id: 'f'.repeat(32), inputs: savedInputs }] });
            const changedInputs = subflowStepChangedInputs([{ insert: { uiUniqueIdentifier: STEP_UI_ID }, suppliedInputs: ['note'] }]);
            expect(verifyStepReadback(read, [insert], 'subflow', { changedInputs })).toEqual([]);
            expect(verifyStepReadback(read, [insert], 'subflow')).toEqual([`subflow ${STEP_UI_ID}: input priority is "low", requested "".`]);
        });
    });

    describe('schema helpers', () => {
        it('flowInputs_preferred_and_names_normalized', () => {
            expect(subflowInputSchema({ flowInputs: [{ id: 'i', name: 'a', defaultValue: 'd' }], inputs: [{ name: 'other' }] }))
                .toEqual([{ id: 'i', name: 'a', type: 'string', defaultValue: 'd' }]);
            expect(subflowInputSchema({ inputs: [{ name: 'b', type: 'integer' }, 'junk'] })).toEqual([{ name: 'b', type: 'integer' }]);
            expect(subflowInputSchema({})).toEqual([]);
            expect(subflowOutputDefinitions({ flowOutputs: [{ name: 'x' }], outputs: [{ name: 'y' }] })).toEqual([{ name: 'x' }]);
            expect(subflowOutputDefinitions({ outputs: [{ name: 'y' }] })).toEqual([{ name: 'y' }]);
        });
    });

    describe('resolveSubflow', () => {
        type Handler = (request: HTTPRequest) => Promise<IHttpResponse<unknown>>;
        class MockRequestHandler {
            get = jest.fn<Handler>();
            post = jest.fn<Handler>();
            put = jest.fn<Handler>();
            delete = jest.fn<Handler>();
        }
        let handler: MockRequestHandler;
        let instance: ServiceNowInstance;
        const APP_SCOPE = '0123456789abcdef0123456789abcdef';
        const reader = jest.fn<(sysId: string, scope: string) => Promise<FlowDefinitionReadResult>>();

        function reply(body: unknown, status = 200): IHttpResponse<unknown> {
            return { data: body, status, statusText: 'OK', headers: {}, config: {}, bodyObject: body } as IHttpResponse<unknown>;
        }

        /** A sys_hub_flow row as display_value=all returns it. */
        function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
            return {
                sys_id: { value: SUBFLOW_ID, display_value: SUBFLOW_ID },
                name: { value: 'NSE golden subflow', display_value: 'NSE golden subflow' },
                type: { value: 'subflow', display_value: 'Subflow' },
                status: { value: 'published', display_value: 'Published' },
                active: { value: 'true', display_value: 'true' },
                master_snapshot: { value: SNAPSHOT_ID, display_value: 'NSE golden subflow' },
                latest_snapshot: { value: SNAPSHOT_ID, display_value: 'NSE golden subflow' },
                sys_scope: { value: APP_SCOPE, display_value: 'My App' },
                ...overrides
            };
        }

        beforeEach(() => {
            jest.clearAllMocks();
            SessionManager.resetInstance();
            handler = new MockRequestHandler();
            jest.spyOn(AuthenticationHandlerFactory, 'createAuthHandler')
                .mockReturnValue(new MockAuthenticationHandler() as unknown as ReturnType<typeof AuthenticationHandlerFactory.createAuthHandler>);
            jest.spyOn(RequestHandlerFactory, 'createRequestHandler')
                .mockReturnValue(handler as unknown as ReturnType<typeof RequestHandlerFactory.createRequestHandler>);
            instance = {
                getAlias: jest.fn().mockReturnValue('test-instance'),
                getHost: jest.fn().mockReturnValue('<servicenow_instance_url>')
            } as unknown as ServiceNowInstance;
            reader.mockReset();
            reader.mockResolvedValue({
                success: true,
                definition: { id: SUBFLOW_ID, flowInputs: JSON_CLONE(EDITOR_STEP_SCHEMA), flowOutputs: [{ name: 'result', label: 'Result', type: 'string' }] }
            });
        });

        it('resolve_by_name_adds_type_filter', async () => {
            handler.get.mockResolvedValue(reply({ result: [row()] }));
            await resolveSubflow(instance, ' NSE golden subflow ', 'global', reader);
            const request = handler.get.mock.calls[0][0];
            expect(request.path).toBe('/api/now/table/sys_hub_flow');
            expect(request.sensitive).toBe(true);
            expect(request.query).toEqual({
                sysparm_query: 'name=NSE golden subflow^type=subflow',
                sysparm_limit: '2',
                sysparm_display_value: 'all',
                sysparm_fields: 'sys_id,name,type,status,active,master_snapshot,latest_snapshot,sys_scope,scope',
                sysparm_exclude_reference_link: 'true'
            });
        });

        it('resolve_by_sys_id_has_no_type_filter', async () => {
            handler.get.mockResolvedValue(reply({ result: [row()] }));
            await resolveSubflow(instance, SUBFLOW_ID.toUpperCase(), 'global', reader);
            expect(handler.get.mock.calls[0][0].query).toMatchObject({ sysparm_query: `sys_id=${SUBFLOW_ID}` });
        });

        it('resolve_non_subflow_refused', async () => {
            handler.get.mockResolvedValue(reply({ result: [row({ type: { value: 'flow', display_value: 'Flow' } })] }));
            await expect(resolveSubflow(instance, SUBFLOW_ID, 'global', reader)).rejects.toThrow(`Record "${SUBFLOW_ID}" is a flow, not a subflow.`);
            expect(reader).not.toHaveBeenCalled();
        });

        it('resolve_two_rows_refused', async () => {
            handler.get.mockResolvedValue(reply({ result: [row(), row()] }));
            await expect(resolveSubflow(instance, 'NSE golden subflow', 'global', reader)).rejects.toThrow(/matched multiple records; specify its exact sys_id/);
        });

        it('resolve_zero_rows_refused', async () => {
            handler.get.mockResolvedValue(reply({ result: [] }));
            await expect(resolveSubflow(instance, 'Missing', 'global', reader)).rejects.toThrow('Subflow "Missing" was not found.');
        });

        it('uses_master_snapshot_when_set', async () => {
            handler.get.mockResolvedValue(reply({ result: [row()] }));
            const resolved = await resolveSubflow(instance, 'NSE golden subflow', 'global', reader);
            expect(resolved).toEqual({
                sysId: SUBFLOW_ID,
                subflowSysId: SNAPSHOT_ID,
                name: 'NSE golden subflow',
                scope: APP_SCOPE,
                inputSchema: subflowInputSchema({ flowInputs: EDITOR_STEP_SCHEMA }),
                outputs: [{ name: 'result', label: 'Result', type: 'string' }],
                published: true
            });
        });

        it('falls_back_to_sys_id', async () => {
            handler.get.mockResolvedValue(reply({ result: [row({ master_snapshot: { value: '', display_value: '' } })] }));
            const resolved = await resolveSubflow(instance, 'NSE golden subflow', 'global', reader);
            expect(resolved).toMatchObject({ subflowSysId: SUBFLOW_ID, published: false });
        });

        it('reads_callee_with_its_own_scope', async () => {
            handler.get.mockResolvedValue(reply({ result: [row()] }));
            await resolveSubflow(instance, 'NSE golden subflow', 'global', reader);
            expect(reader).toHaveBeenCalledWith(SUBFLOW_ID, APP_SCOPE);

            handler.get.mockResolvedValue(reply({ result: [row({ sys_scope: '', scope: { value: 'global', display_value: 'Global' } })] }));
            await resolveSubflow(instance, 'NSE golden subflow', APP_SCOPE, reader);
            expect(reader).toHaveBeenLastCalledWith(SUBFLOW_ID, 'global');

            handler.get.mockResolvedValue(reply({ result: [row({ sys_scope: '' })] }));
            await resolveSubflow(instance, 'NSE golden subflow', APP_SCOPE, reader);
            expect(reader).toHaveBeenLastCalledWith(SUBFLOW_ID, APP_SCOPE);
        });

        it('refuses_metacharacters', async () => {
            for (const name of ['a^b', 'a=b', 'a<b', 'a>b', 'a~b', 'a!b', 'a,b', 'a*', 'a\\b', 'a\nb', '', '  ']) {
                await expect(resolveSubflow(instance, name, 'global', reader)).rejects.toThrow(/Refusing to look up a subflow/);
            }
            await expect(resolveSubflow(instance, 'ok', 'Global', reader)).rejects.toThrow(/Caller scope/);
            expect(handler.get).not.toHaveBeenCalled();
        });

        it('failed_definition_read_refused', async () => {
            handler.get.mockResolvedValue(reply({ result: [row()] }));
            reader.mockResolvedValue({ success: false, errorMessage: 'boom' });
            await expect(resolveSubflow(instance, 'NSE golden subflow', 'global', reader)).rejects.toThrow(/definition of subflow .* failed: boom/);
        });

        it('request_failure_reported_and_refusal_rethrown', async () => {
            handler.get.mockRejectedValue(new Error('Error during request. Status: 403 Body: {"error":{"message":"x"}}'));
            await expect(resolveSubflow(instance, 'NSE golden subflow', 'global', reader)).rejects.toThrow(/Reading subflow NSE golden subflow failed/);
            const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'deny' });
            handler.get.mockRejectedValue(refusal);
            await expect(resolveSubflow(instance, 'NSE golden subflow', 'global', reader)).rejects.toBe(refusal);
        });
    });
});
