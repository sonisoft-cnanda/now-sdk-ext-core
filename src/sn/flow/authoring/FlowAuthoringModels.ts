/**
 * Option and result types shared by flow authoring (`FlowAuthoringManager`,
 * `FlowVersions` and the stories built on them), plus the input checks every authoring
 * call applies before an identifier reaches a URL or an encoded query.
 *
 * Later stories add their types here (the flowPatch section types of NSE-115, for
 * example); keep each story's block under its own heading.
 */

// ================================================================
// Identifier checks (shared)
// ================================================================

/** A ServiceNow sys_id as authoring accepts it: exactly 32 lowercase hex characters. */
export const FLOW_SYS_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * Characters that change the meaning of an exact-match encoded query (`field=value`):
 * the backslash, the caret, `=`, `<`, `>`, the tilde, `!` and `,`.
 */
const QUERY_METACHARACTERS = /[\\^=<>~!,]/;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** True when `value` is a 32-character lowercase hex sys_id. */
export function isFlowSysId(value: unknown): value is string {
    return typeof value === "string" && FLOW_SYS_ID_PATTERN.test(value);
}

/**
 * True when `value` is a raw transaction scope: the literal `global` or an application
 * (sys_scope) sys_id. A display name such as `Global` is refused: it is
 * not a scope id.
 */
export function isFlowTransactionScope(value: unknown): value is string {
    return value === "global" || isFlowSysId(value);
}

/**
 * Why `value` cannot be used in an exact-match encoded query, or `undefined` when it can.
 * Refuses blank values, `*`, the encoded-query metacharacters, control characters and a
 * `javascript:` expression anywhere in the value (the instance evaluates `field=javascript:...`
 * as a script, even in a read), so that `name=<value>` can never match more than the named record
 *.
 */
export function exactMatchQueryProblem(value: unknown): string | undefined {
    if (typeof value !== "string" || value.trim().length === 0) {
        return "a non-blank string is required";
    }
    if (value.includes("*")) {
        return "it contains a wildcard (*)";
    }
    if (QUERY_METACHARACTERS.test(value)) {
        return "it contains a ServiceNow encoded-query character (\\ ^ = < > ~ ! ,)";
    }
    if (CONTROL_CHARACTERS.test(value)) {
        return "it contains a control character";
    }
    if (/javascript\s*:/i.test(value)) {
        return "it contains a javascript: expression";
    }
    return undefined;
}

// ================================================================
// NSE-114: draft flow shell (create, find by name, delete)
// ================================================================

/** The kind of Flow Designer record: a flow (has a trigger) or a subflow (has inputs). */
export type FlowKind = "flow" | "subflow";

/** Whose permissions a flow runs with. */
export type FlowRunAs = "user" | "system";

/** Options for {@link FlowAuthoringManager.createFlowDraft}. */
export interface CreateFlowDraftOptions {
    /** Flow name. Must not contain `*`, `\ ^ = < > ~ ! ,` or control characters: an ambiguous create is reconciled by exact name. */
    name: string;
    /** Application sys_id, or `global`. Sent as the `scope` property and as `sysparm_transaction_scope`. */
    scope: string;
    /** Default `flow`. */
    type?: FlowKind;
    /** Default `''`. */
    description?: string;
    /** Default `user`. */
    runAs?: FlowRunAs;
}

/**
 * The thirteen properties sent to `POST /api/now/processflow/flow?param_only_properties=true`.
 * Only `name`, `description`, `type`, `scope` and `runAs` vary; the rest are constants
 *.
 */
export interface FlowDraftProperties {
    name: string;
    description: string;
    type: FlowKind;
    status: "draft";
    active: false;
    scope: string;
    runAs: FlowRunAs;
    flowPriority: "MEDIUM";
    access: "public";
    protection: "";
    runWithRoles: { value: ""; displayValue: "" };
    deleted: false;
    security: { can_read: true; can_write: true };
}

/** A `sys_hub_flow` row found by exact name (raw values). */
export interface FlowNameMatch {
    sysId: string;
    name: string;
    /** `flow` or `subflow`. */
    type: string;
    /** `'true'` or `'false'`. */
    active: string;
    /** For example `draft` or `published`. */
    status: string;
    /** Raw sys_scope value: `global` or an application sys_id. */
    scope: string;
}

/**
 * What a create call did.
 * - `created`: the reply carried a valid new sys_id.
 * - `rejected`: the instance refused (HTTP 4xx, or an error in the ProcessFlow envelope); nothing was created.
 * - `ambiguous`: a timeout, a 5xx, a network error or a reply without an id; the row may exist.
 */
export type CreateFlowDraftOutcome = "created" | "rejected" | "ambiguous";

/** Result of {@link FlowAuthoringManager.createFlowDraft}. */
export interface CreateFlowDraftResult {
    success: boolean;
    outcome: CreateFlowDraftOutcome;
    /** The new flow's sys_id, when `outcome` is `created`. */
    flowSysId?: string;
    /** The definition the create returned (`result.data`), when `outcome` is `created`. */
    definition?: Record<string, unknown>;
    /** HTTP status of a failed create, when the request layer reported one. */
    httpStatus?: number;
    /**
     * When `outcome` is `ambiguous`: flows found with the same name after the failed call
     * (at most 2 are read). Undefined when the reconciliation read itself failed.
     */
    sameNameFlows?: FlowNameMatch[];
    errorMessage?: string;
    rawResponse?: unknown;
}

/** Options for {@link FlowAuthoringManager.deleteDraft}. */
export interface DeleteFlowDraftOptions {
    /** Count the rows the flow owns (see {@link FLOW_OWNED_TABLES}) before and after the delete. Default false. */
    countOwnedRows?: boolean;
}

/**
 * Tables whose rows belong to a flow, with the field that points at it. Flow variables
 * hang off `model`, not `flow`. The spike found
 * that a published flow's `sys_hub_flow_snapshot` row (`parent_flow`) survives the delete.
 */
