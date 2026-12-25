import { ImpersonationError } from "../../auth/SessionImpersonation";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { Logger } from "../../util/Logger";
import { exactMatchQueryProblem } from "../flow/authoring/FlowAuthoringModels";
import { SYS_ID, TABLE_NAME, TableReader, checkedLimit } from "../internal/TableReader";
import { MarkerScriptRunner } from "../script/internal/MarkerScriptRunner";
import type { ServiceNowInstance } from "../ServiceNowInstance";
import { AccessAnalyzerError } from "./AccessAnalyzerModels";
import type {
    AccessBlock, AccessDecision, AccessOperation, AccessReport, CheckAccessOptions, EvaluatedAcl, OperationAccess, QueryRule, ReadAsUser, SavedAnalysis, SavedResult
} from "./AccessAnalyzerModels";
import { UserImpersonation } from "./UserImpersonation";

const MARKER = "NEX_ACCESS:";
const REQUESTS = "sn_access_analyzer_request";
const ALL: readonly AccessOperation[] = ["create", "read", "write", "delete"];
const MAX_RULES = 50;
const NO_ANALYZER = "The instance has no Access Analyzer. It is a ServiceNow Store application (scope sn_access_analyzer, plugin com.snc.access_analyzer); without it nothing can be said about a user's access.";

interface RawAcl {
    id?: unknown;
    path?: unknown;
    type?: unknown;
    roles?: unknown;
    checks?: Record<string, unknown>;
}
interface RawOperation {
    status?: unknown;
    empty?: unknown;
    rules?: unknown;
    acls?: RawAcl[];
}
interface Evaluation {
    error?: unknown;
    message?: unknown;
    request?: unknown;
    ops?: Record<string, RawOperation>;
}
interface Envelope {
    missing?: "analyzer" | "table" | "record";
    tables?: unknown;
    user?: Evaluation;
    role?: Evaluation;
}

/**
 * Explains what a user may do with a table, a record or a field: the instance's own Access Analyzer evaluates every
 * access control, the before-query business rules that hide rows are named, and the record is really read as the user.
 * Changes nothing, unless the analysis is to be saved. Needs `execute`, and the admin role.
 */
export class AccessAnalyzer {
    private readonly _logger: Logger = new Logger("AccessAnalyzer");
    private readonly _reader: TableReader;

    /** @param _instance The instance to ask; its own user must be an administrator. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
    }

    /** @throws AccessAnalyzerError; a policy refusal when scripts may not run */
    public async checkAccess(options: CheckAccessOptions): Promise<AccessReport> {
        const { table, record, field, withRole, save = false } = options;
        if (!TABLE_NAME.test(table ?? "")) throw new Error("table must be a table name");
        if (record !== undefined && !SYS_ID.test(record)) throw new Error("record must be a 32-character lowercase sys_id");
        if (field !== undefined && (!TABLE_NAME.test(field) || !record)) throw new Error("field must be a field name, together with a record");
        const operations = options.operations ?? (field ? ["read", "write"] : record ? ["read", "write", "delete"] : [...ALL]);
        if (!operations.length || new Set(operations).size !== operations.length || !operations.every(operation => ALL.includes(operation))) throw new Error("operations must be create, read, write or delete, each once");
        if (record && operations.includes("create")) throw new Error("create is about a table; leave the record out");

        const user = await this._named("sys_user", "user_name", options.user, "user_not_found", "user");
        const role = withRole === undefined ? undefined : await this._named("sys_user_role", "name", withRole, "role_not_found", "role");
        const target = { targetResource: "record", targetName: table, targetRecord: record ?? "", ...(field ? { targetField: field } : {}), targetOperations: operations };
        const answer = await this._evaluate(table, record, [
            { key: "user", request: { entitySysId: user.sysId, entityType: "User", ...target, shouldPersistResult: save } },
            ...(role ? [{ key: "role", request: { entitySysId: role.sysId, entityType: "Role", ...target, shouldPersistResult: false } }] : [])
        ], save);

        const evaluated = this._operations(answer.user, operations, record !== undefined);
        const tables = Array.isArray(answer.tables) ? answer.tables.filter((name): name is string => typeof name === "string" && TABLE_NAME.test(name)) : [];
        const ran = new Set(Object.values(answer.user?.ops ?? {}).flatMap(entry => Array.isArray(entry.rules) ? entry.rules.map(String) : []));
        const [queryRules, queryRulesTruncated] = await this._queryRules(tables.length ? tables : [table], ran);
        const held = role && (await this._reader.rows("sys_user_has_role", `user=${user.sysId}^role=${role.sysId}^state=active`, "sys_id", { limit: 1 })).length > 0;
        const readAsUser = record ? options.readAsUser === false ? { result: "not_checked" as const, reason: "not asked for" } : await this._readAs(user, table, record, field) : null;
        const report: AccessReport = {
            user: { sysId: user.sysId, userName: user.name }, table, record: record ?? null, field: field ?? null, operations: evaluated, queryRules, queryRulesTruncated, readAsUser,
            role: role ? { name: role.name, sysId: role.sysId, heldByUser: held === true, operations: this._operations(answer.role, operations, record !== undefined) } : null,
            savedAs: save ? await this._saved(answer.user?.request, user.sysId, table) : null, notes: []
        };
        report.notes.push(...notesOf(report));
        return report;
    }

