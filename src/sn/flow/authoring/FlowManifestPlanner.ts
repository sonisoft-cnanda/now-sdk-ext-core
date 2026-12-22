import {
    CreateFlowDraftOptions,
    FlowActionDefinitionResult,
    FlowActionInsert,
    FlowDefinitionReadResult,
    FlowDraftProperties,
    FlowLabelCachePlan,
    FlowLabelCachePlanOptions,
    FlowLogicInsert,
    FlowNameMatch,
    FlowPatch,
    FlowPatchInsertedIdentities,
    FlowPatchResult,
    FlowPillColumnReader,
    FlowPillSource,
    FlowPillUse,
    FlowStageInsert,
    FlowStageSpec,
    FlowStepPlanEntry,
    FlowSubflowInputInsert,
    FlowSubflowOutputInsert,
    FlowSubflowStepInsert,
    FlowTriggerBuild,
    FlowTriggerDefinition,
    FlowTriggerInsert,
    FlowTriggerSpec,
    FlowVariableInsert,
    ResolvedActionType,
    ResolvedSubflow,
    SubflowStepSpec,
    isFlowSysId
} from "./FlowAuthoringModels";
import { NormalizedFlowManifest, validateFlowManifest } from "./FlowManifest";
import { buildActionInsert, buildTypedInputs } from "./FlowActionSteps";
import {
    actionPillSource,
    collectPatchPillUses,
    logicPillSource,
    rewriteStepPills,
    subflowPillSource,
    triggerPillSource,
    verifyLabelCacheReadback
} from "./FlowDataPills";
import { applyTopLevelTryParent, planErrorHandling, planFlowLogicInserts, validateStepPlan } from "./FlowLogic";
import {
    buildSubflowInputInserts,
    buildSubflowOutputInserts,
    buildSubflowStepInsert,
    planSubflowStep,
    subflowInputsForPills,
    verifySubflowIOReadback
} from "./FlowSubflows";
import { buildFlowVariableInserts, verifyFlowVariablesReadback } from "./FlowVariables";
import { buildStageInserts, verifyStagesPlaced } from "./FlowStages";
import { leadingStepOrder, newUiUniqueIdentifier, verifyInsertedIdentities, verifyStepReadback } from "./FlowReadback";
import { verifyTriggerReadback } from "./FlowTriggers";
import { buildFlowPatchDocument } from "./FlowPatchBuilder";
import type { FlowCreateLeaseOutcome } from "../FlowSafeEdit";
import type { FlowVersionRecord } from "../FlowVersions";
import type { FlowCaptureContext, FlowCaptureReport } from "../FlowCaptureVerifier";

/**
 * The flow id every insert of a {@link FlowCreationPlan} carries until the draft exists (the builders require a sys_id,
 * so a reserved all-zero one is used).
 * {@link withFlowId} replaces it.
 */
export const FLOW_ID_PLACEHOLDER = "00000000000000000000000000000000";

/**
 * The read methods the planner uses. `FlowAuthoringManager` implements all of them; a test can pass
 * a stub. Every method only reads.
 */
export interface FlowManifestPlanReader {
    buildFlowProperties(options: CreateFlowDraftOptions): FlowDraftProperties;
    buildTrigger(flowSysId: string, spec: FlowTriggerSpec): Promise<FlowTriggerBuild>;
    resolveActionType(nameOrSysId: string): Promise<ResolvedActionType>;
    readActionDefinition(actionTypeSysId: string, scope: string): Promise<FlowActionDefinitionResult>;
    resolveSubflow(nameOrSysId: string, callerScope: string): Promise<ResolvedSubflow>;
    resolveStageTemplate(nameTableOrSysId: string): Promise<FlowStageSpec[]>;
    pillColumnReader(): FlowPillColumnReader;
    planLabelCache(uses: FlowPillUse[], sources: FlowPillSource[], options?: FlowLabelCachePlanOptions & { readColumn?: FlowPillColumnReader }): Promise<FlowLabelCachePlan>;
}