export const FLOW_OWNED_TABLES: ReadonlyArray<{ readonly table: string; readonly field: string }> = Object.freeze([
    Object.freeze({ table: "sys_hub_flow_version", field: "flow" }),
    Object.freeze({ table: "sys_hub_action_instance_v2", field: "flow" }),
    Object.freeze({ table: "sys_hub_flow_logic_instance_v2", field: "flow" }),
    Object.freeze({ table: "sys_hub_flow_stage", field: "flow" }),
    Object.freeze({ table: "sys_hub_flow_variable", field: "model" }),
    Object.freeze({ table: "sys_hub_flow_snapshot", field: "parent_flow" }),
]);

/** Result of {@link FlowAuthoringManager.deleteDraft}. */
export interface DeleteFlowDraftResult {
    /** True only when the `sys_hub_flow` row was read back and found absent. */
    success: boolean;
    flowSysId: string;
    /** HTTP status of a failed DELETE, when the request layer reported one. */
    httpStatus?: number;
    /** Rows counted before the delete, by table name; null when a count failed. Only with `countOwnedRows`. */
    owned?: Record<string, number | null>;
    /** Rows still present after the delete, by table name; null when a count failed. Only with `countOwnedRows`. */
    remaining?: Record<string, number | null>;
    /**
     * `sys_hub_flow_snapshot` rows whose `parent_flow` still names the deleted flow. They are
     * reported, never deleted here (NSE-132 removes them). Undefined when the read failed.
     */
    leftoverSnapshotSysIds?: string[];
    /** Problems that do not change `success`, such as a failed snapshot read. */
    warnings?: string[];
    errorMessage?: string;
}

// ================================================================
// NSE-115: flowPatch sections, patch result, definition read-back
// ================================================================

/**
 * The value envelope Flow Designer's GraphQL inputs carry: `{schemaless, schemalessValue, value}`.
 * `value` must be a string; the instance rejects a bare number or boolean (`WrongType`).
 */
export interface FlowValueEnvelope {
    schemaless: boolean;
    schemalessValue: string;
    value: string;
}

/** One section of a flowPatch: what to insert, update and delete. Empty lists are not sent. */
export interface FlowPatchSection<I, U = never, D = never> {
    insert?: I[];
    update?: U[];
    delete?: D[];
}

/** A name/value input as sent in step updates and flow logic inserts. */
export interface FlowNamedValueInput {
    name: string;
    value: FlowValueEnvelope;
}

/**
 * An action step input, as built by NSE-116 from the action type's schema: exactly these eight
 * keys. `parameter` is narrowed to the fields `global_snFlowDesigner_FlowDesignParameter` accepts
 * and its `attributes` must be a `key=value,...` string.
 */
export interface FlowActionInputValue {
    id: string;
    name: string;
    children: unknown[];
    displayField: string;
    scriptActive: boolean;
    parameter: Record<string, unknown>;
    value: FlowValueEnvelope;
    displayValue: FlowValueEnvelope;
}

/** A trigger input in a trigger insert (NSE-117); `parameter` is absent for some template inputs. */
export interface FlowTriggerInputValue {
    name: string;
    value: FlowValueEnvelope;
    displayValue: FlowValueEnvelope;
    displayField: string;
    scriptActive: boolean;
    label: string;
    internalType: string;
    fromTemplate: boolean;
    order: number;
    valueSysId: string;
    mandatory: boolean;
    parameter?: Record<string, unknown>;
}

/** A trigger input in a trigger update. */
export interface FlowTriggerInputUpdate {
    id?: string;
    name: string;
    displayField: string;
    scriptActive: boolean;
    parameter?: Record<string, unknown>;
    value: FlowValueEnvelope;
    displayValue: FlowValueEnvelope;
}

/** `triggerInstances.insert` entry. `publishedVersion` only for a trigger template. `metadata` is the string `{}`. */
export interface FlowTriggerInsert {
    flowSysId: string;
    name: string;
    type: string;
    triggerType: string;
    triggerDefinitionId: string;
    publishedVersion?: string;
    metadata: string;
    inputs: FlowTriggerInputValue[];
}

/** `triggerInstances.update` entry: the saved trigger instance's `id`, its changed inputs, optionally `metadata`. */
export interface FlowTriggerUpdate {
    id: string;
    inputs: FlowTriggerInputUpdate[];
    metadata?: string;
}

/** `actions.insert` entry: ten keys. `order` is a string; `parent` equals `parentUiId`. */
export interface FlowActionInsert {
    actionTypeSysId: string;
    flowSysId: string;
    generationSource: string;
    type: "action";
    order: string;
    parent: string;
    uiUniqueIdentifier: string;
    parentUiId: string;
    metadata: string;
    inputs: FlowActionInputValue[];
}

/** `actions.update` entry: identity and discriminator plus the fields that change. */
export interface FlowActionUpdate {
    uiUniqueIdentifier: string;
    type: "action";
    inputs?: FlowNamedValueInput[];
    parent?: string;
    parentUiId?: string;
    order?: string;
}

/** `flowLogicDefinition` copied into a flow logic insert (NSE-119). */
export interface FlowLogicDefinitionCopy {
    id: string;
    name: string;
    description: string;
    /** Comma-joined sys_ids of the definitions this one pairs with (or empty); not an instance identity. */
    connectedTo: string;
    quiescence: string;
    compilationClass: string;
    order: number;
    type: string;
    visible: boolean;
    attributes: string;
    userCanRead: boolean;
    category: string;
    inputs: unknown[];
    variables: string;
}

/** An assignment in a Set Flow Variables block or an Assign Subflow Outputs block. */
export interface FlowLogicAssignment {
    id?: string;
    name: string;
    children: unknown[];
    displayValue: { value: string };
    value: FlowValueEnvelope;
}

/** `flowLogics.insert` entry. `flowVariables` only when not empty. */
export interface FlowLogicInsert {
    order: string;
    uiUniqueIdentifier: string;
    parent: string;
    parentUiId: string;
    connectedTo: string;
    metadata: string;
    flowSysId: string;
    generationSource: string;
    definitionId: string;
    type: "flowlogic";
    inputs: FlowNamedValueInput[];
    outputsToAssign: FlowLogicAssignment[];
    flowVariables?: FlowLogicAssignment[];
    flowLogicDefinition: FlowLogicDefinitionCopy;
}