    /** Saved analyses, newest first. Reads only. */
    public async listAnalyses(options: { limit?: number } = {}): Promise<{ analyses: SavedAnalysis[]; hasMore: boolean }> {
        const limit = checkedLimit(options.limit, 20, 200);
        const rows = await this._analyzerRows(REQUESTS, "ORDERBYDESClast_run^ORDERBYsys_id", "sys_id,user,group,role,target_table,target_record,target_field,operations,last_run", limit + 1);
        return { analyses: rows.slice(0, limit).map(toAnalysis), hasMore: rows.length > limit };
    }

    /** One saved analysis with its result for each operation. Reads only. */
    public async getAnalysis(sysId: string): Promise<{ analysis: SavedAnalysis; results: SavedResult[] }> {
        if (!SYS_ID.test(sysId)) throw new Error("The analysis must be given by its 32-character lowercase sys_id");
        const [row] = await this._analyzerRows(REQUESTS, `sys_id=${sysId}`, "sys_id,user,group,role,target_table,target_record,target_field,operations,last_run", 1);
        if (row?.["sys_id"]?.value !== sysId) throw new AccessAnalyzerError("analysis_not_found", `There is no saved analysis ${sysId}, or you may not read it.`);
        const results = await this._analyzerRows("sn_access_analyzer_access_result", `access_analyzer_request=${sysId}^ORDERBYoperation^ORDERBYsys_id`,
            "sys_id,access_analyzer_request,operation,overall_access,acl_result,datafiltration_result,accesshandler_result", 100);
        if (results.some(entry => entry["access_analyzer_request"]?.value !== sysId)) throw new Error("The instance answered about another analysis.");
        const text = (entry: PairRow, field: string): string => entry[field]?.display_value || entry[field]?.value || "";
        return {
            analysis: toAnalysis(row),
            results: results.map(entry => ({
                sysId: entry["sys_id"].value, operation: text(entry, "operation"), overall: text(entry, "overall_access"), acl: text(entry, "acl_result"),
                dataFiltration: text(entry, "datafiltration_result"), accessHandler: text(entry, "accesshandler_result")
            }))
        };
    }

