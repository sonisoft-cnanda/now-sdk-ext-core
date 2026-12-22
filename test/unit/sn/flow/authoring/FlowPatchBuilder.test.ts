/**
 * Unit tests for the flowPatch document builder (NSE-115).
 *
 * Golden documents: wire.jsonl entry 27 is the creation mutation sent on dev528548; the EDITOR_*
 * documents are the expected output of the editor's stage, patch and update mutation builders for the
 * EDITOR_* inputs, recorded once. The builder must reproduce them byte for byte, except that a stage never carries `system`.
 */

import { describe, it, expect } from '@jest/globals';
import {
    FLOW_LEASE_MISSING_MARKER,
    FlowPatchError,
    buildFlowPatchDocument,
    emptyInsertedIdentities,
    extractInsertedIdentities,
    isFlowPatchError
} from '../../../../../src/sn/flow/authoring/FlowPatchBuilder';
import {
    FlowActionInsert,
    FlowActionUpdate,
    FlowLabelCacheEntry,
    FlowLogicInsert,
    FlowLogicUpdate,
    FlowPatch,
    FlowStageInsert,
    FlowStageUpdate,
    FlowSubflowInputInsert,
    FlowSubflowOutputInsert,
    FlowSubflowStepInsert,
    FlowSubflowStepUpdate,
    FlowTriggerInsert,
    FlowTriggerUpdate,
    FlowVariableInsert
} from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';

/* eslint-disable max-len */

