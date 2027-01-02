/**
 * Requirement classification.
 *
 * The cases that matter are the ones where the HTTP verb lies. Gating on the verb was
 * considered and rejected because it fails in BOTH directions — mutations that travel
 * as GET, and reads that travel as POST — and each of those is represented here.
 */

import { describe, it, expect } from "@jest/globals";
import { classify, floorFor } from "../../../src/policy/internal/Classify";
import { HTTPRequest } from "../../../src/comm/http/HTTPRequest";
import { READ_ONLY } from "../../../src/policy/PolicyTypes";

const req = (over: Partial<HTTPRequest>): HTTPRequest => ({
    path: "/api/now/table/incident",
    headers: null,
    body: null,
    query: null,
    ...over,
});

describe("tier 3 — verb default", () => {
    it("treats GET as needing nothing", () => {
        expect(classify(req({ method: "GET" })).verbs).toEqual([]);
    });

    it.each(["POST", "PUT", "DELETE", "post"])("treats %s as a write", (method) => {
        expect(classify(req({ method })).verbs).toEqual(["write"]);
    });

    it("defaults to GET when no method is given", () => {
        expect(classify(req({})).verbs).toEqual([]);
    });
});

describe("tier 1 — floor, for mutations the verb hides", () => {
    it("catches store app install, which is issued as a GET", () => {
        const r = req({ method: "GET", path: "/api/sn_appclient/appmanager/app/install" });
        expect(classify(r).verbs).toEqual(["write"]);
    });

    it("catches store app update, also a GET", () => {
        const r = req({ method: "GET", path: "/api/sn_appclient/appmanager/app/update" });
        expect(classify(r).verbs).toEqual(["write"]);
    });

    it.each([
        "/api/sn_appclient/appmanager/app/repair",
        "/api/sn_appclient/v1/appmanager/app/repair",
        "/api/sn_appclient/v1/appmanager/app/install",
        "/api/sn_appclient/v1/appmanager/app/update",
        "/api/sn_appclient/v1/appmanager/plugin/activate",
        "/api/sn_appclient/appmanager/plugin/repair",
        "/api/sn_appclient/v1/appmanager/plugin/rollback",
        "/api/sn_appclient/v1/appmanager/loadDemoData",
        "/api/sn_appclient/v1/appmanager/sync_apps",
        "/api/sn_appclient/v1/appmanager/app/repair?app_id=abc&version=1.0.0",
        "/api/sn_appclient/appmanager/app/install;x=1?app_id=abc",
        "/api/sn_appclient/appmanager/app/install/",
        "/api/sn_appclient/appmanager/app/install#x",
        "/api/sn_appclient//appmanager/app//repair",
        "/API/SN_APPCLIENT/V1/APPMANAGER/APP/REPAIR",
        // Resolved by new URL() before sending, or decoded by the server.
        "/api/sn_appclient/./appmanager/app/repair",
        "/api/sn_appclient/v1/../appmanager/app/install?app_id=abc",
        "/api\\sn_appclient\\appmanager\\app\\repair",
        "/api/sn_appclient/appmanager/app/%72epair",
        "/api/sn_appclient/appmanager;v=1/app/repair",
        "/api;x/sn_appclient/appmanager/app/install?app_id=abc",
    ])("catches the App Client's mutating GET %s, versioned or not", (path) => {
        expect(classify(req({ method: "GET", path })).verbs).toEqual(["write"]);
    });

    it.each([
        "/api/sn_appclient/v1/appmanager/app/abc123",
        "/api/sn_appclient/v1/appmanager/progress/abc123",
        "/api/sn_appclient/v1/appmanager/installations",
        "/api/sn_appclient/v1/appmanager/plugin/com.snc.x",
        "/api/sn_appclient/v1/appmanager/app/installations",
        "/api/sn_appclient/v1/appmanager/app/repair_info",
    ])("leaves the App Client's reads, such as %s, as reads", (path) => {
        expect(classify(req({ method: "GET", path })).verbs).toEqual([]);
    });

    it("checks every floor rule against the path as it will be sent, not only as written", () => {
        expect(classify(req({ method: "POST", path: "/x/../sys.scripts.do" })).verbs).toContain("execute");
        expect(classify(req({ method: "DELETE", path: "/api/now/./table/sys_trigger/abc" })).verbs).toEqual(["write"]);
        expect(floorFor(req({ method: "DELETE", path: "/api/now/./table/sys_trigger/abc" })).reasons.join()).toMatch(/sys_trigger/);
        // A malformed escape cannot be decoded; the raw and URL-resolved spellings still apply.
        expect(classify(req({ method: "GET", path: "/api/sn_appclient/./appmanager/app/repair%" })).verbs).toEqual(["write"]);
    });

    it("catches sysparm_delete_all wherever it rides", () => {
        // Application.uninstall sends this in `fields`, not the query string.
        const inFields = req({ method: "POST", path: "/xmlhttp.do", fields: { sysparm_delete_all: "true" } });
        expect(floorFor(inFields).reasons).toContain("sysparm_delete_all");

        const inQuery = req({ method: "GET", path: "/anything", query: { sysparm_delete_all: "true" } });
        expect(classify(inQuery).verbs).toEqual(["write"]);
    });

    it("catches sysparm_delete_when_done on an otherwise read-shaped export", () => {
        const r = req({ method: "GET", path: "/export_base_update_set.do", query: { sysparm_delete_when_done: "true" } });
        expect(classify(r).verbs).toEqual(["write"]);
    });

    it("does not fire on sysparm_delete_when_done=false", () => {
        const r = req({ method: "GET", path: "/export_base_update_set.do", query: { sysparm_delete_when_done: "false" } });
        expect(classify(r).verbs).toEqual([]);
    });

    it("requires execute for background scripts", () => {
        expect(classify(req({ method: "POST", path: "/sys.scripts.do" })).verbs).toContain("execute");
    });

    it("requires write and execute for a sys_trigger insert — a scheduled script outlives the request", () => {
        const r = req({ method: "POST", path: "/api/now/table/sys_trigger" });
        expect(classify(r).verbs.sort()).toEqual(["execute", "write"]);
        expect(floorFor(r).reasons.join()).toMatch(/sys_trigger/);
    });
});

