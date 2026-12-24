# Record recovery and history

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
- Both report success only after reading the record back. `undeleteWithRelated` also needs nothing left pending; every
  failure after it started is a `RollbackOutcomeUnknownError` that names what to check.
- A restore is an insert, so business rules run. The platform removes the deletion's entry afterwards.
- `findDeleted` returns the deleted record's application (`scope`) but never its field values.

## What changed on a record

```typescript
const reader = new RecordHistoryReader(instance);
const { changes } = await reader.history({ table: "incident", sysId, field: "state", since: "7d" });
const { entries } = await reader.journal({ table: "incident", sysId, element: "work_notes" });
```

`history` reads `sys_audit`, also for a deleted record. `journal` reads comments and work notes, one row each. Both
return raw UTC times and only read. Their `notes` say what an empty result does not prove: a table may not be
audited, import sets and update sets never are, and rows can be hidden from you.
