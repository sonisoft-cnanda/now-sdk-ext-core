import { XMLParser, XMLValidator } from "fast-xml-parser";
import { ServiceNowInstance } from "../ServiceNowInstance";
import { Logger } from "../../util/Logger";
import { SessionManager } from "../../comm/http/SessionManager";
import { IHttpResponse } from "../../comm/http/IHttpResponse";
import { READ_ONLY } from "../../policy/PolicyTypes";
import { isPolicyRefusal } from "../../policy/PolicyRefusal";
import { WorkingSetManager } from "../updateset/WorkingSetManager";
import { UpdateSetManager } from "../updateset/UpdateSetManager";
import type { UpdateSetSummary } from "../updateset/WorkingSetModels";
import { updateName } from "../metadata/internal/MetadataUpdateNames";
import { isFlowSysId } from "./authoring/FlowAuthoringModels";
import type { FlowVersionRecord } from "./FlowVersions";

/** Default number of `sys_update_xml` reads. */
export const DEFAULT_FLOW_CAPTURE_POLLS = 14;
/** Default wait between two reads, in ms; 14 x 1500 ms outlasts the 10 s capture job. */
export const DEFAULT_FLOW_CAPTURE_POLL_DELAY_MS = 1500;
/** Rows the cross-set search keeps; one more is read to detect truncation. */
export const FLOW_CAPTURE_ELSEWHERE_LIMIT = 50;

const UPDATE_XML_TABLE = "sys_update_xml";
const UPDATE_XML_FIELDS = "sys_id,name,action,update_set,payload";
const INTENDED_LIMIT = 10;
const MAX_POLLS = 100;
const MAX_POLL_DELAY_MS = 60000;
const MAX_PAYLOAD_LENGTH = 10 * 1024 * 1024;
const CAPTURE_ACTION = "INSERT_OR_UPDATE";
const IN_PROGRESS = "in progress";

/**
 * Outcome of {@link FlowCaptureVerifier.verify}.
 * - `captured`: a row in the intended set carries the flow sys_id and the expected version sys_id.
 * - `stale`: the intended set holds the flow's row, but it points at another version (or is not an insert/update).
 * - `misrouted`: no captured row in the intended set, and a row in another set carries the expected version.
 * - `missing`: nothing about the flow in the intended set after every poll.
 * - `unavailable`: `sys_update_xml` could not be read, or answered malformed rows; see `reason`.
 */
export type FlowCaptureStatus = "captured" | "stale" | "misrouted" | "missing" | "unavailable";

/** The update set a flow write will be captured in, proven before the first write by {@link FlowCaptureVerifier.resolveContext}. */
export interface FlowCaptureContext {
    /** Persisted preference (`WorkingSetManager.getWorkingSet`), read back from `sys_update_set`. */
    intended: { sysId: string; name: string; state: string; application: string };
    /** Session's effective selection (`UpdateSetManager.getCurrentUpdateSet`). */
    effective: { sysId: string; name: string };
    aligned: true;
}

/** Options for {@link FlowCaptureVerifier.verify}. */
export interface FlowCaptureOptions {
    /** The flow's sys_id (32 lowercase hex characters). */
    flowSysId: string;
    /** The version row the save created, for example `FlowVersions.createVerified(...).version.sysId`. */
    versionSysId: FlowVersionRecord["sysId"];
    /** The intended set: `FlowCaptureContext.intended.sysId`, resolved before the first write. */
    updateSetSysId: string;
    /**
     * Verify a publish instead of a save: a row counts as captured when its payload carries this
     * `master_snapshot` (and the action is INSERT_OR_UPDATE), whatever its `version_record` says.
     *
     * Needed because a publish re-captures the flow when the snapshot is written, before the
     * `Activate/Publish` version row exists, and creating that version row captures nothing: on
     * dev528548 the captured payload kept the previous Autosave id in `version_record` for over two
     * minutes while the record pointed at the publish version. `versionSysId` is still validated and
     * reported.
     */
    masterSnapshotSysId?: string;
    /** Reads of the intended set; 1 to 100, default 14. */
    polls?: number;
    /** Wait between reads in ms; 0 to 60000, default 1500. */
    pollDelayMs?: number;
    /** Search other sets for the flow's rows (first, every second and last attempt); default true. */
    locateElsewhere?: boolean;
    /** Injected in unit tests so no test waits on the clock. */
    sleep?: (ms: number) => Promise<void>;
}

