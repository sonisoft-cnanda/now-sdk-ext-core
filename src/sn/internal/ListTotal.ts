/** The number of records a list response says its query matches (X-Total-Count), whatever the limit and the offset. */
export function totalOf(headers: unknown): number | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const raw = (headers as Record<string, unknown>)['x-total-count'] ?? (headers as Record<string, unknown>)['X-Total-Count'];
    const value: unknown = Array.isArray(raw) ? (raw as unknown[])[0] : raw;
    return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : typeof value === 'number' ? value : undefined;
}
