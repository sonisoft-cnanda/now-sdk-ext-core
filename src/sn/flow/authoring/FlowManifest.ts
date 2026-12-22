import {
    FlowErrorHandlingSpec,
    FlowKind,
    FlowLogicSpec,
    FlowRunAs,
    FlowStageSpec,
    FlowTriggerSpec,
    FlowVariableSpec,
    SubflowInputSpec,
    SubflowOutputSpec,
    SubflowStepSpec,
    exactMatchQueryProblem,
    isFlowTransactionScope
} from "./FlowAuthoringModels";
import { validateTriggerSpec } from "./FlowTriggers";
import { validateErrorHandling, validateFlowLogicSpecs } from "./FlowLogic";
import { validateSubflowInputSpecs, validateSubflowOutputSpecs, validateSubflowStepSpecs } from "./FlowSubflows";
import { validateFlowVariableSpecs } from "./FlowVariables";
import { validateStageSpecs } from "./FlowStages";

// ================================================================
// Manifest types
// ================================================================

/** An action step of a manifest. */
export interface FlowManifestAction {
    /** Action type display name or sys_id. */
    type: string;
    /** Input values by declared input name. Strings may carry data pills. */
    inputs?: Record<string, unknown>;
    /** Positive integer, unique across actions, logic and subflow steps; default the 1-based list position. */
    order?: number;
    /** The enclosing logic block: an order (number or digit string) or a step identity. Alias of `parentOrder` / `parentUiId`. */
    parent?: number | string;
    parentOrder?: number | string;
    parentUiId?: string;
}

/** A flow logic block of a manifest (`logic[]` / `flowLogics[]`). */
export interface FlowManifestLogic {
    order: number;
    /** Block name (`If`, `Else If`, `For Each`, ...). `name` is an alias. */
    type?: string;
    name?: string;
    parent?: number | string;
    parentOrder?: number | string;
    parentUiId?: string;
    /** The block this one pairs with: an order (number or digit string) or an identity. */
    connectedTo?: number | string;
    connectedToOrder?: number | string;
    condition?: string;
    /** The condition's label; `condition_name` and `conditionName` are aliases. */
    condition_name?: string;
    conditionName?: string;
    label?: string;
    values?: Record<string, string>;
    inputs?: Record<string, string | number | boolean | null>;
}

/** A step that calls a subflow (`subflows[]` / `subFlows[]`). */
export interface FlowManifestSubflowStep {
    /** The subflow's name or sys_id; `subflowSysId` is an alias. */
    subflow?: string;
    subflowSysId?: string;
    inputs?: Record<string, unknown>;
    /** Default: after every action and logic block. */
    order?: number;
    parent?: number | string;
    parentOrder?: number | string;
    parentUiId?: string;
    comment?: string;
    waitForCompletion?: boolean;
    /** Update-only; `true` is refused at creation, `false` is ignored. */
    insert?: boolean;
}

/** A flow variable of a manifest (`flowVariables[]` / `variables[]`). */
export interface FlowManifestVariable {
    /** Default `label`. Must already be what the instance stores (lower case, `a-z0-9_`). */
    name?: string;
    label?: string;
    type?: string;
    /** Overrides the type's display label. */
    type_label?: string;
    order?: number;
    mandatory?: boolean;
    readonly?: boolean;
    uiUniqueIdentifier?: string;
}

/** A stage of a manifest. `states` and `stageId` are not accepted at creation. */
export interface FlowManifestStage {
    label: string;
    value?: string;
    order?: number;
    /** Informational; never sent. */
    system?: boolean;
    /** Leading orders of the steps on this stage; 0 is before the first step. */
    componentIndexes?: number[];
    duration?: string;
}

/** The top-level error handler of a manifest: actions run in a Top Level Catch. */
export interface FlowManifestErrorHandling {
    actions?: Array<{ type: string; inputs?: Record<string, unknown> }>;
}

/**
 * A declarative description of a whole flow or subflow.
 * Two aliases of one concept (`logic` and `flowLogics`, `subflows` and `subFlows`, `flowVariables` and
 * `variables`, `stageTemplate` and `stageSet` with different values) are refused, as are unknown keys.
 */
