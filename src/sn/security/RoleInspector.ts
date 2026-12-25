import { SessionManager } from "../../comm/http/SessionManager";
import { exactMatchQueryProblem } from "../flow/authoring/FlowAuthoringModels";
import { SYS_ID, TableReader, checkedLimit } from "../internal/TableReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** How a user comes by a role. */
export interface RolePath {
    /** The group that grants it; null for a role given to the user directly. */
    group: string | null;
    /** From the role that was granted to the role in question: `["itil", "sn_incident_write"]`. */
    roles: string[];
}

/** One role of a user. */
export interface UserRole {
    role: string;
    /** Given to the user, not through a group or another role. */
    direct: boolean;
    /** Every way the user comes by it, shortest first. */
    paths: RolePath[];
}

/** Result of {@link RoleInspector.rolesOf}. */
export interface UserRolesResult {
    user: { sysId: string; userName: string };
    /** By name. */
    roles: UserRole[];
}

/** One user who holds a role. */
export interface RoleHolder {
    sysId: string;
    userName: string;
    name: string;
    /** Null when the user cannot be read. */
    active: boolean | null;
    /** It was given to the user directly. */
    direct: boolean;
    /** The user has it through a group or another role, also or only. {@link RoleInspector.rolesOf} says through which. */
    inherited: boolean;
}

/** Result of {@link RoleInspector.holdersOf}. */
export interface RoleHoldersResult {
    role: { sysId: string; name: string };
    /** By user name. */
    holders: RoleHolder[];
    /** How many users hold it; null when there are too many to read. */
    total: number | null;
    hasMore: boolean;
}

/** Something about a user's account that bears on signing in. */
export interface SignInFinding {
    /** `blocks`: no sign-in at all. `limits`: some kinds of sign-in. `information`: none. */
    effect: "blocks" | "limits" | "information";
    fact: "inactive" | "locked_out" | "password_reset_required" | "web_services_only" | "integration_user" | "failed_attempts" | "never_signed_in";
    text: string;
}

/** Result of {@link RoleInspector.signInState}. */
export interface SignInState {
    user: { sysId: string; userName: string; name: string };
    verdict: "not_blocked" | "limited" | "blocked";
    findings: SignInFinding[];
    /** UTC; empty when the user never signed in. */
    lastSignIn: string;
    /** Newest first, up to 10, as far as the event log goes back. */
    failedSignIns: Array<{ on: string; from: string }>;
}

const MAX_GRANTS = 5000;
const PATH = /^(?:\[(.+)\])?((?:\/[^/\]]+)+)$/;

/** Explains roles and sign-in: how a user comes by each role, who holds a role, and what stops a user from signing in. Reads only. */
export class RoleInspector {
    private readonly _reader: TableReader;

    /** @param _instance The instance to ask. Its own user needs the user_admin or admin role to see how a role was obtained. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
    }

    /**
     * Every role of a user and every way the user comes by it.
     *
     * @param user sys_id or exact user name
     * @param role Only this role
     */
    public async rolesOf(user: string, role?: string): Promise<UserRolesResult> {
        const found = await this._user(user, "sys_id,user_name");
        const wanted = role === undefined ? undefined : (await this._role(role)).name;
        const response = await SessionManager.getInstance().getRequest(this._instance).get<{ result?: { user_name?: unknown; from_role?: unknown; from_group?: unknown } }>({
            method: "GET", path: "/api/global/user_role_inheritance", query: { user_sysid: found["sys_id"] }, headers: { Accept: "application/json" }, body: null, sensitive: true, expectedStatuses: [403]
        }).catch((error: unknown) => {
            if (/\bstatus 403\b/.test(error instanceof Error ? error.message : "")) throw new Error("How a user comes by a role can only be seen with the user_admin or admin role.", { cause: error });
            throw error;
        });
        const result = response?.bodyObject?.result;
        // It answers an empty name, with no roles, about a user it does not find.
        if (result?.user_name !== found["user_name"] || !Array.isArray(result.from_role) || !Array.isArray(result.from_group)) throw new Error("The instance gave no usable answer about the user's roles.");
        const roles = new Map<string, UserRole>();
        for (const text of (result.from_role as unknown[]).concat(result.from_group as unknown[])) {
            if (text === "") continue;
            const path = typeof text === "string" ? toPath(text) : undefined;
            if (!path) throw new Error("The instance described a role in a way that is not understood.");
            const name = path.roles[path.roles.length - 1], entry = roles.get(name) ?? { role: name, direct: false, paths: [] };
            entry.paths.push(path);
            entry.direct ||= path.group === null && path.roles.length === 1;
            roles.set(name, entry);
        }
        for (const entry of roles.values()) entry.paths.sort((a, b) => a.roles.length - b.roles.length || Number(a.group !== null) - Number(b.group !== null) || (a.group ?? "").localeCompare(b.group ?? ""));
        return {
            user: { sysId: found["sys_id"], userName: found["user_name"] },
            roles: [...roles.values()].filter(entry => wanted === undefined || entry.role === wanted).sort((a, b) => a.role.localeCompare(b.role))
        };
    }

