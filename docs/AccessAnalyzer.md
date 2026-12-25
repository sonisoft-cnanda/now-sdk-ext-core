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

## Which rules guard a field

```typescript
const { operations } = await new FieldAccessRules(instance).forField("incident", "state");
```

Every access control rule on the table, its parents and the wildcards, nearest name first, and whether the platform uses
it. Only the nearest name that has an active rule counts, for the table and for the field separately, and both have to be
passed. `unclear` means that nearer rules cover only some records, or that rules exist that you may not read. This is
configuration; for an answer about a user use `checkAccess`.

## Roles and sign-in

```typescript
const roles = new RoleInspector(instance);
await roles.rolesOf("abel.tuter", "itil");   // every way: { group: "Service Desk", roles: ["itil"] }
await roles.holdersOf("itil");               // who has it, directly or not
await roles.signInState("abel.tuter");       // locked out, inactive, web services only, ...
```

`rolesOf` needs the `user_admin` or `admin` role. `holdersOf` says whether a role was given directly or inherited, but not
through what: the instance does not record it there, and `rolesOf` does. `signInState` says what the account itself
prevents; it knows nothing about passwords, single sign-on or network rules. All of these only read.

## Catalog and knowledge

```typescript
const check = new VisibilityCheck(instance);
await check.catalogItem("Laptop", "abel.tuter");               // visible, and every user criterion with whether it is met
await check.knowledge({ article: "KB0010004" }, "abel.tuter"); // access: contribute, read or none
```

The platform's own checks give the answer; the criteria explain it, and `notes` says when something else decides. Not
available for and Cannot read go before everything else. Changes nothing; needs `execute` and the admin role.

## Why is this field read-only, mandatory or hidden?

```typescript
const result = await new FieldBehavior(instance).explain("incident", sysId, "hold_reason");
// result.mandatory: { onForm: "yes", onServer: "no" }; result.effects says through what
```

The dictionary, its overrides, data policies and UI policies, in the order they take effect, each condition tested on the
record. A condition that runs a script or is about a change is not guessed: the answer is then `unknown`. Client scripts
that name the field are listed, not run. Access controls are a separate question, for `checkAccess`.

`checkFields(table, values)` finds names that are no field of the table. The platform ignores those without an error, so a
write seems to succeed. It also finds conditions written as display text, which would be stored and match nothing.

## Granting and revoking roles

```typescript
const grants = new RoleGrants(instance);
const plan = await grants.plan({ action: "grant", role: "itil", kind: "group", recipients: ["Service Desk"] });
// plan.changes, plan.skipped, plan.reaches: how many active users it affects, also through child groups
const { changed, failed } = await grants.apply(plan);
```

`kind` is `user`, `group`, or `role` to put a role into another one. `apply` refuses a plan that no longer holds, and
reads every change back, because the instance answers with success also when it did nothing. Only roles given directly
are revoked; `inherited_only` means it comes through a group or another role. A role in a role is recorded in an update
set (`target`); users and groups are data and are not. `unlockUser` unlocks a user and leaves a forced password change.
Needs `write`, and the user_admin or admin role.
