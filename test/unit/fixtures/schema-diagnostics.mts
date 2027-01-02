// Strict downstream consumer: only the built SDK barrel is available to callers.
import {
    SchemaDiagnostics, type ServiceNowInstance, type ColumnDiagnostic, type KeysDiagnostic, type SchemaEvidence
} from '../../../dist/index.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

type Explain = Assert<Equal<SchemaDiagnostics['explainColumn'], (table: string, field: string) => Promise<ColumnDiagnostic>>>;
type Inspect = Assert<Equal<SchemaDiagnostics['inspectKeys'], (table: string, keys: readonly string[]) => Promise<KeysDiagnostic>>>;
type Version = Assert<Equal<SchemaEvidence['version'], 1>>;
type Kind = Assert<Equal<SchemaEvidence['kind'], 'field' | 'keys'>>;
type Delivery = Assert<Equal<SchemaEvidence['delivery']['state'], 'full' | 'reduced'>>;
type Membership = Assert<Equal<KeysDiagnostic['result']['decisions'][number]['membership'], 'present' | 'unknown' | 'absent-in-scope'>>;

function sources(evidence: SchemaEvidence): readonly unknown[] {
    if (evidence.kind === 'field') {
        evidence satisfies { kind: 'field' };
    } else {
        evidence satisfies { kind: 'keys' };
    }
    return evidence.sources;
}

async function diagnose(instance: ServiceNowInstance, table: string, field: string, keys: readonly string[]) {
    const diagnostics = new SchemaDiagnostics(instance);
    const column = await diagnostics.explainColumn(table, field);
    const { selected, settings: { mandatory } } = column.result;
    if (selected.basis === 'derived') {
        selected satisfies { from: string; rule: 'nearest-active' };
    } else {
        selected satisfies { basis: 'unknown'; reason: string };
    }
    if (mandatory.basis === 'observed') {
        mandatory satisfies { from: string; value: boolean };
    } else {
        mandatory satisfies { basis: 'unknown'; reason: string };
    }

    const inspected = await diagnostics.inspectKeys(table, keys);
    const decisions: readonly { field: string; membership: 'present' | 'unknown' | 'absent-in-scope' }[] = inspected.result.decisions;
    return { decisions, fieldSources: sources(column.evidence), keySources: sources(inspected.evidence) };
}
