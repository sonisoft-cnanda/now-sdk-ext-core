import { createHash } from "node:crypto";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { Logger } from "../../util/Logger";
import { exactMatchQueryProblem } from "../flow/authoring/FlowAuthoringModels";
import { CicdClient, CicdError } from "../internal/CicdClient";
import type { CicdOutcome } from "../internal/CicdClient";
import { SYS_ID, TableReader } from "../internal/TableReader";
import { MarkerScriptRunner } from "../script/internal/MarkerScriptRunner";
import type { ServiceNowInstance } from "../ServiceNowInstance";
import { XMLRecordManager } from "../xml/XMLRecordManager";
import { UpdateSetPromotionError } from "./RetrievedUpdateSetModels";
import type {
    LoadUpdateSetResult, PreviewProblem, PreviewProblems, PreviewResult, ProblemDecision, ProblemDecisionPlan, ProblemDecisionResult, PromotionErrorReason, PromotionOptions,
    RetrievedContents, RetrievedUpdate, RetrievedUpdateSet, UpdateSetSource
} from "./RetrievedUpdateSetModels";
import { UpdateSetXmlError, inspectUpdateSetXml } from "./UpdateSetXml";
import type { UpdateSetXmlInspection } from "./UpdateSetXml";

const SETS = "sys_remote_update_set";
const PROBLEMS = "sys_update_preview_problem";
const SET_FIELDS = "sys_id,name,state,remote_sys_id,update_set,application_name";
const API = "/api/sn_cicd/update_set";
const MARKER = "NEX_PREVIEW_DECISION:";
const MAX_PROBLEMS = 500;
const PAGE = 500;
const MAX_UPDATES = 2000;
const CHUNK = 50;

/** The form actions behind each decision, and what the records say after it. */
const DECISIONS: Readonly<Record<ProblemDecision, { action: string; statuses: readonly string[]; proposed: readonly string[]; effect: string }>> = {
    accept: {
        action: "Accept remote update", statuses: ["ignored"], proposed: ["commit"],
        effect: "The commit applies this update in spite of the problem, and overwrites what the instance has."
    },
    skip: {
        action: "Skip remote update", statuses: ["skipped", "skip_collision"], proposed: ["skip", "skip_collision"],
        effect: "The commit leaves this update out, and the instance keeps what it has."
    }
};

/**
 * Moves an update set onto this instance as an administrator does: retrieve it from a source or load its XML, preview it,
 * decide each preview problem, commit it. Every step is read back, nothing is retried, and no problem is ever decided
 * without being asked to. Retrieve, preview and commit use the platform's CICD API and need the
 * `sn_cicd.sys_ci_automation` role.
 */
export class RetrievedUpdateSetManager {
    private readonly _logger: Logger = new Logger("RetrievedUpdateSetManager");
    private readonly _reader: TableReader;
    private readonly _cicd: CicdClient;

    /** @param _instance The target: the instance the set is to be committed on. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
        this._cicd = new CicdClient(_instance);
    }

    /** Instances that this one can retrieve from. Reads only, and never their credentials. */
    public async listSources(): Promise<UpdateSetSource[]> {
        const rows = await this._reader.rows("sys_update_set_source", "ORDERBYname", "sys_id,name,url,type,active", { limit: 200 });
        return rows.map(row => ({
            sysId: row["sys_id"], name: row["name"] ?? "", url: (row["url"] ?? "").replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1"), type: row["type"] ?? "", active: row["active"] === "true"
        }));
    }

    /** Retrieved Update Sets, newest first. Reads only. */
    public async list(options: { state?: "loaded" | "previewed" | "committed"; limit?: number } = {}): Promise<RetrievedUpdateSet[]> {
        const { state, limit = 50 } = options;
        if (state !== undefined && !["loaded", "previewed", "committed"].includes(state)) throw new Error("state must be loaded, previewed or committed");
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("limit must be a whole number from 1 to 200");
        return (await this._reader.rows(SETS, `${state ? `state=${state}^` : ""}ORDERBYDESCsys_created_on`, SET_FIELDS, { limit })).map(toSet);
    }

