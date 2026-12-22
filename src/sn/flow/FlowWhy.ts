import { ServiceNowInstance } from "../ServiceNowInstance";
import { SessionManager } from "../../comm/http/SessionManager";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { READ_ONLY } from "../../policy/PolicyTypes";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { FlowCheck, FlowHealth, StoredFlowTrigger } from "./FlowHealth";
import { FlowAuthoringManager } from "./FlowAuthoringManager";
import { exactMatchQueryProblem, FlowNameMatch } from "./authoring/FlowAuthoringModels";

const FLOW_TABLE = "sys_hub_flow";
const FLOW_FIELDS = "sys_id,name,type,active,status,master_snapshot,version";
const CONTEXT_TABLE = "sys_flow_context";
const CONTEXT_FIELDS = "sys_id,name,flow,state,source_table,source_record,sys_created_on,run_time,error_message";
const DICTIONARY_FIELDS = "sys_id,name,element,internal_type,reference,mandatory,read_only,active,sys_overrides";
const DICTIONARY_LIMIT = 2001;
const MAX_HIERARCHY_DEPTH = 32;
const MAX_CONTEXT_LIMIT = 100;
const DEFAULT_CONTEXT_LIMIT = 10;

const TABLE_NAME = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const MAX_TABLE_NAME_LENGTH = 160;
const SYS_ID = /^[0-9a-f]{32}$/;
const SYS_ID_ANY_CASE = /^[0-9a-f]{32}$/i;
/** One condition term: optional `OR`, field, operator, value. */
const CONDITION_TOKEN = /^(OR)?([A-Za-z_][A-Za-z0-9_.]*?)(CHANGESFROM|CHANGESTO|VALCHANGES|NOT IN|ISNOTEMPTY|ISEMPTY|STARTSWITH|ENDSWITH|NOTLIKE|LIKE|IN|>=|<=|!=|=|>|<)(.*)$/;
const CHANGE_OPERATORS = new Set(["CHANGESTO", "CHANGESFROM", "VALCHANGES"]);
const SCRIPT_PREFIX = /^\s*javascript:/i;
const SCRIPT_ANYWHERE = /javascript:/i;
const LINE_BREAK = /[\r\n]/;

const TRIGGER_OPERATIONS: Record<string, Array<"insert" | "update" | "delete">> = {
    record_create: ["insert"],
    record_update: ["update"],
    record_create_or_update: ["insert", "update"],
    record_delete: ["delete"]
};

/** The fixed closing statement of every {@link FlowWhyResult}. */
export const FLOW_WHY_INTERPRETATION = "Current-state evidence only. The condition is tested by the platform query engine; "
    + "scripts and change operators are not evaluated, and a matching condition does not prove that an event occurred "
    + "or that an earlier rule did not alter the record.";

/** Input of {@link FlowWhy.explain}. */
export interface FlowWhyOptions {
    /** The flow's exact name or its sys_id. */
    flow: string;
    /** The record's table, for example `incident`. */
    recordTable: string;
    /** The record's sys_id, or its `number` (or `name` when the table has no `number` field). */
    record: string;
    /** Newest executions to list, 1 to 100; default 10. */
    contextLimit?: number;
}

/** One `^NQ` group of a condition and how the platform answered it. */
export interface ConditionProbeGroup {
    /** The group as sent after `sys_id=<record>^` (or as withheld). */
    query: string;
    /** True when the record was returned, false when not, null when not sent or the read failed. */
    matched: boolean | null;
    /** `permission_denied`, `invalid_condition`, `unsafe_condition`, `malformed_response` or `request_failed`. */
    error?: string;
    /** Why the group was withheld (script condition, change operator). */
    untested?: string;
}

/** Whether the trigger condition matches the record's current state, as the platform answers it. */
export interface ConditionProbe {
    /** The condition as stored. */
    value: string;
    /** True only when every group was sent and answered. */
    tested: boolean;
    /** True when any group matched; false when none did and every group was answered; null otherwise. */
    matched: boolean | null;
    reason?: string;
    groups: ConditionProbeGroup[];
}