export interface FlowManifest {
    name: string;
    /** `global` or an application's sys_scope sys_id. */
    scope: string;
    /** Default `flow`. */
    type?: "flow" | "subflow";
    description?: string;
    /** Default `user`. */
    runAs?: "user" | "system";
    /** Required for a flow, refused for a subflow. */
    trigger?: FlowTriggerSpec;
    /** Required (may be empty) for a flow, optional for a subflow. */
    actions?: FlowManifestAction[];
    logic?: FlowManifestLogic[];
    flowLogics?: FlowManifestLogic[];
    subflows?: FlowManifestSubflowStep[];
    subFlows?: FlowManifestSubflowStep[];
    flowVariables?: FlowManifestVariable[];
    variables?: FlowManifestVariable[];
    stages?: FlowManifestStage[];
    /** A stage set name, table or sys_id; used only when `stages` is absent or empty. `stageSet` is an alias. */
    stageTemplate?: string;
    stageSet?: string;
    /** Subflow only. */
    inputs?: SubflowInputSpec[];
    /** Subflow only. */
    outputs?: SubflowOutputSpec[];
    errorHandling?: FlowManifestErrorHandling;
}

/** An action of a normalized manifest: order defaulted, parent aliases folded. */
export interface NormalizedManifestAction {
    type: string;
    inputs: Record<string, unknown>;
    order: number;
    parentOrder?: number;
    parentUiId?: string;
}

/**
 * A manifest after {@link validateFlowManifest}: one name per concept, orders defaulted, every list
 * present (possibly empty), shaped for the core builders.
 */
export interface NormalizedFlowManifest {
    name: string;
    scope: string;
    type: FlowKind;
    description: string;
    runAs: FlowRunAs;
    /** Present for a flow, absent for a subflow. */
    trigger?: FlowTriggerSpec;
    actions: NormalizedManifestAction[];
    logic: FlowLogicSpec[];
    /** Orders assigned (default after every action and logic block). */
    subflows: Array<SubflowStepSpec & { order: number }>;
    variables: FlowVariableSpec[];
    stages: FlowStageSpec[];
    /** Set only when `stages` is empty. */
    stageTemplate?: string;
    inputs: SubflowInputSpec[];
    outputs: SubflowOutputSpec[];
    errorHandling?: FlowErrorHandlingSpec;
    /** Things that were accepted but ignored (for example a stage template beside explicit stages). */
    warnings: string[];
}

// ================================================================
// Validation and normalization (pure)
// ================================================================

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
    "name", "scope", "type", "description", "runAs", "trigger", "actions", "logic", "flowLogics", "subflows", "subFlows",
    "flowVariables", "variables", "stages", "stageTemplate", "stageSet", "inputs", "outputs", "errorHandling"
]);
const ACTION_KEYS: ReadonlySet<string> = new Set(["type", "inputs", "order", "parent", "parentOrder", "parentUiId"]);
const LOGIC_KEYS: ReadonlySet<string> = new Set([
    "order", "type", "name", "parent", "parentOrder", "parentUiId", "connectedTo", "connectedToOrder",
    "condition", "condition_name", "conditionName", "label", "values", "inputs"
]);
const SUBFLOW_STEP_KEYS: ReadonlySet<string> = new Set([
    "subflow", "subflowSysId", "inputs", "order", "parent", "parentOrder", "parentUiId", "comment", "waitForCompletion", "insert"
]);
const VARIABLE_KEYS: ReadonlySet<string> = new Set(["name", "label", "type", "type_label", "order", "mandatory", "readonly", "uiUniqueIdentifier"]);
const STAGE_KEYS: ReadonlySet<string> = new Set(["label", "value", "order", "system", "componentIndexes", "duration"]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function nonBlank(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

/** A value as text for a message: strings as they are, anything else as JSON. */
function describe(value: unknown): string {
    return typeof value === "string" ? value : JSON.stringify(value) ?? typeof value;
}

function checkKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, where: string): void {
    for (const key of Object.keys(value)) {
        if (!allowed.has(key)) {
            throw new Error(`${where} field "${key}" is not supported (allowed: ${[...allowed].join(", ")}).`);
        }
    }
}

/** One list from two alias keys; refuses both. `undefined` when neither is present. */
function aliasList(manifest: Record<string, unknown>, primary: string, alias: string): unknown[] | undefined {
    const a = manifest[primary];
    const b = manifest[alias];
    if (a !== undefined && b !== undefined) {
        throw new Error(`Specify ${primary} or ${alias}, not both.`);
    }
    const raw = a ?? b;
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) {
        throw new Error(`Flow manifest ${a !== undefined ? primary : alias} must be an array.`);
    }
    return raw as unknown[];
}

