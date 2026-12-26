import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { refusalFor } from '../../../../src/policy/PolicyRefusal';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TaskOperations } from '../../../../src/sn/task/TaskOperations';
import { FakeInstance, fakeTableApi, id, tableRows } from '../table/fixtures/fakeTableApi';

const INCIDENT = id(500);
let fake: FakeInstance;
let put: jest.SpiedFunction<TableAPIRequest['put']>;
const choice = (value: string, label: string, sequence: number) => ({ name: 'incident', element: 'close_code', value, label, sequence: String(sequence), language: 'en', inactive: 'false' });
const sent = (): Record<string, string> => put.mock.calls[0][2] as Record<string, string>;
const tasks = (): TaskOperations => new TaskOperations({} as ServiceNowInstance);

beforeEach(() => {
    jest.restoreAllMocks();
    fake = fakeTableApi({
        sys_db_object: tableRows(['incident', 'task']),
        sys_dictionary: [
            { name: 'incident', element: 'close_code', column_label: 'Resolution code', internal_type: 'string', max_length: '40', mandatory: 'false', read_only: 'false', active: 'true', choice: '1' },
            { name: 'task', element: 'close_notes', column_label: 'Resolution notes', internal_type: 'string', max_length: '4000', mandatory: 'false', read_only: 'false', active: 'true', choice: '0' }
        ],
        incident: [{ sys_id: INCIDENT, number: 'INC0010001', state: '2' }],
        sys_dictionary_override: [], sys_documentation: [],
        sys_choice: [choice('Known error', 'Known error', 1), choice('Resolved by caller', 'Resolved – Fixed by Caller', 2), choice('Workaround provided', 'Resolved – Workaround Applied', 3)]
    });
    put = jest.spyOn(TableAPIRequest.prototype, 'put').mockResolvedValue({ status: 200, bodyObject: { result: { sys_id: INCIDENT, state: '6' } } } as never);
});

describe('the close code of a resolve or close', () => {
    it('sends a value the instance offers as given', async () => {
        await tasks().resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed', closeCode: 'Known error' });
        expect(sent()).toEqual({ state: '6', close_notes: 'Fixed', close_code: 'Known error' });
    });

    it('sends the value when given the label a user sees on the form', async () => {
        await tasks().closeIncident({ sysId: INCIDENT, closeNotes: 'Done', closeCode: 'Resolved – Workaround Applied' });
        expect(sent()).toMatchObject({ state: '7', close_code: 'Workaround provided' });
    });

    it('refuses a value the instance does not offer, names the ones it does, and writes nothing', async () => {
        // Seen on a real instance: "Solved (Permanently)" was accepted and saved as "Resolved by caller".
        await expect(tasks().resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed', closeCode: 'Solved (Permanently)' })).rejects.toThrow(
            '"Solved (Permanently)" is not a resolution code on this instance, and the instance would save another in its place. Use one of: "Known error", "Resolved by caller" (Resolved – Fixed by Caller), "Workaround provided" (Resolved – Workaround Applied)'
        );
        expect(put).not.toHaveBeenCalled();
    });

    it('does not look the list up when no close code is given', async () => {
        await tasks().resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed' });
        expect(sent()).toEqual({ state: '6', close_notes: 'Fixed' });
        // One read: the incident's current state.
        expect(fake.calls.map(call => call.table)).toEqual(['incident']);
    });

    it('sends the value as given when the list cannot be read', async () => {
        fake.failures.sys_dictionary = 403;
        await tasks().resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed', closeCode: 'Anything' });
        expect(sent().close_code).toBe('Anything');
    });

    it('sends the value as given when the column has no list, or only suggests values', async () => {
        fake.rows.sys_choice = [];
        await tasks().resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed', closeCode: 'Free text' });
        expect(sent().close_code).toBe('Free text');
        put.mockClear();
        fake.rows.sys_choice = [choice('Known error', 'Known error', 1)];
        fake.rows.sys_dictionary[0].choice = '2';
        await new TaskOperations({} as ServiceNowInstance).resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed', closeCode: 'Free text' });
        expect(sent().close_code).toBe('Free text');
    });

    describe('the state the incident is in', () => {
        it.each([['6', 'Resolved'], ['7', 'Closed'], ['8', 'Canceled']])('refuses to resolve an incident in state %s (%s), and writes nothing', async (state, name) => {
            // Resolving a closed incident used to reopen it to Resolved.
            fake.rows.incident[0].state = state;
            await expect(tasks().resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed' })).rejects.toThrow(`Incident INC0010001 is already ${name} (state ${state}); it was not changed.`);
            expect(put).not.toHaveBeenCalled();
        });

        it('closes a resolved incident, and refuses one that is closed or canceled', async () => {
            fake.rows.incident[0].state = '6';
            await tasks().closeIncident({ sysId: INCIDENT, closeNotes: 'Done' });
            expect(sent()).toEqual({ state: '7', close_notes: 'Done' });
            put.mockClear();
            fake.rows.incident[0].state = '7';
            await expect(tasks().closeIncident({ sysId: INCIDENT, closeNotes: 'Done' })).rejects.toThrow('is already Closed (state 7)');
            expect(put).not.toHaveBeenCalled();
        });

        it('refuses a sys_id no incident has, and one that is not a sys_id', async () => {
            fake.rows.incident = [];
            await expect(tasks().resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed' })).rejects.toThrow(`No incident with sys_id ${INCIDENT}.`);
            await expect(tasks().resolveIncident({ sysId: 'abc^ORactive=true', resolutionNotes: 'Fixed' })).rejects.toThrow('is not a sys_id');
            expect(put).not.toHaveBeenCalled();
        });

        it('goes ahead when the state cannot be read: the check is a guard', async () => {
            fake.failures.incident = 403;
            await tasks().resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed' });
            expect(sent()).toEqual({ state: '6', close_notes: 'Fixed' });
        });
    });

    it('lets a policy refusal through', async () => {
        fake.failures.sys_db_object = refusalFor('write', '--read-only') as unknown as Error;
        await expect(tasks().resolveIncident({ sysId: INCIDENT, resolutionNotes: 'Fixed', closeCode: 'Known error' })).rejects.toMatchObject({ name: 'PolicyRefusalError' });
        expect(put).not.toHaveBeenCalled();
    });
});
