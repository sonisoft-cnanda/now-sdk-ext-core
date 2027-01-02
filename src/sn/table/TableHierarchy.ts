import { ServiceNowInstance } from '../ServiceNowInstance';
import { flag, parentHidden, Row, SYS_ID, TABLE_NAME, TableReader, text } from './internal/TableReader';
import { TableReadError } from './TableReadError';
import type { TableAccess, TableDisplayField, TableHierarchyOptions, TableIdentity, TableMatch, TableRef, TableSearchOptions, TableSearchResult, TableWarning } from './TableModels';

const MAX_DEPTH = 32;
const CHILD_NAMES = 25;
const CHILD_LIMIT = 500;
const SEARCH_DEFAULT = 25;
const SEARCH_MAX = 200;
const SEARCH_READ = 500;
const TABLE_FIELDS = ['sys_id', 'name', 'label', 'super_class', 'sys_scope', 'sys_scope.scope', 'is_extendable', 'number_ref.prefix',
    'access', 'read_access', 'create_access', 'update_access', 'delete_access', 'ws_access', 'caller_access'];

/**
 * Where a table sits: the tables it extends, the tables that extend it, its display column and its access settings.
 *
 * One reader for the hierarchy. Four classes used to walk `sys_db_object.super_class` on their own, to four
 * different depths, and the schema reader did not walk it at all.
 *
 * Read-only: every request is a Table API GET.
 */
export class TableHierarchy {
    private readonly _reader: TableReader;

    public constructor(instance: ServiceNowInstance, reader?: TableReader) {
        this._reader = reader ?? new TableReader(instance);
    }

    /**
     * The table and every table it extends, the table first. Throws a TableReadError when the table does not exist
     * or cannot be read, when a parent is missing or hidden, or when the chain is cyclic or deeper than 32: a partial chain
     * would make every inherited thing look absent.
     */
    public async chain(table: string): Promise<Row[]> {
        // typeof first: a RegExp tests the string 'undefined' for a missing argument, which is a valid name.
        if (typeof table !== 'string' || !TABLE_NAME.test(table)) throw new TableReadError({ code: 'not_found', message: `"${String(table)}" is not a table name.` });
        const chain: Row[] = [];
        const seen = new Set<string>();
        let query = `name=${table}`;
        for (let depth = 0; depth < MAX_DEPTH; depth++) {
            const rows = await this._reader.read('sys_db_object', query, TABLE_FIELDS, 1);
            if (!rows.length) {
                throw new TableReadError({
                    code: 'not_found', sourceTable: 'sys_db_object',
                    message: depth === 0 ? `Table ${table} was not found, or this user cannot read its definition.` : `A parent table of ${table} could not be read.`
                });
            }
            const row = rows[0];
            const name = text(row.name);
            if (!TABLE_NAME.test(name) || seen.has(name)) {
                throw new TableReadError({ code: 'malformed_response', sourceTable: 'sys_db_object', message: `Invalid or cyclic table hierarchy for ${table}.` });
            }
            seen.add(name);
            chain.push(row);
            if (parentHidden(row)) {
                throw new TableReadError({
                    code: 'permission_denied', sourceTable: 'sys_db_object',
                    message: `The instance did not return which table ${depth === 0 ? table : 'an ancestor'} extends (sys_db_object.super_class); an access control may hide it. What ${table} inherits is not known.`
                });
            }
            const parent = text(row.super_class);
            if (!parent) return chain;
            if (!SYS_ID.test(parent)) {
                throw new TableReadError({ code: 'malformed_response', sourceTable: 'sys_db_object', message: `Invalid parent reference in the hierarchy of ${table}.` });
            }
            query = `sys_id=${parent}`;
        }
        throw new TableReadError({ code: 'malformed_response', sourceTable: 'sys_db_object', message: `The hierarchy of ${table} is deeper than ${MAX_DEPTH} tables.` });
    }

