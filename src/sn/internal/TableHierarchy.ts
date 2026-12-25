import type { TableReader } from "./TableReader";

/** A table and its parents, nearest first. */
export async function tableHierarchy(reader: TableReader, table: string): Promise<string[]> {
    const tables: string[] = [];
    for (let next = table; next && !tables.includes(next) && tables.length < 20;) {
        const [row] = await reader.rows("sys_db_object", `name=${next}`, "name,super_class.name", { limit: 1 });
        if (row?.["name"] !== next) {
            if (!tables.length) throw new Error(`There is no table ${table}, or you may not read sys_db_object.`);
            // Rules on a parent that cannot be read would be missing without a word.
            throw new Error(`The parent table ${next} of ${table} cannot be read in sys_db_object.`);
        }
        tables.push(next);
        next = row["super_class.name"] ?? "";
    }
    return tables;
}
