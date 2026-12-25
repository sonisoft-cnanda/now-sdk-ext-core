import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { AggregateQuery } from '../../../../src/sn/aggregate/AggregateQuery';
import { refusalFor } from '../../../../src/policy/PolicyRefusal';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableProfile } from '../../../../src/sn/table/TableProfile';
import { TableBehaviorSummary, TableFacet, TableFacetId, TableProfileOptions, TableProfileResult } from '../../../../src/sn/table/TableProfileModels';
import { TableProfileText } from '../../../../src/sn/table/TableProfileText';
import { FakeInstance, fakeTableApi, id, Row, tableRows } from './fixtures/fakeTableApi';

/** The columns of the configuration tables the behaviour reader looks at before it queries them. */
const SOURCE_FIELDS: Record<string, string[]> = {
    sys_script: ['collection', 'active', 'name', 'when', 'order', 'condition', 'filter_condition', 'script', 'action_insert', 'action_update', 'action_delete', 'action_query', 'abort_action'],
    sys_script_client: ['table', 'name', 'active', 'applies_extended', 'type', 'field', 'script', 'ui_type', 'view', 'global'],
    sys_ui_action: ['table', 'name', 'active', 'condition', 'sys_overrides', 'action_name', 'script', 'form_button', 'list_button', 'client'],
    sys_ui_policy: ['table', 'active', 'inherit', 'conditions', 'reverse_if_false', 'script_true', 'script_false', 'short_description', 'on_load'],
    sys_ui_policy_action: ['ui_policy', 'field', 'mandatory', 'disabled', 'visible'],
    sys_data_policy2: ['model_table', 'active', 'inherit', 'conditions', 'apply_import_set', 'apply_soap', 'enforce_ui', 'short_description'],
    sys_data_policy_rule: ['sys_data_policy', 'field', 'mandatory', 'disabled'],
    wf_workflow_version: ['table', 'name', 'active', 'published', 'workflow', 'condition'],
    sys_flow_record_trigger: ['table', 'active', 'run_on_extended', 'condition', 'insert', 'update', 'trigger_strategy'],
    sys_hub_flow: ['name', 'active', 'remote_trigger_id', 'type', 'status'],
    sys_state_model: ['table', 'active', 'condition'], sttrm_model: ['table_name', 'active', 'state_field'],
    sys_hub_trigger_instance_v2: ['flow', 'trigger_type', 'trigger_inputs', 'published_version'],
    sys_ui_action_role: ['sys_ui_action', 'sys_user_role'], sys_ui_action_view: ['sys_ui_action', 'sys_ui_view', 'visibility']
};
let fake: FakeInstance;
let next = 9000;
let count: ReturnType<typeof jest.spyOn>;
const column = (name: string, element: string, extra: Row = {}): Row => ({
    sys_id: id(next++), name, element, column_label: element, internal_type: 'string', max_length: '40', mandatory: 'false', read_only: 'false', active: 'true', ...extra
});
const acl = (name: string, operation: string, roles: string[]): void => {
    const row = { sys_id: id(next++), name, operation: id(1), 'operation.name': operation, type: id(2), 'type.name': 'record', active: 'true', condition: '', script: '' };
    fake.rows.sys_security_acl.push(row);
    for (const role of roles) fake.rows.sys_security_acl_role.push({ sys_id: id(next++), sys_security_acl: row.sys_id, sys_user_role: id(next++), 'sys_user_role.name': role });
};
const describeTable = async (options: TableProfileOptions = {}, table = 'incident'): Promise<TableProfileResult> => new TableProfile({} as ServiceNowInstance).describe(table, options);
const facet = (profile: TableProfileResult, facetId: TableFacetId): TableFacet => profile.facets.find(entry => entry.id === facetId)!;
const behavior = (profile: TableProfileResult, name: string): TableBehaviorSummary => profile.behavior!.find(entry => entry.name === name)!;

