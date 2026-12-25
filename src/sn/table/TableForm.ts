import { ServiceNowInstance } from '../ServiceNowInstance';
import { Row, SYS_ID, TABLE_NAME, AllRows, hiddenRows, TableReader, text } from './internal/TableReader';
import { TableHierarchy } from './TableHierarchy';
import type { TableFormElement, TableFormOptions, TableFormResult, TableFormSection, TableFormView } from './TableFormModels';
import type { TableWarning } from './TableModels';
import { TableReadError } from './TableReadError';

/** A view name, as the layout writers accept one (FormLayoutWriter, ListLayoutWriter). */
const VIEW_NAME = /^[a-z0-9_]{1,100}$/i;
/** A column, or a column of a referenced record (`caller_id.email`). */
const FIELD = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/i;
/**
 * `view` on sys_ui_section references sys_ui_view. The Default view's sys_id is literally 'Default view' and its
 * name is empty: FormLayoutWriter and ListLayoutWriter match it that way, and they were run against instances.
 */
const DEFAULT_VIEW_ID = 'Default view';
const DEFAULT_VIEW: TableFormView = { name: '', title: 'Default view' };
/** sys_ui_element.type of the elements that are not columns, as FormLayoutWriter reads it. A column has no type. */
const NON_FIELDS: ReadonlyArray<TableFormElement['kind']> = ['formatter', 'annotation', 'list', 'chart'];
/** The markers that lay a section out in two columns, and the column that follows each. */
const SPLITS = new Map<string, TableFormElement['column']>([['.begin_split', 'left'], ['.split', 'right'], ['.end_split', 'full']]);

const MAX_SECTIONS = 200;
const MAX_ELEMENTS = 5000;
const MAX_OTHER_VIEWS = 50;
/** Views looked up by sys_id in one request: 200 ids keep the query a few kilobytes long. */
const MAX_VIEW_LOOKUP = 200;
/** Rows read from a layout table for one table, across all its views. */
const MAX_LAYOUT_ROWS = 5000;

/**
 * `sys_user` is from knowledge of ServiceNow, not from code in this repository that reads it on this table: a
 * section or form personalised for one user. An instance without the column does not return it and no row is
 * left out. (ListLayoutWriter filters sys_ui_list on the same column for the same reason.)
 */
const SECTION_FIELDS = ['sys_id', 'name', 'view', 'caption', 'sys_user'];
const ELEMENT_FIELDS = ['sys_id', 'sys_ui_section', 'element', 'position', 'type', 'sys_ui_formatter'];
/**
 * sys_ui_form and sys_ui_form_section are read nowhere else in this repository: these column names are from
 * knowledge of ServiceNow and were not checked against an instance. Every row is therefore checked on the values
 * it returns, and a column that is missing leaves no usable row: the order then falls back, with a warning.
 */
const FORM_FIELDS = ['sys_id', 'name', 'view', 'sys_user'];
const FORM_SECTION_FIELDS = ['sys_ui_form', 'sys_ui_section', 'position'];
/** `name` is read by the layout writers; `title` is from knowledge of ServiceNow, and the name stands in for it. */
const VIEW_FIELDS = ['sys_id', 'name', 'title'];

const NOT_FORM_ORDER = 'Sections are listed with the uncaptioned one first and the others by caption, which may not be their order on the form.';

/** What a view reference holds, as one key: '' for the Default view, the view's sys_id otherwise. */
const viewKey = (value: unknown): string => {
    const raw = text(value);
    return raw === DEFAULT_VIEW_ID ? '' : raw;
};
/** Names are compared without regard to case, as most instances compare them in a query. */
const same = (value: unknown, name: string): boolean => text(value).toLowerCase() === name.toLowerCase();
/** A stored position; one that is not a number sorts last. */
const position = (row: Row): number => {
    const parsed = Number.parseInt(text(row.position), 10);
    return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
};
const truncated = (sourceTable: string, message: string): TableWarning => ({ code: 'truncated', sourceTable, message });

/** A view by name, resolved to the keys its sections carry. `known` is false when it could not be looked up. */
interface ResolvedView {
    view: TableFormView;
    keys: string[];
    known: boolean;
    warnings: TableWarning[];
}

