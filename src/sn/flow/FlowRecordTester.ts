import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { ProcessFlowRequest } from "../../comm/http/ProcessFlowRequest";
import { SessionManager } from "../../comm/http/SessionManager";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { READ_ONLY } from "../../policy/PolicyTypes";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { FlowAuthoringManager } from "./FlowAuthoringManager";
import { FlowHealth } from "./FlowHealth";
import type { StoredFlowTrigger } from "./FlowHealth";
import type { FlowTestResult } from "./FlowModels";
import { exactMatchQueryProblem, isFlowTransactionScope } from "./authoring/FlowAuthoringModels";
import type { FlowDefinitionReadResult } from "./authoring/FlowAuthoringModels";
import { BUILTIN_RECORD_TRIGGER_DEFINITIONS, triggerFamily } from "./authoring/FlowTriggers";
import { httpStatusFromRequestError, readProcessFlowResult, summarizeRequestError } from "./ProcessFlowResult";
import { sensitiveOutputNames } from "./FlowSensitivity";

const FLOW_TABLE = "sys_hub_flow";
const FLOW_FIELDS = "sys_id,name,type,sys_scope";
const CONTEXT_TABLE = "sys_flow_context";
const CONTEXT_FIELDS = "sys_id,state,error_state,error_message,run_time,source_table,source_record,is_test_run,outputs,output_data,attributes";
const RUNTIME_VALUE_TABLE = "sys_flow_runtime_value";
const RUNTIME_VALUE_FIELDS = "context,type,value";
const RUNTIME_VALUE_LIMIT = 100;
const SYS_ID_PATTERN = /^[0-9a-f]{32}$/i;
const TABLE_NAME_PATTERN = /^[a-z0-9_]{1,80}$/;

/** Default wait cap for {@link FlowRecordTester} (seconds). */
export const FLOW_TEST_DEFAULT_TIMEOUT_SECONDS = 60;
/** Default interval between `sys_flow_context` reads while waiting (seconds). */
export const FLOW_TEST_DEFAULT_POLL_SECONDS = 1;
/** Largest accepted `timeoutSeconds`. */
export const FLOW_TEST_MAX_TIMEOUT_SECONDS = 3600;

/**
 * The record trigger families whose test run takes `{current, table_name}`: the three built-in
 * record trigger definitions. The Phase 0 spike flow's
 * trigger is `record_create`, and all three declare the same `current` / `table_name` outputs.
 */
export const RECORD_TEST_TRIGGER_FAMILIES: ReadonlySet<string> = new Set(Object.keys(BUILTIN_RECORD_TRIGGER_DEFINITIONS));

/** `sys_flow_context.state` values that end a run successfully (upper case). */
const PASSED_STATES: ReadonlySet<string> = new Set(["COMPLETE", "COMPLETED", "SUCCESS", "SUCCEEDED"]);
/** `sys_flow_context.state` values that end a run unsuccessfully (upper case). */
const FAILED_STATES: ReadonlySet<string> = new Set(["ERROR", "FAILED", "FAILURE", "CANCELLED", "CANCELED", "TERMINATED"]);

/**
 * Body shape of `POST /api/now/processflow/flow/<id>/test`. Which keys the endpoint needs is not
 * established yet (NSE-140 open question):
 * - `full`: `{...definition, flow: definition, outputMap, runOnThread, tracingEnabled: false}`, the
 *   full definition spread at the top level and repeated under `flow`.
 * - `core`: `{flow: definition, outputMap, runOnThread}`, exactly what `FlowManager.testFlow` sends.
 */
export type FlowTestPayloadShape = "full" | "core";

/** Options shared by {@link FlowRecordTester.testFlowWithRecord} and {@link FlowRecordTester.testSubflow}. */
export interface FlowRecordTestCommonOptions {
    /** The flow's sys_id (32 hex characters) or its exact `sys_hub_flow.name`. */
    flowId: string;
    /**
     * Transaction scope: `global` or an application sys_id. Defaults to the flow's raw `sys_scope`;
     * when both are known they must be equal.
     */
    scope?: string;
    /**
     * After dispatch, read `sys_flow_context` repeatedly until the run reaches a terminal state or
     * `timeoutSeconds` passes. When false (default) the context is read once.
     */
    wait?: boolean;
    /** Wait cap in seconds, greater than 0 and at most 3600. Default 60. */
    timeoutSeconds?: number;
    /** Interval between context reads while waiting, in seconds, greater than 0. Default 1. */
    pollIntervalSeconds?: number;
    /** Body shape of the test request. Default `full`. */
    payloadShape?: FlowTestPayloadShape;
    /** `runOnThread` in the body. Default true. */
    runOnThread?: boolean;
}