    /**
     * One Retrieved Update Set.
     *
     * @param idOrName Its sys_id, or its exact name
     */
    public async get(idOrName: string): Promise<RetrievedUpdateSet> {
        const problem = SYS_ID.test(idOrName) ? undefined : exactMatchQueryProblem(idOrName);
        if (problem) throw new Error(`The name is not usable: ${problem}`);
        const rows = await this._reader.rows(SETS, `${SYS_ID.test(idOrName) ? "sys_id" : "name"}=${idOrName}`, SET_FIELDS, { limit: 2 });
        if (!rows.length) throw new UpdateSetPromotionError("not_found", `There is no Retrieved Update Set "${idOrName}" on this instance, or you may not read it.`);
        if (rows.length > 1) throw new UpdateSetPromotionError("ambiguous", `More than one Retrieved Update Set is named "${idOrName}"; use the sys_id.`);
        return toSet(rows[0]);
    }

    /**
     * Retrieve a complete update set from a source instance, once.
     *
     * @param updateSetSysId The set's sys_id on the source
     * @param source The source's sys_id or exact name, from {@link listSources}
     */
    public async retrieve(updateSetSysId: string, source: string, options: PromotionOptions = {}): Promise<RetrievedUpdateSet> {
        if (!SYS_ID.test(updateSetSysId)) throw new Error("The update set must be given by its sys_id on the source instance");
        const matches = (await this.listSources()).filter(entry => entry.sysId === source || entry.name === source);
        if (!matches.length) throw new UpdateSetPromotionError("not_found", `This instance has no update set source "${source}", or you may not read it. Nothing was started.`);
        if (matches.length > 1) throw new UpdateSetPromotionError("ambiguous", `More than one update set source is named "${source}"; use the sys_id. Nothing was started.`);
        if (!matches[0].active) throw new UpdateSetPromotionError("source_inactive", `The update set source "${matches[0].name}" is not active. Nothing was started.`);
        const outcome = await this._run("retrieve", `${API}/retrieve`, { update_set_id: updateSetSysId, update_source_id: matches[0].sysId, cleanup_retrieved: "false", auto_preview: "false" }, {}, options);
        if (!outcome.successful) throw new UpdateSetPromotionError("failed", `The retrieval failed: ${outcome.message || "no reason given"}.`, { progressId: outcome.progressId ?? undefined });
        const rows = await this._readBack("retrieval", outcome, undefined, () => this._reader.rows(SETS, `remote_sys_id=${updateSetSysId}^ORDERBYDESCsys_created_on`, SET_FIELDS, { limit: 2 }));
        if (!rows.length) throw new UpdateSetPromotionError("outcome_unknown", "The retrieval ended but the set is not there. Look at Retrieved Update Sets before trying again.", { progressId: outcome.progressId ?? undefined });
        if (rows.length > 1) throw new UpdateSetPromotionError("ambiguous", "The retrieval ended, and the set is there more than once; continue with the sys_id of one.");
        return toSet(rows[0]);
    }

