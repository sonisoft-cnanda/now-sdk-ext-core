import { isDeepStrictEqual } from "node:util";
import {
    FlowDefinitionReadResult,
    FlowErrorHandlingPlan,
    FlowErrorHandlingSpec,
    FlowLogicAssignment,
    FlowLogicDefinition,
    FlowLogicDefinitionCopy,
    FlowLogicInsert,
    FlowLogicInsertArgs,
    FlowLogicPlan,
    FlowLogicPlanArgs,
    FlowLogicSpec,
    FlowLogicUpdate,
    FlowLogicUpdateArgs,
    FlowNamedValueInput,
    FlowStepPlanEntry,
    FlowValueEnvelope,
    isFlowSysId
} from "./FlowAuthoringModels";
import { textInput } from "./FlowActionSteps";
import { validateFlowCondition } from "./FlowDataPills";
import { leadingStepOrder, newUiUniqueIdentifier } from "./FlowReadback";

/**
 * Flow logic blocks (NSE-119): If, Else If, Else, For Each, Do the following until, Try and Catch
 * and the other blocks of Flow Designer's picker.
 *
 * - {@link FLOW_LOGIC_DEFINITIONS}: seventeen hard-coded logic definitions. Every insert
 *   carries a full copy of its row (`flowLogicDefinition`).
 * - {@link validateFlowLogicSpecs}, {@link planFlowLogicInserts}, {@link buildFlowLogicInsert} and
 *   {@link buildFlowLogicUpdate}: the `flowLogics.insert` / `flowLogics.update` entries of a flowPatch,
 *   with parent and connection resolution.
 * - {@link validateStepPlan}: the whole-plan check over actions, logic and subflow steps (unique
 *   orders and identities, parents, cycles, Try and Catch pairs) that runs before any write.
 * - {@link validateErrorHandling} and {@link planErrorHandling}: the top-level error handler
 *   (a Top Level Try at order 0 around the flow, a Top Level Catch after the last step).
 * - {@link verifyLogicPreserved}: after a patch, saved logic the patch did not touch is unchanged.
 *
 * Everything here is pure; nothing sends a request. Every refusal is thrown before a patch is built,
 * so a refused plan never writes. After the patch, verify the logic inserts with
 * `verifyInsertedIdentities` and `verifyStepReadback` (kind `logic`) from `FlowReadback`.
 *
 * Phase 0 spike (dev528548): an `If` (order 2) and an `Else` (order 4) built exactly as here were
 * accepted with these definition ids and read back as types `IF` and `ELSE`; steps nested under them
 * carry the block's `uiUniqueIdentifier` in `parent`.
 */

// ================================================================
// The definition table
// ================================================================

function definition(row: FlowLogicDefinition): Readonly<FlowLogicDefinition> {
    return Object.freeze({ ...row });
}

/**
 * The flow logic definitions, keyed by
 * the lower-cased block name a caller gives. `connectedTo` is the comma-joined list of the definition
 * sys_ids a block of this kind pairs with (not an instance identity). The ids are hard-coded
 * values; the If and Else ids were accepted on the spike instance, the others have not been read
 * from `sys_hub_flow_logic_definition` by core.
 */
