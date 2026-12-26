import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { refusalFor } from '../../../../src/policy/PolicyRefusal';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { TableReader } from '../../../../src/sn/table/internal/TableReader';
import { TableForm } from '../../../../src/sn/table/TableForm';
import { TableFormElement, TableFormOptions, TableFormResult, TableFormSection } from '../../../../src/sn/table/TableFormModels';
import { FakeInstance, fakeTableApi, id, Row, tableRows } from './fixtures/fakeTableApi';

const VIEW_ESS = id(900), VIEW_MOBILE = id(901), VIEW_UNUSED = id(902);
const MAIN = id(1), NOTES = id(2), RELATED = id(3), CLOSURE = id(4), ESS_MAIN = id(5), TASK_MAIN = id(6), TASK_NOTES = id(7), TASK_MOBILE = id(8);
const FORM = id(700), FORM_ESS = id(701), FORM_TASK = id(702);
const FORMATTER = id(800), ANNOTATION = id(801), CHART = id(802);

let fake: FakeInstance;
let next = 5000;
const section = (sysId: string, table: string, caption: string, view = 'Default view', extra: Row = {}): Row => ({ sys_id: sysId, name: table, view, caption, ...extra });
const form = (sysId: string, table: string, view = 'Default view', extra: Row = {}): Row => ({ sys_id: sysId, name: table, view, ...extra });
const formSection = (formId: string, sectionId: string, position: number): Row => ({ sys_id: id(next++), sys_ui_form: formId, sys_ui_section: sectionId, position: String(position) });
/** The elements of one section as stored: a split marker carries its own name as type, a column has no type. */
const layout = (sectionId: string, ...elements: Array<string | [string, string, Row?]>): Row[] => elements.map((entry, position) => {
    const [element, type, extra] = typeof entry === 'string' ? [entry, entry.startsWith('.') ? entry : '', {}] : entry;
    return { sys_id: id(next++), sys_ui_section: sectionId, element, type, position: String(position), sys_ui_formatter: '', ...extra };
});
const read = async (table = 'incident', options: TableFormOptions = {}): Promise<TableFormResult> => new TableForm({} as ServiceNowInstance).read(table, options);
const captioned = (result: TableFormResult, caption: string): TableFormSection => result.sections.find(entry => entry.caption === caption)!;
const placed = (elements: TableFormElement[]): string[] => elements.map(entry => `${entry.name}:${entry.column}`);
const codes = (result: TableFormResult): string[] => result.warnings.map(warning => `${warning.sourceTable}:${warning.code}`);

beforeEach(() => {
    jest.restoreAllMocks();
    next = 5000;
    fake = fakeTableApi({
        sys_db_object: tableRows(['u_major_incident', 'incident', 'task'], ['sys_user']),
        sys_ui_view: [
            { sys_id: 'Default view', name: '', title: 'Default view' },
            { sys_id: VIEW_ESS, name: 'ess', title: 'Self Service' },
            { sys_id: VIEW_MOBILE, name: 'Mobile', title: 'Mobile' },
            { sys_id: VIEW_UNUSED, name: 'unused', title: 'Unused' }
        ],
        sys_ui_section: [
            // Not in form order, and not in caption order either.
            section(RELATED, 'incident', 'Related Records'), section(MAIN, 'incident', ''), section(CLOSURE, 'incident', 'Closure Information'),
            section(NOTES, 'incident', 'Notes'), section(ESS_MAIN, 'incident', '', VIEW_ESS),
            section(TASK_MAIN, 'task', ''), section(TASK_NOTES, 'task', 'Notes'), section(TASK_MOBILE, 'task', '', VIEW_MOBILE)
        ],
        sys_ui_form: [form(FORM, 'incident'), form(FORM_ESS, 'incident', VIEW_ESS), form(FORM_TASK, 'task')],
        sys_ui_form_section: [
            formSection(FORM, CLOSURE, 3), formSection(FORM, MAIN, 0), formSection(FORM, RELATED, 2), formSection(FORM, NOTES, 1),
            formSection(FORM_ESS, ESS_MAIN, 0), formSection(FORM_TASK, TASK_NOTES, 1), formSection(FORM_TASK, TASK_MAIN, 0)
        ],
        sys_ui_element: [
            ...layout(MAIN, 'number', '.begin_split', 'caller_id', 'category', '.split', 'state', 'priority', '.end_split', 'short_description',
                ['activity.xml', 'formatter', { sys_ui_formatter: FORMATTER }]),
            ...layout(NOTES, [ANNOTATION, 'annotation'], 'comments', 'work_notes'),
            // A split that is never closed.
            ...layout(RELATED, '.begin_split', 'parent', '.split', 'problem_id', ['12M.task_sla.task', 'list']),
            ...layout(CLOSURE, 'close_code', [CHART, 'chart'], ['sn_widget', 'component'], 'caller_id.email'),
            ...layout(ESS_MAIN, 'short_description', 'description'),
            ...layout(TASK_MAIN, 'number', 'short_description'),
            ...layout(TASK_NOTES, 'work_notes'),
            ...layout(TASK_MOBILE, 'number')
        ].reverse()
    });
});