    /**
     * Load an update set from its XML export, once. The file is checked before anything is sent, and every update is read
     * back. A set that is there already is reported, not loaded again. Needs `write`.
     *
     * @throws UpdateSetPromotionError
     */
    public async loadFromXml(xml: string): Promise<LoadUpdateSetResult> {
        let inspection: UpdateSetXmlInspection;
        try {
            inspection = inspectUpdateSetXml(xml);
        } catch (error) {
            if (!(error instanceof UpdateSetXmlError)) throw error;
            throw new UpdateSetPromotionError(error.batch ? "batch_not_supported" : "invalid_xml", `${error.message} Nothing was sent.`, { cause: error });
        }
        const { sysId, name } = inspection;
        const existing = await this._existing(inspection);
        if (existing) return { set: existing, inspection, alreadyLoaded: true, recoveredAfterError: false, membersVerified: !(await this._memberProblem(inspection)) };
        for (let i = 0; i < inspection.members.length; i += CHUNK) {
            const ids = inspection.members.slice(i, i + CHUNK).map(member => member.sysId);
            const [taken] = await this._reader.rows("sys_update_xml", `sys_idIN${ids.join(",")}`, "sys_id,name", { limit: 1 });
            // The upload would move it here from the set it is in.
            if (taken) throw new UpdateSetPromotionError("update_exists", `Update ${taken["name"]} (${taken["sys_id"]}) is on this instance already, in another set. Nothing was sent.`);
        }

        this._logger.info(`Loading update set ${sysId} with ${inspection.members.length} updates`);
        let failure: unknown;
        try {
            await new XMLRecordManager(this._instance).importRecords({ xmlContent: xml, targetTable: SETS });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            // The upload can be applied and its answer lost, so the instance is asked either way.
            failure = error;
        }
        const set = await this._readBack("upload", undefined, sysId, () => this._existing(inspection));
        if (!set) {
            throw new UpdateSetPromotionError("load_failed", `The update set "${name}" is not on the instance after the upload${failure instanceof Error ? ` (${failure.message.slice(0, 200)})` : ""}.`, { setSysId: sysId, cause: failure });
        }
        const problem = await this._readBack("upload", undefined, sysId, () => this._memberProblem(inspection));
        if (problem || set.state !== "loaded") {
            throw new UpdateSetPromotionError("load_mismatch", `The update set "${name}" was loaded, but it is not what the file holds: ${problem ?? `its state is ${set.state}`}. Look at it before going on.`, { setSysId: sysId, cause: failure });
        }
        return { set, inspection, alreadyLoaded: false, recoveredAfterError: failure !== undefined, membersVerified: true };
    }

    /**
     * Preview a set, once, and read its problems. Previewing again discards every decision that was made.
     *
     * @throws UpdateSetPromotionError; a preview that found problems is a result, not an error
     */
    public async preview(sysId: string, options: PromotionOptions = {}): Promise<PreviewResult> {
        const before = await this._inState(sysId, ["loaded", "previewed"]);
        const known = new Set(before.state === "previewed" ? (await this.listProblems(sysId)).problems.map(problem => problem.sysId) : []);
        const outcome = await this._run("preview", `${API}/preview/${sysId}`, null, {}, options, sysId);
        const [set, found] = await this._readBack("preview", outcome, sysId, async () => [await this.get(sysId), await this.listProblems(sysId)] as const);
        // A preview that finds problems ends as failed, just like one that did not run.
        const ran = outcome.successful || outcome.body["has_preview_problem"] === "true" || outcome.body["has_preview_problem"] === true || found.problems.some(problem => !known.has(problem.sysId));
        if (!ran) throw new UpdateSetPromotionError("failed", `The preview failed: ${outcome.message || "no reason given"}. The set is in state ${set.state}.`, { setSysId: sysId, progressId: outcome.progressId ?? undefined });
        if (set.state !== "previewed") throw new UpdateSetPromotionError("outcome_unknown", `The preview ended but the set is in state ${set.state}. Look at it before trying again.`, { setSysId: sysId, progressId: outcome.progressId ?? undefined });
        return { set, ...found, clean: !found.undecided && !found.truncated };
    }

    /** What a set holds, and what a commit would do with it. Reads only. */
    public async contents(sysId: string): Promise<RetrievedContents> {
        this._checkIds(sysId);
        const set = await this.get(sysId);
        const rows = await this._pages("sys_update_xml", `remote_update_set=${sysId}^ORDERBYtype^ORDERBYsys_id`, "sys_id,name,type,target_name,action");
        const proposed = new Map((await this._pages("sys_update_preview_xml", `remote_update.remote_update_set=${sysId}^ORDERBYsys_id`, "sys_id,remote_update,proposed_action")).map(row => [row["remote_update"], row["proposed_action"] ?? ""]));
        const updates = rows.slice(0, MAX_UPDATES).map((row): RetrievedUpdate => ({
            sysId: row["sys_id"], name: row["name"] ?? "", type: row["type"] ?? "", targetName: row["target_name"] ?? "", action: row["action"] ?? "", proposedAction: proposed.get(row["sys_id"]) || null
        }));
        const summary = new Map<string, RetrievedContents["summary"][number]>(), applied = updates.filter(update => !update.proposedAction?.startsWith("skip"));
        for (const { type, action } of applied) {
            const entry = summary.get(`${type} ${action}`) ?? { type, action, count: 0 };
            entry.count++;
            summary.set(`${type} ${action}`, entry);
        }
        return {
            set, updates, summary: [...summary.values()].sort((a, b) => b.count - a.count || a.type.localeCompare(b.type) || a.action.localeCompare(b.action)), skipped: updates.length - applied.length, truncated: rows.length > MAX_UPDATES
        };
    }

