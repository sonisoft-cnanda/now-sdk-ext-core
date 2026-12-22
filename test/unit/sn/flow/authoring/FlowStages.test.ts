/**
 * Unit tests for flow stages (NSE-122): validation, insert/update building (golden against the
 * stage-only mutation the instance accepted inside a lease in the Phase 0 spike, wire.jsonl entry
 * 124), placement checks, read-back (wire.jsonl entry 127) and stage template resolution.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import {
    DEFAULT_STAGE_STATES,
    buildStageInserts,
    buildStageUpdates,
    existingStepOrders,
    resolveStageTemplate,
    stageList,
    stageStatesList,
    stageValueFromLabel,
    validateStageSpecs,
    validateStageUpdateSpecs,
    verifyStagePlacementTargets,
    verifyStagesPlaced
} from '../../../../../src/sn/flow/authoring/FlowStages';
import { FlowDefinitionReadResult, FlowStageSpec, FlowStageUpdateSpec } from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { buildFlowPatchDocument } from '../../../../../src/sn/flow/authoring/FlowPatchBuilder';
import { TableAPIRequest } from '../../../../../src/comm/http/TableAPIRequest';
import { IServiceNowInstance } from '../../../../../src/sn/IServiceNowInstance';

const FLOW_ID = '46ab7fd593d51b10aacd7bfdfaba108d';
const SPIKE_STAGE_ID = '076d6158-6b26-47bf-8d8c-56ff27c04ca7';

/** wire.jsonl entry 124: the accepted stage-only mutation (inside a lease, no `system`), verbatim. */
const ACCEPTED_STAGE_MUTATION = 'mutation { global { snFlowDesigner { flow(flowPatch: {flowId: "46ab7fd593d51b10aacd7bfdfaba108d", ' +
    'stages: {insert: [{stageId: "076d6158-6b26-47bf-8d8c-56ff27c04ca7", label: "Spike stage", value: "spike_stage", type: "standard", ' +
    'duration: "1970-01-01 00:00:00", ancestorArrPos: "0", flow: "46ab7fd593d51b10aacd7bfdfaba108d", alwaysShow: true, order: 1, ' +
    'componentIndexes: [1], states: [{label: "Pending - has not started", name: "pending"}, {label: "In progress", name: "in_progress"}, ' +
    '{label: "Skipped", name: "skipped"}, {label: "Completed", name: "complete"}, {label: "Error", name: "error"}]}]}}) ' +
    '{ id stages { inserts { sysId } } } } } }';

/** wire.jsonl entry 127: `stages` as the definition read returns it (a map keyed by stageId). */
const SAVED_STAGES_MAP: Record<string, unknown> = {
    [SPIKE_STAGE_ID]: {
        id: 'a0db335993d51b10aacd7bfdfaba10e7',
        stageId: SPIKE_STAGE_ID,
        componentIndexes: [1],
        label: 'Spike stage',
        value: 'spike_stage',
        type: 'standard',
        duration: '1970-01-01 00:00:00',
        ancestorStageId: '',
        ancestorCompId: '',
        ancestralIfElseLogic: '',
        ancestorArrPos: 0,
        states: {
            in_progress: 'In progress',
            complete: 'Completed',
            error: 'Error',
            pending: 'Pending - has not started',
            skipped: 'Skipped'
        },
        flow: FLOW_ID,
        alwaysShow: true,
        order: 1
    }
};

/** wire.jsonl entry 127: step orders of the spike flow (actions 1, 3, 5; flow logic 2, 4). */
function spikeDefinition(stages: unknown = SAVED_STAGES_MAP): FlowDefinitionReadResult {
    const definition = { stages } as Record<string, unknown>;
    return {
        success: true,
        definition,
        actionInstances: [{ order: '1' }, { order: '3' }, { order: '5' }],
        flowLogicInstances: [{ order: '2' }, { order: '4' }],
        subFlowInstances: [],
        stages: stageList(definition)
    };
}