/**
 * Fold `parent` / `parentOrder` / `parentUiId` (aliases) into one link: an order (positive integer
 * or digit string) becomes `parentOrder`, any other string `parentUiId`. Aliases naming different
 * targets are refused.
 */
function foldLink(raw: Record<string, unknown>, keys: string[], where: string, label: string): { order?: number; uiId?: string } {
    const supplied = keys.filter(key => raw[key] !== undefined).map(key => ({ key, value: raw[key] }));
    if (!supplied.length) return {};
    const targets = supplied.map(({ key, value }) => {
        if (isPositiveInteger(value)) return { order: value };
        if (typeof value === "string" && /^[1-9]\d*$/.test(value.trim())) return { order: Number(value.trim()) };
        if (nonBlank(value) && !/^\d+$/.test(value.trim())) return { uiId: value.trim() };
        throw new Error(`${where}: ${key} must be a positive integer order or a non-blank step identity.`);
    });
    const distinct = new Set(targets.map(target => (target.order !== undefined ? `#${target.order}` : `@${target.uiId}`)));
    if (distinct.size > 1) {
        throw new Error(`${where}: conflicting ${label} aliases (${supplied.map(entry => entry.key).join(", ")}) name different steps.`);
    }
    return targets[0];
}

function normalizeAction(raw: unknown, index: number): NormalizedManifestAction {
    const where = `Action ${index + 1}`;
    if (!isRecord(raw)) throw new Error(`${where} must be an object.`);
    checkKeys(raw, ACTION_KEYS, where);
    if (!nonBlank(raw["type"])) throw new Error(`${where} requires type (an action type name or sys_id).`);
    if (raw["order"] !== undefined && !isPositiveInteger(raw["order"])) throw new Error(`${where} order must be a positive integer.`);
    if (raw["inputs"] !== undefined && !isRecord(raw["inputs"])) throw new Error(`${where} inputs must be an object.`);
    const link = foldLink(raw, ["parentUiId", "parentOrder", "parent"], where, "parent");
    const action: NormalizedManifestAction = {
        type: raw["type"].trim(),
        inputs: { ...((raw["inputs"] as Record<string, unknown>) ?? {}) },
        order: (raw["order"] as number) ?? index + 1
    };
    if (link.order !== undefined) action.parentOrder = link.order;
    if (link.uiId !== undefined) action.parentUiId = link.uiId;
    return action;
}

function normalizeLogic(raw: unknown, index: number): FlowLogicSpec {
    if (!isRecord(raw)) throw new Error(`Flow logic ${index + 1} must be an object.`);
    const where = `Flow logic ${index + 1}${raw["order"] !== undefined ? ` (order ${describe(raw["order"])})` : ""}`;
    checkKeys(raw, LOGIC_KEYS, where);
    if (!isPositiveInteger(raw["order"])) throw new Error(`${where}: order must be a positive integer.`);
    const type = raw["type"];
    const name = raw["name"];
    for (const [key, value] of [["type", type], ["name", name]] as const) {
        if (value !== undefined && !nonBlank(value)) throw new Error(`${where}: ${key} must be a non-blank block name.`);
    }
    if (nonBlank(type) && nonBlank(name) && type.toLowerCase().trim() !== name.toLowerCase().trim()) {
        throw new Error(`${where}: conflicting type and name aliases ("${type}" and "${name}").`);
    }
    const blockType = (nonBlank(type) ? type : nonBlank(name) ? name : "").trim();
    if (!blockType) throw new Error(`${where}: type (or name) is required.`);
    const labels = ["condition_name", "conditionName", "label"].filter(key => raw[key] !== undefined);
    for (const key of labels) {
        if (typeof raw[key] !== "string") throw new Error(`${where}: ${key} must be a string.`);
    }
    if (new Set(labels.map(key => raw[key])).size > 1) {
        throw new Error(`${where}: conflicting condition label aliases (${labels.join(", ")}).`);
    }
    const parent = foldLink(raw, ["parentUiId", "parentOrder", "parent"], where, "parent");
    const connection = foldLink(raw, ["connectedTo", "connectedToOrder"], where, "connectedTo");
    const spec: FlowLogicSpec = { order: raw["order"], type: blockType };
    if (parent.order !== undefined) spec.parentOrder = parent.order;
    if (parent.uiId !== undefined) spec.parentUiId = parent.uiId;
    if (connection.order !== undefined) spec.connectedToOrder = connection.order;
    if (connection.uiId !== undefined) spec.connectedTo = connection.uiId;
    if (raw["condition"] !== undefined) spec.condition = raw["condition"] as string;
    if (labels.length) spec.label = raw[labels[0]] as string;
    if (raw["values"] !== undefined) spec.values = raw["values"] as Record<string, string>;
    if (raw["inputs"] !== undefined) spec.inputs = raw["inputs"] as Record<string, string | number | boolean | null>;
    return spec;
}