/** wire.jsonl entry 27: the creation mutation sent on dev528548 (request.query), verbatim. */
const WIRE_27_QUERY = "mutation { global { snFlowDesigner { flow(flowPatch: {flowId: \"a96b7fd593d51b10aacd7bfdfaba1062\", triggerInstances: {insert: [{flowSysId: \"a96b7fd593d51b10aacd7bfdfaba1062\", name: \"Created\", type: \"record_create\", triggerType: \"Record\", triggerDefinitionId: \"798916a0c31322002841b63b12d3ae7c\", metadata: \"{}\", inputs: [{name: \"table\", value: {schemaless: false, schemalessValue: \"\", value: \"incident\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"Incident\"}, displayField: \"number\", scriptActive: false, label: \"Table\", internalType: \"table_name\", fromTemplate: false, order: 1, valueSysId: \"\", mandatory: true, parameter: {id: \"cfca92e0c31322002841b63b12d3ae00\", label: \"Table\", name: \"table\", type: \"table_name\", hint: \"\", order: 1, extended: false, mandatory: true, readonly: false, maxsize: 80, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"filter_table_source=RECORD_WATCHER_RESTRICTED\"}}, {name: \"run_on_extended\", value: {schemaless: false, schemalessValue: \"\", value: \"false\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"false\"}, displayField: \"\", scriptActive: false, label: \"Run On Extended Tables\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"11ffbef2072200103bf10705afd300c2\", label: \"Run On Extended Tables\", name: \"run_on_extended\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"false\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"run_when_setting\", value: {schemaless: false, schemalessValue: \"\", value: \"both\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"both\"}, displayField: \"\", scriptActive: false, label: \"Run When Session Setting\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"1e4859f3c7002300f4eba1425a9763f9\", label: \"Run When Session Setting\", name: \"run_when_setting\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"both\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"run_flow_in\", value: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayField: \"\", scriptActive: false, label: \"Run flow In\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"3f1b9e4e0f103300b599bca2ff767e21\", label: \"Run flow In\", name: \"run_flow_in\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"any\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"condition\", value: {schemaless: false, schemalessValue: \"\", value: \"short_descriptionSTARTSWITHnexspike-flow-20261221041230\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"short_descriptionSTARTSWITHnexspike-flow-20261221041230\"}, displayField: \"\", scriptActive: false, label: \"Condition\", internalType: \"conditions\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"66aadea0c31322002841b63b12d3aebf\", label: \"Condition\", name: \"condition\", type: \"conditions\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 4000, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", use_dependent: true, dependent_on: \"table\", show_ref_finder: false, local: false, attributes: \"modelDependent=trigger_inputs,wants_to_add_conditions=true\"}}, {name: \"run_when_user_setting\", value: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"any\"}, displayField: \"\", scriptActive: false, label: \"Run When User Setting\", internalType: \"choice\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"ed7a5537c7002300f4eba1425a976391\", label: \"Run When User Setting\", name: \"run_when_user_setting\", type: \"choice\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 40, children: [], reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"any\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}, {name: \"run_when_user_list\", value: {schemaless: false, schemalessValue: \"\", value: \"\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"\"}, displayField: \"\", scriptActive: false, label: \"Run When User List\", internalType: \"glide_list\", fromTemplate: false, order: 100, valueSysId: \"\", mandatory: false, parameter: {id: \"f89c5177c7002300f4eba1425a976385\", label: \"Run When User List\", name: \"run_when_user_list\", type: \"glide_list\", hint: \"\", order: 100, extended: false, mandatory: false, readonly: false, maxsize: 4000, children: [], reference: \"User\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"advanced=true\"}}]}]}, actions: {insert: [{actionTypeSysId: \"0e0ae8c2531003003bf1d9109ec587c8\", flowSysId: \"a96b7fd593d51b10aacd7bfdfaba1062\", generationSource: \"\", type: \"action\", order: \"1\", parent: \"\", uiUniqueIdentifier: \"4285e9f2-538b-4bf2-8f0a-f1e411ec691a\", parentUiId: \"\", metadata: \"{}\", inputs: [{id: \"8f4aa006531003003bf1d9109ec587aa\", name: \"log_level\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"8f4aa006531003003bf1d9109ec587aa\", label: \"Level\", name: \"log_level\", type: \"choice\", type_label: \"Choice\", hint: \"\", order: 0, extended: false, mandatory: true, readonly: false, maxsize: 40, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\", columnName: \"\", defaultValue: \"info\", defaultDisplayValue: \"Info\", use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\", sys_class_name: \"\", choices: [{label: \"Info\", value: \"info\", order: 0}, {label: \"Warning\", value: \"warn\", order: 1}, {label: \"Error\", value: \"error\", order: 2}], defaultChoices: [{label: \"Info\", value: \"info\", order: 1}, {label: \"Warning\", value: \"warn\", order: 2}, {label: \"Error\", value: \"error\", order: 3}], uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"info\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"info\"}}, {id: \"c34aa006531003003bf1d9109ec587c4\", name: \"log_message\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"c34aa006531003003bf1d9109ec587c4\", label: \"Message\", name: \"log_message\", type: \"string\", type_label: \"String\", hint: \"\", order: 1, extended: false, mandatory: true, readonly: false, maxsize: 255, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", defaultDisplayValue: null, use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\", sys_class_name: \"\", uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"nexspike-flow-20261221041230 saw {{Created_1.current.number}}\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"nexspike-flow-20261221041230 saw {{Created_1.current.number}}\"}}]}, {actionTypeSysId: \"baf174c8c3c232002841b63b12d3aee4\", flowSysId: \"a96b7fd593d51b10aacd7bfdfaba1062\", generationSource: \"\", type: \"action\", order: \"2\", parent: \"\", uiUniqueIdentifier: \"c9caa899-afae-4a0b-8aa8-fc2a26fdb551\", parentUiId: \"\", metadata: \"{}\", inputs: [{id: \"e3d270ccc3c632002841b63b12d3ae98\", name: \"record\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"e3d270ccc3c632002841b63b12d3ae98\", label: \"Record\", name: \"record\", type: \"document_id\", type_label: \"Document ID\", hint: \"\", order: 10, extended: false, mandatory: true, readonly: false, maxsize: 40, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", defaultDisplayValue: null, use_dependent: true, dependent_on: \"table_name\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\", sys_class_name: \"\", uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current}}\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current}}\"}}, {id: \"1fd27c8cc3c632002841b63b12d3aeb9\", name: \"table_name\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"1fd27c8cc3c632002841b63b12d3aeb9\", label: \"Table\", name: \"table_name\", type: \"table_name\", type_label: \"Table Name\", hint: \"\", order: 50, extended: false, mandatory: true, readonly: false, maxsize: 80, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", defaultDisplayValue: null, use_dependent: false, dependent_on: \"\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper,is_scriptable=false\", sys_class_name: \"\", uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"incident\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"incident\"}}, {id: \"e7d270ccc3c632002841b63b12d3ae8b\", name: \"values\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"e7d270ccc3c632002841b63b12d3ae8b\", label: \"Fields\", name: \"values\", type: \"template_value\", type_label: \"Template Value\", hint: \"\", order: 100, extended: false, mandatory: true, readonly: false, maxsize: 16000000, children: [], data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultValue: \"\", defaultDisplayValue: null, use_dependent: true, dependent_on: \"inputs.table_name\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\", sys_class_name: \"\", uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, schemalessValue: \"\", value: \"description=flow ran nexspike-flow-20261221041230\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"description=flow ran nexspike-flow-20261221041230\"}}]}]}, labelCache: {insert: [{name: \"Created_1.current.number\", usedInstances: [{uiUniqueIdentifier: \"4285e9f2-538b-4bf2-8f0a-f1e411ec691a\", inputName: \"log_message\"}], label: \"Trigger - Created➛Current➛Number\", type: \"string\", base_type: \"string\"}, {name: \"Created_1.current\", usedInstances: [{uiUniqueIdentifier: \"c9caa899-afae-4a0b-8aa8-fc2a26fdb551\", inputName: \"record\"}], label: \"Trigger - Created➛Current\", type: \"document_id\", base_type: \"document_id\"}]}}) { triggerInstances { inserts { sysId } updates } actions { inserts { sysId uiUniqueIdentifier } } } } } }";

/** The trigger insert of wire entry 27, as typed builder input. */
const WIRE_27_TRIGGER: FlowTriggerInsert = {
    "flowSysId": "a96b7fd593d51b10aacd7bfdfaba1062",
    "name": "Created",
    "type": "record_create",
    "triggerType": "Record",
    "triggerDefinitionId": "798916a0c31322002841b63b12d3ae7c",
    "metadata": "{}",
    "inputs": [
        {
            "name": "table",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "incident"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "Incident"
            },
            "displayField": "number",
            "scriptActive": false,
            "label": "Table",
            "internalType": "table_name",
            "fromTemplate": false,
            "order": 1,
            "valueSysId": "",
            "mandatory": true,
            "parameter": {
                "id": "cfca92e0c31322002841b63b12d3ae00",
                "label": "Table",
                "name": "table",
                "type": "table_name",
                "hint": "",
                "order": 1,
                "extended": false,
                "mandatory": true,
                "readonly": false,
                "maxsize": 80,
                "children": [],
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
                "attributes": "filter_table_source=RECORD_WATCHER_RESTRICTED"
            }
        },
        {
            "name": "run_on_extended",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "false"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "false"
            },
            "displayField": "",
            "scriptActive": false,
            "label": "Run On Extended Tables",
            "internalType": "choice",
            "fromTemplate": false,
            "order": 100,
            "valueSysId": "",
            "mandatory": false,
            "parameter": {
                "id": "11ffbef2072200103bf10705afd300c2",
                "label": "Run On Extended Tables",
                "name": "run_on_extended",
                "type": "choice",
                "hint": "",
                "order": 100,
                "extended": false,
                "mandatory": false,
                "readonly": false,
                "maxsize": 40,
                "children": [],
                "reference": "",
                "reference_display": "",
                "ref_qual": "",
                "choiceOption": "3",
                "table": "",
                "columnName": "",
                "defaultValue": "false",
                "use_dependent": false,
                "dependent_on": "",
                "show_ref_finder": false,
                "local": false,
                "attributes": "advanced=true"
            }
        },
        {
            "name": "run_when_setting",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "both"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "both"
            },
            "displayField": "",
            "scriptActive": false,
            "label": "Run When Session Setting",
            "internalType": "choice",
            "fromTemplate": false,
            "order": 100,
            "valueSysId": "",
            "mandatory": false,
            "parameter": {
                "id": "1e4859f3c7002300f4eba1425a9763f9",
                "label": "Run When Session Setting",
                "name": "run_when_setting",
                "type": "choice",
                "hint": "",
                "order": 100,
                "extended": false,
                "mandatory": false,
                "readonly": false,
                "maxsize": 40,
                "children": [],
                "reference": "",
                "reference_display": "",
                "ref_qual": "",
                "choiceOption": "3",
                "table": "",
                "columnName": "",
                "defaultValue": "both",
                "use_dependent": false,
                "dependent_on": "",
                "show_ref_finder": false,
                "local": false,
                "attributes": "advanced=true"
            }
        },
        {
            "name": "run_flow_in",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "any"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "any"
            },
            "displayField": "",
            "scriptActive": false,
            "label": "Run flow In",
            "internalType": "choice",
            "fromTemplate": false,
            "order": 100,
            "valueSysId": "",
            "mandatory": false,
            "parameter": {
                "id": "3f1b9e4e0f103300b599bca2ff767e21",
                "label": "Run flow In",
                "name": "run_flow_in",
                "type": "choice",
                "hint": "",
                "order": 100,
                "extended": false,
                "mandatory": false,
                "readonly": false,
                "maxsize": 40,
                "children": [],
                "reference": "",
                "reference_display": "",
                "ref_qual": "",
                "choiceOption": "3",
                "table": "",
                "columnName": "",
                "defaultValue": "any",
                "use_dependent": false,
                "dependent_on": "",
                "show_ref_finder": false,
                "local": false,
                "attributes": "advanced=true"
            }
        },
        {
            "name": "condition",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "short_descriptionSTARTSWITHnexspike-flow-20261221041230"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "short_descriptionSTARTSWITHnexspike-flow-20261221041230"
            },
            "displayField": "",
            "scriptActive": false,
            "label": "Condition",
            "internalType": "conditions",
            "fromTemplate": false,
            "order": 100,
            "valueSysId": "",
            "mandatory": false,
            "parameter": {
                "id": "66aadea0c31322002841b63b12d3aebf",
                "label": "Condition",
                "name": "condition",
                "type": "conditions",
                "hint": "",
                "order": 100,
                "extended": false,
                "mandatory": false,
                "readonly": false,
                "maxsize": 4000,
                "children": [],
                "reference": "",
                "reference_display": "",
                "ref_qual": "",
                "choiceOption": "",
                "table": "",
                "columnName": "",
                "defaultValue": "",
                "use_dependent": true,
                "dependent_on": "table",
                "show_ref_finder": false,
                "local": false,
                "attributes": "modelDependent=trigger_inputs,wants_to_add_conditions=true"
            }
        },
        {
            "name": "run_when_user_setting",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "any"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "any"
            },
            "displayField": "",
            "scriptActive": false,
            "label": "Run When User Setting",
            "internalType": "choice",
            "fromTemplate": false,
            "order": 100,
            "valueSysId": "",
            "mandatory": false,
            "parameter": {
                "id": "ed7a5537c7002300f4eba1425a976391",
                "label": "Run When User Setting",
                "name": "run_when_user_setting",
                "type": "choice",
                "hint": "",
                "order": 100,
                "extended": false,
                "mandatory": false,
                "readonly": false,
                "maxsize": 40,
                "children": [],
                "reference": "",
                "reference_display": "",
                "ref_qual": "",
                "choiceOption": "3",
                "table": "",
                "columnName": "",
                "defaultValue": "any",
                "use_dependent": false,
                "dependent_on": "",
                "show_ref_finder": false,
                "local": false,
                "attributes": "advanced=true"
            }
        },
        {
            "name": "run_when_user_list",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": ""
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": ""
            },
            "displayField": "",
            "scriptActive": false,
            "label": "Run When User List",
            "internalType": "glide_list",
            "fromTemplate": false,
            "order": 100,
            "valueSysId": "",
            "mandatory": false,
            "parameter": {
                "id": "f89c5177c7002300f4eba1425a976385",
                "label": "Run When User List",
                "name": "run_when_user_list",
                "type": "glide_list",
                "hint": "",
                "order": 100,
                "extended": false,
                "mandatory": false,
                "readonly": false,
                "maxsize": 4000,
                "children": [],
                "reference": "User",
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
                "attributes": "advanced=true"
            }
        }
    ]
};