    private async _evaluate(table: string, record: string | undefined, requests: Array<{ key: string; request: object }>, save: boolean): Promise<Envelope> {
        const literal = (value: string): string => MarkerScriptRunner.literal(value);
        const script = `(function () {
  var out = {}, record = new GlideRecord(${literal(table)});
  function evaluate(request) {
    var answer = JSON.parse(String(new sn_access_analyzer.CrossScopeGetDebugLogsAPI().getDebugLogs(request))), into = { error: answer.error, message: answer.errorMessage, request: answer.request_id, ops: {} };
    for (var op in answer.securityDebug || {}) {
      var debug = answer.securityDebug[op], logs = Array.isArray(debug.debugLogs) ? debug.debugLogs : [], entry = { status: debug.status, empty: logs.length === 0, rules: [], acls: [] };
      for (var i = 0; i < logs.length; i++) {
        if (logs[i].logType == 'BusinessRuleInfo') entry.rules.push(String(logs[i].sysId));
        if (logs[i].logType != 'SecurityRulesInfo') continue;
        var acls = Array.isArray(logs[i].acls) ? logs[i].acls : [];
        for (var j = 0; j < acls.length; j++) {
          var acl = acls[j];
          entry.acls.push({ id: acl.sysId, path: acl.path, type: acl.aclDecisionType, roles: acl.roles, checks: { applies_to: acl.appliesToConditionResult, roles: acl.rolesResult, condition: acl.conditionResult,
            script: acl.scriptResult, security_attribute: acl.securityAttributeResult, reference: acl.controlledByReference ? acl.controlledByReference.evalResult : '' } });
        }
      }
      into.ops[String(op).toLowerCase()] = entry;
    }
    return into;
  }
  if (typeof sn_access_analyzer == 'undefined' || typeof sn_access_analyzer.CrossScopeGetDebugLogsAPI == 'undefined') out.missing = 'analyzer';
  else if (!record.isValid()) out.missing = 'table';
  else if (${record ? `!record.get(${literal(record)})` : "false"}) out.missing = 'record';
  else {
    out.tables = [];
    var names = new TableUtils(${literal(table)}).getTables();
    for (var n = 0; n < names.size(); n++) out.tables.push(String(names.get(n)));
${requests.map(({ key, request }) => `    out[${literal(key)}] = evaluate(JSON.parse(${literal(JSON.stringify(request))}));`).join("\n")}
  }
  gs.print(${literal(MARKER)} + JSON.stringify(out));
})();`;
        this._logger.info(`Evaluating access to ${table}${record ? ` ${record}` : ""}`);
        const run = await new MarkerScriptRunner(this._instance).run<Envelope>({ script, marker: MARKER, declaredVerbs: save ? ["write"] : [], timeoutMs: 120_000 });
        if (run.status !== "ok" || !run.envelope) {
            throw new AccessAnalyzerError("evaluation_failed", `The access evaluation gave no readable answer${run.raw.platformError ? ` (${run.raw.platformError})` : ""}.${save ? " An analysis may have been saved." : ""}`);
        }
        const { missing } = run.envelope;
        if (missing === "analyzer") throw new AccessAnalyzerError("analyzer_unavailable", NO_ANALYZER);
        if (missing) throw new AccessAnalyzerError(missing === "table" ? "table_not_found" : "record_not_found", missing === "table" ? `There is no table ${table}.` : `${table} has no record ${record ?? ""}.`);
        return run.envelope;
    }

    private _operations(evaluation: Evaluation | undefined, wanted: AccessOperation[], hasRecord: boolean): OperationAccess[] {
        if (!evaluation || (evaluation.error !== 0 && evaluation.error !== "0" && evaluation.error !== false)) {
            const message = typeof evaluation?.message === "string" ? evaluation.message.replace(/<[^<>]*>/g, " ").trim().slice(0, 300) : "";
            throw new AccessAnalyzerError("evaluation_failed", `The Access Analyzer could not evaluate this${message ? `: ${message}` : ""}.`);
        }
        return wanted.map(operation => {
            const raw = evaluation.ops?.[operation];
            if (!raw || typeof raw.status !== "boolean" || !Array.isArray(raw.acls)) throw new AccessAnalyzerError("evaluation_failed", `The Access Analyzer gave no usable answer for ${operation}.`);
            const acls = raw.acls.map(toAcl);
            // An empty log reads as "allowed", also where a rule refuses administrators too.
            const decision: AccessDecision = raw.empty === true || !acls.length ? hasRecord ? raw.status ? "allowed" : "refused" : "not_evaluated" : !raw.status ? "refused" : hasRecord ? "allowed" : "depends_on_record";
            return { operation, decision, blocks: decision === "refused" ? blocksOf(acls) : [], acls };
        });
    }