/** `flowLogics.update` entry. `flowlogic` is the provider's discriminator; `logic` is not accepted. */
export interface FlowLogicUpdate {
    uiUniqueIdentifier: string;
    type: "flowlogic";
    inputs?: FlowNamedValueInput[];
    parent?: string;
    parentUiId?: string;
    order?: string;
}

/** The `waitForCompletion` value of a subflow step. */
export interface FlowSubflowWaitForCompletion {
    name: "wait_for_completion";
    value: string;
}

/** `subflows.insert` entry: a step that calls a subflow. */
export interface FlowSubflowStepInsert {
    subflowSysId: string;
    flowSysId: string;
    generationSource: string;
    type: "subflow";
    order: string;
    parent: string;
    uiUniqueIdentifier: string;
    parentUiId: string;
    comment: string;
    inputs: Array<Record<string, unknown>>;
    /** Only when set: `{name: "wait_for_completion", value: "true" | "false"}`. */
    waitForCompletion?: FlowSubflowWaitForCompletion;
}

/**
 * `subflows.update` entry: the saved step's `id`, identity and discriminator, plus either the full
 * step (`2933-2946`) or only the moved fields (`2307`, `2866`).
 */
export interface FlowSubflowStepUpdate {
    id: string;
    uiUniqueIdentifier: string;
    type: "subflow";
    subflowSysId?: string;
    flowSysId?: string;
    generationSource?: string;
    order?: string;
    parent?: string;
    parentUiId?: string;
    comment?: string;
    inputs?: Array<Record<string, unknown>>;
    waitForCompletion?: FlowSubflowWaitForCompletion;
}

/** One choice of a subflow choice input, as sent in `choices` and `defaultChoices`. */
export interface FlowSubflowChoice {
    label: string;
    order: number;
    value: string;
}

/**
 * `inputs.insert` entry: a subflow's own input declaration (NSE-120).
 * Thirteen keys in this order; a choice input appends `id` (equal to the `uiUniqueId` in `attributes`),
 * `hint`, `maxsize`, `choiceOption: "3"`, `columnName: ""`, `choices` and `defaultChoices`.
 * Golden-tested against the editor's builder output only, not against a live instance.
 */
export interface FlowSubflowInputInsert {
    label: string;
    name: string;
    type: string;
    type_label: string;
    order: number;
    mandatory: boolean;
    readonly: boolean;
    reference: string;
    reference_display: string;
    ref_qual: string;
    table: string;
    /** Stringified; for a choice input without a default, the first choice's value. */
    defaultValue: string;
    /** `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=<client UUID>,` (trailing comma included). */
    attributes: string;
    id?: string;
    hint?: string;
    maxsize?: number;
    choiceOption?: "3";
    columnName?: "";
    choices?: FlowSubflowChoice[];
    defaultChoices?: FlowSubflowChoice[];
}

/**
 * `outputs.insert` entry: a subflow's own output declaration (NSE-120).
 * Sixteen keys in this order. Golden-tested against the editor's builder output only, not against a live instance.
 */
export interface FlowSubflowOutputInsert {
    label: string;
    name: string;
    type: string;
    type_label: string;
    order: number;
    readonly: boolean;
    reference: string;
    reference_display: string;
    ref_qual: string;
    choiceOption: "";
    table: string;
    defaultValue: string;
    /** Same form as an input's: `sourceUiUniqueId=,sourceType=,sourceId=,uiUniqueId=<client UUID>,`. */
    attributes: string;
    /** The type. */
    uiDisplayType: string;
    /** The type label. */
    uiDisplayTypeLabel: string;
    /** The default value. */
    value: string;
}

/** `flowVariables.insert` entry (NSE-121): ten keys; the identity travels only inside `attributes`. */
export interface FlowVariableInsert {
    label: string;
    name: string;
    type: string;
    type_label: string;
    order: number;
    mandatory: boolean;
    readonly: boolean;
    attributes: string;
    uiDisplayType: string;
    uiDisplayTypeLabel: string;
}

/**
 * `labelCache.insert` / `labelCache.update` entry (NSE-118). `usedInstances` is sent as a list:
 * the stored map is keyed by UUID, and an unquoted UUID key is not valid GraphQL.
 */
export interface FlowLabelCacheEntry {
    name: string;
    usedInstances: Array<{ uiUniqueIdentifier: string; inputName: string }>;
    label?: string;
    type?: string;
    base_type?: string;
}

/** One state of a stage, in the list form Flow Designer sends on insert. */
export interface FlowStageState {
    label: string;
    name: string;
}

/**
 * `stages.insert` entry (NSE-122). There is deliberately no `system` key: the instance refuses it
 * (`contains a field not in 'global_snFlowDesigner_FlowStage': 'system'`), and the builder drops it
 * from any stage insert that carries one.
 */
export interface FlowStageInsert {
    stageId: string;
    label: string;
    value: string;
    type: string;
    duration: string;
    ancestorArrPos: string;
    flow?: string;
    alwaysShow: boolean;
    order: number;
    componentIndexes: number[];
    states: FlowStageState[];
}

/** `stages.update` entry: `stageId` plus the fields that change. */
export interface FlowStageUpdate {
    stageId: string;
    label?: string;
    value?: string;
    order?: number;
    componentIndexes?: number[];
}

/**
 * A typed `snFlowDesigner.flow(flowPatch: ...)` argument. Every section is optional; a section
 * with no entries is not sent. `delete` lists hold the saved entries' ids (steps: `sysId`; subflow
 * inputs and outputs: `id`).
 */
export interface FlowPatch {
    /** The flow's sys_id (32 lowercase hex characters). Every `flowSysId` and stage `flow` in the patch must equal it. */
    flowId: string;
    triggerInstances?: FlowPatchSection<FlowTriggerInsert, FlowTriggerUpdate>;
    inputs?: FlowPatchSection<FlowSubflowInputInsert, Record<string, unknown>, string>;
    outputs?: FlowPatchSection<FlowSubflowOutputInsert, Record<string, unknown>, string>;
    actions?: FlowPatchSection<FlowActionInsert, FlowActionUpdate, string>;
    flowLogics?: FlowPatchSection<FlowLogicInsert, FlowLogicUpdate, string>;
    subflows?: FlowPatchSection<FlowSubflowStepInsert, FlowSubflowStepUpdate, string>;
    flowVariables?: FlowPatchSection<FlowVariableInsert>;
    labelCache?: FlowPatchSection<FlowLabelCacheEntry, FlowLabelCacheEntry>;
    stages?: FlowPatchSection<FlowStageInsert, FlowStageUpdate>;
}