    /** The preview problems of a set, up to 500. Reads only. */
    public async listProblems(sysId: string): Promise<PreviewProblems> {
        this._checkIds(sysId);
        const rows = await this._reader.pairs(PROBLEMS, `remote_update_set=${sysId}^ORDERBYsys_created_on^ORDERBYsys_id`, "sys_id,type,description,status,remote_update,missing_item,missing_item_table", { limit: MAX_PROBLEMS + 1 });
        const problems = rows.slice(0, MAX_PROBLEMS).map((row): PreviewProblem => {
            const value = (field: string): string => row[field]?.value ?? "";
            return {
                sysId: value("sys_id"), type: value("type"), description: value("description"), status: value("status"), decided: value("status") !== "",
                update: value("remote_update") ? { sysId: value("remote_update"), name: row["remote_update"].display_value ?? "" } : null,
                missing: value("missing_item") ? { table: value("missing_item_table"), sysId: value("missing_item") } : null
            };
        });
        return { problems, undecided: problems.filter(problem => !problem.decided).length, truncated: rows.length > MAX_PROBLEMS };
    }

    /**
     * What accepting or skipping one problem would do. Reads only.
     *
     * @throws UpdateSetPromotionError, for example `not_decidable` when the platform does not offer that decision
     */
    public async planDecision(setSysId: string, problemSysId: string, decision: ProblemDecision): Promise<ProblemDecisionPlan> {
        this._checkIds(setSysId, problemSysId);
        if (!Object.hasOwn(DECISIONS, decision)) throw new Error("decision must be accept or skip");
        const { plan } = await this._planned(setSysId, problemSysId, decision);
        return plan;
    }

