import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { ServiceNowRequest } from "../../comm/http/ServiceNowRequest";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { EXACT_MATCH_CAP, exactMatches } from '../internal/ExactMatches';
import { isPolicyRefusal } from '../../policy/PolicyRefusal';
import { EffectiveSchema } from '../table/EffectiveSchema';
import type { EffectiveColumn } from '../table/TableModels';
import {
    AddCommentOptions,
    AssignTaskOptions,
    ResolveIncidentOptions,
    CloseIncidentOptions,
    ApproveChangeOptions,
    TaskRecord,
    TaskRecordResponse,
    TaskRecordListResponse
} from './TaskModels';

/** What a reference field holds: the sys_id, from a plain value or from a reference object. Empty when it holds nothing. */
function referenceValue(value: unknown): string {
    const inner: unknown = value !== null && typeof value === 'object' && 'value' in value ? value.value : value;
    return typeof inner === 'string' ? inner : '';
}

/**
 * Provides convenience operations for common task-related actions in ServiceNow,
 * such as adding comments, assigning tasks, resolving/closing incidents,
 * and approving change requests.
 */
export class TaskOperations {
    private _logger: Logger = new Logger("TaskOperations");
    private _req: ServiceNowRequest;
    private _tableAPI: TableAPIRequest;
    private _instance: ServiceNowInstance;

    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
        this._req = new ServiceNowRequest(instance);
        this._tableAPI = new TableAPIRequest(instance);
    }

    /**
     * Add a comment or work note to a task record.
     *
     * @param options The comment options including table, record sys_id, and comment text
     * @returns The updated task record
     * @throws Error if the API call fails
     */
    public async addComment(options: AddCommentOptions): Promise<TaskRecord> {
        if (!options.table || options.table.trim().length === 0) {
            throw new Error('Table name is required');
        }
        if (!options.recordSysId || options.recordSysId.trim().length === 0) {
            throw new Error('Record sys_id is required');
        }
        if (!options.comment || options.comment.trim().length === 0) {
            throw new Error('Comment text is required');
        }

        const fieldName = options.isWorkNote ? 'work_notes' : 'comments';
        this._logger.info(`Adding ${fieldName} to ${options.table}/${options.recordSysId}`);

        const body: Record<string, string> = {
            [fieldName]: options.comment
        };

        const response: IHttpResponse<TaskRecordResponse> = await this._tableAPI.put<TaskRecordResponse>(
            options.table, options.recordSysId, body
        );

        if (response && response.status === 200 && response.bodyObject?.result) {
            this._logger.info(`Successfully added ${fieldName} to ${options.table}/${options.recordSysId}`);
            return response.bodyObject.result;
        }

        throw new Error(
            `Failed to add ${fieldName} to ${options.table}/${options.recordSysId}. Status: ${response?.status ?? 'unknown'}`
        );
    }

    /**
     * Assign a task record to a user and optionally to an assignment group.
     *
     * @param options The assignment options
     * @returns The updated task record
     * @throws Error if the API call fails
     */
    public async assignTask(options: AssignTaskOptions): Promise<TaskRecord> {
        if (!options.table || options.table.trim().length === 0) {
            throw new Error('Table name is required');
        }
        if (!options.recordSysId || options.recordSysId.trim().length === 0) {
            throw new Error('Record sys_id is required');
        }
        const user = options.assignedTo?.trim();
        const group = options.assignmentGroup?.trim();
        if (!user && !group) {
            throw new Error('A user (assignedTo), a group (assignmentGroup), or both are required');
        }

        this._logger.info(`Assigning ${options.table}/${options.recordSysId}`, { user: Boolean(user), group: Boolean(group) });

        // The platform stores whatever it is given in a reference field. Seen on a real instance: assigned to a
        // user_name that no user has, the task was saved with that text as its assignee, a reference to nothing,
        // and the call reported success. So the user and the group are found first, and their sys_ids are sent.
        const body: Record<string, string> = {};
        if (user) body.assigned_to = await this._resolve('sys_user', 'user', user, 'user_name');
        if (group) body.assignment_group = await this._resolve('sys_user_group', 'group', group, 'name');

        const response: IHttpResponse<TaskRecordResponse> = await this._tableAPI.put<TaskRecordResponse>(
            options.table, options.recordSysId, body
        );

        if (response && response.status === 200 && response.bodyObject?.result) {
            // What came back is what was saved. A business rule may clear or change a field on the way in, so a
            // field that was sent and does not hold what was sent is reported, not passed over.
            const saved = response.bodyObject.result as Record<string, unknown>;
            const differs = [
                body.assigned_to && referenceValue(saved.assigned_to) !== body.assigned_to ? `assigned_to (sent ${body.assigned_to}, saved "${referenceValue(saved.assigned_to)}")` : '',
                body.assignment_group && referenceValue(saved.assignment_group) !== body.assignment_group ? `assignment_group (sent ${body.assignment_group}, saved "${referenceValue(saved.assignment_group)}")` : ''
            ].filter(Boolean);
            if (differs.length) {
                throw new Error(`The instance saved the record, but not as asked: ${differs.join('; ')}. A rule on the instance changed it.`);
            }
            this._logger.info(`Successfully assigned ${options.table}/${options.recordSysId}`);
            return response.bodyObject.result;
        }

        throw new Error(
            `Failed to assign ${options.table}/${options.recordSysId}. Status: ${response?.status ?? 'unknown'}`
        );
    }

    /**
     * Resolve an incident by setting its state to 6 (Resolved).
     *
     * @param options The resolve options including sys_id and resolution notes
     * @returns The updated incident record
     * @throws Error if the API call fails
     */
    public async resolveIncident(options: ResolveIncidentOptions): Promise<TaskRecord> {
        if (!options.sysId || options.sysId.trim().length === 0) {
            throw new Error('Incident sys_id is required');
        }
        if (!options.resolutionNotes || options.resolutionNotes.trim().length === 0) {
            throw new Error('Resolution notes are required');
        }

        await this._requireOpen(options.sysId, 'resolve', ['6', '7', '8']);
        this._logger.info(`Resolving incident ${options.sysId}`);

        const body: Record<string, string> = {
            state: '6',
            close_notes: options.resolutionNotes
        };

        if (options.closeCode) {
            body.close_code = await this._closeCode(options.closeCode);
        }

        const response: IHttpResponse<TaskRecordResponse> = await this._tableAPI.put<TaskRecordResponse>(
            'incident', options.sysId, body
        );

        if (response && response.status === 200 && response.bodyObject?.result) {
            this._logger.info(`Successfully resolved incident ${options.sysId}`);
            return response.bodyObject.result;
        }

        throw new Error(
            `Failed to resolve incident ${options.sysId}. Status: ${response?.status ?? 'unknown'}`
        );
    }

    /**
     * Close an incident by setting its state to 7 (Closed).
     *
     * @param options The close options including sys_id and close notes
     * @returns The updated incident record
     * @throws Error if the API call fails
     */
    public async closeIncident(options: CloseIncidentOptions): Promise<TaskRecord> {
        if (!options.sysId || options.sysId.trim().length === 0) {
            throw new Error('Incident sys_id is required');
        }
        if (!options.closeNotes || options.closeNotes.trim().length === 0) {
            throw new Error('Close notes are required');
        }

        await this._requireOpen(options.sysId, 'close', ['7', '8']);
        this._logger.info(`Closing incident ${options.sysId}`);

        const body: Record<string, string> = {
            state: '7',
            close_notes: options.closeNotes
        };

        if (options.closeCode) {
            body.close_code = await this._closeCode(options.closeCode);
        }

        const response: IHttpResponse<TaskRecordResponse> = await this._tableAPI.put<TaskRecordResponse>(
            'incident', options.sysId, body
        );

        if (response && response.status === 200 && response.bodyObject?.result) {
            this._logger.info(`Successfully closed incident ${options.sysId}`);
            return response.bodyObject.result;
        }

        throw new Error(
            `Failed to close incident ${options.sysId}. Status: ${response?.status ?? 'unknown'}`
        );
    }

    /**
     * The sys_id of the one user or group a caller named, by sys_id or by `nameField` (a user's user_name, a
     * group's name). Throws when none matches, and when a name matches more than one: nothing is written then.
     */
    private async _resolve(table: 'sys_user' | 'sys_user_group', what: string, given: string, nameField: string): Promise<string> {
        if (given.length > 200 || /[\r\n]/.test(given)) throw new Error(`"${given.slice(0, 40)}" cannot name a ${what}.`);
        // `^` separates the conditions of an encoded query; doubled, it is a caret in the value.
        const value = given.replaceAll('^', '^^');
        // Only an exact match counts: what the instance returned for the query is checked here, and all of it is looked
        // at. `=` ignores case on some instances, so a second exact match can come after any number of others.
        const valid = /^[A-Za-z0-9_]{1,32}$/;
        const named = (rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> => rows.filter(row => row[nameField] === given);
        const identified = (rows: Array<Record<string, unknown>>): boolean => rows.some(row => row.sys_id === given);
        const found = await exactMatches<Record<string, unknown>>(this._tableAPI, table, `sys_id=${value}^OR${nameField}=${value}`,
            row => typeof row.sys_id === 'string' && valid.test(row.sys_id) && (row.sys_id === given || row[nameField] === given),
            // A sys_id wins over a name: two records of that name settle it only when it cannot be a sys_id.
            { enough: rows => identified(rows) || (!valid.test(given) && named(rows).length > 1), fields: `sys_id,${nameField},name,active` });
        if (found.outcome === 'failed') {
            throw new Error(`Could not look up ${what} "${given}" (${table}, HTTP ${found.status ?? 'no response'}). Nothing was changed.`);
        }
        if (identified(found.rows)) return given;
        const byName = named(found.rows);
        if (byName.length > 1) {
            const listed = byName.slice(0, 5).map(row => row.sys_id as string).join(', ');
            throw new Error(`${found.outcome === 'complete' ? '' : 'At least '}${byName.length} ${what}s have the ${nameField} "${given}": ${listed}${byName.length > 5 ? ', ...' : ''}. Pass the sys_id of the one meant. Nothing was changed.`);
        }
        if (found.outcome === 'capped') {
            throw new Error(`More than ${EXACT_MATCH_CAP} ${what}s match the ${nameField} "${given}" when case is ignored, so whether one has exactly that ${nameField} is not known. Pass the sys_id of the one meant. Nothing was changed.`);
        }
        if (byName.length === 1) return byName[0].sys_id as string;
        throw new Error(`No ${what} has the sys_id or ${nameField} "${given}" (${table}). Nothing was changed.`);
    }

    /**
     * Refuses to resolve or close an incident that is already there.
     *
     * Both operations used to write the state without reading it: resolving a closed incident reopened it to
     * Resolved, and closing a closed one rewrote its notes. The state is read first, and the operation is refused
     * when it is one of `finished` (6 Resolved, 7 Closed, 8 Canceled, the platform's own incident states). When
     * the state cannot be read the operation goes ahead: the check is a guard, not a precondition.
     */
    private async _requireOpen(sysId: string, operation: 'resolve' | 'close', finished: string[]): Promise<void> {
        if (!/^[A-Za-z0-9_]{1,32}$/.test(sysId)) throw new Error(`"${sysId}" is not a sys_id`);
        let rows: Array<Record<string, unknown>>;
        try {
            const response = await this._tableAPI.get<{ result: Array<Record<string, unknown>> }>('incident', {
                sysparm_query: `sys_id=${sysId}`, sysparm_fields: 'sys_id,number,state', sysparm_limit: 1
            });
            if (!response || response.status !== 200 || !Array.isArray(response.bodyObject?.result)) return;
            rows = response.bodyObject.result;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            return;
        }
        const row = rows.find(candidate => candidate.sys_id === sysId);
        if (!row) throw new Error(`No incident with sys_id ${sysId}.`);
        const state = typeof row.state === 'string' ? row.state : '';
        if (finished.includes(state)) {
            const names: Record<string, string> = { '6': 'Resolved', '7': 'Closed', '8': 'Canceled' };
            const number = typeof row.number === 'string' && row.number ? row.number : sysId;
            throw new Error(`Incident ${number} is already ${names[state]} (state ${state}); it was not changed. To ${operation} it again, reopen it first.`);
        }
    }

    /**
     * The close code to send, checked against the instance's own list.
     *
     * The platform does not reject a close code it does not offer. Seen on a real instance: an incident resolved
     * with "Solved (Permanently)", a value of older releases, was saved with "Resolved by caller" and the call
     * reported success. So the value is checked first: a value on the list is sent as given, a label on the list
     * is sent as its value, and anything else is an error that names the values. When the list cannot be read,
     * or the column only suggests values, the value is sent as given.
     */
    private async _closeCode(given: string): Promise<string> {
        let choices: EffectiveColumn['choices'];
        try {
            const schema = await new EffectiveSchema(this._instance).read('incident', { inlineChoices: 5000 });
            choices = schema.columns.find(column => column.name === 'close_code')?.choices;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            this._logger.info('The close codes of this instance could not be read; the value is sent as given.');
            return given;
        }
        const values = choices?.values ?? [];
        if (!values.length || choices?.kind === 'suggestion') return given;
        if (values.some(choice => choice.value === given)) return given;
        const labelled = values.filter(choice => choice.label === given);
        if (labelled.length === 1) return labelled[0].value;
        const list = values.map(choice => (choice.label && choice.label !== choice.value ? `"${choice.value}" (${choice.label})` : `"${choice.value}"`)).join(', ');
        throw new Error(`"${given}" is not a resolution code on this instance, and the instance would save another in its place. Use one of: ${list}`);
    }

    /**
     * Approve a change request by setting its approval field to 'approved'.
     *
     * @param options The approval options including sys_id and optional comments
     * @returns The updated change request record
     * @throws Error if the API call fails
     */
    public async approveChange(options: ApproveChangeOptions): Promise<TaskRecord> {
        if (!options.sysId || options.sysId.trim().length === 0) {
            throw new Error('Change request sys_id is required');
        }

        this._logger.info(`Approving change request ${options.sysId}`);

        const body: Record<string, string> = {
            approval: 'approved'
        };

        if (options.comments) {
            body.comments = options.comments;
        }

        const response: IHttpResponse<TaskRecordResponse> = await this._tableAPI.put<TaskRecordResponse>(
            'change_request', options.sysId, body
        );

        if (response && response.status === 200 && response.bodyObject?.result) {
            this._logger.info(`Successfully approved change request ${options.sysId}`);
            return response.bodyObject.result;
        }

        throw new Error(
            `Failed to approve change request ${options.sysId}. Status: ${response?.status ?? 'unknown'}`
        );
    }

    /**
     * Find a task record by its number field (e.g., "INC0010001").
     *
     * @param table The table to search in
     * @param number The task number to find
     * @returns The matching TaskRecord, or null if not found
     * @throws Error if the API call fails
     */
    public async findByNumber(table: string, number: string): Promise<TaskRecord | null> {
        if (!table || table.trim().length === 0) {
            throw new Error('Table name is required');
        }
        if (!number || number.trim().length === 0) {
            throw new Error('Task number is required');
        }

        this._logger.info(`Finding ${table} record with number=${number}`);

        const query: Record<string, string | number> = {
            sysparm_query: `number=${number}`,
            sysparm_limit: 1
        };

        const response: IHttpResponse<TaskRecordListResponse> = await this._tableAPI.get<TaskRecordListResponse>(
            table, query
        );

        if (response && response.status === 200 && response.bodyObject?.result) {
            const results = response.bodyObject.result;
            if (results.length > 0) {
                this._logger.info(`Found ${table} record: ${results[0].sys_id}`);
                return results[0];
            }
            this._logger.info(`No ${table} record found with number=${number}`);
            return null;
        }

        throw new Error(
            `Failed to query ${table} for number=${number}. Status: ${response?.status ?? 'unknown'}`
        );
    }
}
