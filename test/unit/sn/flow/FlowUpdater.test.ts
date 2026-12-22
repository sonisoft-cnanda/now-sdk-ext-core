/**
 * Unit tests for FlowUpdater (NSE-127). The definition fixture is the Phase 0 spike's draft flow A
 * (wire.jsonl entry 32: `GET /api/now/processflow/flow/a96b7fd5...`), trimmed to the trigger's table,
 * condition and run_on_extended inputs and the two action steps (Log, Update Record); the record row is
 * entry 54, raw values. The condition is set to `active=true` as in the live "edit draft" scenario.
 *
 * Collaborators (lock, ProcessFlow read and patch, version, capture) are replaced on the instance's private
 * fields, so call order is observable and nothing reaches an instance.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
    FlowUpdater,
    FlowUpdateError,
    FlowUpdateTarget,
    FlowChangeSet,
    FlowRuntimeState,
    verifyFlowReadback,
    readFlowRuntimeState,
    compareFlowRuntime
} from '../../../../src/sn/flow/FlowUpdater';
import { FlowAuthoringManager } from '../../../../src/sn/flow/FlowAuthoringManager';
import { FlowVersions } from '../../../../src/sn/flow/FlowVersions';
import { FlowSafeEditError } from '../../../../src/sn/flow/FlowSafeEdit';
import { FlowPatchError } from '../../../../src/sn/flow/authoring/FlowPatchBuilder';
import { FlowVersionError } from '../../../../src/sn/flow/FlowVersions';
import { FlowCaptureError } from '../../../../src/sn/flow/FlowCaptureVerifier';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { FlowPatch } from '../../../../src/sn/flow/authoring/FlowAuthoringModels';
import {
    dropBlankTypeLabel,
    maskInputValues,
    sortInputsByName,
    stripPredicateMetadata,
    withComparableAttributes,
    withoutQueryParse
} from '../../../../src/sn/flow/authoring/FlowReadback';
import { policyRefusal, isPolicyRefusal } from '../../../../src/policy/PolicyRefusal';
import { resetPolicyForTests } from '../../../../src/policy/Policy';

const FLOW_ID = 'a96b7fd593d51b10aacd7bfdfaba1062';
const FLOW_NAME = 'nexspike-flow-20261221041230 A';
const TRIGGER_ID = '4b6bbfd593d51b10aacd7bfdfaba108b';
const LOG_UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';
const UPDATE_UI = 'c9caa899-afae-4a0b-8aa8-fc2a26fdb551';
const NEW_UI = '5c0b7a52-1d3e-4f60-9a8b-7c6d5e4f3a2b';
const NEW_SYS_ID = '1b2c3d4e5f60718293a4b5c6d7e8f90a';
const SUB_UI = '7d6c5b4a-3928-4170-8f5e-4d3c2b1a0f9e';
const AUTOSAVE_ID = '687b331993d51b10aacd7bfdfaba1015';
const UPDATE_SET = '2c3d4e5f60718293a4b5c6d7e8f90a1b';
const UPDATED = '2026-12-21 04:13:00';

type Rec = Record<string, unknown>;

function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function env(value: string): { schemaless: false; schemalessValue: ''; value: string } {
    return { schemaless: false, schemalessValue: '', value };
}

function metadataFor(field: string, operator: string, value: string): Rec {
    return {
        query_parse: {
            predicates: [{
                compound_type: 'or', type: 'compound', subpredicates: [{
                    field_type: 'string', operator, field, value, term: `${field}${operator}${value}`,
                    operator_label: 'is', type: 'comparison'
                }]
            }],
            has_rlq_conditions: false, order_by: [], group_by: []
        }
    };
}

/** wire.jsonl entry 32, trimmed. */
function definition(): Rec {
    return {
        id: FLOW_ID,
        name: FLOW_NAME,
        scope: 'global',
        updated: UPDATED,
        status: 'draft',
        active: false,
        type: 'flow',
        triggerInstances: [{
            id: TRIGGER_ID, flowSysId: FLOW_ID, remoteSysId: '', name: 'Created', displayText: '', deleted: false,
            comment: '', type: 'record_create', triggerDefinitionId: '0abe0db2c3110300bcd3b1e44ff4f5d0', triggerType: 'record',
            outputs: [],
            metadata: metadataFor('active', '=', 'true'),
            inputs: [
                {
                    name: 'condition', value: 'active=true', displayValue: 'active=true',
                    parameter: { id: '66aadea0c31322002841b63b12d3aebf', label: 'Condition', name: 'condition', type: 'conditions', order: 100, mandatory: false, maxsize: 4000, attributes: { wants_to_add_conditions: 'true', modelDependent: 'trigger_inputs' } },
                    displayField: '', scriptActive: false, label: 'Condition', internalType: 'conditions', fromTemplate: false, order: 100, valueSysId: '', mandatory: false
                },
                {
                    name: 'run_on_extended', value: 'false', displayValue: 'false',
                    parameter: { id: '11ffbef2072200103bf10705afd300c2', label: 'Run On Extended Tables', name: 'run_on_extended', type: 'choice', order: 100, mandatory: false, maxsize: 40, choiceOption: '3', defaultValue: 'false', attributes: { advanced: 'true' } },
                    displayField: '', scriptActive: false, label: 'Run On Extended Tables', internalType: 'choice', fromTemplate: false, order: 100, valueSysId: '', mandatory: false
                },
                {
                    name: 'table', value: 'incident', displayValue: 'Incident',
                    parameter: { id: 'cfca92e0c31322002841b63b12d3ae00', label: 'Table', name: 'table', type: 'table_name', order: 1, mandatory: true, maxsize: 80, attributes: { filter_table_source: 'RECORD_WATCHER_RESTRICTED' } },
                    displayField: 'number', scriptActive: false, label: 'Table', internalType: 'table_name', fromTemplate: false, order: 1, valueSysId: '', mandatory: true
                }
            ]
        }],
        actionInstances: [
            {
                id: '0b6bbfd593d51b10aacd7bfdfaba108f', flowSysId: FLOW_ID, order: '1', displayText: '', uiUniqueIdentifier: LOG_UI,
                deleted: false, metadata: {}, parent: '', comment: '', generationSource: '', uiComponentIndex: 0,
                actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8', internalName: 'log', name: 'Log', type: 'action',
                inputs: [
                    { id: '8f4aa006531003003bf1d9109ec587aa', name: 'log_level', value: 'info', displayValue: 'Info', children: [], parameter: { id: '8f4aa006531003003bf1d9109ec587aa', label: 'Level', name: 'log_level', type: 'choice', type_label: 'Choice', order: 0, mandatory: true, attributes: { element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper' } }, displayField: '', scriptActive: false },
                    { id: 'c34aa006531003003bf1d9109ec587c4', name: 'log_message', value: 'nexspike saw {{Created_1.current.number}}', displayValue: 'nexspike saw {{Created_1.current.number}}', children: [], parameter: { id: 'c34aa006531003003bf1d9109ec587c4', label: 'Message', name: 'log_message', type: 'string', type_label: 'String', order: 1, mandatory: true, attributes: { element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper' } }, displayField: '', scriptActive: false }
                ]
            },
            {
                id: '8f6bbfd593d51b10aacd7bfdfaba1090', flowSysId: FLOW_ID, order: '2', displayText: '', uiUniqueIdentifier: UPDATE_UI,
                deleted: false, metadata: {}, parent: '', comment: '', generationSource: '', uiComponentIndex: 0,
                actionTypeSysId: 'baf174c8c3c232002841b63b12d3aee4', internalName: 'update_record', name: 'Update Record', type: 'action',
                inputs: [
                    { id: 'e3d270ccc3c632002841b63b12d3ae98', name: 'record', value: '{{Created_1.current}}', displayValue: '', children: [], parameter: { id: 'e3d270ccc3c632002841b63b12d3ae98', name: 'record', type: 'document_id', attributes: { element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper' } }, displayField: '', scriptActive: false },
                    { id: 'e7d270ccc3c632002841b63b12d3ae8b', name: 'values', value: 'description=flow ran', displayValue: 'description=flow ran', children: [], parameter: { id: 'e7d270ccc3c632002841b63b12d3ae8b', name: 'values', type: 'template_value', attributes: { element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper' } }, displayField: '', scriptActive: false },
                    { id: '1fd27c8cc3c632002841b63b12d3aeb9', name: 'table_name', value: 'incident', displayValue: 'incident', children: [], parameter: { id: '1fd27c8cc3c632002841b63b12d3aeb9', name: 'table_name', type: 'table_name', attributes: { element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper', is_scriptable: 'false' } }, displayField: '', scriptActive: false }
                ]
            }
        ],
        flowLogicInstances: [],
        subFlowInstances: [],
        flowVariables: [],
        inputs: [{ id: '736bffd593d51b10aacd7bfdfaba104a', label: 'Record', name: 'current', type: 'document_id' }],
        outputs: [],
        stages: {},
        labelCacheAsJsonString: JSON.stringify([
            { name: 'Created_1.current', label: 'Trigger - Created➛Current', type: 'document_id', base_type: 'document_id', usedInstances: { [UPDATE_UI]: ['record'] } },
            { name: 'Created_1.current.number', label: 'Trigger - Created➛Current➛Number', type: 'string', base_type: 'string', usedInstances: { [LOG_UI]: ['log_message'] } }
        ]),
        security: { can_read: true, can_write: true }
    };
}

function trigger(def: Rec): Rec {
    return (def['triggerInstances'] as Rec[])[0];
}
function triggerInput(def: Rec, name: string): Rec {
    return (trigger(def)['inputs'] as Rec[]).find(input => input['name'] === name);
}
function action(def: Rec, uiId: string): Rec {
    return (def['actionInstances'] as Rec[]).find(step => step['uiUniqueIdentifier'] === uiId);
}
function actionInput(def: Rec, uiId: string, name: string): Rec {
    return (action(def, uiId)['inputs'] as Rec[]).find(input => input['name'] === name);
}

/** The live scenario's change: trigger condition `active=true` to `priority=1` (the updated trigger). */
function conditionPatch(condition = 'priority=1'): FlowPatch {
    return {
        flowId: FLOW_ID,
        triggerInstances: {
            update: [{
                id: TRIGGER_ID,
                inputs: [{ name: 'condition', displayField: '', scriptActive: false, value: env(condition), displayValue: env(condition) }],
                metadata: '{}'
            }]
        }
    };
}

/** What the instance stores for {@link conditionPatch}. */
function afterCondition(condition = 'priority=1', field = 'priority', value = '1'): Rec {
    const after = definition();
    after['updated'] = '2026-12-21 04:20:00';
    const input = triggerInput(after, 'condition');
    input['value'] = condition;
    input['displayValue'] = condition;
    trigger(after)['metadata'] = metadataFor(field, '=', value);
    return after;
}

function logLevelPatch(level = 'warn'): FlowPatch {
    return { flowId: FLOW_ID, actions: { update: [{ uiUniqueIdentifier: LOG_UI, type: 'action', inputs: [{ name: 'log_level', value: env(level) }] }] } };
}

function afterLogLevel(level = 'warn', display = 'Warning'): Rec {
    const after = definition();
    const input = actionInput(after, LOG_UI, 'log_level');
    input['value'] = level;
    input['displayValue'] = display;
    return after;
}

function insertPatch(): FlowPatch {
    return {
        flowId: FLOW_ID,
        actions: {
            insert: [{
                actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8', flowSysId: FLOW_ID, generationSource: '', type: 'action',
                order: '3', parent: '', uiUniqueIdentifier: NEW_UI, parentUiId: '', metadata: '{}',
                inputs: [{
                    id: '8f4aa006531003003bf1d9109ec587aa', name: 'log_level', children: [], displayField: '', scriptActive: false,
                    parameter: { id: '8f4aa006531003003bf1d9109ec587aa', name: 'log_level', type: 'choice' },
                    value: env('info'), displayValue: env('info')
                }]
            }]
        }
    };
}

function afterInsert(savedSysId = NEW_SYS_ID): Rec {
    const after = definition();
    (after['actionInstances'] as Rec[]).push({
        id: savedSysId, flowSysId: FLOW_ID, order: '3', uiUniqueIdentifier: NEW_UI, parent: '', metadata: {},
        actionTypeSysId: '0e0ae8c2531003003bf1d9109ec587c8', name: 'Log', type: 'action',
        inputs: [{ id: '8f4aa006531003003bf1d9109ec587aa', name: 'log_level', value: 'info', displayValue: 'Info', children: [], displayField: '', scriptActive: false,
            parameter: { id: '8f4aa006531003003bf1d9109ec587aa', name: 'log_level', type: 'choice' } }]
    });
    return after;
}

function insertResponse(sysId = NEW_SYS_ID): Rec {
    return { data: { global: { snFlowDesigner: { flow: {
        triggerInstances: { updates: [] }, actions: { inserts: [{ sysId, uiUniqueIdentifier: NEW_UI }], updates: [] }, stages: { inserts: [] }
    } } } } };
}

const ACK = { data: { global: { snFlowDesigner: { flow: { triggerInstances: { updates: [TRIGGER_ID] }, actions: { updates: [] }, stages: { inserts: [] } } } } } };

function target(over: Partial<FlowUpdateTarget> = {}): FlowUpdateTarget {
    return {
        sysId: FLOW_ID, name: FLOW_NAME, scope: 'global', type: 'flow', active: false, status: 'draft', draft: true,
        updatedOn: UPDATED, masterSnapshot: '', latestSnapshot: '', versionRecord: AUTOSAVE_ID, ...over
    };
}

function mismatch(fn: () => void): FlowUpdateError {
    try {
        fn();
    } catch (error) {
        expect(error).toBeInstanceOf(FlowUpdateError);
        expect((error as FlowUpdateError).code).toBe('readback_mismatch');
        return error as FlowUpdateError;
    }
    throw new Error('expected readback_mismatch');
}

const instance = {
    getAlias: () => 'test-instance',
    getHost: () => 'https://example.service-now.com'
} as unknown as ServiceNowInstance;

// ================================================================
// Engine harness
// ================================================================

interface Harness {
    updater: FlowUpdater;
    calls: string[];
    authoring: { applyFlowPatch: jest.Mock; readFlowDefinition: jest.Mock };
    safeEdit: { withEdit: jest.Mock };
    versions: { createVerified: jest.Mock };
    capture: { resolveContext: jest.Mock; verify: jest.Mock };
}

const CONTEXT = {
    intended: { sysId: UPDATE_SET, name: 'NSE-127', state: 'in progress', application: 'global' },
    effective: { sysId: UPDATE_SET, name: 'NSE-127' },
    aligned: true as const
};
const VERSION = { sysId: AUTOSAVE_ID, flow: FLOW_ID, type: 'Autosave', createdOn: '2026-12-21 04:20:03', updatedOn: '2026-12-21 04:20:03' };

function harness(after: Rec = afterCondition(), response: unknown = ACK): Harness {
    const calls: string[] = [];
    const updater = new FlowUpdater(instance);
    const authoring = {
        applyFlowPatch: jest.fn(async () => {
            calls.push('patch');
            return { success: true, outcome: 'saved', inserted: { triggerInstances: [], actions: [], flowLogics: [], subflows: [], flowVariables: [], inputs: [], outputs: [], stages: [] }, rawResponse: response };
        }),
        readFlowDefinition: jest.fn(async () => {
            calls.push('read-back');
            return { success: true, definition: after };
        })
    };
    const safeEdit = {
        withEdit: jest.fn(async (_id: string, _updated: string, operation: (lease: unknown) => Promise<unknown>) => {
            calls.push('lock');
            try {
                return await operation({ flowSysId: FLOW_ID, kind: 'acquired', obtainedAt: 'now' });
            } finally {
                calls.push('release');
            }
        })
    };
    const versions = { createVerified: jest.fn(async () => { calls.push('version'); return { version: VERSION, rawResponse: '' }; }) };
    const capture = {
        resolveContext: jest.fn(async () => { calls.push('context'); return CONTEXT; }),
        verify: jest.fn(async () => {
            calls.push('capture');
            return { status: 'captured', flowSysId: FLOW_ID, updateSetSysId: UPDATE_SET, expectedVersionSysId: AUTOSAVE_ID, attempts: 1, records: [] };
        })
    };
    const internals = updater as unknown as Record<string, unknown>;
    internals['_authoring'] = authoring;
    internals['_safeEdit'] = safeEdit;
    internals['_versions'] = versions;
    internals['_capture'] = capture;
    return { updater, calls, authoring, safeEdit, versions, capture } as unknown as Harness;
}

async function rejection(promise: Promise<unknown>): Promise<FlowUpdateError> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(FlowUpdateError);
        return error as FlowUpdateError;
    }
    throw new Error('expected a FlowUpdateError');
}

beforeEach(() => {
    jest.restoreAllMocks();
    resetPolicyForTests();
});

// ================================================================
// resolveTarget
// ================================================================

describe('FlowUpdater.resolveTarget', () => {
    function rowsReply(rows: unknown[], status = 200): unknown {
        return { status, data: { result: rows }, bodyObject: { result: rows }, headers: {}, statusText: 'OK', config: {} };
    }
    /** wire.jsonl entry 54, as display_value=all cells. */
    function row(over: Rec = {}): Rec {
        const cell = (value: string, display = value): Rec => ({ value, display_value: display });
        return {
            sys_id: cell(FLOW_ID), name: cell(FLOW_NAME), sys_scope: cell('global', 'Global'), active: cell('false'), status: cell('draft', 'Draft'),
            type: cell('flow', 'Flow'), sys_updated_on: cell(UPDATED, '2026-12-20 20:13:00'), master_snapshot: cell(''), latest_snapshot: cell(''),
            version_record: cell(AUTOSAVE_ID), version: cell('2'), ...over
        };
    }

    it('resolves a sys_id with one exact Table API read and raw values', async () => {
        const get = jest.spyOn(TableAPIRequest.prototype, 'get').mockResolvedValue(rowsReply([row()]) as never);
        const resolved = await new FlowUpdater(instance).resolveTarget(FLOW_ID);
        expect(get).toHaveBeenCalledTimes(1);
        expect(get.mock.calls[0][0]).toBe('sys_hub_flow');
        expect(get.mock.calls[0][1]).toEqual({
            sysparm_query: `sys_id=${FLOW_ID}`, sysparm_limit: '2', sysparm_display_value: 'all',
            sysparm_fields: 'sys_id,name,sys_scope,scope,active,status,type,sys_updated_on,master_snapshot,latest_snapshot,version_record,version',
            sysparm_exclude_reference_link: 'true'
        });
        expect(resolved).toEqual(target());
    });

    it('resolves an exact name with name=<name>', async () => {
        const get = jest.spyOn(TableAPIRequest.prototype, 'get').mockResolvedValue(rowsReply([row()]) as never);
        await new FlowUpdater(instance).resolveTarget(FLOW_NAME);
        expect((get.mock.calls[0][1] as Rec)['sysparm_query']).toBe(`name=${FLOW_NAME}`);
    });

    it.each([['a^b'], ['a=b'], ['line\nbreak'], ['javascript:alert(1)'], ['  ']])('refuses the name %j before sending', async (name) => {
        const get = jest.spyOn(TableAPIRequest.prototype, 'get');
        const error = await rejection(new FlowUpdater(instance).resolveTarget(name));
        expect(error.code).toBe('invalid_input');
        expect(get).not.toHaveBeenCalled();
    });

    it('zero rows is flow_not_found, two rows is flow_ambiguous', async () => {
        jest.spyOn(TableAPIRequest.prototype, 'get').mockResolvedValueOnce(rowsReply([]) as never)
            .mockResolvedValueOnce(rowsReply([row(), row({ sys_id: { value: NEW_SYS_ID } })]) as never);
        const updater = new FlowUpdater(instance);
        expect((await rejection(updater.resolveTarget(FLOW_NAME))).code).toBe('flow_not_found');
        expect((await rejection(updater.resolveTarget(FLOW_NAME))).code).toBe('flow_ambiguous');
    });

    it('a row whose name only matches case-insensitively is flow_not_found', async () => {
        jest.spyOn(TableAPIRequest.prototype, 'get').mockResolvedValue(rowsReply([row({ name: { value: FLOW_NAME.toUpperCase() } })]) as never);
        expect((await rejection(new FlowUpdater(instance).resolveTarget(FLOW_NAME))).code).toBe('flow_not_found');
    });

    it('no sys_scope and no scope is scope_unknown; a published row reports draft false', async () => {
        jest.spyOn(TableAPIRequest.prototype, 'get')
            .mockResolvedValueOnce(rowsReply([row({ sys_scope: { value: '' } })]) as never)
            .mockResolvedValueOnce(rowsReply([row({ status: { value: 'published' }, active: { value: 'true' }, master_snapshot: { value: NEW_SYS_ID } })]) as never);
        const updater = new FlowUpdater(instance);
        expect((await rejection(updater.resolveTarget(FLOW_ID))).code).toBe('scope_unknown');
        const published = await updater.resolveTarget(FLOW_ID);
        expect(published).toMatchObject({ active: true, status: 'published', draft: false, masterSnapshot: NEW_SYS_ID });
    });

    it('a failed read is record_unreadable; a policy refusal passes through unchanged', async () => {
        const refusal = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'deny' } as never);
        jest.spyOn(TableAPIRequest.prototype, 'get')
            .mockRejectedValueOnce(new Error('Error during request. Status: 500 Body: {}'))
            .mockRejectedValueOnce(refusal);
        const updater = new FlowUpdater(instance);
        expect((await rejection(updater.resolveTarget(FLOW_ID))).code).toBe('record_unreadable');
        await expect(updater.resolveTarget(FLOW_ID)).rejects.toBe(refusal);
    });
});

// ================================================================
// readDefinition
// ================================================================

describe('FlowUpdater.readDefinition', () => {
    function withReads(...definitions: Rec[]): { updater: FlowUpdater; read: jest.Mock } {
        const h = harness();
        h.authoring.readFlowDefinition.mockReset();
        for (const def of definitions) h.authoring.readFlowDefinition.mockResolvedValueOnce({ success: true, definition: def } as never);
        return { updater: h.updater, read: h.authoring.readFlowDefinition };
    }

    it('returns the definition after one read when updated matches the record', async () => {
        const { updater, read } = withReads(definition());
        expect((await updater.readDefinition(target()))['id']).toBe(FLOW_ID);
        expect(read).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledWith(FLOW_ID, 'global');
    });

    it('draft with a definition older than its record after two reads is definition_stale, zero writes', async () => {
        const old = { ...definition(), updated: '2026-12-21 04:12:49' };
        const h = harness();
        h.authoring.readFlowDefinition.mockReset();
        h.authoring.readFlowDefinition.mockResolvedValue({ success: true, definition: old } as never);
        const error = await rejection(h.updater.readDefinition(target()));
        expect(error.code).toBe('definition_stale');
        expect(h.authoring.readFlowDefinition).toHaveBeenCalledTimes(2);
        expect(h.safeEdit.withEdit).not.toHaveBeenCalled();
        expect(h.authoring.applyFlowPatch).not.toHaveBeenCalled();
        expect(h.versions.createVerified).not.toHaveBeenCalled();
    });

    it('a second read that matches is used', async () => {
        const { updater, read } = withReads({ ...definition(), updated: '2026-12-21 04:12:49' }, definition());
        expect((await updater.readDefinition(target()))['updated']).toBe(UPDATED);
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('a non-draft keeps the second read even when it still differs', async () => {
        const older = { ...definition(), updated: '2026-12-21 04:12:49' };
        const { updater } = withReads(older, older);
        const def = await updater.readDefinition(target({ draft: false, active: true, status: 'published' }));
        expect(def['updated']).toBe('2026-12-21 04:12:49');
    });

    it('another scope is scope_mismatch; a failed read is definition_unreadable', async () => {
        const h = harness();
        h.authoring.readFlowDefinition.mockReset();
        h.authoring.readFlowDefinition
            .mockResolvedValueOnce({ success: false, definition: { ...definition(), scope: NEW_SYS_ID }, errorMessage: 'returned scope' } as never)
            .mockResolvedValueOnce({ success: false, errorMessage: 'HTTP 500' } as never);
        expect((await rejection(h.updater.readDefinition(target()))).code).toBe('scope_mismatch');
        expect((await rejection(h.updater.readDefinition(target()))).code).toBe('definition_unreadable');
    });
});

// ================================================================
// apply
// ================================================================

describe('FlowUpdater.apply', () => {
    it('order of calls is context, lock, patch, read-back, version, release, capture', async () => {
        const h = harness();
        const result = await h.updater.apply(target(), definition(), conditionPatch());
        expect(h.calls).toEqual(['context', 'lock', 'patch', 'read-back', 'version', 'release', 'capture']);
        expect(h.safeEdit.withEdit.mock.calls[0][0]).toBe(FLOW_ID);
        expect(h.safeEdit.withEdit.mock.calls[0][1]).toBe(UPDATED);
        expect(h.authoring.applyFlowPatch.mock.calls[0][2]).toEqual({ style: 'update', operationLabel: 'flow update patch' });
        expect(h.versions.createVerified).toHaveBeenCalledWith({ flowSysId: FLOW_ID, scope: 'global', type: 'Autosave', annotation: 'nex flow update' });
        expect(h.capture.verify.mock.calls[0][0]).toEqual({ flowSysId: FLOW_ID, versionSysId: AUTOSAVE_ID, updateSetSysId: UPDATE_SET });
        expect(result).toMatchObject({ preview: false, unchanged: false, version: VERSION, lock: 'released', capture: { status: 'captured' }, captureContext: CONTEXT });
        expect(result.patchDocument).toContain('triggerInstances: {update: [{id: "4b6bbfd593d51b10aacd7bfdfaba108b"');
    });

    it('sends exactly one patch and never retries it', async () => {
        const h = harness(afterCondition('priority=1', 'priority', '2'));
        const error = await rejection(h.updater.apply(target(), definition(), conditionPatch()));
        expect(error.code).toBe('update_incomplete');
        expect(h.authoring.applyFlowPatch).toHaveBeenCalledTimes(1);
    });

    it('preview returns the plan and sends no lock, patch or version', async () => {
        const h = harness();
        const result = await h.updater.apply(target(), definition(), conditionPatch(), { preview: true });
        expect(result).toMatchObject({ preview: true, unchanged: false, version: null, lock: 'not_acquired' });
        expect(result.patchDocument).toContain('mutation { global { snFlowDesigner { flow(flowPatch:');
        expect(h.calls).toEqual([]);
    });

    it('an empty patch is unchanged and sends nothing', async () => {
        const h = harness();
        const result = await h.updater.apply(target(), definition(), { flowId: FLOW_ID, actions: { update: [] } });
        expect(result).toMatchObject({ unchanged: true, version: null, lock: 'not_acquired' });
        expect(h.calls).toEqual([]);
    });

    it('accepts a FlowChangeSet as well as a bare patch', async () => {
        const h = harness();
        const changes: FlowChangeSet = { patch: conditionPatch() };
        await h.updater.apply(target(), definition(), changes);
        expect(h.calls).toContain('version');
    });

    it('patch errors array is patch_rejected at stage validated', async () => {
        const h = harness();
        h.authoring.applyFlowPatch.mockResolvedValue({ success: false, outcome: 'rejected', inserted: {}, errorMessage: 'ServiceNow rejected flow update patch; nothing was saved. WrongType' } as never);
        const error = await rejection(h.updater.apply(target(), definition(), conditionPatch()));
        expect(error.code).toBe('patch_rejected');
        expect(error.stage).toBe('validated');
        expect(error.lock).toBe('released');
        expect(h.calls).toEqual(['context', 'lock', 'release']);
    });

    it('a missing safe-edit record is patch_rejected', async () => {
        const h = harness();
        h.authoring.applyFlowPatch.mockRejectedValue(new FlowPatchError('lease_missing', 'does not have safe edit record', FLOW_ID) as never);
        expect((await rejection(h.updater.apply(target(), definition(), conditionPatch()))).code).toBe('patch_rejected');
    });

    it('an unknown patch outcome is update_incomplete at stage validated', async () => {
        const h = harness();
        h.authoring.applyFlowPatch.mockResolvedValue({ success: false, outcome: 'unknown', inserted: {}, errorMessage: 'timeout' } as never);
        const error = await rejection(h.updater.apply(target(), definition(), conditionPatch()));
        expect(error.code).toBe('update_incomplete');
        expect(error.stage).toBe('validated');
        expect(error.message).toContain('Changes may already be persisted');
    });

    it('failure after patch is update_incomplete with the last completed stage and the lock is released', async () => {
        const h = harness();
        const cause = new FlowVersionError('version_not_read_back', { flowSysId: FLOW_ID });
        h.versions.createVerified.mockImplementation((async () => { h.calls.push('version'); throw cause; }) as never);
        const error = await rejection(h.updater.apply(target(), definition(), conditionPatch()));
        expect(error.code).toBe('update_incomplete');
        expect(error.stage).toBe('definition_verified');
        expect((error as Error & { cause?: unknown }).cause).toBe(cause);
        expect(error.lock).toBe('released');
        expect(h.calls).toEqual(['context', 'lock', 'patch', 'read-back', 'version', 'release']);
        expect(h.capture.verify).not.toHaveBeenCalled();
    });

    it('a read-back mismatch is update_incomplete at patch_acknowledged with the component path', async () => {
        const after = afterCondition();
        triggerInput(after, 'run_on_extended')['value'] = 'true';
        const h = harness(after);
        const error = await rejection(h.updater.apply(target(), definition(), conditionPatch()));
        expect(error.code).toBe('update_incomplete');
        expect(error.stage).toBe('patch_acknowledged');
        expect(error.path).toBe(`triggerInstances[${TRIGGER_ID}].inputs.run_on_extended`);
        expect(((error as Error & { cause?: unknown }).cause as FlowUpdateError).code).toBe('readback_mismatch');
        expect(h.versions.createVerified).not.toHaveBeenCalled();
    });

    it('an unreadable read-back is update_incomplete at patch_acknowledged', async () => {
        const h = harness();
        h.authoring.readFlowDefinition.mockResolvedValue({ success: false, errorMessage: 'HTTP 500' } as never);
        const error = await rejection(h.updater.apply(target(), definition(), conditionPatch()));
        expect(error).toMatchObject({ code: 'update_incomplete', stage: 'patch_acknowledged', lock: 'released' });
    });

    it.each([
        ['active', { active: true, draft: false }],
        ['published', { status: 'published', draft: false }],
        ['a master snapshot', { masterSnapshot: NEW_SYS_ID }]
    ])('refuses a flow with %s as flow_published before anything', async (_label, over) => {
        const h = harness();
        const error = await rejection(h.updater.apply(target(over as Partial<FlowUpdateTarget>), definition(), conditionPatch()));
        expect(error.code).toBe('flow_published');
        expect(error.message).toContain('NSE-129');
        expect(h.calls).toEqual([]);
    });

    it('a capture context failure is capture_context_refused with no lock', async () => {
        const h = harness();
        h.capture.resolveContext.mockRejectedValue(new FlowCaptureError('default_update_set') as never);
        expect((await rejection(h.updater.apply(target(), definition(), conditionPatch()))).code).toBe('capture_context_refused');
        expect(h.safeEdit.withEdit).not.toHaveBeenCalled();
    });

    it('requireCaptureContext false skips the context and the capture check with a warning', async () => {
        const h = harness();
        const result = await h.updater.apply(target(), definition(), conditionPatch(), { requireCaptureContext: false });
        expect(h.calls).toEqual(['lock', 'patch', 'read-back', 'version', 'release']);
        expect(result.capture).toBeUndefined();
        expect(result.warnings[0]).toContain('requireCaptureContext');
    });

    it('a capture status other than captured is a warning, not a failure', async () => {
        const h = harness();
        h.capture.verify.mockResolvedValue({ status: 'missing', diagnosis: 'not captured yet' } as never);
        const result = await h.updater.apply(target(), definition(), conditionPatch(), { capturePolls: 3, capturePollDelayMs: 0 });
        expect(result.warnings).toContain('not captured yet');
        expect(h.capture.verify.mock.calls[0][0]).toMatchObject({ polls: 3, pollDelayMs: 0 });
    });

    it('an existing edit session is lock_refused and nothing is patched', async () => {
        const h = harness();
        h.safeEdit.withEdit.mockRejectedValue(new FlowSafeEditError('session_exists', FLOW_ID, 'existing session') as never);
        const error = await rejection(h.updater.apply(target(), definition(), conditionPatch()));
        expect(error).toMatchObject({ code: 'lock_refused', lock: 'not_acquired' });
        expect(h.authoring.applyFlowPatch).not.toHaveBeenCalled();
    });

    it('a stale upsert is definition_stale with the lock released', async () => {
        const h = harness();
        h.safeEdit.withEdit.mockRejectedValue(new FlowSafeEditError('stale', FLOW_ID, 'stale') as never);
        expect(await rejection(h.updater.apply(target(), definition(), conditionPatch()))).toMatchObject({ code: 'definition_stale', lock: 'released' });
    });

    it('a release failure after a saved update is update_incomplete at autosave_verified with lock release_failed', async () => {
        const h = harness();
        h.safeEdit.withEdit.mockImplementation((async (_id: string, _u: string, operation: (lease: unknown) => Promise<unknown>) => {
            await operation({ flowSysId: FLOW_ID, kind: 'acquired', obtainedAt: 'now' });
            throw new FlowSafeEditError('release_failed', FLOW_ID, 'release not confirmed');
        }) as never);
        const error = await rejection(h.updater.apply(target(), definition(), conditionPatch()));
        expect(error).toMatchObject({ code: 'update_incomplete', stage: 'autosave_verified', lock: 'release_failed' });
    });

    it('a release failure after a failed update keeps the update error and reports release_failed', async () => {
        const h = harness();
        h.versions.createVerified.mockRejectedValue(new Error('boom') as never);
        h.safeEdit.withEdit.mockImplementation((async (_id: string, _u: string, operation: (lease: unknown) => Promise<unknown>) => {
            try {
                return await operation({ flowSysId: FLOW_ID, kind: 'acquired', obtainedAt: 'now' });
            } catch (failure) {
                throw new FlowSafeEditError('release_failed', FLOW_ID, 'release failed', { cause: failure, operationError: failure, releaseError: new Error('x') });
            }
        }) as never);
        const error = await rejection(h.updater.apply(target(), definition(), conditionPatch()));
        expect(error).toMatchObject({ code: 'update_incomplete', stage: 'definition_verified', lock: 'release_failed' });
    });

    it('a policy refusal from the patch passes through unchanged', async () => {
        const h = harness();
        const refusal = policyRefusal({ allowed: false, verbs: ['write'], decidingLayer: 'read-only' } as never);
        h.authoring.applyFlowPatch.mockRejectedValue(refusal as never);
        let thrown: unknown;
        try {
            await h.updater.apply(target(), definition(), conditionPatch());
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBe(refusal);
        expect(isPolicyRefusal(thrown)).toBe(true);
    });

    it.each([
        ['an unknown action input', { flowId: FLOW_ID, actions: { update: [{ uiUniqueIdentifier: LOG_UI, type: 'action', inputs: [{ name: 'nope', value: env('x') }] }] } }],
        ['an unknown action', { flowId: FLOW_ID, actions: { update: [{ uiUniqueIdentifier: NEW_UI, type: 'action', inputs: [{ name: 'log_level', value: env('x') }] }] } }],
        ['a delete of an unknown step', { flowId: FLOW_ID, actions: { delete: [NEW_SYS_ID] } }],
        ['a condition outside the simple subset', conditionPatch('active=true^priority=1')],
        ['an unknown trigger input', { flowId: FLOW_ID, triggerInstances: { update: [{ id: TRIGGER_ID, inputs: [{ name: 'nope', displayField: '', scriptActive: false, value: env('x'), displayValue: env('x') }] }] } }],
        ['another flow id', { ...conditionPatch(), flowId: NEW_SYS_ID }],
        ['a duplicate order', { ...insertPatch(), actions: { insert: [{ ...insertPatch().actions.insert[0], order: '2' }] } }]
    ])('refuses %s as invalid_input before anything is sent', async (_label, patch) => {
        const h = harness();
        const error = await rejection(h.updater.apply(target(), definition(), patch as FlowPatch));
        expect(error.code).toBe('invalid_input');
        expect(h.calls).toEqual([]);
    });

    it('a definition older than the target record is definition_stale before anything', async () => {
        const h = harness();
        const error = await rejection(h.updater.apply(target(), { ...definition(), updated: '2026-12-21 04:12:49' }, conditionPatch()));
        expect(error.code).toBe('definition_stale');
        expect(h.calls).toEqual([]);
    });

    it('refuses an annotation with control characters before anything', async () => {
        const h = harness();
        expect((await rejection(h.updater.apply(target(), definition(), conditionPatch(), { annotation: 'a\nb' }))).code).toBe('invalid_input');
        expect(h.calls).toEqual([]);
    });
});

// ================================================================
// verifyFlowReadback (pure)
// ================================================================

describe('verifyFlowReadback', () => {
    describe('trigger condition', () => {
        it('a changed condition with matching derived predicate metadata passes', () => {
            expect(() => verifyFlowReadback(definition(), afterCondition(), conditionPatch(), ACK)).not.toThrow();
        });

        it('changed trigger condition requires matching predicate metadata', () => {
            const error = mismatch(() => verifyFlowReadback(definition(), afterCondition('priority=1', 'priority', '2'), conditionPatch(), ACK));
            expect(error.path).toBe(`triggerInstances[${TRIGGER_ID}].metadata`);
        });

        it('reads the term from value before term', () => {
            const after = afterCondition();
            const predicate = ((trigger(after)['metadata'] as Rec)['query_parse'] as Rec)['predicates'] as Rec[];
            const comparison = (predicate[0]['subpredicates'] as Rec[])[0];
            comparison['value'] = '2';
            comparison['term'] = '1';
            mismatch(() => verifyFlowReadback(definition(), after, conditionPatch(), ACK));
        });

        it('widened: metadata outside the predicates must not change', () => {
            const after = afterCondition();
            ((trigger(after)['metadata'] as Rec)['query_parse'] as Rec)['has_rlq_conditions'] = true;
            expect(mismatch(() => verifyFlowReadback(definition(), after, conditionPatch(), ACK)).path).toBe(`triggerInstances[${TRIGGER_ID}].metadata`);
        });

        it('a requested value that did not persist fails', () => {
            const after = afterCondition();
            triggerInput(after, 'condition')['value'] = 'active=true';
            expect(mismatch(() => verifyFlowReadback(definition(), after, conditionPatch(), ACK)).path).toBe(`triggerInstances[${TRIGGER_ID}].inputs.condition`);
        });

        it('an omitted trigger input that changed fails', () => {
            const after = afterCondition();
            triggerInput(after, 'run_on_extended')['displayValue'] = 'False';
            expect(mismatch(() => verifyFlowReadback(definition(), after, conditionPatch(), ACK)).path).toBe(`triggerInstances[${TRIGGER_ID}].inputs.run_on_extended`);
        });

        it('another trigger field that changed fails', () => {
            const after = afterCondition();
            trigger(after)['triggerDefinitionId'] = NEW_SYS_ID;
            expect(mismatch(() => verifyFlowReadback(definition(), after, conditionPatch(), ACK)).path).toBe(`triggerInstances[${TRIGGER_ID}]`);
        });

        it('a changed input count fails', () => {
            const after = afterCondition();
            (trigger(after)['inputs'] as Rec[]).pop();
            mismatch(() => verifyFlowReadback(definition(), after, conditionPatch(), ACK));
        });

        it('type_label materialized as an empty string on the changed input passes', () => {
            const after = afterCondition();
            (triggerInput(after, 'condition')['parameter'] as Rec)['type_label'] = '';
            expect(() => verifyFlowReadback(definition(), after, conditionPatch(), ACK)).not.toThrow();
        });

        it('widened: a non-empty type_label, another blank field, or a blank type_label on an omitted input fails', () => {
            const named = afterCondition();
            (triggerInput(named, 'condition')['parameter'] as Rec)['type_label'] = 'Conditions';
            mismatch(() => verifyFlowReadback(definition(), named, conditionPatch(), ACK));
            const other = afterCondition();
            (triggerInput(other, 'condition')['parameter'] as Rec)['hint'] = '';
            mismatch(() => verifyFlowReadback(definition(), other, conditionPatch(), ACK));
            const omitted = afterCondition();
            (triggerInput(omitted, 'run_on_extended')['parameter'] as Rec)['type_label'] = '';
            mismatch(() => verifyFlowReadback(definition(), omitted, conditionPatch(), ACK));
        });

        it('triggerInstances (omitted) when the patch did not touch the trigger', () => {
            const after = afterLogLevel();
            triggerInput(after, 'condition')['value'] = 'priority=1';
            expect(mismatch(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK)).path).toBe('triggerInstances (omitted)');
        });
    });

    describe('action inputs', () => {
        it('Info versus info display value passes', () => {
            expect(() => verifyFlowReadback(definition(), afterLogLevel('warn', 'Warning'), logLevelPatch('warn'), ACK)).not.toThrow();
        });

        it('widened: the raw value must equal the request, and an omitted input keeps its display value', () => {
            expect(mismatch(() => verifyFlowReadback(definition(), afterLogLevel('error', 'warn'), logLevelPatch('warn'), ACK)).path)
                .toBe(`actions[${LOG_UI}].inputs.log_level`);
            const after = afterLogLevel();
            actionInput(after, LOG_UI, 'log_message')['displayValue'] = 'changed';
            expect(mismatch(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK)).path).toBe(`actions[${LOG_UI}].inputs.log_message`);
        });

        it('inputs returned in another order still pass', () => {
            const after = afterLogLevel();
            (action(after, LOG_UI)['inputs'] as Rec[]).reverse();
            expect(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK)).not.toThrow();
        });

        it('widened: an unchanged step whose inputs come back reordered fails', () => {
            const after = afterLogLevel();
            (action(after, UPDATE_UI)['inputs'] as Rec[]).reverse();
            expect(mismatch(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK)).path).toBe(`actions[${UPDATE_UI}].inputs`);
        });

        it('attributes in another key order pass', () => {
            const after = afterLogLevel();
            const parameter = actionInput(after, UPDATE_UI, 'table_name')['parameter'] as Rec;
            parameter['attributes'] = 'is_scriptable=false,element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper';
            expect(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK)).not.toThrow();
        });

        it('widened: a changed attribute value fails', () => {
            const after = afterLogLevel();
            (actionInput(after, UPDATE_UI, 'table_name')['parameter'] as Rec)['attributes'] = { element_mapping_provider: 'com.glide.flow_design.action.data.FlowDesignVariableMapper', is_scriptable: 'true' };
            expect(mismatch(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK)).path).toBe(`actions[${UPDATE_UI}].inputs.table_name`);
        });

        it('an omitted action whose input changed fails preservation', () => {
            const after = afterLogLevel();
            actionInput(after, UPDATE_UI, 'values')['value'] = 'description=something else';
            expect(mismatch(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK)).path).toBe(`actions[${UPDATE_UI}].inputs.values`);
        });

        it('an omitted field of the updated action that changed fails', () => {
            const after = afterLogLevel();
            action(after, LOG_UI)['order'] = '5';
            expect(mismatch(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK)).path).toBe(`actions[${LOG_UI}]`);
        });

        it('a changed conditions input ignores metadata.query_parse only', () => {
            const before = definition();
            const step = action(before, UPDATE_UI);
            step['metadata'] = { query_parse: { predicates: [1] }, keep: 'x' };
            (actionInput(before, UPDATE_UI, 'values')['parameter'] as Rec)['type'] = 'conditions';
            const patch: FlowPatch = { flowId: FLOW_ID, actions: { update: [{ uiUniqueIdentifier: UPDATE_UI, type: 'action', inputs: [{ name: 'values', value: env('priority=2') }] }] } };
            const after = clone(before);
            actionInput(after, UPDATE_UI, 'values')['value'] = 'priority=2';
            actionInput(after, UPDATE_UI, 'values')['displayValue'] = 'priority=2';
            action(after, UPDATE_UI)['metadata'] = { query_parse: { predicates: [2] }, keep: 'x' };
            expect(() => verifyFlowReadback(before, after, patch, ACK)).not.toThrow();
            const widened = clone(after);
            action(widened, UPDATE_UI)['metadata'] = { query_parse: { predicates: [2] }, keep: 'y' };
            expect(mismatch(() => verifyFlowReadback(before, widened, patch, ACK)).path).toBe(`actions[${UPDATE_UI}]`);
            const unchangedCondition = clone(before);
            action(unchangedCondition, UPDATE_UI)['metadata'] = { query_parse: { predicates: [2] }, keep: 'x' };
            mismatch(() => verifyFlowReadback(before, unchangedCondition, logLevelPatch(), ACK));
        });
    });

    describe('inserted identity', () => {
        it('an inserted action acknowledged and saved with the same sysId passes', () => {
            expect(() => verifyFlowReadback(definition(), afterInsert(), insertPatch(), insertResponse())).not.toThrow();
        });

        it('inserted action whose sysId differs from the acknowledgement fails', () => {
            const error = mismatch(() => verifyFlowReadback(definition(), afterInsert('ffffffffffffffffffffffffffffffff'), insertPatch(), insertResponse()));
            expect(error.path).toBe(`actions[${NEW_UI}] (inserted)`);
        });

        it('an inserted action that was not saved fails', () => {
            mismatch(() => verifyFlowReadback(definition(), definition(), insertPatch(), insertResponse()));
        });

        it('an action that appears without being inserted fails', () => {
            const after = afterInsert();
            Object.assign(actionInput(after, LOG_UI, 'log_level'), { value: 'warn', displayValue: 'Warning' });
            expect(mismatch(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK)).path).toBe(`actions[${NEW_UI}]`);
        });
    });

    describe('label cache', () => {
        function pillPatch(): FlowPatch {
            return { ...logLevelPatch(), labelCache: { insert: [{ name: 'Created_1.current.short_description', label: 'Trigger - Created➛Current➛Short description', type: 'string', base_type: 'string', usedInstances: [{ uiUniqueIdentifier: LOG_UI, inputName: 'log_message' }] }] } };
        }
        function withPill(label: string): Rec {
            const after = afterLogLevel();
            const cache = JSON.parse(after['labelCacheAsJsonString'] as string) as Rec[];
            cache.push({ name: 'Created_1.current.short_description', label, type: 'string', base_type: 'string', usedInstances: { [LOG_UI]: ['log_message'] } });
            after['labelCacheAsJsonString'] = JSON.stringify(cache);
            return after;
        }

        it('a label cache entry with a label passes', () => {
            expect(() => verifyFlowReadback(definition(), withPill('Trigger - Created➛Current➛Short description'), pillPatch(), ACK)).not.toThrow();
        });

        it('label cache entry without a label fails', () => {
            expect(mismatch(() => verifyFlowReadback(definition(), withPill(''), pillPatch(), ACK)).path).toBe('labelCache[Created_1.current.short_description]');
            mismatch(() => verifyFlowReadback(definition(), afterLogLevel(), pillPatch(), ACK));
        });
    });

    describe('subflow steps', () => {
        const SUB_ID = '9a8b7c6d5e4f30211203f4e5d6c7b8a9';
        function withSubflow(aValue: string, bValue: string, parameterId = 'p1'): Rec {
            const def = definition();
            def['subFlowInstances'] = [{
                id: SUB_ID, uiUniqueIdentifier: SUB_UI, order: '3', parent: '', subflowSysId: NEW_SYS_ID, type: 'subflow',
                inputs: [
                    { name: 'a', value: aValue, displayValue: aValue, parameter: { id: parameterId, name: 'a', type: 'string' } },
                    { name: 'b', value: bValue, displayValue: bValue, parameter: { id: 'p2', name: 'b', type: 'string' } }
                ]
            }];
            return def;
        }
        const patch: FlowPatch = {
            flowId: FLOW_ID,
            subflows: { update: [{ id: SUB_ID, uiUniqueIdentifier: SUB_UI, type: 'subflow', inputs: [
                { name: 'a', value: env('2'), parameter: { id: 'pWorking', name: 'a', type: 'string' } },
                { name: 'b', value: env('') }
            ] }] }
        };

        it('only the supplied inputs are compared, and parameter.id is ignored', () => {
            const changes: FlowChangeSet = { patch, subflowSuppliedInputs: { [SUB_UI]: ['a'] } };
            expect(() => verifyFlowReadback(withSubflow('1', 'x'), withSubflow('2', 'schema default', 'pSnapshot'), changes, ACK)).not.toThrow();
        });

        it('without the supplied list the schema-filled input is compared and fails', () => {
            const error = mismatch(() => verifyFlowReadback(withSubflow('1', 'x'), withSubflow('2', 'schema default'), patch, ACK));
            expect(error.path).toBe(`subflows[${SUB_UI}].inputs.b`);
        });

        it('widened: a supplied input that did not persist fails', () => {
            const changes: FlowChangeSet = { patch, subflowSuppliedInputs: { [SUB_UI]: ['a'] } };
            expect(mismatch(() => verifyFlowReadback(withSubflow('1', 'x'), withSubflow('3', 'x'), changes, ACK)).path).toBe(`subflows[${SUB_UI}].inputs.a`);
        });
    });

    describe('omitted sections', () => {
        it.each([
            ['stages', (def: Rec) => { def['stages'] = { s1: { stageId: 's1', label: 'New' } }; }, 'stages (omitted)'],
            ['flowVariables', (def: Rec) => { def['flowVariables'] = [{ name: 'v' }]; }, 'flowVariables (omitted)'],
            ['inputs', (def: Rec) => { (def['inputs'] as Rec[])[0]['label'] = 'Other'; }, 'inputs (omitted)'],
            ['flowLogicInstances', (def: Rec) => { def['flowLogicInstances'] = [{ uiUniqueIdentifier: 'x', order: '9' }]; }, 'flowLogicInstances (omitted)'],
            ['subFlowInstances', (def: Rec) => { def['subFlowInstances'] = [{ uiUniqueIdentifier: 'x' }]; }, 'subFlowInstances (omitted)']
        ])('a change to %s, which the patch did not touch, fails', (_label, mutate, path) => {
            const after = afterLogLevel();
            mutate(after);
            const error = mismatch(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK));
            expect(error.problems.map(problem => problem.path)).toContain(path);
        });

        it('reports every problem, the first in path', () => {
            const after = afterLogLevel('error', 'Error');
            after['stages'] = { s1: {} };
            const error = mismatch(() => verifyFlowReadback(definition(), after, logLevelPatch(), ACK));
            expect(error.problems.length).toBeGreaterThanOrEqual(2);
            expect(error.path).toBe(error.problems[0].path);
        });
    });
});

// ================================================================
// FlowReadback tolerance helpers
// ================================================================

describe('FlowReadback tolerance helpers', () => {
    it('sortInputsByName sorts by name and drops non-objects', () => {
        expect(sortInputsByName([{ name: 'b' }, 'x', { name: 'a' }]).map(input => input['name'])).toEqual(['a', 'b']);
        expect(sortInputsByName(undefined)).toEqual([]);
    });

    it('maskInputValues blanks envelope and bare values only', () => {
        expect(maskInputValues({ name: 'n', value: env('x'), displayValue: 'X', parameter: { a: 1 } }))
            .toEqual({ name: 'n', value: { schemaless: false, schemalessValue: '', value: null }, displayValue: null, parameter: { a: 1 } });
        expect(maskInputValues({ name: 'n' })).toEqual({ name: 'n' });
    });

    it('withComparableAttributes compares a map and a string as the same sorted set, and keeps values', () => {
        const map = withComparableAttributes({ parameter: { attributes: { b: '2', a: '1' } } });
        const string = withComparableAttributes({ parameter: { attributes: 'a=1,b=2,' } });
        expect(map).toEqual(string);
        expect(withComparableAttributes({ parameter: { attributes: 'a=1,b=3' } })).not.toEqual(map);
        expect(withComparableAttributes({ name: 'x' })).toEqual({ name: 'x' });
    });

    it('dropBlankTypeLabel drops only an empty type_label', () => {
        expect(dropBlankTypeLabel({ parameter: { type_label: '', hint: '' } })).toEqual({ parameter: { hint: '' } });
        expect(dropBlankTypeLabel({ parameter: { type_label: 'X' } })).toEqual({ parameter: { type_label: 'X' } });
    });

    it('stripPredicateMetadata removes predicates at any depth and parses text', () => {
        expect(stripPredicateMetadata(JSON.stringify({ query_parse: { predicates: [1], order_by: [] }, predicates: 2 }))).toEqual({ query_parse: { order_by: [] } });
        expect(stripPredicateMetadata('')).toEqual({});
        expect(stripPredicateMetadata({ query_parse: { term: 'x' } })).toEqual({ query_parse: { term: 'x' } });
    });

    it('withoutQueryParse removes only the top-level query_parse', () => {
        expect(withoutQueryParse({ query_parse: { a: 1 }, keep: { query_parse: 1 } })).toEqual({ keep: { query_parse: 1 } });
        expect(withoutQueryParse('{"query_parse":{},"x":1}')).toEqual({ x: 1 });
        expect(withoutQueryParse(undefined)).toEqual({});
    });
});

// ================================================================
// Published path (NSE-129)
// ================================================================

/**
 * A published flow as the spike saw it after `POST /processflow/flow/<id>/snapshot` (SPIKE-RESULTS "Other
 * observations"): status=published, active=true, master_snapshot = latest_snapshot, version_record = the
 * Activate/Publish row. The record moved at publish; the definition's `updated` did not.
 */
const SNAPSHOT_ID = '9e8d7c6b5a4938271605f4e3d2c1b0a9';
const PUBLISH_VERSION = '3f4e5d6c7b8a99887766554433221100';
const PLATFORM_VERSION = '0a1b2c3d4e5f60718293a4b5c6d7e8f9';
const PUBLISHED_ON = '2026-12-21 04:30:00';

function publishedTarget(over: Partial<FlowUpdateTarget> = {}): FlowUpdateTarget {
    return target({
        active: true, status: 'published', draft: false, updatedOn: PUBLISHED_ON,
        masterSnapshot: SNAPSHOT_ID, latestSnapshot: SNAPSHOT_ID, versionRecord: PUBLISH_VERSION, ...over
    });
}

function flowRow(over: Rec = {}): Rec {
    const cell = (value: string): Rec => ({ value, display_value: value });
    const values: Record<string, string> = {
        sys_id: FLOW_ID, active: 'true', status: 'published', master_snapshot: SNAPSHOT_ID, latest_snapshot: SNAPSHOT_ID,
        version_record: PUBLISH_VERSION, ...(over as Record<string, string>)
    };
    return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, cell(value)]));
}

function rowsReply(rows: unknown[]): unknown {
    return { status: 200, data: { result: rows }, bodyObject: { result: rows }, headers: {}, statusText: 'OK', config: {} };
}

function versionRow(sysId: string, type: string, createdOn = '2026-12-21 04:30:01'): Rec {
    return { sysId, flow: FLOW_ID, type, createdOn, updatedOn: createdOn };
}

const VERSIONS_BEFORE = [versionRow(PUBLISH_VERSION, 'Activate/Publish'), versionRow(PLATFORM_VERSION, 'update', '2026-12-21 04:12:30')];
const VERSIONS_AFTER = [versionRow(AUTOSAVE_ID, 'Autosave', '2026-12-21 04:40:03'), ...VERSIONS_BEFORE];

/** The published definition read through the snapshot id, trimmed. */
function snapshotDefinition(): Rec {
    return { id: SNAPSHOT_ID, name: FLOW_NAME, scope: 'global', status: 'published', active: true, triggerInstances: [{ id: TRIGGER_ID }], actionInstances: [] };
}

interface PublishedHarness extends Harness {
    get: jest.Mock;
    readStatus: jest.Mock;
    list: jest.Mock;
}

/** {@link harness} plus the runtime reads and the safe-edit status read; `rows` are the two sys_hub_flow reads. */
function published(options: {
    rows?: Rec[];
    versions?: Rec[][];
    snapshots?: Rec[];
    status?: { canUserEdit: boolean; currentEditor: string | null };
} = {}): PublishedHarness {
    const h = harness() as PublishedHarness;
    const rows = options.rows ?? [flowRow(), flowRow({ status: 'draft', version_record: AUTOSAVE_ID })];
    const versionReads = options.versions ?? [VERSIONS_BEFORE, VERSIONS_AFTER];
    const snapshots = options.snapshots ?? [snapshotDefinition(), snapshotDefinition()];
    const after = afterCondition();
    h.get = jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation((async () => {
        h.calls.push('record');
        return rowsReply([rows.shift()]);
    }) as never) as unknown as jest.Mock;
    h.authoring.readFlowDefinition.mockImplementation((async (id: string) => {
        if (id === SNAPSHOT_ID) {
            h.calls.push('snapshot');
            return { success: true, definition: snapshots.shift() };
        }
        h.calls.push('read-back');
        return { success: true, definition: after };
    }) as never);
    h.list = jest.fn(async () => { h.calls.push('versions'); return clone(versionReads.shift()); });
    h.readStatus = jest.fn(async () => { h.calls.push('lease-status'); return options.status ?? { canUserEdit: false, currentEditor: null }; });
    const internals = h.updater as unknown as Record<string, Record<string, unknown>>;
    internals['_versions']['list'] = h.list;
    internals['_safeEdit']['readStatus'] = h.readStatus;
    return h;
}

/** The definition read before the edit: older than the record (a publish moved the record only). `null` drops `security`. */
function publishedBefore(security: unknown = { can_read: true, can_write: true }): Rec {
    const def = definition();
    if (security === null) delete def['security'];
    else def['security'] = security;
    return def;
}

describe('FlowUpdater.apply, published path', () => {
    it('edits a published flow: baseline before the lock, compare after the Autosave, lease read after the release', async () => {
        const h = published();
        const result = await h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true });
        expect(h.calls).toEqual([
            'context', 'record', 'snapshot', 'versions',
            'lock', 'patch', 'read-back', 'version', 'record', 'snapshot', 'versions', 'release',
            'lease-status', 'capture'
        ]);
        expect(h.safeEdit.withEdit.mock.calls[0][1]).toBe(UPDATED);
        expect(h.authoring.readFlowDefinition).toHaveBeenCalledWith(SNAPSHOT_ID, 'global');
        expect(h.get.mock.calls[0][1]).toEqual({
            sysparm_query: `sys_id=${FLOW_ID}`, sysparm_limit: '1', sysparm_display_value: 'all',
            sysparm_fields: 'sys_id,active,status,master_snapshot,latest_snapshot,version_record', sysparm_exclude_reference_link: 'true'
        });
        expect(h.list).toHaveBeenCalledWith(FLOW_ID, { limit: 50, excludeTypes: ['Autosave'] });
        expect(h.readStatus).toHaveBeenCalledWith(FLOW_ID);
        expect(result.runtime?.verified).toBe(true);
        expect(result.runtime?.before.record).toEqual({ active: 'true', status: 'published', masterSnapshot: SNAPSHOT_ID, latestSnapshot: SNAPSHOT_ID, versionRecord: PUBLISH_VERSION });
        expect(result.runtime?.before.publishedDefinition.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(result.lock).toBe('released');
    });

    it('result status is the after-state', async () => {
        const h = published();
        const result = await h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true });
        expect(result.flow).toEqual({ sysId: FLOW_ID, name: FLOW_NAME, status: 'draft', active: true });
    });

    it('status published to draft and version_record to the new Autosave are accepted and reported', async () => {
        const h = published();
        const result = await h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true });
        expect(result.runtime?.designTimeChanges).toEqual([
            { field: 'status', before: 'published', after: 'draft', reason: expect.stringContaining('platform checkout') },
            { field: 'version_record', before: PUBLISH_VERSION, after: AUTOSAVE_ID, reason: expect.stringContaining('Autosave') }
        ]);
    });

    it('non-draft without allowPublished is refused before any read of the snapshot', async () => {
        const h = published();
        const error = await rejection(h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch()));
        expect(error.code).toBe('flow_published');
        expect(error.message).toContain('allowPublished');
        expect(h.calls).toEqual([]);
        expect(h.get).not.toHaveBeenCalled();
    });

    it('can_write=false is not_writable with zero lock calls', async () => {
        const h = published();
        const error = await rejection(h.updater.apply(publishedTarget(), publishedBefore({ can_read: true, can_write: false }), conditionPatch(), { allowPublished: true }));
        expect(error.code).toBe('not_writable');
        expect(error.message).toContain('security.can_write=false');
        expect(error.message).toContain('Insufficient access level for operation [write]');
        expect(h.safeEdit.withEdit).not.toHaveBeenCalled();
        expect(h.calls).toEqual([]);
    });

    it('missing security block is not_writable', async () => {
        const h = published();
        const error = await rejection(h.updater.apply(publishedTarget(), publishedBefore(null), conditionPatch(), { allowPublished: true }));
        expect(error.code).toBe('not_writable');
        expect(error.message).toContain('no security.can_write');
        expect(h.calls).toEqual([]);
    });

    it('can_write is checked for a preview too; a draft never needs it', async () => {
        const h = published();
        expect((await rejection(h.updater.apply(publishedTarget(), publishedBefore({ can_write: 'true' }), conditionPatch(), { allowPublished: true, preview: true }))).code).toBe('not_writable');
        const draft = harness();
        await draft.updater.apply(target(), publishedBefore(null), conditionPatch(), { allowPublished: true });
        expect(draft.calls).toEqual(['context', 'lock', 'patch', 'read-back', 'version', 'release', 'capture']);
    });

    it('missing master_snapshot is no_published_baseline', async () => {
        const h = published();
        const error = await rejection(h.updater.apply(publishedTarget({ masterSnapshot: '' }), publishedBefore(), conditionPatch(), { allowPublished: true }));
        expect(error.code).toBe('no_published_baseline');
        expect(h.calls).toEqual([]);
    });

    it('version_record moving to any other id is runtime_changed', async () => {
        const h = published({ rows: [flowRow(), flowRow({ status: 'draft', version_record: NEW_SYS_ID })] });
        const error = await rejection(h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true }));
        expect(error).toMatchObject({ code: 'runtime_changed', stage: 'autosave_verified', lock: 'released', path: 'version_record' });
        expect(error.message).toContain('Do not republish, retry, unpublish or deactivate');
        expect(error.message).toContain('No rollback, publish or execution was attempted');
        expect(h.calls).toEqual(['context', 'record', 'snapshot', 'versions', 'lock', 'patch', 'read-back', 'version', 'record', 'snapshot', 'versions', 'release']);
        expect(h.authoring.applyFlowPatch).toHaveBeenCalledTimes(1);
        expect(h.versions.createVerified).toHaveBeenCalledTimes(1);
    });

    it('a changed digest is runtime_changed', async () => {
        const changed = { ...snapshotDefinition(), actionInstances: [{ id: NEW_SYS_ID }] };
        const h = published({ snapshots: [snapshotDefinition(), changed] });
        const error = await rejection(h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true }));
        expect(error).toMatchObject({ code: 'runtime_changed', path: 'published_definition' });
    });

    it('a reordering of the same snapshot is reported too (no canonicalisation)', async () => {
        const def = snapshotDefinition();
        const reordered = Object.fromEntries(Object.entries(def).reverse());
        const h = published({ snapshots: [def, reordered] });
        expect((await rejection(h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true }))).code).toBe('runtime_changed');
    });

    it('a new Activate/Publish row is runtime_changed', async () => {
        const h = published({ versions: [VERSIONS_BEFORE, [versionRow(NEW_SYS_ID, 'Activate/Publish'), ...VERSIONS_AFTER]] });
        const error = await rejection(h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true }));
        expect(error).toMatchObject({ code: 'runtime_changed', path: 'version_rows' });
    });

    it.each([
        ['active', { active: 'false' }],
        ['master_snapshot', { master_snapshot: NEW_SYS_ID }],
        ['latest_snapshot', { latest_snapshot: NEW_SYS_ID }],
        ['status', { status: 'inactive' }]
    ])('%s moving is runtime_changed', async (field, over) => {
        const h = published({ rows: [flowRow(), flowRow({ status: 'draft', version_record: AUTOSAVE_ID, ...over })] });
        expect(await rejection(h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true }))).toMatchObject({ code: 'runtime_changed', path: field });
    });

    it('Autosave rows are ignored in the comparison', async () => {
        const extra = [versionRow(NEW_SYS_ID, 'Autosave', '2026-12-21 04:41:00'), ...VERSIONS_AFTER];
        const h = published({ versions: [[versionRow(PUBLISH_VERSION.replace('3f', '4f'), 'Autosave'), ...VERSIONS_BEFORE], extra] });
        const result = await h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true });
        expect(result.runtime?.before.versionRows).toEqual(result.runtime?.after.versionRows);
        expect(result.runtime?.after.versionRows.map(row => row.type)).toEqual(['update', 'Activate/Publish']);
    });

    it('a lease present after release is lease_still_present and the result is not returned as success', async () => {
        const h = published({ status: { canUserEdit: true, currentEditor: null } });
        const error = await rejection(h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true }));
        expect(error).toMatchObject({ code: 'lease_still_present', stage: 'runtime_verified', lock: 'release_failed' });
        expect(error.message).toContain(`Autosave ${AUTOSAVE_ID}`);
        expect(h.capture.verify).not.toHaveBeenCalled();
        const other = published({ status: { canUserEdit: false, currentEditor: 'abel.tuter' } });
        expect(await rejection(other.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true }))).toMatchObject({ code: 'lease_still_present', lock: 'released' });
        const unreadable = published();
        unreadable.readStatus.mockRejectedValue(new FlowSafeEditError('unreadable_status', FLOW_ID, 'unreadable') as never);
        expect(await rejection(unreadable.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true }))).toMatchObject({ code: 'lease_still_present', lock: 'uncertain' });
    });

    it('a failed baseline read refuses before the lock; a failed after-read is update_incomplete at autosave_verified', async () => {
        const h = published();
        h.list.mockRejectedValueOnce(new FlowVersionError('evidence_unavailable', { flowSysId: FLOW_ID }) as never);
        expect((await rejection(h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true }))).code).toBe('record_unreadable');
        expect(h.safeEdit.withEdit).not.toHaveBeenCalled();

        const late = published({ snapshots: [snapshotDefinition()] });
        late.authoring.readFlowDefinition.mockImplementation((async (id: string) => id === SNAPSHOT_ID && late.calls.includes('version')
            ? { success: false, errorMessage: 'HTTP 500' }
            : id === SNAPSHOT_ID ? { success: true, definition: snapshotDefinition() } : { success: true, definition: afterCondition() }) as never);
        expect(await rejection(late.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true })))
            .toMatchObject({ code: 'update_incomplete', stage: 'autosave_verified', lock: 'released' });
    });

    it('a policy refusal of a runtime read passes through unchanged', async () => {
        const refusal = policyRefusal({ allowed: false, verbs: ['read'], decidingLayer: 'deny' } as never);
        const h = published();
        h.get.mockRejectedValueOnce(refusal as never);
        await expect(h.updater.apply(publishedTarget(), publishedBefore(), conditionPatch(), { allowPublished: true })).rejects.toBe(refusal);
        expect(isPolicyRefusal(refusal)).toBe(true);
    });

    it('an active draft-status flow (already checked out) keeps its status and is verified', async () => {
        const h = published({ rows: [flowRow({ status: 'draft' }), flowRow({ status: 'draft', version_record: AUTOSAVE_ID })] });
        const result = await h.updater.apply(publishedTarget({ status: 'draft' }), publishedBefore(), conditionPatch(), { allowPublished: true });
        expect(result.runtime?.designTimeChanges.map(change => change.field)).toEqual(['version_record']);
        expect(result.flow.status).toBe('draft');
    });
});

