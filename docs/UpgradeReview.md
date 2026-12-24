# Customizations and skipped upgrade changes

## What is customized

```typescript
const report = await new CustomizationInventory(instance).list({ kind: "modified", since: "30d" });
```

Every file whose version in use came from an update set, with who changed it, when and in which set. `modified` means that
an upgrade or application had installed the file; `created` means that it was made on this instance. `complete` says
whether every matching file was read, and `notes` what the list cannot show. `compareCustomizations` compares two reports.

## What upgrades skipped

An upgrade leaves a customized file alone and writes a finding that waits for a review.

```typescript
const upgrades = new SkippedUpdateReview(instance);
const { findings } = await upgrades.list();
const review = await upgrades.review(findings[0].sysId);   // review.revert: what going back would change
await upgrades.retain(review);                             // keep the customization
await upgrades.revert(review);                             // or go back to the installed version
```

- `list` and `review` only read. When a file cannot be reverted, `revert` is null and `problem` says why; many findings
  about properties and choices have no versions to go back to.
- `revert` uses `RecordVersionManager`: it is captured in the current update set, recorded for rollback, and read back.
  Then the finding is marked as reverted, as the platform's own action does. Only findings that were simply skipped can be
  reverted.
- Both decisions are refused when the finding changed or was reviewed since. `reverted_not_marked` means that the file was
  reverted, but its finding could not be marked.
