import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableHierarchy } from '../../../../src/sn/table/TableHierarchy';
import { isTableReadError, TableReadError } from '../../../../src/sn/table/TableReadError';
import { refusalFor } from '../../../../src/policy/PolicyRefusal';
import { FakeInstance, fakeTableApi, id, Row, tableRows } from './fixtures/fakeTableApi';

let fake: FakeInstance;
let hierarchy: TableHierarchy;
const table = (name: string): Row => fake.rows.sys_db_object.find(row => row.name === name)!;

beforeEach(() => {
    jest.restoreAllMocks();
    fake = fakeTableApi({
        sys_db_object: tableRows(['incident', 'task'], ['change_request', 'task'], ['u_major_incident', 'incident'], ['sys_user']),
        sys_dictionary: [], sys_dictionary_override: []
    });
    hierarchy = new TableHierarchy({} as ServiceNowInstance);
});

describe('TableHierarchy', () => {
    it('does not take a table whose parent is hidden for a root table', async () => {
        // An access control on the field: the row comes back without it.
        delete table('incident').super_class;
        const error = await hierarchy.chain('incident').catch(e => e);
        expect(isTableReadError(error)).toBe(true);
        expect(error.message).toContain('did not return which table incident extends');
        await expect(hierarchy.chain('u_major_incident')).rejects.toThrow('What u_major_incident inherits is not known');
        // Empty is an answer: a root table.
        expect(await hierarchy.names('task')).toEqual(['task']);
    });

    describe('search', () => {
        beforeEach(() => {
            // Labels as an instance has them: the search is for a caller who has the label and needs the name.
            fake.rows.sys_db_object = [
                ...tableRows(['cmdb_ci_server', 'cmdb_ci_computer', 'cmdb_ci'], ['incident', 'task'], ['incident_task', 'task'], ['u_major_incident', 'incident']),
            ];
            const label = (name: string, value: string) => { table(name).label = value; };
            label('cmdb_ci', 'Configuration Item'); label('cmdb_ci_computer', 'Computer'); label('cmdb_ci_server', 'Server');
            label('incident', 'Incident'); label('incident_task', 'Incident Task'); label('u_major_incident', 'Major incident'); label('task', 'Task');
            table('incident')['sys_scope.scope'] = 'global';
            table('incident').is_extendable = 'true';
            table('incident')['number_ref.prefix'] = 'INC';
        });

        it('finds a table by its label and gives the name, with the table it extends by name', async () => {
            const result = await hierarchy.search('Server');
            expect(result).toEqual({ term: 'Server', total: 1, truncated: false,
                tables: [{ name: 'cmdb_ci_server', label: 'Server', sysId: table('cmdb_ci_server').sys_id, extends: { name: 'cmdb_ci_computer', label: 'Computer' }, matched: 'both' }] });
        });

        it('puts an exact name first, then an exact label, then what starts with the term, then the rest by name', async () => {
            const result = await hierarchy.search('incident');
            expect(result.tables.map(found => found.name)).toEqual(['incident', 'incident_task', 'u_major_incident']);
            expect(result.tables[0]).toMatchObject({ scope: 'global', extendable: true, numberPrefix: 'INC', extends: { name: 'task', label: 'Task' }, matched: 'both' });
            expect(result.total).toBe(3);
        });

        it('finds the table asked for by name among more matches than it reads', async () => {
            // Every one of these sorts before `task`; the first 500 by name do not reach it.
            fake.rows.sys_db_object = tableRows(...Array.from({ length: 600 }, (_unused, index) => [`a_${String(index).padStart(3, '0')}_task`]), ['task'], ['incident', 'task']);
            const result = await hierarchy.search('task', { limit: 3 });
            expect(result.tables[0].name).toBe('task');
            expect(result.truncated).toBe(true);
        });

        it('says that more match when rows of the page are hidden', async () => {
            fake.rows.sys_db_object = tableRows(...Array.from({ length: 600 }, (_unused, index) => [`a_${String(index).padStart(3, '0')}_task`]));
            fake.hidden = (_table, row) => String(row.name) < 'a_300';
            expect(await hierarchy.search('task')).toMatchObject({ truncated: true, total: 200 });
        });

        it('says where the term was found', async () => {
            const result = await hierarchy.search('Item');
            expect(result.tables).toEqual([expect.objectContaining({ name: 'cmdb_ci', label: 'Configuration Item', matched: 'label' })]);
            expect(result.tables[0]).not.toHaveProperty('extends');
        });

        it('returns an empty list for no match, and asks once', async () => {
            expect(await hierarchy.search('no_such_thing')).toEqual({ term: 'no_such_thing', tables: [], total: 0, truncated: false });
            expect(fake.callsTo('sys_db_object')).toHaveLength(1);
        });

        it('keeps to the limit and still counts every match', async () => {
            const result = await hierarchy.search('incident', { limit: 1 });
            expect(result.tables.map(found => found.name)).toEqual(['incident']);
            expect(result.total).toBe(3);
        });

        it('does not take a row the instance returned that does not match the term', async () => {
            // An instance that ignored the search terms would return every table.
            const all = fake.rows.sys_db_object;
            jest.spyOn(TableAPIRequest.prototype, 'get').mockImplementation((async (_table: string, params: { sysparm_query?: string }) => ({
                status: 200,
                bodyObject: { result: (params.sysparm_query ?? '').startsWith('sys_idIN') ? all.filter(row => (params.sysparm_query ?? '').includes(row.sys_id as string)) : all }
            })) as never);
            const result = await new TableHierarchy({} as ServiceNowInstance).search('Computer');
            expect(result.tables.map(found => found.name)).toEqual(['cmdb_ci_computer']);
            expect(result.total).toBe(1);
        });

        it.each([[''], ['   '], ['a^ORname=b'], ['x'.repeat(81)], ['two\nlines'], ['javascript:gs.getUserID()']])('refuses the term %j before asking the instance', async term => {
            await expect(hierarchy.search(term)).rejects.toThrow('A table search needs a term of 1 to 80 characters');
            expect(fake.calls).toHaveLength(0);
        });

        it('throws when the tables cannot be read', async () => {
            fake.failures.sys_db_object = 403;
            await expect(hierarchy.search('incident')).rejects.toMatchObject({ name: 'TableReadError' });
        });
    });

    describe('chain', () => {
        it('returns the table and every table it extends, the table first', async () => {
            expect(await hierarchy.names('u_major_incident')).toEqual(['u_major_incident', 'incident', 'task']);
            expect(await hierarchy.names('task')).toEqual(['task']);
        });

        it('reads stored values with explicit fields, one request per level', async () => {
            await hierarchy.names('incident');
            const calls = fake.callsTo('sys_db_object');
            expect(calls.map(call => call.query)).toEqual(['name=incident', `sys_id=${table('task').sys_id}`]);
            expect(calls[0].fields).toEqual(expect.arrayContaining(['name', 'label', 'super_class', 'sys_id']));
            expect(calls.every(call => call.limit === 1)).toBe(true);
        });

        it('names the parent, never its sys_id, when the instance returns a reference object', async () => {
            // The Table API returns a reference as {link, value} unless told otherwise; a reader that printed
            // `value` showed a sys_id where the parent's name belonged.
            table('incident').super_class = { link: 'https://x/api/now/table/sys_db_object/1', value: table('task').sys_id };
            const identity = await hierarchy.resolve('incident');
            expect(identity.ancestors.map(parent => parent.name)).toEqual(['task']);
        });

        it('fails, rather than returning a short chain, when the table is unknown', async () => {
            await expect(hierarchy.chain('nope')).rejects.toMatchObject({ warning: { code: 'not_found' } });
            await expect(hierarchy.chain('not a table')).rejects.toBeInstanceOf(TableReadError);
            expect(isTableReadError(await hierarchy.chain('nope').catch(error => error))).toBe(true);
            expect(isTableReadError(new Error('nope'))).toBe(false);
        });

        it('fails when a parent cannot be read: a short chain would hide everything inherited', async () => {
            table('incident').super_class = id(99999);
            await expect(hierarchy.chain('incident')).rejects.toMatchObject({ warning: { code: 'not_found' } });
        });

        it('fails on a cycle and on a chain deeper than 32, instead of looping', async () => {
            table('task').super_class = table('incident').sys_id;
            await expect(hierarchy.chain('incident')).rejects.toMatchObject({ warning: { code: 'malformed_response' } });

            const deep = Array.from({ length: 40 }, (_unused, index) => `t${index}`);
            fake.rows.sys_db_object = tableRows(deep);
            await expect(new TableHierarchy({} as ServiceNowInstance).chain('t0')).rejects.toThrow(/deeper than 32/);
        });

        it('reports a denied read as denied, and rethrows a policy refusal untouched', async () => {
            fake.failures.sys_db_object = 403;
            await expect(hierarchy.chain('incident')).rejects.toMatchObject({ warning: { code: 'permission_denied', sourceTable: 'sys_db_object' } });

            const refusal = refusalFor('write', '--read-only', 'Remove --read-only.');
            fake.failures.sys_db_object = refusal;
            await expect(new TableHierarchy({} as ServiceNowInstance).chain('incident')).rejects.toBe(refusal);
        });
    });

    describe('resolve', () => {
        it('returns the table, its label, scope, number prefix and ancestors', async () => {
            Object.assign(table('incident'), { 'number_ref.prefix': 'INC', is_extendable: 'true', sys_scope: 'global', 'sys_scope.scope': 'global' });
            const identity = await hierarchy.resolve('incident');
            expect(identity).toMatchObject({
                name: 'incident', label: 'Incident', numberPrefix: 'INC', extendable: true, scope: { sysId: 'global', name: 'global' },
                ancestors: [{ name: 'task', label: 'Task' }], warnings: []
            });
        });

        it('lists direct child tables by name, and none for a leaf', async () => {
            expect((await hierarchy.resolve('task')).children).toEqual({ count: 2, names: ['change_request', 'incident'], truncated: false });
            expect((await hierarchy.resolve('u_major_incident')).children).toEqual({ count: 0, names: [], truncated: false });
            // A grandchild is not a direct child.
            expect((await hierarchy.resolve('task')).children!.names).not.toContain('u_major_incident');
        });

        it('caps the child names at 25 and says so when there are more than it counted', async () => {
            fake.rows.sys_db_object = tableRows(...Array.from({ length: 40 }, (_unused, index) => [`child_${String(index).padStart(2, '0')}`, 'parent']));
            const children = (await new TableHierarchy({} as ServiceNowInstance).resolve('parent')).children!;
            expect(children.count).toBe(40);
            expect(children.names).toHaveLength(25);
            expect(children.truncated).toBe(false);
        });

        it('reads the access settings, and leaves out what the instance did not return', async () => {
            Object.assign(table('incident'), { access: 'public', read_access: 'true', create_access: 'false', ws_access: 'true', caller_access: '' });
            expect((await hierarchy.resolve('incident')).access).toEqual({ accessibleFrom: 'public', read: true, create: false, webServices: true, callerAccess: '' });
            expect((await hierarchy.resolve('task')).access).toEqual({});
        });

        describe('display field', () => {
            it('is the column marked on the nearest table in the chain', async () => {
                fake.rows.sys_dictionary = [{ name: 'task', element: 'number', display: 'true' }];
                expect((await hierarchy.resolve('incident')).displayField).toEqual({ name: 'number', table: 'task', source: 'dictionary' });

                fake.rows.sys_dictionary.push({ name: 'incident', element: 'short_description', display: 'true' });
                expect((await new TableHierarchy({} as ServiceNowInstance).resolve('incident')).displayField).toEqual({ name: 'short_description', table: 'incident', source: 'dictionary' });
            });

            it('lets a dictionary override on the same table win', async () => {
                fake.rows.sys_dictionary = [{ name: 'incident', element: 'short_description', display: 'true' }];
                fake.rows.sys_dictionary_override = [{ name: 'incident', element: 'number', display_override: 'true' }];
                expect((await hierarchy.resolve('incident')).displayField).toEqual({ name: 'number', table: 'incident', source: 'override' });
            });

            it('is absent when nothing is marked, and does not guess', async () => {
                expect((await hierarchy.resolve('incident')).displayField).toBeUndefined();
            });

            it('ignores a marked column on a table outside the chain', async () => {
                fake.rows.sys_dictionary = [{ name: 'change_request', element: 'number', display: 'true' }];
                expect((await hierarchy.resolve('incident')).displayField).toBeUndefined();
            });
        });

        it('keeps the table and its ancestors when the display field cannot be read, and says what is missing', async () => {
            fake.failures.sys_dictionary = 403;
            const identity = await hierarchy.resolve('incident');
            expect(identity.ancestors.map(parent => parent.name)).toEqual(['task']);
            expect(identity.displayField).toBeUndefined();
            expect(identity.warnings).toEqual([expect.objectContaining({ code: 'permission_denied', sourceTable: 'sys_dictionary' })]);
        });

        it('skips the parts it is told to skip', async () => {
            const identity = await hierarchy.resolve('incident', { children: false, displayField: false });
            expect(identity.children).toBeUndefined();
            expect(fake.callsTo('sys_dictionary')).toHaveLength(0);
            expect(fake.callsTo('sys_db_object')).toHaveLength(2);
        });

        it('makes one request per distinct read, however often it is asked', async () => {
            await hierarchy.resolve('incident');
            const before = fake.calls.length;
            await hierarchy.resolve('incident');
            expect(fake.calls.length).toBe(before);
        });
    });
});