/** One parsed token of a condition group. */
export interface TriggerConditionToken {
    field: string;
    operation: string;
    value: string;
}

/** Result of {@link analyzeTriggerCondition}. */
export interface TriggerConditionAnalysis {
    /** True for an empty, `EQ` or `^EQ` condition: no condition, every record matches. */
    empty: boolean;
    /** Groups that may be sent to the platform. */
    groups: Array<{ query: string; tokens: TriggerConditionToken[] }>;
    /** Groups that are withheld, with the reason. */
    untested: Array<{ query: string; reason: string }>;
}

/** Evidence that the trigger covers (or does not cover) the record's table. */
export interface FlowWhyTableCoverage {
    /** True when covered, false when not, null when the trigger has no table. */
    covered: boolean | null;
    /** `exact_table`, `ancestor_run_on_extended`, `ancestor_run_on_extended_disabled` or `outside_hierarchy`. */
    detail?: string;
    reason?: string;
    triggerTable: string | null;
    /** The record table's ancestors, nearest first (the record table itself is not included). */
    ancestors: string[];
}

/** One `sys_flow_context` row of the flow for the record, from raw values. */
export interface FlowWhyExecution {
    sysId: string;
    name?: string;
    state?: string;
    /** Raw `sys_created_on`, which is UTC (`YYYY-MM-DD HH:MM:SS`). */
    createdOn?: string;
    /** Raw `run_time`, in milliseconds. */
    runTimeMs?: number;
    error?: string;
}

/** Result of {@link FlowWhy.explain}. */
export interface FlowWhyResult {
    flow: { sysId: string; name: string; type: string; active: boolean; status?: string };
    record: { table: string; sysId: string; label: string };
    trigger: (StoredFlowTrigger & { operations: Array<"insert" | "update" | "delete"> }) | null;
    state: { ok: boolean; checks: FlowCheck[] };
    tableCoverage: FlowWhyTableCoverage;
    condition: ConditionProbe;
    referenceComparisons: Array<{ field: string; referenceTable: string; comparedValue: string; message: string }>;
    executions: { count: number; sampled: number; hasMore: boolean; latest: FlowWhyExecution[] };
    verdict: "would_not_run" | "undetermined" | "eligible_now";
    reasons: string[];
    interpretation: string;
}

/**
 * Why {@link FlowWhy.explain} could not produce a result.
 * - `invalid_input`: an option failed validation; nothing was sent.
 * - `not_found`: the flow, the table or the record does not exist (or is not readable).
 * - `ambiguous`: more than one flow or record matches the identifier.
 * - `unsupported`: the table has more than 2000 dictionary rows.
 * - `read_failed`: a read the result depends on failed or answered a malformed reply.
 */
export type FlowWhyErrorCode = "invalid_input" | "not_found" | "ambiguous" | "unsupported" | "read_failed";

/** {@link FlowWhy.explain} could not produce a result. Policy refusals are never wrapped in this. */
export class FlowWhyError extends Error {
    public constructor(public readonly code: FlowWhyErrorCode, message: string, public readonly httpStatus?: number) {
        super(`Flow why: ${code}: ${message}`);
        this.name = "FlowWhyError";
    }
}

/**
 * Split an encoded query into `^NQ` groups and parse its tokens, without sending anything.
 *
 * Empty, `EQ` and `^EQ` are "no condition". In each group `EQ` and `ORDERBY...` tokens are dropped.
 * A group starting with or containing `javascript:` is withheld ("script condition -- not executed"),
 * as is a group with a `CHANGESFROM`, `CHANGESTO` or `VALCHANGES` operator (a change after the event
 * cannot be tested against current state). Tokens the regex does not parse stay in the group query.
 *
 * @param condition The stored trigger condition
 */
