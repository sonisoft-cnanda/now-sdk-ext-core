import { TableAPIRequest } from "../../comm/http/TableAPIRequest";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { Logger } from "../../util/Logger";
import { exactMatchQueryProblem } from "../flow/authoring/FlowAuthoringModels";
import { SYS_ID, TableReader } from "../internal/TableReader";
import { MetadataFormWriter } from "../metadata/MetadataFormWriter";
import type { MetadataScopeRef, StoreCustomizationOptions } from "../metadata/MetadataModels";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** Who gets or loses the role: users, a group with everyone in it, or another role with everyone who holds it. */
export type RoleRecipientKind = "user" | "group" | "role";

/** A user, group or role. */
export interface RoleRecipient {
    sysId: string;
    name: string;
}

/** What to change. */
export interface RoleChange {
    action: "grant" | "revoke";
    /** sys_id or exact name of the role that is granted or revoked. */
    role: string;
    kind: RoleRecipientKind;
    /** sys_ids or exact names; user names for users. 1 to 100. */
    recipients: string[];
}

/** Result of {@link RoleGrants.plan}. Nothing was changed. */
export interface RoleChangePlan {
    action: "grant" | "revoke";
    kind: RoleRecipientKind;
    role: RoleRecipient;
    /** What will change. */
    changes: RoleRecipient[];
    /** `already_granted`; for a revoke `not_granted`, or `inherited_only`: it comes through a group or another role. */
    skipped: Array<RoleRecipient & { reason: "already_granted" | "not_granted" | "inherited_only" }>;
    /** For a group or role: how many active users the change reaches, themselves or through child groups; null when not all can be read. */
    reaches: number | null;
    warnings: string[];
}

/** Where the capture of a role in a role goes; users and groups are data and are not captured. */
export interface RoleCaptureTarget {
    /** The application of the containing role. Default global. */
    scope?: MetadataScopeRef;
    /** In progress set of that application. Default: the current one. */
    updateSet?: string;
    storeCustomization?: StoreCustomizationOptions;
}

/** Result of {@link RoleGrants.apply}. */
export interface RoleChangeResult {
    plan: RoleChangePlan;
    /** Read back. */
    changed: RoleRecipient[];
    /** Refused, or not there when read back. */
    failed: Array<RoleRecipient & { reason: string }>;
}

/** Result of {@link RoleGrants.unlockUser}. */
export interface UnlockResult {
    user: RoleRecipient;
    /** False when the user was not locked out; nothing was changed then. */
    unlocked: boolean;
}

export type RoleGrantErrorReason = "not_found" | "changed_since" | "nothing_to_do" | "not_applied";

/** Thrown by {@link RoleGrants}. Recognise it by `code`, and branch on `reason`. */
export class RoleGrantError extends Error {
    /** Compare against an error you were handed: `err?.code === RoleGrantError.code`. */
    public static readonly code: string = "NEX_ROLE_GRANT";
    /** The code as carried by an instance. */
    public readonly code: string = RoleGrantError.code;

    public constructor(public readonly reason: RoleGrantErrorReason, message: string) {
        super(message);
        this.name = new.target.name;
    }
}

const LINKS = {
    user: { table: "sys_user_has_role", owner: "user", role: "role", owners: "sys_user", name: "user_name" },
    group: { table: "sys_group_has_role", owner: "group", role: "role", owners: "sys_user_group", name: "name" },
    role: { table: "sys_user_role_contains", owner: "role", role: "contains", owners: "sys_user_role", name: "name" }
} as const;
const MAX_RECIPIENTS = 100;
const MAX_ROWS = 1000;

/**
 * Grants and revokes roles, and unlocks users. A plan comes first and says who is affected; applying it checks that it
 * still holds, and reads every change back. Needs `write`, and the user_admin or admin role.
 */
export class RoleGrants {
    private readonly _logger: Logger = new Logger("RoleGrants");
    private readonly _reader: TableReader;
    private readonly _table: TableAPIRequest;