/** The two action inserts of wire entry 27 (Log, then Update Record). */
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

/** The label cache inserts of wire entry 27. */
const WIRE_27_LABELS: FlowLabelCacheEntry[] = [
    {
        "name": "Created_1.current.number",
        "usedInstances": [
            {
                "uiUniqueIdentifier": "4285e9f2-538b-4bf2-8f0a-f1e411ec691a",
                "inputName": "log_message"
            }
        ],
        "label": "Trigger - Created➛Current➛Number",
        "type": "string",
        "base_type": "string"
    },
    {
        "name": "Created_1.current",
        "usedInstances": [
            {
                "uiUniqueIdentifier": "c9caa899-afae-4a0b-8aa8-fc2a26fdb551",
                "inputName": "record"
            }
        ],
        "label": "Trigger - Created➛Current",
        "type": "document_id",
        "base_type": "document_id"
    }
];

/** wire.jsonl entry 27 response body. */
const WIRE_27_RESPONSE = {
    "data": {
        "global": {
            "snFlowDesigner": {
                "flow": {
                    "triggerInstances": {
                        "inserts": [
                            {
                                "sysId": "4b6bbfd593d51b10aacd7bfdfaba108b"
                            }
                        ],
                        "updates": []
                    },
                    "actions": {
                        "inserts": [
                            {
                                "sysId": "0b6bbfd593d51b10aacd7bfdfaba108f",
                                "uiUniqueIdentifier": "4285e9f2-538b-4bf2-8f0a-f1e411ec691a"
                            },
                            {
                                "sysId": "8f6bbfd593d51b10aacd7bfdfaba1090",
                                "uiUniqueIdentifier": "c9caa899-afae-4a0b-8aa8-fc2a26fdb551"
                            }
                        ]
                    }
                }
            }
        }
    }
};

