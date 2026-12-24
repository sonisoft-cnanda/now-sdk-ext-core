# Record recovery, delete impact and history

```typescript
const deleted = new DeletedRecordManager(instance);

const { records } = await deleted.listDeleted({ table: "incident", since: "2h" });
const entry = await deleted.findDeleted("incident", sysId);
await deleted.undelete(entry);                                   // the record alone
await deleted.undeleteWithRelated(await deleted.previewUndeleteWithRelated(entry)); // with its cascade
```

Everything here needs the admin role: only admins can read `sys_audit_delete`. **An empty list proves nothing**, and
the result says why. Pass the record's own class (`incident`, not `task`).

| Restore | Brings back | Needs |
| --- | --- | --- |
| `undelete` | The record, with its sys_id. Not its attachments, what the delete cascaded to, or references it cleared | `execute`, `write` |
| `undeleteWithRelated` | The record, what the delete cascaded to, and the references it cleared | `write` |

- `undeleteWithRelated` works only when the delete recorded its cascade. A delete by server-side script does
  (background script, business rule, form or list); a delete through the Table API does not, and the platform purges
  the recording after some days. `deleteRecovery.recoverable` in the list says whether it can be tried.
- Both report success only after reading the record back. `undeleteWithRelated` also needs nothing left pending. A
  restore that ran but is not proven is a `RollbackOutcomeUnknownError` that names what to check.
- A restore is an insert, so business rules run. The platform removes the deletion's entry afterwards.
- `findDeleted` returns the deleted record's application (`scope`) but never its field values.

## Before deleting: what goes with it, and what points at it

```typescript
const dryRun = await new QueryBatchOperations(instance).queryDelete({ table: "incident", query, previewCascade: true });
// dryRun.cascade: { tables: [{ table: "task_sla", count: 12 }, { table: "incident", count: 4 }], cascaded: 12, ... }

const found = await new ReferenceFinder(instance).findReferences({ table: "sys_user_group", sysId });
// found.records: [{ table: "incident", label: "INC0010091: ...", via: ["task.assignment_group"] }]
```

`previewCascade` uses the platform's own estimate: a Data Management delete job that is created, previewed and removed,
and never run. So this dry run needs `write`. When there is no preview, `cascadeError` says why and the match count is
still valid. Check `cascade.job.status`: `left behind` names a job to remove by hand.

`findReferences` only reads. What it searches comes from the instance's dictionary: `where: "data"` (default) covers
reference, list and document id fields of data tables; `where: "configuration"` covers customizations, also conditions
and templates that hold the sys_id, and with `scripts` their scripts. It counts four tables at a time. A count that takes
too long is cancelled on the instance, and after three of those the search stops. **`partial` means that "none found"
does not mean none**; `sources` says which tables were not counted and why, and `notSearched` what never is.

## Versions of a customization

```typescript
const versions = new RecordVersionManager(instance);
await versions.listVersions("sys_script", sysId);        // who, when, from which update set or upgrade
await versions.compareVersion("sys_script", sysId, 2);   // fields and lines that changed since version 2
const plan = await versions.planRevert("sys_script", sysId, 2);
await versions.applyRevert(plan);
```

Version 1 is the newest. Without a version, `planRevert` goes back to the newest one that an upgrade or application
installed. A plan only reads: it lists the changes, and in `drift` the fields that something changed without a version,
which the revert would overwrite.

`applyRevert` calls the platform's own "Revert to this version" in one script that refuses when the record got another
version since the plan. It needs `execute` and `write`, is recorded for rollback, and is **captured in your current
update set**: select the right one first. Success needs the new version and every changed value read back. A
`RecordRevertError` has a `reason`; with `outcome_unknown` the record may have been changed, with any other nothing was.

A form or list layout is made anew with each save, so a revert can give it another sys_id: use `result.record.sysId`.
Field values in changes are raw and can hold secrets.

## What changed on a record

```typescript
const reader = new RecordHistoryReader(instance);
const { changes } = await reader.history({ table: "incident", sysId, field: "state", since: "7d" });
const { entries } = await reader.journal({ table: "incident", sysId, element: "work_notes" });
```

`history` reads `sys_audit`, also for a deleted record. `journal` reads comments and work notes, one row each. Both
return raw UTC times and only read. Their `notes` say what an empty result does not prove: a table may not be
audited, import sets and update sets never are, and rows can be hidden from you.
