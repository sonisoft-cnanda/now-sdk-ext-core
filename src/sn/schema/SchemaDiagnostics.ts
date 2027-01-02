import type { ServiceNowInstance } from '../ServiceNowInstance';
import { inspectKeys } from '../behavior/internal/KeyDiagnostics';
import { explainField } from '../table/internal/FieldProvenance';
import { disclose, projectColumn, projectKeys } from './internal/ProjectDiagnostics';
import type { ColumnDiagnostic, KeysDiagnostic } from './SchemaEvidence';

/** Opt-in, read-only diagnostics. Not a write preflight or a guarantee of access. */
export class SchemaDiagnostics {
    public constructor(private readonly _instance: ServiceNowInstance) {}

    /** Active-only definition, origin and setting sources. Does not return default contents. */
    public async explainColumn(table: string, field: string): Promise<ColumnDiagnostic> {
        if (!disclose(table) || !disclose(field)) throw new Error('Unsupported schema identifier.');
        return projectColumn(await explainField(this._instance, table, field), table, field);
    }

    /** Pass Object.keys(payload), never the payload itself. Check omitted counts before interpreting results. */
    public async inspectKeys(table: string, keys: readonly string[]): Promise<KeysDiagnostic> {
        if (!disclose(table) || !Array.isArray(keys)) throw new Error('Expected a table and a list of names.');
        const accepted: string[] = [];
        for (const index of Object.keys(keys)) {
            if (!/^(0|[1-9]\d*)$/.test(index) || Number(index) >= keys.length) continue;
            const descriptor = Object.getOwnPropertyDescriptor(keys, index);
            const name: unknown = descriptor?.value;
            if (disclose(name)) accepted.push(name);
        }
        const skipped = keys.length - accepted.length;
        return projectKeys(await inspectKeys(this._instance, table, accepted), table, accepted, skipped);
    }
}
