# Reading as another user

```typescript
const visible = await new UserImpersonation(instance).withImpersonation("abel.tuter", async as =>
    (await new TableAPIRequest(as).get("incident", { sysparm_query: query })).bodyObject);
```

`withImpersonation` does what Impersonate User does in the UI, on sessions of its own. The caller's own session is never
switched. It needs the `admin` or `impersonator` role, and a policy that allows `write`, because it changes who a session is. The
instance logs the impersonation.

- **Read-only.** Every request that could change something, or run a script, is refused with a policy refusal before it is
  sent, whatever policy is installed. A change made as another user would be recorded as theirs, and there is no option for it.
- The switch is proven by reading the session again; the instance answers with success also when it refused.
- Every session is ended before the function returns, also when the work fails: back to the own user, logged out, and
  checked. The instance object can then no longer be used. `not_ended` means that this could not be proven.
- An impersonated session is not renewed when it expires, because the new one would be the own user again.
- `ImpersonationError` has a `code`; its messages hold the user and the HTTP status, never an answer of the instance.
