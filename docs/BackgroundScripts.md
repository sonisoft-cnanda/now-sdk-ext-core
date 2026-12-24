# Background scripts: rollback recording and cancelling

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

The result also has `executionHistoryId` (the `sys_script_execution_history` row), `rollbackRequested`,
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
session, and needs no permission.