describe("tier 1 — scheduled jobs (NSE-28)", () => {
    const SYS_ID = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
    const T = "/api/now/table";
    const WRITE_WHY = "scheduled job (sys_trigger or a sysauto table) — persisting a job outlives the request that made it";
    const EXECUTE_WHY = "scheduled job — inserting or changing one schedules server-side script (its condition or script)";
    const FORM_WHY = "scheduled job form submit — inserting or changing one schedules server-side script";

    // sysauto defines `condition`, a script, so every table under it can run code on its
    // schedule — not only those with a `script` column of their own.
    const SCHEDULED = [
        "sys_trigger",
        "sysauto",
        "sysauto_script",
        "sysauto_report",
        "sysauto_template",
        "scheduled_data_import",
        "sys_cs_timer_event",
        "discovery_schedule",
        "sn_itom_tag_policy",
        "sys_atf_schedule",
        "sn_cmdb_ws_reconcile_duplicate_template_schedule",
    ];

    describe.each(SCHEDULED)("%s", (table) => {
        // Reading scheduled jobs changes nothing; InstanceHealth reads sys_trigger for stuck jobs.
        it.each([
            `${T}/${table}`,
            `${T}/${table}/${SYS_ID}`,
            `${T}/${table}?sysparm_query=active=true&sysparm_limit=100`,
            `/api/now/v2/table/${table}`,
            `/${table}.do?sys_id=${SYS_ID}`,
        ])("is a read for GET %s", (path) => {
            const r = req({ method: "GET", path });
            expect(classify(r).verbs).toEqual([]);
            expect(floorFor(r).reasons).toEqual([]);
        });

        it.each([
            ["POST", `${T}/${table}`],
            ["PUT", `${T}/${table}/${SYS_ID}`],
            ["PATCH", `${T}/${table}/${SYS_ID}`],
        ])("is execute and write for %s %s", (method, path) => {
            const r = req({ method, path });
            expect(classify(r).verbs.sort()).toEqual(["execute", "write"]);
            expect(floorFor(r).verbs.sort()).toEqual(["execute", "write"]);
            expect(floorFor(r).reasons).toEqual([WRITE_WHY, EXECUTE_WHY]);
        });

        // Deleting a job runs nothing, and cleanup must stay possible under --deny-execute.
        it("is write alone for DELETE", () => {
            const r = req({ method: "DELETE", path: `${T}/${table}/${SYS_ID}` });
            expect(classify(r).verbs).toEqual(["write"]);
            expect(floorFor(r).verbs).toEqual(["write"]);
            expect(floorFor(r).reasons).toEqual([WRITE_WHY]);
        });

        it("is execute and write for a POST to its classic form", () => {
            const r = req({ method: "POST", path: `/${table}.do`, requires: READ_ONLY });
            expect(classify(r).verbs.sort()).toEqual(["execute", "write"]);
            expect(floorFor(r).reasons).toEqual([FORM_WHY]);
        });
    });

    it("a declaration cannot talk a scheduled-job insert down to a read", () => {
        for (const table of ["sys_trigger", "scheduled_data_import", "sysauto_report"]) {
            const r = req({ method: "POST", path: `${T}/${table}`, requires: READ_ONLY });
            expect(classify(r).verbs.sort()).toEqual(["execute", "write"]);
        }
    });

    it.each([
        "/api/now/./table/sys_trigger",
        "/api/now/table/./sys_trigger",
        "/api/now/x/../table/sys_trigger",
        "/api/now/table/sys_trigger;x=1",
        "/api/now/table;x=1/sys_trigger",
        "/api/now/table/sys_trigger;x=1/" + "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
        "/api/now/table/sys_%74rigger",
        "/api/now//table//sys_trigger",
        "/API/NOW/TABLE/SYS_TRIGGER",
        "/api/now/v1/table/sys_trigger",
        "/api/now/v2/table/sysauto_script",
        "/api/now/./table/sysauto_script;x=1",
        "/api/now/table/./scheduled_data_import",
        "/api/now/table/sysauto_template;x=1",
        "/api/now/table/sn_itom_tag_policy;x=1",
    ])("floors the respelled POST %s", (path) => {
        expect(classify(req({ method: "POST", path, requires: READ_ONLY })).verbs.sort()).toEqual(["execute", "write"]);
    });

    it.each([
        "/sysauto_script.do",
        "/sysauto_script.do?sys_id=-1",
        "/sysauto_script.do;x=1",
        "/sysauto_script.do#x",
        "//sysauto_script.do",
        "/SYSAUTO_SCRIPT.DO",
        "/./sysauto_script.do",
        "/x/../sysauto_script.do",
        "/sysauto_%73cript.do",
        "/sys_trigger.do",
        "/sysauto.do",
        "/sysauto_report.do",
        "/scheduled_data_import.do",
        "/sn_itom_tag_policy.do",
    ])("floors the form POST %s", (path) => {
        const r = req({ method: "POST", path, requires: READ_ONLY });
        expect(classify(r).verbs.sort()).toEqual(["execute", "write"]);
        expect(floorFor(r).reasons).toEqual([FORM_WHY]);
    });

    it("floors a nested form spelling the server might still route", () => {
        expect(classify(req({ method: "POST", path: "/foo/sysauto_script.do" })).verbs.sort()).toEqual(["execute", "write"]);
    });

    it("leaves a form delete at write, as a Table API DELETE is, so a job can still be removed under deny-execute", () => {
        for (const extra of [{ fields: { sys_action: "sysverb_delete" } }, { query: { sys_action: "sysverb_delete" } }]) {
            const r = req({ method: "POST", path: "/sysauto_script.do", ...extra });
            expect(classify(r).verbs).toEqual(["write"]);
        }
        // Any other form action still needs execute.
        expect(classify(req({ method: "POST", path: "/sysauto_script.do", fields: { sys_action: "sysverb_update" } })).verbs.sort())
            .toEqual(["execute", "write"]);
    });

    // Other pages with a scheduled table's name in them, and other tables' forms.
    it.each([
        "/sysauto_script_list.do",
        "/sys_trigger_list.do",
        "/scheduled_data_import_list.do",
        "/x_sysauto_script.do",
        "/u_sys_trigger.do",
        "/sysautomatic.do",
        "/sys_trigger_x.do",
        "/sysauto_script.doc",
        "/sys_dictionary.do",
        "/sys_choice.do",
        "/sys_script_include.do",
        "/slushbucket.do",
        "/v_cluster_transaction_list.do",
    ])("leaves a POST to %s at the default", (path) => {
        expect(floorFor(req({ method: "POST", path })).reasons).toEqual([]);
        expect(classify(req({ method: "POST", path, requires: READ_ONLY })).verbs).toEqual([]);
    });

    // Made-up tables that only share a prefix with a scheduled-job table.
    it.each([
        `${T}/sys_trigger_x`,
        `${T}/sys_trigger_x/${SYS_ID}`,
        `${T}/sysautomatic`,
        `${T}/sysautomatic/${SYS_ID}`,
        `${T}/discovery_schedule_x`,
        `${T}/x_sys_trigger`,
    ])("does not catch %s", (path) => {
        expect(floorFor(req({ method: "POST", path })).reasons).toEqual([]);
        expect(classify(req({ method: "POST", path, requires: READ_ONLY })).verbs).toEqual([]);
    });
});

