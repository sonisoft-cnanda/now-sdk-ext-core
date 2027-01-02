import { observeCell, type ReadCoverage } from '../../internal/ReadCoverage';
import type { ServiceNowInstance } from '../../ServiceNowInstance';
import { TableHierarchy } from '../TableHierarchy';
import { identifier, stored, storedFlag, verifiedHierarchy } from './DiagnosticScope';
import { applicableOverrides, overrideFlags, selectDefinitions } from './FieldSelection';
import { flag, type Row, TableReader, text } from './TableReader';

const settings = ['mandatory', 'read_only', 'default_value'] as const;
type Setting = typeof settings[number];
type Scan = Awaited<ReturnType<TableReader['observeInventory']>>;
type Limit = 'partial-inventory' | 'invalid-scope' | 'activity-unknown' | 'ambiguous' | 'no-active-definition' |
    'override-unavailable' | 'flag-unknown' | 'missing' | 'null' | 'invalid' | 'empty';
type Finding = { basis: 'unknown'; reason: Limit } | { basis: 'observed'; from: string; value: boolean | string | null };
const unknown = (reason: Limit): Finding => ({ basis: 'unknown', reason });

/** Missing projected cells are evaluated at their actual use, not as global gaps (e.g. the alternate flag spelling). */
function inventoryLimit(report: ReadCoverage): Limit | undefined {
    if (report.stop !== 'count' || report.total !== report.seen || report.gaps.some(gap => gap !== 'field-unavailable')) return 'partial-inventory';
    return undefined;
}

function switchState(row: Row, setting: Setting): boolean | undefined {
    const switches = overrideFlags(setting).filter(key => observeCell(row, key).state !== 'missing');
    const values = switches.map(key => storedFlag(row, key));
    return values.length && values.every(value => value === values[0]) ? values[0] : undefined;
}

function settingValue(row: Row, key: Setting | 'reference', from: string, base: boolean): Finding {
    let field: string = key;
    if (key === 'default_value' && base) {
        const dynamic = storedFlag(row, 'use_dynamic_default');
        if (dynamic === undefined) return unknown('flag-unknown');
        if (dynamic) field = 'dynamic_default_value';
    }
    const cell = observeCell(row, field);
    if (cell.state === 'empty' && (field === 'default_value' || key === 'reference')) {
        return { basis: 'observed', from, value: key === 'reference' ? null : base ? 'empty' : 'cleared' };
    }
    if (cell.state !== 'observed') return unknown(cell.state);
    if (key === 'default_value') return { basis: 'observed', from, value: 'configured' };
    if (key === 'reference') return identifier(cell.value) ? { basis: 'observed', from, value: cell.value } : unknown('invalid');
    const value = flag(cell.value);
    return value === undefined ? unknown('invalid') : { basis: 'observed', from, value };
}

function resolve(field: string, names: string[], dictionary: Scan, overrides?: Scan) {
    const depth = (name: unknown) => names.indexOf(text(name));
    const scoped = (row: Row) => stored(row, 'element') === field && names.includes(stored(row, 'name'));
    const rows = dictionary.rows.filter(scoped);
    const eligible = rows.filter(row => storedFlag(row, 'active') === true);
    const { definitions, origins } = selectDefinitions(eligible, depth);
    const nearest = definitions.get(field);
    const furthest = origins.get(field);
    const common = inventoryLimit(dictionary.report) ?? (rows.length !== dictionary.rows.length ? 'invalid-scope' : undefined);
    // An unknown flag only competes if that row could tie or displace this particular endpoint.
    const endpoint = (winner: Row, direction: 1 | -1): Limit | undefined => {
        if (common) return common;
        if (rows.some(row => storedFlag(row, 'active') === undefined && (!winner || direction * (depth(row.name) - depth(winner.name)) <= 0))) return 'activity-unknown';
        if (!winner) return 'no-active-definition';
        if (eligible.some(row => row !== winner && depth(row.name) === depth(winner.name))) return 'ambiguous';
        return undefined;
    };
    const selectionLimit = endpoint(nearest, 1);
    const originLimit = endpoint(furthest, -1);
    const d = (row: Row) => `d${dictionary.ref(row)}`;
    const o = (row: Row) => `o${overrides.ref(row)}`;
    const applicable = nearest && furthest && overrides ? applicableOverrides(overrides.rows.filter(scoped), field, text(furthest.name), nearest, depth) : [];
    const setting = (key: Setting): Finding => {
        if (selectionLimit || originLimit) return unknown(selectionLimit ?? originLimit);
        // On a column introduced here no override can apply, even if that read failed.
        if (depth(furthest.name) > 0) {
            if (!overrides) return unknown('override-unavailable');
            const gap = inventoryLimit(overrides.report);
            if (gap) return unknown(gap);
            if (!overrides.rows.every(scoped)) return unknown('invalid-scope');
            const winner = applicable.find(row => switchState(row, key) === true);
            const contenders = applicable.filter(row => !winner || depth(row.name) <= depth(winner.name));
            if (contenders.some(row => switchState(row, key) === undefined)) return unknown('flag-unknown');
            if (winner) {
                if (contenders.some(row => row !== winner && switchState(row, key))) return unknown('ambiguous');
                return settingValue(winner, key, o(winner), false);
            }
        }
        return settingValue(nearest, key, d(nearest), true);
    };
    return {
        definitions: rows.map(row => ({ row: d(row), table: stored(row, 'name'), active: storedFlag(row, 'active') ?? 'unknown' as const })),
        overrides: (overrides?.rows ?? []).filter(scoped).map(row => ({ row: o(row), table: stored(row, 'name'),
            mandatory: switchState(row, 'mandatory') ?? 'unknown' as const, readOnly: switchState(row, 'read_only') ?? 'unknown' as const,
            default: switchState(row, 'default_value') ?? 'unknown' as const })),
        origin: originLimit ? unknown(originLimit) : { basis: 'derived', from: d(furthest) },
        selected: selectionLimit ? unknown(selectionLimit) : { basis: 'derived', from: d(nearest) },
        settings: { mandatory: setting('mandatory'), readOnly: setting('read_only'), default: setting('default_value'),
            reference: selectionLimit ? unknown(selectionLimit) : settingValue(nearest, 'reference', d(nearest), true) }
    };
}

/** Internal active-only diagnostic. Fresh reader per invocation; no label, choice or follow-up probes. */
export async function explainField(instance: ServiceNowInstance, table: string, field: string) {
    if (!identifier(table) || !identifier(field)) throw new Error('Invalid schema identifier.');
    const reader = new TableReader(instance);
    const hierarchy = verifiedHierarchy(table, await new TableHierarchy(instance, reader).chain(table));
    const query = `nameIN${hierarchy.names.join(',')}^element=${field}`;
    const dictionary = await reader.observeInventory('sys_dictionary', query,
        ['name', 'element', 'active', 'reference', ...settings, 'use_dynamic_default', 'dynamic_default_value']);
    let overrides: Scan | undefined;
    try {
        overrides = await reader.observeInventory('sys_dictionary_override', query,
            ['name', 'element', ...settings, ...settings.flatMap(overrideFlags)], { max: 5000 });
    } catch (error) {
        reader.warning(error, 'sys_dictionary_override'); // rethrows refusals and fatal failures
    }
    return {
        scope: { table, field, visibility: 'caller', includeInactive: false }, hierarchy,
        sources: { dictionary: dictionary.report, overrides: overrides?.report ?? { coverage: 'unavailable' } },
        ...resolve(field, hierarchy.names, dictionary, overrides)
    };
}
