import { ServiceNowInstance } from '../ServiceNowInstance';
import { flag, Row, SYS_ID, hiddenRows, TableReader, text } from './internal/TableReader';
import { TableHierarchy } from './TableHierarchy';
import { TableReadError } from './TableReadError';
import type { TableAccessOptions, TableAccessResult, TableAcl, TableAclRolesRead, TableWildcardAccess } from './TableAccessModels';
import type { TableWarning } from './TableModels';

const ACL = 'sys_security_acl';
const ACL_ROLE = 'sys_security_acl_role';
/**
 * `condition` and `script` are read to say whether the ACL has one; their text is never returned. `decision_type`
 * exists from the release that added deny ACLs; a column the instance does not have is simply not returned.
 */
const ACL_FIELDS = ['sys_id', 'name', 'operation', 'operation.name', 'type', 'type.name', 'active', 'admin_overrides', 'condition', 'script',
    'decision_type'];
const ROLE_FIELDS = ['sys_security_acl', 'sys_user_role', 'sys_user_role.name'];
const TYPE_NAME = /^[a-z][a-z0-9_]*$/i;
const MAX_ACLS = 5000;
/** Bounded IN lists: an encoded query of thousands of sys_ids is refused by the instance. */
const ROLE_CHUNK = 100;

/** Table-level first, then `*`, then fields. */
const rank = (acl: TableAcl): number => acl.field === undefined ? 0 : acl.field === '*' ? 1 : 2;

/**
 * The access controls (ACLs) that apply to a table's records: the ones named for the table and the ones named for
 * the tables it extends.
 *
 * A list of the ACLs whose name starts with `incident` shows no rule for `incident.number` and none for most
 * operations, because those rules are named for task. The platform falls back from `incident.number` to
 * `task.number`, and from `incident` to `task`, where the child has no ACL of its own for that operation and
 * field. This reads the whole chain and marks each inherited ACL that a nearer one stands in front of.
 *
 * An index: it says an ACL has a condition or a script, and returns neither. Read-only. A failed read of the roles
 * is reported in `warnings` with `status: 'partial'`; a failed read of the ACLs is thrown: an empty list always
 * means the instance returned none.
 */
export class TableAccessControls {
    private readonly _reader: TableReader;
    private readonly _hierarchy: TableHierarchy;

    public constructor(instance: ServiceNowInstance, reader?: TableReader) {
        this._reader = reader ?? new TableReader(instance);
        this._hierarchy = new TableHierarchy(instance, this._reader);
    }

