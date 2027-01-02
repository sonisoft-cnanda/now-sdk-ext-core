import { isSecretKey, redactValue } from '../../../util/redact';
import type { inspectKeys } from '../../behavior/internal/KeyDiagnostics';
import type { ReadCoverage } from '../../internal/ReadCoverage';
import { identifier } from '../../table/internal/DiagnosticScope';
import type { explainField } from '../../table/internal/FieldProvenance';
import type { ColumnDiagnostic, KeysDiagnostic, SchemaEvidence } from '../SchemaEvidence';

type FieldReport = Awaited<ReturnType<typeof explainField>>;
type KeysReport = Awaited<ReturnType<typeof inspectKeys>>;
type Omission = Extract<SchemaEvidence['delivery'], { state: 'reduced' }>['omitted'][number];
const tooLarge = (evidence: SchemaEvidence) => Buffer.byteLength(JSON.stringify(evidence)) > 16384;
const delivery = (omitted: Omission[]): SchemaEvidence['delivery'] => omitted.length ? { state: 'reduced', omitted } : { state: 'full' };

export function disclose(name: unknown): name is string {
    return identifier(name) && !isSecretKey(name) && !/[a-f0-9]{32}/i.test(name);
}

function requireFact(valid: boolean): asserts valid {
    if (!valid) throw new Error('Inconsistent schema evidence.');
}

function inventory(scan: ReadCoverage) {
    const { coverage, seen, total, pages, gaps, stop, unavailableFields } = scan;
    return { coverage, seen, ...(total === undefined ? {} : { total }), pages, gaps, stop, unavailableFields };
}

/** Validate the delivered graph, not just the raw reader result. This is not a parser for external data. */
export function checkProjection(report: ColumnDiagnostic | KeysDiagnostic, table: string, expected: string | readonly string[]): void {
    const e = report.evidence;
    requireFact(e.version === 1 && e.scope.table === table && disclose(table) && e.scope.visibility === 'caller' && !tooLarge(e));
    requireFact(e.kind === (typeof expected === 'string' ? 'field' : 'keys'));
    const names = e.kind === 'field' ? e.hierarchy.names : e.scope.tables;
    const reduced = e.delivery.state === 'reduced';
    if (e.delivery.state === 'reduced') requireFact(e.delivery.omitted.length > 0 && e.delivery.omitted.every(o => Number.isSafeInteger(o.count) && o.count > 0));
    requireFact(names.every(disclose) && new Set(names).size === names.length && (!names.length || names[0] === table));
    requireFact(e.sources.map(s => s.id).join() === (e.kind === 'field' ? 'h,d,o' : 'h,d'));
    for (const source of e.sources) {
        if (source.id === 'h') {
            requireFact(source.seen === names.length && source.coverage === (names.length ? 'complete' : 'not-requested'));
        } else if ('seen' in source) {
            requireFact(Number.isSafeInteger(source.seen) && source.seen >= 0 && (source.total === undefined ||
                (Number.isSafeInteger(source.total) && source.total >= source.seen)));
            if (source.coverage === 'complete') requireFact(source.total === source.seen && !source.gaps.length && source.stop === 'count');
        }
    }
    const dictionary = e.sources[1];
    requireFact(dictionary.id === 'd');
    if (e.kind === 'field') {
        requireFact(typeof expected === 'string' && e.scope.field === expected && disclose(expected) && 'selected' in report.result);
        requireFact(names.length > 0 && e.hierarchy.root === names.at(-1) && e.hierarchy.edges.length === names.length - 1);
        e.hierarchy.edges.forEach((edge, i) => requireFact(edge.child === names[i] && edge.parent === names[i + 1] &&
            edge.parentRef === `t${i + 2}` && edge.rowRef === edge.parentRef));
        const { selected, origin, settings } = report.result;
        const definitions = new Map(e.definitions.map(row => [row.row, row]));
        const overrides = new Map(e.overrides.map(row => [row.row, row]));
        requireFact(definitions.size === e.definitions.length && overrides.size === e.overrides.length);
        const override = e.sources[2];
        requireFact('seen' in dictionary && definitions.size <= dictionary.seen && overrides.size <= ('seen' in override ? override.seen : 0));
        for (const row of definitions.values()) requireFact(names.includes(row.table) && /^dr[1-9]\d*$/.test(row.row));
        for (const row of overrides.values()) requireFact(names.includes(row.table) && /^or[1-9]\d*$/.test(row.row));
        for (const winner of [origin, selected]) {
            if (winner.basis === 'derived') requireFact(definitions.get(winner.from)?.active === true &&
                winner.dependsOn.join() === 'h,d' && dictionary.stop === 'count' && dictionary.total === dictionary.seen);
        }
        requireFact(selected.basis !== 'derived' || selected.rule === 'nearest-active');
        requireFact(origin.basis !== 'derived' || origin.rule === 'furthest-active');
        for (const key of ['mandatory', 'readOnly', 'default', 'reference'] as const) {
            const fact = settings[key];
            if (fact.basis !== 'observed') continue;
            requireFact(selected.basis === 'derived' && (fact.from === selected.from ||
                (key !== 'reference' && overrides.get(fact.from)?.[key] === true)));
            if (key === 'reference') requireFact(fact.value === null || disclose(fact.value));
        }
    } else {
        requireFact(typeof expected !== 'string' && 'decisions' in report.result && e.decisions.length <= 32);
        const { decisions, omitted } = report.result;
        requireFact(reduced || (!omitted.unsafe && !omitted.budget));
        const requested = [...new Set(expected)];
        requireFact(decisions.length === e.decisions.length && decisions.length + omitted.budget === requested.length);
        const refs = new Set<string>();
        for (const [i, decision] of decisions.entries()) {
            const d = e.decisions[i];
            requireFact(d.field === decision.field && d.field === requested[i] && disclose(d.field) && d.dependsOn.join() === 'h,d');
            for (const row of d.observations) {
                requireFact(names.includes(row.owner) && /^r[1-9]\d*$/.test(row.row) && !refs.has(row.row));
                refs.add(row.row);
            }
            if (decision.membership === 'present') requireFact(d.observations.some(row => row.row === decision.from && row.active === true));
            if (decision.membership === 'absent-in-scope') requireFact(dictionary.coverage === 'complete' && !e.gaps.length &&
                d.observations.every(row => row.active === false));
            if (d.suggestions) requireFact(d.suggestions.names.every(disclose) && d.suggestions.bestCount <= d.suggestions.matched &&
                (decision.membership === 'absent-in-scope' || d.suggestions.uniqueness === 'unknown'));
        }
        requireFact('seen' in dictionary ? refs.size <= dictionary.seen && e.eligibleNames <= dictionary.seen : !requested.length);
    }
}