// Inputs given to the editor's three mutation builders to produce the expected documents below.
const EDITOR_FLOW_ID = "c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6";
const EDITOR_TRIGGER: FlowTriggerInsert = {
    "flowSysId": "c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6",
    "name": "Created",
    "type": "record_create",
    "triggerType": "Record",
    "triggerDefinitionId": "798916a0c31322002841b63b12d3ae7c",
    "metadata": "{}",
    "inputs": [
        {
            "name": "table",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "incident"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "Incident"
            },
            "displayField": "number",
            "scriptActive": false,
            "label": "Table",
            "internalType": "table_name",
            "fromTemplate": false,
            "order": 1,
            "valueSysId": "",
            "mandatory": true,
            "parameter": {
                "id": "cfca92e0c31322002841b63b12d3ae00",
                "name": "table"
            }
        }
    ]
};
const EDITOR_ACTION: FlowActionInsert = {
    "actionTypeSysId": "0e0ae8c2531003003bf1d9109ec587c8",
    "flowSysId": "c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6",
    "generationSource": "",
    "type": "action",
    "order": "3",
    "parent": "",
    "uiUniqueIdentifier": "0b6f2f0e-7c1d-4c58-9d0a-3e5a1f7b2c11",
    "parentUiId": "",
    "metadata": "{}",
    "inputs": [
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
                "attributes": "element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper"
            },
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "hello"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "hello"
            }
        }
    ]
};
const EDITOR_LOGIC: FlowLogicInsert = {
    "order": "4",
    "uiUniqueIdentifier": "5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
    "parent": "",
    "parentUiId": "",
    "connectedTo": "",
    "metadata": "{\"predicates\":[]}",
    "flowSysId": "c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6",
    "generationSource": "",
    "definitionId": "7e2e1e5fc3c13010ace8b740ad40dd8c",
    "type": "flowlogic",
    "inputs": [
        {
            "name": "condition_name",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "Critical"
            }
        },
        {
            "name": "condition",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "{{Created_1.current.priority}}=1"
            }
        }
    ],
    "outputsToAssign": [],
    "flowLogicDefinition": {
        "id": "7e2e1e5fc3c13010ace8b740ad40dd8c",
        "name": "If",
        "description": "Apply conditional logic",
        "connectedTo": "",
        "quiescence": "never",
        "compilationClass": "com.glide.flow.compiler.logic_block.IfCompiler",
        "order": 1,
        "type": "IF",
        "visible": true,
        "attributes": "allow_children=true",
        "userCanRead": true,
        "category": "",
        "inputs": [],
        "variables": "[]"
    }
};
const EDITOR_SUBFLOW: FlowSubflowStepInsert = {
    "subflowSysId": "d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6",
    "flowSysId": "c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6",
    "generationSource": "",
    "type": "subflow",
    "order": "5",
    "parent": "",
    "uiUniqueIdentifier": "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a",
    "parentUiId": "",
    "comment": "",
    "inputs": [
        {
            "name": "record",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "{{Created_1.current}}"
            }
        }
    ],
    "waitForCompletion": {
        "name": "wait_for_completion",
        "value": "true"
    }
};
const EDITOR_VARIABLE: FlowVariableInsert = {
    "label": "Counter",
    "name": "counter",
    "type": "integer",
    "type_label": "Integer",
    "order": 1,
    "mandatory": false,
    "readonly": false,
    "attributes": "sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=7d3e9f10-2b4c-4a5d-8e6f-0a1b2c3d4e5f,",
    "uiDisplayType": "integer",
    "uiDisplayTypeLabel": "Integer"
};
const EDITOR_LABEL: FlowLabelCacheEntry = {
    "name": "Created_1.current.number",
    "usedInstances": [
        {
            "uiUniqueIdentifier": "0b6f2f0e-7c1d-4c58-9d0a-3e5a1f7b2c11",
            "inputName": "log_message"
        }
    ],
    "label": "Trigger - Created➛Current➛Number",
    "type": "string",
    "base_type": "string"
};
const EDITOR_LABEL_UPDATE: FlowLabelCacheEntry = {
    "name": "Created_1.current",
    "usedInstances": [
        {
            "uiUniqueIdentifier": "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a",
            "inputName": "record"
        }
    ],
    "label": "Trigger - Created➛Current",
    "type": "document_id",
    "base_type": "document_id"
};
const EDITOR_SUB_INPUT = {
    "label": "Record",
    "name": "record",
    "type": "document_id",
    "order": 1,
    "mandatory": true,
    "attributes": "uiUniqueId=1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f,"
};
const EDITOR_SUB_OUTPUT = {
    "label": "Result",
    "name": "result",
    "type": "string",
    "order": 1,
    "mandatory": false,
    "attributes": "uiUniqueId=2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a,"
};
const EDITOR_SUB_INPUT_UPDATE: Record<string, unknown> = {
    "id": "aa11bb22cc33dd44ee55ff6677889900",
    "label": "Record to process"
};
const EDITOR_SUB_OUTPUT_UPDATE: Record<string, unknown> = {
    "id": "bb11bb22cc33dd44ee55ff6677889900",
    "label": "Outcome"
};
const EDITOR_TRIGGER_UPDATE: FlowTriggerUpdate = {
    "id": "4b6bbfd593d51b10aacd7bfdfaba108b",
    "inputs": [
        {
            "id": "66aadea0c31322002841b63b12d3aebf",
            "name": "condition",
            "displayField": "",
            "scriptActive": false,
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "priority=1"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "priority=1"
            }
        }
    ],
    "metadata": "{}"
};
const EDITOR_ACTION_UPDATE: FlowActionUpdate = {
    "uiUniqueIdentifier": "4285e9f2-538b-4bf2-8f0a-f1e411ec691a",
    "type": "action",
    "inputs": [
        {
            "name": "log_message",
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "changed"
            }
        }
    ],
    "order": "2"
};
const EDITOR_LOGIC_UPDATE: FlowLogicUpdate = {
    "uiUniqueIdentifier": "c783c8c6-3928-43d3-81a1-25bcef7061aa",
    "type": "flowlogic",
    "parent": "5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
    "parentUiId": "5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
};
const EDITOR_SUBFLOW_UPDATE: FlowSubflowStepUpdate = {
    "id": "efabbb1993d51b10aacd7bfdfaba10ff",
    "uiUniqueIdentifier": "c96df72d-a9b9-4569-b15a-f93a4de5a069",
    "type": "subflow",
    "order": "6"
};
const EDITOR_STAGE_UPDATE: FlowStageUpdate = {
    "stageId": "076d6158-6b26-47bf-8d8c-56ff27c04ca7",
    "label": "Approval",
    "componentIndexes": [
        3
    ]
};
/** The stage insert the builders were given, without `system` (the recorded input had `system: false`; see the tests). */
const EDITOR_STAGE: FlowStageInsert = {
    "stageId": "2f4a6c8e-0b1d-4e3f-9a5b-7c9d1e3f5a7b",
    "label": "Fulfillment",
    "value": "fulfillment",
    "type": "standard",
    "duration": "1970-01-01 00:00:00",
    "ancestorArrPos": "0",
    "flow": "c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6",
    "alwaysShow": true,
    "order": 0,
    "componentIndexes": [
        1,
        2
    ],
    "states": [
        {
            "label": "Pending - has not started",
            "name": "pending"
        },
        {
            "label": "In progress",
            "name": "in_progress"
        },
        {
            "label": "Skipped",
            "name": "skipped"
        },
        {
            "label": "Completed",
            "name": "complete"
        },
        {
            "label": "Error",
            "name": "error"
        }
    ]
};