    private async _queryRules(tables: string[], ran: Set<string>): Promise<[QueryRule[], boolean]> {
        const rows = await this._reader.rows("sys_script", `when=before^action_query=true^active=true^collectionIN${[...tables, "global"].join(",")}^ORDERBYorder^ORDERBYname`, "sys_id,name,collection", { limit: MAX_RULES + 1 });
        return [rows.slice(0, MAX_RULES).map(row => ({ sysId: row["sys_id"], name: row["name"] ?? "", table: row["collection"] ?? "", ran: ran.has(row["sys_id"]) })), rows.length > MAX_RULES];
    }

    /** Really read the record as the user; why it could not be done is part of the answer. */
    private async _readAs(user: Named, table: string, record: string, field: string | undefined): Promise<ReadAsUser> {
        const read = async (as: ServiceNowInstance): Promise<ReadAsUser> => {
            try {
                const [row] = await new TableReader(as).rows(table, `sys_id=${record}`, ["sys_id", field].filter(Boolean).join(","), { limit: 1 });
                if (!row) return { result: "not_returned" };
                if (row["sys_id"] !== record) return { result: "not_checked", reason: "the instance answered about another record" };
                return { result: "returned", ...(field ? { fieldReturned: row[field] !== undefined } : {}) };
            } catch (error) {
                if (/\bstatus 403\b/.test(error instanceof Error ? error.message : "")) return { result: "refused" };
                throw error;
            }
        };
        try {
            return await new UserImpersonation(this._instance).withImpersonation(user.sysId, read);
        } catch (error) {
            // A session that may still be another user is more than a missing detail.
            if (error instanceof ImpersonationError && error.code === "not_ended") throw error;
            if (error instanceof ImpersonationError && error.code === "invalid_user") return read(this._instance);
            return { result: "not_checked", reason: isPolicyRefusal(error) || error instanceof Error ? (error).message : "unknown error" };
        }
    }

    private async _saved(id: unknown, userSysId: string, table: string): Promise<string> {
        const problem = (): AccessAnalyzerError => new AccessAnalyzerError("save_not_proven", "The access was evaluated, but the saved analysis could not be found. Look at the Access Analyzer history before saving again.");
        if (typeof id !== "string" || !SYS_ID.test(id)) throw problem();
        const [row] = await this._reader.rows(REQUESTS, `sys_id=${id}`, "sys_id,user,target_table", { limit: 1 }).catch((): Array<Record<string, string>> => { throw problem(); });
        if (row?.["sys_id"] !== id || row["user"] !== userSysId || row["target_table"] !== table) throw problem();
        return id;
    }

    private async _named(table: string, field: string, value: string, reason: "user_not_found" | "role_not_found", what: string): Promise<Named> {
        const byId = SYS_ID.test(value ?? "");
        if (typeof value !== "string" || !value.trim() || (!byId && exactMatchQueryProblem(value))) throw new Error(`The ${what} is not usable as a name`);
        const rows = await this._reader.rows(table, `${byId ? "sys_id" : field}=${value}`, `sys_id,${field}`, { limit: 2 });
        if (rows.length !== 1 || !rows[0][field]) throw new AccessAnalyzerError(reason, `There is no single ${what} "${value}", or you may not read it.`);
        return { sysId: rows[0]["sys_id"], name: rows[0][field] };
    }

    private async _analyzerRows(table: string, query: string, fields: string, limit: number): Promise<PairRow[]> {
        try {
            return await this._reader.pairs(table, query, fields, { limit });
        } catch (error) {
            if (isPolicyRefusal(error) || !/\bstatus (?:400|404)\b/.test(error instanceof Error ? error.message : "")) throw error;
            throw new AccessAnalyzerError("analyzer_unavailable", NO_ANALYZER, { cause: error });
        }
    }
}