/** One `sys_update_xml` row about the flow, raw values. */
export interface FlowCaptureRow {
    sysId: string;
    name: string;
    action: string;
    /** The row's `update_set` sys_id. */
    updateSet: string;
    /** The set's display name, when the read returned it. */
    updateSetName?: string;
    /** The `version_record` inside the payload's `<sys_hub_flow>`, when the payload parsed and names the flow. */
    versionRecord?: string;
}

/** Another update set holding rows whose name contains the flow sys_id. */
export interface FlowCaptureElsewhereSet {
    sysId: string;
    name: string;
    count: number;
    /** A row in this set carries the flow sys_id and the expected version sys_id (proves misrouting). */
    matchesSavedVersion: boolean;
    records: FlowCaptureRow[];
}

/** Result of the cross-set search (`nameLIKE<flow>`, at most 50 rows). */
export interface FlowCaptureElsewhere {
    /** False when the search could not be read; `updateSets` is then empty. */
    available: boolean;
    /** More than {@link FLOW_CAPTURE_ELSEWHERE_LIMIT} rows matched: coverage is incomplete. */
    truncated: boolean;
    limit: number;
    updateSets: FlowCaptureElsewhereSet[];
    reason?: string;
}

/** What {@link FlowCaptureVerifier.verify} observed. Never thrown: callers report it as `capture`. */
export interface FlowCaptureReport {
    status: FlowCaptureStatus;
    flowSysId: string;
    updateSetSysId: string;
    expectedVersionSysId: string;
    /** Reads of the intended set made, including the one that decided the status. */
    attempts: number;
    /** Rows in the intended set that prove capture (only when `captured`). */
    records: FlowCaptureRow[];
    /** Rows in the intended set about the flow that do not point at the expected version. */
    staleRecords?: FlowCaptureRow[];
    elsewhere?: FlowCaptureElsewhere;
    /** Why the status is `unavailable`. */
    reason?: string;
    /** One sentence for a human, for every status but `captured`. */
    diagnosis?: string;
}

/**
 * Why a capture call was refused.
 * - `invalid_input`: an argument failed validation; nothing was sent.
 * - `evidence_unavailable`: the working set, the update set or the session's selection could not be read.
 * - `default_update_set`: the intended set is a Default set (or no set is selected).
 * - `update_set_closed`: the intended set is not `in progress`.
 * - `capture_context_not_aligned`: the persisted preference and the session's effective selection differ.
 */
export type FlowCaptureErrorCode = "invalid_input" | "evidence_unavailable" | "default_update_set" |
    "update_set_closed" | "capture_context_not_aligned";

/** Identifiers that explain a {@link FlowCaptureError}. Each value is checked before it is kept. */
export interface FlowCaptureErrorDetail {
    intendedUpdateSet?: string;
    effectiveUpdateSet?: string;
    state?: string;
}

const STATES = new Set(["in progress", "complete", "ignore"]);

function safeDetail(detail?: FlowCaptureErrorDetail): FlowCaptureErrorDetail | undefined {
    if (!detail) return undefined;
    const safe: FlowCaptureErrorDetail = {};
    if (isFlowSysId(detail.intendedUpdateSet)) safe.intendedUpdateSet = detail.intendedUpdateSet;
    if (isFlowSysId(detail.effectiveUpdateSet)) safe.effectiveUpdateSet = detail.effectiveUpdateSet;
    if (detail.state !== undefined) safe.state = STATES.has(detail.state) ? detail.state : "unknown";
    return Object.keys(safe).length ? safe : undefined;
}