export const FLOW_LOGIC_DEFINITIONS: Readonly<Record<string, Readonly<FlowLogicDefinition>>> = Object.freeze({
    "top level try": definition({
        id: "e9060aa2c3013010ace8b740ad40dd51",
        name: "Top Level Try",
        type: "TOP_LEVEL_TRY",
        description: "Begin a top level try block",
        compilationClass: "com.glide.flow.compiler.logic_block.TryCompiler",
        order: 18,
        connectedTo: "",
        attributes: "allow_siblings=true,draw_curve=true,line_type=q_curve,visible_in_picker=false,visible_in_ui=false,"
    }),
    "top level catch": definition({
        id: "35d60003e6022010a5e40cdd1254dd23",
        name: "Top Level Catch",
        type: "TOP_LEVEL_CATCH",
        description: "Catch and handle an error",
        compilationClass: "com.glide.flow.compiler.logic_block.CatchCompiler",
        order: 17,
        connectedTo: "07223332de022010ec58424b73829721,e9060aa2c3013010ace8b740ad40dd51",
        attributes: "allow_siblings=true,draw_curve=true,line_type=q_curve,visible_in_picker=false,visible_in_ui=false,"
    }),
    "try": definition({
        id: "07223332de022010ec58424b73829721",
        name: "Try",
        type: "TRY",
        description: "Allow a flow to continue running when an error occurs within a flow logic block. Run a sequence of actions in response to errors within the flow logic block",
        compilationClass: "com.glide.flow.compiler.logic_block.TryCompiler",
        order: 15,
        connectedTo: "",
        attributes: "allow_siblings=true,disable_opening=true,draw_curve=true,icon_class=try,line_type=cc_curve,visible_in_picker=true,"
    }),
    "catch": definition({
        id: "35d60003e6022010a5e40cdd1254dd21",
        name: "Catch",
        type: "CATCH",
        description: "Catch and handle an error",
        compilationClass: "com.glide.flow.compiler.logic_block.CatchCompiler",
        order: 16,
        connectedTo: "07223332de022010ec58424b73829721",
        attributes: "allow_siblings=true,disable_opening=true,draw_curve=true,icon_class=catch,line_type=q_curve,visible_in_picker=false,"
    }),
    "if": definition({
        id: "af4e1945c3e232002841b63b12d3ae3e",
        name: "If",
        type: "IF",
        description: "Selectively apply one or more actions only when a list of conditions is met.",
        compilationClass: "com.glide.flow.compiler.logic_block.IfCompiler",
        order: 1,
        connectedTo: "",
        attributes: "allow_children=true,allow_siblings=true,icon_class=diamond-if-icon,line_type=q_if_curve,pills_draggable_outside_block=false,"
    }),
    "else if": definition({
        id: "666e5545c3e232002841b63b12d3ae99",
        name: "Else If",
        type: "ELSEIF",
        description: "Selectively apply one or more actions only when a list of conditions is met.",
        compilationClass: "com.glide.flow.compiler.logic_block.ElseIfCompiler",
        order: 2,
        connectedTo: "af4e1945c3e232002841b63b12d3ae3e,666e5545c3e232002841b63b12d3ae99",
        attributes: "allow_children=true,allow_siblings=true,icon_class=elseif-icon,line_type=q_if_curve,pills_draggable_outside_block=false,"
    }),
    "else": definition({
        id: "1f781bf3c32232002841b63b12d3aee6",
        name: "Else",
        type: "ELSE",
        description: "Else statement",
        compilationClass: "com.glide.flow.compiler.logic_block.ElseCompiler",
        order: 3,
        connectedTo: "666e5545c3e232002841b63b12d3ae99,af4e1945c3e232002841b63b12d3ae3e",
        attributes: "allow_children=true,allow_siblings=true,disable_opening=true,icon_class=else-icon,line_type=q_if_curve,pills_draggable_outside_block=false,"
    }),
    "set flow variables": definition({
        id: "4f787d1e0f9b0010ecf0cc52ff767ea0",
        name: "Set Flow Variables",
        type: "SETFLOWVARIABLES",
        description: "Assign a value to one or more flow variables. Change or update a variable's value during a flow.",
        compilationClass: "com.glide.flow.compiler.logic_block.SetVariablesCompiler",
        order: 14,
        connectedTo: "",
        attributes: "allow_children=false,allow_siblings=true,"
    }),
    "end flow": definition({
        id: "d176605ea76103004f27b0d2187901c7",
        name: "End Flow",
        type: "END",
        description: "Use this flow logic to stop a flow within flow designer.",
        compilationClass: "com.glide.flow.compiler.logic_block.EndCompiler",
        order: 10,
        connectedTo: "",
        attributes: "allow_children=false,allow_siblings=false,disable_opening=true,"
    }),
    "for each": definition({
        id: "098e1dc5c3e232002841b63b12d3ae33",
        name: "For Each",
        type: "FOREACH",
        description: "Apply one or more actions to each record in a list of records.",
        compilationClass: "com.glide.flow.compiler.logic_block.ForEachCompiler",
        order: 4,
        connectedTo: "",
        attributes: "allow_children=true,allow_siblings=true,embedded_help_qualifier_name=for_each,"
    }),
    "do the following until": definition({
        id: "eaeb040687210300e6c2c88fc0e3ec89",
        name: "Do the following until",
        type: "DOUNTIL",
        description: "Apply one or more actions repeatedly until an end condition is met. You can use the flow data to specify the end conditions.",
        compilationClass: "com.glide.flow.compiler.logic_block.DoUntilCompiler",
        order: 5,
        connectedTo: "",
        attributes: "allow_children=true,allow_siblings=true,can_be_nested=false,decorator_is_top=true,display_as_sandwich=true,embedded_help_qualifier_name=do_the_following_until,first_label=Do,line_type=cc_curve,pills_draggable_outside_block=false,second_label=until,"
    }),
    "do the following in parallel": definition({
        id: "5d31e5dedfe50300b61ecae83df26326",
        name: "Do the following in Parallel",
        type: "PARALLEL",
        description: "Run actions and subflows in separate paths within an isolated flow logic block.",
        compilationClass: "com.glide.flow.compiler.logic_block.ParallelCompiler",
        order: 6,
        connectedTo: "",
        attributes: "add_parallel_block=true,allow_siblings=true,can_be_nested=false,disable_opening=true,draw_curve=true,embedded_help_qualifier_name=do_the_following_in_parallel,line_type=q_curve,pills_draggable_in_subsequent_actions=true,"
    }),
    "parallel branch": definition({
        id: "a1168de173311300b61e66476bf6a7d0",
        name: "Parallel Branch",
        type: "PARALLELBLOCK",
        description: "Parallel Branch",
        compilationClass: "",
        order: 1,
        connectedTo: "5d31e5dedfe50300b61ecae83df26326",
        attributes: "allow_children=true,allow_siblings=false,can_be_nested=false,draw_curve=true,is_dumb=true,line_type=q_curve,pills_draggable_outside_block=false,visible_in_picker=false,"
    }),
    "make a decision": definition({
        id: "578e90270b2313009002cab937673a7d",
        name: "Make a decision",
        type: "DECISION",
        description: "You can use the decision table branching logic in situations where multiple conditional paths are required, as an alternative to nested If, Else If, or Else flow logic.",
        compilationClass: "com.glide.flow.compiler.logic_block.DecisionTreeCompiler",
        order: 7,
        connectedTo: "",
        attributes: "allow_children=false,allow_siblings=true,can_be_nested=false,embedded_help_qualifier_name=make_a_decision,line_type=q_curve,"
    }),
    "decision": definition({
        id: "b1f542d673331300612c273ffff6a7c7",
        name: "Decision",
        type: "DECISIONBLOCK",
        description: "Decision Block",
        compilationClass: "",
        order: -1,
        connectedTo: "578e90270b2313009002cab937673a7d",
        attributes: "allow_children=true,allow_siblings=false,can_delete=false,can_move=false,number_of_icons=2,pills_draggable_outside_block=false,visible_in_picker=false,"
    }),
    "wait for a duration of time": definition({
        id: "fdb2541473031300b61e66476bf6a70e",
        name: "Wait for a duration of time",
        type: "TIMER",
        description: "Use this flow logic to give your users time to act during automated processes or to wait for a specific date and time to complete actions.",
        compilationClass: "com.glide.flow.compiler.logic_block.TimerCompiler",
        order: 8,
        connectedTo: "",
        attributes: "allow_children=false,allow_siblings=true,embedded_help_qualifier_name=wait_for_a_duration,has_static_outputs=true,pills_draggable_inside_block=true,pills_draggable_outside_block=true,"
    }),
    "assign subflow outputs": definition({
        id: "df4e1945c3e232002841b63b12d3ae3e",
        name: "Assign Subflow Outputs",
        type: "ASSIGNSUBFLOWOUTPUTS",
        description: "Specify the data the subflow returns when it completes running. Use subflow output as data for a parent flow or as input for another process.",
        compilationClass: "com.glide.flow.compiler.logic_block.AssignSubflowOutputsCompiler",
        order: 11,
        connectedTo: "",
        attributes: "allow_children=false,allow_siblings=true,embedded_help_qualifier_name=assign_subflow_outputs,"
    })
});

/**
 * The definition `type`s of the blocks that can contain other steps (a step's `parent` must be one of
 * these).
 */
export const CONTAINER_LOGIC_TYPES: ReadonlyArray<string> = Object.freeze([
    "TRY", "TOP_LEVEL_TRY", "CATCH", "TOP_LEVEL_CATCH", "IF", "ELSE", "ELSEIF", "FOREACH", "DOUNTIL", "PARALLELBLOCK", "DECISIONBLOCK"
]);

const TRY_ID = FLOW_LOGIC_DEFINITIONS["try"].id;
const CATCH_ID = FLOW_LOGIC_DEFINITIONS["catch"].id;
const TOP_LEVEL_TRY_ID = FLOW_LOGIC_DEFINITIONS["top level try"].id;
const TOP_LEVEL_CATCH_ID = FLOW_LOGIC_DEFINITIONS["top level catch"].id;

/** Catch definition id -> the Try definition id it must connect to. */
const CATCH_PAIRS: Readonly<Record<string, string>> = Object.freeze({
    [CATCH_ID]: TRY_ID,
    [TOP_LEVEL_CATCH_ID]: TOP_LEVEL_TRY_ID
});

