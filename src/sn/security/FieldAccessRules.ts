import { CountRunner } from "../internal/CountRunner";
import { tableHierarchy } from "../internal/TableHierarchy";
import { TABLE_NAME, TableReader } from "../internal/TableReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** One access control rule that has the field, or its table, in its name. */
export interface FieldAccessRule {
    /** `sys_security_acl` sys_id. */
    sysId: string;
    /** For example `incident.state`, `task.*`, `*`. */
    name: string;
    /** `table`: guards the record. `field`: guards the field. Both have to be passed. */
    level: "table" | "field";
    /** `allow_if`: one that passes is enough. `deny_unless`: every one must pass. */
    decisionType: "allow_if" | "deny_unless";
    active: boolean;
    /** Any one of them. Names you may not read are missing, and `hiddenRoles` counts them. */
    roles: string[];
    hiddenRoles: number;
    /** It covers only records that match its Applies To. */
    limited: boolean;
    hasCondition: boolean;
    hasScript: boolean;
    adminOverrides: boolean;
    /**
     * - `used`: the platform looks at it.
     * - `not_used`: a rule with a nearer name takes its place.
     * - `unclear`: every rule with a nearer name covers only some records, or not all rules can be read.
     * - `inactive`.
     */
    use: "used" | "not_used" | "unclear" | "inactive";
}

/** The rules for one operation, nearest name first. */
export interface FieldOperationRules {
    operation: "read" | "write" | "create" | "delete";
    rules: FieldAccessRule[];
    /** Rules that exist and that you may not read. When there are any, `use` is `unclear` where it matters. */
    hidden: number;
}

/** Result of {@link FieldAccessRules.forField}. */
export interface FieldAccessRulesResult {
    table: string;
    field: string;
    /** The table, or the parent, that defines the field. */
    definedOn: string;
    type: string;
    operations: FieldOperationRules[];
    notes: string[];
}

const ACL = "sys_security_acl";
const FIELDS = "sys_id,name,operation.name,active,decision_type,condition,applies_to,script,admin_overrides";
const MAX_RULES = 500;
const CHUNK = 50;

/**
 * Lists every access control rule that could guard a field, on the table, its parents and the wildcards, and says which
 * ones the platform uses: only those with the nearest name count, for the table and for the field separately. This is
 * configuration, not an answer about a user; for that use `AccessAnalyzer`. Reads only.
 */
export class FieldAccessRules {
    private readonly _reader: TableReader;

    /** @param _instance The instance that holds the table. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
    }

    /** @throws Error when the table or field does not exist, or the rules cannot be read */
    public async forField(table: string, field: string): Promise<FieldAccessRulesResult> {
        if (!TABLE_NAME.test(table ?? "") || !TABLE_NAME.test(field ?? "")) throw new Error("Give a table name and a field name");
        const tables = await tableHierarchy(this._reader, table);
        const columns = await this._reader.rows("sys_dictionary", `nameIN${tables.join(",")}^element=${field}`, "name,internal_type", { limit: 50 });
        const definedOn = tables.find(name => columns.some(row => row["name"] === name));
        // Without this a typing error would list only the wildcard rules.
        if (!definedOn) throw new Error(`${table} has no field ${field}, or you may not read its dictionary.`);
        const type = columns.find(row => row["name"] === definedOn)?.["internal_type"] ?? "";

        const byField = [...tables.map(name => `${name}.${field}`), `*.${field}`, ...tables.map(name => `${name}.*`), "*.*"], byTable = [...tables, "*"];
        const query = `type=record^operation.nameINread,write,create,delete^nameIN${[...byField, ...byTable].join(",")}`;
        const rows = await this._reader.rows(ACL, query, FIELDS, { limit: MAX_RULES + 1 });
        if (rows.length > MAX_RULES) throw new Error(`More than ${MAX_RULES} rules could guard ${table}.${field}.`);
        // Every instance has wildcard rules.
        if (!rows.length) throw new Error(`No rule can be read in ${ACL}, so nothing is known about ${table}.${field}.`);
        const roles = await this._roles(rows.map(row => row["sys_id"]));

        const counts = new CountRunner(this._instance, 30_000), operations: FieldOperationRules[] = [];
        for (const operation of ["read", "write", "create", "delete"] as const) {
            const own = rows.filter(row => row["operation.name"] === operation);
            const hidden = Math.max(0, await counts.count(ACL, `type=record^operation.name=${operation}^nameIN${[...byField, ...byTable].join(",")}`) - own.length);
            // Deleting is about records; no rule on a field is asked.
            const levels = operation === "delete" ? [["table", byTable] as const] : [["table", byTable] as const, ["field", byField] as const];
            const rules = levels.flatMap(([level, names]) => markUse(own.filter(row => names.includes(row["name"])).sort((a, b) => names.indexOf(a["name"]) - names.indexOf(b["name"])).map(row => toRule(row, level, roles)), hidden > 0));
            operations.push({ operation, rules, hidden });
        }
        return { table, field, definedOn, type, operations, notes: notesOf(`${table}.${field}`, operations) };
    }