const MESSAGES: Record<FlowCaptureErrorCode, string> = {
    invalid_input: "invalid input; nothing was sent",
    evidence_unavailable: "the working set or the current update set could not be read",
    default_update_set: "the current update set is a Default set; select an In progress set first",
    update_set_closed: "the current update set is not In progress",
    capture_context_not_aligned: "the saved update-set preference and the session's current update set differ"
};

/** A capture context was refused or could not be read. Messages carry codes, never caller values. */
export class FlowCaptureError extends Error {
    public readonly detail?: FlowCaptureErrorDetail;

    public constructor(public readonly code: FlowCaptureErrorCode, detail?: FlowCaptureErrorDetail, cause?: unknown) {
        super(`Flow capture: ${code}: ${MESSAGES[code]}`, cause === undefined ? undefined : { cause });
        this.name = "FlowCaptureError";
        this.detail = safeDetail(detail);
    }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

/** Raw value of a `sysparm_display_value=all` cell (`{display_value, value}`), or a scalar string. */
function rawCell(value: unknown): string | undefined {
    if (typeof value === "string") return value;
    const record = asRecord(value);
    if (record && typeof record["value"] === "string") return record["value"];
    return undefined;
}

function displayCell(value: unknown): string | undefined {
    const record = asRecord(value);
    return record && typeof record["display_value"] === "string" ? record["display_value"] : undefined;
}

const DOCTYPE = /<!(DOCTYPE|ENTITY)/i;

const PAYLOAD_PARSER = new XMLParser({
    preserveOrder: true,
    // Attributes are read only for the element's `action`; see collectFlowElements.
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    processEntities: false,
    htmlEntities: false,
    parseTagValue: false,
    trimValues: true,
    ignoreDeclaration: true,
    ignorePiTags: true
});

/** Text directly inside a preserveOrder element (its `#text` children, CDATA included). */
function nodeText(children: unknown): string {
    if (!Array.isArray(children)) return "";
    return (children as unknown[])
        .map(child => asRecord(child)?.["#text"])
        .map(text => (typeof text === "string" || typeof text === "number" ? String(text) : ""))
        .join("");
}

/**
 * Every `sys_hub_flow` element that carries the whole record, at any depth of a preserveOrder tree.
 *
 * Elements with `action="UPDATE"` are left out: they are partial field updates the platform appends
 * to the same payload. On dev528548, publishing a flow that had been test-run added
 * `<sys_hub_flow action="UPDATE"><sys_id>..</sys_id><latest_snapshot>..</latest_snapshot>` after the
 * full `INSERT_OR_UPDATE` element; counting it made every such capture unreadable.
 */
function collectFlowElements(nodes: unknown, found: unknown[][]): void {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes as unknown[]) {
        const record = asRecord(node);
        if (!record) continue;
        const action = asRecord(record[":@"])?.["@_action"];
        for (const [tag, children] of Object.entries(record)) {
            if (tag === "#text" || tag === ":@") continue;
            if (tag === "sys_hub_flow" && action !== "UPDATE") found.push(Array.isArray(children) ? (children as unknown[]) : []);
            collectFlowElements(children, found);
        }
    }
}

/**
 * Read the flow sys_id and the version pointer from a `sys_hub_flow` update-set payload.
 *
 * Sends nothing. Parses with `fast-xml-parser`, entity processing disabled, and reads the direct
 * `<sys_id>`, `<version_record>` and `<master_snapshot>` children of the single `<sys_hub_flow>` element (a missing
 * child reads as `''`).
 *
 * @returns null for a non-string, a payload over 10 MB, a DOCTYPE or ENTITY declaration, XML that
 *   does not validate, more or fewer than one full `sys_hub_flow` element (partial `action="UPDATE"`
 *   elements are ignored), or a repeated `sys_id` or
 *   `version_record` child.
 */
