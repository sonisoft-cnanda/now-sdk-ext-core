/**
 * Classification of the flow authoring endpoints added by NSE-114 and NSE-125.
 * They rely on the tier-3 verb default (write); no floor rule is involved.
 * The publish endpoints of NSE-130 are the exception: floor rules require write and execute.
 * So is the custom action definition save of NSE-134 (PUT action/action_types/<id>).
 */

import { describe, it, expect } from "@jest/globals";
import { classify } from "../../../src/policy/internal/Classify";
import { HTTPRequest } from "../../../src/comm/http/HTTPRequest";

const req = (over: Partial<HTTPRequest>): HTTPRequest => ({
    path: "/api/now/table/incident",
    headers: null,
    body: null,
    query: null,
    ...over,
});

describe("flow authoring endpoints", () => {
    it("POST /api/now/processflow/versioning/create_version is write only", () => {
        const r = classify(req({ method: "post", path: "/api/now/processflow/versioning/create_version",
            query: { sysparm_transaction_scope: "global" } }));
        expect(r.verbs).toEqual(["write"]);
        expect(r.target).toBe("instance");
    });

    it("POST /api/now/processflow/flow (create shell) is write only", () => {
        const r = classify(req({ method: "post", path: "/api/now/processflow/flow",
            query: { param_only_properties: "true", sysparm_transaction_scope: "global" } }));
        expect(r.verbs).toEqual(["write"]);
    });

    it("DELETE /api/now/table/sys_hub_flow/<id> is write only", () => {
        const r = classify(req({ method: "delete", path: "/api/now/table/sys_hub_flow/a96b7fd593d51b10aacd7bfdfaba1062" }));
        expect(r.verbs).toEqual(["write"]);
    });

    it("the sys_hub_flow_version read needs nothing", () => {
        const r = classify(req({ method: "get", path: "/api/now/table/sys_hub_flow_version",
            query: { sysparm_query: "flow=a96b7fd593d51b10aacd7bfdfaba1062^ORDERBYDESCsys_updated_on" } }));
        expect(r.verbs).toEqual([]);
    });
});

describe("flow publish endpoints (NSE-130): floor rules need write and execute", () => {
    const FLOW = "a96b7fd593d51b10aacd7bfdfaba1062";
    const both = (r: { verbs: readonly string[] }) => expect([...r.verbs].sort()).toEqual(["execute", "write"]);

    it("POST /processflow/flow/<id>/snapshot needs write and execute", () => {
        const r = classify(req({ method: "post", path: `/api/now/processflow/flow/${FLOW}/snapshot`, json: { id: FLOW } }));
        both(r);
        expect(r.target).toBe("instance");
        expect(r.reasons.join(" ")).toMatch(/publish/);
    });

    it("POST /processflow/flow/<id>/subflow with the scope parameter needs write and execute", () => {
        both(classify(req({ method: "post", path: `/api/now/processflow/flow/${FLOW}/subflow`,
            query: { sysparm_transaction_scope: "global" } })));
    });

    it("POST /wfa_fluent/activate_flows needs write and execute", () => {
        both(classify(req({ method: "post", path: "/api/now/wfa_fluent/activate_flows", json: { flows: [], actions: [] } })));
    });

    it("the definition GET stays a read, with or without a scope", () => {
        expect(classify(req({ method: "get", path: `/api/now/processflow/flow/${FLOW}` })).verbs).toEqual([]);
        expect(classify(req({ method: "get", path: `/api/now/processflow/flow/${FLOW}`,
            query: { sysparm_transaction_scope: "global" } })).verbs).toEqual([]);
    });

    it("a doubled slash, a trailing slash, a version segment or upper case still matches", () => {
        both(classify(req({ method: "post", path: `/api/now/processflow//flow/${FLOW}//snapshot` })));
        both(classify(req({ method: "post", path: `/api//now/processflow/flow/${FLOW}/subflow/` })));
        both(classify(req({ method: "post", path: "/api/now/v1/wfa_fluent//activate_flows" })));
        both(classify(req({ method: "post", path: `/API/NOW/PROCESSFLOW/FLOW/${FLOW}/SNAPSHOT` })));
        both(classify(req({ method: "post", path: `/api/now/processflow/flow/${FLOW}/snapshot;x=1` })));
    });

    it("a requires declaration cannot lower the floor", () => {
        const r = classify(req({ method: "post", path: `/api/now/processflow/flow/${FLOW}/snapshot`,
            requires: { verbs: [], target: "local" } }));
        both(r);
        expect(r.target).toBe("instance");
    });

    it("neighbouring paths keep the verb default", () => {
        expect(classify(req({ method: "post", path: `/api/now/processflow/flow/${FLOW}/snapshots` })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "post", path: `/api/now/processflow/flow/${FLOW}/snapshot/extra` })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "post", path: "/api/now/wfa_fluent/activate_flows_preview" })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "get", path: "/api/now/wfa_fluent/activate_flows" })).verbs).toEqual([]);
    });

    it("the GraphQL rule is unchanged: a flow patch mutation needs write only", () => {
        expect(classify(req({ method: "post", path: "/api/now/graphql",
            json: { query: "mutation { global { snFlowDesigner { flowPatch } } }" } })).verbs).toEqual(["write"]);
    });
});

