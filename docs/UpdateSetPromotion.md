# Moving an update set onto an instance

`RetrievedUpdateSetManager` works on the **target**: the instance the set is to be committed on. Export a set from the
source with `UpdateSetExporter`.

```typescript
const target = new RetrievedUpdateSetManager(targetInstance);

const { set } = await target.loadFromXml(xml);      // or: await target.retrieve(updateSetSysId, "Dev")
const preview = await target.preview(set.sysId);
for (const problem of preview.problems) {
    const plan = await target.planDecision(set.sysId, problem.sysId, "skip");   // a person decides: plan.effect
    await target.applyDecision(plan);
}
const { summary, skipped } = await target.contents(set.sysId);                  // what the commit applies and leaves out
await target.commit(set.sysId);
```

| Step | Uses | Needs |
| --- | --- | --- |
| `retrieve`, `preview`, `commit`, `commitOrdered` | The CICD Update Set API | `write`, role `sn_cicd.sys_ci_automation` |
| `loadFromXml` | The form behind Import Update Set from XML | `write`, admin |
| `applyDecision` | The instance's own Accept or Skip form action | `execute`, `write` |
| `listSources`, `list`, `get`, `contents`, `listProblems`, `planDecision` | Reads | nothing |

- **A commit applies whatever the set holds**, scripts and scheduled jobs included.
- No problem is ever decided on its own, and a set with undecided problems is not committed. `accept` applies the update
  in spite of the problem; `skip` leaves it out. Previewing again discards every decision.
- A commit acts on updates, not on problems: when one problem of an update is skipped, the update stays out, so accepting
  another problem of it is refused.
- `loadFromXml` checks the file first: exactly one set in state `loaded`, whose updates belong to it. A set that is
  there already is reported, not loaded again. An update that is on the instance in another set is refused, because the
  upload would move it. Batches are not supported.
- Every step is read back and nothing is sent twice. An `UpdateSetPromotionError` has a `reason`. With
  `outcome_unknown` the step may have been applied, or still be running: look at the set before trying again.
- `inspectUpdateSetXml` says what a file holds without an instance.

## Did everything arrive?

```typescript
const { sets } = await new UpdateSetComparison(sourceInstance, targetInstance).compare({ since: "14d" });
```

For each complete update set of the source: `matching`, `different` (with the updates and fields that differ),
`not_committed`, `missing`, or `unknown` with a `reason`. A set is found by its origin, not by its name. Whatever cannot be
read completely is `unknown`, never `missing`. Updates are compared as they were captured; what the records hold now is not
looked at. Reads only.
