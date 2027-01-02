import { HTTPRequest } from "../../comm/http/HTTPRequest";
import { isReadOnlyGraphQLDocument } from "../../util/GraphQLDocument";
import { Requirement, Verb } from "../PolicyTypes";

/**
 * Works out what permission an outgoing request needs.
 *
 * NOT keyed on the HTTP verb, because the verb lies in both directions:
 *
 *   - `ApplicationManager.installStoreApplication` and `updateStoreApplication` mutate
 *     via **GET**, and `exportUpdateSet` GETs with `sysparm_delete_when_done=true`.
 *   - `ServiceNowProcessorRequest` **POSTs to read** — syslog tailing is a POST.
 *
 * So "block POST/PUT/DELETE" is simultaneously too loose and too strict. Instead three
 * tiers are joined, strongest first:
 *
 *   1. FLOOR    — matched on path AND query params. Cannot be lowered by anything.
 *   2. DECLARED — `request.requires`, set by the two call sites the default gets wrong.
 *   3. DEFAULT  — GET needs nothing, everything else needs write.
 *
 * The failure modes are asymmetric on purpose. A missing DECLARED entry on a reading
 * POST is a visible false refusal — someone files a bug. A missing FLOOR entry on a
 * mutating GET is a silent hole. That is why mutating GETs live in the floor, which
 * nobody has to remember to opt into, rather than relying on a declaration.
 */

interface FloorRule {
    /** Human-readable, appears in the audit log. */
    readonly why: string;
    readonly verbs: readonly Verb[];
    /**
     * HTTP methods the rule applies to, lowercase. Absent means every method. Set it
     * where the same path is also read with a GET, so the floor does not refuse reads.
     */
    readonly methods?: readonly string[];
    /** `request` is the whole request, for the rules that must read its body (GraphQL). */
    matches(path: string, query: Record<string, unknown>, request: HTTPRequest): boolean;
}

const pathIs = (needle: string) => (path: string) => path.split("?")[0].endsWith(needle);
const pathMatches = (pattern: RegExp) => (path: string) => pattern.test(path.split("?")[0]);

/** An sn_appclient appmanager route, versioned or not, followed by anything but more of its name. */
const appClientRoute = (route: string) =>
    pathMatches(new RegExp(`/api/+sn_appclient/+(?:v\\d+/+)?appmanager/+${route}(?![\\w-])`, "i"));

/**
 * The GraphQL document(s) a request carries, read the way the server could: from the JSON
 * body, from a string body, from form fields, and from a `?query=` parameter. Every source
 * that is present counts, so a read-only JSON body cannot hide a mutation in the URL.
 */
function graphQLPayloadIsReadOnly(payload: unknown): boolean {
    const isReadOnlyOperation = (entry: unknown): boolean =>
        entry !== null && typeof entry === "object" && !Array.isArray(entry)
        && isReadOnlyGraphQLDocument((entry as Record<string, unknown>)["query"]);
    if (Array.isArray(payload)) {
        // A batch: every operation in it must be a read, and an empty batch proves nothing.
        return payload.length > 0 && (payload as unknown[]).every(isReadOnlyOperation);
    }
    return isReadOnlyOperation(payload);
}

/**
 * True only when every GraphQL document the request carries is provably read-only. A
 * missing, non-string or unparsable document is not read-only, so the floor fails closed.
 */
function isReadOnlyGraphQLRequest(request: HTTPRequest): boolean {
    let sources = 0;
    const json: unknown = request.json;
    if (json !== null && json !== undefined) {
        sources++;
        if (!graphQLPayloadIsReadOnly(json)) return false;
    }
    const body: unknown = request.body;
    if (body !== null && body !== undefined && body !== "") {
        sources++;
        let parsed: unknown = body;
        if (typeof body === "string") {
            try {
                parsed = JSON.parse(body) as unknown;
            } catch {
                return false;
            }
        }
        if (!graphQLPayloadIsReadOnly(parsed)) return false;
    }
    const fields: unknown = request.fields;
    if (fields !== null && typeof fields === "object" && Object.keys(fields).length > 0) {
        sources++;
        if (!graphQLPayloadIsReadOnly(fields)) return false;
    }
    const query: unknown = request.query;
    if (query !== null && typeof query === "object" && "query" in query) {
        sources++;
        if (!isReadOnlyGraphQLDocument((query as Record<string, unknown>)["query"])) return false;
    }
    return sources > 0;
}

