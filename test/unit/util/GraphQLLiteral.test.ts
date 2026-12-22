/**
 * GraphQL input literals. The output must be byte-identical to the reference serializer below
 * for every value Flow Designer is sent, because the
 * flow authoring code builds Flow Designer's flowPatch documents with it.
 */

import { describe, it, expect } from "@jest/globals";
import { toGraphQLInputObject, toGraphQLLiteral } from "../../../src/util/GraphQLLiteral";
import { isReadOnlyGraphQLDocument } from "../../../src/util/GraphQLDocument";

// Independent statement of the literal format the implementation is held to: strings as JSON
// strings, booleans and finite numbers bare, non-finite numbers and null/undefined as null,
// lists as "[a, b]" and objects as "{key: value, key: value}" (keys unquoted, ", " separators).
function expectedLiteral(input: any): string {
    switch (typeof input) {
        case "boolean": return String(input);
        case "number": return Number.isFinite(input) ? `${input}` : "null";
        case "string": return JSON.stringify(input);
        case "object":
            if (input === null) return "null";
            if (Array.isArray(input)) return "[" + input.map(expectedLiteral).join(", ") + "]";
            return "{" + Object.keys(input).map(key => key + ": " + expectedLiteral(input[key])).join(", ") + "}";
        case "undefined": return "null";
        default: return JSON.stringify(String(input));
    }
}
const gqlValue = expectedLiteral;
const gqlInputObject = (input: any): string => expectedLiteral(input);

/**
 * The first `actions.insert` element of the flowPatch mutation that created a flow on
 * dev528548 during the Phase 0 spike (flow-probe/wire.jsonl, line index 27, step createA),
 * parsed back into the JS object it was built from.
 */
const SPIKE_ACTION_INSERT: Record<string, unknown> = {
    "actionTypeSysId": "0e0ae8c2531003003bf1d9109ec587c8",
    "flowSysId": "a96b7fd593d51b10aacd7bfdfaba1062",
    "generationSource": "",
    "type": "action",
    "order": "1",
    "parent": "",
    "uiUniqueIdentifier": "4285e9f2-538b-4bf2-8f0a-f1e411ec691a",
    "parentUiId": "",
    "metadata": "{}",
    "inputs": [
        {
            "id": "8f4aa006531003003bf1d9109ec587aa",
            "name": "log_level",
            "children": [],
            "displayField": "",
            "scriptActive": false,
            "parameter": {
                "id": "8f4aa006531003003bf1d9109ec587aa",
                "label": "Level",
                "name": "log_level",
                "type": "choice",
                "type_label": "Choice",
                "hint": "",
                "order": 0,
                "extended": false,
                "mandatory": true,
                "readonly": false,
                "maxsize": 40,
                "children": [],
                "data_structure": "",
                "reference": "",
                "reference_display": "",
                "ref_qual": "",
                "choiceOption": "3",
                "table": "",
                "columnName": "",
                "defaultValue": "info",
                "defaultDisplayValue": "Info",
                "use_dependent": false,
                "dependent_on": "",
                "show_ref_finder": false,
                "local": false,
                "attributes": "element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper",
                "sys_class_name": "",
                "choices": [
                    {
                        "label": "Info",
                        "value": "info",
                        "order": 0
                    },
                    {
                        "label": "Warning",
                        "value": "warn",
                        "order": 1
                    },
                    {
                        "label": "Error",
                        "value": "error",
                        "order": 2
                    }
                ],
                "defaultChoices": [
                    {
                        "label": "Info",
                        "value": "info",
                        "order": 1
                    },
                    {
                        "label": "Warning",
                        "value": "warn",
                        "order": 2
                    },
                    {
                        "label": "Error",
                        "value": "error",
                        "order": 3
                    }
                ],
                "uiDisplayType": null,
                "uiDisplayTypeLabel": null,
                "placeholder": null,
                "comments": null,
                "internal_link": null,
                "dynamic": null,
                "searchField": null
            },
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "info"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "info"
            }
        },
        {
            "id": "c34aa006531003003bf1d9109ec587c4",
            "name": "log_message",
            "children": [],
            "displayField": "",
            "scriptActive": false,
            "parameter": {
                "id": "c34aa006531003003bf1d9109ec587c4",
                "label": "Message",
                "name": "log_message",
                "type": "string",
                "type_label": "String",
                "hint": "",
                "order": 1,
                "extended": false,
                "mandatory": true,
                "readonly": false,
                "maxsize": 255,
                "children": [],
                "data_structure": "",
                "reference": "",
                "reference_display": "",
                "ref_qual": "",
                "choiceOption": "",
                "table": "",
                "columnName": "",
                "defaultValue": "",
                "defaultDisplayValue": null,
                "use_dependent": false,
                "dependent_on": "",
                "show_ref_finder": false,
                "local": false,
                "attributes": "element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVariableMapper",
                "sys_class_name": "",
                "uiDisplayType": null,
                "uiDisplayTypeLabel": null,
                "placeholder": null,
                "comments": null,
                "internal_link": null,
                "dynamic": null,
                "searchField": null
            },
            "value": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "nexspike-flow-20261221041230 saw {{Created_1.current.number}}"
            },
            "displayValue": {
                "schemaless": false,
                "schemalessValue": "",
                "value": "nexspike-flow-20261221041230 saw {{Created_1.current.number}}"
            }
        }
    ]
};

