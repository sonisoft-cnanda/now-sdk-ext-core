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
