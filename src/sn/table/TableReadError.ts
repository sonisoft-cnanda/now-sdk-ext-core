import type { TableWarning } from './TableModels';

/**
 * A read of table configuration that failed in a way the caller can report: the table does not exist, the user
 * may not read it, the instance answered with something unusable. `warning.code` says which.
 *
 * Recognise it by `name === 'TableReadError'` or by its `warning`, not with `instanceof`: two copies of this
 * package in a consumer's node_modules make `instanceof` false for the same error.
 */
export class TableReadError extends Error {
    public constructor(public readonly warning: TableWarning) {
        super(warning.message);
        this.name = 'TableReadError';
    }
}

/** Whether a thrown value is a TableReadError, from any copy of this package. */
export function isTableReadError(value: unknown): value is TableReadError {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as { name?: unknown; warning?: { code?: unknown } };
    return candidate.name === 'TableReadError' && typeof candidate.warning?.code === 'string';
}
