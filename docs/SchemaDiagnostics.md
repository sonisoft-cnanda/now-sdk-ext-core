# SchemaDiagnostics v1

This opt-in manager keeps legacy methods, serializers and write schemas unchanged. It calls the two existing diagnostic readers, not a legacy read followed by a second diagnostic pass.

```ts
import { SchemaDiagnostics } from '@sonisoft/now-sdk-ext-core';
const schema = new SchemaDiagnostics(instance);
const column = await schema.explainColumn('incident', 'assignment_group');
if (column.result.selected.basis === 'derived') {
    const winner = column.result.selected.from;
    const owner = column.evidence.definitions.find(d => d.row === winner)?.table;
}
const keys = await schema.inspectKeys('incident', Object.keys(payload));
const unresolved = keys.result.omitted.unsafe + keys.result.omitted.budget > 0 ||
    keys.result.decisions.some(d => d.membership === 'unknown');
const missing = keys.result.decisions.filter(d => d.membership === 'absent-in-scope');
```

## Interpretation and disclosure

Keep `result` and `evidence` together. Facts are in the result; witnesses and source limitations are in evidence. Check version, kind, requested scope, expected names, joins, counts and references before using transported data. The internal output consistency check is not a decoder for arbitrary JSON. Unsupported or damaged evidence cannot establish a fact. Handles attest comparisons within one answer, not raw IDs, persistent identities or independently replayable proof.

- `h`: caller-visible hierarchy, requested table first, verified stored parent IDs through an explicit empty root. `tN` denotes the Nth table. `d`: dictionary for those owners, filtered to the requested field for column reads, or all nonempty elements for key reads. `o`: overrides for that field. No labels, choices or record reads. An unavailable override is not an empty override set. Mandatory read failures, policy refusals and authentication failures reject.
- For fields, `drN` and `orN` identify definition and override witnesses. `includeInactive: false` describes eligibility, not a server filter: excluded shadows can be shown. Origin and nearest use distinct derived rules. Setting values are observations on the selected or winning override row. Missing alternate switch spellings can make a source partial without invalidating a setting. `reference: {basis:'observed', value:null, ...}` is an explicit empty cell; a table named `empty` remains a string. Defaults disclose only configured, empty or cleared, never contents.
- For keys, `rN` identifies a dictionary witness. Presence needs an active witness, absence requires a reconciled scan, explicit activity, active sentinel and no competing gaps. Candidate uniqueness refers to the best tier (substring before three-character prefix) across distinct eligible names, not intent. Only three suggestions are displayed. No value, authorization, visibility, save or exact inventory claims.
- Only schema names, local handles, enumerated states, counts and projected source metadata are disclosed. Supply names, not values disguised as names. Syntax checks cannot determine whether a valid name contains confidential business information. Sensitive-looking names and ID-shaped strings are withheld conservatively. Invalid target names reject before a read. Unsafe submitted keys count as omissions, duplicate safe keys collapse in first-seen order. Sensitive reference targets become unknown; sensitive suggestions suppress their group. No unredacted debug copy. Source errors are not serialized.
- `full` delivery does not imply `complete` coverage. The 16 KiB UTF-8 cap applies to compact JSON of **evidence**, not the whole SDK response. Field reduction retains referenced rows; keys retain at most 32 whole decisions, with corresponding result entries. Inspect omissions even if no findings remain. No automatic follow-ups. The key scan stops at 40 windows or 20,000 rows; a complete chain and consistent counts do not provide snapshot isolation or ACL omniscience.

## Compatibility

Inactive definitions no longer mask inherited active fields. Existing payload preflight now flags inactive-only names as unknown.

## Query counts

`recordWindowCoverage(page)` compares one request with its own total. `RecordPages.read` accepts `includeTraversal: true` to report affected windows, not unique missing records: cursor windows can overlap. A signed difference from the initial count can reflect data changes; it is not a permission verdict.
