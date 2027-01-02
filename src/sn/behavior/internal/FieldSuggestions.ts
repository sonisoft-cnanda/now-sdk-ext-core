/** Legacy priority: either contains the other, then same three-character prefix.
 * Order within a tier follows the input; only the caller applies a display cap. */
export function suggestionTiers(name: string, columns: string[]): [string[], string[]] {
    const wanted = name.toLowerCase();
    const contains = new Set<string>();
    const prefix = new Set<string>();
    for (const column of columns) {
        if (column.includes(wanted) || wanted.includes(column)) contains.add(column);
        else if (column.slice(0, 3) === wanted.slice(0, 3)) prefix.add(column);
    }
    return [[...contains], [...prefix]];
}