/** Options for {@link FlowRecordTester.testFlowWithRecord}. */
export interface TestFlowWithRecordOptions extends FlowRecordTestCommonOptions {
    /** sys_id of the record to run the flow against; must exist in the trigger's table. */
    recordSysId: string;
    /** Refused: a flow takes a record, not inputs. Present so a caller passing it is told, not ignored. */
    inputs?: Record<string, unknown>;
}

/** Options for {@link FlowRecordTester.testSubflow}. */
export interface TestSubflowOptions extends FlowRecordTestCommonOptions {
    /** The subflow's inputs, sent as `outputMap`. Default `{}`. Must be a plain object. */
    inputs?: Record<string, unknown>;
    /** Refused: a subflow takes inputs, not a record. Present so a caller passing it is told, not ignored. */
    recordSysId?: string;
}

/** The `sys_flow_context` row that evidences the run. */
export interface FlowTestExecution {
    sysId: string;
    /** Raw `state`, for example `COMPLETE`, `IN_PROGRESS`, `WAITING`, `ERROR`, `CANCELLED`. */
    state: string;
    /** `error_message`, null when empty. A non-empty value makes the run not passed even when `state` is complete. */
    errorMessage: string | null;
    /** `run_time` in milliseconds when it is an integer, else null. */
    runTimeMs: number | null;
}

/**
 * Outcome of a record or subflow test run. `success` keeps {@link FlowTestResult}'s meaning: the
 * test request was accepted. Whether the run itself worked is `passed`.
 */
export interface FlowTestOutcome extends FlowTestResult {
    /** The flow as resolved in `sys_hub_flow`; absent when it could not be resolved. */
    flow?: { sysId: string; name: string; type: "flow" | "subflow"; scope: string };
    /** The record trigger the payload was derived from (flows only). */
    trigger?: { type: string; table: string };
    /** The record the flow ran against (flows only). */
    recordSysId?: string;
    /** The inputs sent as `outputMap` (subflows only). */
    inputs?: Record<string, unknown>;
    /** The body shape that was (or would have been) sent. */
    payloadShape?: FlowTestPayloadShape;
    /** True once the request was sent, even when it failed: the run may have started. */
    dispatched?: boolean;
    /** `accepted`: the run was started but not seen to finish; `completed`: it reached a terminal state. */
    status?: "accepted" | "completed";
    /** Undefined while the run has not finished (or its outcome is unknown). */
    passed?: boolean;
    /** The `sys_flow_context` row, present only when a read proved it is this run's context. */
    execution?: FlowTestExecution;
    /** Subflow outputs; null when none could be read. */
    outputs?: Record<string, unknown> | null;
    /**
     * Names in `outputs` whose value may be a credential, by the output types of the definition that was
     * sent to run (`sensitiveOutputNames`). Set whenever `outputs` is; mask with `maskSensitiveOutputs`.
     */
    sensitiveOutputs?: string[];
    /** True when `wait` stopped at `timeoutSeconds`. The run was not cancelled. */
    timedOut?: boolean;
    /** Number of `sys_flow_context` reads made. */
    contextReads?: number;
    /** Why the last context read was not evidence (missing, unreadable, other identity, empty state). */
    contextReadError?: string;
    /** Why the subflow output read failed, when it did. */
    outputsReadError?: string;
}

/** Injected time sources, for tests. */
export interface FlowRecordTesterClock {
    /** Resolves after `ms` milliseconds. Default `setTimeout`. */
    sleep?: (ms: number) => Promise<void>;
    /** Current time in milliseconds. Default `Date.now`. */
    now?: () => number;
}

interface ResolvedFlow {
    sysId: string;
    name: string;
    type: string;
    scope: string;
}

interface DispatchClassification {
    contextId?: string;
    status: "accepted" | "completed";
    passed?: boolean;
}

interface ContextRead {
    execution?: FlowTestExecution;
    outputs?: Record<string, unknown> | null;
    problem?: string;
}

/** Thrown internally for a refusal before dispatch; converted into a `success: false` result. */
class NotDispatched extends Error {}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** Raw string of a cell: a scalar, or the `value` (else `sys_id`) of a reference object. */
function raw(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    const nested = asRecord(value);
    if (!nested) return "";
    if (typeof nested["value"] === "string") return nested["value"];
    if (typeof nested["sys_id"] === "string") return nested["sys_id"];
    return "";
}