describe("tier 1 — automated test suite runs", () => {
    // A suite run is a POST, so the default made it a write only and --deny-execute let it through.
    it.each([
        ["by sys_id", "/api/sn_cicd/testsuite/run"],
        ["with a trailing slash", "/api/sn_cicd/testsuite/run/"],
        ["with a doubled slash", "/api//sn_cicd/testsuite/run"],
        ["at the versioned address", "/api/sn_cicd/v1/testsuite/run"],
        ["in another case", "/api/sn_cicd/TestSuite/Run"],
    ])("requires execute and write for a suite run %s", (_name, path) => {
        const r = req({ method: "POST", path, query: { test_suite_sys_id: "bfd1455b53001310b6d61901a0490e0c" } });
        expect(classify(r).verbs.sort()).toEqual(["execute", "write"]);
        expect(floorFor(r).reasons).toEqual(["automated test suite run"]);
    });

    it("requires write and execute for import submissions but not status reads", () => {
        for (const path of ["/api/now/import/u_people", "/api/now/v1/import/u_people/insertMultiple"]) {
            expect(classify(req({ method: "POST", path, requires: READ_ONLY })).verbs.sort()).toEqual(["execute", "write"]);
            expect(classify(req({ method: "GET", path })).verbs).toEqual([]);
        }
        expect(classify(req({ method: "POST", path: "/api/now/import_data/u_people" })).verbs).toEqual(["write"]);
    });

    it("cannot be lowered by a caller that declares the run a read", () => {
        const r = req({ method: "POST", path: "/api/sn_cicd/testsuite/run", requires: READ_ONLY });
        expect(classify(r).verbs.sort()).toEqual(["execute", "write"]);
    });

    it("leaves reading a run's progress and results alone", () => {
        expect(classify(req({ method: "GET", path: "/api/sn_cicd/progress/abc" })).verbs).toEqual([]);
        expect(classify(req({ method: "GET", path: "/api/sn_cicd/testsuite/results/abc" })).verbs).toEqual([]);
        expect(floorFor(req({ method: "POST", path: "/api/sn_cicd/testsuite/runner" })).reasons).toEqual([]);
    });
});

