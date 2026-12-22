/**
 * Unit tests for the flow read-back helpers (NSE-115). The definition fixture is wire.jsonl entry 32
 * (dev528548), read right after the creation patch of entry 27 whose action inserts are below.
 */

import { describe, it, expect } from '@jest/globals';
import {
    inputRawValue,
    leadingStepOrder,
    newUiUniqueIdentifier,
    verifyInsertedIdentities,
    verifyStepReadback
} from '../../../../../src/sn/flow/authoring/FlowReadback';
import { FlowActionInsert, FlowDefinitionReadResult, FlowPatchResult } from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { emptyInsertedIdentities } from '../../../../../src/sn/flow/authoring/FlowPatchBuilder';

/* eslint-disable max-len */

/** wire.jsonl entry 32: GET /api/now/processflow/flow/<id>?sysparm_transaction_scope=global after the creation patch; trimmed to the fields read here, shape kept. */
const WIRE_32_READ = {
    "result": {
        "data": {
            "id": "a96b7fd593d51b10aacd7bfdfaba1062",
            "name": "nexspike-flow-20261221041230 A",
            "triggerInstances": [
                {
                    "id": "4b6bbfd593d51b10aacd7bfdfaba108b",
                    "flowSysId": "a96b7fd593d51b10aacd7bfdfaba1062",
                    "name": "Created",
                    "type": "record_create",
                    "triggerDefinitionId": "798916a0c31322002841b63b12d3ae7c",
                    "triggerType": "Record",
                    "metadata": {
                        "query_parse": {
                            "predicates": [
                                {
                                    "compound_type": "or",
                                    "subpredicates": [
                                        {
                                            "compound_type": "and",
                                            "subpredicates": [
                                                {
                                                    "compound_type": "and",
                                                    "subpredicates": [
                                                        {
                                                            "field_type": "string",
                                                            "or_query": false,
                                                            "operator": "STARTSWITH",
                                                            "column_type": "element",
                                                            "display_value": "",
                                                            "field_label": "Short description",
                                                            "term": "short_descriptionSTARTSWITHnexspike-flow-20261221041230",
                                                            "new_query": false,
                                                            "is_pre_evaluated": false,
                                                            "rlqc_query": false,
                                                            "goto_query": false,
                                                            "operator_label": "starts with",
                                                            "term_label": "Short description starts with nexspike-flow-20261221041230",
                                                            "value": "nexspike-flow-20261221041230",
                                                            "field": "short_description",
                                                            "type": "comparison"
                                                        }
                                                    ],
                                                    "type": "compound"
                                                }
                                            ],
                                            "type": "compound"
                                        }
                                    ],
                                    "type": "compound"
                                }
                            ],
                            "has_rlq_conditions": false,
                            "order_by": [],
                            "group_by": []
                        }
                    }
                }
            ],
            "actionInstances": [
                {
                    "id": "0b6bbfd593d51b10aacd7bfdfaba108f",
                    "flowSysId": "a96b7fd593d51b10aacd7bfdfaba1062",
                    "order": "1",
                    "uiUniqueIdentifier": "4285e9f2-538b-4bf2-8f0a-f1e411ec691a",
                    "parent": "",
                    "actionTypeSysId": "0e0ae8c2531003003bf1d9109ec587c8",
                    "name": "Log",
                    "type": "action",
                    "inputs": [
                        {
                            "id": "8f4aa006531003003bf1d9109ec587aa",
                            "name": "log_level",
                            "value": "info",
                            "displayValue": "Info",
                            "children": [],
                            "parameter": {
                                "id": "8f4aa006531003003bf1d9109ec587aa",
                                "label": "Level",
                                "name": "log_level",
                                "type": "choice",
                                "type_label": "Choice",
                                "hint": "",
                                "help": "",
                                "order": 0,
                                "extended": false,
                                "mandatory": true,
                                "readonly": false,
                                "maxsize": 40,
                                "children": [],
                                "data_structure": "",
                                "reference": "",
                                "reference_display": "",
                                "ref_qual": "",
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
                                "choiceOption": "3",
                                "table": "",
                                "columnName": "",
                                "defaultValue": "info",
                                "defaultDisplayValue": "Info",
                                "use_dependent": false,
                                "dependent_on": "",
                                "show_ref_finder": false,
                                "local": false,
                                "attributes": {
                                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper"
                                },
                                "sys_class_name": ""
                            },
                            "displayField": "",
                            "scriptActive": false
                        },
                        {
                            "id": "c34aa006531003003bf1d9109ec587c4",
                            "name": "log_message",
                            "value": "nexspike-flow-20261221041230 saw {{Created_1.current.number}}",
                            "displayValue": "nexspike-flow-20261221041230 saw {{Created_1.current.number}}",
                            "children": [],
                            "parameter": {
                                "id": "c34aa006531003003bf1d9109ec587c4",
                                "label": "Message",
                                "name": "log_message",
                                "type": "string",
                                "type_label": "String",
                                "hint": "",
                                "help": "",
                                "order": 1,
                                "extended": false,
                                "mandatory": true,
                                "readonly": false,
                                "maxsize": 255,
                                "children": [],
                                "data_structure": "",
                                "reference": "",
                                "reference_display": "",
                                "ref_qual": "",
                                "choiceOption": "",
                                "table": "",
                                "columnName": "",
                                "defaultValue": "",
                                "use_dependent": false,
                                "dependent_on": "",
                                "show_ref_finder": false,
                                "local": false,
                                "attributes": {
                                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper"
                                },
                                "sys_class_name": ""
                            },
                            "displayField": "",
                            "scriptActive": false
                        }
                    ]
                },
                {
                    "id": "8f6bbfd593d51b10aacd7bfdfaba1090",
                    "flowSysId": "a96b7fd593d51b10aacd7bfdfaba1062",
                    "order": "2",
                    "uiUniqueIdentifier": "c9caa899-afae-4a0b-8aa8-fc2a26fdb551",
                    "parent": "",
                    "actionTypeSysId": "baf174c8c3c232002841b63b12d3aee4",
                    "name": "Update Record",
                    "type": "action",
                    "inputs": [
                        {
                            "id": "e3d270ccc3c632002841b63b12d3ae98",
                            "name": "record",
                            "value": "{{Created_1.current}}",
                            "displayValue": "",
                            "children": [],
                            "parameter": {
                                "id": "e3d270ccc3c632002841b63b12d3ae98",
                                "label": "Record",
                                "name": "record",
                                "type": "document_id",
                                "type_label": "Document ID",
                                "hint": "",
                                "help": "",
                                "order": 10,
                                "extended": false,
                                "mandatory": true,
                                "readonly": false,
                                "maxsize": 40,
                                "children": [],
                                "data_structure": "",
                                "reference": "",
                                "reference_display": "",
                                "ref_qual": "",
                                "choiceOption": "",
                                "table": "",
                                "columnName": "",
                                "defaultValue": "",
                                "use_dependent": true,
                                "dependent_on": "table_name",
                                "show_ref_finder": false,
                                "local": false,
                                "attributes": {
                                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper"
                                },
                                "sys_class_name": ""
                            },
                            "displayField": "",
                            "scriptActive": false
                        },
                        {
                            "id": "e7d270ccc3c632002841b63b12d3ae8b",
                            "name": "values",
                            "value": "description=flow ran nexspike-flow-20261221041230",
                            "displayValue": "description=flow ran nexspike-flow-20261221041230",
                            "children": [],
                            "parameter": {
                                "id": "e7d270ccc3c632002841b63b12d3ae8b",
                                "label": "Fields",
                                "name": "values",
                                "type": "template_value",
                                "type_label": "Template Value",
                                "hint": "",
                                "help": "",
                                "order": 100,
                                "extended": false,
                                "mandatory": true,
                                "readonly": false,
                                "maxsize": 16000000,
                                "children": [],
                                "data_structure": "",
                                "reference": "",
                                "reference_display": "",
                                "ref_qual": "",
                                "choiceOption": "",
                                "table": "",
                                "columnName": "",
                                "defaultValue": "",
                                "use_dependent": true,
                                "dependent_on": "inputs.table_name",
                                "show_ref_finder": false,
                                "local": false,
                                "attributes": {
                                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper"
                                },
                                "sys_class_name": ""
                            },
                            "displayField": "",
                            "scriptActive": false
                        },
                        {
                            "id": "1fd27c8cc3c632002841b63b12d3aeb9",
                            "name": "table_name",
                            "value": "incident",
                            "displayValue": "incident",
                            "children": [],
                            "parameter": {
                                "id": "1fd27c8cc3c632002841b63b12d3aeb9",
                                "label": "Table",
                                "name": "table_name",
                                "type": "table_name",
                                "type_label": "Table Name",
                                "hint": "",
                                "help": "",
                                "order": 50,
                                "extended": false,
                                "mandatory": true,
                                "readonly": false,
                                "maxsize": 80,
                                "children": [],
                                "data_structure": "",
                                "reference": "",
                                "reference_display": "",
                                "ref_qual": "",
                                "choiceOption": "",
                                "table": "",
                                "columnName": "",
                                "defaultValue": "",
                                "use_dependent": false,
                                "dependent_on": "",
                                "show_ref_finder": false,
                                "local": false,
                                "attributes": {
                                    "element_mapping_provider": "com.glide.flow_design.action.data.FlowDesignVariableMapper",
                                    "is_scriptable": "false"
                                },
                                "sys_class_name": ""
                            },
                            "displayField": "",
                            "scriptActive": false
                        }
                    ]
                }
            ],
            "flowLogicInstances": [],
            "subFlowInstances": [],
            "scope": "global",
            "status": "draft",
            "label_cache": [
                {
                    "name": "Created_1.current",
                    "label": "Trigger - Created➛Current",
                    "type": "document_id",
                    "base_type": "document_id",
                    "usedInstances": {
                        "c9caa899-afae-4a0b-8aa8-fc2a26fdb551": [
                            "record"
                        ]
                    }
                },
                {
                    "name": "Created_1.current.number",
                    "label": "Trigger - Created➛Current➛Number",
                    "type": "string",
                    "base_type": "string",
                    "usedInstances": {
                        "4285e9f2-538b-4bf2-8f0a-f1e411ec691a": [
                            "log_message"
                        ]
                    }
                }
            ],
            "inputs": [
                {
                    "id": "736bffd593d51b10aacd7bfdfaba104a",
                    "label": "Record",
                    "name": "current",
                    "type": "document_id"
                }
            ],
            "outputs": [],
            "type": "flow",
            "stages": {},
            "flowVariables": [],
            "labelCacheAsJsonString": "[{\"name\":\"Created_1.current\",\"label\":\"Trigger - Created➛Current\",\"type\":\"document_id\",\"base_type\":\"document_id\",\"usedInstances\":{\"c9caa899-afae-4a0b-8aa8-fc2a26fdb551\":[\"record\"]}},{\"name\":\"Created_1.current.number\",\"label\":\"Trigger - Created➛Current➛Number\",\"type\":\"string\",\"base_type\":\"string\",\"usedInstances\":{\"4285e9f2-538b-4bf2-8f0a-f1e411ec691a\":[\"log_message\"]}}]"
        },
        "errorMessage": "",
        "errorCode": 0,
        "integrationsPluginActive": false
    }
};