function finish<T extends ColumnDiagnostic | KeysDiagnostic>(report: T, table: string, expected: string | readonly string[]): T {
    // A sanitization change must not turn a removed field into a valid-looking fact.
    const clean = redactValue(report);
    requireFact(JSON.stringify(clean) === JSON.stringify(report));
    checkProjection(report, table, expected);
    return report;
}

function setting<T>(fact: FieldReport['settings']['default'], accepts: (v: unknown) => v is T) {
    if (fact.basis === 'unknown') return { basis: fact.basis, reason: fact.reason } as const;
    const { from, value } = fact;
    requireFact(accepts(value));
    return { basis: fact.basis, from, value } as const;
}

export function projectColumn(raw: FieldReport, table: string, field: string): ColumnDiagnostic {
    const { hierarchy, sources, settings, selected, origin } = raw;
    const bool = (v: unknown): v is boolean => typeof v === 'boolean';
    const omitted: Omission[] = [];
    const hide = settings.reference.basis === 'observed' && settings.reference.value !== null && !disclose(settings.reference.value);
    if (hide) omitted.push({ section: 'reference', reason: 'redaction', count: 1 });
    const result: ColumnDiagnostic['result'] = {
        origin: 'reason' in origin ? { basis: 'unknown', reason: origin.reason } :
            { basis: 'derived', from: origin.from, rule: 'furthest-active', dependsOn: ['h', 'd'] },
        selected: 'reason' in selected ? { basis: 'unknown', reason: selected.reason } :
            { basis: 'derived', from: selected.from, rule: 'nearest-active', dependsOn: ['h', 'd'] },
        settings: {
            mandatory: setting(settings.mandatory, bool), readOnly: setting(settings.readOnly, bool),
            default: setting(settings.default, (v): v is 'configured' | 'cleared' | 'empty' => v === 'configured' || v === 'cleared' || v === 'empty'),
            reference: hide ? { basis: 'unknown', reason: 'redacted' } : setting(settings.reference, (v): v is string | null => v === null || disclose(v))
        }
    };
    const evidence: ColumnDiagnostic['evidence'] = {
        version: 1, kind: 'field', scope: { table: raw.scope.table, field: raw.scope.field, visibility: 'caller', includeInactive: false },
        sources: [{ id: 'h', relation: 'sys_db_object', seen: hierarchy.names.length, coverage: 'complete' },
            { id: 'd', relation: 'sys_dictionary', ...inventory(sources.dictionary) },
            { id: 'o', relation: 'sys_dictionary_override', ...('seen' in sources.overrides ? inventory(sources.overrides) : { coverage: 'unavailable' as const }) }],
        hierarchy: { names: hierarchy.names, root: hierarchy.root, edges: hierarchy.edges.map(({ child, parent, parentRef, rowRef }) => ({ child, parent, parentRef, rowRef })) },
        definitions: raw.definitions.map(({ row, table, active }) => ({ row, table, active })),
        overrides: raw.overrides.map(({ row, table, mandatory, readOnly, default: value }) => ({ row, table, mandatory, readOnly, default: value })),
        delivery: delivery(omitted)
    };
    if (tooLarge(evidence)) {
        const keep = new Set([result.origin, result.selected, ...Object.values(result.settings)].flatMap(f => 'from' in f ? [f.from] : []));
        const count = evidence.definitions.length + evidence.overrides.length;
        evidence.definitions = evidence.definitions.filter(d => keep.has(d.row));
        evidence.overrides = evidence.overrides.filter(o => keep.has(o.row));
        omitted.push({ section: 'context', reason: 'budget', count: count - evidence.definitions.length - evidence.overrides.length });
        evidence.delivery = delivery(omitted);
    }
    return finish({ result, evidence }, table, field);
}