/**
 * How the mutation document is laid out; each matches one of the editor's three mutation builders byte for byte
 * (except that a stage insert never carries `system`).
 * - `create` (default): the flow patch mutation. Sections in the order flowId, triggerInstances,
 *   inputs, outputs, actions, flowLogics, subflows, flowVariables, labelCache, stages; a selection
 *   only for sections that can return something; `id` when nothing else is selected.
 * - `update`: the flow update mutation. flowVariables comes before flowLogics, and the
 *   selection always includes `triggerInstances { updates }`, `actions` and `stages`.
 * - `stages`: the stage mutation. Only the `stages` section; selection `id stages { inserts { sysId } }`.
 */
export type FlowPatchDocumentStyle = "create" | "update" | "stages";

/** A row the instance acknowledged inserting. `uiUniqueIdentifier` is absent for triggers and stages. */
export interface FlowInsertedIdentity {
    sysId: string;
    uiUniqueIdentifier?: string;
}

/** Inserted identities per section, in acknowledgement order. */
export interface FlowPatchInsertedIdentities {
    triggerInstances: FlowInsertedIdentity[];
    actions: FlowInsertedIdentity[];
    flowLogics: FlowInsertedIdentity[];
    subflows: FlowInsertedIdentity[];
    flowVariables: FlowInsertedIdentity[];
    inputs: FlowInsertedIdentity[];
    outputs: FlowInsertedIdentity[];
    stages: FlowInsertedIdentity[];
}

/**
 * What a patch did.
 * - `saved`: acknowledged with no errors. The provider can still drop content (flow variables);
 *   read the definition back before trusting it.
 * - `rejected`: HTTP 4xx or GraphQL errors; nothing was saved.
 * - `unknown`: timeout, 5xx, network error or unreadable reply; the patch may have been applied.
 */
export type FlowPatchOutcome = "saved" | "rejected" | "unknown";

/** Result of {@link FlowAuthoringManager.applyFlowPatch}. */
export interface FlowPatchResult {
    success: boolean;
    outcome: FlowPatchOutcome;
    inserted: FlowPatchInsertedIdentities;
    /** HTTP status of a failed request, when the request layer reported one. */
    httpStatus?: number;
    errorMessage?: string;
    rawResponse?: unknown;
}

/** Result of {@link FlowAuthoringManager.readFlowDefinition}. Every list is an array when `success`. */
export interface FlowDefinitionReadResult {
    success: boolean;
    /** The definition as returned (`result.data`). */
    definition?: Record<string, unknown>;
    triggerInstances?: Record<string, unknown>[];
    /** `actionInstances`, else `actions`. */
    actionInstances?: Record<string, unknown>[];
    /** `flowLogicInstances`, else `flowLogics`. */
    flowLogicInstances?: Record<string, unknown>[];
    /** `subFlowInstances`, else `subflows`. */
    subFlowInstances?: Record<string, unknown>[];
    flowVariables?: Record<string, unknown>[];
    /** `inputs`, else `flowInputs`. */
    inputs?: Record<string, unknown>[];
    /** `outputs`, else `flowOutputs`. */
    outputs?: Record<string, unknown>[];
    /** `stages` as a list: the read side returns an object keyed by stageId. */
    stages?: Record<string, unknown>[];
    /** `labelCacheAsJsonString` parsed (else `label_cache`, else `labelCache`); raw entries. */
    labelCache?: Record<string, unknown>[];
    /** HTTP status of a failed read, when the request layer reported one. */
    httpStatus?: number;
    errorMessage?: string;
}

/** Options for {@link FlowAuthoringManager.applyFlowPatch}. */
export interface ApplyFlowPatchOptions {
    /** Label for logs and error messages, e.g. `"add Log step"`. Default `flowPatch`. The document itself is never logged. */
    operationLabel?: string;
    /** Document layout; default `create`. See {@link FlowPatchDocumentStyle}. */
    style?: FlowPatchDocumentStyle;
}

// ================================================================
// NSE-116: action types, action input schema, action step inserts
// ================================================================

/**
 * One declared input of an action type, as read from
 * `GET /api/now/processflow/action/action_types/<id>`. Everything the instance returned is kept
 * (the metadata is echoed back inside `parameter`); `name` and `type` are normalized to strings
 * (`type` defaults to `string`) and `default` is the entry's `default`, else its `defaultValue`.
 * The input metadata arrives flat on the entry (the shape seen for Log and Update Record) or nested
 * under `parameter`.
 */
export interface FlowActionInputSchemaEntry {
    id?: string;
    name: string;
    type: string;
    default?: unknown;
    mandatory?: boolean;
    parameter?: Record<string, unknown>;
    [key: string]: unknown;
}

/** A row of `sys_hub_action_type_definition` that a name matched, listed when the name is ambiguous. */
export interface FlowActionTypeCandidate {
    sysId: string;
    internalName: string;
    /** The scope's display value (for example `Global`), else its raw value. */
    scope: string;
}

/** Result of {@link FlowAuthoringManager.resolveActionType}. */
export interface ResolvedActionType {
    success: boolean;
    /** The action type definition's sys_id: what a draft action step's `actionTypeSysId` carries. */
    sysId?: string;
    /** The definition's name (`name`, else `f_name`, `fName`, `display_name`, `displayName`). */
    name?: string;
    internalName?: string;
    /** Raw sys_scope value: `global` or an application sys_id. */
    scope?: string;
    /** `latest_snapshot`: what a published flow binds its action instances to. */
    latestSnapshot?: string;
    /** When the name matched more than one definition: every match. Nothing is guessed. */
    candidates?: FlowActionTypeCandidate[];
    /** HTTP status of a failed read, when the request layer reported one. */
    httpStatus?: number;
    errorMessage?: string;
}

