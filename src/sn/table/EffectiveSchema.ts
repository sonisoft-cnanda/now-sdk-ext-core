import { ServiceNowInstance } from '../ServiceNowInstance';
import { flag, Row, TABLE_NAME, hiddenRows, TableReader, text } from './internal/TableReader';
import { TableHierarchy } from './TableHierarchy';
import type { ColumnChoice, ColumnDefault, EffectiveColumn, EffectiveSchemaOptions, EffectiveSchemaResult, TableRef, TableWarning } from './TableModels';

const LANGUAGE = /^[a-z]{2,3}(_[a-zA-Z]{2,4})?$/;
const DICTIONARY_FIELDS = ['name', 'element', 'column_label', 'internal_type', 'max_length', 'mandatory', 'read_only', 'active', 'reference', 'choice', 'choice_table', 'choice_field', 'dependent_on_field',
    'default_value', 'use_dynamic_default', 'dynamic_default_value'];
/**
 * The flag that switches an override on is `<setting>_override` on current releases. The older spelling is asked
 * for as well; a column the instance does not have is simply not returned.
 */
const OVERRIDE_FIELDS = ['name', 'element', 'default_value', 'default_value_override', 'override_default_value',
    'mandatory', 'mandatory_override', 'override_mandatory', 'read_only', 'read_only_override', 'override_read_only'];
const CHOICE_FIELDS = ['name', 'element', 'value', 'label', 'sequence', 'dependent_value'];
const MAX_COLUMNS = 20000;
const MAX_CHOICES = 20000;

const on = (row: Row, ...names: string[]): boolean => names.some(name => flag(row[name]) === true);
const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name);

/**
 * The columns a record of a table has: the ones the table defines and the ones it inherits, each with the
 * settings that apply on that table.
 *
 * A dictionary read for one table returns only the columns that table defines: incident shows no `state`,
 * `priority` or `short_description`, which it inherits from task. This reads the whole chain, applies dictionary
 * overrides (default, mandatory, read-only), takes each column's label and choice list from the nearest table that
 * has one, and says where everything came from.
 *
 * Read-only. A read that fails is reported in `warnings` with `status: 'partial'`, or thrown when it is the
 * dictionary itself: an empty column list always means the table has no columns.
 */
export class EffectiveSchema {
    private readonly _reader: TableReader;
    private readonly _hierarchy: TableHierarchy;

    public constructor(instance: ServiceNowInstance, reader?: TableReader) {
        this._reader = reader ?? new TableReader(instance);
        this._hierarchy = new TableHierarchy(instance, this._reader);
    }