    /**
     * Tables whose name or label contains `term`, best matches first: an exact name, an exact label, a name or
     * label that starts with the term, then the rest by name. For a caller who has a label ("Configuration Item")
     * and needs the name (`cmdb_ci`). No match is an empty list, not an error.
     *
     * The rows that come back are checked against the term here: an instance may ignore a term it cannot parse,
     * and would then return tables that do not match.
     */
    public async search(term: string, options: TableSearchOptions = {}): Promise<TableSearchResult> {
        const wanted = (term ?? '').trim();
        if (!wanted || wanted.length > 80 || /[\^\r\n]|^javascript:/i.test(wanted)) {
            throw new Error('A table search needs a term of 1 to 80 characters, without ^ or a line break, that is not a script.');
        }
        const limit = Math.min(Math.max(Math.trunc(options.limit ?? SEARCH_DEFAULT), 1), SEARCH_MAX);
        const fields = ['sys_id', 'name', 'label', 'super_class', 'sys_scope.scope', 'is_extendable', 'number_ref.prefix'];
        const page = await this._reader.page('sys_db_object', `nameLIKE${wanted}^ORlabelLIKE${wanted}^ORDERBYname`, fields, SEARCH_READ);
        // By the number of matches: rows this user may not read are left out of the page after the limit.
        const truncated = page.total === undefined ? page.rows.length >= SEARCH_READ : page.total > SEARCH_READ;
        // The page is the first ones by name. With more than that, the table called exactly what was asked for can
        // come after them (`task` sorts after every table that starts with a to s), so it is read on its own.
        const exact = truncated
            ? await this._reader.read('sys_db_object', `name=${wanted}^ORlabel=${wanted}^ORDERBYname`, fields, SEARCH_MAX)
            : [];
        const rows = [...new Map([...exact, ...page.rows].map(row => [text(row.sys_id), row])).values()];
        const needle = wanted.toLowerCase();
        const where = (row: Row): TableMatch['matched'] | undefined => {
            const inName = text(row.name).toLowerCase().includes(needle);
            const inLabel = text(row.label).toLowerCase().includes(needle);
            return inName && inLabel ? 'both' : inName ? 'name' : inLabel ? 'label' : undefined;
        };
        const found = rows.filter(row => TABLE_NAME.test(text(row.name)) && where(row) !== undefined);
        const rank = (row: Row): number => {
            const name = text(row.name).toLowerCase();
            const label = text(row.label).toLowerCase();
            return name === needle ? 0 : label === needle ? 1 : name.startsWith(needle) ? 2 : label.startsWith(needle) ? 3 : 4;
        };
        const ranked = found.map(row => ({ row, rank: rank(row) })).sort((a, b) => a.rank - b.rank || text(a.row.name).localeCompare(text(b.row.name)));
        const shown = ranked.slice(0, limit).map(entry => entry.row);

        // The parents of the tables shown, by name: super_class is a sys_id.
        const parentIds = [...new Set(shown.map(row => text(row.super_class)).filter(value => SYS_ID.test(value)))];
        const parents = new Map<string, { name: string; label: string }>();
        if (parentIds.length) {
            const parentRows = await this._reader.read('sys_db_object', `sys_idIN${parentIds.join(',')}`, ['sys_id', 'name', 'label'], parentIds.length);
            for (const row of parentRows) parents.set(text(row.sys_id), { name: text(row.name), label: text(row.label) });
        }
        return {
            term: wanted,
            tables: shown.map(row => {
                const parent = parents.get(text(row.super_class));
                const extendable = flag(row.is_extendable);
                return {
                    name: text(row.name), label: text(row.label), sysId: text(row.sys_id),
                    ...(parent ? { extends: parent } : {}),
                    ...(text(row['sys_scope.scope']) ? { scope: text(row['sys_scope.scope']) } : {}),
                    ...(extendable === undefined ? {} : { extendable }),
                    ...(text(row['number_ref.prefix']) ? { numberPrefix: text(row['number_ref.prefix']) } : {}),
                    matched: where(row) as TableMatch['matched']
                };
            }),
            total: found.length,
            truncated
        };
    }

    /** The names of the table and its ancestors, the table first. */
    public async names(table: string): Promise<string[]> {
        return (await this.chain(table)).map(row => text(row.name));
    }