    /** @param _instance The instance to change. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
        this._table = new TableAPIRequest(_instance);
    }

    /** What a change would do. Reads only. */
    public async plan(change: RoleChange): Promise<RoleChangePlan> {
        const { action, kind, recipients } = change;
        if (!["grant", "revoke"].includes(action) || !Object.keys(LINKS).includes(kind)) throw new Error("A change is a grant or a revoke, for user, group or role");
        if (!Array.isArray(recipients) || !recipients.length || recipients.length > MAX_RECIPIENTS) throw new Error(`Give 1 to ${MAX_RECIPIENTS} recipients`);
        const role = await this._one("sys_user_role", "name", change.role, "elevated_privilege"), link = LINKS[kind];
        const owners = new Map<string, RoleRecipient>();
        for (const recipient of recipients) {
            const { sysId, name } = await this._one(link.owners, link.name, recipient);
            owners.set(sysId, { sysId, name });
        }
        if (kind === "role" && owners.has(role.sysId)) throw new Error("A role cannot contain itself");
        const rows = await this._links(kind, role.sysId, [...owners.keys()]);
        const changes: RoleRecipient[] = [], skipped: RoleChangePlan["skipped"] = [];
        for (const owner of owners.values()) {
            const own = rows.filter(row => row["owner"] === owner.sysId), direct = own.some(row => row["direct"] === "true");
            if (direct === (action === "revoke")) changes.push(owner);
            else skipped.push({ ...owner, reason: direct ? "already_granted" : own.length ? "inherited_only" : "not_granted" });
        }
        const reaches = kind === "user" ? changes.length : await this._reach(kind, changes.map(owner => owner.sysId));
        return {
            action, kind, role: { sysId: role.sysId, name: role.name }, changes, skipped, reaches,
            warnings: [
                ...(action === "grant" && ["admin", "security_admin"].includes(role.name) ? [`${role.name} gives control over the whole instance.`] : []),
                ...(action === "grant" && role.extra === "true" ? ["It is an elevated role: holders have to elevate to it in each session."] : []),
                ...(reaches === null ? ["Not everyone it reaches can be read or counted."] : []),
                ...(action === "revoke" ? ["Whoever also has it through a group or another role keeps it."] : [])
            ]
        };
    }

    /**
     * Do what the plan says, after checking that it still holds.
     *
     * @param target Only for `kind: "role"`, which is recorded in an update set
     * @throws RoleGrantError `changed_since` before anything is changed
     */
    public async apply(plan: RoleChangePlan, target: RoleCaptureTarget = {}): Promise<RoleChangeResult> {
        const { action, kind, role } = plan, link = LINKS[kind], ids = (list: RoleRecipient[]): string => list.map(entry => entry.sysId).sort().join();
        const now = await this.plan({ action, kind, role: role.sysId, recipients: [...plan.changes, ...plan.skipped].map(entry => entry.sysId) });
        if (ids(now.changes) !== ids(plan.changes) || now.reaches !== plan.reaches) throw new RoleGrantError("changed_since", "This is no longer what the plan says. Nothing was changed; make a new plan.");
        if (!now.changes.length) throw new RoleGrantError("nothing_to_do", "The plan changes nothing.");
        this._logger.info(`${action} role ${role.name} for ${now.changes.length} ${kind}(s)`);

        const before = action === "revoke" ? await this._links(kind, role.sysId, now.changes.map(owner => owner.sysId)) : [], refused = new Map<string, string>();
        for (const owner of now.changes) {
            try {
                if (kind === "role") {
                    const writer = new MetadataFormWriter(this._instance), into = { ...target, scope: target.scope ?? "global" as const };
                    if (action === "grant") await writer.insert(link.table, { ...into, fields: { role: owner.sysId, contains: role.sysId } });
                    else for (const row of before.filter(entry => entry["owner"] === owner.sysId)) await writer.delete(link.table, row["sys_id"], { ...into, confirm: { table: link.table, sysId: row["sys_id"] } });
                } else if (action === "grant") {
                    await this._table.post(link.table, {}, { [link.owner]: owner.sysId, [link.role]: role.sysId }, true);
                } else {
                    for (const row of before.filter(entry => entry["owner"] === owner.sysId && entry["direct"] === "true")) await this._table.delete(link.table, row["sys_id"], true);
                }
            } catch (error) {
                // The same refusal would meet every other one.
                if (isPolicyRefusal(error)) throw error;
                refused.set(owner.sysId, error instanceof Error ? error.message : "it failed");
            }
        }
        // The instance answers with success also when it did nothing, so only the rows count.
        const after = new Set((await this._links(kind, role.sysId, now.changes.map(owner => owner.sysId))).filter(row => row["direct"] === "true").map(row => row["owner"]));
        const done = (owner: RoleRecipient): boolean => after.has(owner.sysId) === (action === "grant");
        return {
            plan: now, changed: now.changes.filter(done),
            failed: now.changes.filter(owner => !done(owner)).map(owner => ({ ...owner, reason: refused.get(owner.sysId) ?? "the instance accepted it, but it is not there" }))
        };
    }