    private async _roles(ids: string[]): Promise<Map<string, { names: string[]; hidden: number }>> {
        const roles = new Map<string, { names: string[]; hidden: number }>();
        for (let i = 0; i < ids.length; i += CHUNK) {
            const rows = await this._reader.rows("sys_security_acl_role", `sys_security_aclIN${ids.slice(i, i + CHUNK).join(",")}`, "sys_id,sys_security_acl,sys_user_role.name", { limit: 1000 });
            if (rows.length === 1000) throw new Error("The rules have more roles than can be read at once.");
            for (const row of rows) {
                const entry = roles.get(row["sys_security_acl"]) ?? { names: [], hidden: 0 };
                if (row["sys_user_role.name"]) entry.names.push(row["sys_user_role.name"]);
                else entry.hidden++;
                roles.set(row["sys_security_acl"], entry);
            }
        }
        return roles;
    }
}

function toRule(row: Record<string, string>, level: FieldAccessRule["level"], roles: Map<string, { names: string[]; hidden: number }>): FieldAccessRule {
    const filled = (field: string): boolean => !["", "EQ", "^EQ"].includes((row[field] ?? "").trim()), own = roles.get(row["sys_id"]);
    return {
        sysId: row["sys_id"], name: row["name"], level, decisionType: row["decision_type"] === "deny" ? "deny_unless" : "allow_if", active: row["active"] === "true", roles: (own?.names ?? []).sort(), hiddenRoles: own?.hidden ?? 0,
        limited: filled("applies_to"), hasCondition: filled("condition"), hasScript: filled("script"), adminOverrides: row["admin_overrides"] === "true", use: "inactive"
    };
}

/** Nearest name first: the first name with an active rule is used, and hides all further ones when it covers every record. */
function markUse(rules: FieldAccessRule[], incomplete: boolean): FieldAccessRule[] {
    for (const type of ["allow_if", "deny_unless"] as const) {
        const active = rules.filter(rule => rule.active && rule.decisionType === type);
        let state: "used" | "unclear" | "not_used" = incomplete ? "unclear" : "used";
        for (const name of new Set(active.map(rule => rule.name))) {
            const here = active.filter(rule => rule.name === name);
            here.forEach(rule => { rule.use = state; });
            if (here.some(rule => !rule.limited)) state = "not_used";
            else if (state === "used") state = "unclear";
        }
    }
    return rules;
}

function notesOf(name: string, operations: FieldOperationRules[]): string[] {
    const open = (["read", "write"] as const).filter(operation => {
        const own = operations.find(entry => entry.operation === operation);
        return own?.hidden === 0 && !own.rules.some(rule => rule.level === "field" && rule.active && rule.decisionType === "allow_if");
    });
    return [
        ...(open.length ? [`For ${open.join(" and ")}, no field rule guards ${name}: whoever passes the table rules may ${open.join(" and ")} it.`] : []),
        ...(operations.some(entry => entry.hidden) ? ["Some rules exist that you may not read; what they do is not known."] : []),
        "Rules for the data type of a field, and rules added by scripts or data filtration, are not here."
    ];
}