export function projectKeys(raw: KeysReport, table: string, accepted: readonly string[], unsafe: number): KeysDiagnostic {
    const { inventory: scan, scope, gaps, eligibleNames } = raw;
    const result: KeysDiagnostic['result'] = { decisions: [], omitted: { unsafe, budget: raw.omitted.budget } };
    const evidence: KeysDiagnostic['evidence'] = {
        version: 1, kind: 'keys', scope: { table: scope.table, tables: scope.tables, visibility: 'caller' },
        sources: [{ id: 'h', relation: 'sys_db_object', seen: scope.tables.length, coverage: scan ? 'complete' : 'not-requested' },
            { id: 'd', relation: 'sys_dictionary', ...(scan ? inventory(scan) : { coverage: 'not-requested' as const }) }],
        gaps, eligibleNames, decisions: [], delivery: { state: 'full' }
    };
    const redacted: boolean[] = [];
    for (const { field, membership, observations, suggestions } of raw.decisions) {
        if (membership === 'present') {
            const witness = observations.find(row => row.active === true);
            requireFact(!!witness);
            result.decisions.push({ field, membership, basis: 'observed', from: witness.row });
        } else if (membership === 'absent-in-scope') result.decisions.push({ field, membership, basis: 'derived', rule: 'no-eligible-name' });
        else result.decisions.push({ field, membership, basis: 'unknown', reason: 'unverified-inventory' });
        const item: KeysDiagnostic['evidence']['decisions'][number] = { field, dependsOn: ['h', 'd'],
            observations: observations.map(({ row, owner, active }) => ({ row, owner, active })) };
        const hide = !!suggestions && !suggestions.names.every(disclose);
        if (suggestions && !hide) {
            const { names, matched, bestCount, uniqueness } = suggestions;
            item.suggestions = { names, matched, bestCount, uniqueness };
        }
        redacted.push(hide);
        evidence.decisions.push(item);
    }
    // Recompute delivery including its own metadata after dropping each dependent group.
    for (;;) {
        const omitted: Omission[] = [];
        if (unsafe) omitted.push({ section: 'decisions', reason: 'redaction', count: unsafe });
        if (result.omitted.budget) omitted.push({ section: 'decisions', reason: 'budget', count: result.omitted.budget });
        const count = redacted.filter(Boolean).length;
        if (count) omitted.push({ section: 'suggestions', reason: 'redaction', count });
        evidence.delivery = delivery(omitted);
        if (!tooLarge(evidence)) break;
        requireFact(evidence.decisions.length > 0);
        evidence.decisions.pop();
        result.decisions.pop();
        redacted.pop();
        result.omitted.budget++;
    }
    return finish({ result, evidence }, table, accepted);
}