/** Every method except GET: the debugger reads its breakpoints over the same paths. */
const NOT_GET = ["post", "put", "patch", "delete"] as const;

/**
 * A Table API path for one of `tables` (a regex alternation), versioned or not, followed
 * by `/`, `;`, `#` or the end, so `sys_trigger` does not also catch `sys_trigger_foo`.
 * Case-insensitive and tolerant of doubled slashes, like the App Client routes: these are
 * minimums, so a spelling the server would still route must not become a read.
 */
const tablePath = (tables: string) =>
    pathMatches(new RegExp(`/api/+now/+(?:v\\d+/+)?table/+(?:${tables})(?=[/;?#]|$)`, "i"));

/**
 * A classic UI form for one of `tables` (a regex alternation): `<table>.do` as a whole path
 * segment, followed by `;`, `#` or the end. FormRecordWriter (`nex metadata insert|update`)
 * posts records this way. The list view (`<table>_list.do`) and a longer name
 * (`x_<table>.do`) are other pages, not this form. Not anchored at the root: these are
 * minimums, and a nested spelling the server might still route must not slip through.
 */
const formPath = (tables: string) =>
    pathMatches(new RegExp(`(?:^|/)(?!\\w*_list\\.do)(?:${tables})\\.do(?=[;?#]|$)`, "i"));

/** A form submit that deletes the record (MetadataFormWriter.delete): it schedules nothing. */
const isFormDelete = (q: Record<string, unknown>) => q["sys_action"] === "sysverb_delete";

/**
 * Tables that descend from `sysauto` (Scheduled Job) without the `sysauto_` prefix, read
 * from sysauto's full descendant tree (34 tables) on one Australia-release PDI
 * (dev206299). Prefixed descendants are matched by pattern. A table added to the
 * hierarchy later, by a plugin or by a customer (`u_`, `x_`), is not caught until it is
 * listed here.
 */
const SCHEDULED_JOB_TABLES = [
    "sn_itom_tag_policy",
    "discovery_schedule",
    "wf_workflow_schedule",
    "scheduled_data_import",
    "scheduled_import_set",
    "scheduled_data_export",
    "sys_atf_schedule",
    "sys_flow_trigger_auto_script",
    "sys_api_stats_script",
    "sys_broadcast_message",
    "cert_audit",
    "promin_job",
    "ml_training_request_schedule",
    "cds_client_schedule",
    "sys_error_agg_schedule",
    "cmdb_policy_scheduled_job",
    "sn_cmdb_ws_reconcile_duplicate_template_schedule",
    "sys_cs_timer_event",
] as const;

/** The scheduler's runtime rows, the sysauto base, every `sysauto_*` table and the list above. */
const SCHEDULED_TABLES = `sys_trigger|sysauto(?:_\\w+)?|${SCHEDULED_JOB_TABLES.join("|")}`;

/**
 * Un-lowerable minimums.
 *
 * Every entry here exists because the tier-3 default would get it wrong. Adding a new
 * mutating endpoint that travels as a GET means adding a row here — there is no way to
 * detect that statically, so it is called out in the contribution checklist and the
 * audit log is the backstop.
 */