function normalizeSubflowStep(raw: unknown, index: number): SubflowStepSpec {
    const where = `Subflow step ${index + 1}`;
    if (!isRecord(raw)) throw new Error(`${where} must be an object.`);
    checkKeys(raw, SUBFLOW_STEP_KEYS, where);
    if (raw["insert"] !== undefined && typeof raw["insert"] !== "boolean") throw new Error(`${where} insert must be a boolean.`);
    if (raw["insert"] === true) {
        throw new Error(`${where} insert applies to a flow update, not creation; creation orders steps directly.`);
    }
    const subflow = raw["subflow"];
    const subflowSysId = raw["subflowSysId"];
    for (const [key, value] of [["subflow", subflow], ["subflowSysId", subflowSysId]] as const) {
        if (value !== undefined && !nonBlank(value)) throw new Error(`${where} ${key} must be a non-blank string.`);
    }
    if (nonBlank(subflow) && nonBlank(subflowSysId) && subflow.trim() !== subflowSysId.trim()) {
        throw new Error(`${where}: conflicting subflow and subflowSysId values.`);
    }
    const target = nonBlank(subflow) ? subflow.trim() : nonBlank(subflowSysId) ? subflowSysId.trim() : "";
    if (!target) throw new Error(`${where} requires subflow (name or sys_id).`);
    const link = foldLink(raw, ["parentUiId", "parentOrder", "parent"], where, "parent");
    const spec: SubflowStepSpec = { subflow: target };
    if (raw["order"] !== undefined) spec.order = raw["order"] as number;
    if (raw["inputs"] !== undefined) spec.inputs = raw["inputs"] as Record<string, unknown>;
    if (link.order !== undefined) spec.parentOrder = link.order;
    if (link.uiId !== undefined) spec.parentUiId = link.uiId;
    if (raw["comment"] !== undefined) spec.comment = raw["comment"] as string;
    if (raw["waitForCompletion"] !== undefined) spec.waitForCompletion = raw["waitForCompletion"] as boolean;
    return spec;
}

function normalizeVariable(raw: unknown, index: number): FlowVariableSpec {
    const where = `Flow variable ${index + 1}`;
    if (!isRecord(raw)) throw new Error(`${where} must be an object.`);
    checkKeys(raw, VARIABLE_KEYS, where);
    const rawName = raw["name"] ?? raw["label"];
    if (!nonBlank(rawName)) throw new Error(`${where} requires a non-empty name.`);
    const spec: FlowVariableSpec = { name: rawName.trim() };
    if (raw["label"] !== undefined) spec.label = raw["label"] as string;
    if (raw["type"] !== undefined) spec.type = raw["type"] as string;
    if (raw["type_label"] !== undefined) spec.typeLabel = raw["type_label"] as string;
    if (raw["order"] !== undefined) spec.order = raw["order"] as number;
    if (raw["mandatory"] !== undefined) spec.mandatory = raw["mandatory"] as boolean;
    if (raw["readonly"] !== undefined) spec.readonly = raw["readonly"] as boolean;
    if (raw["uiUniqueIdentifier"] !== undefined) spec.uiUniqueIdentifier = raw["uiUniqueIdentifier"] as string;
    return spec;
}

