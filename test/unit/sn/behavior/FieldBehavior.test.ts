import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { FieldBehavior } from '../../../../src/sn/behavior/FieldBehavior';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';

const RECORD = 'c'.repeat(32), hex = (digit: string): string => digit.repeat(32);
type Row = Record<string, string>;
let tables: Record<string, Row[]>, conditions: Record<string, boolean | Error>, asked: string[];
let behavior: FieldBehavior;
const explain = () => behavior.explain('incident', RECORD, 'state');
const uiPolicy = (id: string, extra: Row = {}, action: Row = {}) => {
    tables['sys_ui_policy'].push({ sys_id: hex(id), short_description: `ui ${id}`, table: 'incident', conditions: '', inherit: 'false', reverse_if_false: 'true', global: 'true', view: '', ...extra });
    tables['sys_ui_policy_action'].push({ sys_id: id, ui_policy: hex(id), mandatory: 'ignore', disabled: 'ignore', visible: 'ignore', ...action });
};
const dataPolicy = (id: string, extra: Row = {}, action: Row = {}) => {
    tables['sys_data_policy2'].push({ sys_id: hex(id), short_description: `data ${id}`, model_table: 'incident', conditions: '', inherit: 'false', reverse_if_false: 'true', enforce_ui: 'true', ...extra });
    tables['sys_data_policy_rule'].push({ sys_id: id, sys_data_policy: hex(id), mandatory: 'ignore', disabled: 'ignore', ...action });
};

beforeEach(() => {
    tables = {
        sys_dictionary: [{ sys_id: '1', name: 'task', element: 'state', internal_type: 'integer', mandatory: 'false', read_only: 'false' }], sys_dictionary_override: [], sys_script_client: [],
        sys_ui_policy: [], sys_ui_policy_action: [], sys_data_policy2: [], sys_data_policy_rule: []
    };
    conditions = {};
    asked = [];
    jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation(((table: string, query: Row) => {
        const text = query['sysparm_query'];
        let result = tables[table] ?? [];
        if (table === 'sys_db_object') result = [{ name: /^name=(\w+)/.exec(text)![1], 'super_class.name': text.includes('incident') ? 'task' : '' }];
        if (table === 'incident') {
            const group = text.replace(new RegExp(`\\^?sys_id=${RECORD}.*$`), ''), answer = group ? conditions[group] : true;
            asked.push(text);
            if (answer instanceof Error) return Promise.reject(answer);
            result = answer ? [{ sys_id: RECORD }] : [];
        }
        return Promise.resolve({ status: 200, bodyObject: { result } });
    }) as never);
    behavior = new FieldBehavior(new ServiceNowInstance({ alias: 'unit-test' }));
});
afterEach(() => jest.restoreAllMocks());

