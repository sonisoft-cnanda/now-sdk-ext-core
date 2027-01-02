import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { EffectiveSchema } from '../../../../src/sn/table/EffectiveSchema';
import { explainField } from '../../../../src/sn/table/internal/FieldProvenance';
import { fakeTableApi, id, Row, tableRows } from './fixtures/fakeTableApi';

const instance = {} as ServiceNowInstance;
const explain = () => explainField(instance, 'server', 'owner');
const definition = (n: number, name: string): Row => ({ sys_id: id(n), name, element: 'owner', active: '1',
    mandatory: true, read_only: false, reference: { value: 'sys_user' }, use_dynamic_default: false,
    default_value: 'javascript:secretCanary()', dynamic_default_value: 'privateCanary' });
const override = (n: number, name: string): Row => ({ sys_id: id(n), name, element: 'owner',
    mandatory_override: false, read_only_override: false, default_value_override: false });
function fixture() {
    return fakeTableApi({ sys_db_object: tableRows(['server', 'hardware', 'ci', 'base']),
        sys_dictionary: [{ ...definition(1, 'server'), active: { value: '0' } }, definition(2, 'hardware'), definition(3, 'base')],
        sys_dictionary_override: [
            { ...override(4, 'server'), mandatory_override: { value: true }, mandatory: '0', default_value_override: true, default_value: { value: '' } },
            { ...override(5, 'hardware'), read_only_override: true, read_only: 'true' },
            { ...override(6, 'ci'), mandatory_override: true, mandatory: true }
        ] });
}
afterEach(() => { jest.restoreAllMocks(); });

