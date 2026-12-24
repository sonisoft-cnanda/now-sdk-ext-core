# Author Flow Designer flows

This API creates, edits, exports, publishes, test-runs, copies and deletes Flow Designer flows and
subflows, and authors custom actions. It does not write `sys_hub_*` rows through the Table API. It
calls the endpoints Flow Designer itself uses while you edit: the `snFlowDesigner` GraphQL
mutations on `/api/now/graphql` (save-as-you-go `flowPatch` and the `safeEdit` edit lease), and the
ProcessFlow routes for creation, versions, publishing, testing and custom actions. Every write is
checked by reading it back, every save gets a version row, and the update set that captures it is
checked as well.

You describe a whole flow as a **manifest**, a JSON document. You can create a flow from it, export
a saved flow back to one, and update a flow from a partial manifest or an edited export. If you
need more control, the lower-level primitives (one patch under one lease) are public too.

Unknown top-level keys in a manifest are refused.

These are Workflow Studio's own calls, captured from the UI. They are not a published REST
contract, so a release can change them. What has been proven on a live instance, and what has
not, is listed [below](#not-verified-live-yet).

## Table of Contents

- [Quick start](#quick-start)
- [The manifest](#the-manifest)
- [Data pills](#data-pills)
- [Editing a flow](#editing-a-flow)
- [Export and round trip](#export-and-round-trip)
- [Publish, health, and test against a record](#publish-health-and-test-against-a-record)
- [Custom actions](#custom-actions)
- [Diagnostics](#diagnostics)
- [Copy a flow](#copy-a-flow)
- [Delete a flow](#delete-a-flow)
- [Lower-level primitives](#lower-level-primitives)
- [Policy verbs](#policy-verbs)
- [Update-set capture](#update-set-capture)
- [Known behaviour of the instance](#known-behaviour-of-the-instance)
- [Not verified live yet](#not-verified-live-yet)
- [The live test suite](#the-live-test-suite)

## Quick start

Create a flow from a manifest in an In progress update set, publish it, then run it against a
record. Every class is exported from the package root.

```typescript
import {
    ServiceNowInstance, WorkingSetManager, FlowAuthoringManager, FlowPublisher, FlowRecordTester,
} from '@sonisoft/now-sdk-ext-core';
import { getCredentials } from '@servicenow/sdk-cli/dist/auth';

const credential = await getCredentials('my-dev-instance');
const instance = new ServiceNowInstance({ alias: 'my-dev-instance', credential });

// 1. An In progress update set. Default and closed sets are refused before the first write.
const sets = new WorkingSetManager(instance);
const set = await sets.createUpdateSet({ application: 'global', name: 'STORY-42 P1 incident flow' });
const { previous } = await sets.useUpdateSet(set.sysId);

try {
    // 2. Create the draft flow, with every step, in one verified save.
    const created = await new FlowAuthoringManager(instance).createFlowFromManifest({
        name: 'P1 incident note',
        scope: 'global',
        trigger: { type: 'record_create', table: 'incident', condition: 'priority=1' },
        actions: [
            { order: 1, type: 'Log', inputs: { log_level: 'info', log_message: 'P1 opened: {{Created_1.current.number}}' } },
            { order: 2, type: 'baf174c8c3c232002841b63b12d3aee4',           // Update Record, by sys_id
              inputs: { record: '{{Created_1.current}}', table_name: 'incident', values: { description: 'seen by flow' } } },
        ],
    });
    if (!created.success) throw new Error(`${created.stage}: ${created.errorMessage}`);
    console.log(created.flowSysId, created.version?.type, created.capture?.status);   // … 'Autosave' 'captured'

    // 3. Test it against a real incident (this runs the flow for real).
    const test = await new FlowRecordTester(instance).testFlowWithRecord({
        flowId: created.flowSysId!, recordSysId: '<incident sys_id>', wait: true,
    });
    console.log(test.passed, test.execution?.state);                                  // true 'COMPLETE'

    // 4. Publish. From now on, a new P1 incident runs it.
    const published = await new FlowPublisher(instance).publish({ flowSysId: created.flowSysId! });
    console.log(published.active, published.masterSnapshot, published.capture?.status);
} finally {
    await sets.restoreWorkingSet(previous);
}
```

`createFlowFromManifest` does all of this in order, and stops before writing anything if a step
fails:

1. Validates the manifest. An invalid manifest throws, and nothing is sent.
2. Checks that the policy permits a write, then resolves everything before the first write: the
   trigger, every action type and its inputs, every subflow, every pill, and the stage template. A
   failure here returns `stage: 'validated'` and `draftDisposition: 'not_created'`.
3. Proves the update-set context (`FlowCaptureVerifier.resolveContext`), unless `skipCaptureCheck`.
4. Creates the empty draft (`POST processflow/flow`). It never retries this call.
5. Sends **one** content patch with the trigger, inputs, outputs, actions, logic, subflow calls,
   flow variables and label cache. With stages, it sends a second patch. Both run under the lease
   the creation granted.
6. Reads the definition back and verifies it. Saves an `Autosave` version and reads it back.
   Releases the lease. Verifies update-set capture of that version. A capture status other than
   `captured` is reported as a warning, not as a failure.

Use `{ dryRun: true }` to plan everything and write nothing. The result carries the `plan`.

If creation fails after the draft exists, the lease is released first. The draft is then handled
according to `contentOutcome`:

| `contentOutcome` | `draftDisposition` | Meaning |
| --- | --- | --- |
| `unsent`, `rejected` | `removed` / `removal_failed` | The content was never saved, so the draft was deleted and the delete was read back. |
| `saved`, `unknown` | `kept` | The content was (or may have been) saved. The draft is kept for inspection, and `errorMessage` names it. |
| (create unclear) | `ambiguous` | The create call had no clear outcome. `sameNameFlows` lists what an exact-name lookup found. |

Policy refusals are rethrown unchanged from every step. A refusal never starts a cleanup.

## The manifest

A manifest describes a whole flow (`type: 'flow'`, the default) or subflow (`type: 'subflow'`).
These rules apply to every manifest:

- Unknown keys are refused at every level.
- You may use either spelling of an aliased pair, but not both: `logic`/`flowLogics`,
  `subflows`/`subFlows`, `flowVariables`/`variables`, `stageTemplate`/`stageSet`.
- `scope` must be `global` or a 32-character sys_scope sys_id. A display name is refused.
- `runAs` is `user` (the default) or `system`.

### A complete example

First a subflow, which the flow below calls:

```json
{
  "name": "Incident summary",
  "scope": "global",
  "type": "subflow",
  "inputs":  [{ "name": "ticket_number", "label": "Ticket number", "mandatory": true }],
  "outputs": [{ "name": "summary", "label": "Summary" }],
  "logic": [
    { "order": 1, "type": "Assign Subflow Outputs", "values": { "summary": "{{subflow.ticket_number}}" } }
  ]
}
```

Then the flow:

```json
{
  "name": "P1 incident triage",
  "scope": "global",
  "description": "Opens a problem for a P1 incident and links it",
  "runAs": "user",
  "trigger": { "type": "record_create", "table": "incident", "condition": "priority=1" },
  "actions": [
    { "order": 1, "type": "Log",
      "inputs": { "log_level": "info", "log_message": "P1 {{Created_1.current.number}}" } },
    { "order": 2, "type": "Create Record",
      "inputs": { "table_name": "problem",
                  "values": { "short_description": "{{Created_1.current.short_description}}" } } },
    { "order": 4, "parentOrder": 3, "type": "baf174c8c3c232002841b63b12d3aee4",
      "inputs": { "record": "{{Created_1.current}}", "table_name": "incident",
                  "values": { "problem_id": "{{step_2.record}}" } } }
  ],
  "logic": [
    { "order": 3, "type": "If", "label": "Problem created", "condition": "{{step_2.record}}ISNOTEMPTY" }
  ],
  "subflows": [
    { "order": 5, "subflow": "Incident summary", "inputs": { "ticket_number": "{{Created_1.current.number}}" } }
  ],
  "flowVariables": [{ "name": "attempts", "label": "Attempts", "type": "integer" }],
  "stages": [
    { "label": "Triage",    "componentIndexes": [1] },
    { "label": "Follow-up", "componentIndexes": [3] }
  ],
  "errorHandling": {
    "actions": [{ "type": "Log", "inputs": { "log_level": "error", "log_message": "failed: {{error.message}}" } }]
  }
}
```

The live suites tested each part of this example. They did not test the whole example in one
flow (see [the live suite](#the-live-test-suite)).

### Fields

| Key | Applies to | Notes |
| --- | --- | --- |
| `trigger` | flow (required), refused on a subflow | `{ type, table?, condition?, inputs? }` or `{ template, … }`. `table` maps to the declared `table` / `u_table` / `target_table` input. `condition` maps to `condition` / `email_conditions` / `business_calendar_condition`, and must be a single encoded-query predicate (`priority=1`, `active=true`, `short_descriptionSTARTSWITHabc`). `inputs` sets other declared inputs by name, and an undeclared input is refused. |
| `actions[]` | flow (required, may be empty), subflow | `type` is an action type's display name or sys_id. A name that matches several definitions is refused with the candidates, never guessed. `inputs` are keyed by the declared input name, and an undeclared name is refused. `order` defaults to the 1-based position. `parent` / `parentOrder` / `parentUiId` nest the action in a logic block. |
| `logic[]` | both | `order` (required) and `type` (a block name: `If`, `Else If`, `Else`, `For Each`, `Do the following until`, `Do the following in parallel`, `Parallel Branch`, `Make a decision`, `Decision`, `Try`, `Catch`, `Set Flow Variables`, `Assign Subflow Outputs`, `End Flow`, `Wait for a duration of time`, `Top Level Try`, `Top Level Catch`). `condition` and `label` apply to If, Else If and Do the following until. `values` apply to Set Flow Variables and Assign Subflow Outputs. `connectedTo` / `connectedToOrder` pairs a block with another, and is required for Catch, Top Level Catch, Parallel Branch and Decision. Other inputs go in `inputs`. |
| `subflows[]` | both | `subflow` (or `subflowSysId`) is a name or sys_id, and `inputs` are keyed by the subflow's input names. Also `waitForCompletion` and `comment`. `order` defaults to after every action and logic block. |
| `flowVariables[]` | both | `name` must already be in stored form (`a-z0-9_`). `type` is `string` (the default), `integer`, `boolean`, `decimal`, `float`, `date`, `date/time`, …, plus `label`, `mandatory`, `readonly`. |
| `stages[]` | both | `label`, plus optional `value` (derived from the label), `order` and `duration`. `componentIndexes` holds the leading orders of the steps on the stage, where `0` means before the first step. `states` and `stageId` are refused at creation, and `system` is never sent. |
| `stageTemplate` | both | A stage set name, its table, or a `stage_set` sys_id. Used only when `stages` is empty. Next to explicit stages it is ignored with a warning. |
| `inputs[]`, `outputs[]` | subflow only | `name` (letters, digits, `_`), plus `label`, `type` (default `string`), `mandatory`, `reference` (required for `reference`), `choices` (required for `choice`) and `defaultValue`. |
| `errorHandling` | flow | `{ actions: [{ type, inputs }] }`. Wraps every top-level step in a Top Level Try at order 0, adds a Top Level Catch after the last step, and places these actions in the Catch. You cannot also list a Top Level Try or Catch in `logic`. |

Orders are shared by actions, logic blocks and subflow calls, so two steps with the same order are
refused (`Ambiguous step identity or order`). Before writing anything, the whole step plan is also
checked: identities must be unique, there must be no parent cycles, each Catch must be connected to
a Try of its kind, and each Try must be paired once.

## Data pills

A pill is a `{{…}}` reference in a step input to data produced earlier. Every pill is resolved
before anything is written: it is bound to its producing field, and references are dot-walked
through `sys_dictionary`. A pill that does not resolve throws `UnresolvedPillError`, whose
`available` lists the pills that do resolve.

| Pill | Refers to |
| --- | --- |
| `{{<Trigger name>_1.<output>}}` | A trigger output, using the trigger's name as Flow Designer shows it: `{{Created_1.current}}`, `{{Created_1.current.number}}`, and `{{Created or Updated_1.current.number}}` for `record_create_or_update`. Dot-walk through references: `.current.caller_id.email`. |
| `{{step_<order>.<output>}}` | The output of the step with that order (an action first, then a logic block, then a subflow call): `{{step_2.record}}`. `{{2.record}}` is accepted too. `{{<Step name>_<n>.<output>}}` is matched against step names, and an ambiguous name is refused. |
| `{{subflow.<input>}}` | Inside a subflow, one of its own inputs. |
| `{{error.message}}`, `{{error.code}}` | Inside `errorHandling` actions, the caught error. |
| `{{action.<input>}}` | Inside a custom action's steps, one of the action's inputs (see [Custom actions](#custom-actions)). |

**Logic conditions** (If, Else If, Do the following until) use `{{pill}}<operator><value>`. Join
the parts with `^` or `^OR`. The operators are `=`, `!=`, `<`, `>`, `<=`, `>=`, `LIKE`,
`NOT LIKE`, `ISEMPTY` and `ISNOTEMPTY`. For example: `{{step_1.record}}ISNOTEMPTY`,
`{{Created_1.current.priority}}=1`. Anything else is refused before writing. Flow Designer would
save such a condition, but it would never match, or it would stop the flow with "not a valid
conditional expression".

The **trigger condition** is different. It is a plain encoded query on the trigger's table
(`priority=1`), not a pill expression.

**Flow variable pills are refused.** The data-pill name Flow Designer uses for a flow variable has
not been observed, so the library refuses it rather than guessing.

## Editing a flow

### FlowManifestUpdater

The usual way to change a flow is with a manifest. `updateFlowFromManifest` takes a partial
manifest, or a whole export you have edited. It reduces the manifest against the saved definition
to the smallest change set, then applies that change set.

```typescript
import { FlowManifestUpdater } from '@sonisoft/now-sdk-ext-core';

const updater = new FlowManifestUpdater(instance);

// Partial: change only the trigger condition.
const preview = await updater.updateFlowFromManifest('P1 incident note',
    { trigger: { condition: 'priority=2' } }, { preview: true });
console.log(preview.changes);        // [{ component: 'trigger', input: 'condition', before: 'priority=1', after: 'priority=2' }]

const result = await updater.updateFlowFromManifest('P1 incident note', { trigger: { condition: 'priority=2' } });
console.log(result.version?.type, result.capture?.status, result.lock);   // 'Autosave' 'captured' 'released'
```

- The identifier is an exact sys_id or an exact name. Two flows with one name are refused
  (`flow_ambiguous`).
- An **unchanged** manifest (for example, an export fed back as it is) returns `unchanged: true`
  and writes nothing. No lock is taken and no version is created.
- A manifest that carries `name` or `type` counts as a **whole-flow** manifest. A step it leaves out
  is **kept** and listed in `keptSteps`. To delete a step, name it in `deleteSteps`, by order,
  `uiUniqueIdentifier` or sys_id.
- Steps are matched by `order` within their kind. Values are compared in exported form, so changing
  one input of an export results in exactly one change.
- These changes are refused, and nothing is written:
  - a trigger `type` other than the saved one (it would replace the trigger);
  - a logic block whose `values` group or `connectedTo` changes in place (delete and re-add it);
  - a step that keeps using a deleted step;
  - changes to existing flow variables (variables can only be added).

`FlowUpdatePlanner.plan` and the pure `planFlowUpdate` / `reduceFlowManifest` return the same plan
without applying it.

Each planned change carries `before` (the saved value) and `after`. When either may hold a
credential, the planner sets `sensitive: true` on the change: the saved or the new field is of a
password type (`password`, `password2`, "Password (2 Way Encrypted)"), its name looks like a
credential (the same rule the logger redacts by), the saved field's type cannot be determined, or the value is a
Create/Update Record field map with a credential-named field (`user_password=...`).
Never print `before` / `after` of a sensitive change. `maskSensitiveChanges(changes, mask?)` returns
copies with both replaced by `[redacted]` (or `mask`) on the sensitive entries; it does not modify
its input.

Exports and test runs follow the same rule. `FlowManifestExporter.export(id, { maskSensitive: true })` replaces
values of password-typed, credential-named or untyped fields by `[redacted]` and lists them in `masked` (names
only); replace them before replaying the manifest. A value that is just one data pill is kept. `testAction` and
`testSubflow` list the outputs that may hold a credential in `sensitiveOutputs`; `maskSensitiveOutputs(outputs,
sensitiveOutputs)` replaces them. The types come from the definition that was exported or sent to run, not from
a second read. Text inside other values (scripts, URLs, comments) is not searched.

### FlowUpdater

`FlowUpdater.apply` is the engine underneath. It takes a target, the definition you read, and a
`FlowPatch` (or a `FlowChangeSet`):

```typescript
import { FlowUpdater } from '@sonisoft/now-sdk-ext-core';

const updater = new FlowUpdater(instance);
const target = await updater.resolveTarget(flowSysId);        // exact sys_id or name
const before = await updater.readDefinition(target);           // refuses a stale definition
const log = (before.actionInstances as any[]).find(a => a.order === '1');

const result = await updater.apply(target, before, {
    flowId: flowSysId,
    actions: { update: [{ uiUniqueIdentifier: log.uiUniqueIdentifier, type: 'action',
        inputs: [{ name: 'log_level', value: { schemaless: false, schemalessValue: '', value: 'warn' } }] }] },
});
```

`apply` runs these steps in order. If one fails, it stops before anything is locked or written:

1. Validates the change set against the saved definition.
2. Checks write permission.
3. Proves the capture context.
4. Inside `FlowSafeEdit.withEdit`, sends **one** patch (document style `update`), reads it back
   (`verifyFlowReadback`: only the requested parts changed), and creates a verified `Autosave`.
5. Releases the lease (always).
6. Verifies capture.

`apply` never retries, rolls back, publishes or executes anything. `{ preview: true }` returns the
mutation document without locking. Any failure after the patch was sent is `update_incomplete`,
with the last completed `stage` and the state of the `lock`.

### Editing a published flow (`allowPublished`)

By default, a flow that is active, not a draft, or has a `master_snapshot` is refused with
`flow_published` before anything is read or locked. With `allowPublished: true`, the edit changes
only the flow's **working** definition, under these extra guards:

- The definition must report `security.can_write === true` (`not_writable`).
- The flow must have a published snapshot (`no_published_baseline`).
- The runtime state is read before the lock and again after the Autosave:
  - the `active` flag;
  - `master_snapshot` and a SHA-256 of the published definition;
  - the non-Autosave version rows.

  Any difference is `runtime_changed`. The only accepted changes are `status` going from published
  to draft and `version_record` pointing at the new Autosave. Both are reported in
  `runtime.designTimeChanges`.
- No edit session may remain after the release (`lease_still_present`).

The edit never publishes anything. **What has been proven live:** after an edit with
`allowPublished`, a new incident still got the *published* behaviour. After a
`FlowPublisher.publish`, the next incident got the edited behaviour.

## Export and round trip

```typescript
import { FlowManifestExporter, toCreateManifest } from '@sonisoft/now-sdk-ext-core';

const exported = await new FlowManifestExporter(instance).export(flowSysId);
if (exported.success) {
    console.log(JSON.stringify(exported.manifest, null, 2));
    console.log(exported.unsupported, exported.warnings);   // nothing is dropped silently
}

// Re-create it, here or on another instance.
await authoring.createFlowFromManifest({ ...toCreateManifest(exported), name: 'Copy of …' });
```

The export is read-only, and the manifest it produces can be passed straight to
`createFlowFromManifest`:

- **Action types** are written by sys_id (`actionTypeBy: 'sysId'`, the default), so a replay never
  fails on a name that several scopes share. `actionTypeBy: 'name'` writes display names.
- **Pills** that point at steps are written as `{{step_<order>.…}}`.
- **Trigger values:** `table` and `condition` are lifted out (a trailing `^EQ` is removed), and
  inputs equal to their declared default are left out.
- `toCreateManifest` turns a trailing Top Level Try / Catch back into `errorHandling`.
- **What cannot be replayed** is listed in `unsupported` and `warnings`.
- If the ProcessFlow read fails (other than 401/403), the newest `sys_hub_flow_version.payload` is
  exported instead (`source: 'version_payload'`, with a warning).

The live round trip proved two things:

- An export, re-created under a new name, exports identically.
- An export fed back through `updateFlowFromManifest` writes nothing.

`exportDefinitionToManifest` is the pure function underneath (definition in, manifest out).
`formatFlowExport` prints the manifest followed by its warnings.

## Publish, health, and test against a record

### FlowPublisher

```typescript
const result = await new FlowPublisher(instance).publish({ flowSysId });
// result.type: 'flow' | 'subflow'; result.via: 'processflow/snapshot' | 'processflow/subflow'
// result.active === true, result.masterSnapshot, result.version (Activate/Publish), result.lease, result.capture
```

`publish` sends the definition exactly as it was read, to `POST processflow/flow/<id>/snapshot`
for a flow, or to `POST processflow/flow/<id>/subflow` for a subflow. Then it does three things:

1. Records an `Activate/Publish` version and reads it back.
2. Reads the record back. `active` must be `true` and `master_snapshot` must be set.
3. Reports the edit lease. On the builds seen, a publish leaves none (`absent`).

With `verifyCapture` (the default), it proves the capture context before publishing and verifies
the capture afterwards (see [Update-set capture](#update-set-capture)). It refuses a flow whose
engine `version` is not `2`, and a definition whose scope differs from the record's. It never
retries the publish call. A 5xx or timeout is `publish_outcome_unknown`, because the flow may
have been published.

`activateArtifacts({ flowSysIds, actionSysIds })` wraps `POST /api/now/wfa_fluent/activate_flows`.
HTTP 200, 207 and 422 are all returned as results, with a per-artifact `success`. When the
endpoint does not exist and `allowScriptFallback` is true, it runs `FlowDesignerUtils.publishAll`
in a background script instead.

`FlowManager.publishFlow` (the background-script path, `sn_fd.FlowAPI.publish`) is unchanged.

### FlowHealth

These checks are read-only.

- **`getStatus(flowSysId)`** reports whether a flow can run. It checks:
  - **Published:** a `master_snapshot` is set.
  - **Engine version:** `version` is 2.
  - **Active.**
  - **Trigger:** exactly one stored trigger exists, and a record trigger has a table.
  - **Trigger condition:** the trigger's own `condition` is not empty. An empty string never
    fires; Flow Designer writes `^EQ` for "no condition".

  The `sys_flow_record_trigger` registrations are informational only, because that table has no
  column linking a row to its flow.
- **`getStoredTrigger(flowSysId)`** decodes the stored, gzip-compressed `trigger_inputs`.
- **`checkPublishReadiness()`** checks that the `wfa_fluent` REST API and its `/activate_flows`
  operation exist. These checks matter because the Now SDK swallows a missing endpoint, so a
  deploy can report success while every flow stays inert. The ServiceNow IDE plugin rows are
  informational.

### FlowRecordTester

`testFlowWithRecord` test-runs a record-triggered flow (`record_create`, `record_update` or
`record_create_or_update`) against one existing record. **This runs the flow for real.**

```typescript
const outcome = await new FlowRecordTester(instance).testFlowWithRecord({
    flowId: flowSysId,            // or the exact name
    recordSysId: incidentSysId,
    wait: true,                   // poll sys_flow_context until the run ends (default timeout 60 s)
});
outcome.success;                  // the test request was accepted
outcome.passed;                   // the run ended COMPLETE with no error_message
outcome.execution;                // { sysId, state, errorMessage, runTimeMs }
```

`testSubflow({ flowId, inputs, wait })` does the same for a subflow, sending its inputs and reading
its outputs. Neither method cancels a run or retries a request. A failure before dispatch returns
`success: false`, with an `errorMessage` that ends "was not dispatched". `payloadShape` selects the
request body: `'full'` (the default; the full definition spread at the top level and repeated under
`flow`) or `'core'`, the body `FlowManager.testFlow` sends.

## Custom actions

`ActionDesigner` authors `sys_hub_action_type_definition` records as one full document, through
`PUT /api/now/processflow/action/action_types/<id>`. The Table API is used only to insert and
delete the parent row, and for reads.

```typescript
import { ActionDesigner } from '@sonisoft/now-sdk-ext-core';

const designer = new ActionDesigner(instance);
const stepTypes = await designer.getStepTypes('global');    // live step-type schemas to build steps from

const saved = await designer.createAction('global', definition);   // status 'verified'
const read = await designer.getDefinition(saved.sysId);
await designer.updateAction(saved.sysId, { ...read, description: 'v2' });
const test = await designer.testAction({ actionSysId: saved.sysId, inputs: { message: 'hi' }, wait: true });
test.outputs;                                                       // { result: { value: 'seen hi', … } }
await designer.deleteAction(saved.sysId);                           // stepInstancesRemaining reported
```

A definition is `{ name, inputs, outputs, steps }`. Each step carries a client id `cid`, a
`step_type` taken from `getStepTypes`, and `inputs`, `outputs`, `extended_inputs` and
`extended_outputs`.

- **Inside a step**, refer to an action input as `{{action.<name>}}`.
- **For an action output**, take a step output with `{{step[<cid>].<output>}}`.

The live suite built one script-step action from the `SCRIPT` step type:

- the step's `extended_inputs` held `message`, valued `{{action.message}}`;
- the action's output `result` was valued `{{step[<cid>].result}}`.

The library follows the same rules for every write:

- `createAction` and `updateAction` send the PUT **once** and never retry it. A PUT with no answer
  is reconciled by one read-back (`persisted_after_timeout`).
- After every save, the definition is read back and compared by intent (`verifyActionDefinition`).
- `updateAction` needs a **full** document as `getDefinition` returns it. Changing `state`, a
  snapshot, the status metadata ids, or a reserved `__` output id is refused
  (`target_owned_changed`).
- A failed create leaves the parent row in place (`action_create_partial`, with its sys_id). It is
  never deleted for you.
- **`testAction` executes the action's steps.** With `wait`, it polls the context and reads the
  real outputs.

## Diagnostics

### Why did (or didn't) a flow run? `FlowWhy`

```typescript
const why = await new FlowWhy(instance).explain({ flow: 'P1 incident note', recordTable: 'incident', record: 'INC0010001' });
why.verdict;     // 'eligible_now' | 'would_not_run' | 'undetermined'
why.reasons;     // e.g. "trigger condition did not match"
why.condition;   // { tested, matched, groups }
why.executions;  // { count, latest: [{ sysId, state, … }] }
```

`explain` is read-only. It checks four things:

- the flow's state (`FlowHealth`);
- whether the trigger covers the record's table, including parent tables;
- whether the trigger condition matches the record **now**;
- which runs exist for the record.

The condition is tested by the platform's query engine (`sys_id=<record>^<condition group>` through
the Table API). It is never executed as a script. Groups with `javascript:` or a change operator
(`CHANGESTO`, `CHANGESFROM`, `VALCHANGES`) are withheld as untested. `interpretation` says what this
evidence cannot prove. For example, a record created before the flow was published is
`eligible_now` with zero executions.

### Run reports: `FlowExecutionReporter`

`getFlowExecutionReport(contextId)` reports one `sys_flow_context`:

- its state and age;
- whether it ran the definition's **latest snapshot** (`version.isLatest`);
- what step data its reporting level kept (`stepData`);
- the **failed steps**, joined from `sys_flow_log` error rows to their action and step instances.

`listFlowExecutions({ flowSysId, sourceRecord, activeOnly, limit })` lists runs, newest first.
Both methods are read-only.

### Execution settings: `FlowExecutionSettings`

These methods read and set a flow's, subflow's or action's `reporting` level (`OFF`, `BASIC`,
`FULL`, `TRACE`) and `logging` level (`DEBUG`, `INFO`, `WARN`, `ERROR`). The levels are stored in its
one `sys_flow_execution_setting` row.

```typescript
const settings = new FlowExecutionSettings(instance);
const target = { sysId: flowSysId, kind: 'flow' as const };
await settings.set(target, { reporting: 'FULL' });                 // preview: written false
await settings.set(target, { reporting: 'FULL', write: true });    // written true, verified true
await settings.set(target, { reporting: 'BASIC', write: true });   // lower it again when done
```

- **Writing is opt-in.** Without `write: true`, nothing is written.
- **Only changed fields are written.** One PUT updates the existing row, or one POST creates it, and
  the row is then read back.
- **A level cannot be cleared** back to the instance-wide default.
- **Two rows** for one source are refused (`duplicate_setting`).
- **Capture is never claimed.** See [Update-set capture](#update-set-capture).

## Copy a flow

`FlowCopier.copyVerified({ sourceFlowId, name })` copies a flow through Flow Designer's copy call,
then proves the copy is complete:

1. Saves the copy with Flow Designer's whole-flow save (`PUT processflow/flow`).
2. Records a `Save` version.
3. Saves again, so the update-set XML names that version.
4. Releases the copy's lease.
5. Verifies capture, and fails if the copy was not captured.
6. Proves that the source definition's digest is unchanged, and that the copy's trigger types and
   action type ids match the source.

`notVerified` lists what the narrow comparison did not prove. The method refuses these sources and
names, before allocating anything:

- a subflow as the source;
- a name already used in the target scope.

After a later failure, the error names the stage and the copy's sys_id. Nothing is retried or
deleted. `FlowManager.copyFlow` (unverified, one call) still exists, and it now rethrows policy
refusals.

## Delete a flow

```typescript
const result = await new FlowRemover(instance).delete({ flowSysId, allowActive: true });
result.owned;        // rows the flow owned before: versions, trigger/action/logic instances, stages, variables, snapshots
result.remaining;    // the same counts afterwards; orphaned === any count > 0
result.snapshots;    // the sys_hub_flow_snapshot rows the platform left behind, and their deletion
```

`delete` takes an exact sys_id only. It does these things, in order:

- Refuses an active flow unless `allowActive` is set (`flow_active`).
- Refuses a flow another user has open in Flow Designer (`session_exists`). If you hold the edit
  session yourself, it releases it first.
- Sends `DELETE /api/now/table/sys_hub_flow/<id>` and reads the row back. It returns only when the
  flow is gone. Every other outcome throws `FlowDeleteError`, for example `scope_refused` after a
  403, or `unconfirmed`.
- With `removeSnapshots` (the default), deletes the snapshot rows by exact sys_id. Failures here
  are warnings, because the flow is already gone.

The platform records the delete in your current update set as a `DELETE` row.

`FlowAuthoringManager.deleteDraft` is the plain draft cleanup that `createFlowFromManifest` uses. It
does not check status or editors, and it reports leftover snapshots without deleting them.

## Lower-level primitives

Use these when you compose your own sequence of calls. Each primitive does one call and verifies
it. None of them acquires a lease, versions or captures for you.

| Primitive | What it does |
| --- | --- |
| `GraphQLRequest` | `query(document)` sends a read-only document. It is declared `READ_ONLY`, and it throws before sending if the document is not provably read-only. `mutate(document)` sends a write. Both POST to `/api/now/graphql`. ServiceNow answers GraphQL errors with **HTTP 200**, so call `assertGraphQLSuccess(response, label)` on every reply. It throws `GraphQLRequestError` with `messages`. `graphQLErrors(body)` returns the error entries. |
| `toGraphQLLiteral`, `toGraphQLInputObject` | Serialize a value as a GraphQL input literal (unquoted keys, JSON-quoted strings), byte-identical to Flow Designer's. Use them; never concatenate strings into a document. |
| `FlowAuthoringManager.applyFlowPatch(patch, lease, { style })` | Sends one `flowPatch` (`style`: `create`, `update` or `stages`). It refuses before sending if no lease is given (`lease_required`) or the lease is for another flow (`lease_mismatch`). The outcome is `saved`, `rejected` or `unknown`. An instance-side "does not have safe edit record" error becomes `FlowPatchError` `lease_missing`. **`saved` is not proof**, because the provider can drop content it acknowledged. Read the definition back (`readFlowDefinition`). |
| `FlowAuthoringManager` (other) | `createFlowDraft`, `readFlowDefinition`, `findFlowsByName`, `resolveActionType`, `readActionDefinition`, `buildTrigger`, `bindPill`, `planLabelCache`, `resolveSubflow`, `resolveStageTemplate`, `addFlowVariables`, `placeStages`, `planFlowFromManifest`, `listTriggerCatalog`. |
| `FlowSafeEdit` | Flow Designer's per-flow, per-user edit lease. `readStatus` (a read), `withEdit(flowId, definition.updated, op)` (acquire, run, always release, read back), `releaseOwn`, `releaseAfterCreate`, and `FlowSafeEdit.creationLease(flowId)` for the first patch on a flow you just created. |
| `FlowVersions` | `createVerified({ flowSysId, scope, type, annotation })` writes a version row (`Autosave`, `Save` or `Activate/Publish`) through `processflow/versioning/create_version`. That endpoint returns no id, so the row is identified by reading `sys_hub_flow_version` before and after. `list` reads the newest rows. |
| `FlowCaptureVerifier` | `resolveContext()` proves the update set before the first write. `verify({ flowSysId, versionSysId, updateSetSysId, masterSnapshotSysId? })` polls `sys_update_xml` until the flow's row names the expected version (or snapshot). Its statuses are `captured`, `stale`, `misrouted`, `missing` and `unavailable`. It only reads, and is never thrown. |

The pattern the library uses for an edit:

```typescript
const authoring = new FlowAuthoringManager(instance);
const safeEdit = new FlowSafeEdit(instance);
const context = await new FlowCaptureVerifier(instance).resolveContext();     // before the first write

const before = await authoring.readFlowDefinition(flowSysId, 'global');
const result = await safeEdit.withEdit(flowSysId, String(before.definition?.['updated']),
    lease => authoring.applyFlowPatch({ flowId: flowSysId, stages: { insert: [stage] } }, lease, { style: 'stages' }));
// read back, then:
const { version } = await new FlowVersions(instance).createVerified({ flowSysId, scope: 'global', type: 'Autosave' });
const capture = await new FlowCaptureVerifier(instance).verify({ flowSysId, versionSysId: version.sysId, updateSetSysId: context.intended.sysId });
```

## Policy verbs

The permission gate classifies each request by its path and body, not by its HTTP verb. Reads
need no verb. The floor rules for these endpoints are in `src/policy/internal/Classify.ts`, and a
`requires` declaration can never lower them.

| Operation | Endpoint | Verbs |
| --- | --- | --- |
| Edit-lease status (`FlowSafeEdit.readStatus`) | `POST /api/now/graphql` (a `query`) | read |
| Acquire or release the lease, any `flowPatch` | `POST /api/now/graphql` (a `mutation`) | write (floor: any GraphQL document that is not provably read-only, including a missing or unparsable one) |
| Create a draft | `POST /api/now/processflow/flow?param_only_properties=true` | write |
| Version row | `POST /api/now/processflow/versioning/create_version` | write |
| Definition, export, health, why, run reports, capture check | `GET` ProcessFlow and Table API | read |
| Catalog variables for a trigger | `POST …/processflow/flow/<id>/service_get_catalog_variables` | read (declared `READ_ONLY`) |
| Publish a flow / subflow | `POST /api/now/processflow/flow/<id>/snapshot` / `…/<id>/subflow` | write + execute (floor) |
| Activate flows and actions | `POST /api/now/wfa_fluent/activate_flows` | write + execute (floor) |
| Activation script fallback | `POST /sys.scripts.do` | write + execute (floor: background script) |
| Test a flow, subflow or action | `POST /api/now/processflow/flow/<id>/test`, `…/action/action_types/<id>/test` | write + execute (floor) |
| Save a custom action definition | `PUT /api/now/processflow/action/action_types/<id>` | write + execute (floor: it can carry script steps) |
| Create or delete an action's parent row | `POST` / `DELETE /api/now/table/sys_hub_action_type_definition` | write (`createAction` checks write + execute before the insert, so a refused create leaves nothing) |
| Copy a flow | `POST /api/now/processflow/flow/<id>/copy`, `PUT /api/now/processflow/flow` | write |
| Delete a flow, its snapshots | `DELETE /api/now/table/sys_hub_flow/<id>`, `…/sys_hub_flow_snapshot/<id>` | write |
| Execution settings | `PUT` / `POST /api/now/table/sys_flow_execution_setting` | write |

As a result, `--read-only` refuses every write above, and `--deny-execute` refuses publishing,
activation, test runs and custom-action saves, while still allowing draft authoring. The live suite
checked that `publish` is refused under a deny-execute policy before anything is sent. Refusals are
always rethrown unchanged; check them with `isPolicyRefusal`.

## Update-set capture

Flow Designer does not capture a save when it is made. A deferred job writes the flow's single
`sys_update_xml` row (`sys_hub_flow_<id>`), using the user's **current** set **at the time the job
runs**. The row's payload names the current version in `<version_record>`. Three rules follow:

- **Prove the set before the first write.** `resolveContext()` refuses three cases:
  - no set, or a Default set (`default_update_set`), for every flow write, not only for copies;
  - a set that is not In progress (`update_set_closed`);
  - a session picker that disagrees with the stored preference (`capture_context_not_aligned`).
- **Keep that set selected until capture is verified.** `verify` polls 14 times, 1.5 s apart by
  default, which outlasts the roughly 10 s job. With `locateElsewhere`, it also searches other sets
  and reports `misrouted` when the version landed in one of them.
- **Verify a save by its version.** The flow's row must name the expected version sys_id.

Publishes, settings rows, deletes and custom actions follow different rules:

- **A publish is verified by its master snapshot and its status.** A publish re-captures the flow
  when the snapshot is written, before the `Activate/Publish` version row exists, and creating that
  row captures nothing. On dev528548, the captured payload kept the previous Autosave id in
  `<version_record>` for over two minutes. So a publish counts as captured when the payload's
  `<master_snapshot>` is the expected one **and** its `<status>` is `published`. The status matters
  because a republish keeps the same snapshot sys_id, and an edit after a publish is captured with
  that id and status `draft`.
- **Execution settings rows were not captured.** The library makes no capture claim for
  `sys_flow_execution_setting`. The live suite logs what it finds; on dev528548 the row did not
  show up in the run's update set.
- **A delete** is recorded as a `DELETE` row in the current set.
- **A custom action** is captured as `sys_hub_action_type_definition_<id>`. `ActionDesigner` reports
  this as `capture`.

A capture status other than `captured` is a warning on create, update and publish. On a verified
copy it is a failure.

## Known behaviour of the instance

These were observed on the live suite's developer instances, mostly dev528548. The library is
built around them.

- **Edit lease:**
  - **A patch needs the lease.** A `flowPatch` on an existing flow is refused unless the user holds
    Flow Designer's safe-edit record. The refusal comes as HTTP 200 with a GraphQL
    `DataFetchingException`: "User with ID … does not have safe edit record for flow with ID …".
  - **Creation grants it.** The first content patch on a flow the session just created is accepted
    without a lease, and grants the lease as a side effect. The creator still holds it after that
    patch, so the second (stage) patch uses the same creation lease.
  - **Your own open session blocks `withEdit`.** The lease is per user, not per operation, so
    `withEdit` cannot tell your own open session from a Flow Designer tab. It refuses any existing
    session, yours included. Use `releaseOwn` to recover a stale lease of your own.
  - **The lease is released for real.** After `releaseAfterCreate`, the status reads
    `canUserEdit: false, currentEditor: null`, and a further patch is refused (`lease_missing`).
  - **Acquiring needs the timestamp.** Pass the definition's `updated` value.
  - **Publishing leaves no lease.**
- **A stage with `system` is refused**:
  `contains a field not in 'global_snFlowDesigner_FlowStage': 'system'`. The builders never send
  it.
- **A delete leaves a snapshot row.** Deleting a published flow leaves its `sys_hub_flow_snapshot`
  rows (`parent_flow` = the flow). `FlowRemover` deletes them by exact sys_id.
- **A republish keeps the snapshot sys_id.** It adds a second `Activate/Publish` version, but
  `master_snapshot` does not change.
- **Capture payloads can hold partial elements.** A `sys_update_xml` payload can carry partial
  `action="UPDATE"` `<sys_hub_flow>` elements next to the full one. `parseFlowCapturePayload`
  ignores them.
- **`create_version` returns no id.** It answers `{"result":""}`.
- **The test endpoint accepts both payload shapes.** `POST processflow/flow/<id>/test` accepted the
  `full` shape and the `core` shape.
- **Custom action input pills are `{{action.<name>}}`.** A `{{inputs.<name>}}` pill runs
  but stays unresolved.
- **`error_handling_type` gets a default.** A custom action step saved without one is given the
  platform default (`EVAL_ERRORS`). The platform also re-serializes JSON-valued step inputs (it
  drops whitespace). The verifier tolerates both.
- **Developer instances report `glide.installation.production=true`.** This property cannot tell a
  personal developer instance from a customer's production instance, so the live-suite guard does
  not use it.

## Not verified live yet

The live suites ran these features on `global`-scope flows only. The following have unit or golden
tests, but have not been run against an instance:

- **Triggers** other than `record_create` and `record_create_or_update`. `record_update`, the
  scheduled, email, service catalog, SLA, knowledge and remote-table triggers, and trigger
  templates, follow the same creation contract. `analytics` and `rest` are refused.
- **Logic blocks** other than If, Assign Subflow Outputs, and the top-level Try / Catch that
  `errorHandling` adds. The other block definition ids are hard-coded, and core has not read them from
  `sys_hub_flow_logic_definition`. `stageTemplate` is also untested.
- **One manifest with every feature combined**, as in the complete example above.
- **Updates through a manifest**, apart from four cases: an unchanged export, a single input
  change, a step left out, and a trigger-condition change. Untested: `deleteSteps`, inserting steps
  or subflow calls, stage edits, `errorHandling` on update, and subflow input and output edits.
  `FlowUpdater` with a hand-built patch was tested with three changes: an action input, the trigger
  condition, and an inserted action with a pill.
- **Flows in a scoped application**: creating, publishing and deleting them, and copying into a
  scope other than the source's.
- **`testSubflow`**, **`activateArtifacts`** and its script fallback, and
  **`readCatalogItemVariables`**.
- **The standalone helpers** `addFlowVariables` and `placeStages`. Stages and variables were tested
  through `createFlowFromManifest` and through `withEdit` + `applyFlowPatch`.
- **Execution settings** for a subflow or an action.
- **`FlowWhy`** with an inherited table, a reference comparison, or a script or change-operator
  condition.
- **Custom actions** other than a single script step in `global`.

## The live test suite

Seven opt-in suites under `test/integration/sn/flow/` exercise all of the above against a real
developer instance. They create, publish and run flows, and insert incidents.

```bash
SN_CRED_STORE=file FLOW_AUTHORING_LIVE=1 SN_INSTANCE_ALIAS=dev528548 \
  npm run test:integration -- test/integration/sn/flow/FlowManifest_IT.test.ts
```

The guard in `test/integration/sn/flow/authoring/guard.ts` stops a suite in two ways:

- **It skips a suite unless two conditions hold:** `FLOW_AUTHORING_LIVE=1` is set, and the alias is
  on the allow-list constant `ALLOWED_ALIASES` (`dev528548`, `dev206299`). The allow-list lives in
  code, so adding an alias is a reviewed change. It is never an environment variable.
- **It throws before any write unless three conditions hold:**
  - the alias resolves to `https://<alias>.service-now.com`;
  - that host has the personal developer instance shape `dev<digits>.service-now.com`;
  - the signed-in user holds an active `admin` role.

Each suite cleans up after itself:

- Each run creates its own update set and makes it current.
- Every created record carries the run marker `nexit-flow-<yyyymmddhhmmss>-<4 hex>` and is
  registered by exact sys_id.
- Cleanup deletes records only by sys_id, never by query, in dependency order.
- At the end, the run's update set is set to Ignore, your previous working set is restored, and the
  suite asserts that nothing with the marker is left.

[TESTING.md](./TESTING.md#flow-authoring-live-suites) lists what each suite creates.

## Related

- [Flow Definitions](./FlowDefinitions.md): read flow, subflow and action definitions as JSON
- [Flow Debugger](./FlowDebugger.md): step through a flow with Workflow Studio's debugger
- [Working sets and update sets](./WorkingSetManager.md)
- [API Reference](./APIReference.md)
