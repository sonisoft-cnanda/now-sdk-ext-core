import { ImpersonationError, endImpersonation } from "../../auth/SessionImpersonation";
import type { ImpersonatedUser } from "../../auth/SessionImpersonation";
import { SessionManager } from "../../comm/http/SessionManager";
import { checkRequirement } from "../../policy/Policy";
import { policyRefusal } from "../../policy/PolicyRefusal";
import { Logger } from "../../util/Logger";
import { exactMatchQueryProblem } from "../flow/authoring/FlowAuthoringModels";
import { SYS_ID, TableReader } from "../internal/TableReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/**
 * Reads as another user, as Impersonate User does, on sessions of their own: the caller's session is never switched.
 * **Read-only**: every request that could change something, or run a script, is refused before it is sent. Needs the admin
 * or impersonator role. The instance logs the impersonation.
 */
export class UserImpersonation {
    private readonly _logger: Logger = new Logger("UserImpersonation");

    /** @param _instance The instance; its own user must be allowed to impersonate. */
    public constructor(private readonly _instance: ServiceNowInstance) {}

    /**
     * Run a function with an instance object that reads as the user. All its sessions are ended before this returns, also
     * when the function fails, and the object can then no longer be used.
     *
     * @param user A sys_id or an exact user name
     * @throws a policy refusal without `write`, which switching a user counts as; ImpersonationError; `not_ended` when a session could not be proven to have ended
     */
    public async withImpersonation<T>(user: string, run: (as: ServiceNowInstance, user: ImpersonatedUser) => Promise<T>): Promise<T> {
        // It logs in and switches a session without the request layer, so the policy is asked here.
        const decision = checkRequirement({ verbs: ["write"], target: "instance" });
        if (!decision.allowed) throw policyRefusal(decision);
        const target = await this._resolve(user);
        const as = this._instance.impersonating(target.sysId);
        this._logger.info(`Impersonating ${target.userName}`);
        let result: T;
        try {
            // Log in first: a refused impersonation must not look like an answer about the user.
            await SessionManager.getInstance().getAuthenticatedRequest(as);
            result = await run(as, target);
        } catch (error) {
            await this._end(as).catch((failure: unknown) => { this._logger.error("The impersonated session could not be proven to have ended", failure); });
            throw error;
        }
        await this._end(as);
        return result;
    }

    private async _end(as: ServiceNowInstance): Promise<void> {
        try {
            await endImpersonation(as);
        } finally {
            SessionManager.getInstance().clearInstance(as);
        }
    }

    private async _resolve(user: string): Promise<ImpersonatedUser> {
        if (typeof user !== "string" || !user.trim() || (!SYS_ID.test(user) && exactMatchQueryProblem(user))) throw new ImpersonationError("invalid_user");
        const reader = new TableReader(this._instance);
        const [rows, [self]] = [
            await reader.rows("sys_user", `${SYS_ID.test(user) ? "sys_id" : "user_name"}=${user}`, "sys_id,user_name", { limit: 2 }), await reader.rows("sys_user", "sys_id=javascript:gs.getUserID()", "sys_id", { limit: 1 })
        ];
        const [row] = rows;
        if (rows.length !== 1 || !row["user_name"] || (row["sys_id"] !== user && row["user_name"].toLowerCase() !== user.toLowerCase())) throw new ImpersonationError("user_not_found", user);
        if (row["sys_id"] === self?.["sys_id"]) throw new ImpersonationError("invalid_user", row["user_name"]);
        return { sysId: row["sys_id"], userName: row["user_name"] };
    }
}