beforeEach(() => {
    jest.restoreAllMocks();
    next = 9000;
    const sources = Object.keys(SOURCE_FIELDS);
    const UI_POLICY = id(301), DATA_POLICY = id(302), MAIN = id(401), CLOSURE = id(402), FORM = id(403);
    fake = fakeTableApi({
        sys_db_object: tableRows(['incident', 'task'], ['change_request', 'task'], ...sources.map(name => [name])),
        sys_dictionary: [
            column('incident', 'caller_id', { internal_type: 'reference', reference: 'sys_user', mandatory: 'true' }),
            column('incident', 'close_code'),
            column('task', 'state', { internal_type: 'integer', default_value: '1' }),
            column('task', 'close_notes'),
            column('task', 'sys_created_on', { internal_type: 'glide_date_time' }),
            ...sources.flatMap(name => ['sys_id', ...SOURCE_FIELDS[name]].map(element => ({ sys_id: id(next++), name, element })))
        ],
        sys_dictionary_override: [], sys_documentation: [],
        sys_choice: [
            { sys_id: id(next++), name: 'incident', element: 'state', value: '1', label: 'New', language: 'en', inactive: 'false', sequence: '1' },
            { sys_id: id(next++), name: 'incident', element: 'state', value: '6', label: 'Resolved', language: 'en', inactive: 'false', sequence: '6' }
        ],
        sys_script: [
            { sys_id: id(201), collection: 'incident', name: 'Autoclose', active: 'true', when: 'async', order: '100', action_update: 'true', filter_condition: 'state=6', script: 'SECRET BODY' },
            { sys_id: id(202), collection: 'task', name: 'Abort resolve without resolution data', active: 'true', when: 'before', order: '200', action_update: 'true', action_insert: 'false',
                filter_condition: 'stateCHANGESTO6^close_notesISEMPTY', abort_action: 'true' },
            { sys_id: id(203), collection: 'incident', name: 'Populate resolved', active: 'true', when: 'before', order: '50', action_update: 'true' },
            { sys_id: id(204), collection: 'incident', name: 'Retired rule', active: 'false', when: 'before' },
            { sys_id: id(205), collection: 'change_request', name: 'Not ours', active: 'true', when: 'before' }
        ],
        sys_script_client: [{ sys_id: id(211), table: 'incident', name: 'Validate on submit', active: 'true', applies_extended: 'false', type: 'onSubmit', script: 'x' }],
        sys_ui_action: [{ sys_id: id(221), table: 'incident', name: 'Resolve', active: 'true', form_button: 'true', condition: 'current.state != 6', action_name: 'resolve_incident' },
            { sys_id: id(222), table: 'global', name: 'Update', active: 'true', form_button: 'true' }],
        sys_ui_policy: [{ sys_id: UI_POLICY, table: 'incident', short_description: 'Make close info mandatory', active: 'true', inherit: 'false', conditions: 'stateIN6,7', reverse_if_false: 'true' }],
        sys_ui_policy_action: [{ sys_id: id(next++), ui_policy: UI_POLICY, field: 'close_code', mandatory: 'true', disabled: 'ignore', visible: 'ignore' }],
        sys_data_policy2: [{ sys_id: DATA_POLICY, model_table: 'task', short_description: 'Resolution notes required', active: 'true', inherit: 'true', conditions: 'stateIN6,7', apply_import_set: 'true', apply_soap: 'true', enforce_ui: 'true' }],
        sys_data_policy_rule: [{ sys_id: id(next++), sys_data_policy: DATA_POLICY, field: 'close_notes', mandatory: 'true', disabled: 'ignore' }],
        wf_workflow_version: [], sys_flow_record_trigger: [], sys_hub_flow: [], sys_state_model: [], sttrm_model: [], sys_hub_trigger_instance_v2: [],
        sys_ui_action_role: [], sys_ui_action_view: [],
        sys_security_acl: [], sys_security_acl_role: [],
        sys_ui_view: [{ sys_id: 'Default view', name: '', title: 'Default view' }, { sys_id: id(500), name: 'ess', title: 'Self Service' }],
        sys_ui_section: [
            { sys_id: MAIN, name: 'incident', view: 'Default view', caption: '' }, { sys_id: CLOSURE, name: 'incident', view: 'Default view', caption: 'Resolution Information' },
            { sys_id: id(404), name: 'incident', view: id(500), caption: '' }
        ],
        sys_ui_form: [{ sys_id: FORM, name: 'incident', view: 'Default view' }],
        sys_ui_form_section: [{ sys_id: id(next++), sys_ui_form: FORM, sys_ui_section: MAIN, position: '0' }, { sys_id: id(next++), sys_ui_form: FORM, sys_ui_section: CLOSURE, position: '1' }],
        sys_ui_element: [
            { sys_id: id(next++), sys_ui_section: MAIN, element: 'caller_id', type: '', position: '0' }, { sys_id: id(next++), sys_ui_section: MAIN, element: 'state', type: '', position: '1' },
            { sys_id: id(next++), sys_ui_section: CLOSURE, element: 'close_code', type: '', position: '0' }, { sys_id: id(next++), sys_ui_section: CLOSURE, element: 'close_notes', type: '', position: '1' }
        ]
    });
    // An instance returns every field asked for; a row without one reads as hidden by an ACL.
    for (const name of sources) {
        fake.rows[name] = (fake.rows[name] ?? []).map(row => ({ ...Object.fromEntries(SOURCE_FIELDS[name].map(field => [field, ''])), ...row }));
    }
    acl('incident', 'read', ['itil']);
    acl('incident.*', 'write', ['itil']);
    acl('task', 'read', ['task_reader']);
    count = jest.spyOn(AggregateQuery.prototype, 'count').mockResolvedValue(14207);
});