function ids(...values: string[]): () => string {
    const queue = [...values];
    return () => {
        const next = queue.shift();
        if (next === undefined) throw new Error('id factory exhausted');
        return next;
    };
}

describe('FlowStages', () => {
    describe('golden: wire.jsonl entries 124 and 127', () => {
        const spec: FlowStageSpec = { label: 'Spike stage', order: 1, componentIndexes: [1] };

        it('stage_only_document_equals_the_accepted_mutation', () => {
            const inserts = buildStageInserts([spec], FLOW_ID, ids(SPIKE_STAGE_ID));
            expect(buildFlowPatchDocument({ flowId: FLOW_ID, stages: { insert: inserts } }, { style: 'stages' })).toBe(ACCEPTED_STAGE_MUTATION);
        });

        it('system_never_sent', () => {
            const inserts = buildStageInserts([{ ...spec, system: true }], FLOW_ID, ids(SPIKE_STAGE_ID));
            expect(Object.keys(inserts[0])).not.toContain('system');
            expect(buildFlowPatchDocument({ flowId: FLOW_ID, stages: { insert: inserts } }, { style: 'stages' })).toBe(ACCEPTED_STAGE_MUTATION);
        });

        it('readback_of_the_spike_stage_verifies', () => {
            const inserts = buildStageInserts([spec], FLOW_ID, ids(SPIKE_STAGE_ID));
            expect(verifyStagesPlaced(spikeDefinition(), inserts)).toEqual([]);
        });

        it('readback_from_raw_definition_when_stages_list_absent', () => {
            const inserts = buildStageInserts([spec], FLOW_ID, ids(SPIKE_STAGE_ID));
            const definition = spikeDefinition();
            delete definition.stages;
            expect(verifyStagesPlaced(definition, inserts)).toEqual([]);
        });
    });

    describe('builders', () => {
        it('value_derived_from_label', () => {
            expect(stageValueFromLabel('  Waiting for Approval! ')).toBe('waiting_for_approval');
            expect(stageValueFromLabel('--Fulfil / Deliver--')).toBe('fulfil_deliver');
            expect(stageValueFromLabel('Étape 2')).toBe('tape_2');
        });

        it('insert_has_eleven_keys_in_order', () => {
            const [insert] = buildStageInserts([{ label: ' Fulfillment ' }], FLOW_ID, ids('2f4a6c8e-0b1d-4e3f-9a5b-7c9d1e3f5a7b'));
            expect(Object.keys(insert)).toEqual([
                'stageId', 'label', 'value', 'type', 'duration', 'ancestorArrPos', 'flow', 'alwaysShow', 'order', 'componentIndexes', 'states'
            ]);
            expect(insert).toEqual({
                stageId: '2f4a6c8e-0b1d-4e3f-9a5b-7c9d1e3f5a7b',
                label: 'Fulfillment',
                value: 'fulfillment',
                type: 'standard',
                duration: '1970-01-01 00:00:00',
                ancestorArrPos: '0',
                flow: FLOW_ID,
                alwaysShow: true,
                order: 0,
                componentIndexes: [],
                states: DEFAULT_STAGE_STATES.map(state => ({ ...state }))
            });
        });

        it('default_states_are_the_five_listed', () => {
            expect(DEFAULT_STAGE_STATES).toEqual([
                { label: 'Pending - has not started', name: 'pending' },
                { label: 'In progress', name: 'in_progress' },
                { label: 'Skipped', name: 'skipped' },
                { label: 'Completed', name: 'complete' },
                { label: 'Error', name: 'error' }
            ]);
            expect(Object.isFrozen(DEFAULT_STAGE_STATES)).toBe(true);
        });

        it('states_map_form_accepted_and_sent_as_list', () => {
            const map = (SAVED_STAGES_MAP[SPIKE_STAGE_ID] as Record<string, unknown>).states as Record<string, string>;
            const [insert] = buildStageInserts([{ label: 'A', states: map }], FLOW_ID, ids('x'));
            expect(insert.states).toEqual(DEFAULT_STAGE_STATES.map(state => ({ ...state })));
            expect(stageStatesList({ custom: 'Custom', error: 'Err' })).toEqual([{ label: 'Err', name: 'error' }, { label: 'Custom', name: 'custom' }]);
        });

        it('states_list_form_accepted', () => {
            const [insert] = buildStageInserts([{ label: 'A', states: [{ label: 'Only', name: 'only' }] }], FLOW_ID, ids('x'));
            expect(insert.states).toEqual([{ label: 'Only', name: 'only' }]);
        });

        it('inserts_sorted_by_order', () => {
            const inserts = buildStageInserts(
                [{ label: 'Third', order: 5 }, { label: 'First', order: 0 }, { label: 'Second', order: 2 }],
                FLOW_ID,
                ids('a', 'b', 'c')
            );
            expect(inserts.map(insert => [insert.label, insert.order])).toEqual([['First', 0], ['Second', 2], ['Third', 5]]);
        });

        it('order_defaults_to_position', () => {
            const inserts = buildStageInserts([{ label: 'A' }, { label: 'B' }, { label: 'C', value: 'custom', duration: '1970-01-02 00:00:00' }], FLOW_ID, ids('a', 'b', 'c'));
            expect(inserts.map(insert => insert.order)).toEqual([0, 1, 2]);
            expect([inserts[2].value, inserts[2].duration]).toEqual(['custom', '1970-01-02 00:00:00']);
        });

        it('invalid_flow_id_refused', () => {
            expect(() => buildStageInserts([{ label: 'A' }], 'not-a-sys-id')).toThrow(/flow's sys_id/);
        });

        it('update_carries_only_changed_fields', () => {
            const updates = buildStageUpdates([
                { stageId: SPIKE_STAGE_ID, componentIndexes: [1, 3] },
                { stageId: SPIKE_STAGE_ID, label: ' Renamed ', order: 2 }
            ]);
            expect(updates).toEqual([
                { stageId: SPIKE_STAGE_ID, componentIndexes: [1, 3] },
                { stageId: SPIKE_STAGE_ID, label: 'Renamed', order: 2 }
            ]);
        });

        it('update_without_change_refused', () => {
            expect(() => buildStageUpdates([{ stageId: SPIKE_STAGE_ID }])).toThrow(/must change label, value, order or componentIndexes/);
        });

        it.each([
            [{ stageId: 'nope', label: 'x' }, /stageId must be the stage UUID/],
            [{ stageId: SPIKE_STAGE_ID, system: false, label: 'x' }, /field "system" is unsupported/],
            [{ stageId: SPIKE_STAGE_ID, order: -1 }, /order must be a non-negative integer/],
            [{ stageId: SPIKE_STAGE_ID, componentIndexes: [1, -2] }, /componentIndexes/],
            [{ stageId: SPIKE_STAGE_ID, label: '  ' }, /label must be a non-empty string/]
        ])('bad_update_refused %#', (spec, message) => {
            expect(() => validateStageUpdateSpecs([spec as unknown as FlowStageUpdateSpec])).toThrow(message);
        });
    });

    describe('validateStageSpecs', () => {
        it('negative_component_index_refused', () => {
            expect(() => validateStageSpecs([{ label: 'A', componentIndexes: [1, -1] }])).toThrow(/componentIndexes must be a list of flow-step orders/);
            expect(() => validateStageSpecs([{ label: 'A', componentIndexes: [1.5] }])).toThrow(/componentIndexes/);
        });

        it.each([
            [{ label: 'A', stageId: SPIKE_STAGE_ID }, /stageId is only accepted when updating/],
            [{ label: 'A', colour: 'red' }, /field "colour" is unsupported/],
            [{ label: '' }, /requires a non-empty label/],
            [{}, /requires a non-empty label/],
            [{ label: 'A', value: ' ' }, /value must be a non-empty string/],
            [{ label: '!!!' }, /gives an empty value/],
            [{ label: 'A', order: -1 }, /order must be a non-negative integer/],
            [{ label: 'A', system: 'no' }, /system must be a boolean/],
            [{ label: 'A', duration: 5 }, /duration must be a string/],
            [{ label: 'A', states: [] }, /states must not be empty/],
            [{ label: 'A', states: [{ label: 'x' }] }, /states list entries/],
            [{ label: 'A', states: { pending: '' } }, /states map values/],
            [{ label: 'A', states: 'pending' }, /states must be a list/]
        ])('bad_stage_refused %#', (spec, message) => {
            expect(() => validateStageSpecs([spec as unknown as FlowStageSpec])).toThrow(message);
        });

        it('non_array_refused', () => {
            expect(() => validateStageSpecs({} as unknown as FlowStageSpec[])).toThrow(/must be an array/);
        });
    });

    describe('stageList', () => {
        it('stage_list_reads_object_keyed_by_id', () => {
            const list = stageList({ stages: SAVED_STAGES_MAP });
            expect(list).toHaveLength(1);
            expect(list[0].stageId).toBe(SPIKE_STAGE_ID);
        });

        it('array_and_missing_forms', () => {
            expect(stageList({ stages: [{ stageId: 'a' }, null, 'x'] })).toEqual([{ stageId: 'a' }]);
            expect(stageList({ stages: {} })).toEqual([]);
            expect(stageList({})).toEqual([]);
        });
    });

    describe('placement targets', () => {
        it('existing_step_orders_from_every_step_kind', () => {
            const definition = spikeDefinition();
            definition.subFlowInstances = [{ order: '7' }, { order: '7➛1' }, { order: 'x' }];
            expect([...existingStepOrders(definition)].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 7]);
        });

        it('place_stages_refuses_unknown_step_order', () => {
            const problems = verifyStagePlacementTargets(spikeDefinition(), [
                { label: 'Triage', componentIndexes: [0, 1, 2] },
                { label: 'Resolution', componentIndexes: [5, 9] }
            ]);
            expect(problems).toEqual(['Stage "Resolution" names step order 9, which is not an existing step (existing: 1, 2, 3, 4, 5).']);
        });

        it('failed_read_refused', () => {
            expect(verifyStagePlacementTargets({ success: false, errorMessage: 'HTTP 404' }, [{ componentIndexes: [1] }]))
                .toEqual(['Stage placement cannot be checked: HTTP 404.']);
        });
    });

    describe('verifyStagesPlaced', () => {
        const inserts = buildStageInserts(
            [{ label: 'Triage', componentIndexes: [1] }, { label: 'Resolution', componentIndexes: [3, 2] }],
            FLOW_ID,
            ids('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222')
        );
        function savedMap(overrides: Record<string, Record<string, unknown>> = {}): Record<string, unknown> {
            const map: Record<string, unknown> = {};
            for (const insert of inserts) {
                map[insert.stageId] = { ...insert, states: {}, ...(overrides[insert.stageId] ?? {}) };
            }
            return map;
        }

        it('readback_missing_stage_reported', () => {
            const map = savedMap();
            delete map[inserts[1].stageId];
            expect(verifyStagesPlaced(spikeDefinition(map), inserts))
                .toEqual(['Stage "Resolution" (22222222-2222-4222-8222-222222222222) is absent in the read-back.']);
        });

        it('readback_with_no_stages_reported', () => {
            expect(verifyStagesPlaced(spikeDefinition({}), inserts)).toEqual(['Stage read-back returned no stages after placing 2.']);
        });

        it('readback_component_indexes_compared_as_sorted_strings', () => {
            const ok = savedMap({ [inserts[1].stageId]: { componentIndexes: ['2', 3] } });
            expect(verifyStagesPlaced(spikeDefinition(ok), inserts)).toEqual([]);
            const moved = savedMap({ [inserts[1].stageId]: { componentIndexes: [2] } });
            expect(verifyStagesPlaced(spikeDefinition(moved), inserts))
                .toEqual(['Stage 22222222-2222-4222-8222-222222222222 was saved on steps [2], not [2, 3].']);
        });

        it('label_value_and_order_mismatch_reported', () => {
            const changed = savedMap({ [inserts[0].stageId]: { label: 'Other', value: 'other', order: '4' } });
            expect(verifyStagesPlaced(spikeDefinition(changed), inserts)).toEqual([
                'Stage 11111111-1111-4111-8111-111111111111 was saved with label "Other", not "Triage".',
                'Stage 11111111-1111-4111-8111-111111111111 was saved with value "other", not "triage".',
                'Stage 11111111-1111-4111-8111-111111111111 was saved with order 4, not 0.'
            ]);
        });

        it('stage_id_snake_case_accepted', () => {
            const map = savedMap();
            const first = map[inserts[0].stageId] as Record<string, unknown>;
            map[inserts[0].stageId] = { ...first, stageId: undefined, stage_id: inserts[0].stageId };
            expect(verifyStagesPlaced(spikeDefinition(map), inserts)).toEqual([]);
        });

        it('failed_read_reported', () => {
            expect(verifyStagesPlaced({ success: false }, inserts)).toEqual(['Stage read-back failed: the definition could not be read.']);
        });
    });

    describe('resolveStageTemplate', () => {
        const instance = { getAlias: () => 'dev', getHost: () => 'dev.service-now.com' } as unknown as IServiceNowInstance;
        const SET_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        let reads: Array<{ table: string; query: Record<string, string> }>;
        let tables: Record<string, (query: Record<string, string>) => unknown[]>;

        const ENTRIES = [
            { name: { display_value: 'Fulfillment', value: 'Fulfillment' }, value: { display_value: 'fulfillment', value: 'fulfillment' }, ola: { value: '', display_value: '' }, order: { display_value: '2,000', value: '2,000' } },
            { name: { display_value: 'Completed', value: 'Completed' }, value: { display_value: 'complete', value: 'complete' }, ola: { value: '', display_value: '' }, order: { display_value: '9,000', value: '9,000' } },
            { name: { display_value: 'Waiting for Approval', value: 'Waiting for Approval' }, value: { display_value: '', value: '' }, ola: { value: '1970-01-03 00:00:00', display_value: '2 Days' }, order: { display_value: '1,000', value: '1,000' } },
            { name: { display_value: 'Request Cancelled', value: 'Request Cancelled' }, value: { display_value: 'Request Cancelled', value: 'Request Cancelled' }, ola: { value: '', display_value: '' }, order: { display_value: '10,000', value: '10,000' } }
        ];

        beforeEach(() => {
            reads = [];
            tables = { stage_set_entry: () => ENTRIES };
            jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation((async (table: string, query: Record<string, string>) => {
                reads.push({ table, query });
                const rows = tables[table] ? tables[table](query) : [];
                return { status: 200, bodyObject: { result: rows } };
            }) as never);
        });

        afterEach(() => {
            jest.restoreAllMocks();
        });

        it('template_by_sys_id_skips_lookup', async () => {
            await resolveStageTemplate(instance, SET_ID.toUpperCase());
            expect(reads.map(read => read.table)).toEqual(['stage_set_entry']);
            expect(reads[0].query).toEqual({ sysparm_query: `set=${SET_ID}`, sysparm_display_value: 'all' });
        });

        it.each(['RITM^ORsys_id!=x', 'a=b', 'line\nbreak', 'star*', '   '])('template_identifier_with_caret_refused: %p', async ident => {
            await expect(resolveStageTemplate(instance, ident)).rejects.toThrow(/Refusing to look up stage template|must not be empty/);
            expect(reads).toEqual([]);
        });

        it('template_by_table_uses_stage_set_table', async () => {
            tables.stage_set_table = () => [{ set: SET_ID, table: 'sc_req_item' }];
            await resolveStageTemplate(instance, 'sc_req_item');
            expect(reads.map(read => read.table)).toEqual(['stage_set_table', 'stage_set_entry']);
            expect(reads[0].query.sysparm_query).toBe('table=sc_req_item^ORset.name=sc_req_item');
            expect(reads[1].query.sysparm_query).toBe(`set=${SET_ID}`);
        });

        it('template_by_exact_name_uses_stage_set', async () => {
            tables.stage_set = query => (query.sysparm_query === 'name=Requested Item' ? [{ sys_id: SET_ID, name: 'Requested Item' }] : []);
            await resolveStageTemplate(instance, 'Requested Item');
            expect(reads.map(read => read.query.sysparm_query)).toEqual([
                'table=Requested Item^ORset.name=Requested Item', 'name=Requested Item', `set=${SET_ID}`
            ]);
        });

        it('template_order_with_thousands_separator_parsed', async () => {
            const stages = await resolveStageTemplate(instance, SET_ID);
            const normal = stages.filter(stage => !stage.system).map(stage => stage.label);
            expect(normal).toEqual(['Waiting for Approval', 'Fulfillment']);
        });

        it('template_system_stages_sorted_first', async () => {
            const stages = await resolveStageTemplate(instance, SET_ID);
            expect(stages).toEqual([
                { label: 'Request Cancelled', value: 'Request Cancelled', duration: '1970-01-01 00:00:00', order: 0, system: true, componentIndexes: [] },
                { label: 'Completed', value: 'complete', duration: '1970-01-01 00:00:00', order: 1, system: true, componentIndexes: [] },
                { label: 'Waiting for Approval', value: 'waiting_for_approval', duration: '1970-01-03 00:00:00', order: 2, system: false, componentIndexes: [] },
                { label: 'Fulfillment', value: 'fulfillment', duration: '1970-01-01 00:00:00', order: 3, system: false, componentIndexes: [] }
            ]);
            // The specs build into inserts without `system`.
            const inserts = buildStageInserts(stages, FLOW_ID, ids('a', 'b', 'c', 'd'));
            expect(inserts.every(insert => !('system' in insert))).toBe(true);
        });

        it('template_ambiguous_like_match_refused', async () => {
            tables.stage_set = query => (query.sysparm_query.startsWith('nameLIKE')
                ? [{ sys_id: SET_ID, name: 'Request A' }, { sys_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', name: 'Request B' }]
                : []);
            await expect(resolveStageTemplate(instance, 'Request')).rejects.toThrow(
                /matches no stage set exactly and several partially: Request A \(a{32}\); Request B \(b{32}\)/
            );
            expect(reads.map(read => read.table)).not.toContain('stage_set_entry');
        });

        it('single_like_match_used', async () => {
            tables.stage_set = query => (query.sysparm_query.startsWith('nameLIKE') ? [{ sys_id: SET_ID, name: 'Request Stages' }] : []);
            const stages = await resolveStageTemplate(instance, 'Request');
            expect(stages).toHaveLength(4);
            expect(reads[2].query.sysparm_query).toBe('nameLIKERequest^ORDERBYname');
        });

        it('ambiguous_exact_matches_refused', async () => {
            tables.stage_set_table = () => [{ set: SET_ID }, { set: { value: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } }];
            await expect(resolveStageTemplate(instance, 'sc_req_item')).rejects.toThrow(/is ambiguous/);
            tables.stage_set_table = () => [];
            tables.stage_set = () => [{ sys_id: SET_ID }, { sys_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }];
            await expect(resolveStageTemplate(instance, 'Dup')).rejects.toThrow(/2 stage sets have that name/);
        });

        it('not_found_and_no_entries_reported', async () => {
            await expect(resolveStageTemplate(instance, 'Nothing')).rejects.toThrow(/not found in stage_set or stage_set_table/);
            tables.stage_set_entry = () => [];
            await expect(resolveStageTemplate(instance, SET_ID)).rejects.toThrow(/No stage entries found/);
        });

        it('failed_read_reported', async () => {
            jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation((async () => ({ status: 403, bodyObject: {} })) as never);
            await expect(resolveStageTemplate(instance, SET_ID)).rejects.toThrow(/Unexpected Table API reply reading stage_set_entry \(status 403\)/);
        });
    });
});
