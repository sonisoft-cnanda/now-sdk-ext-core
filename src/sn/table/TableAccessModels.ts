import type { TableWarning } from './TableModels';

export interface TableAccessOptions {
    /**
     * Also return the ACLs named for the tables this one extends. Default true. Without them, `wildcard` still says
     * what those rules decide with the whole chain taken into account.
     */
    includeInherited?: boolean;
    /** Also return inactive ACLs, marked `active: false`. Default false. */
    includeInactive?: boolean;
    /** Also return the rules named `*` and `*.*`, which are for every table. Default true. */
    includeWildcard?: boolean;
    /**
     * ACL type by name. Default `record`: the other types (ui_page, rest_endpoint, client_callable_script_include,
     * ...) are not about a table's records. `''` or `'*'` returns every type.
     */
    type?: string;
}

/** One access control that applies to a table's records. An index entry: its condition and script are not here. */
export interface TableAcl {
    sysId: string;
    /** As stored: `incident`, `incident.*`, `incident.number`. */
    name: string;
    /** The table part of the name: the table the ACL is named for. */
    table: string;
    /** The field part of the name: a column name, or `*` for every field. Absent for a table-level ACL. */
    field?: string;
    /** True when `table` is an ancestor of the table asked about. */
    inherited: boolean;
    /** Operation by name: read, write, create, delete, ... Its sys_id only when the instance returned no name. */
    operation: string;
    /** Type by name: record, ... Its sys_id only when the instance returned no name. */
    type: string;
    active: boolean;
    /**
     * Role names, sorted; any one of them passes the ACL. Empty when the ACL has none, or when the result's
     * `rolesRead` is not `complete`: the ACL may then have roles that were not read. A role whose record the
     * session may not read is listed by its sys_id, and the result's `hiddenRoles` names it.
     */
    roles: string[];
    /** The ACL has a condition. */
    hasCondition: boolean;
    /**
     * The ACL has a script. The platform runs it whether or not `advanced` is set (KB0685247): advanced only shows
     * it on the form.
     */
    hasScript: boolean;
    adminOverrides?: boolean;
    /** `allow` or `deny`, as stored. Absent on a release without decision types. */
    decisionType?: string;
    /**
     * For an inherited ACL: true when a nearer table in the chain has an active ACL of the same type for the same
     * operation and the same field (or both table-level), so this one is not the one consulted. Always false for
     * the table's own ACLs.
     */
    shadowed: boolean;
    /** The name of the nearest ACL that shadows it (`incident.number`), when shadowed. */
    shadowedBy?: string;
}

/**
 * How much of the ACLs' roles was read: all, some, or nothing. Unless it is `complete`, an ACL with no roles listed is
 * not known to have none.
 */
export type TableAclRolesRead = 'complete' | 'partial' | 'failed';

/** The access controls named for a table and for the tables it extends. */
export interface TableAccessResult {
    table: string;
    /** The table and its ancestors, nearest first, as searched. */
    searched: string[];
    /**
     * The table's own ACLs first, then each ancestor's. Within a table: table-level, then `*`, then fields by
     * name; then by operation.
     */
    acls: TableAcl[];
    counts: {
        total: number;
        /** ACLs per table they are named for, the table itself first; an ancestor with none is left out. */
        byTable: Array<{ table: string; count: number; inherited: boolean }>;
        /** The name is exactly a table name. */
        tableLevel: number;
        /** The name is `table.field` or `table.*`. */
        fieldLevel: number;
        shadowed: number;
    };
    /** Whether the roles of these ACLs, and of the ones in `wildcard`, were all read. */
    rolesRead: TableAclRolesRead;
    /**
     * sys_ids of roles an ACL requires whose record this session may not read, so that they have no name here.
     * Seen on a real instance as an administrator: one role, required by many ACLs, on seven tables of eight.
     * The ACLs were read in full; only the name is missing. Absent when every role has a name.
     */
    hiddenRoles?: string[];
    /**
     * The rules named `*` and `*.*`, which are for every table. Absent when they were not asked for or could not
     * be read (a warning says so).
     */
    wildcard?: TableWildcardAccess;
    /** `complete`, or `partial` when a read was cut short or failed; `warnings` says which. */
    status: 'complete' | 'partial';
    warnings: TableWarning[];
}

/**
 * Access controls that are not named for a table. The platform looks for a rule for an operation on the table,
 * then on each table it extends, then on `*`: a rule here decides only where none of those has one. For a field
 * it looks for the field on the table and its parents, then `*.<field>`, then `<table>.*`, parents' `.*`, then
 * `*.*`. That order is the documented one; how a rule with a `deny` decision type on `*` combines with a
 * table's own rules was not checked on an instance.
 */
export interface TableWildcardAccess {
    /** The ACLs named `*` (table-level) and `*.*` (every field), with `table: '*'`. */
    acls: TableAcl[];
    /** Operations with a `*` rule and no table-level rule on the table or a table it extends: the `*` rules decide. */
    tableOperations: string[];
    /** Operations with a `*.*` rule and no `<table>.*` rule on the table or a table it extends. */
    fieldOperations: string[];
    /** How many more rules are named `*.<field>` or `*.[<type>]`: for one field, or one field type, on every table. Not listed. */
    others: number;
}