/** Result of {@link FlowAuthoringManager.readActionDefinition}. */
export interface FlowActionDefinitionResult {
    success: boolean;
    /** The action type's display name (`name`, else `displayName`): the step's name in Flow Designer. */
    name?: string;
    /** The declared inputs, in the order the definition lists them. Never empty when `success`. */
    schema?: FlowActionInputSchemaEntry[];
    /** The definition's top-level `outputs` (for data pills); `[]` when absent. */
    outputs?: Record<string, unknown>[];
    /** The definition's `metadata`, as returned (often absent). */
    metadata?: unknown;
    /** The whole definition (`result`). */
    definition?: Record<string, unknown>;
    /** HTTP status of a failed read, when the request layer reported one. */
    httpStatus?: number;
    errorMessage?: string;
}

/** Arguments of `buildActionInsert`. */
export interface FlowActionInsertArgs {
    /** The flow's sys_id. */
    flowSysId: string;
    /** The action type definition's sys_id (a draft binds to the definition, not its snapshot). */
    actionTypeSysId: string;
    /** 1-based position: a positive integer or a string of digits. Sent as a string. */
    order: number | string;
    /** The step's client identity; default from `idFactory`, else a new UUID. */
    uiUniqueIdentifier?: string;
    /** `uiUniqueIdentifier` of the enclosing logic block; `''` (default) at the top level. Sent as both `parent` and `parentUiId`. */
    parentUiId?: string;
    /** The definition's `metadata` (object or JSON string); sent re-stringified, `"{}"` when absent or unparseable. */
    metadata?: unknown;
    /** The step's inputs, built by `buildTypedInputs`. */
    inputs: FlowActionInputValue[];
}

// ================================================================
// NSE-117: trigger definitions, templates, inputs and catalog variables
// ================================================================

/**
 * A resolved trigger: a `sys_hub_trigger_definition` row, or a published trigger template
 * (`sys_hub_trigger_template`, read through `/api/now/hub/trigger/<id>`).
 */
export interface FlowTriggerDefinition {
    /** Definition sys_id, or the template's `id`. Sent as `triggerDefinitionId`. */
    sysId: string;
    /** Definition name, for example `Created`. Sent as the insert's `name`. */
    name: string;
    /** The family Flow Designer executes, for example `record_create` or `daily`. */
    type: string;
    /** The picker category's display name, for example `Record` or `Scheduled`. Not the category sys_id. */
    triggerType: string;
    /** Templates only: the template's `publishedTriggerId`. */
    publishedVersion?: string;
    /** True for a trigger template. */
    isTemplate?: boolean;
    /** Templates only: the base definition the template was built on (its outputs are the pills). */
    baseDefinitionSysId?: string;
    /** Templates only: the template's stored input values. */
    triggerValues?: Record<string, unknown>[];
}

/** One input a trigger definition declares (`sys_hub_trigger_input`), with its GraphQL `parameter` block. */
export interface FlowTriggerInputDefinition {
    /** The `sys_hub_trigger_input` row sys_id. */
    id: string;
    /** The `element`, for example `table` or `condition`. */
    name: string;
    label: string;
    /** The raw `internal_type` (`table_name`, `conditions`, `choice`, ...); not its display label. */
    type: string;
    mandatory: boolean;
    order: number;
    /** The raw `default_value`, as a string. */
    defaultValue: string;
    /** The reference table's display value, or `''`. */
    reference: string;
    /** The `global_snFlowDesigner_FlowDesignParameter` block sent with the input (23 keys, in a fixed order). */
    parameter: Record<string, unknown>;
}

/** One output a trigger definition declares (`sys_hub_trigger_output`); trigger pills are derived from these. */
export interface FlowTriggerOutputDefinition {
    id: string;
    name: string;
    label: string;
    /** The machine type (`document_id`, `glide_date_time`, ...) mapped from the `internal_type` label. */
    type: string;
    order: number;
    /** The reference table's display value, or `''` (what Flow Designer itself shows and sends). */
    reference: string;
    /** The reference table's name (`sys_user`), or `''`; used to resolve a pill that dot-walks through this output. */
    referenceTable: string;
    parameter: { id: string; name: string; label: string; type: string; maxsize: number; reference: string };
}

/** A record trigger's table: label from `sys_db_object`, display column from `sys_dictionary` (inherited when needed). */
export interface FlowTableDescriptor {
    table: string;
    label: string;
    /** The nearest `display=true` element up the `super_class` chain; `''` when there is none. */
    displayField: string;
}

/**
 * What trigger to build: exactly one of `type` (a supported family) or `template` (a trigger
 * template's name or sys_id). `table` and `condition` are shortcuts onto the declared table and
 * condition inputs; anything else goes in `inputs` by declared name.
 */
export interface FlowTriggerSpec {
    type?: string;
    template?: string;
    table?: string;
    /** A single encoded-query predicate (see `parseSimpleCondition`). */
    condition?: string;
    inputs?: Record<string, string | number | boolean | null>;
}

/** The operators a trigger condition may use. */
export type FlowSimpleConditionOperator =
    "STARTSWITH" | "ENDSWITH" | "NOT LIKE" | "LIKE" | "ISNOTEMPTY" | "ISEMPTY" | "!=" | "=" | "IN";

/** A trigger condition parsed into its single predicate. */
export interface FlowSimpleCondition {
    field: string;
    operator: FlowSimpleConditionOperator;
    term: string;
}

/** Result of {@link FlowAuthoringManager.buildTrigger}: nothing has been sent to the flow yet. */
export interface FlowTriggerBuild {
    /** The `triggerInstances.insert` entry for the flowPatch. */
    insert: FlowTriggerInsert;
    definition: FlowTriggerDefinition;
    /** The outputs of the definition (for a template, of its base definition); used to resolve pills. */
    outputs: FlowTriggerOutputDefinition[];
}

/** One active `sys_hub_trigger_definition`, marked supported or excluded. */
export interface FlowTriggerCatalogEntry {
    sysId: string;
    type: string;
    name: string;
    /** The category's display name, for example `Record`. */
    category: string;
    description: string;
    supported: boolean;
    /** `''` when supported. */
    excludedReason: string;
}