export function parseFlowCapturePayload(xml: string): { sysId: string; versionRecord: string; masterSnapshot: string; status: string } | null {
    if (typeof xml !== "string" || xml.length === 0 || xml.length > MAX_PAYLOAD_LENGTH || DOCTYPE.test(xml)) return null;
    let tree: unknown;
    try {
        if (XMLValidator.validate(xml) !== true) return null;
        tree = PAYLOAD_PARSER.parse(xml) as unknown;
    } catch {
        return null;
    }
    const flows: unknown[][] = [];
    collectFlowElements(tree, flows);
    if (flows.length !== 1) return null;
    const fields: Record<string, string> = {};
    for (const child of flows[0]) {
        const record = asRecord(child);
        if (!record) continue;
        for (const [tag, children] of Object.entries(record)) {
            if (tag !== "sys_id" && tag !== "version_record" && tag !== "master_snapshot" && tag !== "status") continue;
            if (Object.prototype.hasOwnProperty.call(fields, tag)) return null;
            fields[tag] = nodeText(children).trim();
        }
    }
    return { sysId: fields["sys_id"] ?? "", versionRecord: fields["version_record"] ?? "", masterSnapshot: fields["master_snapshot"] ?? "", status: fields["status"] ?? "" };
}

/** What a captured row must point at: the saved version, or for a publish the new master snapshot. */
interface CaptureExpectation {
    versionSysId: string;
    /** Empty unless verifying a publish. */
    masterSnapshotSysId: string;
}

interface ParsedRow {
    row: FlowCaptureRow;
    /** Payload names the flow, points at the expected version, and the action is INSERT_OR_UPDATE. */
    matchesVersion: boolean;
}

/** A `sys_update_xml` read: `ok` false with a `reason` when it failed or was malformed (strictNullChecks is off, so no union). */
interface RowsRead {
    ok: boolean;
    rows: ParsedRow[];
    reason: string;
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function setLabel(sysId: string, name?: string): string {
    return name ? `${name} (${sysId})` : sysId;
}

/**
 * Proves which update set a saved flow version was captured in.
 *
 * Flow Designer writes a flow's `sys_update_xml` row (name `sys_hub_flow_<flow>`, type `Flow`) from a
 * deferred job that resolves the user's current set when it runs, not when the save was made, and the
 * row's payload names the current version in `<version_record>`. Callers resolve the intended set with
 * {@link resolveContext} before their first write and call {@link verify} after releasing the safe-edit
 * lock. Nothing here writes: no row is moved, deleted or rewritten, and no save is replayed.
 */
export class FlowCaptureVerifier {
    private _logger: Logger = new Logger("FlowCaptureVerifier");
    private _instance: ServiceNowInstance;

