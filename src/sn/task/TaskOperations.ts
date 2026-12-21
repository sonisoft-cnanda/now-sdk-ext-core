import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { ServiceNowRequest } from "../../comm/http/ServiceNowRequest";
import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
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

/** A reference field that holds nothing: empty, or a reference object with no value. */
function isBlankReference(value: unknown): boolean {
    if (value === null || value === undefined || value === '') return true;
    if (typeof value === 'object') {
        const inner = (value as { value?: unknown }).value;
        return inner === null || inner === undefined || inner === '';
    }
    return false;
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

        const body: Record<string, string> = {};
        if (user) body.assigned_to = user;
        if (group) body.assignment_group = group;

        const response: IHttpResponse<TaskRecordResponse> = await this._tableAPI.put<TaskRecordResponse>(
            options.table, options.recordSysId, body
        );

        if (response && response.status === 200 && response.bodyObject?.result) {
            // The platform answers 200 for a user or group it cannot find and saves the field empty. What came
            // back is what was saved, so an empty field here means the name matched nothing.
            const saved = response.bodyObject.result as Record<string, unknown>;
            const missing = [user && isBlankReference(saved.assigned_to) ? `user "${user}"` : '', group && isBlankReference(saved.assignment_group) ? `group "${group}"` : ''].filter(Boolean);
            if (missing.length) {
                throw new Error(`The instance did not find ${missing.join(' or ')}: the field was saved empty. Use a sys_id, a user_name for a user, or a group's exact name.`);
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