describe("a Store search travels as a POST and is a read", () => {
    it("needs nothing when the caller declares it, and no floor stops that", () => {
        const r = req({ method: "POST", path: "/api/sn_appclient/appmanager/apps", requires: READ_ONLY });
        expect(classify(r).verbs).toEqual([]);
        expect(floorFor(r).reasons).toEqual([]);
    });

    it("is still a write when undeclared, and an install is a write whatever is declared", () => {
        expect(classify(req({ method: "POST", path: "/api/sn_appclient/appmanager/apps" })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "GET", path: "/api/sn_appclient/appmanager/app/install", requires: READ_ONLY })).verbs).toEqual(["write"]);
    });
});

describe("tier 1 — flow designer test and debug runs", () => {
    const PF = "/api/now/processflow";
    const ID = "bfd1455b53001310b6d61901a0490e0c";
    const CTX = "2774cd1398401310e30e42f7cfb620a1";

    // These run the flow for real, so they need execute as well as the default write.
    it.each([
        ["flow test", `${PF}/flow/${ID}/test`, "flow designer test run"],
        ["action test", `${PF}/action/action_types/${ID}/test`, "flow designer test run"],
        ["debug start", `${PF}/debug/start/flow-object`, "flow designer debug run"],
        ["step over", `${PF}/debug/command/${CTX}/STEP_OVER`, "flow designer debug run"],
        ["resume", `${PF}/debug/command/${CTX}/RESUME`, "flow designer debug run"],
        ["skip all", `${PF}/debug/command/${CTX}/SKIP_ALL`, "flow designer debug run"],
    ])("requires execute and write for a %s POST", (_name, path, why) => {
        const r = req({ method: "POST", path });
        expect(classify(r).verbs.sort()).toEqual(["execute", "write"]);
        expect(floorFor(r).reasons).toEqual([why]);
    });

    // The debugger reads its breakpoints over the same paths; a floor must not refuse a GET.
    it.each([
        `${PF}/debug/allowed-breakpoints/${CTX}`,
        `${PF}/debug/breakpoints/${CTX}`,
        `${PF}/operations/flow/context/${CTX}`,
        `${PF}/flow/${ID}`,
        `${PF}/debug/command/${CTX}/STEP_OVER`,
    ])("needs nothing for GET %s", (path) => {
        expect(classify(req({ method: "GET", path })).verbs).toEqual([]);
    });

    // Changing breakpoints and cancelling run nothing new. Cancel has to stay possible
    // under --deny-execute, so these are only the default write.
    it.each([
        ["set breakpoints", `${PF}/debug/breakpoints/${CTX}`],
        ["cancel", `${PF}/operations/flow/context/${CTX}/cancel`],
        ["copy", `${PF}/flow/${ID}/copy`],
    ])("leaves a %s POST at write", (_name, path) => {
        const r = req({ method: "POST", path });
        expect(classify(r).verbs).toEqual(["write"]);
        expect(floorFor(r).reasons).toEqual([]);
    });

    it("matches the method in any case", () => {
        expect(classify(req({ method: "post", path: `${PF}/flow/${ID}/test` })).verbs).toContain("execute");
    });

    it("does not fire on a path that only contains a test segment further up", () => {
        const r = req({ method: "POST", path: `${PF}/flow/${ID}/test/extra` });
        expect(classify(r).verbs).toEqual(["write"]);
    });
});