    /** @param instance The instance every read is sent to. */
    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    /**
     * Fix and check the update set a flow write will be captured in. Writes nothing.
     *
     * Reads the persisted preference (`WorkingSetManager.getWorkingSet`: `sys_user` and
     * `sys_user_preference`), the set itself (`WorkingSetManager.getUpdateSet`: `sys_update_set`), and
     * the session's effective selection (`UpdateSetManager.getCurrentUpdateSet`:
     * `GET /api/now/ui/concoursepicker/current`). A Default set is refused for every
     * flow write, not only for copies.
     *
     * @throws FlowCaptureError `default_update_set` (no set selected, or a Default set),
     *   `update_set_closed` (not `in progress`), `capture_context_not_aligned` (the picker and the
     *   preference differ), `evidence_unavailable` (a read failed); a policy refusal unchanged.
     */
    public async resolveContext(): Promise<FlowCaptureContext> {
        const workingSets = new WorkingSetManager(this._instance);
        const preference = await this._evidence(() => workingSets.getWorkingSet());
        if (!preference.updateSet || preference.updateSet === "-") {
            throw new FlowCaptureError("default_update_set");
        }
        if (!isFlowSysId(preference.updateSet)) {
            throw new FlowCaptureError("evidence_unavailable");
        }
        const intended: UpdateSetSummary = await this._evidence(() => workingSets.getUpdateSet(preference.updateSet));
        if (intended.sysId !== preference.updateSet) {
            throw new FlowCaptureError("evidence_unavailable", { intendedUpdateSet: preference.updateSet });
        }
        if (intended.isDefault) {
            throw new FlowCaptureError("default_update_set", { intendedUpdateSet: intended.sysId });
        }
        if (intended.state !== IN_PROGRESS) {
            throw new FlowCaptureError("update_set_closed", { intendedUpdateSet: intended.sysId, state: intended.state });
        }
        const current = await this._evidence(() => new UpdateSetManager(this._instance).getCurrentUpdateSet());
        const effectiveId = current?.sys_id ?? "";
        if (!isFlowSysId(effectiveId)) {
            throw new FlowCaptureError("evidence_unavailable", { intendedUpdateSet: intended.sysId });
        }
        if (effectiveId !== intended.sysId) {
            throw new FlowCaptureError("capture_context_not_aligned", {
                intendedUpdateSet: intended.sysId,
                effectiveUpdateSet: effectiveId
            });
        }
        return {
            intended: { sysId: intended.sysId, name: intended.name, state: intended.state, application: intended.application },
            effective: { sysId: effectiveId, name: current?.name ?? "" },
            aligned: true
        };
    }

    /**
     * Poll the intended set until the flow's row points at the expected version.
     *
     * Each attempt sends `GET /api/now/table/sys_update_xml` with
     * `sysparm_query=update_set=<set>^name=sys_hub_flow_<flow>`, `sysparm_limit=10`,
     * `sysparm_display_value=all`, fields `sys_id,name,action,update_set,payload`. A row is captured
     * when its action is `INSERT_OR_UPDATE` and the payload's single `<sys_hub_flow>` has
     * `<sys_id>` = the flow and `<version_record>` = the expected version. On the first, every second
     * and the last attempt (with `locateElsewhere`) it also sends `sysparm_query=nameLIKE<flow>^ORDERBYDESCsys_updated_on`,
     * `sysparm_limit=51`; only a row in another set that carries the expected version makes the result
     * `misrouted`. Between attempts it waits `pollDelayMs` through `sleep`.
     *
     * @returns a report; never throws for an unreadable or malformed `sys_update_xml` read (`unavailable`).
     * @throws FlowCaptureError `invalid_input` (nothing sent); a policy refusal unchanged.
     */
    public async verify(options: FlowCaptureOptions): Promise<FlowCaptureReport> {
        const { flowSysId, versionSysId, updateSetSysId, polls, pollDelayMs, locateElsewhere, sleep, masterSnapshotSysId } = this._validate(options);
        const expected: CaptureExpectation = { versionSysId, masterSnapshotSysId };
        const captureName = updateName("sys_hub_flow", flowSysId) ?? `sys_hub_flow_${flowSysId}`;
        const base = { flowSysId, updateSetSysId, expectedVersionSysId: versionSysId };
        let stale: FlowCaptureRow[] = [];
        let elsewhere: FlowCaptureElsewhere | undefined;
        let setName: string | undefined;

        for (let attempt = 1; attempt <= polls; attempt++) {
            const read = await this._readRows(`update_set=${updateSetSysId}^name=${captureName}`, INTENDED_LIMIT, flowSysId, expected);
            const invalid = read.ok
                ? read.rows.some(({ row }) => row.name !== captureName || row.updateSet !== updateSetSysId)
                : false;
            if (!read.ok || invalid) {
                const reason = read.ok ? "sys_update_xml returned rows outside the query" : read.reason;
                this._logger.error(`Capture verification of flow ${flowSysId} could not read sys_update_xml: ${reason}`);
                return {
                    ...base, status: "unavailable", attempts: attempt, records: [], reason,
                    ...(stale.length ? { staleRecords: stale } : {}),
                    ...(elsewhere ? { elsewhere } : {}),
                    diagnosis: this._diagnosis("unavailable", base, setName, stale, elsewhere, reason)
                };
            }
            setName = read.rows.map(({ row }) => row.updateSetName).find(Boolean) ?? setName;
            const matched = read.rows.filter(entry => entry.matchesVersion).map(entry => entry.row);
            stale = read.rows.filter(entry => !entry.matchesVersion).map(entry => entry.row);
            if (matched.length) {
                this._logger.info(`Flow ${flowSysId} version ${versionSysId} captured in ${updateSetSysId} on attempt ${attempt}`);
                return { ...base, status: "captured", attempts: attempt, records: matched };
            }
            if (locateElsewhere && (attempt === polls || attempt % 2 === 1)) {
                elsewhere = await this._findElsewhere(flowSysId, expected, updateSetSysId);
                if (elsewhere.updateSets.some(set => set.matchesSavedVersion)) {
                    this._logger.warn(`Flow ${flowSysId} version ${versionSysId} was captured outside ${updateSetSysId}`);
                    return {
                        ...base, status: "misrouted", attempts: attempt, records: [],
                        ...(stale.length ? { staleRecords: stale } : {}),
                        elsewhere,
                        diagnosis: this._diagnosis("misrouted", base, setName, stale, elsewhere)
                    };
                }
            }
            if (attempt < polls && pollDelayMs > 0) {
                await sleep(pollDelayMs);
            }
        }

        const status: FlowCaptureStatus = stale.length ? "stale" : "missing";
        this._logger.warn(`Flow ${flowSysId} version ${versionSysId} not captured in ${updateSetSysId} after ${polls} attempt(s): ${status}`);
        return {
            ...base, status, attempts: polls, records: [],
            ...(stale.length ? { staleRecords: stale } : {}),
            ...(elsewhere ? { elsewhere } : {}),
            diagnosis: this._diagnosis(status, base, setName, stale, elsewhere)
        };
    }

