# Knowledge article lifecycle

`KnowledgeManager` changes an article's state the way the buttons on its form do: it asks the platform's own check,
then calls the platform's own method. The knowledge base's publish and retire flows, approvals and versioning
therefore apply. It never writes `workflow_state` itself.

```typescript
const knowledge = new KnowledgeManager(instance);

const preview = await knowledge.previewLifecycle("publish", "KB0010023");
// { allowed: true, process: { type: "flow", name: "Knowledge - Approval Publish" }, refusal: null, ... }

const result = await knowledge.runLifecycle("publish", "KB0010023");
// { status: "in_review", ok: true, after: { state: "review", ... }, ... }
```

| Action | From | Ends as |
| --- | --- | --- |
| `publish` | draft | `published`, `in_review` or `scheduled`, as the base's publish flow decides |
| `retire` | published (draft only without versioning) | `retired` or `pending_retirement`; `options.replacement` names a replacement article |
| `republish` | retired | `published`, with no flow or approval |
| `recall` | review, scheduled publish | `draft`; pending approvals are cancelled |
| `checkout` | published | `checked_out`: a new draft version in `newVersion`; the published one is untouched |

- Pass a sys_id for one exact version, or a number for the article's latest version.
- An action that is not possible returns `status: "refused"` with a `refusal` (`code` and `message`); nothing ran.
- `status` comes from the article read back afterwards. `unchanged` means the method ran and the state is the same;
  `other_state` that a custom flow moved it somewhere the action does not define.
- When the script gives no readable answer the call throws and the outcome is unknown: read the article first.
- `runLifecycle` and `publishArticle` need `execute` and `write`. A preview changes nothing but still runs a script,
  so it needs `execute`.

## Changed behaviour

- `publishArticle` used to write `workflow_state=published`, which published articles without their approval. It now
  runs `publish` as above, **needs `execute`**, and returns an article in state `review` when approval is required.
  It throws when publishing is refused, fails or changes nothing.
- `createArticle` only creates drafts, and `updateArticle` refuses a different `workflow_state`, including through
  `additionalFields`.