describe('TableForm', () => {
    it('treats the fields before a .split with no .begin_split as the left column, as the out-of-box incident form is stored', async () => {
        // Seen on a real instance: number … route_reason, `.split`, contact_type … assigned_to, `.end_split`,
        // short_description, description. There is no `.begin_split`.
        fake.rows.sys_ui_element = layout(MAIN, 'number', 'caller_id', '.split', 'state', 'priority', '.end_split', 'short_description');
        expect(placed(captioned(await read(), '').elements)).toEqual(['number:left', 'caller_id:left', 'state:right', 'priority:right', 'short_description:full']);
    });

    it('keeps what precedes a later, unopened split in its own row: only the fields since the last marker move left', async () => {
        fake.rows.sys_ui_element = layout(MAIN, 'number', '.begin_split', 'a_left', '.split', 'a_right', '.end_split', 'full_one', 'b_left', '.split', 'b_right', '.end_split', 'full_two');
        expect(placed(captioned(await read(), '').elements)).toEqual(['number:full', 'a_left:left', 'a_right:right', 'full_one:left', 'b_left:left', 'b_right:right', 'full_two:full']);
    });

    describe('the Default view', () => {
        it('returns the table\'s sections in the order of the form, from sys_ui_form_section', async () => {
            const result = await read();
            expect(result.sections.map(entry => [entry.position, entry.caption, entry.sysId])).toEqual([
                [0, '', MAIN], [1, 'Notes', NOTES], [2, 'Related Records', RELATED], [3, 'Closure Information', CLOSURE]
            ]);
            expect(result).toMatchObject({
                table: 'incident', view: { name: '', title: 'Default view' }, sectionsFrom: 'incident', inherited: false, status: 'complete', warnings: []
            });
        });

        it('is what an omitted view, an empty one and "Default view" in any case all mean', async () => {
            for (const view of [undefined, '', 'Default view', 'default VIEW']) {
                const result = await read('incident', { view });
                expect(result.view).toEqual({ name: '', title: 'Default view' });
                expect(result.sections).toHaveLength(4);
            }
            // The Default view is matched on the section's own reference: no view is looked up by name.
            expect(fake.callsTo('sys_ui_view').filter(call => call.query.startsWith('name='))).toHaveLength(0);
        });

        it('matches the Default view whether the reference is stored as its sys_id, empty, or returned as an object', async () => {
            fake.rows.sys_ui_section.find(row => row.sys_id === NOTES)!.view = '';
            fake.rows.sys_ui_section.find(row => row.sys_id === RELATED)!.view = { value: 'Default view', link: 'https://x/api/now/table/sys_ui_view/Default%20view' };
            expect((await read()).sections.map(entry => entry.caption)).toEqual(['', 'Notes', 'Related Records', 'Closure Information']);
        });

        it('uses the order of this view\'s form, not another view\'s', async () => {
            fake.rows.sys_ui_form_section.push(formSection(FORM_ESS, CLOSURE, 0), formSection(FORM_ESS, NOTES, 5));
            expect((await read()).sections.map(entry => entry.caption)).toEqual(['', 'Notes', 'Related Records', 'Closure Information']);
        });

        it('orders by position as a number', async () => {
            fake.rows.sys_ui_form_section.find(row => row.sys_ui_section === NOTES)!.position = '10';
            expect((await read()).sections.map(entry => entry.caption)).toEqual(['', 'Related Records', 'Closure Information', 'Notes']);
        });
    });

    describe('elements', () => {
        it('puts each element in the left or right column of a split, or at full width outside one', async () => {
            const main = captioned(await read(), '');
            expect(placed(main.elements)).toEqual([
                'number:full', 'caller_id:left', 'category:left', 'state:right', 'priority:right', 'short_description:full', 'activity.xml:full'
            ]);
        });

        it('leaves the split markers out, and keeps the stored positions of what is left', async () => {
            const result = await read();
            const names = result.sections.flatMap(entry => entry.elements.map(element => element.name));
            expect(names.filter(name => name.includes('split'))).toEqual([]);
            expect(captioned(result, '').elements.map(element => element.position)).toEqual([0, 2, 3, 5, 6, 8, 9]);
        });

        it('keeps a split that is never closed open to the end of the section', async () => {
            expect(placed(captioned(await read(), 'Related Records').elements)).toEqual(['parent:left', 'problem_id:right', '12M.task_sla.task:right']);
        });

        it('starts every section at full width, whatever the one before it left open', async () => {
            const result = await read();
            expect(placed(captioned(result, 'Closure Information').elements)[0]).toBe('close_code:full');
            expect(placed(captioned(result, 'Notes').elements)).toEqual([`${ANNOTATION}:full`, 'comments:full', 'work_notes:full']);
        });

        it('keeps formatters, annotations, embedded lists and charts, each with its kind', async () => {
            const result = await read();
            const kinds = (caption: string): string[] => captioned(result, caption).elements.map(element => `${element.kind}:${element.name}`);
            expect(kinds('')).toContain('formatter:activity.xml');
            expect(kinds('Notes')).toEqual([`annotation:${ANNOTATION}`, 'field:comments', 'field:work_notes']);
            expect(kinds('Related Records')).toEqual(['field:parent', 'field:problem_id', 'list:12M.task_sla.task']);
            expect(kinds('Closure Information')).toEqual(['field:close_code', `chart:${CHART}`, 'other:sn_widget', 'field:caller_id.email']);
        });

        it('counts only columns in fieldCount', async () => {
            const result = await read();
            expect(result.fieldCount).toBe(12);
            expect(result.sections.flatMap(entry => entry.elements).filter(element => element.kind !== 'field')).toHaveLength(5);
        });

        it('never takes an untyped element that is not a column name for a field', async () => {
            fake.rows.sys_ui_element.push(...layout(TASK_NOTES, 'work_notes', '.space', ''));
            const notes = captioned(await read('task'), 'Notes');
            expect(notes.elements.filter(element => element.kind === 'other').map(element => element.name)).toEqual(['.space', '']);
        });

        it('names a formatter by its record when the element is empty', async () => {
            fake.rows.sys_ui_element.find(row => row.type === 'formatter')!.element = '';
            expect(captioned(await read(), '').elements.at(-1)).toMatchObject({ kind: 'formatter', name: FORMATTER });
        });

        it('orders elements by position as a number, whatever order the rows come in', async () => {
            fake.rows.sys_ui_element = layout(TASK_MAIN, ...Array.from({ length: 12 }, (_unused, index) => `u_field_${index}`)).reverse();
            fake.rows.sys_ui_section = [section(TASK_MAIN, 'task', '')];
            const elements = (await read('task')).sections[0].elements;
            expect(elements.map(element => element.name)).toEqual(Array.from({ length: 12 }, (_unused, index) => `u_field_${index}`));
            expect(elements.map(element => element.position)).toEqual(Array.from({ length: 12 }, (_unused, index) => index));
        });

        it('makes one request for the elements, however many sections there are', async () => {
            await read();
            const calls = fake.callsTo('sys_ui_element');
            expect(calls).toHaveLength(1);
            for (const sectionId of [MAIN, NOTES, RELATED, CLOSURE]) expect(calls[0].query).toContain(sectionId);
            expect(calls[0].query).toMatch(/^sys_ui_sectionIN[a-f0-9,]+\^ORDERBYposition/);
            expect(calls[0].fields).toEqual(expect.arrayContaining(['sys_ui_section', 'element', 'position', 'type']));
        });

        it('ignores an element of a section it did not ask about', async () => {
            fake.rows.sys_ui_element.push({ sys_id: id(next++), sys_ui_section: '', element: 'stray', type: '', position: '0' });
            const result = await read();
            expect(result.sections.flatMap(entry => entry.elements.map(element => element.name))).not.toContain('stray');
        });
    });

    describe('a named view', () => {
        it('returns that view\'s sections, with its name as stored and its title', async () => {
            const result = await read('incident', { view: 'ess' });
            expect(result.view).toEqual({ name: 'ess', title: 'Self Service' });
            expect(result.sections.map(entry => entry.sysId)).toEqual([ESS_MAIN]);
            expect(placed(result.sections[0].elements)).toEqual(['short_description:full', 'description:full']);
            expect(result).toMatchObject({ sectionsFrom: 'incident', inherited: false, fieldCount: 2, status: 'complete', warnings: [] });
        });

        it('falls back to the name when the view has no title', async () => {
            fake.rows.sys_ui_view.find(row => row.name === 'ess')!.title = '';
            expect((await read('incident', { view: 'ess' })).view).toEqual({ name: 'ess', title: 'ess' });
            expect((await read('task')).otherViews).toEqual([{ name: 'Mobile', title: 'Mobile' }]);
        });

        it('returns no sections for a view that does not exist, lists the views that have some, and says so', async () => {
            const result = await read('incident', { view: 'nope' });
            expect(result.sections).toEqual([]);
            expect(result.fieldCount).toBe(0);
            expect(result).toMatchObject({ view: { name: 'nope', title: '' }, sectionsFrom: 'incident', inherited: false });
            expect(result.otherViews).toEqual([{ name: '', title: 'Default view' }, { name: 'ess', title: 'Self Service' }]);
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'not_found', message: expect.stringContaining('"nope"') })]);
            // Nothing failed and nothing was cut: the answer is complete.
            expect(result.status).toBe('complete');
        });

        it('says the same of a view that exists but has no section for the table or its ancestors', async () => {
            const result = await read('incident', { view: 'unused' });
            expect(result).toMatchObject({ view: { name: 'unused', title: 'Unused' }, sections: [], sectionsFrom: 'incident', status: 'complete' });
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'not_found', sourceTable: 'sys_ui_section', message: expect.stringContaining('"unused"') })]);
            expect(result.otherViews.map(view => view.title)).toEqual(['Default view', 'Self Service']);
        });

        it('reports a view it could not look up as unknown, not as absent', async () => {
            fake.failures.sys_ui_view = 403;
            const result = await read('incident', { view: 'ess' });
            expect(result.sections).toEqual([]);
            expect(result.status).toBe('partial');
            expect(result.warnings.map(warning => warning.code)).not.toContain('not_found');
            expect(result.warnings[0]).toMatchObject({ code: 'permission_denied', sourceTable: 'sys_ui_view', message: expect.stringContaining('"ess"') });
        });
    });

    describe('otherViews', () => {
        it('lists the other views the table has a section for, by title, and never the one returned', async () => {
            fake.rows.sys_ui_section.push(section(id(20), 'incident', '', VIEW_MOBILE), section(id(21), 'incident', 'More', VIEW_MOBILE));
            expect((await read()).otherViews).toEqual([{ name: 'Mobile', title: 'Mobile' }, { name: 'ess', title: 'Self Service' }]);
            expect((await read('incident', { view: 'ess' })).otherViews).toEqual([{ name: '', title: 'Default view' }, { name: 'Mobile', title: 'Mobile' }]);
        });

        it('leaves out views that have no section for the table, and a view whose record is gone', async () => {
            fake.rows.sys_ui_section.push(section(id(20), 'incident', '', id(999)));
            const result = await read();
            expect(result.otherViews).toEqual([{ name: 'ess', title: 'Self Service' }]);
            expect(result.status).toBe('complete');
        });

        it('names them with one request', async () => {
            fake.rows.sys_ui_section.push(section(id(20), 'incident', '', VIEW_MOBILE));
            await read();
            expect(fake.callsTo('sys_ui_view').map(call => call.query)).toEqual([`sys_idIN${VIEW_ESS},${VIEW_MOBILE}`]);
        });

        it('stops at 50 and says how many are left out', async () => {
            const views = Array.from({ length: 60 }, (_unused, index) => ({ sys_id: id(2000 + index), name: `v${String(index).padStart(2, '0')}`, title: `View ${String(index).padStart(2, '0')}` }));
            fake.rows.sys_ui_view = views;
            fake.rows.sys_ui_section.push(...views.map((view, index) => section(id(3000 + index), 'incident', '', view.sys_id)));
            const result = await read();
            expect(result.otherViews).toHaveLength(50);
            expect(result.otherViews[0]).toEqual({ name: 'v00', title: 'View 00' });
            expect(result.status).toBe('partial');
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'truncated', message: expect.stringContaining('10 more') })]);
        });

        it('keeps the form when the views cannot be named, and says what is missing', async () => {
            fake.failures.sys_ui_view = 403;
            const result = await read();
            expect(result.sections).toHaveLength(4);
            expect(result.otherViews).toEqual([]);
            expect(result.status).toBe('partial');
            expect(codes(result)).toEqual(['sys_ui_view:permission_denied']);
        });
    });

    describe('section order without the form', () => {
        const FALLBACK = ['', 'Closure Information', 'Notes', 'Related Records'];

        it('falls back to the uncaptioned section first and the others by caption when sys_ui_form_section cannot be read, and says so', async () => {
            fake.failures.sys_ui_form_section = 403;
            const result = await read();
            expect(result.sections.map(entry => entry.caption)).toEqual(FALLBACK);
            expect(result.sections.map(entry => entry.position)).toEqual([0, 1, 2, 3]);
            expect(result.status).toBe('partial');
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'permission_denied', sourceTable: 'sys_ui_form_section', message: expect.stringMatching(/order on the form/) })]);
            // The sections still carry what is on them.
            expect(result.fieldCount).toBe(12);
        });

        it('does the same when sys_ui_form cannot be read', async () => {
            fake.failures.sys_ui_form = 500;
            const result = await read();
            expect(result.sections.map(entry => entry.caption)).toEqual(FALLBACK);
            expect(codes(result)).toEqual(['sys_ui_form:request_failed']);
            expect(fake.callsTo('sys_ui_form_section')).toHaveLength(0);
        });

        it('does the same, as unsupported, when the table has no form record or the form lists none of the sections', async () => {
            fake.rows.sys_ui_form = [];
            const none = await read();
            expect(none.sections.map(entry => entry.caption)).toEqual(FALLBACK);
            expect(none.status).toBe('partial');
            expect(none.warnings).toEqual([expect.objectContaining({ code: 'unsupported', sourceTable: 'sys_ui_form_section', message: expect.stringMatching(/order on the form/) })]);

            fake.rows.sys_ui_form = [form(FORM, 'incident')];
            fake.rows.sys_ui_form_section = [formSection(FORM, id(4242), 0)];
            expect(codes(await read())).toEqual(['sys_ui_form_section:unsupported']);
        });

        it('does not take rows that lack the columns it relies on for an order', async () => {
            // An instance that does not have a column ignores the query term on it and returns the column in no row.
            fake.rows.sys_ui_form_section = fake.rows.sys_ui_form_section.map(row => ({ sys_id: row.sys_id, sys_ui_form: row.sys_ui_form, position: row.position }));
            const result = await read();
            expect(result.sections.map(entry => entry.caption)).toEqual(FALLBACK);
            expect(codes(result)).toEqual(['sys_ui_form_section:unsupported']);
        });

        it('leaves a section the form does not list off the form, and names it apart', async () => {
            // Seen on a real instance: change_request has a section record "Advisory Board" and problem one
            // "Closure Information" that no form lists. Taking a section off a form leaves its record behind.
            fake.rows.sys_ui_form_section = fake.rows.sys_ui_form_section.filter(row => row.sys_ui_section !== NOTES);
            const result = await read();
            expect(result.sections.map(entry => entry.caption)).toEqual(['', 'Related Records', 'Closure Information']);
            expect(result.notOnForm).toEqual([{ sysId: NOTES, caption: 'Notes' }]);
            expect(result.status).toBe('complete');
            expect(result.warnings).toEqual([]);
            // Its fields are not counted as fields of the form, and its elements are not read.
            expect(result.fieldCount).toBe(result.sections.flatMap(entry => entry.elements).filter(element => element.kind === 'field').length);
        });

        it('has no such list when every section is on the form', async () => {
            expect((await read()).notOnForm).toBeUndefined();
        });

        it('leaves out a form and a section personalised for one user', async () => {
            fake.rows.sys_ui_section.push(section(id(30), 'incident', 'Mine', 'Default view', { sys_user: id(77) }));
            fake.rows.sys_ui_form.push(form(id(710), 'incident', 'Default view', { sys_user: id(77) }));
            fake.rows.sys_ui_form_section.push(formSection(id(710), CLOSURE, 0), formSection(id(710), id(30), 1));
            const result = await read();
            expect(result.sections.map(entry => entry.caption)).toEqual(['', 'Notes', 'Related Records', 'Closure Information']);
            expect(result.warnings).toEqual([]);
        });

        it('says when a table has more than one form for the view', async () => {
            fake.rows.sys_ui_form.push(form(id(711), 'incident'));
            fake.rows.sys_ui_form_section.push(formSection(id(711), NOTES, 0));
            const result = await read();
            // The form that lists most of the sections decides.
            expect(result.sections.map(entry => entry.caption)).toEqual(['', 'Notes', 'Related Records', 'Closure Information']);
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'unsupported', sourceTable: 'sys_ui_form', message: expect.stringContaining('2 forms') })]);
        });

        it('does not ask for an order, or warn about one, when there is a single section', async () => {
            const result = await read('incident', { view: 'ess' });
            expect(result.sections).toHaveLength(1);
            expect(fake.callsTo('sys_ui_form')).toHaveLength(0);
            expect(fake.callsTo('sys_ui_form_section')).toHaveLength(0);
            expect(result.warnings).toEqual([]);
        });
    });

    describe('inheritance', () => {
        it('uses the parent\'s sections for a table that has none, and says whose they are', async () => {
            const result = await read('u_major_incident');
            expect(result).toMatchObject({ table: 'u_major_incident', sectionsFrom: 'incident', inherited: true, fieldCount: 12, status: 'complete', warnings: [] });
            expect(result.sections.map(entry => entry.caption)).toEqual(['', 'Notes', 'Related Records', 'Closure Information']);
            expect(result.otherViews).toEqual([{ name: 'ess', title: 'Self Service' }]);
        });

        it('uses the nearest ancestor that has sections for that view, not just the parent', async () => {
            const result = await read('u_major_incident', { view: 'Mobile' });
            expect(result).toMatchObject({ view: { name: 'Mobile', title: 'Mobile' }, sectionsFrom: 'task', inherited: true });
            expect(result.sections.map(entry => entry.sysId)).toEqual([TASK_MOBILE]);
            expect(result.otherViews).toEqual([{ name: '', title: 'Default view' }]);
        });

        it('prefers the table\'s own sections, and then does not read the hierarchy at all', async () => {
            const result = await read();
            expect(result.sectionsFrom).toBe('incident');
            expect(fake.callsTo('sys_db_object')).toHaveLength(0);
            expect(fake.callsTo('sys_ui_section').map(call => call.query)).toEqual(['name=incident^ORDERBYsys_id']);
        });

        it('returns no sections, from the table itself, when nothing in the chain has any', async () => {
            const result = await read('sys_user');
            expect(result).toEqual({
                table: 'sys_user', view: { name: '', title: 'Default view' }, sectionsFrom: 'sys_user', inherited: false,
                sections: [], fieldCount: 0, otherViews: [], status: 'complete', warnings: []
            });
            fake.rows.sys_ui_section = fake.rows.sys_ui_section.filter(row => row.view !== 'Default view');
            expect(await read('u_major_incident')).toMatchObject({ sectionsFrom: 'u_major_incident', inherited: false, sections: [], otherViews: [] });
        });

        it('does not let a table further up stand in for an ancestor whose sections could not be read', async () => {
            const inner = jest.mocked(TableAPIRequest.prototype.get).getMockImplementation()!;
            jest.mocked(TableAPIRequest.prototype.get).mockImplementation(async (table: string, params: object) =>
                table === 'sys_ui_section' && (params as { sysparm_query: string }).sysparm_query.startsWith('name=incident')
                    ? { status: 500, bodyObject: {} } as never : inner(table, params));
            const result = await read('u_major_incident', { view: 'Mobile' });
            expect(result).toMatchObject({ sectionsFrom: 'u_major_incident', inherited: false, sections: [], status: 'partial' });
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'request_failed', sourceTable: 'sys_ui_section', message: expect.stringContaining('incident') })]);
        });
    });

    describe('bounds', () => {
        it('returns 200 sections of a form that has more, and says so', async () => {
            fake.rows.sys_ui_section = Array.from({ length: 230 }, (_unused, index) => section(id(10000 + index), 'task', `Section ${String(index).padStart(3, '0')}`));
            fake.rows.sys_ui_form_section = fake.rows.sys_ui_section.map((row, index) => formSection(FORM_TASK, row.sys_id as string, index));
            fake.rows.sys_ui_element = [];
            const result = await read('task');
            expect(result.sections).toHaveLength(200);
            expect(result.sections.at(-1)).toMatchObject({ caption: 'Section 199', position: 199 });
            expect(result.status).toBe('partial');
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'truncated', sourceTable: 'sys_ui_section', message: expect.stringContaining('230') })]);
            expect(fake.callsTo('sys_ui_element')).toHaveLength(1);
        });

        it('returns 5,000 elements of a form that has more, and says so', async () => {
            fake.rows.sys_ui_element = layout(TASK_MAIN, ...Array.from({ length: 5200 }, (_unused, index) => `u_field_${index}`));
            fake.rows.sys_ui_section = [section(TASK_MAIN, 'task', '')];
            const result = await read('task');
            expect(result.fieldCount).toBe(5000);
            expect(result.status).toBe('partial');
            expect(result.warnings).toEqual([expect.objectContaining({ code: 'truncated', sourceTable: 'sys_ui_element' })]);
        });

        it('reads every element of a large form in pages, without a warning', async () => {
            fake.rows.sys_ui_element = layout(TASK_MAIN, ...Array.from({ length: 1234 }, (_unused, index) => `u_field_${index}`));
            fake.rows.sys_ui_section = [section(TASK_MAIN, 'task', '')];
            const result = await read('task');
            expect(result.fieldCount).toBe(1234);
            expect(result.status).toBe('complete');
            expect(fake.callsTo('sys_ui_element').map(call => call.offset)).toEqual([0, 500, 1000]);
        });
    });

    describe('when a read fails', () => {
        it('throws when the table\'s sections cannot be read: no sections must mean the table has none', async () => {
            fake.failures.sys_ui_section = 403;
            await expect(read()).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'permission_denied', sourceTable: 'sys_ui_section' } });
        });

        it('throws when the table does not exist', async () => {
            await expect(read('nope')).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'not_found' } });
            await expect(read('nope', { view: 'nope' })).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'not_found' } });
        });

        it('returns the sections and says what is missing when their elements cannot be read', async () => {
            fake.failures.sys_ui_element = 403;
            const result = await read();
            expect(result.sections.map(entry => entry.caption)).toEqual(['', 'Notes', 'Related Records', 'Closure Information']);
            expect(result.sections.every(entry => entry.elements.length === 0)).toBe(true);
            expect(result.status).toBe('partial');
            expect(codes(result)).toEqual(['sys_ui_element:permission_denied']);
        });

        it('leaves out a section whose sys_id cannot go into a query, and says so', async () => {
            fake.rows.sys_ui_section.push(section('not^an^id', 'incident', 'Broken'));
            const result = await read();
            expect(result.sections).toHaveLength(4);
            expect(codes(result)).toEqual(['sys_ui_section:malformed_response']);
            expect(fake.calls.some(call => call.query.includes('not^an^id'))).toBe(false);
        });

        it('rethrows a policy refusal from any read, untouched', async () => {
            const refusal = refusalFor('write', '--read-only', 'Remove --read-only.');
            const cases: Array<[string, string, TableFormOptions]> = [
                ['sys_ui_section', 'incident', {}], ['sys_ui_form', 'incident', {}], ['sys_ui_form_section', 'incident', {}],
                ['sys_ui_element', 'incident', {}], ['sys_ui_view', 'incident', {}], ['sys_ui_view', 'incident', { view: 'ess' }],
                ['sys_db_object', 'u_major_incident', {}]
            ];
            for (const [failing, table, options] of cases) {
                fake.failures = { [failing]: refusal };
                await expect(read(table, options)).rejects.toBe(refusal);
            }
        });

        it('rethrows an authentication failure from any read', async () => {
            for (const failing of ['sys_ui_form', 'sys_ui_form_section', 'sys_ui_element', 'sys_ui_view']) {
                fake.failures = { [failing]: new Error('Authentication failed (401)') };
                await expect(read()).rejects.toThrow(/401/);
            }
        });
    });

    describe('what it is asked', () => {
        it('rejects a table name or a view name that is not one, before any request', async () => {
            for (const table of ['not a table', 'incident^ORnameISNOTEMPTY', '1abc', '']) {
                await expect(read(table)).rejects.toMatchObject({ name: 'TableReadError', warning: { code: 'not_found' } });
            }
            // Not through `read`, whose default would turn undefined into a table name.
            await expect(new TableForm({} as ServiceNowInstance).read(undefined as unknown as string)).rejects.toMatchObject({ name: 'TableReadError' });
            for (const view of ['ess^ORnameISNOTEMPTY', 'a,b', 'Self Service', 'ess ', 'x'.repeat(101)]) {
                await expect(read('incident', { view })).rejects.toThrow(/not a view name/);
            }
            await expect(read('incident', { view: 5 as unknown as string })).rejects.toThrow(/view name/);
            expect(fake.calls).toHaveLength(0);
        });

        it('reads stored values with explicit fields', async () => {
            await read('incident', { view: 'ess' });
            expect(fake.callsTo('sys_ui_section')[0].fields).toEqual(expect.arrayContaining(['sys_id', 'name', 'view', 'caption']));
            expect(fake.callsTo('sys_ui_view')[0]).toMatchObject({ query: 'name=ess', fields: ['sys_id', 'name', 'title'] });
            expect(fake.calls.every(call => call.fields.length > 0)).toBe(true);
        });

        it('shares a reader, so a read another reader made is not made again', async () => {
            const reader = new TableReader({} as ServiceNowInstance);
            const tableForm = new TableForm({} as ServiceNowInstance, reader);
            await tableForm.read('u_major_incident');
            const before = fake.calls.length;
            await tableForm.read('u_major_incident');
            await new TableForm({} as ServiceNowInstance, reader).read('incident');
            expect(fake.calls.length).toBe(before);
        });
    });
});