    private _validate(options: FlowCaptureOptions): Required<FlowCaptureOptions> {
        if (!options || !isFlowSysId(options.flowSysId) || !isFlowSysId(options.versionSysId) || !isFlowSysId(options.updateSetSysId) ||
            (options.masterSnapshotSysId !== undefined && !isFlowSysId(options.masterSnapshotSysId))) {
            throw new FlowCaptureError("invalid_input");
        }
        const polls = options.polls ?? DEFAULT_FLOW_CAPTURE_POLLS;
        const pollDelayMs = options.pollDelayMs ?? DEFAULT_FLOW_CAPTURE_POLL_DELAY_MS;
        const locateElsewhere = options.locateElsewhere ?? true;
        const sleep = options.sleep ?? defaultSleep;
        if (!Number.isSafeInteger(polls) || polls < 1 || polls > MAX_POLLS ||
            !Number.isSafeInteger(pollDelayMs) || pollDelayMs < 0 || pollDelayMs > MAX_POLL_DELAY_MS ||
            typeof locateElsewhere !== "boolean" || typeof sleep !== "function") {
            throw new FlowCaptureError("invalid_input");
        }
        return {
            flowSysId: options.flowSysId,
            versionSysId: options.versionSysId,
            updateSetSysId: options.updateSetSysId,
            masterSnapshotSysId: options.masterSnapshotSysId ?? "",
            polls, pollDelayMs, locateElsewhere, sleep
        };
    }

    /** Run a context read; a policy refusal passes unchanged, any other failure is `evidence_unavailable`. */
    private async _evidence<T>(read: () => Promise<T>): Promise<T> {
        try {
            return await read();
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            throw new FlowCaptureError("evidence_unavailable", undefined, error);
        }
    }