/**
 * A table's form for one view: its sections in the order of the form, and on each the fields, formatters,
 * annotations and embedded lists, with the column each sits in.
 *
 * `FormLayoutWriter.getFormLayout` reads one section by sys_id, so a caller had to find a table's sections in
 * sys_ui_section first and then ask once per section. This starts from the table and the view. A table with no
 * sections for the view shows the form of the nearest table it extends that has some; the result says whose.
 *
 * Read-only. The table's own sections are the one read it cannot work without, and that read throws. Any other
 * read that fails is reported in `warnings` with `status: 'partial'`.
 */
export class TableForm {
    private readonly _reader: TableReader;
    private readonly _hierarchy: TableHierarchy;

    public constructor(instance: ServiceNowInstance, reader?: TableReader) {
        this._reader = reader ?? new TableReader(instance);
        this._hierarchy = new TableHierarchy(instance, this._reader);
    }

    /**
     * The form of `table` for a view (the Default view when none is named).
     *
     * A view the table has no sections for is not an error: `sections` is empty, `otherViews` lists the views
     * that do have some, and a `not_found` warning names the view. Throws a TableReadError when the table's
     * sections cannot be read or the table does not exist.
     */
    public async read(table: string, options: TableFormOptions = {}): Promise<TableFormResult> {
        if (typeof table !== 'string' || !TABLE_NAME.test(table)) throw new TableReadError({ code: 'not_found', message: `"${table}" is not a table name.` });
        const asked = options?.view ?? '';
        if (typeof asked !== 'string') throw new Error('The view must be a view name.');
        const named = asked !== '' && !same(asked, DEFAULT_VIEW.title);
        if (named && !VIEW_NAME.test(asked)) throw new Error(`"${asked}" is not a view name.`);

        // The one read the form cannot be reported without: it throws.
        const own = await this._sections(table);
        const warnings: TableWarning[] = [...own.warnings];
        const resolved: ResolvedView = named ? await this._view(asked) : { view: DEFAULT_VIEW, keys: [''], known: true, warnings: [] };
        warnings.push(...resolved.warnings);
        const ofView = (rows: Row[]): Row[] => rows.filter(row => resolved.keys.includes(viewKey(row.view)));

        let sectionsFrom = table;
        let source = own.rows;
        let rows = ofView(source);
        /** Whether every table that could supply the form was looked at: only then is "none" an answer. */
        let searched = resolved.known;
        if (!rows.length) {
            // Also where a table that does not exist is found out: it throws here, and never looks like a table without a form.
            const names = await this._hierarchy.names(table);
            for (const ancestor of resolved.keys.length ? names.slice(1) : []) {
                let candidate: { rows: Row[]; warnings: TableWarning[] };
                try {
                    candidate = await this._sections(ancestor);
                } catch (error) {
                    // A table further up must not stand in for one whose sections are unknown.
                    warnings.push(this._degraded(error, 'sys_ui_section', `Whether ${table} shows the form of ${ancestor} is not known.`));
                    searched = false;
                    break;
                }
                warnings.push(...candidate.warnings);
                const found = ofView(candidate.rows);
                if (found.length) {
                    sectionsFrom = ancestor;
                    source = candidate.rows;
                    rows = found;
                    break;
                }
            }
        }

        const ordered = await this._order(sectionsFrom, resolved.keys, rows);
        warnings.push(...ordered.warnings);
        if (ordered.rows.length > MAX_SECTIONS) {
            warnings.push(truncated('sys_ui_section', `${sectionsFrom} has ${ordered.rows.length} sections for this view; the first ${MAX_SECTIONS} are returned.`));
        }
        const kept = ordered.rows.slice(0, MAX_SECTIONS);
        const [elements, others] = await Promise.all([this._elements(kept), this._otherViews(sectionsFrom, source, resolved.keys)]);
        warnings.push(...elements.warnings, ...others.warnings);

        const sections: TableFormSection[] = kept.map((row, index) => ({
            sysId: text(row.sys_id), caption: text(row.caption), position: index, elements: elements.bySection.get(text(row.sys_id)) ?? []
        }));
        const notOnForm = (ordered.unlisted ?? []).map(row => ({ sysId: text(row.sys_id), caption: text(row.caption) }));
        // A view without sections is an answer, not a gap: it is reported, and does not make the result partial.
        const missing: TableWarning[] = !named || !searched || rows.length ? [] : [resolved.keys.length
            ? { code: 'not_found', sourceTable: 'sys_ui_section', message: `View "${resolved.view.name}" has no form sections for ${table} or a table it extends. otherViews lists the views that have some.` }
            : { code: 'not_found', sourceTable: 'sys_ui_view', message: `There is no view named "${asked}" on this instance. otherViews lists the views ${table} has sections for.` }];
        return {
            table,
            view: resolved.view,
            sectionsFrom,
            inherited: sectionsFrom !== table,
            sections,
            fieldCount: sections.reduce((count, section) => count + section.elements.filter(element => element.kind === 'field').length, 0),
            otherViews: others.views,
            ...(notOnForm.length ? { notOnForm } : {}),
            status: warnings.length ? 'partial' : 'complete',
            warnings: [...warnings, ...missing]
        };
    }