/** Blocks whose inputs are `condition_name` then `condition`. */
const CONDITION_KEYS: ReadonlySet<string> = new Set(["if", "else if", "do the following until"]);
/** Blocks whose only built-in input is `enabled`. */
const CATCH_KEYS: ReadonlySet<string> = new Set(["catch", "top level catch"]);
/** Blocks that cannot be inserted without a connection to a specific block instance. */
const CONNECTION_REQUIRED_KEYS: ReadonlySet<string> = new Set(["catch", "top level catch", "parallel branch", "decision"]);

/**
 * The definition for a block name, case-insensitive and trimmed (`if`, `Else If`, `For Each`,
 * `Do the following until`, ...). The definition `type` codes (`ELSEIF`, `END`) are not accepted:
 * `decision` is both a block name (Decision, type `DECISIONBLOCK`) and, upper-cased, the type of
 * Make a decision, so accepting both would be ambiguous.
 *
 * @returns The frozen row, or `undefined` for an unknown name.
 */
export function flowLogicDefinitionFor(nameOrType: string): Readonly<FlowLogicDefinition> | undefined {
    if (typeof nameOrType !== "string") return undefined;
    const key = nameOrType.toLowerCase().trim();
    return Object.prototype.hasOwnProperty.call(FLOW_LOGIC_DEFINITIONS, key) ? FLOW_LOGIC_DEFINITIONS[key] : undefined;
}

/** The definition with this sys_id, or `undefined`. */
export function flowLogicDefinitionById(definitionId: string): Readonly<FlowLogicDefinition> | undefined {
    return Object.values(FLOW_LOGIC_DEFINITIONS).find(row => row.id === definitionId);
}

/** True when a step of this definition can contain other steps (its type is in {@link CONTAINER_LOGIC_TYPES}). */
export function isContainerLogicDefinition(definitionId: string): boolean {
    const row = flowLogicDefinitionById(definitionId);
    return row !== undefined && CONTAINER_LOGIC_TYPES.includes(row.type);
}

/**
 * The `flowLogicDefinition` copy an insert carries: the fourteen keys `id, name, description,
 * connectedTo, quiescence, compilationClass, order, type, visible, attributes, userCanRead, category,
 * inputs, variables`, in that order.
 */
export function flowLogicDefinitionCopy(row: FlowLogicDefinition): FlowLogicDefinitionCopy {
    return {
        id: row.id,
        name: row.name,
        description: row.description,
        connectedTo: row.connectedTo,
        quiescence: "never",
        compilationClass: row.compilationClass,
        order: row.order,
        type: row.type,
        visible: true,
        attributes: row.attributes,
        userCanRead: true,
        category: "",
        inputs: [],
        variables: "[]"
    };
}

// ================================================================
// Helpers
// ================================================================

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An object's `value`/`sys_id`/`name`/`display_value`, else the scalar as text. */
function stringOf(value: unknown): string {
    if (isRecord(value)) {
        const inner = value["value"] ?? value["sys_id"] ?? value["name"] ?? value["display_value"];
        return inner === undefined || inner === null ? "" : stringOf(inner);
    }
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
    return JSON.stringify(value) ?? "";
}

function envelope(value: string): FlowValueEnvelope {
    return { schemaless: false, schemalessValue: "", value };
}