const FLOOR: readonly FloorRule[] = [
    {
        why: "background script execution",
        verbs: ["execute"],
        matches: (p) => pathIs("/sys.scripts.do")(p),
    },
    // Flow Designer's Test and Debug run the flow for real: its actions create and
    // update records and can call out. The tier-3 default only says write, which left
    // `--deny-execute` letting them through. Breakpoint changes and cancel are not
    // here: they run nothing new, and cancel must stay possible under deny-execute.
    {
        why: "flow designer test run",
        verbs: ["execute"],
        methods: NOT_GET,
        matches: (p) => pathMatches(/\/api\/now\/processflow\/(?:flow|action\/action_types)\/[^/]+\/test\/?$/)(p),
    },
    // An ATF suite run through the CI/CD API. A single test, started through the TestExecutorAjax processor,
    // declares execute and write; the suite run was a plain POST, so it was only a write and --deny-execute let
    // it through, though that flag is documented as refusing ATF runs. A suite runs logic somebody else wrote.
    {
        why: "automated test suite run",
        // Both: a caller that declares the request a read must not lower it to execute alone.
        verbs: ["write", "execute"],
        methods: NOT_GET,
        // The endpoint also answers at its versioned address, /api/sn_cicd/v1/testsuite/run.
        matches: (p) => pathMatches(/\/api\/+sn_cicd\/+(?:v\d+\/+)?testsuite\/+run(?![\w-])/i)(p),
    },
    // Import submissions can immediately execute active transform scripts. A caller's
    // read declaration must not lower either permission. Status GETs stay readable.
    {
        why: "import set load",
        verbs: ["write", "execute"],
        methods: NOT_GET,
        matches: (p) => pathMatches(/\/api\/+now\/+(?:v\d+\/+)?import\/+[a-z_][a-z0-9_]*(?:\/|$)/i)(p),
    },
    {
        why: "flow designer debug run",
        verbs: ["execute"],
        methods: NOT_GET,
        matches: (p) => pathMatches(/\/api\/now\/processflow\/debug\/(?:start|command)\//)(p),
    },
    // Publishing a flow or subflow (FlowPublisher) compiles its runtime snapshot and arms its
    // trigger, which runs server-side logic after the request: the same reasoning as the
    // scheduled-job rules, and the script path (FlowManager.publishFlow) already needs
    // execute. So `--deny-execute` blocks publishing. Anchored at the end so the definition
    // read (`GET /processflow/flow/<id>`) and other sub-resources stay as they were; tolerant
    // of doubled slashes, a version segment and case, since these are minimums.
    {
        why: "flow designer publish (snapshot or subflow) — arms a trigger that runs server-side logic",
        verbs: ["write", "execute"],
        methods: ["post"],
        matches: (p) => pathMatches(/\/api\/+now\/+(?:v\d+\/+)?processflow\/+flow\/+[^/]+\/+(?:snapshot|subflow)\/*$/i)(p),
    },
    // Saving a custom action definition (ActionDesigner, NSE-134) writes its steps, and a
    // step can be a script step: the save is writing code. Anchored at the end so the
    // definition read (GET of the same path), `/test` (its own rule above) and
    // `/step_instances` keep their classification; PUT only, since that is the save verb.
    {
        why: "flow designer custom action definition save — carries script steps",
        verbs: ["write", "execute"],
        methods: ["put"],
        matches: (p) => pathMatches(/\/api\/+now\/+(?:v\d+\/+)?processflow\/+action\/+action_types\/+[^/]+\/*$/i)(p),
    },
    {
        why: "flow and action activation (wfa_fluent/activate_flows) — arms triggers that run server-side logic",
        verbs: ["write", "execute"],
        methods: ["post"],
        matches: (p) => pathMatches(/\/api\/+now\/+(?:v\d+\/+)?wfa_fluent\/+activate_flows\/*$/i)(p),
    },
    // NOTE: /xmlhttp.do is deliberately NOT a floor rule, even though the most
    // destructive call in the library (Application.uninstall) goes through it. The same
    // endpoint is used to READ — syslog tailing POSTs to it — and a floor rule cannot be
    // lowered, so listing it here would refuse `nex log` with no way to correct it.
    // Coverage instead comes from three narrower places: the sysparm_delete_all rule
    // below catches the uninstall, the tier-3 default makes every other POST a write,
    // and the two callers that read or execute through it declare so explicitly.
    // The App Client starts installs, updates, repairs and plugin changes with GETs, on
    // both the unversioned path and /v1/. Matching one spelling left the other a read. The
    // routes are those of the sn_appclient appmanager REST API (sys_ws_operation, read on an Australia instance).
    // Not anchored at the end, and case-insensitive: these are minimums, so a spelling the
    // server would still route (a trailing ;param, a doubled slash) must not become a read.
    {
        why: "store application install (issued as a GET)",
        verbs: ["write"],
        matches: (p) => appClientRoute("app/+install")(p),
    },
    {
        why: "store application update (issued as a GET)",
        verbs: ["write"],
        matches: (p) => appClientRoute("app/+update")(p),
    },
    {
        why: "store application repair (issued as a GET)",
        verbs: ["write"],
        matches: (p) => appClientRoute("app/+repair")(p),
    },
    {
        why: "plugin activation, repair or rollback, demo data load or store sync (issued as a GET)",
        verbs: ["write"],
        matches: (p) => appClientRoute("(?:plugin/+(?:activate|repair|rollback)|loadDemoData|sync_apps)")(p),
    },
    // The user a session acts as. Elevating a role (/impersonate/role) is not this.
    {
        why: "user impersonation (changes who a session is)",
        verbs: ["write"],
        methods: NOT_GET,
        matches: (p) => pathMatches(/\/api\/+now\/+(?:v\d+\/+)?ui\/+impersonate\/+(?!role(?:[/;?#]|$))[^/;?#]+/i)(p),
    },
    {
        why: "update set retrieve, preview or commit (CICD API)",
        verbs: ["write"],
        methods: NOT_GET,
        matches: (p) => pathMatches(/\/api\/+sn_cicd\/+(?:v\d+\/+)?update_set(?=[/;?#]|$)/i)(p),
    },
    // Scheduled jobs: sys_trigger, sysauto and every table under it. Persisting or
    // changing one outlives the request that made it, so any non-GET is a write whatever
    // a caller declares. Reading them changes nothing: InstanceHealth reads sys_trigger
    // for stuck jobs, and must keep working read-only.
    //
    // Inserting or changing one also needs execute, because every schedule can run
    // server-side code: sysauto itself defines `condition` (a script) and `conditional`,
    // so all its descendants inherit a script that runs on the schedule, on top of the
    // `script` of sys_trigger and sysauto_script and the pre- and post-import scripts of
    // Scheduled Data Import. Splitting the tables by whether they define a script column
    // was wrong for that reason. This also closes BackgroundScriptExecutor's sys_trigger
    // fallback at the wire; that method already asserts execute and write before it
    // POSTs, so nothing it permits is refused here.
    //
    // DELETE stays at write: removing a job runs nothing, and cleaning one up must stay
    // possible under --deny-execute, as cancelling a flow debug run does. The trade-off:
    // under --deny-execute a schedule cannot be disabled with PATCH active=false, because
    // the same PATCH could change its script or condition. It can be deleted instead.
    {
        why: "scheduled job (sys_trigger or a sysauto table) — persisting a job outlives the request that made it",
        verbs: ["write"],
        methods: NOT_GET,
        matches: (p) => tablePath(SCHEDULED_TABLES)(p),
    },
    {
        why: "scheduled job — inserting or changing one schedules server-side script (its condition or script)",
        verbs: ["execute"],
        methods: ["post", "put", "patch"],
        matches: (p) => tablePath(SCHEDULED_TABLES)(p),
    },
    // The same tables through their classic form. Only POST: a GET of the form is a read.
    // A form delete stays at the POST default (write), as a Table API DELETE does, so a
    // job can still be removed with its update-set capture under --deny-execute.
    {
        why: "scheduled job form submit — inserting or changing one schedules server-side script",
        verbs: ["write", "execute"],
        methods: ["post"],
        matches: (p, q) => formPath(SCHEDULED_TABLES)(p) && !isFormDelete(q),
    },
    // GraphQL: one endpoint for reads and writes, so the verb says nothing and the body
    // decides. Flow Designer's edit-lock status read is a POST `query`, and must pass a
    // read-only policy; every flow patch and lock change is a `mutation`. No `methods`:
    // a GET carrying `?query=mutation ...` is a write too. Anything the document check
    // cannot prove is a read, including a missing or unparsable body, is a write, and a
    // `requires: READ_ONLY` declaration cannot lower this. Flow patches need write only;
    // a draft runs nothing.
    {
        why: "GraphQL document that is not provably a read-only query",
        verbs: ["write"],
        matches: (p, _q, request) =>
            pathMatches(/\/api\/+now\/+graphql(?=[/;?#]|$)/i)(p) && !isReadOnlyGraphQLRequest(request),
    },
    // Rolling back a script run or a delete rewrites records. Narrow, as for sysparm_delete_all: /xmlhttp.do also serves
    // reads. Write only: it runs no caller code, and undoing must stay possible under --deny-execute.
    {
        why: "rollback worker (AJAXRollbackWorker) reverts recorded writes",
        verbs: ["write"],
        matches: (p, q) => pathMatches(/(?:^|\/)xmlhttp\.do(?=[;/?#]|$)/i)(p) && q["sysparm_processor"] === "AJAXRollbackWorker",
    },
    {
        why: "sysparm_delete_all",
        verbs: ["write"],
        matches: (_p, q) => "sysparm_delete_all" in q,
    },
    {
        why: "sysparm_delete_when_done",
        verbs: ["write"],
        matches: (_p, q) => {
            const value = q["sysparm_delete_when_done"];
            if (value === undefined) {
                return false;
            }
            // Only primitives are meaningful here; an object would stringify to
            // "[object Object]" and match, which would be a false positive.
            const text = typeof value === "string" || typeof value === "number" || typeof value === "boolean"
                ? String(value)
                : "";
            return text.toLowerCase() !== "false" && text.length > 0;
        },
    },
];

function normalizeQuery(request: HTTPRequest): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const query = request.query as Record<string, unknown> | null | undefined;
    if (query && typeof query === "object") {
        for (const [key, value] of Object.entries(query)) {
            out[key] = value;
        }
    }
    // Some callers put parameters in `fields` (form-encoded) rather than the query
    // string — Application.uninstall sends sysparm_delete_all that way.
    const fields = request.fields as Record<string, unknown> | null | undefined;
    if (fields && typeof fields === "object") {
        for (const [key, value] of Object.entries(fields)) {
            if (!(key in out)) {
                out[key] = value;
            }
        }
    }
    return out;
}

/**
 * The spellings of a path a floor rule is checked against: as given, and as it will be sent.
 * The request goes out as `new URL(path, instanceUrl)`, which resolves `.` and `..` segments
 * and turns `\` into `/`; the server may decode percent-escapes and drop `;param` path
 * parameters from any segment. Checking only the raw text
 * let `/api/sn_appclient/./appmanager/app/install` through as a read. Either spelling
 * matching is enough, so normalizing can only ever add floor matches, never remove one.
 */
function pathSpellings(path: string): string[] {
    const spellings = new Set([path]);
    const [pathPart, ...rest] = path.split("?");
    const suffix = rest.length ? `?${rest.join("?")}` : "";
    let decoded = pathPart;
    try {
        decoded = decodeURIComponent(pathPart);
    } catch {
        // A malformed escape is sent as-is; the raw and URL-resolved spellings still apply.
    }
    const withoutParams = (text: string) => text.replace(/;[^/]*/g, "");
    for (const candidate of [pathPart, decoded, withoutParams(pathPart), withoutParams(decoded)]) {
        try {
            spellings.add(new URL(candidate.replace(/\\/g, "/"), "http://policy.invalid").pathname + suffix);
        } catch {
            // Not resolvable as a URL path; the raw spelling is still checked.
        }
    }
    return [...spellings];
}

/** Matched floor rules, for the audit log and for tests. */
export function floorFor(request: HTTPRequest): { verbs: Verb[]; reasons: string[] } {
    const paths = pathSpellings(typeof request.path === "string" ? request.path : "");
    const query = normalizeQuery(request);

    const method = (request.method ?? "get").toLowerCase();

    const verbs = new Set<Verb>();
    const reasons: string[] = [];
    for (const rule of FLOOR) {
        if (rule.methods && !rule.methods.includes(method)) {
            continue;
        }
        if (paths.some((path) => rule.matches(path, query, request))) {
            rule.verbs.forEach((v) => verbs.add(v));
            reasons.push(rule.why);
        }
    }
    return { verbs: [...verbs], reasons };
}

/** Tier 3. GET is assumed to read; anything else is assumed to write. */
function verbDefault(method: string | null | undefined): Verb[] {
    const verb = (method ?? "get").toLowerCase();
    return verb === "get" ? [] : ["write"];
}

/**
 * The joined requirement for a request.
 *
 * DECLARED replaces the default when present, but the floor is unioned in afterwards so
 * a declaration can correct a wrong default without ever lowering a floor entry.
 */
export function classify(request: HTTPRequest): Requirement & { reasons: string[] } {
    const declared = request.requires;
    const base: readonly Verb[] = declared ? declared.verbs : verbDefault(request.method);
    const target = declared?.target ?? "instance";

    const { verbs: floorVerbs, reasons } = floorFor(request);

    const verbs = new Set<Verb>(base);
    floorVerbs.forEach((v) => verbs.add(v));

    return {
        verbs: [...verbs],
        // A floor match is always about the instance, whatever the caller declared —
        // otherwise declaring `target: "local"` would be a way to opt out of the floor.
        target: floorVerbs.length > 0 ? "instance" : target,
        reasons,
    };
}