/** Expected stage mutation for the inputs above, recorded once, with `, system: false` removed. */
const EDITOR_STAGE_DOCUMENT = "mutation { global { snFlowDesigner { flow(flowPatch: {flowId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", stages: {insert: [{stageId: \"2f4a6c8e-0b1d-4e3f-9a5b-7c9d1e3f5a7b\", label: \"Fulfillment\", value: \"fulfillment\", type: \"standard\", duration: \"1970-01-01 00:00:00\", ancestorArrPos: \"0\", flow: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", alwaysShow: true, order: 0, componentIndexes: [1, 2], states: [{label: \"Pending - has not started\", name: \"pending\"}, {label: \"In progress\", name: \"in_progress\"}, {label: \"Skipped\", name: \"skipped\"}, {label: \"Completed\", name: \"complete\"}, {label: \"Error\", name: \"error\"}]}], update: [{stageId: \"076d6158-6b26-47bf-8d8c-56ff27c04ca7\", label: \"Approval\", componentIndexes: [3]}]}}) { id stages { inserts { sysId } } } } } }";
/** Expected patch mutation for the inputs above, recorded once. */
const EDITOR_CREATE_DOCUMENT = "mutation { global { snFlowDesigner { flow(flowPatch: {flowId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", triggerInstances: {insert: [{flowSysId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", name: \"Created\", type: \"record_create\", triggerType: \"Record\", triggerDefinitionId: \"798916a0c31322002841b63b12d3ae7c\", metadata: \"{}\", inputs: [{name: \"table\", value: {schemaless: false, schemalessValue: \"\", value: \"incident\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"Incident\"}, displayField: \"number\", scriptActive: false, label: \"Table\", internalType: \"table_name\", fromTemplate: false, order: 1, valueSysId: \"\", mandatory: true, parameter: {id: \"cfca92e0c31322002841b63b12d3ae00\", name: \"table\"}}]}]}, inputs: {insert: [{label: \"Record\", name: \"record\", type: \"document_id\", order: 1, mandatory: true, attributes: \"uiUniqueId=1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f,\"}]}, outputs: {insert: [{label: \"Result\", name: \"result\", type: \"string\", order: 1, mandatory: false, attributes: \"uiUniqueId=2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a,\"}]}, actions: {insert: [{actionTypeSysId: \"0e0ae8c2531003003bf1d9109ec587c8\", flowSysId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", generationSource: \"\", type: \"action\", order: \"3\", parent: \"\", uiUniqueIdentifier: \"0b6f2f0e-7c1d-4c58-9d0a-3e5a1f7b2c11\", parentUiId: \"\", metadata: \"{}\", inputs: [{id: \"c34aa006531003003bf1d9109ec587c4\", name: \"log_message\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"c34aa006531003003bf1d9109ec587c4\", label: \"Message\", name: \"log_message\", type: \"string\", attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\"}, value: {schemaless: false, schemalessValue: \"\", value: \"hello\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"hello\"}}]}]}, flowLogics: {insert: [{order: \"4\", uiUniqueIdentifier: \"5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\", parent: \"\", parentUiId: \"\", connectedTo: \"\", metadata: \"{\\\"predicates\\\":[]}\", flowSysId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", generationSource: \"\", definitionId: \"7e2e1e5fc3c13010ace8b740ad40dd8c\", type: \"flowlogic\", inputs: [{name: \"condition_name\", value: {schemaless: false, schemalessValue: \"\", value: \"Critical\"}}, {name: \"condition\", value: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current.priority}}=1\"}}], outputsToAssign: [], flowLogicDefinition: {id: \"7e2e1e5fc3c13010ace8b740ad40dd8c\", name: \"If\", description: \"Apply conditional logic\", connectedTo: \"\", quiescence: \"never\", compilationClass: \"com.glide.flow.compiler.logic_block.IfCompiler\", order: 1, type: \"IF\", visible: true, attributes: \"allow_children=true\", userCanRead: true, category: \"\", inputs: [], variables: \"[]\"}}]}, subflows: {insert: [{subflowSysId: \"d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6\", flowSysId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", generationSource: \"\", type: \"subflow\", order: \"5\", parent: \"\", uiUniqueIdentifier: \"9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a\", parentUiId: \"\", comment: \"\", inputs: [{name: \"record\", value: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current}}\"}}], waitForCompletion: {name: \"wait_for_completion\", value: \"true\"}}]}, flowVariables: {insert: [{label: \"Counter\", name: \"counter\", type: \"integer\", type_label: \"Integer\", order: 1, mandatory: false, readonly: false, attributes: \"sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=7d3e9f10-2b4c-4a5d-8e6f-0a1b2c3d4e5f,\", uiDisplayType: \"integer\", uiDisplayTypeLabel: \"Integer\"}]}, labelCache: {insert: [{name: \"Created_1.current.number\", usedInstances: [{uiUniqueIdentifier: \"0b6f2f0e-7c1d-4c58-9d0a-3e5a1f7b2c11\", inputName: \"log_message\"}], label: \"Trigger - Created➛Current➛Number\", type: \"string\", base_type: \"string\"}]}}) { triggerInstances { inserts { sysId } updates } inputs { inserts { sysId uiUniqueIdentifier } } outputs { inserts { sysId uiUniqueIdentifier } } actions { inserts { sysId uiUniqueIdentifier } } flowLogics { inserts { sysId uiUniqueIdentifier } } subflows { inserts { sysId uiUniqueIdentifier } } flowVariables { inserts { sysId uiUniqueIdentifier } } } } } }";
/** Expected update mutation for the inputs above, recorded once (`system` is already stripped here). */
const EDITOR_UPDATE_DOCUMENT = "mutation { global { snFlowDesigner { flow(flowPatch: {flowId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", triggerInstances: {update: [{id: \"4b6bbfd593d51b10aacd7bfdfaba108b\", inputs: [{id: \"66aadea0c31322002841b63b12d3aebf\", name: \"condition\", displayField: \"\", scriptActive: false, value: {schemaless: false, schemalessValue: \"\", value: \"priority=1\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"priority=1\"}}], metadata: \"{}\"}]}, inputs: {insert: [{label: \"Record\", name: \"record\", type: \"document_id\", order: 1, mandatory: true, attributes: \"uiUniqueId=1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f,\"}], update: [{id: \"aa11bb22cc33dd44ee55ff6677889900\", label: \"Record to process\"}], delete: [\"cc11bb22cc33dd44ee55ff6677889900\"]}, outputs: {insert: [{label: \"Result\", name: \"result\", type: \"string\", order: 1, mandatory: false, attributes: \"uiUniqueId=2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a,\"}], update: [{id: \"bb11bb22cc33dd44ee55ff6677889900\", label: \"Outcome\"}], delete: [\"dd11bb22cc33dd44ee55ff6677889900\"]}, actions: {insert: [{actionTypeSysId: \"0e0ae8c2531003003bf1d9109ec587c8\", flowSysId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", generationSource: \"\", type: \"action\", order: \"3\", parent: \"\", uiUniqueIdentifier: \"0b6f2f0e-7c1d-4c58-9d0a-3e5a1f7b2c11\", parentUiId: \"\", metadata: \"{}\", inputs: [{id: \"c34aa006531003003bf1d9109ec587c4\", name: \"log_message\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"c34aa006531003003bf1d9109ec587c4\", label: \"Message\", name: \"log_message\", type: \"string\", attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper\"}, value: {schemaless: false, schemalessValue: \"\", value: \"hello\"}, displayValue: {schemaless: false, schemalessValue: \"\", value: \"hello\"}}]}], update: [{uiUniqueIdentifier: \"4285e9f2-538b-4bf2-8f0a-f1e411ec691a\", type: \"action\", inputs: [{name: \"log_message\", value: {schemaless: false, schemalessValue: \"\", value: \"changed\"}}], order: \"2\"}], delete: [\"0b6bbfd593d51b10aacd7bfdfaba108f\"]}, flowVariables: {insert: [{label: \"Counter\", name: \"counter\", type: \"integer\", type_label: \"Integer\", order: 1, mandatory: false, readonly: false, attributes: \"sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=7d3e9f10-2b4c-4a5d-8e6f-0a1b2c3d4e5f,\", uiDisplayType: \"integer\", uiDisplayTypeLabel: \"Integer\"}]}, flowLogics: {insert: [{order: \"4\", uiUniqueIdentifier: \"5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\", parent: \"\", parentUiId: \"\", connectedTo: \"\", metadata: \"{\\\"predicates\\\":[]}\", flowSysId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", generationSource: \"\", definitionId: \"7e2e1e5fc3c13010ace8b740ad40dd8c\", type: \"flowlogic\", inputs: [{name: \"condition_name\", value: {schemaless: false, schemalessValue: \"\", value: \"Critical\"}}, {name: \"condition\", value: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current.priority}}=1\"}}], outputsToAssign: [], flowLogicDefinition: {id: \"7e2e1e5fc3c13010ace8b740ad40dd8c\", name: \"If\", description: \"Apply conditional logic\", connectedTo: \"\", quiescence: \"never\", compilationClass: \"com.glide.flow.compiler.logic_block.IfCompiler\", order: 1, type: \"IF\", visible: true, attributes: \"allow_children=true\", userCanRead: true, category: \"\", inputs: [], variables: \"[]\"}}], update: [{uiUniqueIdentifier: \"c783c8c6-3928-43d3-81a1-25bcef7061aa\", type: \"flowlogic\", parent: \"5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\", parentUiId: \"5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\"}], delete: [\"ebabfb1993d51b10aacd7bfdfaba1001\"]}, subflows: {insert: [{subflowSysId: \"d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6\", flowSysId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", generationSource: \"\", type: \"subflow\", order: \"5\", parent: \"\", uiUniqueIdentifier: \"9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a\", parentUiId: \"\", comment: \"\", inputs: [{name: \"record\", value: {schemaless: false, schemalessValue: \"\", value: \"{{Created_1.current}}\"}}], waitForCompletion: {name: \"wait_for_completion\", value: \"true\"}}], update: [{id: \"efabbb1993d51b10aacd7bfdfaba10ff\", uiUniqueIdentifier: \"c96df72d-a9b9-4569-b15a-f93a4de5a069\", type: \"subflow\", order: \"6\"}], delete: [\"e3abbb1993d51b10aacd7bfdfaba10ff\"]}, labelCache: {insert: [{name: \"Created_1.current.number\", usedInstances: [{uiUniqueIdentifier: \"0b6f2f0e-7c1d-4c58-9d0a-3e5a1f7b2c11\", inputName: \"log_message\"}], label: \"Trigger - Created➛Current➛Number\", type: \"string\", base_type: \"string\"}], update: [{name: \"Created_1.current\", usedInstances: [{uiUniqueIdentifier: \"9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a\", inputName: \"record\"}], label: \"Trigger - Created➛Current\", type: \"document_id\", base_type: \"document_id\"}]}, stages: {insert: [{stageId: \"2f4a6c8e-0b1d-4e3f-9a5b-7c9d1e3f5a7b\", label: \"Fulfillment\", value: \"fulfillment\", type: \"standard\", duration: \"1970-01-01 00:00:00\", ancestorArrPos: \"0\", flow: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", alwaysShow: true, order: 0, componentIndexes: [1, 2], states: [{label: \"Pending - has not started\", name: \"pending\"}, {label: \"In progress\", name: \"in_progress\"}, {label: \"Skipped\", name: \"skipped\"}, {label: \"Completed\", name: \"complete\"}, {label: \"Error\", name: \"error\"}]}], update: [{stageId: \"076d6158-6b26-47bf-8d8c-56ff27c04ca7\", label: \"Approval\", componentIndexes: [3]}]}}) { triggerInstances { updates } actions { inserts { sysId uiUniqueIdentifier } updates } flowLogics { inserts { sysId uiUniqueIdentifier } } subflows { inserts { sysId uiUniqueIdentifier } updates } flowVariables { inserts { sysId uiUniqueIdentifier } } inputs { inserts { sysId uiUniqueIdentifier } updates } outputs { inserts { sysId uiUniqueIdentifier } updates } stages { inserts { sysId } } } } } }";
/** Expected update mutation for one action update only, recorded once. */
const EDITOR_UPDATE_ACTION_ONLY_DOCUMENT = "mutation { global { snFlowDesigner { flow(flowPatch: {flowId: \"c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6\", actions: {update: [{uiUniqueIdentifier: \"4285e9f2-538b-4bf2-8f0a-f1e411ec691a\", type: \"action\", inputs: [{name: \"log_message\", value: {schemaless: false, schemalessValue: \"\", value: \"changed\"}}], order: \"2\"}]}}) { triggerInstances { updates } actions { updates } stages { inserts { sysId } } } } } }";

const WIRE_FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';

function invalidMessage(fn: () => unknown): string {
    try {
        fn();
    } catch (error) {
        expect(isFlowPatchError(error)).toBe(true);
        expect((error as FlowPatchError).code).toBe('invalid_patch');
        return (error as Error).message;
    }
    throw new Error('expected the builder to throw');
}

/** A minimal valid action insert on `flowId`. */
function action(flowId: string, overrides: Partial<FlowActionInsert> = {}): FlowActionInsert {
    return {
        actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8', flowSysId: flowId, generationSource: '', type: 'action',
        order: '1', parent: '', uiUniqueIdentifier: '4285e9f2-538b-4bf2-8f0a-f1e411ec691a', parentUiId: '', metadata: '{}', inputs: [],
        ...overrides
    };
}

describe('buildFlowPatchDocument', () => {
    describe('golden documents', () => {
        it('wire_27_creation_mutation_is_reproduced_exactly', () => {
            const patch: FlowPatch = {
                flowId: WIRE_FLOW_ID,
                triggerInstances: { insert: [WIRE_27_TRIGGER] },
                actions: { insert: WIRE_27_ACTIONS },
                labelCache: { insert: WIRE_27_LABELS }
            };
            expect(buildFlowPatchDocument(patch)).toBe(WIRE_27_QUERY);
        });

        it('action_insert_only_matches_editor_document', () => {
            // Expected patch mutation ({flowId, actions}) for the first wire-27 action alone.
            const document = buildFlowPatchDocument({ flowId: WIRE_FLOW_ID, actions: { insert: [WIRE_27_ACTIONS[0]] } });
            const actionLiteral = WIRE_27_QUERY.substring(WIRE_27_QUERY.indexOf('actions: {insert: [') + 'actions: {insert: ['.length, WIRE_27_QUERY.indexOf(', {actionTypeSysId: "baf174c8'));
            expect(document).toBe(`mutation { global { snFlowDesigner { flow(flowPatch: {flowId: "${WIRE_FLOW_ID}", actions: {insert: [${actionLiteral}]}}) { actions { inserts { sysId uiUniqueIdentifier } } } } } }`);
        });

        it('create_style_matches_editor_patch_mutation_for_every_section', () => {
            const patch: FlowPatch = {
                flowId: EDITOR_FLOW_ID,
                triggerInstances: { insert: [EDITOR_TRIGGER] },
                inputs: { insert: [EDITOR_SUB_INPUT as unknown as FlowSubflowInputInsert] },
                outputs: { insert: [EDITOR_SUB_OUTPUT as unknown as FlowSubflowOutputInsert] },
                actions: { insert: [EDITOR_ACTION] },
                flowLogics: { insert: [EDITOR_LOGIC] },
                subflows: { insert: [EDITOR_SUBFLOW] },
                flowVariables: { insert: [EDITOR_VARIABLE] },
                labelCache: { insert: [EDITOR_LABEL] }
            };
            expect(buildFlowPatchDocument(patch)).toBe(EDITOR_CREATE_DOCUMENT);
            expect(buildFlowPatchDocument(patch, { style: 'create' })).toBe(EDITOR_CREATE_DOCUMENT);
        });

        it('update_style_matches_editor_update_mutation_for_every_section', () => {
            const patch: FlowPatch = {
                flowId: EDITOR_FLOW_ID,
                triggerInstances: { update: [EDITOR_TRIGGER_UPDATE] },
                inputs: { insert: [EDITOR_SUB_INPUT as unknown as FlowSubflowInputInsert], update: [EDITOR_SUB_INPUT_UPDATE], delete: ['cc11bb22cc33dd44ee55ff6677889900'] },
                outputs: { insert: [EDITOR_SUB_OUTPUT as unknown as FlowSubflowOutputInsert], update: [EDITOR_SUB_OUTPUT_UPDATE], delete: ['dd11bb22cc33dd44ee55ff6677889900'] },
                actions: { insert: [EDITOR_ACTION], update: [EDITOR_ACTION_UPDATE], delete: ['0b6bbfd593d51b10aacd7bfdfaba108f'] },
                flowLogics: { insert: [EDITOR_LOGIC], update: [EDITOR_LOGIC_UPDATE], delete: ['ebabfb1993d51b10aacd7bfdfaba1001'] },
                subflows: { insert: [EDITOR_SUBFLOW], update: [EDITOR_SUBFLOW_UPDATE], delete: ['e3abbb1993d51b10aacd7bfdfaba10ff'] },
                flowVariables: { insert: [EDITOR_VARIABLE] },
                labelCache: { insert: [EDITOR_LABEL], update: [EDITOR_LABEL_UPDATE] },
                stages: { insert: [{ ...EDITOR_STAGE, system: false } as FlowStageInsert], update: [EDITOR_STAGE_UPDATE] }
            };
            expect(buildFlowPatchDocument(patch, { style: 'update' })).toBe(EDITOR_UPDATE_DOCUMENT);
        });

        it('update_style_selects_trigger_actions_and_stages_always', () => {
            const patch: FlowPatch = { flowId: EDITOR_FLOW_ID, actions: { update: [EDITOR_ACTION_UPDATE] } };
            expect(buildFlowPatchDocument(patch, { style: 'update' })).toBe(EDITOR_UPDATE_ACTION_ONLY_DOCUMENT);
        });

        it('stage_style_matches_editor_stage_mutation_without_system', () => {
            const patch: FlowPatch = {
                flowId: EDITOR_FLOW_ID,
                stages: { insert: [{ ...EDITOR_STAGE, system: false } as FlowStageInsert], update: [EDITOR_STAGE_UPDATE] }
            };
            expect(buildFlowPatchDocument(patch, { style: 'stages' })).toBe(EDITOR_STAGE_DOCUMENT);
        });
    });

    describe('stage system key', () => {
        it.each(['create', 'update', 'stages'] as const)('stage_insert_never_carries_system (%s style)', (style) => {
            const withSystem = { ...EDITOR_STAGE, system: true } as FlowStageInsert;
            const document = buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, stages: { insert: [withSystem] } }, { style });
            expect(document).not.toContain('system');
            expect(document).toContain(`stageId: "${EDITOR_STAGE.stageId}"`);
        });

        it('stage_update_never_carries_system', () => {
            const update = { ...EDITOR_STAGE_UPDATE, system: false } as FlowStageUpdate;
            expect(buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, stages: { update: [update] } })).not.toContain('system');
        });

        it('caller_object_is_not_mutated', () => {
            const withSystem = { ...EDITOR_STAGE, system: false } as FlowStageInsert;
            buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, stages: { insert: [withSystem] } });
            expect(withSystem).toHaveProperty('system', false);
        });
    });

    describe('layout', () => {
        it('all_sections_in_fixed_order', () => {
            const document = buildFlowPatchDocument({
                flowId: EDITOR_FLOW_ID,
                stages: { insert: [EDITOR_STAGE] },
                labelCache: { insert: [EDITOR_LABEL] },
                flowVariables: { insert: [EDITOR_VARIABLE] },
                subflows: { insert: [EDITOR_SUBFLOW] },
                flowLogics: { insert: [EDITOR_LOGIC] },
                actions: { insert: [EDITOR_ACTION] },
                outputs: { insert: [EDITOR_SUB_OUTPUT as unknown as FlowSubflowOutputInsert] },
                inputs: { insert: [EDITOR_SUB_INPUT as unknown as FlowSubflowInputInsert] },
                triggerInstances: { insert: [EDITOR_TRIGGER] }
            });
            const order = ['flowId: ', 'triggerInstances: {', 'inputs: {insert', 'outputs: {insert', 'actions: {insert', 'flowLogics: {insert',
                'subflows: {insert', 'flowVariables: {insert', 'labelCache: {insert', 'stages: {insert'];
            const positions = order.map(marker => document.indexOf(marker));
            expect(positions.every(position => position >= 0)).toBe(true);
            expect([...positions].sort((a, b) => a - b)).toEqual(positions);
            expect(document.endsWith('flowVariables { inserts { sysId uiUniqueIdentifier } } stages { inserts { sysId } } } } } }')).toBe(true);
        });

        it('lists_within_a_section_are_insert_update_delete', () => {
            const document = buildFlowPatchDocument({
                flowId: EDITOR_FLOW_ID,
                actions: { delete: ['0b6bbfd593d51b10aacd7bfdfaba108f'], update: [EDITOR_ACTION_UPDATE], insert: [EDITOR_ACTION] }
            });
            const section = document.substring(document.indexOf('actions: {'));
            expect(section.indexOf('insert: [')).toBeLessThan(section.indexOf('update: ['));
            expect(section.indexOf('update: [')).toBeLessThan(section.indexOf('delete: ['));
            expect(document).toContain('{ actions { inserts { sysId uiUniqueIdentifier } updates } }');
        });

        it('delete_lists_are_quoted_strings', () => {
            const document = buildFlowPatchDocument({
                flowId: EDITOR_FLOW_ID,
                actions: { delete: ['0b6bbfd593d51b10aacd7bfdfaba108f', '8f6bbfd593d51b10aacd7bfdfaba1090'] },
                inputs: { delete: ['cc11bb22cc33dd44ee55ff6677889900'] }
            });
            expect(document).toContain('actions: {delete: ["0b6bbfd593d51b10aacd7bfdfaba108f", "8f6bbfd593d51b10aacd7bfdfaba1090"]}');
            expect(document).toContain('inputs: {delete: ["cc11bb22cc33dd44ee55ff6677889900"]}');
            // A delete-only patch has nothing to report back, so it selects the flow id.
            expect(document.endsWith(') { id } } } }')).toBe(true);
        });

        it('label_cache_only_patch_selects_id', () => {
            expect(buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, labelCache: { update: [EDITOR_LABEL_UPDATE] } })).toBe(
                `mutation { global { snFlowDesigner { flow(flowPatch: {flowId: "${EDITOR_FLOW_ID}", labelCache: {update: [{name: "Created_1.current", usedInstances: [{uiUniqueIdentifier: "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a", inputName: "record"}], label: "Trigger - Created➛Current", type: "document_id", base_type: "document_id"}]}}) { id } } } }`
            );
        });

        it('stage_only_patch_selects_stage_inserts', () => {
            expect(buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, stages: { insert: [EDITOR_STAGE] } }))
                .toMatch(/\) \{ stages \{ inserts \{ sysId \} \} \} \} \} \}$/);
            expect(buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, stages: { insert: [EDITOR_STAGE] } }, { style: 'stages' }))
                .toMatch(/\) \{ id stages \{ inserts \{ sysId \} \} \} \} \} \}$/);
        });

        it('trigger_update_only_selects_updates', () => {
            expect(buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, triggerInstances: { update: [EDITOR_TRIGGER_UPDATE] } }))
                .toMatch(/\) \{ triggerInstances \{ updates \} \} \} \} \}$/);
        });

        it('empty_lists_and_sections_are_omitted', () => {
            const document = buildFlowPatchDocument({
                flowId: EDITOR_FLOW_ID,
                triggerInstances: {},
                inputs: { insert: [], update: [], delete: [] },
                actions: { insert: [EDITOR_ACTION], update: [], delete: [] }
            });
            expect(document).not.toContain('triggerInstances');
            expect(document).not.toContain('inputs: {');
            expect(document).not.toContain('update: [');
            expect(document).not.toContain('delete: [');
        });

        it('insert_keys_are_written_in_editor_order', () => {
            const reordered = { inputs: [], metadata: '{}', parentUiId: '', uiUniqueIdentifier: EDITOR_ACTION.uiUniqueIdentifier, parent: '', order: '3',
                type: 'action', generationSource: '', flowSysId: EDITOR_FLOW_ID, actionTypeSysId: EDITOR_ACTION.actionTypeSysId } as FlowActionInsert;
            expect(buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, actions: { insert: [reordered] } }))
                .toContain('actions: {insert: [{actionTypeSysId: "0e0ae8c2531003003bf1d9109ec587c8", flowSysId: "c1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6", generationSource: "", type: "action", order: "3", parent: "", uiUniqueIdentifier: "0b6f2f0e-7c1d-4c58-9d0a-3e5a1f7b2c11", parentUiId: "", metadata: "{}", inputs: []}]}');
        });

        it('trigger_published_version_only_when_set_and_empty_logic_flow_variables_dropped', () => {
            const plain = buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, triggerInstances: { insert: [{ ...EDITOR_TRIGGER, publishedVersion: '' }] } });
            expect(plain).not.toContain('publishedVersion');
            const template = buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, triggerInstances: { insert: [{ ...EDITOR_TRIGGER, publishedVersion: 'abc' }] } });
            expect(template).toContain('triggerDefinitionId: "798916a0c31322002841b63b12d3ae7c", publishedVersion: "abc", metadata: "{}"');
            const logic = buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, flowLogics: { insert: [{ ...EDITOR_LOGIC, flowVariables: [] }] } });
            expect(logic).not.toContain('flowVariables');
        });
    });

    describe('validation', () => {
        it('empty_patch_throws', () => {
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID }))).toMatch(/no section/);
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, actions: { insert: [] } }))).toMatch(/no section/);
        });

        it.each([
            ['', /flowId/],
            ['C1A2B3C4D5E6F7A8B9C0D1E2F3A4B5C6', /flowId/],
            ['c1a2b3c4', /flowId/]
        ])('invalid_flow_id_throws %#', (flowId, message) => {
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId, labelCache: { insert: [EDITOR_LABEL] } }))).toMatch(message);
        });

        it('mismatched_flowSysId_throws', () => {
            const other = 'ffffffffffffffffffffffffffffffff';
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, actions: { insert: [action(other)] } })))
                .toMatch(/actions\.insert\[0\]\.flowSysId must equal flowId/);
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, triggerInstances: { insert: [{ ...EDITOR_TRIGGER, flowSysId: other }] } })))
                .toMatch(/triggerInstances\.insert\[0\]\.flowSysId/);
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, stages: { insert: [{ ...EDITOR_STAGE, flow: other }] } })))
                .toMatch(/stages\.insert\[0\]\.flow must equal/);
        });

        it('numeric_order_is_rejected', () => {
            const numeric = { ...action(EDITOR_FLOW_ID), order: 1 } as unknown as FlowActionInsert;
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, actions: { insert: [numeric] } }))).toMatch(/order must be a non-empty string/);
            const logic = { ...EDITOR_LOGIC, order: 4 } as unknown as FlowLogicInsert;
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, flowLogics: { insert: [logic] } }))).toMatch(/order/);
            const update = { ...EDITOR_ACTION_UPDATE, order: 2 } as unknown as FlowActionUpdate;
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, actions: { update: [update] } }))).toMatch(/order/);
        });

        it('step_insert_without_identity_throws', () => {
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, subflows: { insert: [{ ...EDITOR_SUBFLOW, uiUniqueIdentifier: ' ' }] } })))
                .toMatch(/uiUniqueIdentifier/);
        });

        it.each([
            [{ actions: { delete: [''] } }, /actions\.delete\[0\]/],
            [{ actions: { delete: [42] } }, /actions\.delete\[0\]/],
            [{ flowVariables: { delete: ['x'] } }, /flowVariables does not accept "delete"/],
            [{ triggerInstances: { delete: ['x'] } }, /does not accept "delete"/],
            [{ actions: { inserts: [] } }, /does not accept "inserts"/],
            [{ action: { insert: [] } }, /unknown section "action"/],
            [{ actions: { insert: {} } }, /must be an array/],
            [{ triggerInstances: { update: [{ inputs: [] }] } }, /saved entry's id/],
            [{ stages: { update: [{ label: 'x' }] } }, /stageId/],
            [{ labelCache: { insert: [{ usedInstances: [] }] } }, /name/]
        ])('invalid_section_throws %#', (sections, message) => {
            const patch = { flowId: EDITOR_FLOW_ID, ...sections } as unknown as FlowPatch;
            expect(invalidMessage(() => buildFlowPatchDocument(patch))).toMatch(message);
        });

        it('stage_style_refuses_other_sections', () => {
            expect(invalidMessage(() => buildFlowPatchDocument({ flowId: EDITOR_FLOW_ID, actions: { insert: [EDITOR_ACTION] }, stages: { insert: [EDITOR_STAGE] } }, { style: 'stages' })))
                .toMatch(/only the stages section/);
        });
    });
});