    /** `nameLIKE<flow>` across every set, at most 50 rows kept, grouped by set; the intended set is left out. */
    private async _findElsewhere(flowSysId: string, expected: CaptureExpectation, intendedSet: string): Promise<FlowCaptureElsewhere> {
        const read = await this._readRows(`nameLIKE${flowSysId}^ORDERBYDESCsys_updated_on`, FLOW_CAPTURE_ELSEWHERE_LIMIT + 1, flowSysId, expected);
        if (!read.ok || read.rows.some(({ row }) => !row.name.includes(flowSysId))) {
            return { available: false, truncated: false, limit: FLOW_CAPTURE_ELSEWHERE_LIMIT, updateSets: [],
                reason: read.ok ? "sys_update_xml returned rows outside the query" : read.reason };
        }
        const truncated = read.rows.length > FLOW_CAPTURE_ELSEWHERE_LIMIT;
        const bySet = new Map<string, FlowCaptureElsewhereSet>();
        for (const { row, matchesVersion } of read.rows.slice(0, FLOW_CAPTURE_ELSEWHERE_LIMIT)) {
            if (!row.updateSet || row.updateSet === intendedSet) continue;
            const entry = bySet.get(row.updateSet) ??
                { sysId: row.updateSet, name: row.updateSetName ?? "", count: 0, matchesSavedVersion: false, records: [] };
            entry.count += 1;
            entry.matchesSavedVersion = entry.matchesSavedVersion || matchesVersion;
            entry.records.push(row);
            bySet.set(row.updateSet, entry);
        }
        return { available: true, truncated, limit: FLOW_CAPTURE_ELSEWHERE_LIMIT, updateSets: [...bySet.values()] };
    }

    /** One bounded, read-only `sys_update_xml` read; never throws except for a policy refusal. */
    private async _readRows(query: string, limit: number, flowSysId: string, expected: CaptureExpectation): Promise<RowsRead> {
        let response: IHttpResponse<unknown>;
        try {
            response = await SessionManager.getInstance().getRequest(this._instance).get<unknown>({
                path: `/api/now/table/${UPDATE_XML_TABLE}`,
                method: "GET",
                headers: { Accept: "application/json" },
                body: null,
                requires: READ_ONLY,
                sensitive: true,
                query: {
                    sysparm_query: query,
                    sysparm_limit: String(limit),
                    sysparm_display_value: "all",
                    sysparm_fields: UPDATE_XML_FIELDS,
                    sysparm_exclude_reference_link: "true"
                }
            });
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const status = /status:? (\d{3})/i.exec(error instanceof Error ? error.message : "")?.[1];
            return { ok: false, rows: [], reason: status ? `sys_update_xml read failed with status ${status}` : "sys_update_xml read failed" };
        }
        const rows = asRecord(response?.bodyObject)?.["result"] ?? asRecord(response?.data)?.["result"];
        if (!response || response.status !== 200 || !Array.isArray(rows) || rows.length > limit) {
            return { ok: false, rows: [], reason: `sys_update_xml answered ${response?.status ?? "nothing"} or a malformed result` };
        }
        const parsed: ParsedRow[] = [];
        const seen = new Set<string>();
        for (const value of rows as unknown[]) {
            const record = asRecord(value);
            const sysId = rawCell(record?.["sys_id"]);
            const name = rawCell(record?.["name"]);
            const action = rawCell(record?.["action"]);
            const updateSet = rawCell(record?.["update_set"]);
            const payload = record?.["payload"] === undefined || record?.["payload"] === null ? "" : rawCell(record?.["payload"]);
            if (!isFlowSysId(sysId) || seen.has(sysId) || name === undefined || action === undefined ||
                updateSet === undefined || payload === undefined) {
                return { ok: false, rows: [], reason: "sys_update_xml answered a malformed row" };
            }
            seen.add(sysId);
            const meta = parseFlowCapturePayload(payload);
            const aboutFlow = meta !== null && meta.sysId === flowSysId;
            const row: FlowCaptureRow = { sysId, name, action, updateSet };
            const setName = displayCell(record?.["update_set"]);
            if (setName) row.updateSetName = setName;
            if (aboutFlow && meta.versionRecord) row.versionRecord = meta.versionRecord;
            const pointsAtExpected = expected.masterSnapshotSysId
                // A republish keeps the same snapshot sys_id (dev528548), and an edit after a publish is
                // captured with that id and status=draft, so the status must say published too.
                ? meta?.masterSnapshot === expected.masterSnapshotSysId && meta?.status === "published"
                : meta?.versionRecord === expected.versionSysId;
            parsed.push({ row, matchesVersion: aboutFlow && pointsAtExpected && action === CAPTURE_ACTION });
        }
        return { ok: true, rows: parsed, reason: "" };
    }