    /**
     * Who holds a role.
     *
     * @param role sys_id or exact name
     * @param options.directOnly Only users it was given to directly
     * @param options.limit 1 to 1000, default 100
     */
    public async holdersOf(role: string, options: { directOnly?: boolean; limit?: number } = {}): Promise<RoleHoldersResult> {
        const limit = checkedLimit(options.limit, 100, 1000), found = await this._role(role);
        const rows = await this._reader.rows("sys_user_has_role", `role=${found.sysId}^state=active${options.directOnly ? "^inherited=false" : ""}^ORDERBYuser.user_name^ORDERBYsys_id`,
            "sys_id,role,user,user.user_name,user.name,user.active,inherited", { limit: MAX_GRANTS + 1, noCount: true });
        if (rows.some(row => row["role"] !== found.sysId || (row["inherited"] !== "true" && row["inherited"] !== "false"))) throw new Error("The instance gave no usable answer about the holders of the role.");
        // A user has one row for the role given directly and one for all the ways it is inherited. The columns that should
        // name the group or role (granted_by, included_in_role) are not filled in, so they are not repeated here.
        const holders = new Map<string, RoleHolder>();
        for (const row of rows.slice(0, MAX_GRANTS)) {
            const holder = holders.get(row["user"]) ?? {
                sysId: row["user"] ?? "", userName: row["user.user_name"] ?? "", name: row["user.name"] ?? "", active: row["user.active"] === "true" ? true : row["user.active"] === "false" ? false : null, direct: false, inherited: false
            };
            if (row["inherited"] === "true") holder.inherited = true;
            else holder.direct = true;
            holders.set(row["user"], holder);
        }
        const complete = rows.length <= MAX_GRANTS;
        return { role: found, holders: [...holders.values()].slice(0, limit), total: complete ? holders.size : null, hasMore: !complete || holders.size > limit };
    }

    /** What stops a user from signing in, as far as the account itself says; not passwords, single sign-on or network rules. */
    public async signInState(user: string): Promise<SignInState> {
        const flags = ["active", "locked_out", "password_needs_reset", "web_service_access_only", "internal_integration_user"];
        const row = await this._user(user, ["sys_id,user_name,name,failed_attempts,last_login_time", ...flags].join(","));
        const missing = flags.find(flag => row[flag] !== "true" && row[flag] !== "false");
        // A flag that cannot be read is not the same as one that is not set.
        if (missing) throw new Error(`The field ${missing} of the user cannot be read, so nothing can be said about signing in.`);
        const on = (flag: string): boolean => row[flag] === "true", failed = Number(row["failed_attempts"] || 0);
        const findings: SignInFinding[] = [
            ...(on("active") ? [] : [{ effect: "blocks" as const, fact: "inactive" as const, text: "The user is not active." }]),
            ...(on("locked_out") ? [{ effect: "blocks" as const, fact: "locked_out" as const, text: `The user is locked out${failed ? ` after ${failed} failed sign-in(s)` : ""}.` }] : []),
            ...(on("password_needs_reset") ? [{ effect: "limits" as const, fact: "password_reset_required" as const, text: "The password has to be changed at the next sign-in in the UI. Until then, API calls with it are refused by default." }] : []),
            ...(on("web_service_access_only") ? [{ effect: "limits" as const, fact: "web_services_only" as const, text: "The user may call web services only, not sign in to the UI." }] : []),
            ...(on("internal_integration_user") ? [{ effect: "information" as const, fact: "integration_user" as const, text: "The user is marked as an internal integration user." }] : []),
            ...(failed && !on("locked_out") ? [{ effect: "information" as const, fact: "failed_attempts" as const, text: `${failed} failed sign-in(s) since the last good one.` }] : []),
            ...(row["last_login_time"] ? [] : [{ effect: "information" as const, fact: "never_signed_in" as const, text: "The user never signed in." }])
        ];
        const events = await this._reader.rows("sysevent", `name=login.failed^parm1=${row["user_name"]}^ORDERBYDESCsys_created_on`, "parm1,parm2,sys_created_on", { limit: 10, noCount: true });
        return {
            user: { sysId: row["sys_id"], userName: row["user_name"], name: row["name"] ?? "" }, findings, lastSignIn: row["last_login_time"] ?? "",
            verdict: findings.some(finding => finding.effect === "blocks") ? "blocked" : findings.some(finding => finding.effect === "limits") ? "limited" : "not_blocked",
            failedSignIns: events.filter(event => (event["parm1"] ?? "").toLowerCase() === row["user_name"].toLowerCase()).map(event => ({ on: event["sys_created_on"] ?? "", from: event["parm2"] ?? "" }))
        };
    }

    private async _user(user: string, fields: string): Promise<Record<string, string>> {
        const rows = await this._reader.rows("sys_user", this._exactly("user_name", user), fields, { limit: 2 });
        if (rows.length !== 1 || !rows[0]["user_name"]) throw new Error(`There is no single user "${user}", or you may not read it.`);
        if (exactMatchQueryProblem(rows[0]["user_name"])) throw new Error(`The user name of ${rows[0]["sys_id"]} is not usable in a query.`);
        return rows[0];
    }

    private async _role(role: string): Promise<{ sysId: string; name: string }> {
        const rows = await this._reader.rows("sys_user_role", this._exactly("name", role), "sys_id,name", { limit: 2 });
        if (rows.length !== 1 || !rows[0]["name"]) throw new Error(`There is no single role "${role}", or you may not read it.`);
        return { sysId: rows[0]["sys_id"], name: rows[0]["name"] };
    }

    private _exactly(field: string, value: string): string {
        if (typeof value !== "string" || !value.trim()) throw new Error("A name or sys_id is missing");
        if (SYS_ID.test(value)) return `sys_id=${value}`;
        const problem = exactMatchQueryProblem(value);
        if (problem) throw new Error(`"${value}" is not usable as a name: ${problem}`);
        return `${field}=${value}`;
    }
}

/** `/a/b`: role a, which contains b. `[Group]/a/b`: the same through a group, whose name may hold brackets and slashes. */
function toPath(text: string): RolePath | undefined {
    const [, group, chain] = PATH.exec(text) ?? [];
    return chain ? { group: group ?? null, roles: chain.slice(1).split("/") } : undefined;
}