describe('extractInsertedIdentities', () => {
    it('reads_wire_27_acknowledgement', () => {
        expect(extractInsertedIdentities(WIRE_27_RESPONSE)).toEqual({
            ...emptyInsertedIdentities(),
            triggerInstances: [{ sysId: '4b6bbfd593d51b10aacd7bfdfaba108b' }],
            actions: [
                { sysId: '0b6bbfd593d51b10aacd7bfdfaba108f', uiUniqueIdentifier: '4285e9f2-538b-4bf2-8f0a-f1e411ec691a' },
                { sysId: '8f6bbfd593d51b10aacd7bfdfaba1090', uiUniqueIdentifier: 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551' }
            ]
        });
    });

    it('accepts_json_text_and_reads_stage_inserts', () => {
        // wire.jsonl entry 124: the stage patch accepted inside a lease.
        const text = '{"data":{"global":{"snFlowDesigner":{"flow":{"id":"46ab7fd593d51b10aacd7bfdfaba108d","stages":{"inserts":[{"sysId":"a0db335993d51b10aacd7bfdfaba10e7"}]}}}}}}';
        expect(extractInsertedIdentities(text).stages).toEqual([{ sysId: 'a0db335993d51b10aacd7bfdfaba10e7' }]);
    });

    it('walks_an_unexpected_envelope', () => {
        const body = { result: { payload: { flowVariables: { inserts: [{ sysId: 'v1', uiUniqueIdentifier: 'u1' }, { uiUniqueIdentifier: 'no-id' }] } } } };
        expect(extractInsertedIdentities(body).flowVariables).toEqual([{ sysId: 'v1', uiUniqueIdentifier: 'u1' }]);
    });

    it('empty_for_unreadable_reply', () => {
        expect(extractInsertedIdentities('not json')).toEqual(emptyInsertedIdentities());
        expect(extractInsertedIdentities(null)).toEqual(emptyInsertedIdentities());
    });
});

describe('FlowPatchError', () => {
    it('is_recognised_by_duck_type', () => {
        const error = new FlowPatchError('lease_missing', 'x', WIRE_FLOW_ID, ['m']);
        expect(isFlowPatchError(error)).toBe(true);
        expect(error.code).toBe('lease_missing');
        const foreign = Object.assign(new Error('y'), { name: 'FlowPatchError', code: 'lease_mismatch' });
        expect(isFlowPatchError(foreign)).toBe(true);
        expect(isFlowPatchError(Object.assign(new Error('z'), { code: 'lease_missing' }))).toBe(false);
        expect(FLOW_LEASE_MISSING_MARKER).toBe('does not have safe edit record');
    });
});