/** A catalog item variable as a `service_catalog` trigger sees it. */
export interface FlowCatalogVariable {
    /** `item_option_new` sys_id. */
    id: string;
    name: string;
    label: string;
    type: string;
    mandatory: boolean;
    readonly: boolean;
}

/** Result of {@link FlowAuthoringManager.readCatalogItemVariables}. */
export interface FlowCatalogVariablesResult {
    success: boolean;
    variables?: FlowCatalogVariable[];
    /** The variable ids joined by commas: the value of the trigger's `catalog_variables` input. */
    catalogVariablesInput?: string;
    /** HTTP status of a failed request, when the request layer reported one. */
    httpStatus?: number;
    errorMessage?: string;
}

/** Options for `verifyTriggerReadback`. */
export interface FlowTriggerReadbackOptions {
    /** The condition the caller asked for; its predicate must appear in the saved metadata. */
    condition?: string;
    /** For a template the predicate check runs only when `condition` is set. */
    isTemplate?: boolean;
}

// ================================================================
// NSE-121: flow variables / NSE-122: stages
// ================================================================

/**
 * A flow variable to declare (input to `buildFlowVariableInserts`). `name` is stored as given:
 * it must already be lower case and contain only `a-z`, `0-9` and `_`, so the name a Set Flow
 * Variables block uses is the name that is saved.
 */
export interface FlowVariableSpec {
    name: string;
    /** Display label; default `name`. */
    label?: string;
    /** A type or alias from `FLOW_VARIABLE_TYPES` (case-insensitive); default `string`. Other values pass through lower-cased. */
    type?: string;
    /** Overrides the type's display label (`type_label`, `uiDisplayTypeLabel`). */
    typeLabel?: string;
    /** Positive integer; default the number of existing variables plus the 1-based position. */
    order?: number;
    mandatory?: boolean;
    readonly?: boolean;
    /** The variable's client identity, sent inside `attributes` (for replaying an export); default a new UUID. */
    uiUniqueIdentifier?: string;
}

/**
 * A stage's states as a caller may supply them: the list form Flow Designer sends
 * (`[{label, name}]`) or the map form the read-back returns (`{name: label}`). Always sent as the list.
 */
export type FlowStageStatesInput = FlowStageState[] | Record<string, string>;

/** A stage to insert (input to `buildStageInserts`). */
export interface FlowStageSpec {
    label: string;
    /** Machine value; default derived from the label (`stageValueFromLabel`). */
    value?: string;
    /** Non-negative integer; default the stage's position in the list, from 0. */
    order?: number;
    /**
     * Informational only (set by `resolveStageTemplate` for Request Cancelled and Completed). Never
     * sent: the instance refuses `system` on a stage.
     */
    system?: boolean;
    /** Leading orders of the steps placed on this stage; 0 means before the first step. Default `[]`. */
    componentIndexes?: number[];
    /** Default `1970-01-01 00:00:00`. */
    duration?: string;
    /** Default `DEFAULT_STAGE_STATES`. Either form is accepted; the list form is sent. */
    states?: FlowStageStatesInput;
}

/** A change to an existing stage (input to `buildStageUpdates`): `stageId` plus at least one changed field. */
export interface FlowStageUpdateSpec {
    /** The stage's UUID (32 to 36 hex digits and hyphens). */
    stageId: string;
    label?: string;
    value?: string;
    order?: number;
    componentIndexes?: number[];
}

// ================================================================
// NSE-118: data pills, label cache entries, flow logic conditions
// ================================================================

/** One place a data pill is used: the pill name (no braces), the consuming step and its input. */
export interface FlowPillUse {
    /** The pill without braces, for example `Created_1.current.number`. */
    name: string;
    /** The consuming step's `uiUniqueIdentifier`. */
    uiUniqueIdentifier: string;
    /** The consuming input (`condition` for a flow logic condition; the variable or output name for assignments). */
    inputName: string;
}

/** What kind of step a pill source is. */
export type FlowPillSourceKind = "trigger" | "action" | "subflow" | "logic";

/**
 * A trigger or step whose fields can be data pills. Saved steps come from
 * `pillSourcesFromDefinition`; steps being inserted in the same patch from the `*PillSource` builders.
 */
export interface FlowPillSource {
    kind: FlowPillSourceKind;
    /** The name a pill key is matched against (`<name>_<digits>`), and the name in the label. */
    name: string;
    /** The step's order as a string (`1` when unknown); a trigger has none that matters. */
    order: string;
    /** The step's identity; `''` for a trigger. */
    uiUniqueIdentifier: string;
    /** The table the step reads or writes (`table_name` / `table` input): where a `document_id` or `records` pill dot-walks from. */
    table?: string;
    /** For Each only: the list pill the loop iterates (`<step>.<field>`), whose table an `item` pill dot-walks from. */
    itemsPill?: string;
    /** Fields looked up first ("inputs and outputs both become draggable pills"). */
    inputs: Array<Record<string, unknown>>;
    outputs: Array<Record<string, unknown>>;
    /** Names a manifest may use for this step (`{{Create Record_1.record}}`). */
    aliases: string[];
}

/** A pill resolved to its producing field: the label Flow Designer draws, the saved type, and the table it dot-walks from. */
export interface FlowPillBinding {
    label: string;
    type: string;
    /** `''` when the field does not point at a table. */
    table: string;
}

/** A `sys_dictionary` column as the pill dot-walk reads it (`display_value=false`). */
export interface FlowPillColumn {
    /** The table that defines the column (the nearest in the hierarchy). */
    table: string;
    element: string;
    /** `column_label`. */
    label: string;
    /** `internal_type`. */
    internalType: string;
    /** `choice`: `1` or `3` make the pill a `choice`. */
    choice: string;
    /** `reference`: the next table of the walk, `''` for none. */
    reference: string;
}

/** Looks up a column of a table or its ancestors; resolves `null` when there is none. */
export type FlowPillColumnReader = (table: string, element: string) => Promise<FlowPillColumn | null>;

/** A label cache entry as read back: `usedInstances` normalized to a map of identity to input names. */
export interface FlowLabelCacheReadEntry {
    name: string;
    label: string;
    type: string;
    baseType: string;
    usedInstances: Record<string, string[]>;
}