function quote(value: unknown): string {
    return JSON.stringify(value) ?? typeof value;
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function identity(value: string): string {
    return value;
}

function uiIdOf(step: Record<string, unknown>): string {
    return stringOf(step["uiUniqueIdentifier"]) || stringOf(step["ui_unique_identifier"]);
}

function savedIdOf(step: Record<string, unknown>): string {
    return stringOf(step["sysId"]) || stringOf(step["id"]) || stringOf(step["sys_id"]) || uiIdOf(step);
}

function inputList(step: Record<string, unknown>): Record<string, unknown>[] {
    const list = step["inputs"] ?? step["inputValues"];
    return Array.isArray(list) ? (list as unknown[]).filter(isRecord) : [];
}

/** A scalar manifest input as text: `null` is `''`. */
function scalarText(value: unknown): string {
    return value === null || value === undefined ? "" : stringOf(value);
}

const NO_WRITE = "No content write attempted.";

function blockName(key: string): string {
    return FLOW_LOGIC_DEFINITIONS[key]?.name ?? key;
}

// ================================================================
// Spec validation
// ================================================================

const SPEC_KEYS: ReadonlySet<string> = new Set([
    "order", "type", "parentOrder", "parentUiId", "connectedToOrder", "connectedTo", "condition", "label", "values", "inputs"
]);

/** The condition a spec asks for: `condition`, else `inputs.condition` (`null` is `''`), else `''`. */
function specCondition(spec: FlowLogicSpec): string {
    if (spec.condition !== undefined) return spec.condition;
    if (spec.inputs && spec.inputs["condition"] !== undefined) return scalarText(spec.inputs["condition"]);
    return "";
}

/** The label a spec asks for: `label`, else `inputs.condition_name` (`null` is `''`), else `''`. */
function specLabel(spec: FlowLogicSpec): string {
    if (spec.label !== undefined) return spec.label;
    if (spec.inputs && spec.inputs["condition_name"] !== undefined) return scalarText(spec.inputs["condition_name"]);
    return "";
}

function assertCondition(condition: string, where: string): void {
    const problem = validateFlowCondition(condition);
    if (problem) {
        throw new Error(`${where}: ${problem} ${NO_WRITE}`);
    }
}

/**
 * Check one spec's shape and return
 * its table key. Order uniqueness and links are checked by the callers.
 */
function validateSpec(spec: unknown, index: number, hasErrorHandling: boolean, requireConnectionField = true): string {
    const where = `Flow logic ${index + 1}`;
    if (!isRecord(spec)) {
        throw new Error(`${where} must be an object.`);
    }
    for (const key of Object.keys(spec)) {
        if (!SPEC_KEYS.has(key)) {
            throw new Error(`${where}: unsupported field "${key}"; caller identities are not accepted (accepted: ${[...SPEC_KEYS].join(", ")}).`);
        }
    }
    if (!isPositiveInteger(spec["order"])) {
        throw new Error(`${where}: order must be a positive integer; got ${quote(spec["order"])}.`);
    }
    const order = spec["order"];
    const at = `Flow logic at order ${order}`;
    if (typeof spec["type"] !== "string" || !flowLogicDefinitionFor(spec["type"])) {
        throw new Error(`${at}: unsupported flow logic type ${quote(spec["type"])}; supported: ${Object.values(FLOW_LOGIC_DEFINITIONS).map(row => row.name).join(", ")}.`);
    }
    const key = spec["type"].toLowerCase().trim();
    const name = blockName(key);

    for (const field of ["condition", "label"]) {
        if (spec[field] !== undefined && typeof spec[field] !== "string") {
            throw new Error(`${at}: ${field} must be a string.`);
        }
    }
    if (!CONDITION_KEYS.has(key) && (spec["condition"] !== undefined || spec["label"] !== undefined)) {
        throw new Error(`${at}: condition and label are supported only on If, Else If and Do the following until, not on ${name}.`);
    }

    const values = spec["values"];
    if (values !== undefined) {
        if (key !== "set flow variables" && key !== "assign subflow outputs") {
            throw new Error(`${at}: values are supported only on Set Flow Variables and Assign Subflow Outputs, not on ${name}.`);
        }
        if (!isRecord(values)) {
            throw new Error(`${at}: values must be an object of name to string value.`);
        }
        for (const [member, value] of Object.entries(values)) {
            if (!member.trim()) throw new Error(`${at}: values has a blank name.`);
            if (typeof value !== "string") {
                throw new Error(`${at}: values.${member} must be a string (a literal or a data pill).`);
            }
        }
    }

    const inputs = spec["inputs"];
    if (inputs !== undefined) {
        if (!isRecord(inputs)) {
            throw new Error(`${at}: inputs must be an object of name to scalar value.`);
        }
        for (const [member, value] of Object.entries(inputs)) {
            if (!member.trim()) throw new Error(`${at}: inputs has a blank name.`);
            if (value !== null && !["string", "number", "boolean"].includes(typeof value)) {
                throw new Error(`${at}: inputs.${member} must be a string, number, boolean or null.`);
            }
        }
        if (inputs["condition"] !== undefined && spec["condition"] !== undefined && scalarText(inputs["condition"]) !== spec["condition"]) {
            throw new Error(`${at}: condition and inputs.condition conflict.`);
        }
        if (inputs["condition_name"] !== undefined && spec["label"] !== undefined && scalarText(inputs["condition_name"]) !== spec["label"]) {
            throw new Error(`${at}: label and inputs.condition_name conflict.`);
        }
    }

    if (hasErrorHandling && (key === "top level try" || key === "top level catch")) {
        throw new Error(`${at}: an explicit ${name} conflicts with errorHandling, which inserts the top-level Try and Catch itself.`);
    }

    for (const field of ["parentOrder", "connectedToOrder"]) {
        if (spec[field] !== undefined && !isPositiveInteger(spec[field])) {
            throw new Error(`${at}: ${field} must be a positive integer (a step order).`);
        }
    }
    for (const field of ["parentUiId", "connectedTo"]) {
        if (spec[field] !== undefined && (typeof spec[field] !== "string" || !spec[field].trim())) {
            throw new Error(`${at}: ${field} must be a non-blank step identity.`);
        }
    }
    if (requireConnectionField && CONNECTION_REQUIRED_KEYS.has(key) && spec["connectedTo"] === undefined && spec["connectedToOrder"] === undefined) {
        const target = key === "parallel branch" ? "Do the following in Parallel" : key === "decision" ? "Make a decision" : key === "catch" ? "Try" : "Top Level Try";
        // Falling back to the definition id writes a link the instance cannot resolve.
        throw new Error(`${at} is a ${name} block; set connectedToOrder to the ${target} block's order so the pair stays linked. ${NO_WRITE}`);
    }
    if (CONDITION_KEYS.has(key)) {
        assertCondition(specCondition(spec as unknown as FlowLogicSpec), `${name} at order ${order}`);
    }
    return key;
}

/**
 * Check flow logic specs before anything is built or sent:
 *
 * - only the fields of {@link FlowLogicSpec} (no identities of the block itself);
 * - `order` a positive integer, unique among the specs; `type` a block name of
 *   {@link FLOW_LOGIC_DEFINITIONS} (case-insensitive);
 * - `condition` and `label` only on If, Else If and Do the following until; they must agree with
 *   `inputs.condition` / `inputs.condition_name` when both are given; the condition must pass
 *   `validateFlowCondition` (NSE-118): each part a data pill followed by a supported operator;
 * - `values` only on Set Flow Variables and Assign Subflow Outputs, string members only;
 *   `inputs` members scalar (string, number, boolean or null);
 * - `parentOrder` / `connectedToOrder` positive integers, `parentUiId` / `connectedTo` non-blank;
 * - Catch, Top Level Catch, Parallel Branch and Decision have `connectedToOrder` or `connectedTo`;
 * - with `options.hasErrorHandling`, no Top Level Try or Top Level Catch.
 *
 * Whether a link points at the right kind of block is checked when the plan is resolved
 * ({@link planFlowLogicInserts}, {@link validateStepPlan}).
 *
 * @throws Error naming the first offending spec; nothing has been sent.
 */
export function validateFlowLogicSpecs(specs: FlowLogicSpec[], options: { hasErrorHandling?: boolean } = {}): void {
    if (!Array.isArray(specs)) {
        throw new Error("Flow logic must be an array.");
    }
    const orders = new Set<number>();
    specs.forEach((spec, index) => {
        validateSpec(spec, index, options.hasErrorHandling === true);
        if (orders.has(spec.order)) {
            throw new Error(`Flow logic order ${spec.order} is used more than once; logic orders must be unique.`);
        }
        orders.add(spec.order);
    });
}

// ================================================================
// Inserts and updates
// ================================================================

function insertInputs(key: string, spec: FlowLogicSpec, resolve: (value: string) => string): FlowNamedValueInput[] {
    const inputs: FlowNamedValueInput[] = [];
    if (CONDITION_KEYS.has(key)) {
        inputs.push({ name: "condition_name", value: envelope(resolve(specLabel(spec))) });
        inputs.push({ name: "condition", value: envelope(resolve(specCondition(spec))) });
    } else if (CATCH_KEYS.has(key)) {
        inputs.push({ name: "enabled", value: envelope(textInput(spec.inputs?.["enabled"] ?? true, { type: "boolean" })) });
    }
    const seen = new Set(inputs.map(input => input.name));
    for (const [name, value] of Object.entries(spec.inputs ?? {})) {
        if (seen.has(name)) continue;
        inputs.push({ name, value: envelope(resolve(scalarText(value))) });
    }
    return inputs;
}

function assignments(spec: FlowLogicSpec, resolve: (value: string) => string, withId: boolean): FlowLogicAssignment[] {
    return Object.entries(spec.values ?? {}).map(([name, value]) => ({
        ...(withId ? { id: "" } : {}),
        name,
        children: [],
        displayValue: { value: "" },
        value: envelope(resolve(value))
    }));
}

function assembleInsert(
    flowSysId: string,
    row: FlowLogicDefinition,
    order: string,
    uiUniqueIdentifier: string,
    parentUiId: string,
    connectedTo: string,
    inputs: FlowNamedValueInput[],
    outputsToAssign: FlowLogicAssignment[],
    flowVariables: FlowLogicAssignment[]
): FlowLogicInsert {
    return {
        order,
        uiUniqueIdentifier,
        parent: parentUiId,
        parentUiId,
        connectedTo,
        metadata: "{\"predicates\":[]}",
        flowSysId,
        generationSource: "",
        definitionId: row.id,
        type: "flowlogic",
        inputs,
        outputsToAssign,
        ...(flowVariables.length ? { flowVariables } : {}),
        flowLogicDefinition: flowLogicDefinitionCopy(row)
    };
}

/**
 * Build one `flowLogics.insert` entry. Keys, in order:
 * `order` (string), `uiUniqueIdentifier`, `parent`, `parentUiId` (both the enclosing block's identity
 * or `''`), `connectedTo` (the paired block's identity or `''`), `metadata` (the string
 * `{"predicates":[]}`), `flowSysId`, `generationSource` (`''`), `definitionId`, `type` (`flowlogic`),
 * `inputs`, `outputsToAssign`, `flowVariables` (only when not empty), `flowLogicDefinition`
 * ({@link flowLogicDefinitionCopy}).
 *
 * Inputs:
 * - If, Else If, Do the following until: always `condition_name` (the label, `''` when not given),
 *   then `condition`. The condition is checked as written (before `resolveValue`).
 * - Catch, Top Level Catch: `enabled`, `1` unless `inputs.enabled` is false (`0`).
 * - Then every other `inputs` member, stringified (`null` is `''`).
 * - Set Flow Variables: `values` becomes `flowVariables` (`{id: '', name, children, displayValue, value}`);
 *   Assign Subflow Outputs: `values` becomes `outputsToAssign` (no `id`).
 *
 * Else and Else If are built with whatever `connectedToUiId` the caller gives, `''` included. That is
 * what the spike instance accepted (an Else with empty `connectedTo` saved and read
 * back as `ELSE`); whether the engine pairs such an Else with the preceding If at run time is NOT
 * verified (the spike flow was not run).
 *
 * Pure; nothing is sent. Link targets are not checked here (they need the rest of the flow): use
 * {@link planFlowLogicInserts}, or {@link validateStepPlan} on the whole plan.
 *
 * @throws Error for an invalid spec ({@link validateFlowLogicSpecs} rules for one spec), an invalid flow
 *   sys_id, a blank identity, a non-string link, or a missing connection on Catch, Top Level Catch,
 *   Parallel Branch or Decision.
 */
export function buildFlowLogicInsert(args: FlowLogicInsertArgs): FlowLogicInsert {
    if (!isRecord(args)) {
        throw new Error("Flow logic insert arguments are required.");
    }
    if (!isFlowSysId(args.flowSysId)) {
        throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
    }
    const key = validateSpec(args.spec, 0, false, false);
    const spec = args.spec;
    const uiUniqueIdentifier = args.uiUniqueIdentifier;
    if (typeof uiUniqueIdentifier !== "string" || !uiUniqueIdentifier.trim()) {
        throw new Error(`Flow logic at order ${spec.order}: uiUniqueIdentifier must be a non-blank string.`);
    }
    const parentUiId = args.parentUiId ?? "";
    const connectedTo = args.connectedToUiId ?? "";
    if (typeof parentUiId !== "string" || typeof connectedTo !== "string") {
        throw new Error(`Flow logic at order ${spec.order}: parentUiId and connectedToUiId must be strings (identities, or '').`);
    }
    if (parentUiId === uiUniqueIdentifier || connectedTo === uiUniqueIdentifier) {
        throw new Error(`Flow logic at order ${spec.order} cannot be its own parent or connection.`);
    }
    if (CONNECTION_REQUIRED_KEYS.has(key) && !connectedTo) {
        throw new Error(`Flow logic at order ${spec.order} is a ${blockName(key)} block and needs the identity of the block it pairs with. ${NO_WRITE}`);
    }
    const resolve = args.resolveValue ?? identity;
    const row = FLOW_LOGIC_DEFINITIONS[key];
    return assembleInsert(
        args.flowSysId,
        row,
        String(spec.order),
        uiUniqueIdentifier,
        parentUiId,
        connectedTo,
        insertInputs(key, spec, resolve),
        key === "assign subflow outputs" ? assignments(spec, resolve, false) : [],
        key === "set flow variables" ? assignments(spec, resolve, true) : []
    );
}

/**
 * Build a `flowLogics.update` entry for a saved block:
 * `{uiUniqueIdentifier, type: 'flowlogic'}` plus `inputs` (only the named ones) and/or `parent` and
 * `parentUiId` (the same value) and/or `order`.
 *
 * Each input must already exist on the saved block (by name); its value is stringified (`null` is `''`)
 * and a boolean-typed saved input turns `true`/`false` into `1`/`0`. A new `condition` is checked with
 * `validateFlowCondition` before `resolveValue`. Pure; nothing is sent. Whether a new parent is a
 * container, and that no cycle results, is for {@link validateStepPlan} on the final plan.
 *
 * @throws Error for a saved block without identity, an input the block does not have, an invalid
 *   condition, a non-positive order, or an update that changes nothing.
 */
export function buildFlowLogicUpdate(args: FlowLogicUpdateArgs): FlowLogicUpdate {
    if (!isRecord(args) || !isRecord(args.step)) {
        throw new Error("Flow logic update needs the saved block (step).");
    }
    const step = args.step;
    const uiUniqueIdentifier = uiIdOf(step);
    if (!uiUniqueIdentifier) {
        throw new Error("The saved flow logic block has no uiUniqueIdentifier; refusing to update it.");
    }
    const row = flowLogicDefinitionById(stringOf(step["definitionId"]));
    const where = `${row?.name ?? "Flow logic"} at order ${stringOf(step["order"]) || "?"}`;
    const resolve = args.resolveValue ?? identity;
    const update: FlowLogicUpdate = { uiUniqueIdentifier, type: "flowlogic" };
    const savedInputs = inputList(step);
    for (const [name, value] of Object.entries(args.inputs ?? {})) {
        if (value !== null && !["string", "number", "boolean"].includes(typeof value)) {
            throw new Error(`${where}: input ${name} must be a string, number, boolean or null.`);
        }
        const saved = savedInputs.find(input => input["name"] === name);
        if (!saved) {
            const names = savedInputs.map(input => stringOf(input["name"])).filter(Boolean).join(", ") || "none";
            throw new Error(`${where} has no input "${name}"; it has ${names}. ${NO_WRITE}`);
        }
        const text = textInput(value ?? "", saved);
        if (name === "condition") assertCondition(text, where);
        (update.inputs ??= []).push({ name, value: envelope(resolve(text)) });
    }
    if (args.parentUiId !== undefined) {
        if (typeof args.parentUiId !== "string" || args.parentUiId === uiUniqueIdentifier) {
            throw new Error(`${where}: parentUiId must be another block's identity or ''.`);
        }
        update.parent = args.parentUiId;
        update.parentUiId = args.parentUiId;
    }
    if (args.order !== undefined) {
        if (!isPositiveInteger(args.order)) {
            throw new Error(`${where}: order must be a positive integer.`);
        }
        update.order = String(args.order);
    }
    if (!update.inputs && update.parent === undefined && update.order === undefined) {
        throw new Error(`${where}: the update changes nothing.`);
    }
    return update;
}

// ================================================================
// Links and whole-plan validation
// ================================================================

/** The label a link is resolved for; decides which target kinds are accepted. */
export type FlowLogicLinkRole = "parent" | "connection";

/**
 * Resolve a parent or connection given as step orders and/or identities to one logic block's
 * `uiUniqueIdentifier`.
 *
 * - Every supplied value (`undefined` skipped) must name a logic step of `steps` by `order` or by
 *   `uiUniqueIdentifier`, other than `ownerUiId`, and all must name the same step.
 * - `parent`: the target must be a container ({@link CONTAINER_LOGIC_TYPES}).
 * - `connection`: the target's definition must be in the owner definition's `connectedTo` list
 *   (Catch to Try; Top Level Catch to Try or Top Level Try; Parallel Branch to Do the following in
 *   Parallel; Decision to Make a decision; Else and Else If to If or Else If). A block whose
 *   definition pairs with nothing accepts no connection.
 *
 * @param ownerDefinitionId The definition of the step the link belongs to (needed for `connection`)
 * @returns The target's identity, or `''` when no value was supplied.
 * @throws Error for an absent, non-logic or self target, conflicting aliases, or a wrong target kind.
 */
export function resolveFlowLogicLink(
    steps: FlowStepPlanEntry[],
    values: Array<string | number | undefined>,
    role: FlowLogicLinkRole,
    ownerUiId: string,
    ownerDefinitionId = ""
): string {
    const supplied = values.filter(value => value !== undefined && value !== "");
    if (!supplied.length) return "";
    const targets = supplied.map(value => {
        const text = String(value);
        const target = (typeof value === "number" ? undefined : steps.find(step => step.uiUniqueIdentifier === text))
            ?? steps.find(step => step.order === text);
        if (!target || target.kind !== "logic" || target.uiUniqueIdentifier === ownerUiId) {
            throw new Error(`The ${role} target ${quote(value)} is absent, not a flow logic block, or the step itself. ${NO_WRITE}`);
        }
        return target;
    });
    if (new Set(targets.map(target => target.uiUniqueIdentifier)).size !== 1) {
        throw new Error(`Conflicting ${role} aliases ${supplied.map(quote).join(", ")}: they name different blocks. ${NO_WRITE}`);
    }
    const target = targets[0];
    const targetRow = flowLogicDefinitionById(target.definitionId ?? "");
    if (role === "parent") {
        if (!isContainerLogicDefinition(target.definitionId ?? "")) {
            throw new Error(`Parent target ${quote(supplied[0])} (${targetRow?.name ?? "unknown block"}) cannot contain children. ${NO_WRITE}`);
        }
        return target.uiUniqueIdentifier;
    }
    const ownerRow = flowLogicDefinitionById(ownerDefinitionId);
    const allowed = (ownerRow?.connectedTo ?? "").split(",").filter(Boolean);
    if (!allowed.includes(target.definitionId ?? "")) {
        const wanted = allowed.map(id => flowLogicDefinitionById(id)?.name ?? id).join(" or ");
        throw new Error(wanted
            ? `${ownerRow?.name ?? "Flow logic"} must connect to a ${wanted} block; ${quote(supplied[0])} is ${targetRow?.name ?? "another block"}. ${NO_WRITE}`
            : `${ownerRow?.name ?? "This block"} does not pair with another block; remove connectedTo. ${NO_WRITE}`);
    }
    return target.uiUniqueIdentifier;
}

function parentOf(step: FlowStepPlanEntry): string {
    return step.parentUiId || step.parent || "";
}

/**
 * The whole-plan check that runs before any write, over every step the flow will have: saved steps that survive
 * plus the actions, logic blocks and subflow steps being inserted, with updates applied.
 *
 * Refuses:
 * - two steps with the same `order` (compared as strings, across all kinds) or the same identity;
 * - a step whose `parent` and `parentUiId` differ, or that still has an unresolved `parentOrder`;
 * - a parent that is not a step of the plan, not a logic block, or a block of the table that is not a
 *   container (a saved block whose definition is not in {@link FLOW_LOGIC_DEFINITIONS} is not judged);
 * - a parent cycle;
 * - a Catch not connected to a Try, or a Top Level Catch not connected to a Top Level Try;
 * - a Try with more than one Catch; a Catch whose parent differs from its Try's;
 * - a Parallel Branch not connected to a Do the following in Parallel, or a Decision not connected to
 *   a Make a decision.
 *
 * Else and Else If may have an empty `connectedTo` (run-time pairing unverified).
 *
 * @throws Error describing the first problem; nothing has been sent.
 */
export function validateStepPlan(steps: FlowStepPlanEntry[]): void {
    if (!Array.isArray(steps)) {
        throw new Error("The step plan must be an array.");
    }
    const byOrder = new Map<string, FlowStepPlanEntry>();
    const byUi = new Map<string, FlowStepPlanEntry>();
    for (const step of steps) {
        if (!isRecord(step) || !["action", "logic", "subflow"].includes(step.kind)) {
            throw new Error("Each planned step needs kind action, logic or subflow.");
        }
        const order = String(step.order ?? "");
        const ui = step.uiUniqueIdentifier;
        if (!order || typeof ui !== "string" || !ui) {
            throw new Error(`A planned ${step.kind} step has no order or no identity. ${NO_WRITE}`);
        }
        const holder = byOrder.get(order);
        if (holder) {
            throw new Error(`Step order ${order} is used by both a ${holder.kind} step and a ${step.kind} step; orders must be unique across actions, logic and subflow steps. ${NO_WRITE}`);
        }
        if (byUi.has(ui)) {
            throw new Error(`Step identity ${ui} is used more than once. ${NO_WRITE}`);
        }
        byOrder.set(order, step);
        byUi.set(ui, step);
    }
    const paired = new Set<string>();
    for (const step of steps) {
        const where = `${step.kind} step at order ${step.order}`;
        if (step.parentOrder !== undefined) {
            throw new Error(`The ${where} still has an unresolved parentOrder; resolve it to the block's identity first.`);
        }
        if (step.parent && step.parentUiId && step.parent !== step.parentUiId) {
            throw new Error(`The ${where} has conflicting parent and parentUiId. ${NO_WRITE}`);
        }
        const parent = parentOf(step);
        if (parent) {
            const target = byUi.get(parent);
            if (!target) {
                throw new Error(`The ${where} has parent ${parent}, which is not a step of the flow. ${NO_WRITE}`);
            }
            // A saved block whose definition is not in the table is not judged (it may be a container).
            const known = flowLogicDefinitionById(target.definitionId ?? "") !== undefined;
            if (target.kind !== "logic" || (known && !isContainerLogicDefinition(target.definitionId ?? ""))) {
                throw new Error(`The ${where} has parent ${parent} (a ${target.kind} step at order ${target.order}), which cannot contain children. ${NO_WRITE}`);
            }
        }
        const seen = new Set([step.uiUniqueIdentifier]);
        let cursor = parent;
        while (cursor && byUi.has(cursor)) {
            if (seen.has(cursor)) {
                throw new Error(`Cyclic parent links through the ${where}. ${NO_WRITE}`);
            }
            seen.add(cursor);
            cursor = parentOf(byUi.get(cursor));
        }
        if (step.kind !== "logic") continue;
        const definitionId = step.definitionId ?? "";
        const tryId = CATCH_PAIRS[definitionId];
        if (tryId) {
            const target = byUi.get(step.connectedTo ?? "");
            if (!target || target.definitionId !== tryId) {
                throw new Error(`The ${definitionId === CATCH_ID ? "Catch" : "Top Level Catch"} at order ${step.order} must connect to a ${definitionId === CATCH_ID ? "Try" : "Top Level Try"} block. ${NO_WRITE}`);
            }
            if (paired.has(target.uiUniqueIdentifier)) {
                throw new Error(`The Try at order ${target.order} already has a Catch; a Try has at most one. ${NO_WRITE}`);
            }
            paired.add(target.uiUniqueIdentifier);
            if (parentOf(target) !== parent) {
                throw new Error(`The Catch at order ${step.order} and its Try at order ${target.order} must be siblings (same parent). ${NO_WRITE}`);
            }
            continue;
        }
        const row = flowLogicDefinitionById(definitionId);
        if (row && (row.type === "PARALLELBLOCK" || row.type === "DECISIONBLOCK")) {
            const target = byUi.get(step.connectedTo ?? "");
            if (!target || target.definitionId !== row.connectedTo) {
                throw new Error(`The ${row.name} at order ${step.order} must connect to a ${flowLogicDefinitionById(row.connectedTo)?.name ?? "parent"} block. ${NO_WRITE}`);
            }
        }
    }
}

// ================================================================
// Planning
// ================================================================

/**
 * Plan the `flowLogics.insert` entries for a set of specs, in the context of the flow's other steps:
 *
 * 1. {@link validateFlowLogicSpecs}.
 * 2. Allocate each block's identity (`uiIds[order]`, else `newId()`), and register it with its order and
 *    definition beside `steps`; an order already used by any step is refused.
 * 3. Resolve each spec's `parentOrder` / `parentUiId` and `connectedToOrder` / `connectedTo`
 *    ({@link resolveFlowLogicLink}), and every `steps` entry's `parentOrder` (actions or subflow steps
 *    of the same patch nested in a new block).
 * 4. Build the inserts ({@link buildFlowLogicInsert}) and run {@link validateStepPlan} on the result.
 *
 * Pure; nothing is sent.
 *
 * @returns The inserts in spec order, every step with its parent resolved (`parentOrder` removed,
 *   `parent` = `parentUiId`), and the new identities by order.
 * @throws Error for any refused spec, link or plan; nothing has been sent.
 */
export function planFlowLogicInserts(args: FlowLogicPlanArgs): FlowLogicPlan {
    if (!isRecord(args)) {
        throw new Error("Flow logic plan arguments are required.");
    }
    validateFlowLogicSpecs(args.specs, { hasErrorHandling: args.hasErrorHandling === true });
    if (!isFlowSysId(args.flowSysId)) {
        throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
    }
    const others: FlowStepPlanEntry[] = (args.steps ?? []).map(step => ({ ...step }));
    const newId = args.newId ?? newUiUniqueIdentifier;
    const uiIdByOrder: Record<string, string> = {};
    const logicSteps: FlowStepPlanEntry[] = args.specs.map(spec => {
        const order = String(spec.order);
        const holder = others.find(step => String(step.order) === order);
        if (holder) {
            throw new Error(`Flow logic order ${order} is already used by the ${holder.kind} step ${holder.uiUniqueIdentifier}; orders must be unique across actions, logic and subflow steps. ${NO_WRITE}`);
        }
        const ui = args.uiIds?.[order] ?? newId();
        uiIdByOrder[order] = ui;
        return {
            kind: "logic",
            order,
            uiUniqueIdentifier: ui,
            definitionId: flowLogicDefinitionFor(spec.type)?.id ?? ""
        };
    });
    const all = [...others, ...logicSteps];

    const inserts = args.specs.map((spec, index) => {
        const entry = logicSteps[index];
        const parentUiId = resolveFlowLogicLink(all, [spec.parentOrder, spec.parentUiId], "parent", entry.uiUniqueIdentifier);
        const connectedTo = resolveFlowLogicLink(all, [spec.connectedToOrder, spec.connectedTo], "connection", entry.uiUniqueIdentifier, entry.definitionId);
        entry.parent = parentUiId;
        entry.parentUiId = parentUiId;
        entry.connectedTo = connectedTo;
        return buildFlowLogicInsert({
            flowSysId: args.flowSysId,
            spec,
            uiUniqueIdentifier: entry.uiUniqueIdentifier,
            parentUiId,
            connectedToUiId: connectedTo,
            resolveValue: args.resolveValue
        });
    });

    for (const step of others) {
        if (step.parentOrder === undefined) continue;
        const parentOrder = step.parentOrder;
        delete step.parentOrder;
        const resolved = resolveFlowLogicLink(all, [parentOrder, step.parentUiId || step.parent || undefined], "parent", step.uiUniqueIdentifier);
        step.parent = resolved;
        step.parentUiId = resolved;
    }
    validateStepPlan(all);
    return { inserts, steps: all, uiIdByOrder };
}

// ================================================================
// Top-level error handling
// ================================================================

/**
 * Check an `errorHandling` value: an
 * object with only `actions`, an array of objects with a non-blank string `type` and optional object
 * `inputs`, and nothing else (identities are allocated, never accepted).
 *
 * @throws Error naming the first problem.
 */
export function validateErrorHandling(errorHandling: unknown): asserts errorHandling is FlowErrorHandlingSpec {
    if (!isRecord(errorHandling)) {
        throw new Error("Flow errorHandling must be an object.");
    }
    for (const key of Object.keys(errorHandling)) {
        if (key !== "actions") throw new Error(`Unsupported errorHandling field ${key}.`);
    }
    const actions = errorHandling["actions"];
    if (actions === undefined) return;
    if (!Array.isArray(actions)) {
        throw new Error("Flow errorHandling.actions must be an array.");
    }
    (actions as unknown[]).forEach((action, index) => {
        if (!isRecord(action)) throw new Error(`Error action ${index + 1} must be an object.`);
        if (typeof action["type"] !== "string" || !action["type"].trim()) throw new Error(`Error action ${index + 1} requires type.`);
        for (const key of Object.keys(action)) {
            if (key !== "type" && key !== "inputs") {
                throw new Error(`Unsupported error action field ${key}; identities are allocated by the provider editor.`);
            }
        }
        if (action["inputs"] !== undefined && !isRecord(action["inputs"])) {
            throw new Error(`Error action ${index + 1} inputs must be an object.`);
        }
    });
}

/**
 * Plan the top-level error handler of a flow that does not have one yet (the insert path):
 *
 * 1. A Top Level Try at order `0`, no parent, no connection, `inputs: []`.
 * 2. `reparent`: every step without a parent (actions, subflow steps and logic blocks) moves under the
 *    Try. Apply it to inserts with {@link applyTopLevelTryParent}; saved steps need an update each
 *    (`{uiUniqueIdentifier, type, parent: tryUiId, parentUiId: tryUiId}`; subflows also need their `id`).
 * 3. A Top Level Catch at the highest leading step order plus one, no parent, `connectedTo` the Try,
 *    input `enabled` = `1`. Its pill source name is `Error Handler`.
 * 4. The error actions go at `firstErrorOrder`, `firstErrorOrder + 1`, ... with the Catch as parent;
 *    `{{error.message}}` and `{{error.code}}` in their inputs name the Catch's
 *    `{{<catchUiId>.__status__.message|code}}` (`rewriteStepPills` with `catchUiId`, NSE-118).
 *
 * Reusing an existing Try and Catch pair (update of a saved flow) is NSE-127; a flow that already has
 * a Top Level Try or Top Level Catch is refused here.
 *
 * @param args.steps Every step the flow will have before the handler is added (saved and planned).
 * @throws Error for steps with missing, duplicated or unparseable orders or identities, or an existing
 *   top-level block; nothing has been sent.
 */
export function planErrorHandling(args: {
    flowSysId: string;
    steps: FlowStepPlanEntry[];
    newId?: () => string;
}): FlowErrorHandlingPlan {
    if (!isRecord(args) || !isFlowSysId(args.flowSysId)) {
        throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
    }
    const steps = Array.isArray(args.steps) ? args.steps : [];
    const orders = steps.map(step => String(step.order ?? ""));
    const identities = steps.map(step => step.uiUniqueIdentifier);
    if (steps.some(step => !step.uiUniqueIdentifier || leadingStepOrder(step.order) === null)
        || new Set(orders).size !== orders.length || new Set(identities).size !== identities.length) {
        throw new Error(`Ambiguous step orders or identities; cannot place the error handler. ${NO_WRITE}`);
    }
    if (steps.some(step => step.definitionId === TOP_LEVEL_TRY_ID || step.definitionId === TOP_LEVEL_CATCH_ID)) {
        throw new Error("The flow already has a top-level Try or Catch; reusing an existing error handler is the update path, not this one. " + NO_WRITE);
    }
    const newId = args.newId ?? newUiUniqueIdentifier;
    const tryUiId = newId();
    const catchUiId = newId();
    const reparent = steps.filter(step => !parentOf(step)).map(step => step.uiUniqueIdentifier);
    const catchOrder = Math.max(0, ...steps.map(step => leadingStepOrder(step.order) ?? 0)) + 1;
    const tryInsert = assembleInsert(args.flowSysId, FLOW_LOGIC_DEFINITIONS["top level try"], "0", tryUiId, "", "", [], [], []);
    const catchInsert = assembleInsert(
        args.flowSysId,
        FLOW_LOGIC_DEFINITIONS["top level catch"],
        String(catchOrder),
        catchUiId,
        "",
        tryUiId,
        [{ name: "enabled", value: envelope("1") }],
        [],
        []
    );
    return { tryInsert, catchInsert, tryUiId, catchUiId, catchOrder, firstErrorOrder: catchOrder + 1, reparent };
}

/**
 * Move the inserts listed in `plan.reparent` under the Top Level Try (sets `parent` and `parentUiId`).
 * Inserts with a parent, and the Try and Catch themselves, are left alone. Mutates and returns `inserts`.
 */
export function applyTopLevelTryParent<T extends { uiUniqueIdentifier: string; parent?: string; parentUiId?: string }>(
    inserts: T[],
    plan: Pick<FlowErrorHandlingPlan, "reparent" | "tryUiId">
): T[] {
    const move = new Set(plan.reparent);
    for (const insert of inserts) {
        if (move.has(insert.uiUniqueIdentifier) && !insert.parent && !insert.parentUiId) {
            insert.parent = plan.tryUiId;
            insert.parentUiId = plan.tryUiId;
        }
    }
    return inserts;
}

// ================================================================
// Preservation check
// ================================================================

function clone(value: unknown): unknown {
    return value === undefined || value === null ? value : JSON.parse(JSON.stringify(value)) as unknown;
}

function maskInputValue(input: Record<string, unknown>): Record<string, unknown> {
    const copy = clone(input) as Record<string, unknown>;
    for (const field of ["value", "displayValue"]) {
        const current = copy[field];
        if (isRecord(current) && Object.prototype.hasOwnProperty.call(current, "value")) current["value"] = null;
        else if (Object.prototype.hasOwnProperty.call(copy, field)) copy[field] = null;
    }
    return copy;
}

/**
 * Check that a patch changed no saved logic block beyond what it asked for. Compares `before` minus deleted blocks with `after` minus
 * inserted blocks; for an updated block the updated keys are ignored, and when the update set inputs
 * the derived `name`, `displayText` (and `metadata`, for a new `condition`) are ignored and the changed
 * inputs compared without their values (inputs compared by name, in any order).
 *
 * @param deletes The deleted blocks' ids (`sysId`/`id`/`sys_id`, else `uiUniqueIdentifier`).
 * @returns One message when something else changed; empty when preserved.
 */
export function verifyLogicPreserved(
    before: FlowDefinitionReadResult,
    after: FlowDefinitionReadResult,
    inserts: Array<{ uiUniqueIdentifier: string }>,
    updates: FlowLogicUpdate[],
    deletes: string[] = []
): string[] {
    if (!before?.success || !after?.success) {
        return ["Flow logic preservation could not be verified: a definition was not read."];
    }
    const inserted = new Set(inserts.map(insert => insert.uiUniqueIdentifier));
    const mask = (steps: Record<string, unknown>[] | undefined, isAfter: boolean): Record<string, unknown>[] =>
        (steps ?? []).filter(step => (isAfter ? !inserted.has(uiIdOf(step)) : !deletes.includes(savedIdOf(step)))).map(step => {
            const copy = clone(step) as Record<string, unknown>;
            const update = updates.find(entry => entry.uiUniqueIdentifier === uiIdOf(step));
            if (update) {
                for (const key of Object.keys(update)) {
                    if (!["uiUniqueIdentifier", "type", "inputs"].includes(key)) delete copy[key];
                }
            }
            if (update?.inputs) {
                const changed = new Set(update.inputs.map(input => input.name));
                for (const key of ["name", "displayText", ...(changed.has("condition") ? ["metadata"] : [])]) delete copy[key];
                copy["inputs"] = inputList(copy)
                    .map(input => (changed.has(stringOf(input["name"])) ? maskInputValue(input) : input))
                    .sort((a, b) => stringOf(a["name"]).localeCompare(stringOf(b["name"])));
            }
            return copy;
        });
    if (!isDeepStrictEqual(mask(before.flowLogicInstances, false), mask(after.flowLogicInstances, true))) {
        return ["Saved flow logic changed in fields the patch did not set; preservation failed."];
    }
    return [];
}