    public async read(table: string, options: TableAccessOptions = {}): Promise<TableAccessResult> {
        const type = options.type ?? 'record';
        const anyType = type === '' || type === '*';
        if (!anyType && (typeof type !== 'string' || !TYPE_NAME.test(type))) throw new Error(`"${String(type)}" is not an ACL type name.`);
        const includeInactive = options.includeInactive === true;
        // Every name in the chain has passed the table-name pattern, so each is safe in an encoded query.
        const names = await this._hierarchy.names(table);
        // The tables whose ACLs are returned, and the ones that are read. A rule named * decides only where the whole
        // chain has none, so with the wildcards the chain is read even when only the table's own are returned.
        const searched = options.includeInherited === false ? names.slice(0, 1) : names;
        const chain = options.includeWildcard === false ? searched : names;
        const depth = (name: string): number => chain.indexOf(name);
        const warnings: TableWarning[] = [];

        // One query for the chain. The ACLs are the one read that cannot be done without: it throws.
        const terms = [chain.map(name => `name=${name}^ORnameSTARTSWITH${name}.`).join('^OR')];
        if (!includeInactive) terms.push('active=true');
        if (!anyType) terms.push(`type.name=${type}`);
        const found = await this._reader.readAll(ACL, terms.join('^'), ACL_FIELDS, { max: MAX_ACLS });
        if (found.truncated) {
            warnings.push({ code: 'truncated', sourceTable: ACL, message: `More than ${MAX_ACLS} access controls; the list is incomplete.` });
        }

        warnings.push(...hiddenRows(found, ACL, `access controls of ${chain.join(', ')}`));

        const applicable: TableAcl[] = [];
        const seen = new Set<string>();
        const unnamed = { operation: 0, type: 0 };
        for (const row of found.rows) {
            // Every term of the query is checked again on the value returned. `nameSTARTSWITHtask.` is a prefix
            // match the instance decides, and an instance ignores a term on a column it does not have.
            const name = text(row.name);
            const dot = name.indexOf('.');
            const owner = dot < 0 ? name : name.slice(0, dot);
            const field = dot < 0 ? undefined : name.slice(dot + 1);
            if (depth(owner) < 0 || field === '') continue;
            const active = flag(row.active) === true;
            if (!includeInactive && !active) continue;
            const typeName = text(row['type.name']);
            if (!anyType && typeName !== type && (typeName || !text(row.type))) continue;

            const sysId = text(row.sys_id);
            if (!SYS_ID.test(sysId)) throw new TableReadError({ code: 'malformed_response', sourceTable: ACL, message: `Invalid access control row from ${ACL}.` });
            if (seen.has(sysId)) continue;
            seen.add(sysId);
            // A reference whose name did not come back is listed by its sys_id, and the result says so.
            if (searched.includes(owner)) {
                if (!text(row['operation.name']) && text(row.operation)) unnamed.operation++;
                if (!typeName && text(row.type)) unnamed.type++;
            }
            const adminOverrides = flag(row.admin_overrides);
            applicable.push({
                sysId,
                name,
                table: owner,
                ...(field === undefined ? {} : { field }),
                inherited: owner !== names[0],
                operation: text(row['operation.name']) || text(row.operation),
                type: typeName || text(row.type),
                active,
                roles: [],
                hasCondition: text(row.condition).trim() !== '',
                hasScript: text(row.script).trim() !== '',
                ...(adminOverrides === undefined ? {} : { adminOverrides }),
                ...(text(row.decision_type) ? { decisionType: text(row.decision_type) } : {}),
                shadowed: false
            });
        }
        for (const [reference, count] of Object.entries(unnamed)) {
            if (count) {
                warnings.push({ code: 'unsupported', sourceTable: ACL,
                    message: `The instance returned no ${reference} name for ${count} access control(s); they are listed with the ${reference}'s sys_id.` });
            }
        }
        applicable.sort((a, b) => depth(a.table) - depth(b.table) || rank(a) - rank(b) || (a.field ?? '').localeCompare(b.field ?? '') ||
            a.operation.localeCompare(b.operation) || a.type.localeCompare(b.type) || a.sysId.localeCompare(b.sysId));

        this._shadow(applicable, depth);
        const acls = applicable.filter(acl => searched.includes(acl.table));
        const wildcard = options.includeWildcard === false ? undefined : await this._wildcard(applicable, { anyType, type, includeInactive }, warnings);
        const { hidden: hiddenRoles, read: rolesRead } = await this._roles([...acls, ...(wildcard?.acls ?? [])], warnings);

        const byTable = searched.map((name, index) => ({ table: name, count: acls.filter(acl => acl.table === name).length, inherited: index > 0 }))
            .filter((entry, index) => index === 0 || entry.count > 0);
        return {
            table: searched[0],
            searched,
            acls,
            counts: {
                total: acls.length,
                byTable,
                tableLevel: acls.filter(acl => acl.field === undefined).length,
                fieldLevel: acls.filter(acl => acl.field !== undefined).length,
                shadowed: acls.filter(acl => acl.shadowed).length
            },
            rolesRead,
            ...(hiddenRoles.length ? { hiddenRoles } : {}),
            ...(wildcard ? { wildcard } : {}),
            status: warnings.length ? 'partial' : 'complete',
            warnings
        };
    }

    /**
     * The rules named `*` and `*.*`, and a count of the other `*.` rules. `acls` are those of the whole chain, also when
     * only the table's own are returned. A table's own rules are the essential read; these are not: when they cannot be
     * read a warning says so and the result has no `wildcard`.
     */
    private async _wildcard(acls: TableAcl[], filter: { anyType: boolean; type: string; includeInactive: boolean }, warnings: TableWarning[]): Promise<TableWildcardAccess | undefined> {
        const terms = ['name=*^ORnameSTARTSWITH*.'];
        if (!filter.includeInactive) terms.push('active=true');
        if (!filter.anyType) terms.push(`type.name=${filter.type}`);
        let rows: Row[];
        try {
            const found = await this._reader.readAll(ACL, terms.join('^'), ACL_FIELDS, { max: MAX_ACLS });
            if (found.truncated) warnings.push({ code: 'truncated', sourceTable: ACL, message: `More than ${MAX_ACLS} access controls named for every table; that list is incomplete.` });
            warnings.push(...hiddenRows(found, ACL, 'access controls named for every table'));
            rows = found.rows;
        } catch (error) {
            const warning = this._reader.warning(error, ACL);
            warnings.push({ ...warning, message: `${warning.message} The rules named * and *.*, which are for every table, are not listed.` });
            return undefined;
        }
        const listed: TableAcl[] = [];
        const seen = new Set<string>();
        let others = 0;
        for (const row of rows) {
            // Checked on the values returned, as for the table's own.
            const name = text(row.name);
            const sysId = text(row.sys_id);
            if (!(name === '*' || name.startsWith('*.')) || !SYS_ID.test(sysId) || seen.has(sysId)) continue;
            const active = flag(row.active) === true;
            if (!filter.includeInactive && !active) continue;
            const typeName = text(row['type.name']);
            if (!filter.anyType && typeName !== filter.type && (typeName || !text(row.type))) continue;
            seen.add(sysId);
            if (name !== '*' && name !== '*.*') {
                others++;
                continue;
            }
            const adminOverrides = flag(row.admin_overrides);
            listed.push({
                sysId, name, table: '*', ...(name === '*.*' ? { field: '*' } : {}), inherited: true,
                operation: text(row['operation.name']) || text(row.operation), type: typeName || text(row.type), active, roles: [],
                hasCondition: text(row.condition).trim() !== '', hasScript: text(row.script).trim() !== '',
                ...(adminOverrides === undefined ? {} : { adminOverrides }),
                ...(text(row.decision_type) ? { decisionType: text(row.decision_type) } : {}),
                shadowed: false
            });
        }
        listed.sort((a, b) => rank(a) - rank(b) || a.operation.localeCompare(b.operation) || a.sysId.localeCompare(b.sysId));
        // Where the chain has an active rule of its own for an operation, the * rule for it is not the one consulted.
        const covered = (field: string | undefined): Set<string> => new Set(acls.filter(acl => acl.active && acl.field === field).map(acl => `${acl.type}/${acl.operation}`));
        const tableCovered = covered(undefined);
        const fieldCovered = covered('*');
        for (const acl of listed) {
            const own = (acl.field === undefined ? tableCovered : fieldCovered).has(`${acl.type}/${acl.operation}`);
            if (own) {
                acl.shadowed = true;
                acl.shadowedBy = acls.find(candidate => candidate.active && candidate.field === acl.field && candidate.type === acl.type && candidate.operation === acl.operation)?.name;
            }
        }
        const decided = (field: string | undefined): string[] => [...new Set(listed.filter(acl => acl.active && acl.field === field && !acl.shadowed).map(acl => acl.operation))].sort();
        return { acls: listed, tableOperations: decided(undefined), fieldOperations: decided('*'), others };
    }