    /** Unlock a user and reset the count of failed sign-ins. A forced password change stays. */
    public async unlockUser(user: string): Promise<UnlockResult> {
        const { sysId, name, extra } = await this._one("sys_user", "user_name", user, "locked_out");
        if (extra !== "true" && extra !== "false") throw new Error("Whether the user is locked out cannot be read.");
        if (extra === "false") return { user: { sysId, name }, unlocked: false };
        await this._table.patch("sys_user", sysId, { locked_out: "false", failed_attempts: "0" }, true);
        const [row] = await this._reader.rows("sys_user", `sys_id=${sysId}`, "sys_id,locked_out", { limit: 1 });
        if (row?.["locked_out"] !== "false") throw new RoleGrantError("not_applied", `The instance accepted the change, but ${name} is still locked out.`);
        return { user: { sysId, name }, unlocked: true };
    }

    /** The links between a role and owners, as `{ sys_id, owner, direct }`. */
    private async _links(kind: RoleRecipientKind, role: string, owners: string[]): Promise<Array<Record<string, string>>> {
        const link = LINKS[kind], inherited = kind === "user" ? "inherited" : kind === "group" ? "granted_by" : "";
        const rows = await this._reader.rows(link.table, `${link.role}=${role}^${link.owner}IN${owners.join(",")}`, ["sys_id", link.owner, link.role, inherited].filter(Boolean).join(","), { limit: MAX_ROWS });
        if (rows.length >= MAX_ROWS || rows.some(row => row[link.role] !== role || !owners.includes(row[link.owner]) || (kind === "user" && !["true", "false"].includes(row["inherited"])))) {
            throw new Error("The instance gave no usable answer about who has the role.");
        }
        // A child group has a row of its own for a role of its parent, which names the parent. Others hold a placeholder text.
        return rows.map(row => ({ sys_id: row["sys_id"], owner: row[link.owner], direct: String(kind === "user" ? row["inherited"] === "false" : kind === "group" ? !SYS_ID.test(row["granted_by"] ?? "") : true) }));
    }

    /** Active users in the groups and their child groups, or holding the roles; null when that is not certain. */
    private async _reach(kind: "group" | "role", owners: string[]): Promise<number | null> {
        if (!owners.length) return 0;
        let query = `roleIN${owners.join(",")}^state=active`;
        if (kind === "group") {
            const groups = new Set(owners);
            for (let level = owners; level.length;) {
                const children = await this._reader.rows("sys_user_group", `parentIN${level.join(",")}`, "sys_id", { limit: MAX_ROWS });
                level = children.map(row => row["sys_id"]).filter(id => !groups.has(id));
                level.forEach(id => groups.add(id));
                if (children.length >= MAX_ROWS || groups.size > MAX_RECIPIENTS) return null;
            }
            query = `groupIN${[...groups].join(",")}`;
        }
        const rows = await this._reader.rows(kind === "group" ? "sys_user_grmember" : "sys_user_has_role", `${query}^user.active=true^ORDERBYsys_id`, "sys_id,user", { limit: 5001, noCount: true });
        return rows.length > 5000 ? null : new Set(rows.map(row => row["user"])).size;
    }

    private async _one(table: string, field: string, value: string, extra?: string): Promise<RoleRecipient & { extra: string }> {
        const byId = SYS_ID.test(value ?? "");
        if (typeof value !== "string" || !value.trim() || (!byId && exactMatchQueryProblem(value))) throw new Error(`"${value}" is not usable as a name or sys_id`);
        const rows = await this._reader.rows(table, `${byId ? "sys_id" : field}=${value}`, ["sys_id", field, extra].filter(Boolean).join(","), { limit: 2 });
        if (!rows.length) throw new RoleGrantError("not_found", `There is no ${table} "${value}", or you may not read it.`);
        if (rows.length > 1) throw new Error(`More than one ${table} is named "${value}"; use the sys_id.`);
        return { sysId: rows[0]["sys_id"], name: rows[0][field] ?? "", extra: extra ? rows[0][extra] ?? "" : "" };
    }
}