/** Context for `rewriteStepPills`. */
export interface FlowPillRewriteContext {
    /** Saved and pending steps; order tokens and names are resolved against the non-trigger ones. */
    sources: FlowPillSource[];
    /** Pill names already in the flow's label cache: left as written. */
    registered?: Iterable<string>;
    /** Trigger names whose `<name>_<digits>` keys are left as written; default the trigger sources' names. */
    triggerNames?: string[];
    /** In error-handling actions: the Catch block's identity that `{{error.message}}` / `{{error.code}}` resolve to. */
    catchUiId?: string;
}

/** Options for `planLabelCache` / `FlowAuthoringManager.planLabelCache`. */
export interface FlowLabelCachePlanOptions {
    /** A subflow's own inputs (saved plus being inserted), for `{{subflow.<input>}}` pills. */
    subflowInputs?: Array<Record<string, unknown>>;
    /** The flow's saved label cache (`readLabelCache`); a pill already there becomes an update, not an insert. */
    existing?: FlowLabelCacheReadEntry[];
}

/** The `labelCache` section to send in the same patch as the steps that use the pills. */
export interface FlowLabelCachePlan {
    insert: FlowLabelCacheEntry[];
    update: FlowLabelCacheEntry[];
}

// ================================================================
// NSE-119: flow logic blocks, step plan, top-level error handling
// ================================================================

/** A row of `FLOW_LOGIC_DEFINITIONS`: what a flow logic insert copies into `flowLogicDefinition`. */
export interface FlowLogicDefinition {
    /** The `sys_hub_flow_logic_definition` sys_id; sent as `definitionId`. */
    id: string;
    name: string;
    /** For example `IF`, `ELSEIF`, `TOP_LEVEL_TRY`. */
    type: string;
    description: string;
    compilationClass: string;
    order: number;
    /** Comma-joined definition sys_ids this kind of block pairs with; `''` for none. */
    connectedTo: string;
    attributes: string;
}

/**
 * A flow logic block to insert. One name per concept: the manifest layer (NSE-123) maps the manifest aliases
 * (`name`, `parent`, `condition_name`, `conditionName`) onto these.
 */
export interface FlowLogicSpec {
    /** Positive integer, unique across every step of the flow. */
    order: number;
    /** A block name of `FLOW_LOGIC_DEFINITIONS`, case-insensitive (`If`, `Else If`, `For Each`, ...). */
    type: string;
    /** The enclosing block, by order. */
    parentOrder?: number;
    /** The enclosing block, by identity; must name the same block as `parentOrder` when both are given. */
    parentUiId?: string;
    /** The block this one pairs with, by order (required for Catch, Top Level Catch, Parallel Branch, Decision). */
    connectedToOrder?: number;
    /** The block this one pairs with, by identity. */
    connectedTo?: string;
    /** If, Else If, Do the following until only. Checked with `validateFlowCondition`. */
    condition?: string;
    /** The condition's label (`condition_name`). If, Else If, Do the following until only. */
    label?: string;
    /** Set Flow Variables (variable name to value) or Assign Subflow Outputs (output name to value) only. */
    values?: Record<string, string>;
    /** Other inputs by name; `inputs.enabled` on a Catch, `inputs.items` on a For Each. */
    inputs?: Record<string, string | number | boolean | null>;
}

/** Arguments of `buildFlowLogicInsert`. */
export interface FlowLogicInsertArgs {
    flowSysId: string;
    spec: FlowLogicSpec;
    /** The block's client identity. */
    uiUniqueIdentifier: string;
    /** The enclosing block's identity; default `''`. Sent as `parent` and `parentUiId`. */
    parentUiId?: string;
    /** The paired block's identity; default `''`. Sent as `connectedTo`. */
    connectedToUiId?: string;
    /** Rewrites a value before it is packaged (data pills, NSE-118); default unchanged. */
    resolveValue?: (value: string) => string;
}

/** Arguments of `buildFlowLogicUpdate`. */
export interface FlowLogicUpdateArgs {
    /** The saved block, as read in `flowLogicInstances`. */
    step: Record<string, unknown>;
    /** Inputs to change, by name; each must exist on the saved block. */
    inputs?: Record<string, string | number | boolean | null>;
    /** New enclosing block identity, or `''` for the top level. */
    parentUiId?: string;
    /** New order (positive integer). */
    order?: number;
    resolveValue?: (value: string) => string;
}

/** One step of a flow plan (saved and/or being inserted), as `validateStepPlan` and the planners see it. */
export interface FlowStepPlanEntry {
    kind: "action" | "logic" | "subflow";
    /** The step's order as a string (`"3"`, or a saved nested order such as `"2➛1"`). */
    order: string;
    uiUniqueIdentifier: string;
    parent?: string;
    parentUiId?: string;
    /**
     * A step of the same patch nested in a block by order; `planFlowLogicInserts` resolves it to
     * `parent`/`parentUiId` and removes it. `validateStepPlan` refuses an unresolved one.
     */
    parentOrder?: number;
    /** Logic steps: the definition sys_id. */
    definitionId?: string;
    /** Logic steps: the paired block's identity. */
    connectedTo?: string;
}

/** Arguments of `planFlowLogicInserts`. */
export interface FlowLogicPlanArgs {
    flowSysId: string;
    specs: FlowLogicSpec[];
    /** Every other step of the flow: saved steps that survive, and actions / subflow steps of the same patch. */
    steps?: FlowStepPlanEntry[];
    /** Identity allocator; default `crypto.randomUUID()`. */
    newId?: () => string;
    /** Pre-allocated identities by order (wins over `newId`). */
    uiIds?: Record<string, string>;
    resolveValue?: (value: string) => string;
    /** The manifest also has `errorHandling`: explicit top-level blocks are refused. */
    hasErrorHandling?: boolean;
}

/** Result of `planFlowLogicInserts`. */
export interface FlowLogicPlan {
    /** The `flowLogics.insert` entries, in spec order. */
    inserts: FlowLogicInsert[];
    /** Every step (the given ones and the new blocks), parents resolved; validated with `validateStepPlan`. */
    steps: FlowStepPlanEntry[];
    /** The new blocks' identities by order. */
    uiIdByOrder: Record<string, string>;
}