describe("tier 2 — declared", () => {
    it("lets a reading POST say so, which is what keeps `nex log` working", () => {
        // SyslogReader tails via a POST to the AJAX processor. Without this the default
        // classes it a write and every log tail is refused.
        const r = req({ method: "POST", path: "/xmlhttp.do", requires: READ_ONLY });
        expect(classify(r).verbs).toEqual([]);
    });

    it("lets a caller declare execute where the default would say write", () => {
        const r = req({
            method: "POST",
            path: "/xmlhttp.do",
            requires: { verbs: ["execute", "write"], target: "instance" },
        });
        expect(classify(r).verbs).toEqual(expect.arrayContaining(["execute", "write"]));
    });

    it("carries the declared target through", () => {
        const r = req({ method: "PUT", requires: { verbs: ["write"], target: "local" } });
        expect(classify(r).target).toBe("local");
    });

    it.each(["AJAXProgressStatusChecker", "AJAXActionSecurity"])(
        "keeps %s processor POSTs read-only",
        (processor) => {
            const r = req({
                method: "POST",
                path: "/xmlhttp.do",
                fields: { sysparm_processor: processor },
                requires: READ_ONLY,
            });
            expect(classify(r).verbs).toEqual([]);
        },
    );

    it("classifies the transaction kill POST as an instance write", () => {
        const result = classify(req({
            method: "POST",
            path: "/v_cluster_transaction_list.do",
            fields: { sysparm_checked_items: "22222222222222222222222222222222" },
        }));
        expect(result.verbs).toEqual(["write"]);
        expect(result.target).toBe("instance");
    });
});

