# Why can a user see this, or not?

```typescript
const report = await new AccessAnalyzer(instance).checkAccess({ user: "abel.tuter", table: "incident", record: sysId, withRole: "itil" });
// report.operations[0]: { operation: "read", decision: "refused", blocks: [{ path: "record/incident/read", reason: "no_rule_allows", acls: [{ roles: ["itil"], ... }] }] }
// report.readAsUser:    { result: "not_returned" }
```

The instance's own Access Analyzer evaluates every access control for the user. Then the record is really read as the
user, on an impersonated read-only session. Needs `execute` and the admin role, and the Access Analyzer application.

| `decision` | Means |
| --- | --- |
| `allowed`, `refused` | Evaluated for this record |
| `depends_on_record` | The roles do not rule it out. Without a record, conditions and scripts were not evaluated |
| `not_evaluated` | The instance looked at no rule, as it does for administrators. Nothing is concluded |

- `blocks` says what has to change, path by path: `no_rule_allows` needs one of the rules to pass, `deny_unless` needs all.
  A table rule and a field rule are separate hurdles.
- **Before-query business rules** hide rows and never refuse. When the controls allow reading a record and it still does
  not come back, `notes` names the rules that ran.
- `withRole` evaluates a role by itself, not as if the user had it in addition.
- The real read needs `write`, because it switches a session to another user, although it changes no record. When it is not
  possible, `readAsUser.reason` says why and the rest of the report stands.
- `save` keeps the analysis in the Access Analyzer history and needs `write`. `listAnalyses` and `getAnalysis` read them.
- An `AccessAnalyzerError` has a `reason`. Without the application the answer is `analyzer_unavailable`, never a guess.