    /**
     * Decide one problem as planned, by running the instance's own form action with its own condition, once. The result is
     * taken from the records, never from what the script says. Needs `execute` and `write`.
     *
     * @param plan From {@link planDecision}
     */
    public async applyDecision(plan: ProblemDecisionPlan, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ProblemDecisionResult> {
        const { decision } = plan, set = plan.set.sysId, id = plan.problem.sysId;
        this._checkIds(set, id);
        if (!Object.hasOwn(DECISIONS, decision)) throw new Error("decision must be accept or skip");
        // Read again: the script to run always comes from the instance, never from the plan.
        const { plan: now, script, condition } = await this._planned(set, id, decision);
        if (now.alreadyDecided) return this._decided(now);
        if (!now.action || JSON.stringify([now.action, now.problem]) !== JSON.stringify([plan.action, plan.problem])) {
            throw new UpdateSetPromotionError("changed_since_plan", "The problem or its action changed since the plan. Nothing was changed; plan again.", { setSysId: set });
        }
        const run = `var nexOut = { ran: false };
function nexOffered(current) { return (${condition.trim().replace(/;+$/, "") || "true"}
); }
function nexDecide(current, action) {
${script.replace(/\r\n?/g, "\n")}
}
(function () {
  var problem = new GlideRecord('sys_update_preview_problem');
  if (!problem.get(${MarkerScriptRunner.literal(id)}) || problem.getValue('remote_update_set') != ${MarkerScriptRunner.literal(set)}) nexOut.refusal = 'the problem is gone';
  else if (problem.getValue('status')) nexOut.refusal = 'the problem was decided meanwhile';
  else if (!nexOffered(problem)) nexOut.refusal = 'the platform does not offer this decision now';
  else {
    nexOut.ran = true;
    try { nexDecide(problem, null); } catch (e) { nexOut.error = String(e && e.message ? e.message : e); }
  }
})();
gs.print(${MarkerScriptRunner.literal(MARKER)} + JSON.stringify(nexOut));`;
        this._logger.info(`Deciding preview problem ${id}: ${decision}`);
        let answer: { ran?: boolean; refusal?: string; error?: string } | undefined, failure: unknown;
        try {
            const result = await new MarkerScriptRunner(this._instance).run<{ ran?: boolean; refusal?: string; error?: string }>({
                script: run, marker: MARKER, declaredVerbs: ["write"], timeoutMs: options.timeoutMs ?? 60_000, signal: options.signal
            });
            answer = result.status === "ok" ? result.envelope : undefined;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            failure = error;
        }
        if (answer?.refusal) throw new UpdateSetPromotionError("not_decidable", `Nothing was changed: ${answer.refusal}.`, { setSysId: set });
        const after = await this._readBack("decision", undefined, set, () => this._planned(set, id, decision, true));
        if (after.plan.alreadyDecided) return this._decided(after.plan);
        if (answer) throw new UpdateSetPromotionError("not_recorded", `The platform's action ran, but the problem is not decided${answer.error ? ` (${answer.error})` : ""}. Its status is "${after.plan.problem.status}".`, { setSysId: set });
        throw new UpdateSetPromotionError("outcome_unknown", "The action was sent, but the problem is not decided so far. Look at it before trying again.", { setSysId: set, cause: failure });
    }

    /**
     * Commit one previewed set whose problems are all decided, once. It applies whatever the set holds, scripts included.
     *
     * @throws UpdateSetPromotionError
     */
    public async commit(sysId: string, options: PromotionOptions = {}): Promise<RetrievedUpdateSet> {
        await this._committable(sysId);
        const outcome = await this._run("commit", `${API}/commit/${sysId}`, null, {}, options, sysId);
        return (await this._committed([sysId], outcome))[0];
    }

    /** Commit several previewed sets in this order, in one operation. All must be ready before anything is sent. */
    public async commitOrdered(sysIds: string[], options: PromotionOptions = {}): Promise<RetrievedUpdateSet[]> {
        if (!Array.isArray(sysIds) || sysIds.length < 2 || sysIds.length > 50 || new Set(sysIds).size !== sysIds.length) throw new Error("Give 2 to 50 different sets");
        for (const sysId of sysIds) await this._committable(sysId);
        const outcome = await this._run("commit", `${API}/commitMultiple`, { remote_update_set_ids: sysIds.join(",") }, { force_commit: false }, options);
        return this._committed(sysIds, outcome);
    }

    private async _committable(sysId: string): Promise<void> {
        const set = await this._inState(sysId, ["previewed"]);
        const { undecided, truncated } = await this.listProblems(sysId);
        if (undecided || truncated) {
            throw new UpdateSetPromotionError("undecided_problems", `"${set.name}" has ${truncated ? "more preview problems than can be checked" : `${undecided} undecided preview problem(s)`}. Nothing was committed.`, { setSysId: sysId });
        }
    }

    private async _committed(sysIds: string[], outcome: CicdOutcome): Promise<RetrievedUpdateSet[]> {
        const sets: RetrievedUpdateSet[] = [], progressId = outcome.progressId ?? undefined;
        for (const sysId of sysIds) sets.push(await this._readBack("commit", outcome, sysId, () => this.get(sysId)));
        const open = sets.filter(set => set.state !== "committed");
        if (!open.length) return sets;
        const states = open.map(set => `"${set.name}" is ${set.state}`).join(", ");
        // Also when it failed: a commit that fails half way has applied what came before.
        throw new UpdateSetPromotionError("outcome_unknown", `The commit ${outcome.successful ? "ended" : `failed (${outcome.message || "no reason given"})`}, and ${states}. ` +
            "Some updates may have been applied. Look at the set and its commit log before trying again.", { setSysId: open[0].sysId, progressId });
    }

    private async _inState(sysId: string, states: string[]): Promise<RetrievedUpdateSet> {
        this._checkIds(sysId);
        const set = await this.get(sysId);
        if (!states.includes(set.state)) throw new UpdateSetPromotionError("wrong_state", `"${set.name}" is in state ${set.state || "none"}; it must be ${states.join(" or ")}. Nothing was started.`, { setSysId: sysId });
        return set;
    }

    /** Start and follow one operation, with its failures as errors of this class. */
    private async _run(what: string, path: string, query: Record<string, string> | null, json: object, options: PromotionOptions, setSysId?: string): Promise<CicdOutcome> {
        this._logger.info(`Starting update set ${what}`);
        try {
            return await this._cicd.run(path, query, json, options);
        } catch (error) {
            if (!(error instanceof CicdError)) throw error;
            const reason: PromotionErrorReason = error.problem === "unknown" ? "outcome_unknown" : error.problem;
            throw new UpdateSetPromotionError(reason, `${error.message} ${reason === "outcome_unknown" ? `Look at the set before you ${what} again.` : "Nothing was started."}`, { setSysId, progressId: error.progressId, cause: error });
        }
    }

    /** Read after something was sent: a failure here never means that nothing happened. */
    private async _readBack<T>(what: string, outcome: CicdOutcome | undefined, setSysId: string | undefined, read: () => Promise<T>): Promise<T> {
        try {
            return await read();
        } catch (error) {
            if (error instanceof UpdateSetPromotionError && error.reason === "identity_conflict") throw error;
            throw new UpdateSetPromotionError("outcome_unknown", `The ${what} was sent, but its result could not be read back. Look at the set before trying again.`, { setSysId, progressId: outcome?.progressId ?? undefined, cause: error });
        }
    }

    private async _existing(inspection: UpdateSetXmlInspection): Promise<RetrievedUpdateSet | undefined> {
        const rows = await this._reader.rows(SETS, `sys_id=${inspection.sysId}^ORremote_sys_id=${inspection.remoteSysId}`, SET_FIELDS, { limit: 2 });
        if (!rows.length) return undefined;
        const set = toSet(rows[0]);
        if (rows.length > 1 || set.sysId !== inspection.sysId || set.name !== inspection.name) {
            throw new UpdateSetPromotionError("identity_conflict", `This instance already has the set as "${set.name}" (${set.sysId}, ${set.state})${rows.length > 1 ? " and once more" : ""}, which is not the one in the file. It was not overwritten.`, { setSysId: set.sysId });
        }
        return set;
    }

    /** What is different between the updates of the file and those on the instance, or undefined. */
    private async _memberProblem(inspection: UpdateSetXmlInspection): Promise<string | undefined> {
        const rows: Array<Record<string, string>> = [];
        for (;;) {
            const page = await this._reader.rows("sys_update_xml", `remote_update_set=${inspection.sysId}^ORDERBYsys_id`, "sys_id,name,action", { limit: PAGE, offset: rows.length, noCount: true });
            rows.push(...page);
            if (page.length < PAGE || rows.length > inspection.members.length) break;
        }
        if (rows.length !== inspection.members.length) return `${rows.length} updates instead of ${inspection.members.length}`;
        const byId = new Map(rows.map(row => [row["sys_id"], row]));
        const wrong = inspection.members.find(member => byId.get(member.sysId)?.["name"] !== member.name || byId.get(member.sysId)?.["action"] !== member.action);
        return wrong && `update ${wrong.name} is missing or different`;
    }

    /** Up to one more than {@link MAX_UPDATES} rows. */
    private async _pages(table: string, query: string, fields: string): Promise<Array<Record<string, string>>> {
        const rows: Array<Record<string, string>> = [];
        for (;;) {
            const page = await this._reader.rows(table, query, fields, { limit: Math.min(PAGE, MAX_UPDATES + 1 - rows.length), offset: rows.length, noCount: true });
            rows.push(...page);
            if (page.length < PAGE || rows.length > MAX_UPDATES) return rows;
        }
    }

    private async _planned(setSysId: string, problemSysId: string, decision: ProblemDecision, readBack = false): Promise<{ plan: ProblemDecisionPlan; script: string; condition: string }> {
        const { action: name, statuses, proposed, effect } = DECISIONS[decision];
        const set = await this._inState(setSysId, ["previewed"]);
        const { problems } = await this.listProblems(setSysId);
        const problem = problems.find(entry => entry.sysId === problemSysId);
        if (!problem) throw new UpdateSetPromotionError("not_found", "The set has no such preview problem. Nothing was changed.", { setSysId });
        const { update } = problem;
        if (!update) throw new UpdateSetPromotionError("not_decidable", "The problem is about the whole set, not one update; decide it in ServiceNow.", { setSysId });
        const plan: ProblemDecisionPlan = { set, problem, decision, effect, alreadyDecided: false, sameUpdate: problems.filter(entry => entry.sysId !== problemSysId && entry.update?.sysId === update.sysId), action: null };
        const actions = await this._proposed(update.sysId);
        const agrees = actions.length > 0 && actions.every(action => proposed.includes(action));
        if (problem.decided) {
            if (statuses.includes(problem.status) && agrees) return { plan: { ...plan, alreadyDecided: true }, script: "", condition: "" };
            throw new UpdateSetPromotionError("decided_otherwise", `The problem has the status "${problem.status}", and a commit would ${actions.join(" and ") || "do nothing with"} the update. Preview the set again to decide anew.`, { setSysId });
        }
        if (readBack) return { plan, script: "", condition: "" };
        // A commit acts on the update, not on the problem.
        if (decision === "accept" && !agrees) throw new UpdateSetPromotionError("not_decidable", "Another problem of the same update was skipped, so accepting this one would not bring the update in. Nothing was changed.", { setSysId });
        const [row] = await this._reader.rows(PROBLEMS, `sys_id=${problemSysId}`, "sys_id,available_actions", { limit: 1 });
        const offered = (row?.["available_actions"] ?? "").split(",").filter(id => SYS_ID.test(id));
        const found = offered.length
            ? await this._reader.rows("sys_ui_action", `sys_idIN${offered.join(",")}^table=${PROBLEMS}^active=true^name=${name}`, "sys_id,name,script,condition", { limit: 2 })
            : [];
        if (found.length !== 1 || !found[0]["script"]?.trim()) throw new UpdateSetPromotionError("not_decidable", `The platform does not offer "${name}" for this problem. Nothing was changed.`, { setSysId });
        const [{ sys_id: sysId, script, condition = "" }] = found;
        return { plan: { ...plan, action: { sysId, name, sha256: createHash("sha256").update(JSON.stringify([condition, script])).digest("hex") } }, script, condition };
    }

    private async _decided(plan: ProblemDecisionPlan): Promise<ProblemDecisionResult> {
        const [actions, found] = await this._readBack("decision", undefined, plan.set.sysId, async () => [await this._proposed(plan.problem.update?.sysId ?? ""), await this.listProblems(plan.set.sysId)] as const);
        return { problem: plan.problem, decision: plan.decision, proposedAction: actions[0] ?? "", ...found };
    }

    /** What a commit would do with an update now. */
    private async _proposed(updateSysId: string): Promise<string[]> {
        return (await this._reader.rows("sys_update_preview_xml", `remote_update=${updateSysId}`, "proposed_action", { limit: 100 })).map(row => row["proposed_action"] ?? "");
    }

    private _checkIds(...ids: string[]): void {
        if (!ids.every(id => SYS_ID.test(id))) throw new Error("sys_ids must be 32 lowercase hexadecimal characters. Nothing was sent.");
    }
}

function toSet(row: Record<string, string>): RetrievedUpdateSet {
    return { sysId: row["sys_id"], name: row["name"] ?? "", state: row["state"] ?? "", remoteSysId: row["remote_sys_id"] ?? "", localUpdateSet: row["update_set"] || null, application: row["application_name"] ?? "" };
}