describe("the floor cannot be lowered", () => {
    it("a declaration cannot talk a mutating GET down to a read", () => {
        const r = req({
            method: "GET",
            path: "/api/sn_appclient/appmanager/app/install",
            requires: READ_ONLY,
        });
        expect(classify(r).verbs).toEqual(["write"]);
    });

    it("a declaration cannot move a floor match off the instance", () => {
        // Otherwise `target: "local"` would be a way to opt out of the gate entirely.
        const r = req({
            method: "POST",
            path: "/sys.scripts.do",
            requires: { verbs: [], target: "local" },
        });
        const result = classify(r);
        expect(result.target).toBe("instance");
        expect(result.verbs).toContain("execute");
    });

    it("unions floor with declared rather than replacing either", () => {
        const r = req({
            method: "POST",
            path: "/sys.scripts.do",
            requires: { verbs: ["write"], target: "instance" },
        });
        expect(classify(r).verbs).toEqual(expect.arrayContaining(["execute", "write"]));
    });
});

describe("reasons", () => {
    it("reports why the floor fired, for the audit log", () => {
        const r = req({ method: "POST", path: "/sys.scripts.do" });
        expect(floorFor(r).reasons).toContain("background script execution");
    });

    it("is empty when no floor rule matched", () => {
        expect(floorFor(req({ method: "GET" })).reasons).toEqual([]);
    });
});