function booleanFlag(value: unknown): boolean | undefined {
    if (value === true || value === "true") return true;
    if (value === false || value === "false") return false;
    return undefined;
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
    const record = asRecord(value);
    if (record) return record;
    if (typeof value === "string" && value.trim()) {
        try {
            return asRecord(JSON.parse(value) as unknown) ?? null;
        } catch {
            return null;
        }
    }
    return null;
}

function classifyState(state: string, errorMessage: string | null): { status: "accepted" | "completed"; passed?: boolean } {
    const upper = state.trim().toUpperCase();
    if (errorMessage) return { status: "completed", passed: false };
    if (FAILED_STATES.has(upper)) return { status: "completed", passed: false };
    if (PASSED_STATES.has(upper)) return { status: "completed", passed: true };
    return { status: "accepted" };
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Test-runs a Flow Designer flow against a record, or a subflow with inputs, the way Flow
 * Designer's Test button does, building the test body itself.
 *
 * **A test run executes the flow for real.** Its actions run with their real effects (records
 * created or updated, notifications, outbound calls), against the real record you name. It is
 * not a dry run. The test endpoint is floored as execute and write by the permission gate
 * ("flow designer test run"), so `--read-only` and `--deny-execute` refuse it; a policy refusal
 * is rethrown unchanged, never turned into a result.
 *
 * Every other request is a read: `sys_hub_flow`, the ProcessFlow definition read
 * ({@link FlowAuthoringManager.readFlowDefinition}), the trigger table's record, `sys_flow_context`
 * and, for subflows, `sys_flow_runtime_value`. Nothing is retried; a run is never cancelled.
 *
 * Result convention, as in `FlowManager`: a failure before dispatch returns `success: false`
 * with an `errorMessage` ending "flow was not dispatched" (or "subflow was not dispatched").
 */
export class FlowRecordTester {
    private _logger: Logger = new Logger("FlowRecordTester");
    private _instance: ServiceNowInstance;
    private _authoring: FlowAuthoringManager;
    private _health: FlowHealth;
    private _sleep: (ms: number) => Promise<void>;
    private _now: () => number;

    /**
     * @param instance The instance every request is sent to
     * @param clock Optional time sources; tests inject both so no real time passes
     */
    public constructor(instance: ServiceNowInstance, clock: FlowRecordTesterClock = {}) {
        this._instance = instance;
        this._authoring = new FlowAuthoringManager(instance);
        this._health = new FlowHealth(instance);
        this._sleep = clock.sleep ?? defaultSleep;
        this._now = clock.now ?? ((): number => Date.now());
    }

    /**
     * Test-run a record-triggered flow against one record. **This executes the flow for real
     * against that record.**
     *
     * Sends, in order:
     * 1. `GET /api/now/table/sys_hub_flow` (`sys_id=<id>` or `name=<name>`, limit 2): exactly one
     *    row, which must be a flow, not a subflow. The scope is its raw `sys_scope`.
     * 2. `GET /api/now/processflow/flow/<id>?sysparm_transaction_scope=<scope>`; the definition's
     *    scope must match.
     * 3. The trigger is the definition's first trigger instance. Its family must be one of
     *    {@link RECORD_TEST_TRIGGER_FAMILIES} and its `table` input set; when the definition
     *    carries no table, the stored trigger ({@link FlowHealth.getStoredTrigger}) supplies it,
     *    but only when it is the same trigger instance.
     * 4. `GET /api/now/table/<table>` (`sys_id=<record>`, limit 1): the record must exist.
     * 5. `POST /api/now/processflow/flow/<id>/test?sysparm_transaction_scope=<scope>` with
     *    `outputMap: {current: <record>, table_name: <table>}` in the {@link FlowTestPayloadShape}.
     * 6. `GET /api/now/table/sys_flow_context/<context>`, once, or repeatedly with `wait`.
     *
     * Verifies: an HTTP 200 answer carrying `errorMessage` or a non-zero `errorCode` (or no
     * answer) is a failed dispatch, reported with the context id when there is one. A context row
     * is evidence only when its own sys_id equals the context id and its `state` is non-empty; a
     * non-empty `error_message` makes the run not passed even when the state is complete.
     *
     * @throws The policy refusal unchanged. Nothing else is thrown.
     */
    public async testFlowWithRecord(options: TestFlowWithRecordOptions): Promise<FlowTestOutcome> {
        const subject = "flow";
        const outcome: FlowTestOutcome = { success: false, payloadShape: options?.payloadShape ?? "full" };
        try {
            const common = this._validateCommon(options, subject);
            if (options.inputs !== undefined) {
                throw new NotDispatched("a flow takes a record, not inputs; use testSubflow for a subflow");
            }
            const recordSysId = typeof options.recordSysId === "string" ? options.recordSysId.trim().toLowerCase() : "";
            if (!SYS_ID_PATTERN.test(recordSysId)) {
                throw new NotDispatched("recordSysId must be a 32-character sys_id");
            }

            const flow = await this._resolveFlow(options.flowId, options.scope);
            const definition = await this._readDefinition(flow);
            const type = this._flowType(definition.definition, flow);
            outcome.flow = { sysId: flow.sysId, name: flow.name, type, scope: flow.scope };
            if (type === "subflow") {
                throw new NotDispatched(`${flow.sysId} is a subflow; use testSubflow with its inputs`);
            }

            const trigger = await this._deriveRecordTrigger(flow.sysId, definition.triggerInstances ?? []);
            outcome.trigger = trigger;
            outcome.recordSysId = recordSysId;
            await this._checkRecordExists(trigger.table, recordSysId);

            return await this._dispatchAndRead(outcome, flow, definition.definition, {
                current: recordSysId,
                table_name: trigger.table
            }, common, false);
        } catch (error) {
            return this._notDispatched(error, outcome, subject);
        }
    }

    /**
     * Test-run a subflow with inputs. **This executes the subflow for real.**
     *
     * Sends the same requests as {@link testFlowWithRecord} except the trigger and record reads:
     * the resolved row must be a subflow, `recordSysId` is refused, and `outputMap` is `inputs`
     * (default `{}`). After the context read shows the run complete, its outputs are taken from the
     * context (`outputs`, `output_data`, `attributes.outputs`), else from one
     * `GET /api/now/table/sys_flow_runtime_value` (`context=<id>^type=output`, limit 100), whose
     * rows must all belong to this context; each value with `hasValue` true is returned as
     * `{value, displayValue}`.
     *
     * @throws The policy refusal unchanged. Nothing else is thrown.
     */
    public async testSubflow(options: TestSubflowOptions): Promise<FlowTestOutcome> {
        const subject = "subflow";
        const outcome: FlowTestOutcome = { success: false, payloadShape: options?.payloadShape ?? "full" };
        try {
            const common = this._validateCommon(options, subject);
            if (options.recordSysId !== undefined && options.recordSysId !== null && String(options.recordSysId).trim() !== "") {
                throw new NotDispatched("a subflow takes inputs, not a record; use testFlowWithRecord for a record-triggered flow");
            }
            const inputs = options.inputs ?? {};
            if (!asRecord(inputs)) {
                throw new NotDispatched("inputs must be a plain object");
            }

            const flow = await this._resolveFlow(options.flowId, options.scope);
            const definition = await this._readDefinition(flow);
            const type = this._flowType(definition.definition, flow);
            outcome.flow = { sysId: flow.sysId, name: flow.name, type, scope: flow.scope };
            if (type !== "subflow") {
                throw new NotDispatched(`${flow.sysId} is not a subflow; use testFlowWithRecord with a record`);
            }
            outcome.inputs = inputs;

            return await this._dispatchAndRead(outcome, flow, definition.definition, inputs, common, true);
        } catch (error) {
            return this._notDispatched(error, outcome, subject);
        }
    }

    // ----------------------------------------------------------------
    // Validation and resolution (before dispatch)
    // ----------------------------------------------------------------

    private _validateCommon(
        options: FlowRecordTestCommonOptions,
        subject: string
    ): { shape: FlowTestPayloadShape; timeoutMs: number; pollMs: number; wait: boolean; runOnThread: boolean } {
        if (!asRecord(options)) throw new NotDispatched("options are required");
        const shape = options.payloadShape ?? "full";
        if (shape !== "full" && shape !== "core") throw new NotDispatched("payloadShape must be 'full' or 'core'");
        const timeout = options.timeoutSeconds ?? FLOW_TEST_DEFAULT_TIMEOUT_SECONDS;
        if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0 || timeout > FLOW_TEST_MAX_TIMEOUT_SECONDS) {
            throw new NotDispatched(`timeoutSeconds must be greater than 0 and at most ${FLOW_TEST_MAX_TIMEOUT_SECONDS}`);
        }
        const poll = options.pollIntervalSeconds ?? FLOW_TEST_DEFAULT_POLL_SECONDS;
        if (typeof poll !== "number" || !Number.isFinite(poll) || poll <= 0) {
            throw new NotDispatched("pollIntervalSeconds must be greater than 0");
        }
        if (options.scope !== undefined && !isFlowTransactionScope(options.scope)) {
            throw new NotDispatched(`the ${subject} scope must be 'global' or a 32-character lowercase hex sys_scope sys_id, not a display name`);
        }
        if (options.runOnThread !== undefined && typeof options.runOnThread !== "boolean") {
            throw new NotDispatched("runOnThread must be a boolean");
        }
        return {
            shape,
            timeoutMs: timeout * 1000,
            pollMs: poll * 1000,
            wait: options.wait === true,
            runOnThread: options.runOnThread ?? true
        };
    }

    private async _resolveFlow(flowId: string, requestedScope: string | undefined): Promise<ResolvedFlow> {
        const identifier = typeof flowId === "string" ? flowId.trim() : "";
        const isId = SYS_ID_PATTERN.test(identifier);
        if (!isId) {
            const problem = exactMatchQueryProblem(identifier);
            if (problem) throw new NotDispatched(`the flow identifier cannot be looked up: ${problem}`);
        }
        const query = isId ? `sys_id=${identifier.toLowerCase()}` : `name=${identifier}`;
        const rows = await this._readRows(FLOW_TABLE, query, FLOW_FIELDS, 2);
        if (!rows.ok) throw new NotDispatched(`could not read ${FLOW_TABLE}: ${rows.reason}`);
        if (rows.rows.length === 0) throw new NotDispatched(`no ${FLOW_TABLE} row matches ${identifier}`);
        if (rows.rows.length > 1) throw new NotDispatched(`the flow identifier ${identifier} is ambiguous; pass the sys_id`);
        const row = rows.rows[0];
        const sysId = raw(row["sys_id"]).toLowerCase();
        if (!SYS_ID_PATTERN.test(sysId)) throw new NotDispatched(`${FLOW_TABLE} answered a row without a valid sys_id`);
        const storedScope = raw(row["sys_scope"]);
        if (storedScope && requestedScope && storedScope !== requestedScope) {
            throw new NotDispatched(`${sysId} is in scope ${storedScope}, not the requested ${requestedScope}`);
        }
        const scope = requestedScope || storedScope;
        if (!scope) throw new NotDispatched(`${sysId} has no transaction scope`);
        if (!isFlowTransactionScope(scope)) throw new NotDispatched(`${sysId} has scope ${String(scope)}, which is not a raw scope id`);
        return { sysId, name: raw(row["name"]), type: raw(row["type"]), scope };
    }

    private async _readDefinition(flow: ResolvedFlow): Promise<{ definition: Record<string, unknown>; triggerInstances?: Record<string, unknown>[] }> {
        let read: FlowDefinitionReadResult;
        try {
            read = await this._authoring.readFlowDefinition(flow.sysId, flow.scope);
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new NotDispatched(error instanceof Error ? error.message : String(error));
        }
        if (!read.success || !read.definition) {
            throw new NotDispatched(read.errorMessage || `the definition of ${flow.sysId} could not be read`);
        }
        return { definition: read.definition, triggerInstances: read.triggerInstances };
    }

    private _flowType(definition: Record<string, unknown>, flow: ResolvedFlow): "flow" | "subflow" {
        const type = (raw(definition["type"]) || flow.type).toLowerCase();
        return type === "subflow" ? "subflow" : "flow";
    }

    private async _deriveRecordTrigger(flowSysId: string, triggers: Record<string, unknown>[]): Promise<{ type: string; table: string }> {
        const trigger = triggers[0];
        if (!trigger) throw new NotDispatched(`the definition of ${flowSysId} has no trigger instance`);
        const family = triggerFamily(trigger);
        if (!RECORD_TEST_TRIGGER_FAMILIES.has(family)) {
            throw new NotDispatched(`a record test supports only record triggers (${[...RECORD_TEST_TRIGGER_FAMILIES].join(", ")}); found ${family || "unknown"}`);
        }
        let table = this._triggerInput(trigger, "table");
        if (!table) {
            // The ProcessFlow read normally carries the table; fall back to the stored row only
            // when it is the same trigger instance, so the payload is never built from another trigger.
            let stored: StoredFlowTrigger | null;
            try {
                stored = await this._health.getStoredTrigger(flowSysId);
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                stored = null;
            }
            const triggerId = raw(trigger["id"]) || raw(trigger["sys_id"]);
            if (stored && stored.table && triggerId && stored.sysId === triggerId) {
                table = stored.table;
            }
        }
        if (!table) throw new NotDispatched(`the ${family} trigger of ${flowSysId} has no table`);
        if (!TABLE_NAME_PATTERN.test(table)) throw new NotDispatched(`the trigger table "${table}" is not a plain table name`);
        return { type: family, table };
    }

    private _triggerInput(trigger: Record<string, unknown>, name: string): string {
        const lists = [trigger["inputs"], trigger["triggerInputs"]];
        for (const list of lists) {
            if (!Array.isArray(list)) continue;
            for (const item of list as unknown[]) {
                const input = asRecord(item);
                if (input?.["name"] !== name) continue;
                return (raw(input["value"]) || raw(input["displayValue"])).trim();
            }
        }
        return "";
    }

    private async _checkRecordExists(table: string, recordSysId: string): Promise<void> {
        const rows = await this._readRows(table, `sys_id=${recordSysId}`, "sys_id", 1);
        if (!rows.ok) throw new NotDispatched(`could not check record ${recordSysId} in trigger table ${table}: ${rows.reason}`);
        const found = rows.rows.some(row => raw(row["sys_id"]).toLowerCase() === recordSysId);
        if (!found) throw new NotDispatched(`record ${recordSysId} was not found in trigger table ${table}`);
    }

    private _notDispatched(error: unknown, outcome: FlowTestOutcome, subject: string): FlowTestOutcome {
        if (isPolicyRefusal(error)) throw error;
        const message = error instanceof Error ? error.message : typeof error === "string" ? error : "unknown error";
        outcome.success = false;
        if (outcome.dispatched) {
            // Unexpected failure after the request was sent: the run may have started.
            outcome.errorMessage = `${summarizeRequestError(error)}; the ${subject} test was dispatched, check sys_flow_context before retrying`;
            return outcome;
        }
        outcome.dispatched = false;
        outcome.errorMessage = error instanceof NotDispatched
            ? `${message}; ${subject} was not dispatched`
            : `${summarizeRequestError(error)}; ${subject} was not dispatched`;
        return outcome;
    }

    // ----------------------------------------------------------------
    // Dispatch and outcome
    // ----------------------------------------------------------------

    private async _dispatchAndRead(
        outcome: FlowTestOutcome,
        flow: ResolvedFlow,
        definition: Record<string, unknown>,
        outputMap: Record<string, unknown>,
        common: { shape: FlowTestPayloadShape; timeoutMs: number; pollMs: number; wait: boolean; runOnThread: boolean },
        isSubflow: boolean
    ): Promise<FlowTestOutcome> {
        const subject = isSubflow ? "Subflow" : "Flow";
        const body: Record<string, unknown> = common.shape === "full"
            ? { ...definition, flow: definition, outputMap, runOnThread: common.runOnThread, tracingEnabled: false }
            : { flow: definition, outputMap, runOnThread: common.runOnThread };

        this._logger.info(`Test-running ${isSubflow ? "subflow" : "flow"} ${flow.sysId} (payload ${common.shape})`);
        let response: IHttpResponse<unknown>;
        outcome.dispatched = true;
        try {
            response = await new ProcessFlowRequest(this._instance).post<unknown>(
                "flow/{flow_sys_id}/test",
                { flow_sys_id: flow.sysId },
                { sysparm_transaction_scope: flow.scope },
                body,
                undefined,
                true
            );
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const status = httpStatusFromRequestError(error);
            outcome.success = false;
            outcome.errorMessage = `${subject} test dispatch failed for ${flow.sysId}: ${summarizeRequestError(error)}`
                + (status === undefined ? "; the run may have started, check sys_flow_context before retrying" : "");
            return outcome;
        }

        const result = readProcessFlowResult(response);
        const resultRecord = asRecord(result);
        const classified = this._classifyDispatch(result);
        outcome.rawResponse = result;
        const refusal = this._dispatchRefusal(result);
        if (refusal) {
            outcome.success = false;
            outcome.contextId = classified.contextId;
            const code = resultRecord ? this._errorCode(resultRecord["errorCode"]) : undefined;
            if (code !== undefined) outcome.errorCode = code;
            outcome.errorMessage = `${subject} test dispatch failed for ${flow.sysId}: ${refusal}`
                + (classified.contextId ? ` (flow context ${classified.contextId})` : "");
            return outcome;
        }

        outcome.success = true;
        outcome.errorCode = 0;
        outcome.contextId = classified.contextId;
        outcome.status = classified.status;
        outcome.passed = classified.passed;

        if (!classified.contextId) {
            outcome.contextReadError = "the test endpoint answered no context id; the run cannot be followed";
            if (isSubflow) this._setOutputs(outcome, this._dispatchOutputs(result), definition);
            return outcome;
        }

        const read = await this._followContext(classified.contextId, common, outcome);
        if (read.execution) {
            outcome.execution = read.execution;
            const state = classifyState(read.execution.state, read.execution.errorMessage);
            outcome.status = state.status;
            outcome.passed = state.passed;
        }
        if (read.problem) outcome.contextReadError = read.problem;

        if (isSubflow) {
            let outputs = read.outputs ?? this._dispatchOutputs(result);
            if (!outputs && outcome.status === "completed" && outcome.passed !== false) {
                const runtime = await this._readRuntimeOutputs(classified.contextId);
                outputs = runtime.outputs;
                if (runtime.problem) outcome.outputsReadError = runtime.problem;
            }
            this._setOutputs(outcome, outputs ?? null, definition);
        }
        return outcome;
    }

    /** No answer, a non-empty `errorMessage`, or a non-zero `errorCode`. */
    private _dispatchRefusal(result: unknown): string {
        if (result === undefined || result === null) return "the test endpoint returned no answer";
        const record = asRecord(result);
        if (!record) return "";
        const message = typeof record["errorMessage"] === "string" ? record["errorMessage"].trim() : "";
        if (message) return message;
        const rawCode = record["errorCode"];
        if (rawCode !== undefined && rawCode !== null && rawCode !== 0 && rawCode !== "0" && rawCode !== "") {
            return `the test endpoint returned errorCode ${raw(rawCode) || JSON.stringify(rawCode)}`;
        }
        return "";
    }

    private _errorCode(value: unknown): number | undefined {
        if (typeof value === "number" && Number.isFinite(value)) return value;
        if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
        return undefined;
    }

    /** `result.data` is a bare context id, or an object naming one with an optional state. */
    private _classifyDispatch(result: unknown): DispatchClassification {
        const record = asRecord(result);
        const data = record ? record["data"] : undefined;
        if (typeof data === "string") {
            const id = data.trim();
            return SYS_ID_PATTERN.test(id) ? { contextId: id.toLowerCase(), status: "accepted" } : { status: "accepted" };
        }
        const object = asRecord(data);
        if (!object) return { status: "accepted" };
        let contextId: string | undefined;
        for (const key of ["contextId", "context_id", "sys_id", "execution_id"]) {
            const candidate = raw(object[key]).trim();
            if (SYS_ID_PATTERN.test(candidate)) {
                contextId = candidate.toLowerCase();
                break;
            }
        }
        const state = raw(object["state"] ?? object["status"]).trim().toUpperCase();
        const failed = FAILED_STATES.has(state);
        const completed = booleanFlag(object["completed"]) === true || booleanFlag(object["finished"]) === true
            || failed || PASSED_STATES.has(state);
        const explicit = booleanFlag(object["success"] ?? object["successful"]);
        const passed = failed || explicit === false
            ? false
            : completed && (PASSED_STATES.has(state) || explicit === true) ? true : undefined;
        return { contextId, status: completed ? "completed" : "accepted", passed };
    }

    private _setOutputs(outcome: FlowTestOutcome, outputs: Record<string, unknown> | null, definition: Record<string, unknown>): void {
        outcome.outputs = outputs;
        if (!outputs) return;
        const declared = [definition["outputs"], definition["flowOutputs"]].flatMap(list => (Array.isArray(list) ? list as unknown[] : []));
        outcome.sensitiveOutputs = sensitiveOutputNames(outputs, declared);
    }

    private _dispatchOutputs(result: unknown): Record<string, unknown> | null {
        const data = asRecord(asRecord(result)?.["data"]);
        if (!data) return null;
        return parseJsonObject(data["outputs"]) ?? parseJsonObject(data["outputMap"]);
    }

    /**
     * Read the context once, or with `wait` until it is terminal or the cap passes. Sleeps never
     * exceed the time left, and the run is never cancelled on timeout.
     */
    private async _followContext(
        contextId: string,
        common: { timeoutMs: number; pollMs: number; wait: boolean },
        outcome: FlowTestOutcome
    ): Promise<ContextRead> {
        const deadline = this._now() + common.timeoutMs;
        let reads = 0;
        let last: ContextRead = {};
        let evidence: ContextRead | undefined;
        for (;;) {
            last = await this._readContext(contextId);
            reads++;
            if (last.execution) evidence = last;
            const terminal = last.execution
                ? classifyState(last.execution.state, last.execution.errorMessage).status === "completed"
                : false;
            if (!common.wait || terminal) break;
            const remaining = deadline - this._now();
            if (remaining <= 0) {
                outcome.timedOut = true;
                break;
            }
            await this._sleep(Math.min(common.pollMs, remaining));
        }
        outcome.contextReads = reads;
        // Keep the latest evidence even when a later read failed; report the later failure.
        if (evidence && evidence !== last) return { ...evidence, problem: last.problem };
        return last;
    }

    /** Read the execution context with Table API `GET sys_flow_context/<id>`. Never throws except a refusal. */
    private async _readContext(contextId: string): Promise<ContextRead> {
        let response: IHttpResponse<unknown>;
        try {
            response = await SessionManager.getInstance().getRequest(this._instance).get<unknown>({
                path: `/api/now/table/${CONTEXT_TABLE}/${contextId}`,
                method: "GET",
                headers: { Accept: "application/json" },
                body: null,
                requires: READ_ONLY,
                sensitive: true,
                query: {
                    sysparm_fields: CONTEXT_FIELDS,
                    sysparm_display_value: "false",
                    sysparm_exclude_reference_link: "true"
                }
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const status = httpStatusFromRequestError(error);
            return { problem: `${CONTEXT_TABLE} ${contextId} could not be read${status ? ` (status ${status})` : ""}` };
        }
        const body = asRecord(response?.bodyObject) ?? asRecord(response?.data);
        const record = asRecord(body?.["result"]);
        if (!response || response.status !== 200 || !record) {
            return { problem: `${CONTEXT_TABLE} ${contextId} answered ${response?.status ?? "nothing"} or no record` };
        }
        // Only a persisted row whose own sys_id is the context id is evidence.
        const recordId = raw(record["sys_id"]).toLowerCase();
        if (recordId !== contextId) {
            return { problem: `${CONTEXT_TABLE} answered a row that is not context ${contextId}; not evidence` };
        }
        const state = raw(record["state"]).trim();
        if (!state) return { problem: `${CONTEXT_TABLE} ${contextId} has no state; not evidence` };
        const errorMessage = raw(record["error_message"]).trim() || null;
        const runTime = raw(record["run_time"]).trim();
        const attributes = parseJsonObject(raw(record["attributes"]) || record["attributes"]);
        const outputs = parseJsonObject(record["outputs"])
            ?? parseJsonObject(raw(record["outputs"]))
            ?? parseJsonObject(raw(record["output_data"]))
            ?? parseJsonObject(attributes?.["outputs"])
            ?? null;
        return {
            execution: {
                sysId: recordId,
                state,
                errorMessage,
                runTimeMs: /^\d+$/.test(runTime) ? Number(runTime) : null
            },
            outputs
        };
    }

    /** The test's outputs: `sys_flow_runtime_value` rows of type `output` for this context. */
    private async _readRuntimeOutputs(contextId: string): Promise<{ outputs: Record<string, unknown> | null; problem?: string }> {
        const rows = await this._readRows(RUNTIME_VALUE_TABLE, `context=${contextId}^type=output`, RUNTIME_VALUE_FIELDS, RUNTIME_VALUE_LIMIT);
        if (!rows.ok) return { outputs: null, problem: `could not read ${RUNTIME_VALUE_TABLE}: ${rows.reason}` };
        if (rows.rows.length === 0) return { outputs: null };
        const values: Record<string, unknown> = {};
        for (const row of rows.rows) {
            if (raw(row["context"]).toLowerCase() !== contextId || raw(row["type"]) !== "output") {
                return { outputs: null, problem: `${RUNTIME_VALUE_TABLE} answered a row of another context or type` };
            }
            const map = parseJsonObject(raw(row["value"]));
            if (!map) return { outputs: null, problem: `${RUNTIME_VALUE_TABLE} answered a value that is not a JSON object` };
            for (const [name, entry] of Object.entries(map)) {
                const value = asRecord(entry);
                if (!value || value["hasValue"] !== true || !("value" in value)) continue;
                values[name] = { value: value["value"], displayValue: value["displayValue"] };
            }
        }
        return { outputs: values };
    }

    /** One bounded, read-only Table API GET. Never throws except for a policy refusal. */
    private async _readRows(
        table: string,
        query: string,
        fields: string,
        limit: number
    ): Promise<{ ok: boolean; rows: Array<Record<string, unknown>>; reason: string }> {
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
            const status = httpStatusFromRequestError(error);
            return { ok: false, rows: [], reason: status ? `${table} read failed with status ${status}` : `${table} read failed` };
        }
        const result = asRecord(response?.bodyObject)?.["result"] ?? asRecord(response?.data)?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(result) || result.length > limit) {
            return { ok: false, rows: [], reason: `${table} answered ${response?.status ?? "nothing"} or a malformed result` };
        }
        const records: Array<Record<string, unknown>> = [];
        for (const row of result as unknown[]) {
            const record = asRecord(row);
            if (!record) return { ok: false, rows: [], reason: `${table} answered a malformed row` };
            records.push(record);
        }
        return { ok: true, rows: records, reason: "" };
    }
}
