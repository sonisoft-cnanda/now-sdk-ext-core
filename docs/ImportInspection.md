# Inspect imports without loading or reprocessing

Use `ImportSetManager` with an existing authenticated instance. These operations issue read-only metadata or history requests. They do not create a staging table, send payload values, execute scripts, load rows or start transforms.

```ts
const imports = new ImportSetManager(instance);
const check = await imports.checkRows('u_people', [{ 'Employee ID': '42', u_start: '03/04/2026' }]);
const config = await imports.listMaps('u_people');
const history = await imports.listRuns('ISET0000012', { limit: 5, errorLimit: 10 });
const status = await imports.readImportSet('ISET0000012', 50);
```

- `readImportSet` takes an exact import set number or sys_id and a row limit (default 50, range 1–100). `hasMore` indicates additional visible rows. Only status and reference fields are returned, not staging payloads. A target reference alone does not verify the target's contents.
- `checkRows` checks a nonempty batch (default maximum 500) for plain records with string keys and scalar values: string, finite number, boolean or null. It validates all rows before the first request, then resolves the union of headers using `checkStagingTable`. Different headers resolving to the same field are refused, including aliases across rows. The internal snapshot preserves row order and omitted fields, maps explicit null to an empty string, and converts finite numbers and booleans to strings. Keep identifiers with leading zeroes as strings. Neither prepared values nor an authorization token are returned. Success does not establish write permission, target validity, or a successful transform.
- `listMaps` tries source table before exact map name for table-like selectors, or accepts a map sys_id. Inspect field `date_format`, `coalesce`, `use_source_script` and ordered script metadata. Inactive maps are included. Leave `includeScripts` off unless reviewing sensitive code is explicitly intended. Configuration today does not prove which code or date convention a previous run applied.
- `listRuns` accepts an import set number, exact data source name or raw sys_id. A matching import set takes precedence. Use a sys_id for ambiguous names. `limit` is 1–100 and `errorLimit` is 0–100 (both default to 10). Counts and timestamps are raw Table API strings. `hasMore` applies separately to runs and errors. An unexpectedly short page or unverifiable run-to-source relationship fails rather than reporting a complete history.
- Error rows belong to the **newest returned run's import set**. Match each row's `import_set_run` to the run sys_id before attributing it. A hidden or missing detail is null, not a successful row. `errorRows: null` means no returned run or error inspection disabled. Error messages may contain customer data even after known secret patterns are redacted. Do not log or publish them. `source: null` is possible when inspecting an import set without a visible source. Only source id, name, type and format are requested.

These contracts are covered by mocked Table API tests. Validate field availability, permissions and reference semantics separately before relying on them for a particular instance.