type PairRow = Record<string, { value: string; display_value: string }>;
interface Named {
    sysId: string;
    name: string;
}

function toAcl(raw: RawAcl): EvaluatedAcl {
    const word = (value: unknown): string => typeof value === "string" ? value.toUpperCase() : typeof value === "boolean" ? String(value).toUpperCase() : "";
    const { applies_to: appliesTo, ...checks } = raw.checks ?? {};
    const failedChecks = Object.entries(checks).filter(([, value]) => word(value) === "FALSE").map(([name]) => name);
    const type = word(raw.type);
    return {
        sysId: typeof raw.id === "string" ? raw.id : "", path: typeof raw.path === "string" ? raw.path : "", decisionType: type === "DENY_UNLESS" ? "deny_unless" : type === "ALLOW_IF" ? "allow_if" : "unknown",
        roles: Array.isArray(raw.roles) ? raw.roles.filter((role): role is string => typeof role === "string" && role !== "") : [],
        result: word(appliesTo) === "FALSE" ? "not_applicable" : failedChecks.length ? "failed" : Object.values(checks).some(value => word(value) === "TRUE") ? "passed" : "not_evaluated",
        failedChecks: word(appliesTo) === "FALSE" ? [] : failedChecks
    };
}

/** What has to pass: a table rule and a field rule are separate hurdles, so each path is looked at by itself. */
function blocksOf(acls: EvaluatedAcl[]): AccessBlock[] {
    const blocks: AccessBlock[] = [];
    for (const path of new Set(acls.map(acl => acl.path))) {
        const here = acls.filter(acl => acl.path === path), denying = here.filter(acl => acl.decisionType === "deny_unless" && acl.result === "failed");
        const allowing = here.filter(acl => acl.decisionType !== "deny_unless" && acl.result !== "not_applicable");
        if (denying.length) blocks.push({ path, reason: "deny_unless", acls: denying });
        if (allowing.length && !allowing.some(acl => acl.result === "passed") && allowing.some(acl => acl.result === "failed")) blocks.push({ path, reason: "no_rule_allows", acls: allowing.filter(acl => acl.result === "failed") });
    }
    return blocks;
}

function notesOf({ field, operations, queryRules, readAsUser, record, role }: AccessReport): string[] {
    const read = operations.find(entry => entry.operation === "read")?.decision, has = (decision: AccessDecision): boolean => operations.some(entry => entry.decision === decision);
    return [
        ...(!record ? ["No record was given, so conditions and scripts of access controls were not evaluated. Name a record for a definite answer."] : []),
        ...(has("not_evaluated") ? ["For not_evaluated the instance looked at no access control, as it does for administrators. A rule without admin override can still refuse them."] : []),
        ...(operations.some(entry => entry.decision === "refused" && !entry.blocks.length) ? ["An operation is refused without a rule that says why; something other than access controls may refuse it."] : []),
        ...(read === "allowed" && readAsUser?.result === "not_returned" ? [`The access controls allow reading it, but it did not come back for the user. A before-query business rule hides it: ${queryRules.filter(rule => rule.ran).map(rule => `"${rule.name}"`).join(", ") || "see queryRules"}.`] : []),
        ...(read === "refused" && readAsUser?.result === "returned" && !field ? ["The record came back for the user although the evaluation refuses it. Trust the read, and look at the rules."] : []),
        ...(role ? ["The role was evaluated by itself, not as if the user had it in addition."] : [])
    ];
}

function toAnalysis(row: PairRow): SavedAnalysis {
    const value = (field: string): string => row[field]?.value ?? "";
    const kind = (["user", "group", "role"] as const).find(name => value(name)) ?? "unknown";
    return {
        sysId: value("sys_id"), subject: { kind, sysId: kind === "unknown" ? "" : value(kind), name: kind === "unknown" ? "" : row[kind].display_value }, table: value("target_table"), record: value("target_record"),
        field: value("target_field"), operations: row["operations"]?.display_value || value("operations"), lastRun: value("last_run")
    };
}
