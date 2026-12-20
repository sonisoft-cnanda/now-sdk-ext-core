import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableReader } from '../../../../src/sn/table/internal/TableReader';
import { refusalFor } from '../../../../src/policy/PolicyRefusal';
import { FakeInstance, fakeTableApi, id } from './fixtures/fakeTableApi';

let fake: FakeInstance;
let reader: TableReader;
const rows = (count: number) => Array.from({ length: count }, (_unused, index) => ({ sys_id: id(index + 1), name: `row_${index}` }));

beforeEach(() => {
    jest.restoreAllMocks();
    fake = fakeTableApi({ t: rows(1300) });
    reader = new TableReader({} as ServiceNowInstance);
});

describe('TableReader', () => {
    it('asks for stored values, explicit fields and no reference links', async () => {
        const get = jest.mocked((await import('../../../../src/comm/http/TableAPIRequest')).TableAPIRequest.prototype.get);
        await reader.read('t', 'name=row_1', ['name'], 5);
        expect(get.mock.calls[0][1]).toMatchObject({ sysparm_display_value: 'false', sysparm_exclude_reference_link: 'true', sysparm_fields: 'name', sysparm_limit: 5 });
    });

    it('makes one request for the same read, and another for a different one', async () => {
        await Promise.all([reader.read('t', '', ['name'], 5), reader.read('t', '', ['name'], 5)]);
        expect(fake.calls).toHaveLength(1);
        await reader.read('t', '', ['name'], 6);
        expect(fake.calls).toHaveLength(2);
    });

    describe('readAll', () => {
        it('reads every row in pages ordered by sys_id', async () => {
            const result = await reader.readAll('t', '', ['name']);
            expect(result.rows).toHaveLength(1300);
            expect(result.truncated).toBe(false);
            expect(fake.calls.map(call => call.offset)).toEqual([0, 500, 1000]);
            expect(fake.calls.every(call => call.query.endsWith('ORDERBYsys_id') && call.fields.includes('sys_id'))).toBe(true);
        });

        it('stops at max and says rows were left behind', async () => {
            const result = await reader.readAll('t', '', ['name'], { max: 1000 });
            expect(result.rows).toHaveLength(1000);
            expect(result.truncated).toBe(true);
        });

        it('says so too when max is not a multiple of the page size', async () => {
            // The last page is asked for with a smaller limit. Comparing its length with the page size called a
            // full last page "short", and reported a cut-off result as complete.
            const result = await reader.readAll('t', '', ['name'], { max: 1200, pageSize: 500 });
            expect(result.rows).toHaveLength(1200);
            expect(result.truncated).toBe(true);
        });

        it('is not truncated when exactly max rows exist', async () => {
            fake.rows.t = rows(1000);
            expect(await new TableReader({} as ServiceNowInstance).readAll('t', '', ['name'], { max: 1000 })).toMatchObject({ truncated: false });
        });
    });

    describe('a failed read', () => {
        it('is a TableReadError with a code for the status, never an empty result', async () => {
            for (const [status, code] of [[403, 'permission_denied'], [404, 'not_found'], [500, 'request_failed']] as const) {
                fake.failures.t = status;
                await expect(new TableReader({} as ServiceNowInstance).read('t', '', ['name'], 1)).rejects.toMatchObject({ name: 'TableReadError', warning: { code, sourceTable: 't' } });
            }
        });

        it('is fatal on 401', async () => {
            fake.failures.t = 401;
            await expect(reader.read('t', '', ['name'], 1)).rejects.toThrow(/Authentication failed \(401\)/);
        });

        it('becomes a warning through warning(), except a policy refusal and a lost connection, which are rethrown', async () => {
            fake.failures.t = 403;
            const denied = await reader.read('t', '', ['name'], 1).catch(error => error);
            expect(reader.warning(denied, 't')).toMatchObject({ code: 'permission_denied' });
            expect(reader.warning(new Error('weird'), 't')).toMatchObject({ code: 'request_failed', sourceTable: 't' });
            const refusal = refusalFor('write', '--read-only', 'Remove --read-only.');
            expect(() => reader.warning(refusal)).toThrow(refusal);
            expect(() => reader.warning(new Error('socket hang up'))).toThrow(/socket hang up/);
        });
    });
});