    /**
     * Marks each inherited ACL that a nearer table's ACL stands in front of: same type, same operation, and the
     * same field or both table-level. `incident.*` does not stand in front of `task.number`; only an ACL for
     * `number` does. An inactive ACL is not evaluated, so it shadows nothing. `acls` is ordered nearest table first.
     */
    private _shadow(acls: TableAcl[], depth: (name: string) => number): void {
        const key = (acl: TableAcl): string => JSON.stringify([acl.type, acl.operation, acl.field ?? null]);
        const nearest = new Map<string, TableAcl>();
        for (const acl of acls) {
            if (acl.active && !nearest.has(key(acl))) nearest.set(key(acl), acl);
        }
        for (const acl of acls) {
            const winner = nearest.get(key(acl));
            if (acl.inherited && winner && depth(winner.table) < depth(acl.table)) {
                acl.shadowed = true;
                acl.shadowedBy = winner.name;
            }
        }
    }

    /**
     * Puts the role names on the ACLs. When any part of the read fails every ACL is left with no roles and a
     * warning says they are missing: roles on some ACLs and not others would make the rest look unrestricted.
     */
    private async _roles(acls: TableAcl[], warnings: TableWarning[]): Promise<{ hidden: string[]; read: TableAclRolesRead }> {
        const byAcl = new Map<string, Set<string>>(acls.map(acl => [acl.sysId, new Set<string>()]));
        const ids = [...byAcl.keys()];
        const unnamed = new Set<string>();
        let read: TableAclRolesRead = 'complete';
        try {
            for (let at = 0; at < ids.length; at += ROLE_CHUNK) {
                const batch = await this._reader.readAll(ACL_ROLE, `sys_security_aclIN${ids.slice(at, at + ROLE_CHUNK).join(',')}`, ROLE_FIELDS);
                if (batch.truncated) {
                    read = 'partial';
                    warnings.push({ code: 'truncated', sourceTable: ACL_ROLE, message: `Too many rows in ${ACL_ROLE} for these access controls; their roles are incomplete.` });
                }
                if (batch.hidden) {
                    read = 'partial';
                    warnings.push(...hiddenRows(batch, ACL_ROLE, 'role assignments of these access controls'));
                }
                for (const row of batch.rows) {
                    const roles = byAcl.get(text(row.sys_security_acl));
                    const role = text(row.sys_user_role);
                    // A row for an ACL that was not asked about is not trusted to the query alone.
                    if (!roles || !role) continue;
                    // A role the session may not read (security_admin until elevated; nobody and maint always) has no name.
                    const name = text(row['sys_user_role.name']);
                    if (!name) unnamed.add(role);
                    roles.add(name || role);
                }
            }
        } catch (error) {
            const warning = this._reader.warning(error, ACL_ROLE);
            warnings.push({ ...warning, message: `${warning.message} The access controls are listed without their roles: an empty roles list does not mean an ACL has none.` });
            return { hidden: [], read: 'failed' };
        }
        for (const acl of acls) acl.roles = [...byAcl.get(acl.sysId) ?? []].sort((a, b) => a.localeCompare(b));
        // Not a warning: every ACL was read, and the role is there by sys_id. On a real instance one hidden role
        // marked the access controls of seven tables in eight as incomplete, which taught a reader to ignore the mark.
        return { hidden: [...unnamed].sort(), read };
    }
}