function normalizeStage(raw: unknown, index: number): FlowStageSpec {
    const where = `Stage ${index + 1}`;
    if (!isRecord(raw)) throw new Error(`${where} must be an object.`);
    if (raw["states"] !== undefined) throw new Error(`${where} states are not accepted at creation; the default states are sent.`);
    if (raw["stageId"] !== undefined) throw new Error(`${where} stageId is only accepted when updating an existing stage; omit it to insert.`);
    checkKeys(raw, STAGE_KEYS, where);
    return { ...(raw as unknown as FlowStageSpec) };
}

function stageTemplateOf(manifest: Record<string, unknown>): string | undefined {
    const values: string[] = [];
    for (const key of ["stageTemplate", "stageSet"]) {
        const value = manifest[key];
        if (value === undefined) continue;
        if (!nonBlank(value)) throw new Error(`Flow manifest ${key} must be a non-empty string.`);
        values.push(value.trim());
    }
    if (new Set(values).size > 1) throw new Error("Flow manifest stageTemplate and stageSet name different stage sets.");
    return values[0];
}

/**
 * Validate a flow manifest and normalize it. Pure; reads and sends nothing. Throws on the first problem,
 * so a refused manifest never reaches the instance.
 *
 * Checks, in order: a JSON object with only known top-level keys; `name` non-blank and usable for an exact-name lookup; `scope` `global` or a
 * sys_scope sys_id; `type` `flow` or `subflow` (case-insensitive, default `flow`); `runAs` `user` or
 * `system`; `description` a string. A flow needs `trigger` (`validateTriggerSpec`) and an `actions`
 * array; a subflow refuses `trigger`, and `inputs` / `outputs` are accepted only on a subflow
 * (`validateSubflowInputSpecs` / `validateSubflowOutputSpecs`). Each action has only `type`, `inputs`,
 * `order`, `parent`, `parentOrder`, `parentUiId`. `logic`/`flowLogics`, `subflows`/`subFlows`,
 * `flowVariables`/`variables` may not both be given; `name` and `type` of a logic block and its
 * `condition_name` / `conditionName` / `label` aliases must agree. Then the core validators run on the
 * folded specs (`validateFlowLogicSpecs`, `validateSubflowStepSpecs`, `validateFlowVariableSpecs`,
 * which refuses a variable name that sanitizing would change, `validateStageSpecs`,
 * `validateErrorHandling`); `stages[].states` and `stages[].stageId` are refused at creation.
 *
 * Normalization: an action without `order` gets its 1-based list position; a subflow step without one
 * goes after every action and logic block; orders must then be unique across actions, logic and
 * subflow steps (`Ambiguous step identity or order`). A `stageTemplate` (or `stageSet`) is kept only
 * when `stages` is empty; beside explicit stages it is ignored with a warning.
 *
 * @returns The normalized manifest
 * @throws Error naming the first problem
 */