/** The exact text of that element inside the document that was sent. */
const SPIKE_ACTION_INSERT_LITERAL = "{actionTypeSysId: \"0e0ae8c2531003003bf1d9109ec587c8\", flowSysId: \"a96b7fd593d51b10aacd7bfdfaba1062\","
    + " generationSource: \"\", type: \"action\", order: \"1\", parent: \"\", uiUniqueIdentifier: \"4285e9f2-538b-4b"
    + "f2-8f0a-f1e411ec691a\", parentUiId: \"\", metadata: \"{}\", inputs: [{id: \"8f4aa006531003003bf1d9109ec587"
    + "aa\", name: \"log_level\", children: [], displayField: \"\", scriptActive: false, parameter: {id: \"8f4aa0"
    + "06531003003bf1d9109ec587aa\", label: \"Level\", name: \"log_level\", type: \"choice\", type_label: \"Choice\""
    + ", hint: \"\", order: 0, extended: false, mandatory: true, readonly: false, maxsize: 40, children: [], "
    + "data_structure: \"\", reference: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"3\", table: \"\""
    + ", columnName: \"\", defaultValue: \"info\", defaultDisplayValue: \"Info\", use_dependent: false, dependent"
    + "_on: \"\", show_ref_finder: false, local: false, attributes: \"element_mapping_provider=com.glide.flow_"
    + "design.action.data.FlowDesignVariableMapper\", sys_class_name: \"\", choices: [{label: \"Info\", value: \""
    + "info\", order: 0}, {label: \"Warning\", value: \"warn\", order: 1}, {label: \"Error\", value: \"error\", orde"
    + "r: 2}], defaultChoices: [{label: \"Info\", value: \"info\", order: 1}, {label: \"Warning\", value: \"warn\","
    + " order: 2}, {label: \"Error\", value: \"error\", order: 3}], uiDisplayType: null, uiDisplayTypeLabel: nu"
    + "ll, placeholder: null, comments: null, internal_link: null, dynamic: null, searchField: null}, value"
    + ": {schemaless: false, schemalessValue: \"\", value: \"info\"}, displayValue: {schemaless: false, schemal"
    + "essValue: \"\", value: \"info\"}}, {id: \"c34aa006531003003bf1d9109ec587c4\", name: \"log_message\", childre"
    + "n: [], displayField: \"\", scriptActive: false, parameter: {id: \"c34aa006531003003bf1d9109ec587c4\", la"
    + "bel: \"Message\", name: \"log_message\", type: \"string\", type_label: \"String\", hint: \"\", order: 1, exten"
    + "ded: false, mandatory: true, readonly: false, maxsize: 255, children: [], data_structure: \"\", refere"
    + "nce: \"\", reference_display: \"\", ref_qual: \"\", choiceOption: \"\", table: \"\", columnName: \"\", defaultVa"
    + "lue: \"\", defaultDisplayValue: null, use_dependent: false, dependent_on: \"\", show_ref_finder: false, "
    + "local: false, attributes: \"element_mapping_provider=com.glide.flow_design.action.data.FlowDesignVari"
    + "ableMapper\", sys_class_name: \"\", uiDisplayType: null, uiDisplayTypeLabel: null, placeholder: null, c"
    + "omments: null, internal_link: null, dynamic: null, searchField: null}, value: {schemaless: false, sc"
    + "hemalessValue: \"\", value: \"nexspike-flow-20261221041230 saw {{Created_1.current.number}}\"}, displayV"
    + "alue: {schemaless: false, schemalessValue: \"\", value: \"nexspike-flow-20261221041230 saw {{Created_1."
    + "current.number}}\"}}]}";