/** The two action inserts sent in wire.jsonl entry 27 (the patch whose result wire entry 32 reads back). */
const WIRE_27_ACTIONS: FlowActionInsert[] = [
    {
        "actionTypeSysId": "0e0ae8c2531003003bf1d9109ec587c8",
        "flowSysId": "a96b7fd593d51b10aacd7bfdfaba1062",
        "generationSource": "",
        "type": "action",
        "order": "1",
        "parent": "",
        "uiUniqueIdentifier": "4285e9f2-538b-4bf2-8f0a-f1e411ec691a",
        "parentUiId": "",
        "metadata": "{}",
        "inputs": [
            {
                "id": "8f4aa006531003003bf1d9109ec587aa",
                "name": "log_level",
                "children": [],
                "displayField": "",
                "scriptActive": false,
                "parameter": {
                    "id": "8f4aa006531003003bf1d9109ec587aa",
                    "label": "Level",
                    "name": "log_level",
                    "type": "choice",
                    "type_label": "Choice",
                    "hint": "",
                    "order": 0,
                    "extended": false,
                    "mandatory": true,
                    "readonly": false,
                    "maxsize": 40,
                    "children": [],
                    "data_structure": "",
                    "reference": "",
                    "reference_display": "",
                    "ref_qual": "",
                    "choiceOption": "3",
                    "table": "",
                    "columnName": "",
                    "defaultValue": "info",
                    "defaultDisplayValue": "Info",
                    "use_dependent": false,
                    "dependent_on": "",
                    "show_ref_finder": false,
                    "local": false,
                    "attributes": "element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper",
                    "sys_class_name": "",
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
                    "uiDisplayType": null,
                    "uiDisplayTypeLabel": null,
                    "placeholder": null,
                    "comments": null,
                    "internal_link": null,
                    "dynamic": null,
                    "searchField": null
                },
                "value": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "info"
                },
                "displayValue": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "info"
                }
            },
            {
                "id": "c34aa006531003003bf1d9109ec587c4",
                "name": "log_message",
                "children": [],
                "displayField": "",
                "scriptActive": false,
                "parameter": {
                    "id": "c34aa006531003003bf1d9109ec587c4",
                    "label": "Message",
                    "name": "log_message",
                    "type": "string",
                    "type_label": "String",
                    "hint": "",
                    "order": 1,
                    "extended": false,
                    "mandatory": true,
                    "readonly": false,
                    "maxsize": 255,
                    "children": [],
                    "data_structure": "",
                    "reference": "",
                    "reference_display": "",
                    "ref_qual": "",
                    "choiceOption": "",
                    "table": "",
                    "columnName": "",
                    "defaultValue": "",
                    "defaultDisplayValue": null,
                    "use_dependent": false,
                    "dependent_on": "",
                    "show_ref_finder": false,
                    "local": false,
                    "attributes": "element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper",
                    "sys_class_name": "",
                    "uiDisplayType": null,
                    "uiDisplayTypeLabel": null,
                    "placeholder": null,
                    "comments": null,
                    "internal_link": null,
                    "dynamic": null,
                    "searchField": null
                },
                "value": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "nexspike-flow-20261221041230 saw {{Created_1.current.number}}"
                },
                "displayValue": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "nexspike-flow-20261221041230 saw {{Created_1.current.number}}"
                }
            }
        ]
    },
    {
        "actionTypeSysId": "baf174c8c3c232002841b63b12d3aee4",
        "flowSysId": "a96b7fd593d51b10aacd7bfdfaba1062",
        "generationSource": "",
        "type": "action",
        "order": "2",
        "parent": "",
        "uiUniqueIdentifier": "c9caa899-afae-4a0b-8aa8-fc2a26fdb551",
        "parentUiId": "",
        "metadata": "{}",
        "inputs": [
            {
                "id": "e3d270ccc3c632002841b63b12d3ae98",
                "name": "record",
                "children": [],
                "displayField": "",
                "scriptActive": false,
                "parameter": {
                    "id": "e3d270ccc3c632002841b63b12d3ae98",
                    "label": "Record",
                    "name": "record",
                    "type": "document_id",
                    "type_label": "Document ID",
                    "hint": "",
                    "order": 10,
                    "extended": false,
                    "mandatory": true,
                    "readonly": false,
                    "maxsize": 40,
                    "children": [],
                    "data_structure": "",
                    "reference": "",
                    "reference_display": "",
                    "ref_qual": "",
                    "choiceOption": "",
                    "table": "",
                    "columnName": "",
                    "defaultValue": "",
                    "defaultDisplayValue": null,
                    "use_dependent": true,
                    "dependent_on": "table_name",
                    "show_ref_finder": false,
                    "local": false,
                    "attributes": "element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper",
                    "sys_class_name": "",
                    "uiDisplayType": null,
                    "uiDisplayTypeLabel": null,
                    "placeholder": null,
                    "comments": null,
                    "internal_link": null,
                    "dynamic": null,
                    "searchField": null
                },
                "value": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "{{Created_1.current}}"
                },
                "displayValue": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "{{Created_1.current}}"
                }
            },
            {
                "id": "1fd27c8cc3c632002841b63b12d3aeb9",
                "name": "table_name",
                "children": [],
                "displayField": "",
                "scriptActive": false,
                "parameter": {
                    "id": "1fd27c8cc3c632002841b63b12d3aeb9",
                    "label": "Table",
                    "name": "table_name",
                    "type": "table_name",
                    "type_label": "Table Name",
                    "hint": "",
                    "order": 50,
                    "extended": false,
                    "mandatory": true,
                    "readonly": false,
                    "maxsize": 80,
                    "children": [],
                    "data_structure": "",
                    "reference": "",
                    "reference_display": "",
                    "ref_qual": "",
                    "choiceOption": "",
                    "table": "",
                    "columnName": "",
                    "defaultValue": "",
                    "defaultDisplayValue": null,
                    "use_dependent": false,
                    "dependent_on": "",
                    "show_ref_finder": false,
                    "local": false,
                    "attributes": "element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper,is_scriptable=false",
                    "sys_class_name": "",
                    "uiDisplayType": null,
                    "uiDisplayTypeLabel": null,
                    "placeholder": null,
                    "comments": null,
                    "internal_link": null,
                    "dynamic": null,
                    "searchField": null
                },
                "value": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "incident"
                },
                "displayValue": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "incident"
                }
            },
            {
                "id": "e7d270ccc3c632002841b63b12d3ae8b",
                "name": "values",
                "children": [],
                "displayField": "",
                "scriptActive": false,
                "parameter": {
                    "id": "e7d270ccc3c632002841b63b12d3ae8b",
                    "label": "Fields",
                    "name": "values",
                    "type": "template_value",
                    "type_label": "Template Value",
                    "hint": "",
                    "order": 100,
                    "extended": false,
                    "mandatory": true,
                    "readonly": false,
                    "maxsize": 16000000,
                    "children": [],
                    "data_structure": "",
                    "reference": "",
                    "reference_display": "",
                    "ref_qual": "",
                    "choiceOption": "",
                    "table": "",
                    "columnName": "",
                    "defaultValue": "",
                    "defaultDisplayValue": null,
                    "use_dependent": true,
                    "dependent_on": "inputs.table_name",
                    "show_ref_finder": false,
                    "local": false,
                    "attributes": "element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper",
                    "sys_class_name": "",
                    "uiDisplayType": null,
                    "uiDisplayTypeLabel": null,
                    "placeholder": null,
                    "comments": null,
                    "internal_link": null,
                    "dynamic": null,
                    "searchField": null
                },
                "value": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "description=flow ran nexspike-flow-20261221041230"
                },
                "displayValue": {
                    "schemaless": false,
                    "schemalessValue": "",
                    "value": "description=flow ran nexspike-flow-20261221041230"
                }
            }
        ]
    }
];

