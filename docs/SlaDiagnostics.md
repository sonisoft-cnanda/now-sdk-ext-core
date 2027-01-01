# Diagnose task SLAs

```ts
import { SlaDiagnostics } from '@sonisoft/now-sdk-ext-core';

const sla = new SlaDiagnostics(instance);
const page = await sla.listDefinitions({ table: 'incident', active: true, limit: 25, offset: 0 });
const task = await sla.findTask('INC0012345');
const history = await sla.getTaskSlas(task.sysId);
const result = await sla.why({ task: task.number });
// To inspect a particular definition, even an inactive one or one on another table:
if (page.records.length) {
    const definition = await sla.getDefinition(page.records[0].sysId);
    const one = await sla.why({ task: task.sysId, definition: definition.sysId });
}
```

Definitions accept exact names or lowercase 32-hex sys_ids; tasks accept exact numbers or sys_ids. Use an id for ambiguous matches. List pages default to 100 (range 1–200); advance `offset` by the number of records while `hasMore` is true. Readers use the Table API. `why` additionally requires **execute**, not write: one global background script tests stored filters on the current task, with rollback recording off. It does not call repair or save the task.

## Separate observations from interpretation

- `attached` counts visible active **rows** on the task, not distinct definitions, even when selecting one definition. `getTaskSlas` returns the first 100 visible rows ordered by start time and id; `more` means additional rows exist. Breach state is nullable.
- By default `why` checks up to 100 active definitions on the task's own class. Each definition's `taskSlas` contains its actual linked rows, including completed and cancelled history. `attachment: active` means an active row was seen; `historical` means only inactive rows were seen. `not_observed` means no visible link, **not** proof that one never existed. `unknown` means missing links or truncated history prevent that distinction. ACLs can hide entire records without a warning. Reads and script execution are not atomic.
- Check `moreTaskSlas`, `moreDefinitions` and `visibilityNote` before interpreting results. Confirmed active rows take precedence. Truncation or unlinked rows prevent predictions. In the absence of direct evidence, custom classes, change-dependent filters (`untestable`) and evaluation errors (`errored`) produce `indeterminate` rather than a prediction. `reason` identifies the issue and `nextCheck` suggests where to investigate.
- Conditions are booleans or `null` for an empty filter. A filter exception yields `false` plus an error flag. Resume and cancel are shown only in the corresponding `on_condition` mode. `caseSensitive` is the instance setting, or `null` when no script ran. Missing or mismatched script results throw rather than providing partial conclusions.
- `should_attach` with `reason: matches_now` describes the current snapshot only. It cannot establish what matched on an earlier save, why an earlier attachment ended, or what the engine will do next. Compare task audit history, definition changes and engine processing at the time in question.

The opt-in integration test requires `SLA_DIAGNOSTICS_LIVE=1` and `SN_INSTANCE_ALIAS=dev528548`. It checks the resolved developer host and admin role, creates a temporary priority-one incident, diagnoses under a write denial, compares direct task SLA rows, and deletes the incident in cleanup.
