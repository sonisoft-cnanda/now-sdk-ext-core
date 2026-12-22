import { randomBytes } from 'node:crypto';

/*
 * Run markers and the cleanup registry for the flow authoring live suite (NSE-144).
 *
 * Every record the suite creates carries the run marker in its name, and is registered by exact sys_id as soon as the
 * id is known, so cleanup can act after a failure part-way through a step. Cleanup never deletes by query.
 */

export const MARKER_PREFIX = 'nexit-flow-';

/** `nexit-flow-<yyyymmddhhmmss>-<4 hex>`, unique per run. */
export function runMarker(now: Date = new Date()): string {
    const stamp = now.toISOString().slice(0, 19).replace(/[-:T]/g, '');
    return `${MARKER_PREFIX}${stamp}-${randomBytes(2).toString('hex')}`;
}

export const MARKER_PATTERN = /^nexit-flow-\d{14}-[0-9a-f]{4}$/;

export interface CreatedRecord {
    table: string;
    sysId: string;
    label: string;
}

/**
 * Tables in the order they must be removed: what a run produced before what produced it, so nothing is deleted
 * while something still refers to it. Tables not listed are removed last. Within a table the newest record goes first:
 * a flow that calls a subflow is created after it, and the instance refuses to delete a subflow that is still called.
 */
export const DELETE_ORDER: readonly string[] = [
    'sys_flow_context',
    'incident',
    'sys_flow_execution_setting',
    'sys_hub_flow',
    'sys_hub_flow_snapshot',
    'sys_hub_action_type_definition',
];

export class CreatedRegistry {
    private readonly _records: CreatedRecord[] = [];

    /** Records a created row. Repeated registration of one sys_id is ignored. */
    public add(table: string, sysId: string, label: string): void {
        if (!/^[0-9a-f]{32}$/.test(sysId)) throw new Error(`registry: ${label} has no valid sys_id (${sysId})`);
        if (!this._records.some(record => record.table === table && record.sysId === sysId)) this._records.push({ table, sysId, label });
    }

    public get records(): readonly CreatedRecord[] {
        return this._records;
    }

    /** The records in deletion order. */
    public inDeleteOrder(): CreatedRecord[] {
        const rank = (table: string): number => {
            const index = DELETE_ORDER.indexOf(table);
            return index === -1 ? DELETE_ORDER.length : index;
        };
        return this._records.map((record, index) => ({ record, index }))
            .sort((a, b) => rank(a.record.table) - rank(b.record.table) || b.index - a.index)
            .map(entry => entry.record);
    }
}

/**
 * Runs every cleanup step even when one fails, then rethrows the first failure with a count of the others, the way
 * `WorkingSetLifecycle_IT.test.ts` does.
 */
export async function runAll(steps: ReadonlyArray<() => Promise<void>>): Promise<void> {
    const errors: unknown[] = [];
    for (const step of steps) {
        try {
            await step();
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length) {
        const first = errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]));
        if (errors.length > 1) first.message += ` (and ${errors.length - 1} more cleanup failure(s))`;
        throw first;
    }
}