describe('readFlowRuntimeState and compareFlowRuntime', () => {
    function state(over: Partial<FlowRuntimeState['record']> = {}): FlowRuntimeState {
        return {
            record: { active: 'true', status: 'published', masterSnapshot: SNAPSHOT_ID, latestSnapshot: SNAPSHOT_ID, versionRecord: PUBLISH_VERSION, ...over },
            publishedDefinition: { snapshotSysId: SNAPSHOT_ID, sha256: 'a'.repeat(64) },
            versionRows: [{ sysId: PUBLISH_VERSION, type: 'Activate/Publish', createdOn: '2026-12-21 04:30:01' }]
        };
    }

    it('identical states have no differences and no design-time changes', () => {
        expect(compareFlowRuntime(state(), state(), AUTOSAVE_ID)).toEqual({ differences: [], designTimeChanges: [] });
    });

    it('draft to published, and a version_record move with no Autosave id, are hard differences', () => {
        expect(compareFlowRuntime(state({ status: 'draft' }), state(), AUTOSAVE_ID).differences.map(d => d.field)).toEqual(['status']);
        expect(compareFlowRuntime(state(), state({ versionRecord: AUTOSAVE_ID }), '').differences.map(d => d.field)).toEqual(['version_record']);
    });

    it('reads the record, the snapshot and the version rows with fresh collaborators and digests the JSON text', async () => {
        jest.spyOn(TableAPIRequest.prototype, 'get').mockResolvedValue(rowsReply([flowRow()]) as never);
        const def = snapshotDefinition();
        jest.spyOn(FlowAuthoringManager.prototype, 'readFlowDefinition').mockResolvedValue({ success: true, definition: def } as never);
        jest.spyOn(FlowVersions.prototype, 'list').mockResolvedValue(clone(VERSIONS_AFTER) as never);
        const read = await readFlowRuntimeState(instance, publishedTarget());
        const { createHash } = await import('node:crypto');
        expect(read.publishedDefinition).toEqual({ snapshotSysId: SNAPSHOT_ID, sha256: createHash('sha256').update(JSON.stringify(def)).digest('hex') });
        expect(read.versionRows).toEqual([
            { sysId: PLATFORM_VERSION, type: 'update', createdOn: '2026-12-21 04:12:30' },
            { sysId: PUBLISH_VERSION, type: 'Activate/Publish', createdOn: '2026-12-21 04:30:01' }
        ]);
    });

    it('a target without a master snapshot is no_published_baseline and nothing is sent', async () => {
        const get = jest.spyOn(TableAPIRequest.prototype, 'get');
        expect((await rejection(readFlowRuntimeState(instance, publishedTarget({ masterSnapshot: '' })))).code).toBe('no_published_baseline');
        expect(get).not.toHaveBeenCalled();
    });

    it('zero rows, or another row, is record_unreadable', async () => {
        jest.spyOn(TableAPIRequest.prototype, 'get')
            .mockResolvedValueOnce(rowsReply([]) as never)
            .mockResolvedValueOnce(rowsReply([flowRow({ sys_id: NEW_SYS_ID })]) as never);
        expect((await rejection(readFlowRuntimeState(instance, publishedTarget()))).code).toBe('record_unreadable');
        expect((await rejection(readFlowRuntimeState(instance, publishedTarget()))).code).toBe('record_unreadable');
    });
});