    public async read(table: string, options: EffectiveSchemaOptions = {}): Promise<EffectiveSchemaResult> {
        const language = options.language ?? 'en';
        if (!LANGUAGE.test(language)) throw new Error(`"${language}" is not a language code.`);
        const inline = options.inlineChoices ?? 12;
        const chain = await this._hierarchy.chain(table);
        const refs: TableRef[] = chain.map(row => ({ name: text(row.name), label: text(row.label), sysId: text(row.sys_id) }));
        const names = refs.map(ref => ref.name);
        const depth = (name: unknown): number => names.indexOf(text(name));
        const warnings: TableWarning[] = [];

        // The dictionary is the one read that cannot be done without: it throws.
        const dictionary = await this._reader.readAll('sys_dictionary', `nameIN${names.join(',')}^elementISNOTEMPTY`, DICTIONARY_FIELDS, { max: MAX_COLUMNS });
        if (dictionary.truncated) {
            warnings.push({ code: 'truncated', sourceTable: 'sys_dictionary', message: `More than ${MAX_COLUMNS} dictionary entries; the column list is incomplete.` });
        }

        warnings.push(...hiddenRows(dictionary, 'sys_dictionary', `columns of ${table}`));

        // The nearest definition of a column is the one that applies.
        const definitions = new Map<string, Row>();
        // The table that brings the column in is the furthest one that has it. The CMDB repeats the entry of an
        // inherited column on every class below: cmdb_ci_server has one of its own for each of its 112 columns, and
        // taking the nearest called all of them defined there and none inherited.
        const origins = new Map<string, string>();
        for (const row of dictionary.rows) {
            const name = text(row.element);
            const current = definitions.get(name);
            if (depth(row.name) > depth(origins.get(name) ?? '')) origins.set(name, text(row.name));
            if (depth(row.name) >= 0 && (!current || depth(row.name) < depth(current.name))) definitions.set(name, row);
        }

        const [overrides, labels, choices] = await Promise.all([
            this._optional('sys_dictionary_override', `nameIN${names.join(',')}`, OVERRIDE_FIELDS, 5000, warnings),
            this._optional('sys_documentation', `nameIN${names.join(',')}^language=${language}^elementISNOTEMPTY`, ['name', 'element', 'label', 'hint'], MAX_COLUMNS, warnings),
            // `!=true` and not `=false`: a choice whose inactive flag was never set is active.
            this._optional('sys_choice', `nameIN${names.join(',')}^language=${language}^inactive!=true`, CHOICE_FIELDS, MAX_CHOICES, warnings)
        ]);
        // A column can take its list from another table's column (dictionary choice_table and choice_field):
        // cmdb_ci_server.used_for uses cmdb_ci_service.used_for. Those lists are outside the chain: one more read.
        // Another column of a table in the chain can lend its list too, and those choices have been read.
        const lentByChain = new Map<string, { table: string; field: string }>();
        const borrowed = new Map<string, { table: string; field: string }>();
        for (const [name, row] of definitions) {
            const source = { table: text(row.choice_table), field: text(row.choice_field) || name };
            if (TABLE_NAME.test(source.table) && TABLE_NAME.test(source.field)) {
                if (!names.includes(source.table)) borrowed.set(name, source);
                else if (source.field !== name) lentByChain.set(name, source);
            }
        }
        const lent = borrowed.size === 0 ? [] : await this._optional('sys_choice',
            `nameIN${[...new Set([...borrowed.values()].map(source => source.table))].join(',')}^elementIN${[...new Set([...borrowed.values()].map(source => source.field))].join(',')}^language=${language}^inactive!=true`,
            CHOICE_FIELDS, MAX_CHOICES, warnings);
        // The rows of the nearest table that has any, from `from` upwards: without it, from the table asked about.
        const nearest = (rows: Row[], element: string, from = names[0]): Row[] => {
            const matching = rows.filter(row => text(row.element) === element && depth(row.name) >= depth(from));
            const best = Math.min(...matching.map(row => depth(row.name)));
            return matching.filter(row => depth(row.name) === best);
        };

        const columns: EffectiveColumn[] = [];
        for (const [name, row] of definitions) {
            const definedOn = origins.get(name) ?? text(row.name);
            // Decided after the whole chain is read: an entry on the table itself does not make a column its own.
            if (options.ownOnly && definedOn !== names[0]) continue;
            // Overrides apply from the table asked about up to, but not including, the table that defines the column,
            // and not past the entry that applies: one nearer than an override has replaced it.
            const applicable = overrides.filter(entry => text(entry.element) === name && depth(entry.name) >= 0
                && depth(entry.name) < depth(definedOn) && depth(entry.name) <= depth(row.name))
                .sort((a, b) => depth(a.name) - depth(b.name));
            const setting = (flagNames: string[], field: string, base: boolean): { value: boolean; from?: string } => {
                const entry = applicable.find(candidate => on(candidate, ...flagNames));
                return entry ? { value: flag(entry[field]) === true, from: text(entry.name) } : { value: base };
            };
            const mandatory = setting(['mandatory_override', 'override_mandatory'], 'mandatory', flag(row.mandatory) === true);
            const readOnly = setting(['read_only_override', 'override_read_only'], 'read_only', flag(row.read_only) === true);
            const defaultOverride = applicable.find(candidate => on(candidate, 'default_value_override', 'override_default_value'));
            const fallback = this._default(row, text(row.name), 'dictionary');
            // An override with an empty value clears the inherited default.
            const fromOverride = defaultOverride ? this._default(defaultOverride, text(defaultOverride.name), 'override') : undefined;
            const columnDefault = defaultOverride ? fromOverride : fallback;
            const overriddenOn = [mandatory.from, readOnly.from, defaultOverride ? text(defaultOverride.name) : undefined]
                .filter((value): value is string => Boolean(value)).sort((a, b) => depth(a) - depth(b))[0];

            const label = nearest(labels, name)[0];
            const source = borrowed.get(name);
            const lender = lentByChain.get(name);
            // `NULL_OVERRIDE` is the platform's own marker row, not a value a record can hold.
            const list = (source ? lent.filter(choice => text(choice.name) === source.table && text(choice.element) === source.field)
                : lender ? nearest(choices, lender.field, lender.table) : nearest(choices, name))
                .filter(choice => text(choice.value) !== 'NULL_OVERRIDE');
            const maxLength = Number.parseInt(text(row.max_length), 10);
            // An inactive dictionary entry is not a column the platform offers. Checked against the platform's own
            // metadata API on a real instance, which leaves out exactly these.
            if (flag(row.active) === false && !options.includeInactive) continue;
            const column: EffectiveColumn = {
                name,
                label: text(label?.label) || text(row.column_label) || name,
                type: text(row.internal_type),
                ...(Number.isFinite(maxLength) && maxLength > 0 ? { maxLength } : {}),
                mandatory: mandatory.value,
                readOnly: readOnly.value,
                active: flag(row.active) !== false,
                ...(text(row.reference) ? { reference: text(row.reference) } : {}),
                definedOn,
                inherited: definedOn !== names[0],
                ...(overriddenOn ? { overriddenOn } : {}),
                ...(columnDefault ? { default: columnDefault } : {}),
                ...(text(label?.hint) ? { hint: text(label?.hint) } : {}),
                system: name.startsWith('sys_')
            };
            // The dictionary says how the column uses its sys_choice rows: 1 a dropdown with "-- None --", 3 a
            // dropdown without it, 2 suggestions that do not restrict the value. 0 or empty: the column does not
            // use a list, whatever rows exist for it. An instance that does not return the setting keeps the old
            // reading: rows mean a dropdown.
            const choiceSetting = 'choice' in row ? text(row.choice) : '1';
            const uses = choiceSetting === '1' || choiceSetting === '2' || choiceSetting === '3';
            if (list.length && uses) {
                // A list whose values depend on another column has one row per value and dependent value: the same
                // value appears several times. Each value is reported once.
                const seen = new Set<string>();
                const values: ColumnChoice[] = list
                    .sort((a, b) => (Number(text(a.sequence)) || 0) - (Number(text(b.sequence)) || 0) || text(a.label).localeCompare(text(b.label)))
                    .map(choice => ({ value: text(choice.value), label: text(choice.label) }))
                    .filter(choice => !seen.has(choice.value) && Boolean(seen.add(choice.value)));
                const dependsOn = text(row.dependent_on_field) || (list.some(choice => text(choice.dependent_value)) ? 'another column' : '');
                column.choices = {
                    count: values.length, table: text(list[0].name), kind: choiceSetting === '2' ? 'suggestion' : 'dropdown',
                    ...(choiceSetting === '2' ? {} : { allowsNone: choiceSetting === '1' }),
                    ...(dependsOn ? { dependsOn } : {}),
                    ...(inline > 0 && values.length <= inline ? { values } : {})
                };
            }
            columns.push(column);
        }
        columns.sort((a, b) => depth(a.definedOn) - depth(b.definedOn) || byName(a, b));

        const byTable = names.map((name, index) => ({ table: name, count: columns.filter(column => column.definedOn === name).length, inherited: index > 0 }))
            .filter((entry, index) => index === 0 || entry.count > 0);
        return {
            table: refs[0],
            ancestors: refs.slice(1),
            columns,
            counts: {
                total: columns.length,
                byTable,
                mandatory: columns.filter(column => column.mandatory).length,
                reference: columns.filter(column => column.reference).length,
                withChoices: columns.filter(column => column.choices).length,
                system: columns.filter(column => column.system).length
            },
            status: warnings.length ? 'partial' : 'complete',
            warnings
        };
    }

    private _default(row: Row, from: string, source: ColumnDefault['source']): ColumnDefault | undefined {
        if (flag(row.use_dynamic_default) === true) return { value: text(row.dynamic_default_value), dynamic: true, from, source };
        const value = text(row.default_value);
        if (!value) return undefined;
        return { value, dynamic: /^javascript:/i.test(value), from, source };
    }

    /** A read the schema can be reported without. A failure becomes a warning; a cut-off result says so. */
    private async _optional(table: string, query: string, fields: string[], max: number, warnings: TableWarning[]): Promise<Row[]> {
        try {
            const result = await this._reader.readAll(table, query, fields, { max });
            if (result.truncated) warnings.push({ code: 'truncated', sourceTable: table, message: `More than ${max} rows in ${table} for this table; what depends on it is incomplete.` });
            warnings.push(...hiddenRows(result, table, `rows of ${table} for this table`));
            return result.rows;
        } catch (error) {
            warnings.push(this._reader.warning(error, table));
            return [];
        }
    }
}
