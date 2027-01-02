import { flag, type Row, text } from './TableReader';

/** Callers supply eligible rows. Legacy keeps the first tie; diagnostics must also establish uniqueness. */
export function selectDefinitions(rows: Row[], depth: (name: unknown) => number, includeInactive = false) {
    const definitions = new Map<string, Row>();
    const origins = new Map<string, Row>();
    for (const row of rows) {
        if (flag(row.active) === false && !includeInactive) continue;
        const name = text(row.element);
        const current = definitions.get(name);
        // CMDB repeats an inherited column on each class. The furthest row introduces it; the nearest supplies settings.
        if (depth(row.name) > depth(origins.get(name)?.name ?? '')) origins.set(name, row);
        if (depth(row.name) >= 0 && (!current || depth(row.name) < depth(current.name))) definitions.set(name, row);
    }
    return { definitions, origins };
}

/** Overrides stop before the origin and cannot cross a nearer dictionary entry. */
export function applicableOverrides(rows: Row[], field: string, origin: string, selected: Row, depth: (name: unknown) => number): Row[] {
    return rows.filter(entry => text(entry.element) === field && depth(entry.name) >= 0
        && depth(entry.name) < depth(origin) && depth(entry.name) <= depth(selected.name))
        .sort((a, b) => depth(a.name) - depth(b.name));
}

export const overrideFlags = (field: string): string[] => [`${field}_override`, `override_${field}`];
