import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { EffectiveSchema } from '../../../../src/sn/table/EffectiveSchema';
import { EffectiveColumn } from '../../../../src/sn/table/TableModels';
import { FakeInstance, fakeTableApi, id, Row, tableRows } from './fixtures/fakeTableApi';

let fake: FakeInstance;
let next = 5000;
const column = (name: string, element: string, extra: Row = {}): Row => ({
    sys_id: id(next++), name, element, column_label: element, internal_type: 'string', max_length: '40', mandatory: 'false', read_only: 'false', active: 'true', ...extra
});
const choice = (name: string, element: string, value: string, label: string, extra: Row = {}): Row => ({
    sys_id: id(next++), name, element, value, label, language: 'en', inactive: 'false', sequence: value, ...extra
});
const read = async (table = 'incident', options = {}) => new EffectiveSchema({} as ServiceNowInstance).read(table, options);
const named = (columns: EffectiveColumn[], name: string): EffectiveColumn => columns.find(entry => entry.name === name)!;

beforeEach(() => {
    jest.restoreAllMocks();
    next = 5000;
    fake = fakeTableApi({
        sys_db_object: tableRows(['incident', 'task'], ['change_request', 'task']),
        sys_dictionary: [
            column('incident', 'caller_id', { internal_type: 'reference', reference: 'sys_user', mandatory: 'true', max_length: '32' }),
            column('incident', 'close_code'),
            column('incident', 'severity', { internal_type: 'integer', default_value: '3' }),
            column('task', 'number', { read_only: 'true', default_value: 'javascript:getNextObjNumberPadded();' }),
            column('task', 'state', { internal_type: 'integer', default_value: '1' }),
            column('task', 'short_description', { max_length: '160' }),
            column('task', 'opened_at', { internal_type: 'glide_date_time', use_dynamic_default: 'true', dynamic_default_value: id(42) }),
            column('task', 'sys_created_on', { internal_type: 'glide_date_time' }),
            column('change_request', 'risk', { internal_type: 'integer' }),
            // The collection entry of a table has no element and is not a column.
            { sys_id: id(next++), name: 'incident', element: '', internal_type: 'collection' }
        ],
        sys_dictionary_override: [], sys_documentation: [], sys_choice: []
    });
});