    /**
     * Every section of one table, in all its views: one read answers both which sections the view has and which
     * other views the table has sections for. Throws when the read fails.
     */
    private async _sections(table: string): Promise<{ rows: Row[]; warnings: TableWarning[] }> {
        const result = await this._reader.readAll('sys_ui_section', `name=${table}`, SECTION_FIELDS, { max: MAX_LAYOUT_ROWS });
        const warnings: TableWarning[] = [];
        warnings.push(...hiddenRows(result, 'sys_ui_section', `sections of ${table}`));
        if (result.truncated) warnings.push(truncated('sys_ui_section', `More than ${MAX_LAYOUT_ROWS} sections for ${table} across its views; sections and views may be missing.`));
        // A section personalised for one user is not part of the table's form.
        const rows = result.rows.filter(row => same(row.name, table) && !text(row.sys_user));
        // The ids go into the queries for the order and the elements, so only a real sys_id is used.
        const usable = rows.filter(row => SYS_ID.test(text(row.sys_id)));
        if (usable.length < rows.length) {
            warnings.push({ code: 'malformed_response', sourceTable: 'sys_ui_section', message: `${rows.length - usable.length} section(s) of ${table} have no usable sys_id and are left out.` });
        }
        return { rows: usable, warnings };
    }

    /** The view with that name. No such view is an answer (`keys` is empty); a failed lookup is a warning. */
    private async _view(name: string): Promise<ResolvedView> {
        try {
            const rows = (await this._reader.read('sys_ui_view', `name=${name}`, VIEW_FIELDS, 20)).filter(row => text(row.sys_id) && text(row.name));
            const exact = rows.filter(row => text(row.name) === name);
            // An instance that compares without regard to case returns `Mobile` for `mobile`: accept it, and say the stored name.
            const loose = rows.filter(row => same(row.name, name)).sort((a, b) => text(a.name).localeCompare(text(b.name)) || text(a.sys_id).localeCompare(text(b.sys_id)));
            const matched = exact.length ? exact : loose.filter(row => text(row.name) === text(loose[0].name));
            if (!matched.length) return { view: { name, title: '' }, keys: [], known: true, warnings: [] };
            const stored = text(matched[0].name);
            return { view: { name: stored, title: text(matched[0].title) || stored }, keys: matched.map(row => viewKey(row.sys_id)), known: true, warnings: [] };
        } catch (error) {
            return { view: { name, title: '' }, keys: [], known: false, warnings: [this._degraded(error, 'sys_ui_view', `View "${name}" could not be looked up, so its sections are not listed.`)] };
        }
    }

