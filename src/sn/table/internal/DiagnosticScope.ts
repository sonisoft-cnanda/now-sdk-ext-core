import { observeCell } from '../../internal/ReadCoverage';
import { TableReadError } from '../TableReadError';
import { flag, type Row, SYS_ID, TABLE_NAME } from './TableReader';

export function identifier(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 80 && TABLE_NAME.test(value) && !SYS_ID.test(value)
        && !Object.hasOwn(Object.prototype, value) && value !== 'prototype';
}

export function stored(row: Row, field: string): string | undefined {
    const cell = observeCell(row, field);
    return cell.state === 'observed' && typeof cell.value === 'string' ? cell.value : undefined;
}

export function storedFlag(row: Row, field: string): boolean | undefined {
    const cell = observeCell(row, field);
    return cell.state === 'observed' ? flag(cell.value) : undefined;
}

/** chain() already guards depth, cycles and hidden parents. Also attest the *returned* identities and explicit root. */
export function verifiedHierarchy(table: string, chain: Row[]) {
    const ids = new Set<string>();
    const names: string[] = [];
    const edges: { child: string; parent: string; parentRef: string; rowRef: string }[] = [];
    const fail = (): never => { throw new TableReadError({ code: 'malformed_response', sourceTable: 'sys_db_object', message: 'Unverified table hierarchy.' }); };
    if (!chain.length) fail();
    for (const [i, row] of chain.entries()) {
        const name = stored(row, 'name');
        const id = stored(row, 'sys_id')?.toLowerCase();
        if (!identifier(name) || names.includes(name) || !id || !SYS_ID.test(id) || ids.has(id)) fail();
        if (!i && name !== table) fail();
        if (i) {
            if (stored(chain[i - 1], 'super_class')?.toLowerCase() !== id) fail();
            edges.push({ child: names[i - 1], parent: name, parentRef: `t${i + 1}`, rowRef: `t${i + 1}` });
        }
        ids.add(id);
        names.push(name);
    }
    if (observeCell(chain[chain.length - 1], 'super_class').state !== 'empty') fail();
    return { names, edges, root: names[names.length - 1] };
}