describe("custom action definition save (NSE-134): the PUT needs write and execute", () => {
    const ACTION = "1b2c3d4e5f60718293a4b5c6d7e8f90a";
    const PATH = `/api/now/processflow/action/action_types/${ACTION}`;
    const both = (r: { verbs: readonly string[] }) => expect([...r.verbs].sort()).toEqual(["execute", "write"]);

    it("PUT /processflow/action/action_types/<id> with the scope parameter needs write and execute", () => {
        const r = classify(req({ method: "put", path: PATH, query: { sysparm_transaction_scope: "global" },
            json: { id: ACTION, inputs: [], outputs: [], steps: [] } }));
        both(r);
        expect(r.target).toBe("instance");
        expect(r.reasons.join(" ")).toMatch(/custom action definition/);
    });

    it("the definition GET of the same path stays a read", () => {
        expect(classify(req({ method: "get", path: PATH, query: { sysparm_transaction_scope: "global" } })).verbs).toEqual([]);
        expect(classify(req({ method: "get", path: `${PATH}/step_instances` })).verbs).toEqual([]);
        expect(classify(req({ method: "get", path: "/api/now/processflow/action/step_types",
            query: { sysparm_transaction_scope: "global" } })).verbs).toEqual([]);
    });

    it("the test POST keeps its own execute rule (with the write default) and is not reported as a definition save", () => {
        const r = classify(req({ method: "post", path: `${PATH}/test`, query: { sysparm_transaction_scope: "global" } }));
        both(r);
        expect(r.reasons).toEqual(["flow designer test run"]);
    });

    it("sub-resources and other methods are not matched by the definition rule", () => {
        expect(classify(req({ method: "put", path: `${PATH}/step_instances` })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "put", path: `${PATH}/test` })).reasons).toEqual(["flow designer test run"]);
        expect(classify(req({ method: "post", path: PATH })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "delete", path: PATH })).verbs).toEqual(["write"]);
        expect(classify(req({ method: "put", path: "/api/now/processflow/action/action_types" })).verbs).toEqual(["write"]);
    });

    it("a doubled slash, a trailing slash, a version segment or upper case still matches", () => {
        both(classify(req({ method: "put", path: `/api/now/processflow//action/action_types/${ACTION}` })));
        both(classify(req({ method: "put", path: `${PATH}/` })));
        both(classify(req({ method: "put", path: `/api/now/v1/processflow/action/action_types/${ACTION}` })));
        both(classify(req({ method: "PUT", path: PATH.toUpperCase() })));
    });

    it("a requires declaration cannot lower the floor", () => {
        const r = classify(req({ method: "put", path: PATH, requires: { verbs: [], target: "local" } }));
        both(r);
        expect(r.target).toBe("instance");
    });
});