describe('read-only field provenance', () => {
    it('joins through stored parents, separates origin, nearest and individual settings, and never reads display facets', async () => {
        const api = fixture();
        api.rows.sys_db_object[0].super_class = { value: id(1001), display_value: 'not_the_parent' };
        api.failures.sys_documentation = 403;
        const report = await explain();
        expect(api.calls.map(call => call.table)).toEqual([...Array(4).fill('sys_db_object'), 'sys_dictionary', 'sys_dictionary_override']);
        expect(api.calls[4].query).toBe('nameINserver,hardware,ci,base^element=owner^ORDERBYsys_id');
        expect(report.hierarchy).toMatchObject({ root: 'base', edges: [
            { child: 'server', parent: 'hardware', parentRef: 't2', rowRef: 't2' },
            { child: 'hardware', parent: 'ci', parentRef: 't3', rowRef: 't3' },
            { child: 'ci', parent: 'base', parentRef: 't4', rowRef: 't4' }
        ] });
        expect(report.definitions[0]).toEqual({ row: 'dr1', table: 'server', active: false });
        expect(report.origin).toEqual({ basis: 'derived', from: 'dr3' });
        expect(report.selected).toEqual({ basis: 'derived', from: 'dr2' });
        expect(report.settings).toEqual({ mandatory: { basis: 'observed', from: 'or1', value: false },
            readOnly: { basis: 'observed', from: 'or2', value: true }, default: { basis: 'observed', from: 'or1', value: 'cleared' },
            reference: { basis: 'observed', from: 'dr2', value: 'sys_user' } });
        expect(JSON.stringify(report)).not.toMatch(/[a-f0-9]{32}|javascript|canary|not_the_parent/i);
        api.rows.sys_dictionary.reverse();
        api.rows.sys_dictionary_override.reverse();
        expect(await explain()).toEqual(report);
        expect(api.calls).toHaveLength(12);
        const legacy = await new EffectiveSchema(instance).read('server');
        expect(legacy.columns[0]).toMatchObject({ definedOn: 'base', overriddenOn: 'server', mandatory: false, readOnly: true, reference: 'sys_user' });
        expect(legacy.columns[0]).not.toHaveProperty('default');
        expect(api.calls).toHaveLength(20);
    });
    it('does not apply overrides beyond the selected entry or reveal dynamic values', async () => {
        const api = fixture();
        api.rows.sys_dictionary_override.splice(0, 2);
        Object.assign(api.rows.sys_dictionary[1], { mandatory: false, use_dynamic_default: 'true', reference: id(42) });
        const report = await explain();
        expect(report.settings).toMatchObject({ mandatory: { from: 'dr2', value: false }, default: { from: 'dr2', value: 'configured' },
            reference: { basis: 'unknown', reason: 'invalid' } });
        expect(JSON.stringify(report)).not.toMatch(/[a-f0-9]{32}|canary/i);
    });
    it('keeps missing default and switch cells distinct from clear or false, including the older spelling', async () => {
        const api = fixture();
        const first = api.rows.sys_dictionary_override[0];
        delete first.default_value;
        delete first.mandatory_override;
        delete first.read_only_override;
        first.override_read_only = '0';
        expect((await explain()).settings).toMatchObject({ mandatory: { reason: 'flag-unknown' }, default: { reason: 'missing' }, readOnly: { from: 'or2' } });
        first.default_value = null;
        expect((await explain()).settings.default).toEqual({ basis: 'unknown', reason: 'null' });
    });
    it('does not promote missing activity or break definition ties by order', async () => {
        const api = fixture();
        delete api.rows.sys_dictionary[0].active;
        expect(await explain()).toMatchObject({ selected: { reason: 'activity-unknown' }, origin: { from: 'dr3' }, settings: { reference: { basis: 'unknown' } } });
        api.rows.sys_dictionary[0].active = false;
        api.rows.sys_dictionary.push(definition(8, 'hardware'));
        expect(await explain()).toMatchObject({ selected: { reason: 'ambiguous' }, origin: { from: 'dr3' } });
    });
    it('limits ambiguity to the setting with competing enabled switches', async () => {
        const api = fixture();
        api.rows.sys_dictionary_override.push({ ...override(9, 'server'), mandatory_override: true, mandatory: true });
        expect((await explain()).settings).toMatchObject({ mandatory: { reason: 'ambiguous' }, readOnly: { from: 'or2' }, default: { value: 'cleared' } });
    });
    it('does not turn counted hidden competitors into a winner or invalidate independent sources', async () => {
        const api = fixture();
        api.hidden = (table, row) => table === 'sys_dictionary_override' && row.name === 'server';
        expect(await explain()).toMatchObject({ selected: { from: 'dr2' }, settings: { reference: { from: 'dr2' }, mandatory: { reason: 'partial-inventory' } } });
        api.hidden = (table, row) => table === 'sys_dictionary' && row.name === 'base';
        expect(await explain()).toMatchObject({ origin: { reason: 'partial-inventory' }, selected: { reason: 'partial-inventory' },
            sources: { dictionary: { gaps: ['unreturned'] } } });
    });
    it('preserves mandatory errors and optional read semantics', async () => {
        const api = fixture();
        api.failures.sys_dictionary_override = 403;
        expect(await explain()).toMatchObject({ sources: { overrides: { coverage: 'unavailable' } },
            settings: { mandatory: { reason: 'override-unavailable' }, reference: { from: 'dr2' } } });
        api.failures.sys_dictionary_override = 401;
        await expect(explain()).rejects.toThrow(/401/);
        api.failures.sys_dictionary = 403;
        await expect(explain()).rejects.toThrow(/403/);
        expect(api.callsTo('sys_dictionary_override')).toHaveLength(2);
    });
    it.each([['wrong parent', id(99), ''], ['duplicate identity', id(1), ''], ['malformed root', id(2), { display_value: '' }],
        ['hidden root', id(2), undefined]] as const)('rejects %s before scanning definitions', async (_, sys_id, super_class) => {
        const page = (row: Row) => ({ status: 200, bodyObject: { result: [row] } } as any);
        const get = jest.spyOn(TableAPIRequest.prototype, 'get')
            .mockResolvedValueOnce(page({ name: 'server', sys_id: id(1), super_class: id(2) }))
            .mockResolvedValueOnce(page({ name: 'base', sys_id, super_class }));
        await expect(explain()).rejects.toMatchObject({ name: 'TableReadError' });
        expect(get).toHaveBeenCalledTimes(2);
    });
    it('rejects unsafe scope before reading', async () => {
        const api = fixture();
        for (const field of ['constructor', 'owner^ORactive=true', 'a'.repeat(32)]) await expect(explainField(instance, 'server', field)).rejects.toThrow();
        expect(api.calls).toEqual([]);
    });
});
