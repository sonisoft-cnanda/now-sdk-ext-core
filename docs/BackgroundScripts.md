# Background scripts: rollback, cancelling and fix scripts

`BackgroundScriptExecutor.executeScript(script, scope, instance, options)` runs a script on Scripts - Background.
Without options the request is what it has always been.

```typescript
const executor = new BackgroundScriptExecutor(instance, "global");
const result = await executor.executeScript(script, "global", instance, { recordForRollback: true, timeoutMs: 60_000 });
```

| Option | Effect |
| --- | --- |
| `recordForRollback` | Records a rollback context, so the run can be undone |
| `quotaManagedTransaction` | Runs under the managed transaction quota |
| `sandbox`, `scriptlet` | The form's checkboxes of the same name; a sandbox run evaluates one expression and cannot write |
| `timeoutMs`, `signal` | Stop waiting, and cancel the script on the instance |
| `cancelWaitMs` | After a cancel, how long to wait for proof that the script ended (default 15000) |

`result.output` is the output as plain text, one entry per line. (`consoleResult` and `scriptResults` hold the page's own
text: a whole run joined by `<BR/>`, with HTML entities.) The result also has `executionHistoryId` (the `sys_script_execution_history` row), `rollbackRequested`,
`platformError` (the platform's own error line when the script failed or did not compile; **it does not throw**) and
`cancelledByPlatform`.

## When a script is stopped

Before, a caller that gave up left the script running on the instance, and running it again could apply the same
work twice. With `timeoutMs` or `signal` it is cancelled, and `ScriptStoppedError` (`code: "NEX_SCRIPT_STOPPED"`)
says in `cancel.status` what is known:

| Status | Meaning |
| --- | --- |
| `cancelled` | The instance ended it. What it wrote before that stays |
| `finished` | It completed before the cancel took effect; its output is in `result` |
| `not_confirmed`, `failed` | It may still be running. Do not run it again yet; find it with `ClusterTransactionManager` |

`executeScriptAuto` never falls back to a scheduled job after a stop, or when a rollback context or the sandbox was
asked for. `OwnTransactionCanceller` is the cancel on its own: it stops only the request running in this client's
session, and needs no permission. It ends whatever that session is running: when several requests run at once through
one `ServiceNowInstance` alias, a timeout can also cancel another of them.

## Undoing a run

```typescript
const rollback = new ScriptRollbackManager(instance);
const plan = await rollback.previewRollback(result.executionHistoryId);
// { operations: [{ table: "incident", operation: "update", count: 3 }], total: 3, executedBy, started, script, ... }
await rollback.runRollback(plan);
```

`previewRollback` only reads. It refuses a run that was not recorded, wrote nothing or was already rolled back.
`runRollback` needs the admin role and `write` (not `execute`), refuses when the recorded operations differ from the
plan, and starts the platform's own rollback worker once. It succeeds only when the worker finished **and** the
rollback context reads `rolled_back`. Deleted records come back with their sys_id. Records that anything else has
changed since are left as they are.

After the worker was started every failure is a `RollbackOutcomeUnknownError` (`code:
"NEX_ROLLBACK_OUTCOME_UNKNOWN"`): the rollback may have been applied. Check the record it names; do not start it again.

## Stored fix scripts

`FixScriptRunner.plan(nameOrSysId)` reads a `sys_script_fix` record; `run(plan)` runs it unchanged in its own scope,
with its own "Record for rollback" setting and a timeout of 240 seconds. It does not use the platform's Run Fix Script
worker, so there is no fix script log. A fix that needs longer than about four minutes belongs there.