/** One action of an `errorHandling` block: an action type and its inputs. */
export interface FlowErrorHandlingAction {
    type: string;
    inputs?: Record<string, unknown>;
}

/** A manifest's `errorHandling`: actions to run in the Top Level Catch. */
export interface FlowErrorHandlingSpec {
    actions?: FlowErrorHandlingAction[];
}

/** Result of `planErrorHandling`. */
export interface FlowErrorHandlingPlan {
    /** Top Level Try at order `0`. */
    tryInsert: FlowLogicInsert;
    /** Top Level Catch after the last step, connected to the Try, `enabled` = `1`. */
    catchInsert: FlowLogicInsert;
    tryUiId: string;
    catchUiId: string;
    catchOrder: number;
    /** Order of the first error action (the Catch's order plus one); later ones follow consecutively. */
    firstErrorOrder: number;
    /** Identities of the steps that had no parent and move under the Try. */
    reparent: string[];
}

// ================================================================
// NSE-120: subflow inputs and outputs, subflow steps
// (shapes golden-tested against the editor's builder output only, not against a live instance)
// ================================================================

/** A choice of a subflow choice input: a string `s` (label and value `s`) or `{value, label?, order?}`. */
export type SubflowChoiceSpec = string | { label?: string; value: string; order?: number };

/** A subflow input to declare (input to `buildSubflowInputInserts`). */
export interface SubflowInputSpec {
    /** Letters, digits and underscores, not starting with a digit; unique among the inputs. */
    name: string;
    /** Default `name`. */
    label?: string;
    /** Default `string`; see `subflowIOType`. */
    type?: string;
    /** Positive integer; default the 1-based position. */
    order?: number;
    mandatory?: boolean;
    readonly?: boolean;
    /** The referenced table; required when `type` is `reference`. */
    reference?: string;
    reference_display?: string;
    ref_qual?: string;
    table?: string;
    /** Sent stringified. */
    defaultValue?: string | number | boolean;
    /** Required (at least one) when `type` is `choice`; not allowed otherwise. */
    choices?: SubflowChoiceSpec[];
    /** Choice inputs only; default `''`. */
    hint?: string;
    /** Choice inputs only; default 32. */
    maxsize?: number;
}

/** A subflow output to declare (input to `buildSubflowOutputInserts`). */
export interface SubflowOutputSpec {
    /** Letters, digits and underscores, not starting with a digit; unique among the outputs. */
    name: string;
    label?: string;
    type?: string;
    order?: number;
    readonly?: boolean;
    /** The referenced table; required when `type` is `reference`. */
    reference?: string;
    reference_display?: string;
    ref_qual?: string;
    table?: string;
    defaultValue?: string | number | boolean;
}

/** A step that calls a subflow. The manifest layer maps the manifest aliases (`subflowSysId`, `parent`, `subFlows`) onto these. */
export interface SubflowStepSpec {
    /** The subflow's name or sys_id. */
    subflow: string;
    /** Positive integer; at creation default after every action and logic block (`assignSubflowStepOrders`). */
    order?: number;
    /** Input values by the callee's input names. */
    inputs?: Record<string, unknown>;
    /** The enclosing logic block by order (resolved by the step planner). */
    parentOrder?: number;
    /** The enclosing logic block by identity. */
    parentUiId?: string;
    comment?: string;
    /** Sent as `waitForCompletion: {name: "wait_for_completion", value: "true"|"false"}` only when set. */
    waitForCompletion?: boolean;
}

/** Result of `resolveSubflow` / `FlowAuthoringManager.resolveSubflow`. */
export interface ResolvedSubflow {
    /** The working `sys_hub_flow` row's sys_id. */
    sysId: string;
    /** What a step's `subflowSysId` carries: `master_snapshot` when set, else `sysId`. */
    subflowSysId: string;
    name: string;
    /** The callee's own scope (`sys_scope`, else `scope`, else the caller's), used to read its definition. */
    scope: string;
    /** The callee's `flowInputs`, else `inputs`: the schema for the step's inputs. */
    inputSchema: FlowActionInputSchemaEntry[];
    /** The callee's `flowOutputs`, else `outputs`: the step's data pills. */
    outputs: Record<string, unknown>[];
    /** True when `master_snapshot` is set; false means the step binds to the unpublished working row. */
    published: boolean;
}

/** Arguments of `buildSubflowStepInsert`. */
export interface FlowSubflowStepInsertArgs {
    flowSysId: string;
    /** `ResolvedSubflow.subflowSysId`. */
    subflowSysId: string;
    /** Positive integer or a string of digits; sent as a string. */
    order: number | string;
    uiUniqueIdentifier: string;
    /** The enclosing logic block's identity; default `''`. Sent as `parent` and `parentUiId`. */
    parentUiId?: string;
    /** Default `''`. */
    comment?: string;
    /** Omitted from the insert when undefined. */
    waitForCompletion?: boolean;
    /** Built by `buildSubflowStepInputs` (`buildTypedInputs` with the callee's schema). */
    inputs: FlowActionInputValue[];
}

/** Arguments of `planSubflowStep`. */
export interface FlowSubflowStepPlanArgs {
    flowSysId: string;
    spec: SubflowStepSpec;
    subflow: ResolvedSubflow;
    /** Overrides `spec.order`; one of them is required. */
    order?: number | string;
    /** Overrides `spec.parentUiId` (for example a `parentOrder` resolved by the step planner). */
    parentUiId?: string;
    /** The step's identity; default from `newId`. */
    uiUniqueIdentifier?: string;
    /** Default `crypto.randomUUID()`. */
    newId?: () => string;
    /** Rewrites each supplied string value before it is packaged (data pills, NSE-118). */
    resolveValue?: (value: string) => string;
}

/** Result of `planSubflowStep`. */
export interface FlowSubflowStepPlan {
    /** The `subflows.insert` entry. */
    insert: FlowSubflowStepInsert;
    /** The input names the caller supplied: the only inputs compared on read-back. */
    suppliedInputs: string[];
    /** The step as a pill source: the callee's name and outputs. */
    pillSource: FlowPillSource;
}