describe("GraphQL — the body decides, and it fails closed (NSE-113)", () => {
    const GRAPHQL = "/api/now/graphql";
    const FLOW_ID = "46ab7fd593d51b10aacd7bfdfaba108d";
    // Real documents from the Phase 0 spike (flow-probe/wire.jsonl, dev528548).
    const SAFE_EDIT_READ = `query {global {snFlowDesigner {safeEdit(safeEditInput:{read:"${FLOW_ID}"}){status{canUserEdit currentEditor}}}}}`;
    const SAFE_EDIT_DELETE = `mutation {global {snFlowDesigner {safeEdit(safeEditInput:{delete:"${FLOW_ID}"}){deleteResult{deleteSuccess id}}}}}`;
    const SAFE_EDIT_UPSERT = `mutation {global {snFlowDesigner {safeEdit(safeEditInput:{upsert:{flowId:"${FLOW_ID}" lastUpdated:"2026-12-21 04:14:07"}}){status{canUserEdit currentEditor clientFlowStale}}}}}`;
    const FLOW_PATCH = `mutation { global { snFlowDesigner { flow(flowPatch: {flowId: "${FLOW_ID}", stages: {insert: [{stageId: "cce1a46f-01e0-440a-a0fa-4dd5b863500e", label: "Spike stage", value: "spike_stage", type: "standard", duration: "1970-01-01 00:00:00", ancestorArrPos: "0", flow: "${FLOW_ID}", alwaysShow: true, order: 1, componentIndexes: [1], states: [{label: "Pending - has not started", name: "pending"}, {label: "In progress", name: "in_progress"}, {label: "Skipped", name: "skipped"}, {label: "Completed", name: "complete"}, {label: "Error", name: "error"}]}]}}) { id stages { inserts { sysId } } } } } }`;

    /** What GraphQLRequest.query / mutate build. */
    const gql = (document: unknown, over: Partial<HTTPRequest> = {}): HTTPRequest =>
        req({ method: "post", path: GRAPHQL, json: { query: document, variables: {} } as object, ...over });

    const FLOOR_REASON = "GraphQL document that is not provably a read-only query";

    it("graphql_query_with_read_only_declaration_needs_nothing", () => {
        const result = classify(gql(SAFE_EDIT_READ, { requires: READ_ONLY }));
        expect(result.verbs).toEqual([]);
        expect(result.reasons).toEqual([]);
    });

    it("a plain query is not floored, so only the POST default applies without a declaration", () => {
        expect(floorFor(gql("query { global { a } }")).verbs).toEqual([]);
        expect(classify(gql("query { global { a } }")).verbs).toEqual(["write"]);
    });

    it("graphql_mutation_needs_write", () => {
        const result = classify(gql("mutation { global { a } }"));
        expect(result.verbs).toEqual(["write"]);
        expect(result.reasons).toEqual([FLOOR_REASON]);
    });

    it("graphql_mutation_declared_read_only_still_needs_write", () => {
        const result = classify(gql(SAFE_EDIT_DELETE, { requires: READ_ONLY }));
        expect(result.verbs).toEqual(["write"]);
        expect(result.target).toBe("instance");
        // Nor can a local target move it off the instance.
        expect(classify(gql(SAFE_EDIT_DELETE, { requires: { verbs: [], target: "local" } })).target).toBe("instance");
    });

    it("graphql_missing_body_needs_write", () => {
        const declared = { requires: READ_ONLY };
        expect(classify(req({ method: "post", path: GRAPHQL, ...declared })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "post", path: GRAPHQL, body: "{not json", ...declared })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "post", path: GRAPHQL, json: { variables: {} }, ...declared })).verbs).toEqual(["write"]);
        expect(classify(gql(42, declared)).verbs).toEqual(["write"]);
        expect(classify(gql(null, declared)).verbs).toEqual(["write"]);
        expect(classify(req({ method: "post", path: GRAPHQL, json: [], ...declared })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "get", path: GRAPHQL })).verbs).toEqual(["write"]);
    });

    it("reads a document from a JSON string body", () => {
        const read = JSON.stringify({ query: SAFE_EDIT_READ, variables: {} });
        const write = JSON.stringify({ query: SAFE_EDIT_DELETE, variables: {} });
        expect(classify(req({ method: "post", path: GRAPHQL, body: read, requires: READ_ONLY })).verbs).toEqual([]);
        expect(classify(req({ method: "post", path: GRAPHQL, body: write, requires: READ_ONLY })).verbs).toEqual(["write"]);
    });

    it("graphql_mutation_keyword_inside_string_is_a_read", () => {
        const doc = 'query { global { a(note: "mutation { delete }") { b } } }';
        expect(classify(gql(doc, { requires: READ_ONLY })).verbs).toEqual([]);
    });

    it("graphql_comment_hiding_mutation_is_ignored", () => {
        const doc = "# mutation { delete }\nquery { global { a } }";
        expect(classify(gql(doc, { requires: READ_ONLY })).verbs).toEqual([]);
        // ...and a comment cannot hide a real mutation either.
        expect(classify(gql("# query\nmutation { a }", { requires: READ_ONLY })).verbs).toEqual(["write"]);
    });

    it("a query named mutation is treated as a write (fails closed)", () => {
        expect(classify(gql("query mutation { a }", { requires: READ_ONLY })).verbs).toEqual(["write"]);
        expect(classify(gql("subscription { a }", { requires: READ_ONLY })).verbs).toEqual(["write"]);
        expect(classify(gql("query { a ", { requires: READ_ONLY })).verbs).toEqual(["write"]);
    });

    it("graphql_batch_with_one_mutation_needs_write", () => {
        const batch = [{ query: SAFE_EDIT_READ }, { query: SAFE_EDIT_DELETE }];
        expect(classify(req({ method: "post", path: GRAPHQL, json: batch, requires: READ_ONLY })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "post", path: GRAPHQL, body: JSON.stringify(batch), requires: READ_ONLY })).verbs)
            .toEqual(["write"]);
        const reads = [{ query: SAFE_EDIT_READ }, { query: "{ a }" }];
        expect(classify(req({ method: "post", path: GRAPHQL, json: reads, requires: READ_ONLY })).verbs).toEqual([]);
    });

    it.each(["/api/now//graphql", "/API/NOW/graphql", "/api/now/graphql;x", "/api/now/graphql/", "/api/now/graphql?x=1"])(
        "graphql_path_spellings: %s",
        (path) => {
            expect(classify(gql(SAFE_EDIT_DELETE, { path, requires: READ_ONLY })).verbs).toEqual(["write"]);
            expect(classify(gql(SAFE_EDIT_READ, { path, requires: READ_ONLY })).verbs).toEqual([]);
        },
    );

    it("graphql_like_path_is_not_matched", () => {
        const r = gql(SAFE_EDIT_DELETE, { path: "/api/now/graphql_other", requires: READ_ONLY });
        expect(floorFor(r).verbs).toEqual([]);
        expect(classify(r).verbs).toEqual([]);
    });

    it("graphql_get_with_mutation_in_query_param_needs_write", () => {
        const r = req({ method: "GET", path: GRAPHQL, query: { query: SAFE_EDIT_DELETE } });
        expect(classify(r).verbs).toEqual(["write"]);
        const read = req({ method: "GET", path: GRAPHQL, query: { query: SAFE_EDIT_READ } });
        expect(classify(read).verbs).toEqual([]);
    });

    it("a read-only JSON body cannot hide a mutation in the query string", () => {
        const r = gql(SAFE_EDIT_READ, { query: { query: SAFE_EDIT_DELETE }, requires: READ_ONLY });
        expect(classify(r).verbs).toEqual(["write"]);
    });

    it("classifies the spike's real documents", () => {
        expect(classify(gql(SAFE_EDIT_READ, { requires: READ_ONLY })).verbs).toEqual([]);
        for (const doc of [SAFE_EDIT_DELETE, SAFE_EDIT_UPSERT, FLOW_PATCH]) {
            expect(classify(gql(doc, { requires: READ_ONLY })).verbs).toEqual(["write"]);
            expect(classify(gql(doc)).verbs).toEqual(["write"]);
        }
    });

    it("the rollback worker needs write, whatever it declares, and other xmlhttp.do reads do not", () => {
        const worker = (extra: object) => req({ method: "POST", path: "/xmlhttp.do", requires: READ_ONLY, ...extra });
        expect(classify(worker({ fields: { sysparm_processor: "AJAXRollbackWorker", sysparm_name: "start" } })).verbs).toEqual(["write"]);
        expect(classify(worker({ query: { sysparm_processor: "AJAXRollbackWorker" }, method: "GET" })).verbs).toEqual(["write"]);
        for (const processor of ["AJAXProgressStatusChecker", "SyslogReader"]) expect(classify(worker({ fields: { sysparm_processor: processor } })).verbs).toEqual([]);
    });

    it("a flow patch needs write only, not execute", () => {
        expect(classify(gql(FLOW_PATCH)).verbs).toEqual(["write"]);
    });
});
