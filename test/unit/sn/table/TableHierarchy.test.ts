import { beforeEach, describe, expect, it, jest } from '@jest/globals';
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