describe("toGraphQLLiteral", () => {
    it("serializes_strings_with_json_escaping", () => {
        const value = 'say "hi" \\ back\nnext\tline Trigger - Created➛Current';
        expect(toGraphQLLiteral(value)).toBe(JSON.stringify(value));
        expect(toGraphQLLiteral(value)).toBe(gqlValue(value));
        expect(toGraphQLLiteral('a"b')).toBe('"a\\"b"');
        expect(toGraphQLLiteral("a\\b")).toBe('"a\\\\b"');
        expect(toGraphQLLiteral("a\nb")).toBe('"a\\nb"');
        expect(toGraphQLLiteral("➛")).toBe('"➛"');
    });

    it("serializes_numbers_booleans_null", () => {
        expect(toGraphQLLiteral(1)).toBe("1");
        expect(toGraphQLLiteral(-2.5)).toBe("-2.5");
        expect(toGraphQLLiteral(0)).toBe("0");
        expect(toGraphQLLiteral(true)).toBe("true");
        expect(toGraphQLLiteral(false)).toBe("false");
        expect(toGraphQLLiteral(null)).toBe("null");
        expect(toGraphQLLiteral(undefined)).toBe("null");
    });

    it("non_finite_number_becomes_null", () => {
        expect(toGraphQLLiteral(NaN)).toBe("null");
        expect(toGraphQLLiteral(Infinity)).toBe("null");
        expect(toGraphQLLiteral(-Infinity)).toBe("null");
    });

    it("nested_objects_and_arrays", () => {
        const value = { a: [1, "two", { b: null, c: [true, []] }], d: {}, e: { f: { g: "h" } } };
        const expected = '{a: [1, "two", {b: null, c: [true, []]}], d: {}, e: {f: {g: "h"}}}';
        expect(toGraphQLLiteral(value)).toBe(expected);
        expect(toGraphQLLiteral(value)).toBe(gqlValue(value));
        expect(toGraphQLInputObject(value)).toBe(gqlInputObject(value));
        expect(toGraphQLLiteral([])).toBe("[]");
        expect(toGraphQLLiteral([undefined, null])).toBe("[null, null]");
    });

    it("allows a shared reference that is not a cycle", () => {
        const shared = { x: "1" };
        expect(toGraphQLLiteral({ a: shared, b: [shared] })).toBe('{a: {x: "1"}, b: [{x: "1"}]}');
    });

    it("rejects_invalid_key", () => {
        const uuidKeyed = { "0b6f2f0e-7c1d-4c58-9d0a-3e5a1f7b2c11": { sysId: "x" } };
        expect(() => toGraphQLInputObject(uuidKeyed)).toThrow(
            'Invalid GraphQL input key "0b6f2f0e-7c1d-4c58-9d0a-3e5a1f7b2c11"',
        );
        expect(() => toGraphQLLiteral({ nested: uuidKeyed })).toThrow(/Invalid GraphQL input key/);
        expect(() => toGraphQLLiteral({ "1abc": 1 })).toThrow('Invalid GraphQL input key "1abc"');
        expect(() => toGraphQLLiteral({ "": 1 })).toThrow('Invalid GraphQL input key ""');
        expect(() => toGraphQLLiteral({ "a b": 1 })).toThrow(/Invalid GraphQL input key/);
        expect(toGraphQLLiteral({ _ok9: 1 })).toBe("{_ok9: 1}");
    });

    it("omits_undefined_members", () => {
        expect(toGraphQLInputObject({ a: "1", b: undefined, c: null })).toBe('{a: "1", c: null}');
        expect(toGraphQLLiteral({ a: undefined })).toBe("{}");
    });

    it("rejects a circular structure", () => {
        const loop: Record<string, unknown> = { a: "1" };
        loop.self = loop;
        expect(() => toGraphQLLiteral(loop)).toThrow(/circular/);
        expect(() => toGraphQLInputObject(loop)).toThrow(/circular/);
        const list: unknown[] = [];
        list.push(list);
        expect(() => toGraphQLLiteral(list)).toThrow(/circular/);
    });

    it("toGraphQLInputObject rejects a non-object", () => {
        expect(() => toGraphQLInputObject([] as never)).toThrow();
        expect(() => toGraphQLInputObject(null as never)).toThrow();
    });

    it("reproduces_reference_output", () => {
        const action = {
            actionTypeSysId: "0e0ae8c2531003003bf1d9109ec587c8",
            flowSysId: "a96b7fd593d51b10aacd7bfdfaba1062",
            type: "action",
            order: "1",
            uiUniqueIdentifier: "4285e9f2-538b-4bf2-8f0a-f1e411ec691a",
            metadata: "{}",
            inputs: [{ name: "log_message", value: { schemaless: false, schemalessValue: "", value: "saw {{Created_1.current.number}}" } }],
        };
        const expected = '{actionTypeSysId: "0e0ae8c2531003003bf1d9109ec587c8", flowSysId: "a96b7fd593d51b10aacd7bfdfaba1062", '
            + 'type: "action", order: "1", uiUniqueIdentifier: "4285e9f2-538b-4bf2-8f0a-f1e411ec691a", metadata: "{}", '
            + 'inputs: [{name: "log_message", value: {schemaless: false, schemalessValue: "", value: "saw {{Created_1.current.number}}"}}]}';
        expect(toGraphQLInputObject(action)).toBe(expected);
        expect(gqlInputObject(action)).toBe(expected);
        expect(toGraphQLLiteral(action)).toBe(gqlValue(action));
    });

    it("reproduces the spike's real action insert byte for byte", () => {
        const literal = toGraphQLLiteral(SPIKE_ACTION_INSERT);
        expect(literal).toBe(SPIKE_ACTION_INSERT_LITERAL);
        expect(literal).toBe(gqlValue(SPIKE_ACTION_INSERT));
        expect(toGraphQLInputObject(SPIKE_ACTION_INSERT)).toBe(SPIKE_ACTION_INSERT_LITERAL);
        expect(literal.length).toBe(2621);
    });
});