type Row = Record<string, unknown>;

function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

/** The normalized read result for a definition, as readFlowDefinition returns it. */
function readResult(data: Row): FlowDefinitionReadResult {
    const list = (key: string): Row[] => (Array.isArray(data[key]) ? (data[key] as Row[]) : []);
    return {
        success: true, definition: data,
        triggerInstances: list('triggerInstances'), actionInstances: list('actionInstances'),
        flowLogicInstances: list('flowLogicInstances'), subFlowInstances: list('subFlowInstances'),
        flowVariables: list('flowVariables'), inputs: list('inputs'), outputs: list('outputs'), stages: []
    };
}

const WIRE_DATA = WIRE_32_READ.result.data as unknown as Row;

/** wire.jsonl entry 27 acknowledgement, as applyFlowPatch reports it. */
const WIRE_27_RESULT: FlowPatchResult = {
    success: true,
    outcome: 'saved',
    inserted: {
        ...emptyInsertedIdentities(),
        triggerInstances: [{ sysId: '4b6bbfd593d51b10aacd7bfdfaba108b' }],
        actions: [
            { sysId: '0b6bbfd593d51b10aacd7bfdfaba108f', uiUniqueIdentifier: '4285e9f2-538b-4bf2-8f0a-f1e411ec691a' },
            { sysId: '8f6bbfd593d51b10aacd7bfdfaba1090', uiUniqueIdentifier: 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551' }
        ]
    }
};

const LOG_UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';

function savedActions(data: Row): Row[] {
    return data['actionInstances'] as Row[];
}

describe('FlowReadback', () => {
    describe('real traffic', () => {
        it('wire_27_inserts_verify_against_wire_32_read_back', () => {
            const definition = readResult(WIRE_DATA);
            expect(verifyInsertedIdentities(WIRE_27_RESULT, definition, WIRE_27_ACTIONS, 'action')).toEqual([]);
            expect(verifyStepReadback(definition, WIRE_27_ACTIONS as unknown as Row[], 'action')).toEqual([]);
        });
    });

    describe('inputRawValue', () => {
        it('raw_value_prefers_envelope_value', () => {
            expect(inputRawValue({ value: { schemaless: false, schemalessValue: '', value: 'info' }, displayValue: 'Info' })).toBe('info');
            expect(inputRawValue({ value: 'info', displayValue: 'Info' })).toBe('info');
            expect(inputRawValue({ displayValue: { value: 'shown' } })).toBe('shown');
            expect(inputRawValue({ displayValue: 'shown' })).toBe('shown');
            expect(inputRawValue({ name: 'x' })).toBeNull();
            expect(inputRawValue(null)).toBeNull();
        });
    });

    describe('verifyInsertedIdentities', () => {
        it('identity_mismatch_reported', () => {
            const data = clone(WIRE_DATA);
            savedActions(data)[0]['id'] = 'ffffffffffffffffffffffffffffffff';
            const problems = verifyInsertedIdentities(WIRE_27_RESULT, readResult(data), WIRE_27_ACTIONS, 'action');
            expect(problems).toEqual([expect.stringContaining(`action ${LOG_UI}: saved id ffffffffffffffffffffffffffffffff differs from the acknowledged sysId 0b6bbfd593d51b10aacd7bfdfaba108f`)]);
        });

        it('step_missing_reported', () => {
            const data = clone(WIRE_DATA);
            data['actionInstances'] = savedActions(data).slice(1);
            expect(verifyInsertedIdentities(WIRE_27_RESULT, readResult(data), WIRE_27_ACTIONS, 'action'))
                .toEqual([`action ${LOG_UI}: saved 0 times in the definition, expected once.`]);
        });

        it('duplicate_step_reported', () => {
            const data = clone(WIRE_DATA);
            data['actionInstances'] = [...savedActions(data), clone(savedActions(data)[0])];
            expect(verifyInsertedIdentities(WIRE_27_RESULT, readResult(data), WIRE_27_ACTIONS, 'action'))
                .toEqual([`action ${LOG_UI}: saved 2 times in the definition, expected once.`]);
        });

        it('unacknowledged_insert_reported', () => {
            const result: FlowPatchResult = { ...WIRE_27_RESULT, inserted: { ...WIRE_27_RESULT.inserted, actions: WIRE_27_RESULT.inserted.actions.slice(1) } };
            expect(verifyInsertedIdentities(result, readResult(WIRE_DATA), WIRE_27_ACTIONS, 'action'))
                .toEqual([`action ${LOG_UI}: acknowledged 0 times by the patch, expected once.`]);
        });

        it('failed_read_reported', () => {
            expect(verifyInsertedIdentities(WIRE_27_RESULT, { success: false, errorMessage: 'x' }, WIRE_27_ACTIONS, 'action'))
                .toEqual([expect.stringContaining('not read back')]);
        });
    });

    describe('verifyStepReadback', () => {
        it('different_order_and_parent_reported', () => {
            const data = clone(WIRE_DATA);
            savedActions(data)[0]['order'] = '2➛1';
            savedActions(data)[0]['parent'] = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
            const problems = verifyStepReadback(readResult(data), [WIRE_27_ACTIONS[0]] as unknown as Row[], 'action');
            expect(problems).toEqual([
                `action ${LOG_UI}: order is "2➛1", requested "1".`,
                `action ${LOG_UI}: parent is "5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", requested "".`,
                `action ${LOG_UI}: parentUiId is "5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", requested "".`
            ]);
        });

        it('different_action_type_reported', () => {
            const data = clone(WIRE_DATA);
            savedActions(data)[0]['actionTypeSysId'] = 'baf174c8c3c232002841b63b12d3aee4';
            expect(verifyStepReadback(readResult(data), [WIRE_27_ACTIONS[0]] as unknown as Row[], 'action'))
                .toEqual([expect.stringContaining('actionTypeSysId is "baf174c8c3c232002841b63b12d3aee4"')]);
        });

        it('different_input_value_reported', () => {
            const data = clone(WIRE_DATA);
            ((savedActions(data)[0]['inputs'] as Row[])[1])['value'] = 'something else';
            expect(verifyStepReadback(readResult(data), [WIRE_27_ACTIONS[0]] as unknown as Row[], 'action'))
                .toEqual([`action ${LOG_UI}: input log_message is "something else", requested "nexspike-flow-20261221041230 saw {{Created_1.current.number}}".`]);
        });

        it('missing_and_duplicate_step_reported', () => {
            const data = clone(WIRE_DATA);
            data['actionInstances'] = [clone(savedActions(data)[0]), clone(savedActions(data)[0])];
            expect(verifyStepReadback(readResult(data), WIRE_27_ACTIONS as unknown as Row[], 'action')).toEqual([
                `action ${LOG_UI}: saved 2 times in the definition, expected once.`,
                'action c9caa899-afae-4a0b-8aa8-fc2a26fdb551: saved 0 times in the definition, expected once.'
            ]);
        });

        it('attributes_compared_as_sorted_set', () => {
            // The saved Update Record table_name input carries a two-key attributes map; send the string reordered.
            const expected = clone(WIRE_27_ACTIONS[1]);
            const tableInput = expected.inputs.find(input => input.name === 'table_name');
            tableInput.parameter['attributes'] = 'is_scriptable=false,element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper';
            expect(verifyStepReadback(readResult(WIRE_DATA), [expected] as unknown as Row[], 'action')).toEqual([]);
            tableInput.parameter['attributes'] = 'is_scriptable=true,element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper';
            expect(verifyStepReadback(readResult(WIRE_DATA), [expected] as unknown as Row[], 'action'))
                .toEqual(['action c9caa899-afae-4a0b-8aa8-fc2a26fdb551: input table_name metadata differs from the request.']);
        });

        it('subflow_parameter_id_ignored', () => {
            const ui = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';
            const saved = {
                id: 'e3abbb1993d51b10aacd7bfdfaba10ff', uiUniqueIdentifier: ui, order: '5', subflowSysId: 'd1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6',
                inputs: [{ name: 'record', value: '{{Created_1.current}}', parameter: { id: 'snapshot-input-id', name: 'record', attributes: { a: '1' } } }]
            };
            const requested = {
                uiUniqueIdentifier: ui, order: '5', subflowSysId: 'd1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6',
                inputs: [{ name: 'record', value: { schemaless: false, schemalessValue: '', value: '{{Created_1.current}}' }, parameter: { id: 'working-input-id', name: 'record', attributes: 'a=1' } }]
            };
            const definition = readResult({ subFlowInstances: [saved] });
            expect(verifyStepReadback(definition, [requested], 'subflow')).toEqual([]);
            // The same difference on an action step is reported.
            const asAction = readResult({ actionInstances: [saved] });
            expect(verifyStepReadback(asAction, [requested], 'action')).toEqual([`action ${ui}: input record metadata differs from the request.`]);
        });

        it('unrequested_inputs_not_compared', () => {
            const data = clone(WIRE_DATA);
            ((savedActions(data)[0]['inputs'] as Row[])[0])['value'] = 'warn';
            const expected = [WIRE_27_ACTIONS[0]] as unknown as Row[];
            expect(verifyStepReadback(readResult(data), expected, 'action')).toHaveLength(1);
            const changedInputs = new Map([[LOG_UI, new Set(['log_message'])]]);
            expect(verifyStepReadback(readResult(data), expected, 'action', { changedInputs })).toEqual([]);
        });

        it('envelope_mismatch_reported_when_saved_value_is_an_envelope', () => {
            const ui = 'c783c8c6-3928-43d3-81a1-25bcef7061aa';
            const saved = { id: 'ebabfb1993d51b10aacd7bfdfaba1001', uiUniqueIdentifier: ui, inputs: [{ name: 'condition', value: { schemaless: true, schemalessValue: 'x', value: 'a=1' } }] };
            const requested = { uiUniqueIdentifier: ui, inputs: [{ name: 'condition', value: { schemaless: false, schemalessValue: '', value: 'a=1' } }] };
            expect(verifyStepReadback(readResult({ flowLogicInstances: [saved] }), [requested], 'logic'))
                .toEqual([`logic ${ui}: input condition value envelope differs from the request.`]);
        });
    });

    describe('step orders and identities', () => {
        it('nested_order_leading_part', () => {
            expect(leadingStepOrder('2➛1')).toBe(2);
            expect(leadingStepOrder('12')).toBe(12);
            expect(leadingStepOrder(3)).toBe(3);
            expect(leadingStepOrder('')).toBeNull();
            expect(leadingStepOrder('2➛x')).toBeNull();
            expect(leadingStepOrder(null)).toBeNull();
        });

        it('new_identity_is_a_uuid', () => {
            const id = newUiUniqueIdentifier();
            expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
            expect(newUiUniqueIdentifier()).not.toBe(id);
        });
    });
});
