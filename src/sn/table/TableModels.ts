/** Why part of a table's description is missing or incomplete, with the table the read was on. */
export interface TableWarning {
    code: 'permission_denied' | 'not_found' | 'request_failed' | 'malformed_response' | 'unsupported' | 'truncated';
    message: string;
    sourceTable?: string;
}

/** A table by name, with the label users see. */
export interface TableRef {
    name: string;
    label: string;
    sysId: string;
}

/** Who may do what to a table's records from other application scopes. `undefined`: the instance did not say. */
export interface TableAccess {
    /** `public` (all application scopes) or `package_private` (this application scope only). */
    accessibleFrom?: string;
    read?: boolean;
    create?: boolean;
    update?: boolean;
    delete?: boolean;
    /** Whether the table can be reached through web services (the Table API included). */
    webServices?: boolean;
    /** Cross-scope caller tracking or restriction, as stored: empty, `1` tracking, `2` restriction. */
    callerAccess?: string;
}

/** The column whose value stands for a record of the table in reference fields and lists. */
export interface TableDisplayField {
    name: string;
    /** The table whose dictionary entry or override marks it. */
    table: string;
    source: 'dictionary' | 'override';
}

/** A table found by a search on names and labels. */
export interface TableMatch extends TableRef {
    /** The table it extends, by name and label. Absent for a table that extends nothing. */
    extends?: { name: string; label: string };
    /** Scope name of the application that owns the table, when readable. */
    scope?: string;
    extendable?: boolean;
    /** The prefix of the table's record numbers, for example INC, when it has one. */
    numberPrefix?: string;
    /** Where the search term was found. */
    matched: 'name' | 'label' | 'both';
}

export interface TableSearchOptions {
    /** How many tables to return, best matches first. Default 25, at most 200. */
    limit?: number;
}

/** The tables whose name or label contains a term, best matches first. */
export interface TableSearchResult {
    term: string;
    tables: TableMatch[];
    /** How many tables matched. When `truncated`, at least this many. */
    total: number;
    /** More tables matched than were read (500), so `total` is a lower bound and the ranking covers those read. */
    truncated: boolean;
}

/** What to resolve beyond the table and its ancestors. Each costs one or two requests. */
export interface TableHierarchyOptions {
    /** Direct child tables. Default true. */
    children?: boolean;
    /** The display column. Default true. */
    displayField?: boolean;
}

/** A table, where it sits in the hierarchy, and the settings that decide who can use it. */
export interface TableIdentity extends TableRef {
    /** Application scope that owns the table: its sys_id, and its scope name when readable. */
    scope?: { sysId: string; name?: string };
    /** Prefix of generated record numbers (`INC`), for tables that number their records. */
    numberPrefix?: string;
    extendable?: boolean;
    /** The tables this one extends, nearest first. Empty for a root table. */
    ancestors: TableRef[];
    /** Tables that extend this one directly. `names` holds at most 25; `count` is exact unless `truncated`. */
    children?: { count: number; names: string[]; truncated: boolean };
    /** Absent when no column on the table or its ancestors is marked: the platform then picks one by name. */
    displayField?: TableDisplayField;
    access: TableAccess;
    /** Parts that could not be read. The table and its ancestors are never partial: failing those throws. */
    warnings: TableWarning[];
}

/** One value of a choice list, as stored and as shown. */
export interface ColumnChoice {
    value: string;
    label: string;
}

/** The choice list that applies to a column on a table. */
export interface ColumnChoices {
    /** Active choices in the requested language. */
    count: number;
    /**
     * The table whose list applies: the nearest table in the chain that has one for this column, or the table the
     * column borrows its list from (the dictionary's choice table).
     */
    table: string;
    /**
     * How the column uses the list, from its dictionary entry: `dropdown` restricts the column to these values;
     * `suggestion` offers them and accepts any other text (a short description).
     */
    kind: 'dropdown' | 'suggestion';
    /** For a dropdown: whether "-- None --" (empty) is also offered. */
    allowsNone?: boolean;
    /**
     * Set when which values are offered depends on the value of another column: that column's name, or
     * `another column` when the dictionary does not name it. `values` then lists every value once, whatever it
     * depends on.
     */
    dependsOn?: string;
    /** In order. Present when the list is no longer than `inlineChoices`; ask for the list itself otherwise. */
    values?: ColumnChoice[];
}

/** A column's default. A dynamic default is reported as stored and is never evaluated. */
export interface ColumnDefault {
    value: string;
    /** True for a dynamic default (`use_dynamic_default`) and for a `javascript:` expression. */
    dynamic: boolean;
    /** The table whose dictionary entry or override supplies it. */
    from: string;
    source: 'dictionary' | 'override';
}

/** A column a record of the table has, with the values that apply on that table. */
export interface EffectiveColumn {
    name: string;
    label: string;
    /** Internal type: string, integer, reference, glide_date_time, ... */
    type: string;
    maxLength?: number;
    mandatory: boolean;
    readOnly: boolean;
    /** False when the dictionary entry is inactive. */
    active: boolean;
    /** For a reference column, the table it points to. */
    reference?: string;
    /** The table whose dictionary defines the column. */
    definedOn: string;
    /** True when `definedOn` is an ancestor of the table asked about. */
    inherited: boolean;
    /** The nearest table whose dictionary override changes the default, mandatory or read-only setting. */
    overriddenOn?: string;
    default?: ColumnDefault;
    choices?: ColumnChoices;
    /** Short help shown under the field, when the instance has one. */
    hint?: string;
    /** A platform column present on every table (`sys_id`, `sys_created_on`, ...). */
    system: boolean;
}

export interface EffectiveSchemaOptions {
    /** Language of labels and choices. Default `en`. */
    language?: string;
    /** Choice lists up to this length are returned with their values. Default 12; 0 returns counts only. */
    inlineChoices?: number;
    /** Leave out the columns inherited from ancestors. Default false. */
    ownOnly?: boolean;
    /**
     * Also return columns whose dictionary entry is inactive. Default false: the platform does not offer them on
     * forms or lists or through its own metadata API, so they are not columns a caller can use.
     */
    includeInactive?: boolean;
}

/** Every column a record of the table has: its own and the ones it inherits. */
export interface EffectiveSchemaResult {
    table: TableRef;
    /** The tables it extends, nearest first. */
    ancestors: TableRef[];
    /** The table's own columns first, then each ancestor's, by name within a table. */
    columns: EffectiveColumn[];
    counts: {
        total: number;
        /** Columns per defining table, the table itself first. */
        byTable: Array<{ table: string; count: number; inherited: boolean }>;
        mandatory: number;
        reference: number;
        withChoices: number;
        system: number;
    };
    /** `complete`, or `partial` when a read was cut short or failed; `warnings` says which. */
    status: 'complete' | 'partial';
    warnings: TableWarning[];
}