describe('TableProfile', () => {
    it('returns every kind of thing on the table in one call, in a fixed order', async () => {
        const profile = await describeTable();
        expect(profile.facets.map(entry => entry.id)).toEqual(['columns', 'business_rules', 'data_policies', 'acls', 'flows', 'workflows',
            'ui_policies', 'client_scripts', 'ui_actions', 'form', 'state_models']);
        expect(profile.table).toMatchObject({ name: 'incident', ancestors: [{ name: 'task' }] });
        expect(profile.records).toBe(14207);
        expect(profile.status).toBe('complete');
        expect(Number.isNaN(Date.parse(profile.asOf))).toBe(false);
    });

    it('never reports access controls it could not read as none', async () => {
        fake.hidden = table => table === 'sys_security_acl';
        const result = await describeTable();
        const acls = result.facets.find(facet => facet.id === 'acls')!;
        expect(acls.status).toBe('partial');
        expect(acls.reason).toContain('cannot be read by this user (sys_security_acl)');
        expect(result.status).toBe('partial');
    });

    it('stays complete for a view that exists and has no sections on the table', async () => {
        fake.rows.sys_ui_view.push({ sys_id: id(777), name: 'mobile', title: 'Mobile' });
        expect((await describeTable({ view: 'mobile' })).status).toBe('complete');
    });

    it('says that the view asked for does not exist', async () => {
        const result = await describeTable({ view: 'nosuch' });
        expect(result.warnings.map(warning => warning.message).join(' ')).toContain('There is no view named "nosuch" on this instance');
    });

    it('says where each kind takes effect: on the server, or only in a form', async () => {
        const runs = Object.fromEntries((await describeTable()).facets.map(entry => [entry.id, entry.runs]));
        expect(runs).toMatchObject({
            columns: 'n/a', business_rules: 'server', data_policies: 'server', acls: 'server', flows: 'server', workflows: 'server',
            ui_policies: 'form', client_scripts: 'form', ui_actions: 'form', form: 'form'
        });
    });

    it('counts each kind by the table it is defined on, and prints a real zero', async () => {
        const profile = await describeTable();
        expect(facet(profile, 'columns')).toMatchObject({
            status: 'complete', total: 5, byTable: [{ table: 'incident', count: 2, inherited: false }, { table: 'task', count: 3, inherited: true }],
            summary: { mandatory: 1, reference: 1, withChoices: 1, system: 1 }
        });
        expect(facet(profile, 'business_rules')).toMatchObject({ status: 'complete', total: 3, byTable: [{ table: 'incident', count: 2 }, { table: 'task', count: 1, inherited: true }] });
        expect(facet(profile, 'data_policies')).toMatchObject({ total: 1, byTable: [{ table: 'incident', count: 0 }, { table: 'task', count: 1 }] });
        // The UI action on global is counted, not listed (see the global tests below).
        expect(facet(profile, 'ui_actions')).toMatchObject({ total: 1, byTable: [{ table: 'incident', count: 1 }], summary: { globalNotListed: 1 } });
        expect(facet(profile, 'acls')).toMatchObject({ total: 3, summary: { tableLevel: 2, fieldLevel: 1, shadowed: 1 } });
        expect(facet(profile, 'form')).toMatchObject({ total: 2, summary: { view: 'Default view', fields: 4, otherViews: ['Self Service'] } });
        expect(facet(profile, 'flows')).toMatchObject({ status: 'complete', total: 0, byTable: [{ table: 'incident', count: 0, inherited: false }] });
        expect(facet(profile, 'workflows')).toMatchObject({ status: 'complete', total: 0 });
    });

    it('returns the things themselves: columns with inherited ones and choices, access controls with roles, the form by section', async () => {
        const profile = await describeTable();
        expect(profile.columns!.map(entry => `${entry.definedOn}.${entry.name}`)).toEqual(['incident.caller_id', 'incident.close_code', 'task.close_notes', 'task.state', 'task.sys_created_on']);
        expect(profile.columns!.find(entry => entry.name === 'state')!.choices).toEqual({ count: 2, table: 'incident', kind: 'dropdown', allowsNone: true, values: [{ value: '1', label: 'New' }, { value: '6', label: 'Resolved' }] });
        expect(profile.acls!.map(entry => `${entry.name}/${entry.operation}:${entry.roles.join(',')}`)).toEqual(['incident/read:itil', 'incident.*/write:itil', 'task/read:task_reader']);
        expect(profile.form!.sections.map(entry => `${entry.caption}:${entry.elements.map(element => element.name).join(',')}`)).toEqual([':caller_id,state', 'Resolution Information:close_code,close_notes']);
    });

    describe('behaviour summaries', () => {
        it('reduce a business rule to when it runs, on what, its condition and whether it aborts', async () => {
            const rule = behavior(await describeTable(), 'Abort resolve without resolution data');
            expect(rule).toMatchObject({
                category: 'business_rules', table: 'task', inherited: true, active: true,
                reference: { kind: 'business_rules', sourceTable: 'sys_script', sysId: id(202) },
                summary: { when: 'before', order: 200, operations: ['update'], condition: 'stateCHANGESTO6^close_notesISEMPTY', aborts: true }
            });
        });

        it('list business rules in the order they run: before, then after, then async; by order number within one', async () => {
            const names = (await describeTable()).behavior!.filter(entry => entry.category === 'business_rules').map(entry => entry.name);
            expect(names).toEqual(['Populate resolved', 'Abort resolve without resolution data', 'Autoclose']);
        });

        it('give a policy its condition and what it does to each field, with the stored true, false or ignore', async () => {
            const profile = await describeTable();
            expect(behavior(profile, 'Make close info mandatory').summary).toEqual({
                conditions: 'stateIN6,7', reverseIfFalse: true, fields: [{ field: 'close_code', mandatory: 'true', readOnly: 'ignore', visible: 'ignore' }]
            });
            expect(behavior(profile, 'Resolution notes required')).toMatchObject({
                table: 'task', inherited: true,
                summary: { conditions: 'stateIN6,7', enforceUi: true, applyImportSet: true, applySoap: true, fields: [{ field: 'close_notes', mandatory: 'true', readOnly: 'ignore' }] }
            });
        });

        it('give a client script its type and a UI action where it shows', async () => {
            const profile = await describeTable();
            expect(behavior(profile, 'Validate on submit').summary).toEqual({ type: 'onSubmit' });
            expect(behavior(profile, 'Resolve').summary).toEqual({ actionName: 'resolve_incident', condition: 'current.state != 6', form: ['button'] });
            expect(behavior(await describeTable({ includeGlobal: true }), 'Update')).toMatchObject({ table: 'global', inherited: true });
        });

        it('never carry a script body', async () => {
            expect(JSON.stringify(await describeTable())).not.toContain('SECRET BODY');
            expect(fake.callsTo('sys_script').every(call => !call.fields.includes('script'))).toBe(true);
        });

        it('leave inactive items out unless asked', async () => {
            expect((await describeTable()).behavior!.map(entry => entry.name)).not.toContain('Retired rule');
            const all = await describeTable({ includeInactive: true });
            expect(behavior(all, 'Retired rule').active).toBe(false);
        });
    });

    describe('what is defined on global', () => {
        beforeEach(() => {
            const fields = Object.fromEntries(SOURCE_FIELDS.sys_script.map(field => [field, '']));
            fake.rows.sys_script.push(
                { ...fields, sys_id: id(250), collection: 'global', name: 'getMyApprovals', active: 'true', when: 'before' },
                { ...fields, sys_id: id(251), collection: 'global', name: 'String functions', active: 'true', when: 'after' },
                { ...fields, sys_id: id(252), collection: 'global', name: 'global events', active: 'true', when: 'after', action_insert: 'true', action_update: 'true' },
                { ...fields, sys_id: id(253), collection: 'global', name: 'Retired global', active: 'false', when: 'before' }
            );
        });

        it('is counted and not listed by default: it applies to every table and says little about this one', async () => {
            const profile = await describeTable();
            const rules = facet(profile, 'business_rules');
            expect(rules).toMatchObject({ status: 'complete', total: 3, summary: { globalNotListed: 3, globalWithOperation: 1 } });
            expect(rules.byTable.map(entry => entry.table)).toEqual(['incident', 'task']);
            expect(profile.behavior!.some(entry => entry.table === 'global')).toBe(false);
            expect(facet(profile, 'ui_actions').summary).toEqual({ globalNotListed: 1 });
        });

        it('is listed when asked for, marked as inherited from global, and then not counted apart', async () => {
            const profile = await describeTable({ includeGlobal: true });
            const rules = facet(profile, 'business_rules');
            expect(rules.total).toBe(6);
            expect(rules.byTable).toEqual(expect.arrayContaining([{ table: 'global', count: 3, inherited: true }]));
            expect(rules.summary).toBeUndefined();
            expect(behavior(profile, 'global events')).toMatchObject({ table: 'global', inherited: true, summary: { operations: ['insert', 'update'], when: 'after' } });
            // One with no operation set defines functions and acts on no record: its summary has no operations.
            expect(behavior(profile, 'getMyApprovals').summary.operations).toBeUndefined();
            expect(facet(profile, 'ui_actions')).toMatchObject({ total: 2 });
        });

        it('counts inactive ones only when inactive items were asked for', async () => {
            expect(facet(await describeTable({ includeInactive: true }), 'business_rules').summary).toMatchObject({ globalNotListed: 4 });
        });

        it('checks the table on the rows returned, so an instance that ignores the query term cannot inflate the count', async () => {
            const spy = jest.mocked((await import('../../../../src/comm/http/TableAPIRequest')).TableAPIRequest.prototype.get);
            const answer = spy.getMockImplementation()!;
            spy.mockImplementation((table: string, params: object) => {
                const query = params as { sysparm_query?: string };
                return answer(table, { ...query, sysparm_query: (query.sysparm_query ?? '').replace('collection=global^', '') });
            });
            expect(facet(await describeTable({ facets: ['business_rules'] }), 'business_rules').summary).toMatchObject({ globalNotListed: 3 });
        });

        it('is not asked about when business rules and UI actions were not', async () => {
            await describeTable({ facets: ['columns', 'data_policies'] });
            expect(fake.callsTo('sys_script')).toHaveLength(0);
            expect(fake.callsTo('sys_ui_action')).toHaveLength(0);
        });
    });

    describe('a part that cannot be read', () => {
        it('is unavailable with the reason, never zero, and the other parts are still returned', async () => {
            fake.failures.sys_script = 403;
            const profile = await describeTable();
            const rules = facet(profile, 'business_rules');
            expect(rules.status).toBe('unavailable');
            expect(rules.total).toBeUndefined();
            expect(rules.reason).toMatch(/sys_script/);
            expect(facet(profile, 'data_policies')).toMatchObject({ status: 'complete', total: 1 });
            expect(facet(profile, 'columns').total).toBe(5);
            expect(profile.status).toBe('partial');
        });

        it('carries on whether the roles of the access controls were read, and the text does not call them unrestricted', async () => {
            expect((await describeTable({ facets: ['acls'], records: false })).aclRolesRead).toBe('complete');
            fake.failures.sys_security_acl_role = 403;
            const profile = await describeTable({ facets: ['acls'], records: false });
            expect(profile.aclRolesRead).toBe('failed');
            const text = new TableProfileText().render(profile).join('\n');
            expect(text).toContain('roles unknown');
            expect(text).not.toContain('no role required');
        });

        it('covers the columns, the access controls and the form too', async () => {
            fake.failures.sys_dictionary_override = 403;
            fake.failures.sys_security_acl = 403;
            fake.failures.sys_ui_section = 500;
            const profile = await describeTable({ facets: ['columns', 'acls', 'form'] });
            expect(facet(profile, 'acls')).toMatchObject({ status: 'unavailable', byTable: [] });
            expect(facet(profile, 'form')).toMatchObject({ status: 'unavailable' });
            // Overrides are not essential to the columns: the facet is partial and says what is missing.
            expect(facet(profile, 'columns')).toMatchObject({ status: 'partial', total: 5 });
            expect(facet(profile, 'columns').reason).toBeTruthy();
            expect(profile.acls).toBeUndefined();
            expect(profile.form).toBeUndefined();
        });

        it('explains a partial kind from what its items reported, once', async () => {
            // A field the instance did not return for one rule: the discovery marks the item, and the index says why.
            delete fake.rows.sys_script.find(row => row.name === 'Autoclose')!.filter_condition;
            const rules = facet(await describeTable({ facets: ['business_rules'] }), 'business_rules');
            expect(rules).toMatchObject({ status: 'partial', total: 3 });
            expect(rules.reason).toMatch(/filter_condition/);
        });

        it('is a warning for the record count, which needs access to the data and not the configuration', async () => {
            count.mockRejectedValue(new Error("Failed to count records in table 'incident'. Status: 403"));
            const profile = await describeTable();
            expect(profile.records).toBeUndefined();
            expect(profile.warnings).toEqual([expect.objectContaining({ sourceTable: 'incident', message: expect.stringContaining('may not read them') })]);
            expect(profile.facets.every(entry => entry.status === 'complete')).toBe(true);
        });

        it('throws when it is the table itself', async () => {
            await expect(describeTable({}, 'nope')).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'not_found' } });
        });

        it('rethrows a policy refusal from any part, and from the count', async () => {
            const refusal = refusalFor('write', '--read-only', 'Remove --read-only.');
            fake.failures.sys_security_acl = refusal;
            await expect(describeTable()).rejects.toBe(refusal);
            fake.failures = {};
            count.mockRejectedValue(refusal);
            await expect(describeTable()).rejects.toBe(refusal);
        });
    });

    describe('options', () => {
        it('reads only the kinds asked for; a kind left out is absent, not zero', async () => {
            const profile = await describeTable({ facets: ['business_rules', 'acls'], records: false });
            expect(profile.facets.map(entry => entry.id)).toEqual(['business_rules', 'acls']);
            expect(profile.columns).toBeUndefined();
            expect(profile.form).toBeUndefined();
            expect(profile.records).toBeUndefined();
            expect(count).not.toHaveBeenCalled();
            for (const table of ['sys_ui_section', 'sys_ui_policy', 'sys_choice']) expect(fake.callsTo(table)).toHaveLength(0);
        });

        it('passes the view to the form', async () => {
            const profile = await describeTable({ facets: ['form'], view: 'ess' });
            expect(facet(profile, 'form')).toMatchObject({ total: 1, summary: { view: 'Self Service' } });
        });

        it('a view with no form is a complete answer of zero sections', async () => {
            const profile = await describeTable({ facets: ['form'] }, 'task');
            expect(facet(profile, 'form')).toMatchObject({ status: 'complete', total: 0, byTable: [] });
            expect(profile.status).toBe('complete');
        });
    });

    it('reads the kinds side by side: the longest chain of requests, one waiting for the next, stays short', async () => {
        // Measured on a real instance: the behaviour kinds were read one after another, thirty-three requests end
        // to end, and the call took four to seven seconds. Requests are released here in waves: everything that
        // is waiting is answered at once, so the number of waves is the length of the longest chain.
        const spy = jest.mocked((await import('../../../../src/comm/http/TableAPIRequest')).TableAPIRequest.prototype.get);
        const answer = spy.getMockImplementation()!;
        const waiting: Array<() => void> = [];
        spy.mockImplementation((table: string, params: object) => new Promise(resolve => { waiting.push(() => resolve(answer(table, params))); }));
        let finished = false;
        const run = describeTable().finally(() => { finished = true; });
        let waves = 0;
        for (let turn = 0; !finished && turn < 2000; turn++) {
            await new Promise(resolve => setImmediate(resolve));
            if (waiting.length) {
                waves++;
                for (const release of waiting.splice(0)) release();
            }
        }
        const profile = await run;
        expect(profile.facets).toHaveLength(11);
        // Four reads at a time (see RequestGate). One kind after another, and a column lookup per metadata
        // table, as it was, took thirty-two waves.
        expect(waves).toBeLessThanOrEqual(11);
    });

    it('stays within a bounded number of requests for a table with one ancestor', async () => {
        await describeTable();
        // 57 before the column lists of the metadata tables were read in one batch.
        expect(fake.calls.length).toBeLessThanOrEqual(35);
        // One dictionary read for all the metadata tables, not one each.
        expect(fake.callsTo('sys_dictionary').filter(call => call.query.includes('sys_script')).length).toBe(1);
    });

    it('marks a kind with more items than it read as a lower bound', async () => {
        fake.rows.sys_script_client = Array.from({ length: 230 }, (_unused, index) => ({
            ...Object.fromEntries(SOURCE_FIELDS.sys_script_client.map(field => [field, ''])),
            sys_id: id(20000 + index), table: 'incident', name: `cs ${index}`, active: 'true', applies_extended: 'false', type: 'onLoad'
        }));
        const scripts = facet(await describeTable({ facets: ['client_scripts'] }), 'client_scripts');
        expect(scripts).toMatchObject({ status: 'partial', total: 200, atLeast: true });
        expect(scripts.reason).toMatch(/More than 200 exist/);
    });
});