    /** The table with its ancestors, children, display column and access settings. */
    public async resolve(table: string, options: TableHierarchyOptions = {}): Promise<TableIdentity> {
        const chain = await this.chain(table);
        const [own, ...parents] = chain;
        const warnings: TableWarning[] = [];
        const ref = (row: Row): TableRef => ({ name: text(row.name), label: text(row.label), sysId: text(row.sys_id) });
        const scopeId = text(own.sys_scope);
        const identity: TableIdentity = {
            ...ref(own),
            ...(scopeId ? { scope: { sysId: scopeId, ...(text(own['sys_scope.scope']) ? { name: text(own['sys_scope.scope']) } : {}) } } : {}),
            ...(text(own['number_ref.prefix']) ? { numberPrefix: text(own['number_ref.prefix']) } : {}),
            extendable: flag(own.is_extendable),
            ancestors: parents.map(row => ref(row)),
            access: this._access(own),
            warnings
        };
        const names = chain.map(row => text(row.name));
        const [children, displayField] = await Promise.all([
            options.children === false ? undefined : this._children(identity.sysId, warnings),
            options.displayField === false ? undefined : this._displayField(names, warnings)
        ]);
        if (children) identity.children = children;
        if (displayField) identity.displayField = displayField;
        return identity;
    }

    private _access(row: Row): TableAccess {
        const access: TableAccess = {};
        if (text(row.access)) access.accessibleFrom = text(row.access);
        const set = (key: 'read' | 'create' | 'update' | 'delete' | 'webServices', value: unknown): void => {
            const parsed = flag(value);
            if (parsed !== undefined) access[key] = parsed;
        };
        set('read', row.read_access);
        set('create', row.create_access);
        set('update', row.update_access);
        set('delete', row.delete_access);
        set('webServices', row.ws_access);
        if ('caller_access' in row) access.callerAccess = text(row.caller_access);
        return access;
    }

    private async _children(sysId: string, warnings: TableWarning[]): Promise<TableIdentity['children'] | undefined> {
        try {
            const rows = await this._reader.read('sys_db_object', `super_class=${sysId}^ORDERBYname`, ['name'], CHILD_LIMIT + 1);
            const names = rows.map(row => text(row.name)).filter(Boolean);
            const truncated = names.length > CHILD_LIMIT;
            return { count: Math.min(names.length, CHILD_LIMIT), names: names.slice(0, CHILD_NAMES), truncated };
        } catch (error) {
            warnings.push(this._reader.warning(error, 'sys_db_object'));
            return undefined;
        }
    }

    /**
     * The column marked as the display value: the nearest table in the chain wins; on the same table an override
     * wins over the dictionary entry; then the name decides, so the answer is stable.
     */
    private async _displayField(names: string[], warnings: TableWarning[]): Promise<TableDisplayField | undefined> {
        const tables = names.join(',');
        const candidates: Array<TableDisplayField & { depth: number }> = [];
        const collect = async (source: 'dictionary' | 'override', sourceTable: string, query: string): Promise<void> => {
            try {
                // The marker is checked on the value returned, not only in the query: an instance ignores a query
                // term on a column it does not have, and every row in the chain would then look marked.
                const marker = source === 'override' ? 'display_override' : 'display';
                for (const row of await this._reader.read(sourceTable, query, ['name', 'element', marker], 200)) {
                    const depth = names.indexOf(text(row.name));
                    if (depth >= 0 && text(row.element) && flag(row[marker]) === true) candidates.push({ depth, name: text(row.element), source, table: text(row.name) });
                }
            } catch (error) {
                warnings.push(this._reader.warning(error, sourceTable));
            }
        };
        await Promise.all([
            collect('dictionary', 'sys_dictionary', `nameIN${tables}^display=true^elementISNOTEMPTY`),
            collect('override', 'sys_dictionary_override', `nameIN${tables}^display_override=true`)
        ]);
        candidates.sort((a, b) => a.depth - b.depth || (a.source === b.source ? a.name.localeCompare(b.name) : a.source === 'override' ? -1 : 1));
        const winner = candidates[0];
        return winner ? { name: winner.name, source: winner.source, table: winner.table } : undefined;
    }
}