describe('EffectiveSchema', () => {
    it('keeps legacy activity defaults and override projection separate from future evidence', async () => {
        // Missing activity is historically displayed as active, not proof of an explicit flag.
        const parent = column('task', 'assignment_group', { internal_type: 'reference', reference: 'sys_user_group' });
        delete parent.active;
        fake.rows.sys_dictionary = [column('incident', 'assignment_group', { active: 'false' }), parent];
        fake.rows.sys_dictionary_override = [{ sys_id: id(next++), name: 'incident', element: 'assignment_group',
            mandatory_override: 'true', mandatory: 'true' }];
        const schema = await read();
        expect(Object.keys(schema).sort()).toEqual(['ancestors', 'columns', 'counts', 'status', 'table', 'warnings']);
        expect(schema.columns).toStrictEqual([{
            name: 'assignment_group', label: 'assignment_group', type: 'reference', maxLength: 40,
            mandatory: true, readOnly: false, active: true, reference: 'sys_user_group',
            definedOn: 'task', inherited: true, overriddenOn: 'incident', system: false
        }]);
        expect(fake.callsTo('sys_dictionary')).toHaveLength(1);
    });

    it('returns the columns a table inherits as well as its own, each with the table that defines it', async () => {
        const schema = await read();
        expect(schema.columns.map(entry => `${entry.definedOn}.${entry.name}`)).toEqual([
            'incident.caller_id', 'incident.close_code', 'incident.severity',
            'task.number', 'task.opened_at', 'task.short_description', 'task.state', 'task.sys_created_on'
        ]);
        expect(named(schema.columns, 'state')).toMatchObject({ definedOn: 'task', inherited: true, type: 'integer' });
        expect(named(schema.columns, 'caller_id')).toMatchObject({ definedOn: 'incident', inherited: false, reference: 'sys_user', mandatory: true, maxLength: 32 });
        expect(schema.table.name).toBe('incident');
        expect(schema.ancestors.map(parent => parent.name)).toEqual(['task']);
        expect(schema.status).toBe('complete');
    });

    it('says where a column comes from when every class repeats its entry, as in the CMDB', async () => {
        fake.rows.sys_db_object = tableRows(['cmdb_ci_server', 'cmdb_ci'], ['cmdb_ci', 'cmdb'], ['cmdb']);
        fake.rows.sys_dictionary = [
            column('cmdb', 'name'), column('cmdb_ci', 'name'), column('cmdb_ci_server', 'name', { mandatory: 'true' }),
            column('cmdb_ci_server', 'used_for')
        ];
        fake.rows.sys_dictionary_override = [{ sys_id: id(next++), name: 'cmdb_ci_server', element: 'name', read_only_override: 'true', read_only: 'true' }];
        const schema = await read('cmdb_ci_server');
        // Defined where it first appears; the nearest entry's settings apply, and so does an override on the class.
        expect(named(schema.columns, 'name')).toMatchObject({ definedOn: 'cmdb', inherited: true, mandatory: true, readOnly: true, overriddenOn: 'cmdb_ci_server' });
        expect(named(schema.columns, 'used_for')).toMatchObject({ definedOn: 'cmdb_ci_server', inherited: false });
        expect(schema.counts.byTable.map(entry => [entry.table, entry.count])).toEqual([['cmdb_ci_server', 1], ['cmdb', 1]]);
        expect((await read('cmdb_ci_server', { ownOnly: true })).columns.map(entry => entry.name)).toEqual(['used_for']);
    });

    it('is partial when the instance hid columns: the list is not the whole one', async () => {
        fake.hidden = (table, row) => table === 'sys_dictionary' && row.element === 'state';
        const schema = await read();
        expect(schema.columns.map(entry => entry.name)).not.toContain('state');
        expect(schema.status).toBe('partial');
        expect(schema.warnings).toEqual([{ code: 'permission_denied', sourceTable: 'sys_dictionary', message: '1 of the columns of incident cannot be read by this user (sys_dictionary); they are not included.' }]);
    });

    it('leaves out the columns of tables outside the chain', async () => {
        expect((await read()).columns.map(entry => entry.name)).not.toContain('risk');
    });

    it('counts columns by defining table, and the mandatory, reference and system ones', async () => {
        const { counts } = await read();
        expect(counts).toEqual({
            total: 8, mandatory: 1, reference: 1, withChoices: 0, system: 1,
            byTable: [{ table: 'incident', count: 3, inherited: false }, { table: 'task', count: 5, inherited: true }]
        });
    });

    it('with ownOnly returns what the table itself defines', async () => {
        const schema = await read('incident', { ownOnly: true });
        expect(schema.columns.map(entry => entry.name)).toEqual(['caller_id', 'close_code', 'severity']);
        // The chain is read all the same: an entry on the table itself does not make a column its own.
        expect(fake.callsTo('sys_dictionary').every(call => call.query.includes('nameINincident,task^'))).toBe(true);
    });

    it('reads stored values of reference fields returned as objects', async () => {
        fake.rows.sys_dictionary[0].internal_type = { value: 'reference', link: 'x' };
        fake.rows.sys_dictionary[0].reference = { value: 'sys_user', link: 'x' };
        expect(named((await read()).columns, 'caller_id')).toMatchObject({ type: 'reference', reference: 'sys_user' });
    });

    it('returns every column of a wide table, where the old reader stopped at 500 without saying so', async () => {
        fake.rows.sys_dictionary = Array.from({ length: 1234 }, (_unused, index) => column('task', `u_col_${String(index).padStart(4, '0')}`));
        const schema = await read('task');
        expect(schema.columns).toHaveLength(1234);
        expect(schema.status).toBe('complete');
        expect(fake.callsTo('sys_dictionary').map(call => call.offset)).toEqual([0, 500, 1000]);
    });

    describe('dictionary overrides', () => {
        it('applies a child table\'s default, mandatory and read-only overrides, and says where they came from', async () => {
            fake.rows.sys_dictionary_override = [
                { name: 'incident', element: 'state', default_value: '2', default_value_override: 'true', mandatory: 'true', mandatory_override: 'true', read_only: 'true', read_only_override: 'false' }
            ];
            const state = named((await read()).columns, 'state');
            expect(state.default).toEqual({ value: '2', dynamic: false, from: 'incident', source: 'override' });
            expect(state.mandatory).toBe(true);
            // read_only is set on the override row but its switch is off: the base value stands.
            expect(state.readOnly).toBe(false);
            expect(state.overriddenOn).toBe('incident');
        });

        it('lets an override with an empty default clear the inherited one', async () => {
            fake.rows.sys_dictionary_override = [{ name: 'incident', element: 'state', default_value: '', default_value_override: 'true' }];
            expect(named((await read()).columns, 'state').default).toBeUndefined();
        });

        it('ignores an override made for another table', async () => {
            fake.rows.sys_dictionary_override = [{ name: 'change_request', element: 'state', default_value: '-5', default_value_override: 'true' }];
            const state = named((await read()).columns, 'state');
            expect(state.default).toEqual({ value: '1', dynamic: false, from: 'task', source: 'dictionary' });
            expect(state.overriddenOn).toBeUndefined();
        });

        it('does not apply a child\'s override when asked about the parent', async () => {
            fake.rows.sys_dictionary_override = [{ name: 'incident', element: 'state', default_value: '2', default_value_override: 'true' }];
            expect(named((await read('task')).columns, 'state').default?.value).toBe('1');
        });

        it('honours the older spelling of the override switches', async () => {
            fake.rows.sys_dictionary_override = [{ name: 'incident', element: 'state', default_value: '9', override_default_value: 'true', mandatory: 'true', override_mandatory: 'true' }];
            const state = named((await read()).columns, 'state');
            expect(state.default?.value).toBe('9');
            expect(state.mandatory).toBe(true);
        });

        it('filters on the switch\'s value, so an instance that ignores an unknown query term cannot turn every override on', async () => {
            fake.rows.sys_dictionary_override = [{ name: 'incident', element: 'state', default_value: '2', mandatory: 'true' }];
            const state = named((await read()).columns, 'state');
            expect(state.default?.value).toBe('1');
            expect(state.mandatory).toBe(false);
        });
    });

    describe('defaults', () => {
        it('marks a script default and a dynamic default, and evaluates neither', async () => {
            const { columns } = await read();
            expect(named(columns, 'number').default).toEqual({ value: 'javascript:getNextObjNumberPadded();', dynamic: true, from: 'task', source: 'dictionary' });
            expect(named(columns, 'opened_at').default).toEqual({ value: id(42), dynamic: true, from: 'task', source: 'dictionary' });
            expect(named(columns, 'severity').default).toEqual({ value: '3', dynamic: false, from: 'incident', source: 'dictionary' });
            expect(named(columns, 'close_code').default).toBeUndefined();
        });
    });

    describe('choices', () => {
        beforeEach(() => {
            fake.rows.sys_choice = [
                choice('task', 'state', '1', 'Open'), choice('task', 'state', '3', 'Closed Complete'),
                choice('incident', 'state', '6', 'Resolved', { sequence: '6' }), choice('incident', 'state', '1', 'New', { sequence: '1' }),
                choice('incident', 'state', '2', 'In Progress', { sequence: '2' }),
                choice('incident', 'state', '9', 'Retired', { inactive: 'true' }),
                choice('incident', 'state', '1', 'Neu', { language: 'de' }),
                choice('task', 'short_description', 'x', 'X'),
                choice('change_request', 'state', '-5', 'New')
            ];
        });

        it('uses the nearest table\'s list: incident\'s own state values, not task\'s', async () => {
            const state = named((await read()).columns, 'state');
            expect(state.choices).toEqual({
                count: 3, table: 'incident', kind: 'dropdown', allowsNone: true,
                values: [{ value: '1', label: 'New' }, { value: '2', label: 'In Progress' }, { value: '6', label: 'Resolved' }]
            });
            expect(named((await read('task')).columns, 'state').choices).toMatchObject({ count: 2, table: 'task' });
        });

        it('falls back to the parent\'s list when the table has none of its own', async () => {
            expect(named((await read()).columns, 'short_description').choices).toMatchObject({ count: 1, table: 'task' });
        });

        it('leaves out inactive choices and other languages, and asks the instance to as well', async () => {
            const labels = named((await read()).columns, 'state').choices!.values!.map(entry => entry.label);
            expect(labels).not.toContain('Retired');
            expect(labels).not.toContain('Neu');
            expect(fake.callsTo('sys_choice')[0].query).toContain('language=en^inactive!=true');
            expect(named((await read('incident', { language: 'de' })).columns, 'state').choices).toMatchObject({ count: 1, values: [{ value: '1', label: 'Neu' }] });
        });

        it('returns a count without values for a list longer than inlineChoices', async () => {
            expect(named((await read('incident', { inlineChoices: 2 })).columns, 'state').choices).toEqual({ count: 3, table: 'incident', kind: 'dropdown', allowsNone: true });
            expect(named((await read('incident', { inlineChoices: 0 })).columns, 'state').choices).toEqual({ count: 3, table: 'incident', kind: 'dropdown', allowsNone: true });
        });

        it('follows the dictionary setting: a dropdown, a dropdown without None, suggestions, or no list at all', async () => {
            // Seen on a real instance: task.short_description has sys_choice rows and choice=2 (suggestions), and the
            // platform's own metadata API reports no choices for it.
            const entry = (element: string): Row => fake.rows.sys_dictionary.find(row => row.name === 'task' && row.element === element)!;
            entry('state').choice = '3';
            entry('short_description').choice = '2';
            const { columns } = await read();
            expect(named(columns, 'state').choices).toMatchObject({ kind: 'dropdown', allowsNone: false });
            expect(named(columns, 'short_description').choices).toEqual({ count: 1, table: 'task', kind: 'suggestion', values: [{ value: 'x', label: 'X' }] });

            entry('short_description').choice = '0';
            expect(named((await read()).columns, 'short_description').choices).toBeUndefined();
            expect((await read()).counts.withChoices).toBe(1);
        });

        it('reads a list borrowed from another table\'s column', async () => {
            // Seen on a real instance: cmdb_ci_server.used_for has choice_table cmdb_ci_service and no rows of its own.
            fake.rows.sys_dictionary.push(column('incident', 'used_for', { choice: '3', choice_table: 'cmdb_ci_service', choice_field: 'used_for' }));
            fake.rows.sys_choice.push(choice('cmdb_ci_service', 'used_for', 'Production', 'Production'), choice('cmdb_ci_service', 'used_for', 'Test', 'Test'),
                choice('cmdb_ci_service', 'other', 'x', 'X'));
            const usedFor = named((await read()).columns, 'used_for');
            expect(usedFor.choices).toEqual({ count: 2, table: 'cmdb_ci_service', kind: 'dropdown', allowsNone: false, values: [{ value: 'Production', label: 'Production' }, { value: 'Test', label: 'Test' }] });
            expect(fake.callsTo('sys_choice')).toHaveLength(2);
        });

        it('takes a list lent by another column in the same hierarchy from the choices already read', async () => {
            fake.rows.sys_dictionary.push(column('incident', 'u_first_state', { choice: '3', choice_table: 'task', choice_field: 'state' }),
                column('incident', 'u_impact', { choice: '1', choice_table: 'incident', choice_field: 'priority' }));
            fake.rows.sys_choice = [
                choice('task', 'state', '1', 'Open'), choice('task', 'state', '3', 'Closed'),
                // The child's own list for state is not the one named.
                choice('incident', 'state', '6', 'Resolved'),
                // incident has no list for priority itself: it inherits the one on task.
                choice('task', 'priority', '1', 'Critical')
            ];
            const { columns } = await read();
            expect(named(columns, 'u_first_state').choices).toEqual({ count: 2, table: 'task', kind: 'dropdown', allowsNone: false, values: [{ value: '1', label: 'Open' }, { value: '3', label: 'Closed' }] });
            expect(named(columns, 'u_impact').choices).toMatchObject({ table: 'task', values: [{ value: '1', label: 'Critical' }] });
            expect(fake.callsTo('sys_choice')).toHaveLength(1);
        });

        it('makes no second read when nothing is borrowed', async () => {
            await read();
            expect(fake.callsTo('sys_choice')).toHaveLength(1);
        });

        it('reports each value once when the list depends on another column, and says so', async () => {
            // Seen on a real instance: cmdb_ci_hardware.hardware_substatus has 25 rows for 17 values.
            fake.rows.sys_dictionary.push(column('incident', 'substatus', { choice: '1', dependent_on_field: 'category' }));
            fake.rows.sys_choice.push(
                choice('incident', 'substatus', 'available', 'Available', { dependent_value: 'in_stock', sequence: '1' }),
                choice('incident', 'substatus', 'available', 'Available', { dependent_value: 'in_transit', sequence: '1' }),
                choice('incident', 'substatus', 'lost', 'Lost', { dependent_value: 'retired', sequence: '2' })
            );
            expect(named((await read()).columns, 'substatus').choices).toEqual({
                count: 2, table: 'incident', kind: 'dropdown', allowsNone: true, dependsOn: 'category',
                values: [{ value: 'available', label: 'Available' }, { value: 'lost', label: 'Lost' }]
            });
        });

        it('leaves out the platform\'s NULL_OVERRIDE marker row', async () => {
            fake.rows.sys_choice.push(choice('incident', 'state', 'NULL_OVERRIDE', 'NULL_OVERRIDE', { sequence: '0' }));
            expect(named((await read()).columns, 'state').choices!.values!.map(entry => entry.value)).toEqual(['1', '2', '6']);
        });

        it('counts the columns that have a list', async () => {
            expect((await read()).counts.withChoices).toBe(2);
        });
    });

    describe('labels', () => {
        it('takes the label and hint from the nearest table that documents the column', async () => {
            fake.rows.sys_documentation = [
                { name: 'task', element: 'short_description', label: 'Short description', hint: 'One line', language: 'en' },
                { name: 'incident', element: 'short_description', label: 'Summary', hint: '', language: 'en' },
                { name: 'task', element: 'state', label: 'State', language: 'en' },
                { name: 'incident', element: '', label: 'Incident', language: 'en' }
            ];
            const { columns } = await read();
            expect(named(columns, 'short_description')).toMatchObject({ label: 'Summary' });
            expect(named(columns, 'short_description').hint).toBeUndefined();
            expect(named(columns, 'state').label).toBe('State');
            expect(named((await read('task')).columns, 'short_description')).toMatchObject({ label: 'Short description', hint: 'One line' });
        });

        it('falls back to the dictionary label, then the name', async () => {
            fake.rows.sys_dictionary[1].column_label = 'Resolution code';
            fake.rows.sys_dictionary[2].column_label = '';
            const { columns } = await read();
            expect(named(columns, 'close_code').label).toBe('Resolution code');
            expect(named(columns, 'severity').label).toBe('severity');
        });
    });

    describe('when a read fails', () => {
        it('throws when the dictionary cannot be read: an empty column list must mean no columns', async () => {
            fake.failures.sys_dictionary = 403;
            await expect(read()).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'permission_denied', sourceTable: 'sys_dictionary' } });
        });

        it('throws when the table does not exist', async () => {
            await expect(read('nope')).rejects.toMatchObject({ warning: { code: 'not_found' } });
        });

        it('returns the columns and says what is missing when choices, labels or overrides cannot be read', async () => {
            fake.failures.sys_choice = 403;
            fake.failures.sys_dictionary_override = 500;
            const schema = await read();
            expect(schema.columns).toHaveLength(8);
            expect(schema.status).toBe('partial');
            expect(schema.warnings.map(warning => `${warning.sourceTable}:${warning.code}`).sort()).toEqual(['sys_choice:permission_denied', 'sys_dictionary_override:request_failed']);
        });

        it('rethrows an authentication failure from any read', async () => {
            fake.failures.sys_choice = new Error('Authentication failed (401)');
            await expect(read()).rejects.toThrow(/401/);
        });
    });

    it('rejects a language that is not a language code', async () => {
        await expect(read('incident', { language: 'en^ORnameISNOTEMPTY' })).rejects.toThrow(/not a language code/);
        expect(fake.calls).toHaveLength(0);
    });

    it('selects the nearest active definition and ignores inactive origins', async () => {
        fake.rows.sys_dictionary = [column('incident', 'group', { active: 'false' }), column('task', 'group'),
            column('incident', 'local'), column('task', 'local', { active: 'false' })];
        const { columns } = await read();
        expect(named(columns, 'group')).toMatchObject({ definedOn: 'task', inherited: true, active: true });
        expect(named(columns, 'local')).toMatchObject({ definedOn: 'incident', inherited: false });
    });

    it('leaves out a column whose dictionary entry is inactive, as the platform does, unless asked', async () => {
        fake.rows.sys_dictionary[1].active = 'false';
        const schema = await read();
        expect(schema.columns.map(entry => entry.name)).not.toContain('close_code');
        expect(schema.counts.total).toBe(7);
        const all = await read('incident', { includeInactive: true });
        expect(named(all.columns, 'close_code').active).toBe(false);
        expect(named(all.columns, 'severity').active).toBe(true);
        expect(all.counts.total).toBe(8);
    });
});
