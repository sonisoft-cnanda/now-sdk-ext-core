export type AccessOperation = "create" | "read" | "write" | "delete";

/** Options of `AccessAnalyzer.checkAccess`. */
export interface CheckAccessOptions {
    /** sys_id or exact user name. */
    user: string;
    /** The record's own class when a record is given (`incident`, not `task`). */
    table: string;
    /** Without a record, conditions and scripts of rules cannot be evaluated: then "allowed" is never the answer. */
    record?: string;
    /** Check this field instead of the whole record. Needs `record`. */
    field?: string;
    /** Default: read, write and delete with a record, read and write for a field, all four for a table. */
    operations?: AccessOperation[];
    /** Name of a role to evaluate by itself, beside the user: what would this role alone allow? */
    withRole?: string;
    /** With a record: also read it as the user, on an impersonated session. Default true. */
    readAsUser?: boolean;
    /** Save the analysis on the instance (Access Analyzer history). Needs `write`. Default false. */
    save?: boolean;
}

/** One access control that the instance evaluated. */
export interface EvaluatedAcl {
    /** `sys_security_acl` sys_id. */
    sysId: string;
    /** For example `record/incident/read`. */
    path: string;
    /** `allow_if`: one that passes is enough. `deny_unless`: every one must pass. */
    decisionType: "allow_if" | "deny_unless" | "unknown";
    /** Roles it asks for; any one of them. */
    roles: string[];
    result: "passed" | "failed" | "not_applicable" | "not_evaluated";
    /** What failed: `roles`, `condition`, `script`, `security_attribute`, `reference`. */
    failedChecks: string[];
}

/** Why an operation is refused: at this path, one of these rules has to pass, or each of them. */
export interface AccessBlock {
    path: string;
    /** `deny_unless`: each of these rules must pass. `no_rule_allows`: none of these rules passed, and one is needed. */
    reason: "deny_unless" | "no_rule_allows";
    acls: EvaluatedAcl[];
}

/**
 * - `allowed`, `refused`: evaluated by the instance for this record.
 * - `depends_on_record`: the user's roles do not rule it out, but conditions and scripts were not evaluated.
 * - `not_evaluated`: the instance evaluated no rule, as for an administrator on a table; nothing is concluded.
 */
export type AccessDecision = "allowed" | "refused" | "depends_on_record" | "not_evaluated";

/** The answer for one operation. */
export interface OperationAccess {
    operation: AccessOperation;
    decision: AccessDecision;
    /** For `refused`: what has to change. Empty when the instance names no rule. */
    blocks: AccessBlock[];
    /** Every rule that was evaluated. */
    acls: EvaluatedAcl[];
}

/** A before-query business rule: it hides rows from lists and queries, and never refuses anything. */
export interface QueryRule {
    sysId: string;
    name: string;
    /** The table it is on, or `global`. */
    table: string;
    /** True when it ran for this user in the evaluation. */
    ran: boolean;
}

/**
 * What a real read as the user gave. `not_returned`: no row came back, by a rule or a before-query business rule.
 * `refused`: the instance answered 403. `not_checked`: see `reason`.
 */
export interface ReadAsUser {
    result: "returned" | "not_returned" | "refused" | "not_checked";
    /** For a field: whether its value came back with the record. */
    fieldReturned?: boolean;
    reason?: string;
}

/** Result of `AccessAnalyzer.checkAccess`. */
export interface AccessReport {
    user: { sysId: string; userName: string };
    table: string;
    record: string | null;
    field: string | null;
    operations: OperationAccess[];
    /** Before-query rules on the table, its parents and all tables, up to 50. */
    queryRules: QueryRule[];
    queryRulesTruncated: boolean;
    /** Null without a record. */
    readAsUser: ReadAsUser | null;
    /** What the role allows by itself. */
    role: { name: string; sysId: string; heldByUser: boolean; operations: OperationAccess[] } | null;
    /** With `save`: `sn_access_analyzer_request` sys_id, read back. */
    savedAs: string | null;
    /** What the report does not say. */
    notes: string[];
}

/** A saved analysis (`sn_access_analyzer_request`). */
export interface SavedAnalysis {
    sysId: string;
    /** The user, group or role that was analyzed. */
    subject: { kind: "user" | "group" | "role" | "unknown"; sysId: string; name: string };
    table: string;
    record: string;
    field: string;
    operations: string;
    /** UTC. */
    lastRun: string;
}

/** One operation of a saved analysis. */
export interface SavedResult {
    sysId: string;
    operation: string;
    overall: string;
    acl: string;
    dataFiltration: string;
    accessHandler: string;
}

export type AccessAnalyzerErrorReason = "user_not_found" | "role_not_found" | "table_not_found" | "record_not_found" | "analysis_not_found" | "analyzer_unavailable" | "evaluation_failed"
    | "save_not_proven";

/** Thrown by `AccessAnalyzer`. Recognise it by `code`, and branch on `reason`. */
export class AccessAnalyzerError extends Error {
    /** Compare against an error you were handed: `err?.code === AccessAnalyzerError.code`. */
    public static readonly code: string = "NEX_ACCESS_ANALYZER";
    /** The code as carried by an instance. */
    public readonly code: string = AccessAnalyzerError.code;
    public readonly reason: AccessAnalyzerErrorReason;

    public constructor(reason: AccessAnalyzerErrorReason, message: string, options: { cause?: unknown } = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = new.target.name;
        this.reason = reason;
    }
}

/** Structural guard for {@link AccessAnalyzerError}; works across copies of this package. */
export function isAccessAnalyzerError(error: unknown): error is AccessAnalyzerError {
    return error instanceof AccessAnalyzerError || (error as { code?: unknown } | null | undefined)?.code === AccessAnalyzerError.code;
}
