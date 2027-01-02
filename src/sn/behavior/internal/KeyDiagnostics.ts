import type { ReadCoverage } from '../../internal/ReadCoverage';
import type { ServiceNowInstance } from '../../ServiceNowInstance';
import { TableReader } from '../../table/internal/TableReader';
import { TableHierarchy } from '../../table/TableHierarchy';
import { identifier, stored, storedFlag, verifiedHierarchy } from '../../table/internal/DiagnosticScope';
import { suggestionTiers } from './FieldSuggestions';

type Gap = 'invalid-definition' | 'unknown-activity' | 'conflict' | 'missing-sentinel';
type Witness = { row: string; owner: string; active: boolean | 'unknown' };
type Decision = {
    field: string;
    membership: 'present' | 'absent-in-scope' | 'unknown';
    observations: Witness[];
    suggestions?: {
        names: string[];
        matched: number;
        bestCount: number;
        uniqueness: 'unique' | 'tied' | 'none' | 'unknown';
    };
};
interface KeyDiagnostic {
    scope: { table: string; visibility: 'caller'; tables: string[] };
    inventory?: ReadCoverage;
    gaps: Gap[];
    eligibleNames: number;
    decisions: Decision[];
    omitted: { unsafe: number; budget: number };
}

/** Membership is existential, not a claim about which definition supplies a setting.
 * An inactive child does not hide an active parent. Same-owner collisions are not resolved by row order. */
function resolve(tables: string[], scan: Awaited<ReturnType<TableReader['observeInventory']>>) {
    const definitions = new Map<string, Map<string, Witness>>();
    const conflicts = new Set<string>();
    const gaps = new Set<Gap>();
    for (const row of scan.rows) {
        const owner = stored(row, 'name');
        const field = stored(row, 'element');
        const ref = scan.ref(row);
        if (!ref || !tables.includes(owner) || !identifier(field)) {
            gaps.add('invalid-definition');
            continue;
        }
        const active = storedFlag(row, 'active');
        if (active === undefined) gaps.add('unknown-activity');
        if (!stored(row, 'internal_type')) gaps.add('invalid-definition');
        const owners = definitions.get(field) ?? new Map<string, Witness>();
        if (owners.has(owner)) {
            conflicts.add(field);
            gaps.add('conflict');
        }
        owners.set(owner, { row: ref, owner, active: active ?? 'unknown' });
        definitions.set(field, owners);
    }
    const eligible = new Set<string>();
    for (const [field, owners] of definitions) {
        if (!conflicts.has(field) && [...owners.values()].some(row => row.active === true)) eligible.add(field);
    }
    // Keep the legacy sanity check as a necessary, never sufficient, condition for negative claims.
    if (!eligible.has('sys_id')) gaps.add('missing-sentinel');
    const complete = scan.report.coverage === 'complete' && !gaps.size;
    const columns = [...eligible].sort();
    const decide = (field: string): Decision => {
        const owners = definitions.get(field);
        const observations = !owners || conflicts.has(field) ? [] : tables.filter(t => owners.has(t)).map(t => owners.get(t));
        if (eligible.has(field)) return { field, observations, membership: 'present' };
        const [contains, prefix] = suggestionTiers(field, columns);
        const bestCount = contains.length || prefix.length;
        return {
            field, observations, membership: complete ? 'absent-in-scope' : 'unknown',
            suggestions: {
                names: contains.concat(prefix).slice(0, 3), matched: contains.length + prefix.length, bestCount,
                // Uniqueness refers only to the best legacy tier, never the user's intent.
                uniqueness: !complete ? 'unknown' : bestCount === 0 ? 'none' : bestCount === 1 ? 'unique' : 'tied'
            }
        };
    };
    return { gaps: [...gaps].sort(), eligibleNames: eligible.size, decide };
}

/** Internal opt-in only. Call with Object.keys(payload); values never enter the diagnostic. */
export async function inspectKeys(instance: ServiceNowInstance, table: string, fields: readonly string[]): Promise<KeyDiagnostic> {
    if (!identifier(table)) throw new Error('Expected a table name.');
    const accepted = fields.filter((field, index) => Object.hasOwn(fields, index) && identifier(field));
    const names = [...new Set(accepted)];
    const result: KeyDiagnostic = {
        scope: { table, visibility: 'caller', tables: [] }, gaps: [], eligibleNames: 0, decisions: [],
        omitted: { unsafe: fields.length - accepted.length, budget: names.length }
    };
    if (!names.length) return result;
    const reader = new TableReader(instance);
    const { names: tables } = verifiedHierarchy(table, await new TableHierarchy(instance, reader).chain(table));
    const scan = await reader.observeInventory('sys_dictionary', `nameIN${tables.join(',')}^elementISNOTEMPTY`,
        ['name', 'element', 'internal_type', 'active']);
    const { gaps, eligibleNames, decide } = resolve(tables, scan);
    result.scope.tables = tables;
    result.inventory = scan.report;
    result.gaps = gaps;
    result.eligibleNames = eligibleNames;
    for (const field of names.slice(0, 32)) {
        result.decisions.push(decide(field));
        if (Buffer.byteLength(JSON.stringify(result)) > 16 * 1024) {
            result.decisions.pop();
            break;
        }
        result.omitted.budget--;
    }
    return result;
}
