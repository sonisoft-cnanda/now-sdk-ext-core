// Internal only. No raw rows, queries or exception messages in a coverage report.
type Row = Record<string, unknown>;
type Cell = { state: 'missing' | 'null' | 'empty' | 'invalid' } | { state: 'observed'; value: string | boolean | number };

/** Inspect the stored value before display defaults or string coercion. */
export function observeCell(row: Row, field: string): Cell {
    if (!Object.hasOwn(row, field)) return { state: 'missing' };
    let value = row[field];
    if (value && typeof value === 'object' && Object.hasOwn(value, 'value')) value = (value as Row).value;
    if (value === undefined) return { state: 'missing' };
    if (value === null) return { state: 'null' };
    if (value === '') return { state: 'empty' };
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
        return { state: 'observed', value };
    }
    return { state: 'invalid' };
}

type Gap = 'count-unknown' | 'count-changed' | 'count-invalid' | 'unreturned' | 'limit' | 'identity-missing' |
    'duplicate' | 'out-of-order' | 'window-invalid' | 'field-unavailable';
type Stop = 'count' | 'short-page' | 'limit' | 'inconsistent';
export interface ReadCoverage {
    coverage: 'complete' | 'partial';
    stop: Stop;
    pages: number;
    seen: number;
    total?: number;
    gaps: Gap[];
    unavailableFields: string[];
}

/** One ordered inventory per attempt. An identity is local to this source, never a public sys_id. */
export class InventoryObservation {
    readonly #ids = new Set<string>();
    readonly #refs = new WeakMap<Row, string>();
    readonly #gaps = new Set<Gap>();
    readonly #unavailable = new Set<string>();
    #previous = '';
    #offset = 0;
    #pages = 0;
    #total?: number;

    public constructor(private readonly _required: readonly string[]) {}

    private _id(row: Row): string | undefined {
        const cell = observeCell(row, 'sys_id');
        return cell.state === 'observed' && typeof cell.value === 'string' && /^[a-f0-9]{32}$/i.test(cell.value)
            ? cell.value.toLowerCase() : undefined;
    }

    public readonly ref = this.#refs.get.bind(this.#refs) as (row: Row) => string | undefined;

    /** Only ordered, contiguous windows with a stable count can establish complete coverage. */
    public page(offset: number, size: number, rows: readonly Row[], total?: number): boolean {
        this.#pages++;
        if (offset !== this.#offset || size <= 0 || rows.length > size) {
            this.#gaps.add('window-invalid');
            return false;
        }
        this.#offset = offset + size;
        if (total === undefined) this.#gaps.add('count-unknown');
        else if (!Number.isSafeInteger(total) || total < 0 || offset + rows.length > total) this.#gaps.add('count-invalid');
        else {
            if (this.#total !== undefined && this.#total !== total) this.#gaps.add('count-changed');
            this.#total = total;
            if (rows.length < Math.min(size, total - offset)) this.#gaps.add('unreturned');
        }
        for (const row of rows) {
            const id = this._id(row);
            if (!id) this.#gaps.add('identity-missing');
            else if (this.#ids.has(id)) this.#gaps.add('duplicate');
            else {
                if (id < this.#previous) this.#gaps.add('out-of-order');
                this.#previous = id;
                this.#ids.add(id);
                this.#refs.set(row, `r${this.#ids.size}`);
            }
            for (const field of this._required) {
                const { state } = observeCell(row, field);
                if (state === 'missing' || state === 'null' || state === 'invalid') {
                    this.#unavailable.add(field);
                    this.#gaps.add('field-unavailable');
                }
            }
        }
        return ![...this.#gaps].some(gap => gap !== 'count-unknown' && gap !== 'unreturned' && gap !== 'field-unavailable');
    }

    public finish(stop: Stop): ReadCoverage {
        if (stop === 'limit') this.#gaps.add('limit');
        const stable = !this.#gaps.has('count-unknown') && !this.#gaps.has('count-invalid') && !this.#gaps.has('count-changed');
        return {
            coverage: stop === 'count' && !this.#gaps.size && this.#total === this.#ids.size ? 'complete' : 'partial',
            stop, pages: this.#pages, seen: this.#ids.size,
            ...(stable && this.#total !== undefined ? { total: this.#total } : {}),
            gaps: [...this.#gaps].sort(), unavailableFields: [...this.#unavailable].sort()
        };
    }
}
