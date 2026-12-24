# Update sets for any application, verified

`WorkingSetManager` runs the update-set lifecycle for a change in any application: your own,
an installed Store application, or Global. Every step reads its outcome back from the instance,
and a step that did not take effect throws `WorkingSetError` with a code and identifiers.

```typescript
import { FormLayoutWriter, WorkingSetError, WorkingSetManager } from '@sonisoft/now-sdk-ext-core';

const sets = new WorkingSetManager(instance);
const set = await sets.createUpdateSet({
    application: 'sn_compliance',           // 'global', a sys_scope sys_id, or a unique active scope name
    name: 'STORY-123 Policy form',
    description: 'Customizes GRC sn_compliance_policy form; upgrades skip sys_ui_section',
});
const { previous } = await sets.useUpdateSet(set.sysId);
try {
    // ... MetadataFormWriter / FormLayoutWriter writes with updateSet: set.sysId ...
    await sets.completeUpdateSet(set.sysId, { expectedCaptures: 1 });
} finally {
    await sets.restoreWorkingSet(previous);
}
```

## What decides where a change lands

Three per-user preferences decide which set captures a change: `apps.current_app`,
`sys_update_set` and `updateSetForScope<application>`. Sessions reconcile the set to the
current application. So setting only the current set, as the picker call in
`UpdateSetManager.setCurrentUpdateSet` does, is undone by the next session for a set of another
application. `useUpdateSet` saves all three and reads them back.

## Methods

| Method | Does | Refuses (code) |
|---|---|---|
| `getWorkingSet()` | reads `apps.current_app` and `sys_update_set` | |
| `getUpdateSet(sysId)` | name, state, application, `isDefault` | `update_set_not_found` |
| `createUpdateSet({ application, name, description? })` | creates an In progress set with `application` written server-side (the Table API drops that field) and reads it back | `update_set_exists` (same name open in that application), `application_not_found`, `application_not_applied`, `create_not_applied` |
| `useUpdateSet(sysId, { allowDefault? })` | makes the set the working set for every later session; returns `previous` | `update_set_closed`, `default_update_set` (unless `allowDefault`, for restoring only), `working_set_not_applied` |
| `restoreWorkingSet(previous)` | puts `previous` back; if that set has closed or was never set (`''`), uses the application's single In progress Default (`fallback: 'application_default'`). An unset application is Global | `scope_mismatch` (the set belongs to another application), `no_single_default` |
| `moveCapture({ capture, sourceSet, targetSet, reason })` | moves one `sys_update_xml` row between In progress sets of its own application, appends the reason to `comments`, reads the move back | `capture_not_in_source`, `update_set_closed`, `default_update_set`, `scope_mismatch`, `duplicate_capture`, `newer_capture_exists`, `move_not_applied` |
| `recaptureRecord({ table, sysId, updateSet })` | has the platform capture the record anew, in full, into the current set, and compares the stored capture with the record. For a capture that is missing, old or partial, for example after an XML import. Takes no capture from another set, unlike `moveCapture` | `working_set_mismatch`, `record_not_found`, `record_not_captured`, `update_set_closed`, `default_update_set`, `capture_not_written`, `capture_mismatch` |
| `completeUpdateSet(sysId, { expectedCaptures })` | sets Complete after checking the set, reads the state back, then counts the captures again | `update_set_closed`, `default_update_set`, `capture_count_mismatch` (also after completion, with `detail.state: 'complete'`, when a capture arrived during it), `mixed_scope_capture`, `duplicate_capture`, `update_set_in_use` (another user's preference points at the set), `complete_not_applied` |

`moveCapture` and `completeUpdateSet` write one record of the set's (or capture's) application. They send
`sysparm_transaction_scope` with that application, because the platform's design-time scope fence otherwise refuses a
Table API write to another application's record (403 "ACL Exception Update Failed due to security constraints") unless
it is the session's current application. The user's current application is left as it is. A write the platform still
refuses is reported as `move_not_applied` / `complete_not_applied` with its HTTP `status`, after the read-back.

`WorkingSetError.detail` holds only sys_ids, states and counts. It never holds names,
descriptions or payloads.

## Notes

- Creating a set and saving preferences run as short global background scripts, which need both
  `execute` and `write` in the policy ladder: the scanner counts `savePreference` and
  `setCurrentApplicationId` as writes. Moves and completion use the Table API (`write`). Reads
  are `READ_ONLY`. The set name is passed to the script as data and is never built into an
  encoded query.
- `update_set_in_use` looks at other users' `sys_update_set` and `updateSetForScope<app>`
  preferences that the caller can read. A row hidden by ACLs is not detected.
- When `useUpdateSet` fails after the preferences may have changed, the error's `detail.previous`
  is the pair to pass to `restoreWorkingSet`.
- `completeUpdateSet` leaves your own preferences on the completed set. A closed set is not
  captured into, and the next session falls back to the application's Default. Call
  `restoreWorkingSet` straight after it.
- `completeUpdateSet` does not compare captures with the live records, or look for ATF schedule
  rows. The `update-sets` skill's `complete-update-set.js` adds those checks.
- Seen end to end on dev206299 (Australia patch 3) on 2026-10-20 for GRC (`sn_compliance`, an
  installed Store application) and for Global.

## Live integration test

`test/integration/sn/updateset/WorkingSetLifecycle_IT.test.ts` runs the whole use case against
`SN_INSTANCE_ALIAS` (default `dev206299`) as part of `npm run test:integration`:

1. Create a GRC (`sn_compliance`) set and check that a duplicate name is refused.
2. Check that the layout change is refused while the set is not current, and again without the
   Store acknowledgement.
3. Add a field to the Policy form and put it back, then check that the set holds exactly one Form
   Layout capture with `replace_on_upgrade=false`.
4. Check that a move into a Global set is refused.
5. Complete the set only at the reviewed count.
6. Repeat the lifecycle in Global with an inactive Script Include, then restore the working set.

The test skips when the instance has no active `sn_compliance` application.

Each run leaves two Complete sets named `nex-it NSE-15 … (test only, do not promote)`, and the
Policy section stays customized. A set the test leaves In progress after a failure is set to Ignore.