export function analyzeTriggerCondition(condition: string): TriggerConditionAnalysis {
    const value = typeof condition === "string" ? condition.trim() : "";
    if (!value || value === "EQ" || /^\^?EQ\^?$/.test(value)) {
        return { empty: true, groups: [], untested: [] };
    }
    const groups: TriggerConditionAnalysis["groups"] = [];
    const untested: TriggerConditionAnalysis["untested"] = [];
    for (const raw of value.split("^NQ")) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const tokens = trimmed.split("^").map(token => token.trim())
            .filter(token => token && token !== "EQ" && !token.startsWith("ORDERBY"));
        if (!tokens.length) continue;
        if (SCRIPT_PREFIX.test(trimmed) || SCRIPT_ANYWHERE.test(trimmed)) {
            untested.push({ query: trimmed, reason: "script condition -- not executed" });
            continue;
        }
        const parsed: TriggerConditionToken[] = [];
        let change: string | undefined;
        for (const token of tokens) {
            const match = CONDITION_TOKEN.exec(token.startsWith("OR") ? token.slice(2) : token);
            if (!match) continue;
            parsed.push({ field: match[2], operation: match[3], value: match[4] });
            if (CHANGE_OPERATORS.has(match[3]) && !change) change = match[3];
        }
        if (change) {
            untested.push({ query: trimmed, reason: `${change} describes a change after the event -- not testable against current state` });
            continue;
        }
        groups.push({ query: tokens.join("^"), tokens: parsed });
    }
    return { empty: false, groups, untested };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** Raw string of a Table API cell: a scalar, or `{value}`. */
function str(record: Record<string, unknown> | undefined, key: string): string {
    const value = record?.[key];
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    const nested = asRecord(value);
    return nested && typeof nested["value"] === "string" ? nested["value"] : "";
}

function statusOf(error: unknown): number | undefined {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const match = /(?:Status:|with status)\s*(\d{3})\b/i.exec(message);
    return match ? Number(match[1]) : undefined;
}

interface Rows {
    ok: boolean;
    rows: Array<Record<string, unknown>>;
    status?: number;
    reason: string;
}

/** One dictionary element of the record's table, the table's own row winning over an inherited one. */
interface CatalogField {
    table: string;
    element: string;
    reference: string;
}

interface FieldCatalog {
    /** The record table first, then its ancestors. */
    names: string[];
    fields: Map<string, CatalogField>;
}

/**
 * Read-only explanation of why a record-triggered flow did or did not run for one record.
 *
 * Every request is a GET declared `READ_ONLY`; the condition is tested by the platform query engine
 * through Table API reads, never executed as a script. A policy refusal is rethrown unchanged.
 */
export class FlowWhy {
    private _instance: ServiceNowInstance;
    private _health: FlowHealth;
    private _authoring: FlowAuthoringManager;