    /**
     * The sections in the order of the form. A form (sys_ui_form, one per table and view) lists its sections in
     * sys_ui_form_section with a position. Without that list, or when it cannot be read, the uncaptioned section
     * comes first and the others follow by caption, and a warning says the order is not the form's.
     */
    private async _order(table: string, keys: string[], sections: Row[]): Promise<{ rows: Row[]; unlisted?: Row[]; warnings: TableWarning[] }> {
        const fallback = [...sections].sort((a, b) => Number(Boolean(text(a.caption))) - Number(Boolean(text(b.caption)))
            || text(a.caption).localeCompare(text(b.caption)) || text(a.sys_id).localeCompare(text(b.sys_id)));
        // One section has no order to get wrong, and a table with only its main section often has no form record.
        if (fallback.length < 2) return { rows: fallback, warnings: [] };

        const warnings: TableWarning[] = [];
        const ids = new Set(sections.map(row => text(row.sys_id)));
        let reading = 'sys_ui_form';
        let placed: Row[];
        try {
            const forms = await this._reader.readAll('sys_ui_form', `name=${table}`, FORM_FIELDS, { max: MAX_LAYOUT_ROWS });
            warnings.push(...hiddenRows(forms, 'sys_ui_form', `forms of ${table}`));
            if (forms.truncated) warnings.push(truncated('sys_ui_form', `More than ${MAX_LAYOUT_ROWS} forms for ${table}; the section order may not be the form's.`));
            // Checked on the values returned: the form of this table and view, and not one personalised for a user.
            const formIds = forms.rows.filter(row => same(row.name, table) && keys.includes(viewKey(row.view)) && !text(row.sys_user))
                .map(row => text(row.sys_id)).filter(id => SYS_ID.test(id));
            reading = 'sys_ui_form_section';
            const listed = formIds.length
                ? await this._reader.readAll('sys_ui_form_section', `sys_ui_formIN${formIds.join(',')}`, FORM_SECTION_FIELDS, { max: MAX_LAYOUT_ROWS })
                : { rows: [], truncated: false, hidden: 0 };
            warnings.push(...hiddenRows(listed, 'sys_ui_form_section', `form sections of ${table}`));
            if (listed.truncated) warnings.push(truncated('sys_ui_form_section', `More than ${MAX_LAYOUT_ROWS} form sections for ${table}; the section order may not be the form's.`));
            placed = listed.rows.filter(row => formIds.includes(text(row.sys_ui_form)) && ids.has(text(row.sys_ui_section)));
        } catch (error) {
            return { rows: fallback, warnings: [...warnings, this._degraded(error, reading, NOT_FORM_ORDER)] };
        }
        if (!placed.length) {
            warnings.push({ code: 'unsupported', sourceTable: 'sys_ui_form_section', message: `No section order was found for the form of ${table} (sys_ui_form, sys_ui_form_section). ${NOT_FORM_ORDER}` });
            return { rows: fallback, warnings };
        }

        // Position of each section, per form.
        const perForm = new Map<string, Map<string, number>>();
        for (const row of placed) {
            const positions = perForm.get(text(row.sys_ui_form)) ?? new Map<string, number>();
            perForm.set(text(row.sys_ui_form), positions);
            const section = text(row.sys_ui_section);
            positions.set(section, Math.min(positions.get(section) ?? position(row), position(row)));
        }
        // More than one form for a table and view (one per domain, for example) cannot be told apart from here:
        // the one that lists most of these sections is used, and the result says a choice was made.
        const [, positions] = [...perForm].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))[0];
        if (perForm.size > 1) {
            warnings.push({ code: 'unsupported', sourceTable: 'sys_ui_form', message: `${table} has ${perForm.size} forms for this view (one per domain, for example). The section order is that of the form listing most of these sections.` });
        }
        const at = (row: Row): number => positions.get(text(row.sys_id)) ?? 0;
        const onForm = fallback.filter(row => positions.has(text(row.sys_id))).sort((a, b) => at(a) - at(b));
        // A section record of this table and view that the form does not list is not on the form: taking a
        // section off a form removes it from the list and leaves the record. Seen on a real instance for
        // change_request (Advisory Board) and problem (Closure Information). It is reported apart, not as a section.
        const unlisted = fallback.filter(row => !positions.has(text(row.sys_id)));
        return { rows: onForm, unlisted, warnings };
    }

    /**
     * What is on each section, from one read for all of them. Split markers are not returned: `.begin_split`
     * starts the left column, `.split` the right one, `.end_split` goes back to full width.
     */
    private async _elements(sections: Row[]): Promise<{ bySection: Map<string, TableFormElement[]>; warnings: TableWarning[] }> {
        const bySection = new Map<string, TableFormElement[]>();
        if (!sections.length) return { bySection, warnings: [] };
        const ids = sections.map(row => text(row.sys_id));
        let result: AllRows;
        try {
            result = await this._reader.readAll('sys_ui_element', `sys_ui_sectionIN${ids.join(',')}^ORDERBYposition`, ELEMENT_FIELDS, { max: MAX_ELEMENTS });
        } catch (error) {
            return { bySection, warnings: [this._degraded(error, 'sys_ui_element', 'Sections are listed without what is on them.')] };
        }
        const warnings: TableWarning[] = [
            ...(result.truncated ? [truncated('sys_ui_element', `More than ${MAX_ELEMENTS} elements on these sections; some are left out, and a field after a missing split marker may be in another column than reported.`)] : []),
            ...hiddenRows(result, 'sys_ui_element', 'elements on these sections')
        ];
        // The order asked for is not relied on: the rows are put in position order here.
        const rows = result.rows.filter(row => ids.includes(text(row.sys_ui_section)))
            .sort((a, b) => position(a) - position(b) || text(a.sys_id).localeCompare(text(b.sys_id)));
        const state = new Map<string, { column: TableFormElement['column']; next: number; since: number }>();
        for (const row of rows) {
            const section = text(row.sys_ui_section);
            const current = state.get(section) ?? { column: 'full', next: 0, since: 0 };
            state.set(section, current);
            const stored = position(row);
            // An element without a usable position follows the last one that has one.
            const at = stored === Number.MAX_SAFE_INTEGER ? current.next : stored;
            current.next = at + 1;
            const element = text(row.element);
            const type = text(row.type);
            const split = SPLITS.get(element) ?? SPLITS.get(type);
            if (split) {
                // A section need not open its split: the out-of-box incident form has its fields, then `.split`,
                // then `.end_split`, with no `.begin_split`. What came before the `.split` since the last marker is
                // then the left column, not full width.
                const placedSoFar = bySection.get(section);
                if (split === 'right' && current.column === 'full' && placedSoFar) {
                    for (const placed of placedSoFar.slice(current.since)) placed.column = 'left';
                }
                current.column = split;
                current.since = placedSoFar?.length ?? 0;
                continue;
            }
            // Only an untyped element that reads as a column name is a field: an annotation's or chart's element
            // is the sys_id of its record, and would otherwise pass for one.
            const kind = NON_FIELDS.find(candidate => candidate === type) ?? (type === '' && FIELD.test(element) ? 'field' : 'other');
            const list = bySection.get(section) ?? [];
            bySection.set(section, list);
            list.push({ kind, name: element || (kind === 'formatter' ? text(row.sys_ui_formatter) : ''), column: current.column, position: at });
        }
        return { bySection, warnings };
    }

    /**
     * The views, other than the one shown, that have a section among `rows` (every section of one table), by
     * title. Views are named by one read of sys_ui_view; a view whose record is gone cannot be asked for and is
     * left out.
     */
    private async _otherViews(table: string, rows: Row[], shown: string[]): Promise<{ views: TableFormView[]; warnings: TableWarning[] }> {
        const keys = [...new Set(rows.map(row => viewKey(row.view)))].filter(key => !shown.includes(key));
        const views: TableFormView[] = keys.includes('') ? [DEFAULT_VIEW] : [];
        const ids = keys.filter(key => SYS_ID.test(key)).sort();
        const lookup = ids.slice(0, MAX_VIEW_LOOKUP);
        const warnings: TableWarning[] = [];
        if (lookup.length) {
            try {
                for (const row of await this._reader.read('sys_ui_view', `sys_idIN${lookup.join(',')}`, VIEW_FIELDS, lookup.length)) {
                    const name = text(row.name);
                    if (lookup.includes(text(row.sys_id)) && name) views.push({ name, title: text(row.title) || name });
                }
            } catch (error) {
                warnings.push(this._degraded(error, 'sys_ui_view', `The other views ${table} has sections for could not be named.`));
            }
        }
        views.sort((a, b) => a.title.localeCompare(b.title) || a.name.localeCompare(b.name));
        const more = Math.max(0, views.length - MAX_OTHER_VIEWS) + (ids.length - lookup.length);
        if (more > 0) warnings.push(truncated('sys_ui_section', `${table} has sections for ${more} more view(s) than the ${Math.min(views.length, MAX_OTHER_VIEWS)} listed in otherViews.`));
        return { views: views.slice(0, MAX_OTHER_VIEWS), warnings };
    }

    /**
     * The warning for a failed read the form can be reported without, with what the result lacks because of it.
     * Rethrows what `TableReader.warning` rethrows: a policy refusal, an authentication or connection failure.
     */
    private _degraded(error: unknown, sourceTable: string, consequence: string): TableWarning {
        const warning = this._reader.warning(error, sourceTable);
        return { ...warning, message: `${warning.message} ${consequence}` };
    }
}
