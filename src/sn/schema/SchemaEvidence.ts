/** Version 1 describes reads in the caller's scope, not permissions or write success. */
type Gap = 'count-unknown' | 'count-changed' | 'count-invalid' | 'unreturned' | 'limit' | 'identity-missing' |
    'duplicate' | 'out-of-order' | 'window-invalid' | 'field-unavailable';
type Source = { id: 'h'; relation: 'sys_db_object'; coverage: 'complete' | 'not-requested'; seen: number } |
    ({ id: 'd'; relation: 'sys_dictionary' } | { id: 'o'; relation: 'sys_dictionary_override' }) & (
        { coverage: 'not-requested' | 'unavailable' } |
        { coverage: 'complete' | 'partial'; pages: number; seen: number; total?: number; gaps: Gap[];
            stop: 'count' | 'short-page' | 'limit' | 'inconsistent'; unavailableFields: string[] });
type Delivery = { state: 'full' } | { state: 'reduced'; omitted: { section: 'decisions' | 'context' | 'reference' | 'suggestions';
    reason: 'budget' | 'redaction'; count: number }[] };
type Scope = { table: string; visibility: 'caller' };
type Envelope = { version: 1; sources: Source[]; delivery: Delivery };
type Flag = boolean | 'unknown';
type Unknown = { basis: 'unknown'; reason: 'partial-inventory' | 'invalid-scope' | 'activity-unknown' | 'ambiguous' |
    'no-active-definition' | 'override-unavailable' | 'flag-unknown' | 'missing' | 'null' | 'invalid' | 'empty' | 'redacted' };
type Setting<T> = Unknown | { basis: 'observed'; from: string; value: T };
type Winner<R> = Unknown | { basis: 'derived'; from: string; rule: R; dependsOn: ['h', 'd'] };

export interface ColumnDiagnostic {
    result: {
        origin: Winner<'furthest-active'>;
        selected: Winner<'nearest-active'>;
        settings: { mandatory: Setting<boolean>; readOnly: Setting<boolean>; default: Setting<'configured' | 'cleared' | 'empty'>;
            reference: Setting<string | null> };
    };
    evidence: Envelope & {
        kind: 'field'; scope: Scope & { field: string; includeInactive: false };
        hierarchy: { names: string[]; root: string; edges: { child: string; parent: string; parentRef: string; rowRef: string }[] };
        definitions: { row: string; table: string; active: Flag }[];
        overrides: { row: string; table: string; mandatory: Flag; readOnly: Flag; default: Flag }[];
    };
}

type Membership = { field: string } & ({ membership: 'present'; basis: 'observed'; from: string } |
    { membership: 'absent-in-scope'; basis: 'derived'; rule: 'no-eligible-name' } |
    { membership: 'unknown'; basis: 'unknown'; reason: 'unverified-inventory' });
export interface KeysDiagnostic {
    /** Only delivered checks appear here. Never infer a pass from omitted keys. */
    result: { decisions: Membership[]; omitted: { unsafe: number; budget: number } };
    evidence: Envelope & {
        kind: 'keys'; scope: Scope & { tables: string[] }; eligibleNames: number;
        gaps: ('invalid-definition' | 'unknown-activity' | 'conflict' | 'missing-sentinel')[];
        decisions: { field: string; dependsOn: ['h', 'd']; observations: { row: string; owner: string; active: Flag }[];
            suggestions?: { names: string[]; matched: number; bestCount: number; uniqueness: 'unique' | 'tied' | 'none' | 'unknown' } }[];
    };
}

export type SchemaEvidence = ColumnDiagnostic['evidence'] | KeysDiagnostic['evidence'];