/** One step of a creation plan, in the order it is sent (logic, actions, subflow steps). */
export interface FlowCreationPlanStep {
    kind: "action" | "logic" | "subflow";
    /** The step's order as sent (`"0"` for a Top Level Try). */
    order: string;
    /** Action type, block or subflow name. */
    name: string;
    uiUniqueIdentifier: string;
    /** The enclosing block's identity, `''` at the top level. */
    parentUiId: string;
}

/**
 * Everything `createFlowFromManifest` sends, built before the draft exists. Every `flowSysId` (and each
 * stage's `flow`) is {@link FLOW_ID_PLACEHOLDER} until {@link withFlowId} fills in the real id.
 */
export interface FlowCreationPlan {
    /** The validated, normalized manifest. */
    manifest: NormalizedFlowManifest;
    /** The body of the draft create call. */
    properties: FlowDraftProperties;
    placeholderFlowId: string;
    /** The one content patch: trigger, inputs, outputs, actions, flow logic, subflow steps, variables, label cache. Never holds stages. */
    contentPatch: FlowPatch;
    /** Present when the content patch has at least one section; a bare subflow has nothing to send. */
    hasContent: boolean;
    /** The stage patch, sent second with document style `stages`; absent when there are no stages. */
    stagePatch?: FlowPatch;
    /** The trigger being inserted (flows only). */
    trigger?: { insert: FlowTriggerInsert; definition: FlowTriggerDefinition; condition?: string; isTemplate: boolean };
    steps: FlowCreationPlanStep[];
    /** Per subflow step identity, the input names the manifest supplied (only those are compared on read-back). */
    subflowChangedInputs: Record<string, string[]>;
    /** Non-fatal notes (an ignored stage template, a call to an unpublished subflow). */
    warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A deep copy of `value` with every string equal to `placeholder` replaced by `flowSysId`. Used to fill
 * the real flow id into a plan's patches once the draft exists. Pure.
 *
 * @throws Error when `flowSysId` is not a 32-character lowercase hex sys_id
 */
export function withFlowId<T>(value: T, flowSysId: string, placeholder: string = FLOW_ID_PLACEHOLDER): T {
    if (!isFlowSysId(flowSysId)) {
        throw new Error("Flow sys_id must be a 32-character lowercase hex sys_id.");
    }
    const walk = (current: unknown): unknown => {
        if (current === placeholder) return flowSysId;
        if (Array.isArray(current)) return (current as unknown[]).map(walk);
        if (isRecord(current)) return Object.fromEntries(Object.entries(current).map(([key, item]) => [key, walk(item)]));
        return current;
    };
    return walk(value) as T;
}

interface PlannedAction {
    spec: NormalizedFlowManifest["actions"][number];
    resolved: ResolvedActionType;
    definition: FlowActionDefinitionResult;
    name: string;
    uiUniqueIdentifier: string;
}

interface PlannedSubflow {
    spec: NormalizedFlowManifest["subflows"][number];
    resolved: ResolvedSubflow;
    uiUniqueIdentifier: string;
}

/** Resolve an action type and read its schema; any failure throws (nothing has been written). */
async function resolveAction(reader: FlowManifestPlanReader, type: string, scope: string, where: string): Promise<{ resolved: ResolvedActionType; definition: FlowActionDefinitionResult }> {
    const resolved = await reader.resolveActionType(type);
    if (!resolved?.success || !resolved.sysId) {
        throw new Error(`${where}: ${resolved?.errorMessage ?? `action type ${type} could not be resolved`}. Nothing was written.`);
    }
    const definition = await reader.readActionDefinition(resolved.sysId, scope);
    if (!definition?.success || !definition.schema) {
        throw new Error(`${where}: ${definition?.errorMessage ?? `action type ${type} has no readable definition`}. Nothing was written.`);
    }
    return { resolved, definition };
}

function stepEntry(kind: "action" | "subflow", order: number, uiUniqueIdentifier: string, parentOrder?: number, parentUiId?: string): FlowStepPlanEntry {
    const entry: FlowStepPlanEntry = { kind, order: String(order), uiUniqueIdentifier };
    if (parentOrder !== undefined) entry.parentOrder = parentOrder;
    if (parentUiId !== undefined) entry.parentUiId = parentUiId;
    return entry;
}

function rewriteText(value: unknown): string {
    return typeof value === "string" ? value : JSON.stringify(value) ?? "";
}

/**
 * Build the whole creation plan for a manifest: every read happens here, nothing is written.
 *
 * In order: {@link validateFlowManifest}; `buildFlowProperties` (validates the draft properties);
 * flow variable inserts; subflow input and output inserts; the trigger (`buildTrigger` with the
 * placeholder id: definition or template, declared inputs, table descriptor, outputs); an identity for
 * every logic block, then for every action (resolving its type and reading its schema) and every
 * subflow step (resolving the callee and reading its definition), so a step can reference a later one;
 * pill rewriting (`rewriteStepPills`: `{{step_<order>.x}}` and step names to identities) with every
 * step registered; logic inserts and parent resolution (`planFlowLogicInserts`); action and subflow
 * step inserts; the top-level error handler when requested (`planErrorHandling`, its actions under the
 * Top Level Catch with `{{error.message}}` resolved); `validateStepPlan` over every step; the label
 * cache (`planLabelCache`: every pill bound, so an unresolved pill throws here); the stages (explicit,
 * or the stage template resolved), each `componentIndexes` value checked against the planned step
 * orders; and finally both patch documents are built once to prove they are valid.
 *
 * Identities are allocated with `options.newId` (default `crypto.randomUUID()`) in this order: flow
 * variables, subflow inputs, subflow outputs, logic blocks, actions, subflow steps, Top Level Try and
 * Catch, error actions, stages.
 *
 * @throws Error for an invalid manifest or any resolution, pill, plan or patch problem; nothing has
 *   been written. A policy refusal from a read is rethrown unchanged.
 */
export async function planFlowCreation(
    reader: FlowManifestPlanReader,
    input: unknown,
    options: { newId?: () => string } = {}
): Promise<FlowCreationPlan> {
    const manifest = validateFlowManifest(input);
    const newId = options.newId ?? newUiUniqueIdentifier;
    const flowSysId = FLOW_ID_PLACEHOLDER;
    const scope = manifest.scope;
    const warnings = [...manifest.warnings];
    const properties = reader.buildFlowProperties({
        name: manifest.name,
        scope,
        type: manifest.type,
        description: manifest.description,
        runAs: manifest.runAs
    });

    // Declarations first, before the steps.
    const variableInserts: FlowVariableInsert[] = buildFlowVariableInserts(manifest.variables, { newId });
    const inputInserts: FlowSubflowInputInsert[] = buildSubflowInputInserts(manifest.inputs, newId);
    const outputInserts: FlowSubflowOutputInsert[] = buildSubflowOutputInserts(manifest.outputs, newId);

    // The trigger and its outputs (a pill source).
    let triggerBuild: FlowTriggerBuild | undefined;
    const triggerSources: FlowPillSource[] = [];
    if (manifest.trigger) {
        triggerBuild = await reader.buildTrigger(flowSysId, manifest.trigger);
        triggerSources.push(triggerPillSource(triggerBuild));
    }

    // Register every step by order before any value is resolved, so forward references work.
    const logicUiIds: Record<string, string> = {};
    for (const spec of manifest.logic) logicUiIds[String(spec.order)] = newId();

    const actions: PlannedAction[] = [];
    for (const [index, spec] of manifest.actions.entries()) {
        const { resolved, definition } = await resolveAction(reader, spec.type, scope, `Action ${index + 1} (order ${spec.order})`);
        actions.push({ spec, resolved, definition, name: definition.name || resolved.name || spec.type, uiUniqueIdentifier: newId() });
    }

    const subflows: PlannedSubflow[] = [];
    for (const spec of manifest.subflows) {
        const resolved = await reader.resolveSubflow(spec.subflow, scope);
        if (!resolved.published) {
            warnings.push(`Subflow "${resolved.name}" (${resolved.sysId}) is not published; the step at order ${spec.order} binds to its working row.`);
        }
        subflows.push({ spec, resolved, uiUniqueIdentifier: newId() });
    }

    // Preliminary sources (raw inputs) for rewriting pills; a rewritten value only needs identities and names.
    const preliminaryActionSources = actions.map(action => actionPillSource(
        buildActionInsert({
            flowSysId,
            actionTypeSysId: action.resolved.sysId,
            order: action.spec.order,
            uiUniqueIdentifier: action.uiUniqueIdentifier,
            metadata: action.definition.metadata,
            inputs: buildTypedInputs(action.spec.type, action.spec.inputs, action.definition.schema)
        }),
        { name: action.name, outputs: action.definition.outputs },
        [action.spec.type]
    ));
    const subflowSources = subflows.map(step => subflowPillSource(
        buildSubflowStepInsert({
            flowSysId,
            subflowSysId: step.resolved.subflowSysId,
            order: step.spec.order,
            uiUniqueIdentifier: step.uiUniqueIdentifier,
            inputs: []
        }),
        { name: step.resolved.name, outputs: step.resolved.outputs },
        [step.spec.subflow]
    ));
    const otherSteps: FlowStepPlanEntry[] = [
        ...actions.map(action => stepEntry("action", action.spec.order, action.uiUniqueIdentifier, action.spec.parentOrder, action.spec.parentUiId)),
        ...subflows.map(step => stepEntry("subflow", step.spec.order, step.uiUniqueIdentifier, step.spec.parentOrder, step.spec.parentUiId))
    ];
    const logicArgs = {
        flowSysId,
        specs: manifest.logic,
        steps: otherSteps,
        uiIds: logicUiIds,
        newId,
        hasErrorHandling: manifest.errorHandling !== undefined
    };
    const preliminaryLogic = planFlowLogicInserts(logicArgs);
    const rewriteSources: FlowPillSource[] = [
        ...triggerSources,
        ...preliminaryActionSources,
        ...subflowSources,
        ...preliminaryLogic.inserts.map(insert => logicPillSource(insert))
    ];
    const rewrite = (value: unknown): unknown => rewriteStepPills(value, { sources: rewriteSources });

    // Logic inserts with values rewritten, and every parent resolved.
    const logicPlan = planFlowLogicInserts({ ...logicArgs, resolveValue: (value: string) => rewriteText(rewrite(value)) });
    const logicInserts: FlowLogicInsert[] = logicPlan.inserts;
    const parentOf = (uiUniqueIdentifier: string): string => {
        const entry = logicPlan.steps.find(step => step.uiUniqueIdentifier === uiUniqueIdentifier);
        return entry?.parentUiId || entry?.parent || "";
    };

    const actionInserts: FlowActionInsert[] = actions.map(action => buildActionInsert({
        flowSysId,
        actionTypeSysId: action.resolved.sysId,
        order: action.spec.order,
        uiUniqueIdentifier: action.uiUniqueIdentifier,
        parentUiId: parentOf(action.uiUniqueIdentifier),
        metadata: action.definition.metadata,
        inputs: buildTypedInputs(action.spec.type, rewrite(action.spec.inputs) as Record<string, unknown>, action.definition.schema)
    }));
    const subflowChangedInputs: Record<string, string[]> = {};
    const subflowInserts: FlowSubflowStepInsert[] = subflows.map(step => {
        // The parent is resolved above, so the spec handed on carries no parent of its own.
        const spec: SubflowStepSpec = {
            subflow: step.spec.subflow,
            order: step.spec.order,
            inputs: rewrite(step.spec.inputs ?? {}) as Record<string, unknown>
        };
        if (step.spec.comment !== undefined) spec.comment = step.spec.comment;
        if (step.spec.waitForCompletion !== undefined) spec.waitForCompletion = step.spec.waitForCompletion;
        const planned = planSubflowStep({
            flowSysId,
            spec,
            subflow: step.resolved,
            order: step.spec.order,
            parentUiId: parentOf(step.uiUniqueIdentifier),
            uiUniqueIdentifier: step.uiUniqueIdentifier
        });
        subflowChangedInputs[step.uiUniqueIdentifier] = planned.suppliedInputs;
        return planned.insert;
    });

    const steps: FlowCreationPlanStep[] = [
        ...logicInserts.map(insert => ({ kind: "logic" as const, order: insert.order, name: insert.flowLogicDefinition.name, uiUniqueIdentifier: insert.uiUniqueIdentifier, parentUiId: insert.parentUiId })),
        ...actionInserts.map((insert, index) => ({ kind: "action" as const, order: insert.order, name: actions[index].name, uiUniqueIdentifier: insert.uiUniqueIdentifier, parentUiId: insert.parentUiId })),
        ...subflowInserts.map((insert, index) => ({ kind: "subflow" as const, order: insert.order, name: subflows[index].resolved.name, uiUniqueIdentifier: insert.uiUniqueIdentifier, parentUiId: insert.parentUiId }))
    ];

    // Top-level error handling: Try at 0, every top-level step under it, Catch after the last step, its actions inside.
    const errorActionSources: FlowPillSource[] = [];
    if (manifest.errorHandling) {
        const handler = planErrorHandling({ flowSysId, steps: logicPlan.steps, newId });
        applyTopLevelTryParent(logicInserts, handler);
        applyTopLevelTryParent(actionInserts, handler);
        applyTopLevelTryParent(subflowInserts, handler);
        for (const step of steps) {
            if (handler.reparent.includes(step.uiUniqueIdentifier) && !step.parentUiId) step.parentUiId = handler.tryUiId;
        }
        logicInserts.push(handler.tryInsert, handler.catchInsert);
        steps.push(
            { kind: "logic", order: handler.tryInsert.order, name: handler.tryInsert.flowLogicDefinition.name, uiUniqueIdentifier: handler.tryUiId, parentUiId: "" },
            { kind: "logic", order: handler.catchInsert.order, name: handler.catchInsert.flowLogicDefinition.name, uiUniqueIdentifier: handler.catchUiId, parentUiId: "" }
        );
        const catchSources = [...rewriteSources, logicPillSource(handler.tryInsert), logicPillSource(handler.catchInsert)];
        for (const [index, errorAction] of (manifest.errorHandling.actions ?? []).entries()) {
            const where = `Error handling action ${index + 1}`;
            const { resolved, definition } = await resolveAction(reader, errorAction.type, scope, where);
            const name = definition.name || resolved.name || errorAction.type;
            const supplied = rewriteStepPills(errorAction.inputs ?? {}, { sources: catchSources, catchUiId: handler.catchUiId }) as Record<string, unknown>;
            const insert = buildActionInsert({
                flowSysId,
                actionTypeSysId: resolved.sysId,
                order: handler.firstErrorOrder + index,
                uiUniqueIdentifier: newId(),
                parentUiId: handler.catchUiId,
                metadata: definition.metadata,
                inputs: buildTypedInputs(errorAction.type, supplied, definition.schema)
            });
            actionInserts.push(insert);
            errorActionSources.push(actionPillSource(insert, { name, outputs: definition.outputs }, [errorAction.type]));
            steps.push({ kind: "action", order: insert.order, name, uiUniqueIdentifier: insert.uiUniqueIdentifier, parentUiId: handler.catchUiId });
        }
    }

    validateStepPlan([
        ...logicInserts.map(insert => ({
            kind: "logic" as const, order: insert.order, uiUniqueIdentifier: insert.uiUniqueIdentifier,
            parent: insert.parent, parentUiId: insert.parentUiId, definitionId: insert.definitionId, connectedTo: insert.connectedTo
        })),
        ...actionInserts.map(insert => ({ kind: "action" as const, order: insert.order, uiUniqueIdentifier: insert.uiUniqueIdentifier, parent: insert.parent, parentUiId: insert.parentUiId })),
        ...subflowInserts.map(insert => ({ kind: "subflow" as const, order: insert.order, uiUniqueIdentifier: insert.uiUniqueIdentifier, parent: insert.parent, parentUiId: insert.parentUiId }))
    ]);

    // Label cache: every pill bound now, so an unresolved one stops before the draft exists.
    const stepSections: FlowPatch = {
        flowId: flowSysId,
        actions: { insert: actionInserts },
        flowLogics: { insert: logicInserts },
        subflows: { insert: subflowInserts }
    };
    const uses = collectPatchPillUses(stepSections);
    const bindSources: FlowPillSource[] = [
        ...triggerSources,
        ...actionInserts.slice(0, actions.length).map((insert, index) =>
            actionPillSource(insert, { name: actions[index].name, outputs: actions[index].definition.outputs }, [actions[index].spec.type])),
        ...errorActionSources,
        ...subflowInserts.map((insert, index) =>
            subflowPillSource(insert, { name: subflows[index].resolved.name, outputs: subflows[index].resolved.outputs }, [subflows[index].spec.subflow])),
        ...logicInserts.map(insert => logicPillSource(insert))
    ];
    const labelCache = uses.length
        ? await reader.planLabelCache(uses, bindSources, { subflowInputs: subflowInputsForPills(inputInserts), readColumn: reader.pillColumnReader() })
        : { insert: [], update: [] };

    // Stages: explicit, else the stage template; every placement must name a planned step (or 0).
    const stageSpecs: FlowStageSpec[] = manifest.stages.length
        ? manifest.stages
        : manifest.stageTemplate !== undefined ? await reader.resolveStageTemplate(manifest.stageTemplate) : [];
    const plannedOrders = new Set(steps.map(step => leadingStepOrder(step.order)).filter((order): order is number => order !== null));
    for (const [index, stage] of stageSpecs.entries()) {
        for (const value of stage.componentIndexes ?? []) {
            if (value !== 0 && !plannedOrders.has(value)) {
                throw new Error(`Stage ${index + 1} ("${stage.label}") names step order ${value}, which is not a step of the manifest ` +
                    `(steps: ${[...plannedOrders].sort((a, b) => a - b).join(", ") || "none"}). Nothing was written.`);
            }
        }
    }
    const stageInserts: FlowStageInsert[] = stageSpecs.length ? buildStageInserts(stageSpecs, flowSysId, newId) : [];

    const contentPatch: FlowPatch = { flowId: flowSysId };
    if (triggerBuild) contentPatch.triggerInstances = { insert: [triggerBuild.insert] };
    if (inputInserts.length) contentPatch.inputs = { insert: inputInserts };
    if (outputInserts.length) contentPatch.outputs = { insert: outputInserts };
    if (actionInserts.length) contentPatch.actions = { insert: actionInserts };
    if (logicInserts.length) contentPatch.flowLogics = { insert: logicInserts };
    if (subflowInserts.length) contentPatch.subflows = { insert: subflowInserts };
    if (variableInserts.length) contentPatch.flowVariables = { insert: variableInserts };
    if (labelCache.insert.length || labelCache.update.length) {
        contentPatch.labelCache = {};
        if (labelCache.insert.length) contentPatch.labelCache.insert = labelCache.insert;
        if (labelCache.update.length) contentPatch.labelCache.update = labelCache.update;
    }
    const hasContent = Object.keys(contentPatch).length > 1;
    if (hasContent) buildFlowPatchDocument(contentPatch);

    const plan: FlowCreationPlan = {
        manifest,
        properties,
        placeholderFlowId: flowSysId,
        contentPatch,
        hasContent,
        steps,
        subflowChangedInputs,
        warnings
    };
    if (stageInserts.length) {
        if (!hasContent) {
            // The stage patch rides on the lease the first content patch grants; without content there is none.
            throw new Error("A manifest with stages needs content (a trigger, a step, an input, an output or a variable) " +
                "to send before the stages. Nothing was written.");
        }
        plan.stagePatch = { flowId: flowSysId, stages: { insert: stageInserts } };
        buildFlowPatchDocument(plan.stagePatch, { style: "stages" });
    }
    if (triggerBuild) {
        plan.trigger = {
            insert: triggerBuild.insert,
            definition: triggerBuild.definition,
            isTemplate: triggerBuild.definition.isTemplate === true
        };
        if (manifest.trigger?.condition !== undefined) plan.trigger.condition = manifest.trigger.condition;
    }
    return plan;
}

/**
 * Check a created flow's definition against its plan. Pure. `plan` must already carry the real
 * flow id ({@link withFlowId}).
 *
 * Verifies: the read succeeded and names the flow; the trigger (`verifyTriggerReadback`: one instance,
 * the acknowledged id, definition, family, each input, the condition's predicate); for actions, logic
 * blocks and subflow steps, the acknowledged identities (`verifyInsertedIdentities`) and the saved
 * content (`verifyStepReadback`; subflow steps compare only the supplied inputs); flow variables;
 * subflow inputs and outputs by name; every label cache entry saved with a label; and, when a stage
 * patch was sent, every stage placed (`verifyStagesPlaced`).
 *
 * @param content The content patch result (`applyFlowPatch`)
 * @param read The definition read after the last patch
 * @returns One message per problem; empty when everything is verified
 */
export function verifyFlowCreationReadback(
    plan: FlowCreationPlan,
    flowSysId: string,
    content: FlowPatchResult | undefined,
    read: FlowDefinitionReadResult
): string[] {
    if (!read?.success) {
        return [`The flow definition could not be read back: ${read?.errorMessage ?? "no definition"}.`];
    }
    const problems: string[] = [];
    const readId = read.definition?.["id"] ?? read.definition?.["sys_id"];
    if (typeof readId === "string" && readId && readId !== flowSysId) {
        problems.push(`The definition read back is flow ${readId}, not ${flowSysId}.`);
    }
    const patch = plan.contentPatch;
    const empty: FlowPatchResult = {
        success: true,
        outcome: "saved",
        inserted: { triggerInstances: [], actions: [], flowLogics: [], subflows: [], flowVariables: [], inputs: [], outputs: [], stages: [] }
    };
    const result = content ?? empty;
    if (plan.trigger) {
        const insertedSysId = result.inserted?.triggerInstances?.[0]?.sysId ?? "";
        const options: { condition?: string; isTemplate?: boolean } = { isTemplate: plan.trigger.isTemplate };
        if (plan.trigger.condition !== undefined) options.condition = plan.trigger.condition;
        problems.push(...verifyTriggerReadback(read.triggerInstances ?? [], plan.trigger.insert, insertedSysId, options));
    }
    const actions = patch.actions?.insert ?? [];
    const logic = patch.flowLogics?.insert ?? [];
    const subflows = patch.subflows?.insert ?? [];
    problems.push(...verifyInsertedIdentities(result, read, actions, "action"));
    problems.push(...verifyInsertedIdentities(result, read, logic, "logic"));
    problems.push(...verifyInsertedIdentities(result, read, subflows, "subflow"));
    problems.push(...verifyStepReadback(read, actions as unknown as Array<Record<string, unknown>>, "action"));
    problems.push(...verifyStepReadback(read, logic as unknown as Array<Record<string, unknown>>, "logic"));
    const changedInputs = new Map(Object.entries(plan.subflowChangedInputs).map(([uiId, names]) => [uiId, new Set(names)]));
    problems.push(...verifyStepReadback(read, subflows as unknown as Array<Record<string, unknown>>, "subflow", { changedInputs }));
    problems.push(...verifyFlowVariablesReadback(read, patch.flowVariables?.insert ?? []));
    problems.push(...verifySubflowIOReadback(read, patch.inputs?.insert ?? [], patch.outputs?.insert ?? []));
    problems.push(...verifyLabelCacheReadback(read, [...(patch.labelCache?.insert ?? []), ...(patch.labelCache?.update ?? [])]));
    if (plan.stagePatch) {
        problems.push(...verifyStagesPlaced(read, plan.stagePatch.stages?.insert ?? []));
    }
    return problems;
}

// ================================================================
// createFlowFromManifest options and result
// ================================================================

/** What happened to the content patch; drives the cleanup decision. */
export type FlowContentOutcome = "unsent" | "saved" | "rejected" | "unknown";

/** The furthest stage `createFlowFromManifest` reached. */
export type FlowCreationStage =
    "validated" | "planned" | "draft_created" | "content_saved" | "stages_placed" | "verified" | "versioned" | "complete";

/**
 * What happened to the draft when creation failed.
 * - `not_created`: refused or rejected before a draft existed.
 * - `ambiguous`: the create call's outcome is unclear; `sameNameFlows` lists what a name lookup found.
 * - `removed`: the content was never saved, and the draft was deleted (confirmed by read-back).
 * - `removal_failed`: the content was never saved, but the delete was not confirmed; the draft may be orphaned.
 * - `kept`: the content was (or may have been) saved, so the draft was kept for inspection.
 */
export type FlowDraftDisposition = "not_created" | "ambiguous" | "removed" | "removal_failed" | "kept";

/** Options for `FlowAuthoringManager.createFlowFromManifest`. */
export interface CreateFlowFromManifestOptions {
    /** Build and validate the plan, perform every read, write nothing; the result carries `plan`. */
    dryRun?: boolean;
    /** Do not resolve the update-set capture context before the first write, nor verify capture after it. */
    skipCaptureCheck?: boolean;
    /** Identity allocator (test seam); default `crypto.randomUUID()`. */
    newId?: () => string;
    /** Annotation of the Autosave version; default `nex flow create`. */
    versionAnnotation?: string;
    /** Passed to `FlowCaptureVerifier.verify` (polls, delay, cross-set search, injected sleep for tests). */
    capture?: { polls?: number; pollDelayMs?: number; locateElsewhere?: boolean; sleep?: (ms: number) => Promise<void> };
}

/** A step of the created flow: the plan entry plus the sys_id the content patch acknowledged (`''` when none). */
export interface FlowCreatedStep extends FlowCreationPlanStep {
    sysId: string;
}

/** Result of `FlowAuthoringManager.createFlowFromManifest`. */
export interface CreateFlowFromManifestResult {
    success: boolean;
    stage: FlowCreationStage;
    name: string;
    type: "flow" | "subflow";
    flowSysId?: string;
    contentOutcome?: FlowContentOutcome;
    /** Set when `success` is false. */
    draftDisposition?: FlowDraftDisposition;
    /** For an `ambiguous` create: the flows found with the exact name. */
    sameNameFlows?: FlowNameMatch[];
    trigger?: { sysId: string; name: string; type: string };
    steps?: FlowCreatedStep[];
    /** Every identity the content patch acknowledged, per section. */
    inserted?: FlowPatchInsertedIdentities;
    /** The definition read back after the last patch. */
    definition?: Record<string, unknown>;
    /** Read-back problems (empty or absent when verified). */
    verificationProblems?: string[];
    /** The Autosave version, as read back. */
    version?: FlowVersionRecord;
    /** What releasing the creation lease did. Absent when no draft was created. */
    editLock?: FlowCreateLeaseOutcome;
    /** The update set proven before the first write (absent with `skipCaptureCheck`). */
    captureContext?: FlowCaptureContext;
    /** Update-set capture of the Autosave version. */
    capture?: FlowCaptureReport;
    /** `dryRun` only. */
    plan?: FlowCreationPlan;
    warnings: string[];
    errorMessage?: string;
}
