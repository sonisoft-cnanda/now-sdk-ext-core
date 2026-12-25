/**
 * The fields of an encoded query, and the check of each against the columns a record of the table has (NSE-6).
 * Ported with the code from the CLI, which now uses this module, as does the MCP server's query_table.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { checkFields, checkQueryFields, conditions, fieldList, nearestColumn, queryFields } from '../../../../src/sn/table/QueryFields';
import type { EffectiveColumn, EffectiveSchemaResult } from '../../../../src/sn/table/TableModels';

const column = (name: string, definedOn: string, reference?: string): EffectiveColumn => ({
    active: true,
    definedOn,
    inherited: definedOn !== 'incident',
    label: name,
    mandatory: false,
    name,
    readOnly: false,
    ...(reference ? { reference } : {}),
    system: name.startsWith('sys_'),
    type: reference ? 'reference' : 'string'
});

function schema(table: string, columns: EffectiveColumn[], warnings: EffectiveSchemaResult['warnings'] = []): EffectiveSchemaResult {
    return {
        ancestors: [],
        columns,
        counts: { byTable: [{ count: columns.length, inherited: false, table }], mandatory: 0, reference: columns.filter(c => c.reference).length, system: 0, total: columns.length, withChoices: 0 },
        status: warnings.length ? 'partial' : 'complete',
        table: { label: table, name: table, sysId: 'a'.repeat(32) },
        warnings
    };
}

const schemas: Record<string, EffectiveSchemaResult> = {
    cmn_department: schema('cmn_department', [column('name', 'cmn_department'), column('sys_id', 'cmn_department')]),
    incident: schema('incident', [
        column('caller_id', 'incident', 'sys_user'),
        column('active', 'task'),
        column('number', 'task'),
        column('priority', 'task'),
        column('short_description', 'task'),
        column('sys_created_on', 'task'),
        column('sys_id', 'task'),
        column('work_notes', 'task')
    ]),
    sys_decision_question: schema('sys_decision_question', [column('decision_table', 'sys_decision_question', 'sys_decision'), column('sys_id', 'sys_decision_question')]),
    sys_user: schema('sys_user', [column('department', 'sys_user', 'cmn_department'), column('email', 'sys_user'), column('sys_id', 'sys_user')])
};

const reader = (): jest.Mock<(table: string) => Promise<EffectiveSchemaResult>> =>
    jest.fn(async (table: string) => {
        if (schemas[table]) return schemas[table];
        throw new Error(`Table ${table} was not found, or this user cannot read its definition.`);
    });

describe('queryFields', () => {
    it.each([
        ['active=true', ['active']],
        ['active=true^priority=1^ORpriority=2', ['active', 'priority']],
        ['active=true^NQnumberSTARTSWITHINC^EQ', ['active', 'number']],
        ['short_descriptionLIKEemail^ORDERBYDESCsys_created_on', ['short_description', 'sys_created_on']],
        ['ORDERBYnumber^GROUPBYpriority', ['number', 'priority']],
        ['priorityIN1,2^stateNOT IN6,7^caller_idISEMPTY^work_notesISNOTEMPTY^numberNOT LIKEx', ['priority', 'state', 'caller_id', 'work_notes', 'number']],
        ['priority>=2^priority!=4^sys_created_on<2024-01-01', ['priority', 'sys_created_on']],
        ['sys_created_onBETWEENjavascript:gs.daysAgoStart(3)@javascript:gs.daysAgoEnd(0)', ['sys_created_on']],
        ['sys_created_onRELATIVEGT@hour@ago@3^priorityVALCHANGES', ['sys_created_on', 'priority']],
        ['caller_id.department.name=IT^caller_id.email=a@b.c', ['caller_id.department.name', 'caller_id.email']],
        ['sys_created_on>=javascript:gs.minutesAgo(15)', ['sys_created_on']],
        // What nex query syslog sends: the window, the level, the caller's query and the order.
        ['sys_created_on>=2026-12-21 02:45:00^level=2^sourceLIKEincident^ORDERBYDESCsys_created_on', ['sys_created_on', 'level', 'source']],
        ['', []]
    ])('%j names %j', (query, fields) => {
        expect(queryFields(query)).toEqual({ fields, unread: [] });
    });

    it('leaves the conditions of a related list alone: they are on another table', () => {
        expect(queryFields('active=true^RLQUERYtask_sla.task,>=1^has_breached=true^ENDRLQUERY^priority=1'))
            .toEqual({ fields: ['active', 'priority'], unread: ['RLQUERYtask_sla.task,>=1', 'has_breached=true', 'ENDRLQUERY'] });
    });

    it('reads ^^ as a caret in a value, not as the start of a condition', () => {
        expect(conditions('short_description=a^^b^active=true')).toEqual(['short_description=a^b', 'active=true']);
        expect(queryFields('short_description=a^^decision=1^active=true')).toEqual({ fields: ['short_description', 'active'], unread: [] });
    });

    it.each(['123TEXTQUERY321=email', 'IR_AND_OR_QUERY=email', 'Active=true', 'u_myField=1', 'justtext', 'ORDERBY'])('does not take a field out of %j, and says it could not read it', query => {
        expect(queryFields(query)).toEqual({ fields: [], unread: [query] });
    });

    it('splits the field flags on commas, across repeated flags', () => {
        expect(fieldList(['number, state', 'priority'])).toEqual(['number', 'state', 'priority']);
        expect(fieldList('number,,caller_id.email ')).toEqual(['number', 'caller_id.email']);
        expect(fieldList(undefined)).toEqual([]);
    });
});

describe('nearestColumn', () => {
    it('finds the column a name starts, and one a typo away', () => {
        expect(nearestColumn('decision', ['decision_table', 'sys_id'])).toBe('decision_table');
        expect(nearestColumn('priorty', ['priority', 'state'])).toBe('priority');
        expect(nearestColumn('zzz', ['priority', 'state'])).toBeUndefined();
    });
});

describe('checkFields', () => {
    it('finds a field the table does not have, with the column meant', async () => {
        const check = await checkFields('sys_decision_question', ['decision'], reader());
        expect(check.unknown).toEqual([{ field: 'decision', path: 'decision', suggestion: 'decision_table', table: 'sys_decision_question' }]);
    });

    it('accepts inherited and sys_ columns, which come from the schema', async () => {
        const check = await checkFields('incident', ['number', 'sys_created_on', 'sys_id', 'caller_id'], reader());
        expect(check).toEqual({ notChecked: [], tablesRead: ['incident'], unknown: [] });
    });

    it('follows a dot-walk along the reference of each column, reading each table once', async () => {
        const read = reader();
        const check = await checkFields('incident', ['caller_id.department.name', 'caller_id.email', 'caller_id.departmnt'], read);
        expect(check.unknown).toEqual([{ field: 'departmnt', path: 'caller_id.departmnt', suggestion: 'department', table: 'sys_user' }]);
        expect(read.mock.calls.map(call => call[0])).toEqual(['incident', 'sys_user', 'cmn_department']);
    });

    it('does not refuse a walk through a column that is not a reference, or a table it cannot read', async () => {
        const check = await checkFields('incident', ['number.length', 'variables.abc', 'ref_incident.priority'], reader());
        expect(check.unknown).toEqual([]);
        expect(check.notChecked).toHaveLength(3);
        expect(check.notChecked[0]).toContain('number on incident is not a reference column');

        const missing = await checkFields('sys_decision_question', ['decision_table.name'], reader());
        expect(missing.unknown).toEqual([]);
        expect(missing.notChecked[0]).toContain('the columns of sys_decision could not be read');
    });

    it('with an incomplete column list, takes what was read as columns and only leaves the rest open', async () => {
        const partial = jest.fn(async () => schema('incident', [column('active', 'task')], [{ code: 'permission_denied', message: '1 of the columns cannot be read', sourceTable: 'sys_dictionary' }]));
        const check = await checkFields('incident', ['active', 'state'], partial);
        expect(check.unknown).toEqual([]);
        expect(check.schemaError).toBeUndefined();
        expect(check.notChecked).toEqual(['state: state is not among the columns of incident that could be read, and not all of them could']);
    });

    it('reports the table as not checked when its columns cannot be read', async () => {
        expect((await checkFields('u_missing', ['a'], reader())).schemaError).toContain('Table u_missing was not found');
    });
});

describe('checkQueryFields', () => {
    it('checks the query and the field list together, and reads nothing when neither names a field', async () => {
        const read = reader();
        const check = await checkQueryFields('incident', 'active=true^decision=1^Active=x', ['number', 'nope'], read);
        expect(check.unknown.map(entry => entry.path)).toEqual(['decision', 'nope']);
        expect(check.unread).toEqual(['Active=x']);
        const none = reader();
        expect(await checkQueryFields('incident', '', [], none)).toEqual({ notChecked: [], tablesRead: [], unknown: [], unread: [] });
        expect(none).not.toHaveBeenCalled();
    });
});