export function validateFlowManifest(manifest: unknown): NormalizedFlowManifest {
    if (!isRecord(manifest)) {
        throw new Error("Flow manifest must be a JSON object.");
    }
    checkKeys(manifest, TOP_LEVEL_KEYS, "Flow manifest");
    const warnings: string[] = [];

    const name = manifest["name"];
    if (!nonBlank(name)) throw new Error("Flow manifest requires name.");
    const nameProblem = exactMatchQueryProblem(name);
    if (nameProblem) throw new Error(`Flow manifest name cannot be used: ${nameProblem}.`);
    const scope = manifest["scope"];
    if (!nonBlank(scope)) throw new Error("Flow manifest requires scope.");
    if (!isFlowTransactionScope(scope)) {
        throw new Error("Flow manifest scope must be 'global' or a 32-character lowercase hex sys_scope sys_id, not a display name.");
    }
    const rawType = manifest["type"] === undefined ? "flow" : describe(manifest["type"]).toLowerCase().trim();
    if (rawType !== "flow" && rawType !== "subflow") {
        throw new Error(`Unsupported flow type "${describe(manifest["type"])}"; expected "flow" or "subflow".`);
    }
    const type: FlowKind = rawType;
    const runAs = manifest["runAs"] ?? "user";
    if (runAs !== "user" && runAs !== "system") {
        throw new Error(`Unsupported flow runAs "${describe(runAs)}"; expected "user" or "system".`);
    }
    const description = manifest["description"] ?? "";
    if (typeof description !== "string") throw new Error("Flow manifest description must be a string.");

    let trigger: FlowTriggerSpec | undefined;
    if (type === "subflow") {
        if (manifest["trigger"] !== undefined) throw new Error("A subflow manifest must not specify a trigger.");
    } else {
        if (manifest["trigger"] === undefined) throw new Error("A flow manifest requires a trigger object.");
        validateTriggerSpec(manifest["trigger"]);
        trigger = { ...(manifest["trigger"] as FlowTriggerSpec) };
    }

    let inputs: SubflowInputSpec[] = [];
    let outputs: SubflowOutputSpec[] = [];
    for (const key of ["inputs", "outputs"]) {
        if (manifest[key] === undefined) continue;
        if (type !== "subflow") throw new Error(`Flow manifest ${key} apply to a subflow only; set type "subflow".`);
        if (!Array.isArray(manifest[key])) throw new Error(`Subflow ${key} must be an array.`);
    }
    if (type === "subflow") {
        inputs = ((manifest["inputs"] as SubflowInputSpec[]) ?? []).map(spec => ({ ...spec }));
        outputs = ((manifest["outputs"] as SubflowOutputSpec[]) ?? []).map(spec => ({ ...spec }));
        validateSubflowInputSpecs(inputs);
        validateSubflowOutputSpecs(outputs);
    }

    const rawActions = manifest["actions"];
    if (type === "flow" && rawActions === undefined) throw new Error("A flow manifest requires an actions array (it may be empty).");
    if (rawActions !== undefined && !Array.isArray(rawActions)) throw new Error("Flow manifest actions must be an array.");
    const actions = ((rawActions as unknown[]) ?? []).map(normalizeAction);

    const hasErrorHandling = manifest["errorHandling"] !== undefined;
    let errorHandling: FlowErrorHandlingSpec | undefined;
    if (hasErrorHandling) {
        validateErrorHandling(manifest["errorHandling"]);
        errorHandling = manifest["errorHandling"];
    }

    const logic = (aliasList(manifest, "logic", "flowLogics") ?? []).map(normalizeLogic);
    validateFlowLogicSpecs(logic, { hasErrorHandling });

    const rawSteps = (aliasList(manifest, "subflows", "subFlows") ?? []).map(normalizeSubflowStep);
    validateSubflowStepSpecs(rawSteps);
    const precedingSteps = actions.length + logic.length;
    const subflows = rawSteps.map((spec, index) => ({ ...spec, order: spec.order ?? precedingSteps + index + 1 }));

    const variables = (aliasList(manifest, "flowVariables", "variables") ?? []).map(normalizeVariable);
    validateFlowVariableSpecs(variables);

    const rawStages = manifest["stages"];
    if (rawStages !== undefined && !Array.isArray(rawStages)) throw new Error("Flow manifest stages must be an array.");
    const stages = ((rawStages as unknown[]) ?? []).map(normalizeStage);
    validateStageSpecs(stages);
    let stageTemplate = stageTemplateOf(manifest);
    if (stageTemplate !== undefined && stages.length > 0) {
        warnings.push(`stageTemplate "${stageTemplate}" was ignored because the manifest lists stages.`);
        stageTemplate = undefined;
    }

    const seen = new Map<number, string>();
    const claim = (order: number, what: string): void => {
        const holder = seen.get(order);
        if (holder) {
            throw new Error(`Ambiguous step identity or order ${order}: used by ${holder} and ${what}. ` +
                "Orders are shared by actions, logic and subflow steps; give every step an explicit, unique order.");
        }
        seen.set(order, what);
    };
    actions.forEach((action, index) => claim(action.order, `action ${index + 1}`));
    logic.forEach((spec, index) => claim(spec.order, `logic block ${index + 1}`));
    subflows.forEach((spec, index) => claim(spec.order, `subflow step ${index + 1}`));

    const normalized: NormalizedFlowManifest = {
        name,
        scope,
        type,
        description,
        runAs,
        actions,
        logic,
        subflows,
        variables,
        stages,
        inputs,
        outputs,
        warnings
    };
    if (trigger) normalized.trigger = trigger;
    if (stageTemplate !== undefined) normalized.stageTemplate = stageTemplate;
    if (errorHandling) normalized.errorHandling = errorHandling;
    return normalized;
}

/** The name the story uses for {@link validateFlowManifest}; same function. */
export const normalizeFlowManifest: (manifest: unknown) => NormalizedFlowManifest = validateFlowManifest;