    /** One sentence, ids and set names only. */
    private _diagnosis(status: Exclude<FlowCaptureStatus, "captured">,
        base: { flowSysId: string; updateSetSysId: string; expectedVersionSysId: string },
        setName: string | undefined, stale: FlowCaptureRow[], elsewhere: FlowCaptureElsewhere | undefined, reason?: string): string {
        const target = setLabel(base.updateSetSysId, setName);
        const version = base.expectedVersionSysId;
        const others = elsewhere?.updateSets ?? [];
        const otherCount = others.reduce((sum, set) => sum + set.count, 0);
        const staleVersions = [...new Set(stale.map(row => row.versionRecord).filter(Boolean))].join(", ") || "unknown";
        const capNote = elsewhere?.truncated
            ? ` The cross-set search reached its ${elsewhere.limit}-row cap, so coverage is incomplete.`
            : "";
        const kept = " No save was replayed and no update XML was moved, deleted or rewritten.";
        switch (status) {
            case "unavailable":
                return `Content was saved (version ${version}), but capture could not be verified in ${target}: ${reason ?? "sys_update_xml could not be read"}.` +
                    `${kept} Inspect sys_update_xml before exporting.`;
            case "misrouted": {
                const destinations = others.filter(set => set.matchesSavedVersion).map(set => setLabel(set.sysId, set.name)).join(", ");
                const staleNote = stale.length ? ` ${target} still holds a row pointing at version ${staleVersions}.` : "";
                return `Content was saved (version ${version}), but its update XML was captured in ${destinations} instead of ${target}.` +
                    `${staleNote}${kept} Check the update-set selection before exporting.`;
            }
            case "stale": {
                const otherNote = others.length
                    ? ` ${otherCount} row(s) naming the flow are in ${others.map(set => setLabel(set.sysId, set.name)).join(", ")}; they do not prove this save was routed elsewhere.`
                    : "";
                return `Content was saved (version ${version}), but ${target} only holds update XML pointing at version ${staleVersions}.` +
                    `${otherNote}${capNote} Capture is asynchronous; re-check before completing or exporting the set.${kept}`;
            }
            default:
                return others.length
                    ? `Content was saved (version ${version}), but no update XML for the flow is in ${target}. ${otherCount} row(s) naming the flow are in ` +
                        `${others.map(set => setLabel(set.sysId, set.name)).join(", ")}; they may be historical captures and do not prove this save was routed elsewhere.` +
                        `${capNote} Capture is asynchronous; re-check before completing or exporting the set.${kept}`
                    : `Content was saved (version ${version}), but no update XML named sys_hub_flow_${base.flowSysId} was found in ${target}` +
                        `${elsewhere?.available ? ` or by nameLIKE${base.flowSysId}` : ""}.${capNote} Inspect sys_update_xml for the flow sys_id before completing the set.${kept}`;
        }
    }
}
