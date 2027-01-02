import type { TransformMapRef } from '../ImportSetModels';

type StagingCheck = { mapping: Record<string, string>; maps: TransformMapRef[] };

/** Snapshot scalar values before any asynchronous metadata lookup. Never return the payload from public preflight. */
export async function prepareBatch(rows: unknown, max: number, check: (columns: string[]) => Promise<StagingCheck>) {
    if (!Number.isSafeInteger(max) || max < 1 || !Array.isArray(rows) || !rows.length || rows.length > max) {
        throw new Error('Invalid import row count or limit');
    }
    const columns = new Set<string>();
    const snapshot: Array<Array<[string, string]>> = [];
    for (let index = 0; index < rows.length; index++) {
        const slot = Object.getOwnPropertyDescriptor(rows, index);
        const row: unknown = slot?.value;
        if (!row || typeof row !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(row) as object)) {
            throw new Error('Expected a plain import row');
        }
        const keys = Reflect.ownKeys(row);
        if (!keys.length) throw new Error('Empty import row');
        const entries: Array<[string, string]> = [];
        for (const key of keys) {
            const property = Object.getOwnPropertyDescriptor(row, key);
            if (typeof key !== 'string' || !property?.enumerable || !('value' in property)) throw new Error('Invalid import row property');
            const value: unknown = property.value;
            let text: string;
            if (value === null) text = '';
            else if (typeof value === 'string') text = value;
            else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) text = String(value);
            else throw new Error('Expected a scalar import value');
            columns.add(key);
            entries.push([key, text]);
        }
        snapshot.push(entries);
    }
    const preflight = await check([...columns]);
    // checkStagingTable already enforces uniqueness and validates resolved identifiers.
    const payloads = snapshot.map(entries => {
        const payload = Object.create(null) as Record<string, string>;
        for (const [header, value] of entries) {
            const column = preflight.mapping[header];
            if (!Object.hasOwn(preflight.mapping, header) || !column || Object.hasOwn(payload, column)) {
                throw new Error('Incomplete or conflicting import mapping');
            }
            payload[column] = value;
        }
        return Object.freeze(payload);
    });
    return { preflight, payloads: Object.freeze(payloads) };
}