describe('explain', () => {
    it('starts with the dictionary, and lets the nearest override that overrides replace it', async () => {
        tables['sys_dictionary'][0]['read_only'] = 'true';
        expect(await explain()).toMatchObject({ definedOn: 'task', type: 'integer', readOnly: { onForm: 'yes', onServer: 'yes' }, mandatory: { onForm: 'no' } });
        tables['sys_dictionary_override'] = [{ sys_id: '2', name: 'incident', mandatory: 'true', mandatory_override: 'false', read_only: 'false', read_only_override: 'true' }];
        expect(await explain()).toMatchObject({ readOnly: { onForm: 'no', onServer: 'no' }, mandatory: { onForm: 'no' } });
    });
    it('a UI policy counts on the form only, and a data policy everywhere', async () => {
        uiPolicy('1', {}, { visible: 'false', disabled: 'true' });
        dataPolicy('2', {}, { mandatory: 'true' });
        expect(await explain()).toMatchObject({ hidden: { onForm: 'yes', onServer: 'no' }, readOnly: { onForm: 'yes', onServer: 'no' }, mandatory: { onForm: 'yes', onServer: 'yes' } });
        tables['sys_data_policy2'][0]['enforce_ui'] = 'false';
        expect((await explain()).mandatory).toEqual({ onForm: 'no', onServer: 'yes' });
    });
    it('tests conditions on the record, and reverses when the policy does', async () => {
        uiPolicy('1', { conditions: 'state=3^EQ' }, { mandatory: 'true' });
        conditions['state=3'] = true;
        expect((await explain()).mandatory.onForm).toBe('yes');
        expect(asked).toContain(`state=3^sys_id=${RECORD}`);
        conditions['state=3'] = false;
        tables['sys_dictionary'][0]['mandatory'] = 'true';
        expect((await explain()).mandatory.onForm).toBe('no');
        tables['sys_ui_policy'][0]['reverse_if_false'] = 'false';
        const result = await explain();
        expect(result.mandatory.onForm).toBe('yes');
        expect(result.effects.at(-1)).toMatchObject({ applies: 'no', reason: 'its condition is false' });
    });
    it('one group of a condition is enough', async () => {
        uiPolicy('1', { conditions: 'a=1^NQb=2^EQ' }, { mandatory: 'true' });
        Object.assign(conditions, { 'a=1': false, 'b=2': true });
        expect((await explain()).mandatory.onForm).toBe('yes');
    });
    it.each<[string, RegExp]>([['a=javascript:gs.getUserID()^EQ', /runs a script/], ['stateCHANGESTO3^EQ', /about a change/], ['broken=1^EQ', /could not be tested/]])('does not guess about %s', async (condition, reason) => {
        conditions['broken=1'] = new Error('Request failed with status 400');
        uiPolicy('1', { conditions: condition }, { mandatory: 'true' });
        const result = await explain();
        expect(result.mandatory).toEqual({ onForm: 'unknown', onServer: 'no' });
        expect(result.effects.at(-1)!.reason).toMatch(reason);
        expect(asked.join()).not.toMatch(/javascript|CHANGES/);
    });
    it('a later policy decides, also after an unknown one', async () => {
        uiPolicy('1', { conditions: 'stateCHANGES' }, { mandatory: 'true' });
        uiPolicy('2', {}, { mandatory: 'false' });
        expect((await explain()).mandatory.onForm).toBe('no');
    });
    it('leaves out parents that do not pass policies on, and keeps a form view apart', async () => {
        uiPolicy('1', { table: 'task' }, { mandatory: 'true' });
        uiPolicy('2', { global: 'false', view: 'sow' }, { disabled: 'true' });
        const result = await explain();
        expect([result.mandatory.onForm, result.readOnly.onForm]).toEqual(['no', 'no']);
        expect(result.effects.at(-1)).toMatchObject({ where: 'sow', value: true });
        tables['sys_ui_policy'][0]['inherit'] = 'true';
        expect((await explain()).mandatory.onForm).toBe('yes');
    });
    it('lists client scripts that name the field as a word', async () => {
        const script = (id: string, extra: Row): Row => ({ sys_id: id, name: id, table: 'incident', type: 'onLoad', field: '', applies_extended: 'false', script: '', ...extra });
        tables['sys_script_client'] = [script('field', { field: 'state' }), script('text', { script: "g_form.setMandatory('state', true)" }), script('longer', { script: 'incident_state' }), script('parent', { table: 'task', field: 'state' })];
        const result = await explain();
        expect(result.clientScripts.map(entry => entry.name)).toEqual(['field', 'text']);
        expect(result.notes[0]).toContain('2 client script(s)');
    });
    it('refuses a missing field or record', async () => {
        await expect(behavior.explain('incident', 'x', 'state')).rejects.toThrow(/sys_id/);
        await expect(behavior.explain('incident', RECORD, 'a.b')).rejects.toThrow(/field name/);
        tables['sys_dictionary'] = [];
        await expect(explain()).rejects.toThrow(/no field state/);
    });
});

describe('checkFields', () => {
    const column = (element: string, internal_type = 'string'): Row => ({ sys_id: element, element, internal_type });
    it('finds unknown names, with suggestions, and conditions written as display text', async () => {
        tables['sys_dictionary'] = [column('sys_id'), column('conditions', 'conditions'), column('short_description')];
        expect(await behavior.checkFields('sys_ui_policy', { condition: 'x', conditions: 'Active = true', short_description: 'Active = true' })).toEqual({
            table: 'sys_ui_policy', unknown: [{ name: 'condition', suggestions: ['conditions'] }], displayConditions: ['conditions'] });
        expect((await behavior.checkFields('sys_ui_policy', { conditions: 'active=true^EQ' })).displayConditions).toEqual([]);
    });
    it('does not accept an inactive typo or let an inactive row replace an active condition', async () => {
        tables.sys_dictionary = [column('sys_id'), column('conditions', 'conditions'), { ...column('conditions'), active: 'false' },
            { ...column('conditons'), active: '0' }];
        const result = await behavior.checkFields('sys_ui_policy', { conditons: 'x', conditions: 'Active = true' });
        expect(result.unknown).toEqual([{ name: 'conditons', suggestions: ['conditions'] }]);
        expect(result.displayConditions).toEqual(['conditions']);
    });
    it('says nothing on an incomplete dictionary', async () => {
        tables['sys_dictionary'] = [column('conditions')];
        await expect(behavior.checkFields('sys_ui_policy', { x: 1 })).rejects.toThrow(/cannot be read completely/);
    });
});
