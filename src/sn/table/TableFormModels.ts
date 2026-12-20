import type { TableWarning } from './TableModels';

/** A form view by the name stored on `sys_ui_view` and the title users see. */
export interface TableFormView {
    /** As stored: `ess`, `Mobile`. `''` is the Default view. */
    name: string;
    /** `Default view` for the Default view. `''` when the view asked for could not be found. */
    title: string;
}

export interface TableFormOptions {
    /**
     * A view NAME as stored on `sys_ui_view` (`ess`, `Mobile`), not its title. Omitted, `''` or `Default view`
     * (in any case) is the Default view.
     */
    view?: string;
}

/** Something placed on a form section. Split markers are not elements: they only decide `column`. */
export interface TableFormElement {
    /** `field` for a column; otherwise the kind of non-field element. */
    kind: 'field' | 'formatter' | 'annotation' | 'list' | 'chart' | 'other';
    /**
     * The column name for a field (dot-walked for a field of a referenced record). Otherwise the element as
     * stored: a formatter's file (`activity.xml`), the sys_id of an annotation or chart, an embedded list's
     * relationship (`12M.<table>.<field>`).
     */
    name: string;
    /** Where it sits: `left` or `right` inside a split, `full` outside one. */
    column: 'left' | 'right' | 'full';
    /** Its position in the section as stored. Split markers take positions too, so the numbers can have gaps. */
    position: number;
}

/** One section of a form: the main, uncaptioned one or a captioned one (shown as a tab or a titled block). */
export interface TableFormSection {
    sysId: string;
    /** `''` for the main, uncaptioned section. */
    caption: string;
    /** Order on the form, from 0. */
    position: number;
    /** In position order. */
    elements: TableFormElement[];
}

/** A table's form for one view: its sections in order, each with what is on it and where. */
export interface TableFormResult {
    table: string;
    /** The view asked for: its name as stored (`''` for the Default view) and its title (`Default view`). */
    view: TableFormView;
    /**
     * The table whose sections are shown: `table` itself, or the nearest ancestor that has sections for the view
     * when the table has none.
     */
    sectionsFrom: string;
    /** `sectionsFrom !== table`. */
    inherited: boolean;
    /** In form order. Empty when neither the table nor a table it extends has sections for the view. */
    sections: TableFormSection[];
    /** Elements that are columns, across sections. */
    fieldCount: number;
    /**
     * Other views that have at least one section for `sectionsFrom`, by title, so the caller can ask for them.
     * At most 50; a `truncated` warning says when there are more.
     */
    otherViews: TableFormView[];
    /**
     * Section records for this table and view that the form does not list, and so does not show: what is left
     * when a section is taken off a form. Not in `sections`. Absent when there are none, or when the form's list
     * could not be read.
     */
    notOnForm?: Array<{ sysId: string; caption: string }>;
    /**
     * `partial` when a read failed or was cut short, or the section order is not the form's; `warnings` says
     * which. A view with no sections is a complete answer: its `not_found` warning does not make the result
     * partial.
     */
    status: 'complete' | 'partial';
    warnings: TableWarning[];
}