describe("isReadOnlyGraphQLDocument", () => {
    it.each([
        ["shorthand selection set", "{ a }"],
        ["plain query", "query { global { a } }"],
        ["named query", "query Status { global { a } }"],
        ["safeEdit read from the spike", 'query {global {snFlowDesigner {safeEdit(safeEditInput:{read:"a96b"}){status{canUserEdit currentEditor}}}}}'],
        ["mutation in a string", 'query { a(note: "mutation { x }") { b } }'],
        ["mutation in a string with an escaped quote", 'query { a(note: "say \\"mutation\\" now") { b } }'],
        ["mutation in a block string", 'query { a(note: """\nmutation { x }\n""") { b } }'],
        ["mutation in a comment", "# mutation { x }\nquery { a }"],
        ["mutation as a field name inside the selection", "query { mutation subscription { a } }"],
        ["fragment", "query { ...F } fragment F on T { a }"],
    ])("treats %s as read-only", (_name, document) => {
        expect(isReadOnlyGraphQLDocument(document)).toBe(true);
    });

    it.each([
        ["mutation", "mutation { a }"],
        ["subscription", "subscription { a }"],
        ["query named mutation (fails closed)", "query mutation { a }"],
        ["second operation is a mutation", "query { a } mutation { b }"],
        ["mutation after a comment line", "# read\nmutation { a }"],
        ["no selection set", "query"],
        ["empty", ""],
        ["unbalanced open", "query { a "],
        ["unbalanced close", "query { a } }"],
        ["close before open", "} query { a {"],
        ["unterminated string", 'query { a(x: "abc) }'],
        ["unterminated block string", 'query { a(x: """abc) }'],
        ["string spanning a line", 'query { a(x: "ab\ncd") }'],
        ["a number", 42],
        ["undefined", undefined],
        ["an object", { query: "{ a }" }],
    ])("treats %s as not read-only", (_name, document) => {
        expect(isReadOnlyGraphQLDocument(document)).toBe(false);
    });
});