    /** @param instance The instance to read from */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
        this._health = new FlowHealth(instance);
        this._authoring = new FlowAuthoringManager(instance);
    }

    /**
     * Explain whether the flow would run for the record now, and whether it ran.
     *
     * Sends, all GETs:
     * 1. the flow: `sys_hub_flow` by `sys_id=<id>` (fields `sys_id,name,type,active,status,master_snapshot,version`),
     *    or by exact name through `FlowAuthoringManager.findFlowsByName` (exactly one row required);
     * 2. `FlowHealth.getStatus` and `FlowHealth.getStoredTrigger`, and the record table's field catalog:
     *    `sys_db_object` up the `super_class` chain (at most 32 levels), then `sys_dictionary` with
     *    `nameIN<table and ancestors>^elementISNOTEMPTY`, limit 2001 (more than 2000 rows is refused);
     * 3. the record by `sys_id`, else by `number` when the table has it, else by `name` (limit 2, exactly one);
     * 4. per testable `^NQ` group of the trigger condition, the record table with
     *    `sys_id=<record>^<group>`, field `sys_id`, limit 1 (script and change-operator groups are never sent);
     * 5. `sys_flow_context` with `source_record=<record>^flow=<flow>^ORDERBYDESCsys_created_on`, limit
     *    `contextLimit + 1`, raw values, and `GET /api/now/stats/sys_flow_context` for the count (optional).
     *
     * Verifies that every returned record, probe row and context row has the requested identity.
     *
     * @throws FlowWhyError for invalid options (nothing sent), a missing or ambiguous flow or record, or a
     *   failed read the result depends on; FlowHealthError from the status reads; or the policy refusal unchanged.
     */
    public async explain(options: FlowWhyOptions): Promise<FlowWhyResult> {
        const { flowIdentifier, table, recordIdentifier, contextLimit } = this._validate(options);
        const flow = await this._resolveFlow(flowIdentifier);

        const [status, storedTrigger, catalog] = await Promise.all([
            this._health.getStatus(flow.sysId),
            flow.type === "subflow" ? Promise.resolve<StoredFlowTrigger | null>(null) : this._health.getStoredTrigger(flow.sysId),
            this._loadCatalog(table)
        ]);
        const record = await this._resolveRecord(table, recordIdentifier, catalog);

        const operations = storedTrigger ? TRIGGER_OPERATIONS[storedTrigger.type] ?? [] : [];
        const trigger = storedTrigger ? { ...storedTrigger, operations } : null;
        const coverage = this._coverage(storedTrigger, table, catalog.names);

        let condition: ConditionProbe;
        if (!storedTrigger) {
            condition = { value: "", tested: false, matched: null, reason: "no trigger instance found", groups: [] };
        } else if (!storedTrigger.inputsDecoded) {
            condition = { value: "", tested: false, matched: null, reason: "trigger_inputs could not be decoded; the condition is unknown", groups: [] };
        } else {
            condition = await this._probe(table, record.sysId, storedTrigger.condition);
        }
        const referenceComparisons = storedTrigger && storedTrigger.inputsDecoded
            ? this._referenceFlags(catalog, storedTrigger.condition)
            : [];
        const executions = await this._executions(flow.sysId, record.sysId, contextLimit);

        const reasons: string[] = [];
        const blocking = status.checks.filter(check => !check.ok && check.informational !== true);
        for (const check of blocking) reasons.push(`${check.name}: ${check.detail}`);
        const nonRecordTrigger = storedTrigger !== null && operations.length === 0;
        if (nonRecordTrigger) reasons.push(`trigger: ${storedTrigger.type} is not a record trigger`);
        if (coverage.covered === false) reasons.push(`table coverage: ${coverage.reason ?? coverage.detail ?? "not covered"}`);
        if (coverage.covered === null) reasons.push(`table coverage: ${coverage.reason ?? "unknown"}`);
        if (condition.matched === false) reasons.push(`trigger condition did not match ${record.label} (${record.sysId})`);
        if (condition.matched === null) reasons.push(`trigger condition is not fully testable: ${condition.reason ?? "unknown"}`);

        let verdict: FlowWhyResult["verdict"];
        if (blocking.length || coverage.covered === false || condition.matched === false) verdict = "would_not_run";
        else if (condition.matched === null || coverage.covered === null || nonRecordTrigger) verdict = "undetermined";
        else verdict = "eligible_now";

        return {
            flow,
            record,
            trigger,
            state: { ok: status.ok, checks: status.checks },
            tableCoverage: coverage,
            condition,
            referenceComparisons,
            executions,
            verdict,
            reasons,
            interpretation: FLOW_WHY_INTERPRETATION
        };
    }

    private _validate(options: FlowWhyOptions): { flowIdentifier: string; table: string; recordIdentifier: string; contextLimit: number } {
        const record = asRecord(options);
        if (!record) throw new FlowWhyError("invalid_input", "options must be an object; nothing was sent");
        const flowIdentifier = typeof options.flow === "string" ? options.flow.trim() : "";
        if (!flowIdentifier) throw new FlowWhyError("invalid_input", "a flow name or sys_id is required; nothing was sent");
        const table = typeof options.recordTable === "string" ? options.recordTable.trim() : "";
        if (!TABLE_NAME.test(table) || table.length > MAX_TABLE_NAME_LENGTH) {
            throw new FlowWhyError("invalid_input", `invalid table name "${table.slice(0, 64)}"; nothing was sent`);
        }
        const recordIdentifier = typeof options.record === "string" ? options.record.trim() : "";
        // eslint-disable-next-line no-control-regex
        if (!recordIdentifier || /[\^\u0000-\u001f\u007f]/.test(recordIdentifier)) {
            throw new FlowWhyError("invalid_input", "the record identifier must be a number, name or sys_id without ^ or line breaks; nothing was sent");
        }
        // The identifier is matched with `number=<id>` or `name=<id>`; the instance would evaluate a
        // `javascript:` value as a script, so it is refused even though this class only reads.
        const recordProblem = exactMatchQueryProblem(recordIdentifier);
        if (recordProblem) {
            throw new FlowWhyError("invalid_input", `the record identifier cannot be used: ${recordProblem}; nothing was sent`);
        }
        const contextLimit = options.contextLimit ?? DEFAULT_CONTEXT_LIMIT;
        if (!Number.isSafeInteger(contextLimit) || contextLimit < 1 || contextLimit > MAX_CONTEXT_LIMIT) {
            throw new FlowWhyError("invalid_input", `contextLimit must be an integer from 1 to ${MAX_CONTEXT_LIMIT}; nothing was sent`);
        }
        return { flowIdentifier, table, recordIdentifier, contextLimit };
    }

    private async _resolveFlow(identifier: string): Promise<FlowWhyResult["flow"]> {
        let row: Record<string, unknown> | undefined;
        if (SYS_ID_ANY_CASE.test(identifier)) {
            const sysId = identifier.toLowerCase();
            const read = await this._read(FLOW_TABLE, `sys_id=${sysId}`, FLOW_FIELDS, 1);
            if (!read.ok) throw new FlowWhyError("read_failed", read.reason, read.status);
            row = read.rows[0];
            if (row && str(row, "sys_id") !== sysId) throw new FlowWhyError("read_failed", "sys_hub_flow returned a different record identity");
        }
        if (!row) {
            let matches: FlowNameMatch[];
            try {
                matches = await this._authoring.findFlowsByName(identifier, 2);
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                const message = error instanceof Error ? error.message : String(error);
                throw new FlowWhyError(/^Refusing/.test(message) ? "invalid_input" : "read_failed", message, statusOf(error));
            }
            if (matches.length > 1) throw new FlowWhyError("ambiguous", `more than one flow is named "${identifier}"; pass the sys_id`);
            const match = matches[0];
            if (!match || match.name !== identifier || !SYS_ID.test(match.sysId)) {
                throw new FlowWhyError("not_found", `no sys_hub_flow row with sys_id or name "${identifier.slice(0, 64)}"`);
            }
            return { sysId: match.sysId, name: match.name, type: match.type, active: match.active === "true", ...(match.status ? { status: match.status } : {}) };
        }
        const status = str(row, "status");
        return {
            sysId: str(row, "sys_id"),
            name: str(row, "name"),
            type: str(row, "type"),
            active: str(row, "active") === "true",
            ...(status ? { status } : {})
        };
    }

    /** The table and its ancestors (nearest first), then their dictionary rows. */
    private async _loadCatalog(table: string): Promise<FieldCatalog> {
        const names: string[] = [];
        let query = `name=${table}`;
        for (let depth = 0; ; depth++) {
            if (depth >= MAX_HIERARCHY_DEPTH) throw new FlowWhyError("read_failed", `table hierarchy of ${table} exceeds ${MAX_HIERARCHY_DEPTH} levels`);
            const read = await this._read("sys_db_object", query, "sys_id,name,super_class", 1);
            if (!read.ok) throw new FlowWhyError("read_failed", read.reason, read.status);
            const row = read.rows[0];
            if (!row) {
                if (depth === 0) throw new FlowWhyError("not_found", `table ${table} not found in sys_db_object`);
                throw new FlowWhyError("read_failed", `the parent table of ${names[names.length - 1]} is not readable`);
            }
            const name = str(row, "name");
            if (!TABLE_NAME.test(name) || names.includes(name) || (depth === 0 && name !== table)) {
                throw new FlowWhyError("read_failed", `invalid or cyclic table hierarchy for ${table}`);
            }
            names.push(name);
            const parent = str(row, "super_class");
            if (!parent) break;
            if (!SYS_ID.test(parent)) throw new FlowWhyError("read_failed", `invalid parent reference for ${name}`);
            query = `sys_id=${parent}`;
        }
        const read = await this._read("sys_dictionary", `nameIN${names.join(",")}^elementISNOTEMPTY`, DICTIONARY_FIELDS, DICTIONARY_LIMIT);
        if (!read.ok) throw new FlowWhyError("read_failed", read.reason, read.status);
        if (read.rows.length > DICTIONARY_LIMIT - 1) {
            throw new FlowWhyError("unsupported", `the field inventory of ${table} exceeds ${DICTIONARY_LIMIT - 1} rows`);
        }
        const fields = new Map<string, CatalogField>();
        for (const row of read.rows) {
            const element = str(row, "element");
            const owner = str(row, "name");
            if (!element || !names.includes(owner)) continue;
            const entry: CatalogField = { table: owner, element, reference: str(row, "reference") };
            const existing = fields.get(element);
            if (!existing || names.indexOf(owner) < names.indexOf(existing.table)) fields.set(element, entry);
        }
        return { names, fields };
    }

    private async _resolveRecord(table: string, identifier: string, catalog: FieldCatalog): Promise<FlowWhyResult["record"]> {
        const isSysId = SYS_ID_ANY_CASE.test(identifier);
        const matchField = isSysId ? "sys_id" : catalog.fields.has("number") ? "number" : catalog.fields.has("name") ? "name" : "";
        if (!matchField) {
            throw new FlowWhyError("invalid_input", `${table} has neither a number nor a name field; pass the record's sys_id`);
        }
        const value = isSysId ? identifier.toLowerCase() : identifier;
        const wanted = ["sys_id", "number", "name", "short_description"].filter(field => field === "sys_id" || catalog.fields.has(field));
        const read = await this._read(table, `${matchField}=${value}`, wanted.join(","), 2);
        if (!read.ok) throw new FlowWhyError("read_failed", read.reason, read.status);
        if (read.rows.length > 1) throw new FlowWhyError("ambiguous", `more than one ${table} record has ${matchField} ${value}`);
        const row = read.rows[0];
        if (!row) throw new FlowWhyError("not_found", `no ${table} record with ${matchField} ${value}`);
        const sysId = str(row, "sys_id");
        if (!SYS_ID.test(sysId) || (isSysId && sysId !== value) || (!isSysId && str(row, matchField) !== value)) {
            throw new FlowWhyError("read_failed", `${table} returned a different record identity`);
        }
        const label = str(row, "number") || str(row, "name") || str(row, "short_description") || sysId;
        return { table, sysId, label };
    }

    private _coverage(trigger: StoredFlowTrigger | null, table: string, hierarchy: string[]): FlowWhyTableCoverage {
        const ancestors = hierarchy.slice(1);
        if (!trigger || !trigger.table) {
            return {
                covered: null,
                reason: !trigger ? "no trigger instance found" : "the trigger has no table input",
                triggerTable: trigger?.table ?? null,
                ancestors
            };
        }
        if (trigger.table === table) return { covered: true, detail: "exact_table", triggerTable: trigger.table, ancestors };
        if (ancestors.includes(trigger.table)) {
            const extended = (trigger.runOnExtended ?? "").toLowerCase() === "true";
            return {
                covered: extended,
                detail: extended ? "ancestor_run_on_extended" : "ancestor_run_on_extended_disabled",
                ...(extended ? {} : { reason: `record table ${table} extends trigger table ${trigger.table}, but the trigger has run_on_extended=false` }),
                triggerTable: trigger.table,
                ancestors
            };
        }
        return {
            covered: false,
            detail: "outside_hierarchy",
            reason: `record table ${table} is not ${trigger.table} or one of its descendants`,
            triggerTable: trigger.table,
            ancestors
        };
    }

    private async _probe(table: string, sysId: string, condition: string): Promise<ConditionProbe> {
        const analysis = analyzeTriggerCondition(condition);
        const value = condition;
        if (analysis.empty) return { value, tested: false, matched: true, reason: "no condition", groups: [] };
        const groups: ConditionProbeGroup[] = [];
        let matched = false;
        let sawError = false;
        for (const group of analysis.groups) {
            if (LINE_BREAK.test(group.query) || SCRIPT_ANYWHERE.test(group.query)) {
                groups.push({ query: group.query, matched: null, error: "unsafe_condition" });
                sawError = true;
                continue;
            }
            const read = await this._read(table, `sys_id=${sysId}^${group.query}`, "sys_id", 1);
            if (!read.ok) {
                sawError = true;
                const error = read.status === 401 || read.status === 403 ? "permission_denied"
                    : read.status === 400 ? "invalid_condition"
                        : read.status === undefined && /malformed/.test(read.reason) ? "malformed_response" : "request_failed";
                groups.push({ query: group.query, matched: null, error });
                continue;
            }
            const row = read.rows[0];
            if (row && str(row, "sys_id") !== sysId) {
                sawError = true;
                groups.push({ query: group.query, matched: null, error: "malformed_response" });
                continue;
            }
            if (row) matched = true;
            groups.push({ query: group.query, matched: Boolean(row) });
        }
        for (const entry of analysis.untested) groups.push({ query: entry.query, matched: null, untested: entry.reason });
        const untested = analysis.untested.length > 0;
        const probe: ConditionProbe = {
            value,
            tested: !sawError && !untested,
            matched: matched ? true : sawError || untested ? null : false,
            groups
        };
        if (!matched) {
            const denied = groups.some(group => group.error === "permission_denied");
            probe.reason = denied ? "permission_denied: read access denied while testing the condition"
                : sawError ? "condition test failed"
                    : untested ? "condition not fully testable"
                        : "condition did not match";
        }
        return probe;
    }

    private _referenceFlags(catalog: FieldCatalog, condition: string): FlowWhyResult["referenceComparisons"] {
        const flags: FlowWhyResult["referenceComparisons"] = [];
        const seen = new Set<string>();
        for (const group of analyzeTriggerCondition(condition).groups) {
            for (const token of group.tokens) {
                if (token.operation !== "=" && token.operation !== "IN") continue;
                const field = catalog.fields.get(token.field);
                if (!field || !field.reference) continue;
                for (const raw of token.value.split(",")) {
                    const compared = raw.trim();
                    if (!compared || compared === "NULL" || compared === "EMPTY" || SYS_ID_ANY_CASE.test(compared)) continue;
                    const key = `${token.field}\u0000${compared}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    flags.push({
                        field: token.field,
                        referenceTable: field.reference,
                        comparedValue: compared,
                        message: `${token.field} is a reference to ${field.reference} but the condition compares ${JSON.stringify(compared)}, `
                            + "which is not a sys_id; display values do not match reference columns."
                    });
                }
            }
        }
        return flags;
    }

    private async _executions(flowSysId: string, recordSysId: string, limit: number): Promise<FlowWhyResult["executions"]> {
        const filter = `source_record=${recordSysId}^flow=${flowSysId}`;
        const read = await this._read(CONTEXT_TABLE, `${filter}^ORDERBYDESCsys_created_on`, CONTEXT_FIELDS, limit + 1);
        if (!read.ok) throw new FlowWhyError("read_failed", read.reason, read.status);
        if (read.rows.some(row => str(row, "source_record") !== recordSysId || str(row, "flow") !== flowSysId)) {
            throw new FlowWhyError("read_failed", "sys_flow_context returned a row of another record or flow");
        }
        const sampled = read.rows.slice(0, limit);
        const hasMore = read.rows.length > limit;
        const counted = await this._count(CONTEXT_TABLE, filter);
        const latest = sampled.map(row => {
            const execution: FlowWhyExecution = { sysId: str(row, "sys_id") };
            const name = str(row, "name");
            const state = str(row, "state");
            const created = str(row, "sys_created_on");
            const runTime = str(row, "run_time");
            const error = str(row, "error_message");
            if (name) execution.name = name;
            if (state) execution.state = state;
            if (created) execution.createdOn = created;
            if (/^\d+$/.test(runTime)) execution.runTimeMs = Number(runTime);
            if (error) execution.error = error;
            return execution;
        });
        const count = counted !== null && counted >= read.rows.length ? counted : hasMore ? read.rows.length : sampled.length;
        return { count, sampled: sampled.length, hasMore, latest };
    }

    /** Aggregate count through `GET /api/now/stats/<table>`; null when unavailable (optional evidence). */
    private async _count(table: string, query: string): Promise<number | null> {
        let response: IHttpResponse<unknown>;
        try {
            response = await SessionManager.getInstance().getRequest(this._instance).get<unknown>({
                path: `/api/now/stats/${table}`,
                method: "GET",
                headers: { Accept: "application/json" },
                body: null,
                requires: READ_ONLY,
                query: { sysparm_query: query, sysparm_count: "true" }
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            return null;
        }
        const body = asRecord(response?.bodyObject) ?? asRecord(response?.data);
        const stats = asRecord(asRecord(body?.["result"])?.["stats"]);
        const raw = stats?.["count"];
        const count = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : typeof raw === "number" ? raw : NaN;
        return response?.status === 200 && Number.isSafeInteger(count) && count >= 0 ? count : null;
    }

    /** One bounded, read-only Table API GET with raw values. Never throws except for a policy refusal. */
    private async _read(table: string, query: string, fields: string, limit: number): Promise<Rows> {
        let response: IHttpResponse<unknown>;
        try {
            response = await SessionManager.getInstance().getRequest(this._instance).get<unknown>({
                path: `/api/now/table/${table}`,
                method: "GET",
                headers: { Accept: "application/json" },
                body: null,
                requires: READ_ONLY,
                sensitive: true,
                query: {
                    sysparm_query: query,
                    sysparm_fields: fields,
                    sysparm_limit: String(limit),
                    sysparm_display_value: "false",
                    sysparm_exclude_reference_link: "true"
                }
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const status = statusOf(error);
            return { ok: false, rows: [], status, reason: status ? `${table} read failed with status ${status}` : `${table} read failed` };
        }
        const rows = asRecord(response?.bodyObject)?.["result"] ?? asRecord(response?.data)?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows) || rows.length > limit) {
            const status = response?.status;
            return { ok: false, rows: [], status: status === 200 ? undefined : status, reason: `${table} answered ${status ?? "nothing"} or a malformed result` };
        }
        const records: Array<Record<string, unknown>> = [];
        for (const row of rows as unknown[]) {
            const record = asRecord(row);
            if (!record) return { ok: false, rows: [], reason: `${table} answered a malformed row` };
            records.push(record);
        }
        return { ok: true, rows: records, reason: "" };
    }
}
