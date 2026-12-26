/**
 * The fields an encoded query names, and a check of each one against the columns a record of the table has.
 *
 * The Table API and the Stats API ignore a condition on a field the table does not have, and answer with the
 * records the rest of the query matches: a query on sys_decision_question for `decision=<id>` (the column is
 * `decision_table`) returned unrelated rows without a word. So the field names are taken out of the query and
 * looked up in EffectiveSchema, which returns inherited columns too, before the query is sent.
 *
 * The parser does not try to understand every operator. A field is the leading `[a-z0-9_.]+` of a condition,
 * followed by an operator. A condition it cannot read is never a reason to refuse: it is reported as not checked.
 *
 * Shared by the CLI (nex query, aggregate, bulk) and the MCP server (query_table), so both refuse the same fields.
 */
import { isPolicyRefusal } from '../../policy/PolicyRefusal';
import type { ServiceNowInstance } from '../ServiceNowInstance';
import { EffectiveSchema } from './EffectiveSchema';
import type { EffectiveColumn, EffectiveSchemaResult } from './TableModels';

/** A path of column names, dot-walked or not: `caller_id.department.name`. */
const PATH = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*$/;
const LEADING = /^[a-z0-9_.]+/;
/**
 * What may follow the field name of a condition. The comparison characters, and the operator words, which are in
 * capitals. A capital that starts no operator is more likely a column name with a capital in it, so it is not read.
 */
const OPERATOR = new RegExp(
    '^(?:[=!<>]|NOT ?LIKE|NOT ?IN|NOTON|NSAMEAS|LIKE|STARTSWITH|ENDSWITH|IN|ISEMPTY|ISNOTEMPTY|' +
        'ANYTHING|EMPTYSTRING|BETWEEN|SAMEAS|GT_FIELD|LT_FIELD|GT_OR_EQUALS_FIELD|LT_OR_EQUALS_FIELD|DATEPART|RELATIVE|' +
        'VALCHANGES|CHANGESFROM|CHANGESTO|MORETHAN|LESSTHAN|DYNAMIC|ON|INSTANCEOF|SINCE)'
);
const SORT = /^(?:ORDERBYDESC|ORDERBY|GROUPBY)(.*)$/s;

/** The conditions of an encoded query, split on `^`. `^^` is a caret inside a value. */
export function conditions(query: string): string[] {
    const parts: string[] = [];
    let current = '';
    for (let index = 0; index < query.length; index++) {
        const character = query[index];
        if (character !== '^') {
            current += character;
            continue;
        }

        if (query[index + 1] === '^') {
            current += '^';
            index++;
            continue;
        }

        parts.push(current);
        current = '';
    }

    parts.push(current);
    return parts;
}

/** The field each condition of the query names, once each, and the conditions whose field could not be read. */
export function queryFields(query: string | undefined): { fields: string[]; unread: string[] } {
    const fields: string[] = [];
    const unread: string[] = [];
    const add = (field: string): void => {
        if (!fields.includes(field)) fields.push(field);
    };

    // Between RLQUERY and ENDRLQUERY the conditions are on the related table, not on this one.
    let related = false;
    for (const raw of conditions(query ?? '')) {
        const condition = raw.trim();
        if (condition === '' || condition === 'EQ') continue;
        if (/^(?:OR|NQ)?RLQUERY/.test(condition)) related = true;
        if (related) {
            unread.push(condition);
            if (/^ENDRLQUERY/.test(condition)) related = false;
            continue;
        }

        const sort = SORT.exec(condition);
        if (sort) {
            const field = sort[1].trim();
            if (PATH.test(field)) add(field);
            else unread.push(condition);
            continue;
        }

        // ^OR and ^NQ join the condition that follows to the one before.
        const body = /^(?:OR|NQ)/.test(condition) ? condition.slice(2) : condition;
        const field = LEADING.exec(body)?.[0] ?? '';
        if (PATH.test(field) && OPERATOR.test(body.slice(field.length))) add(field);
        else unread.push(condition);
    }

    return { fields, unread };
}

/** A comma-separated list of fields, as --fields and the aggregate flags take them. */
export function fieldList(values: Array<string | undefined> | string | undefined): string[] {
    const list = Array.isArray(values) ? values : [values];
    return list
        .flatMap(value => (value ?? '').split(','))
        .map(field => field.trim())
        .filter(Boolean);
}

export interface UnknownField {
    /** The segment the table does not have. */
    field: string;
    /** The whole name as given: `caller_id.departmnt`. */
    path: string;
    suggestion?: string;
    /** The table that has no such column. */
    table: string;
}

export interface FieldCheck {
    /** Names that were not checked, each with the reason. */
    notChecked: string[];
    /** Set when the columns of the table itself could not be read: nothing was checked. */
    schemaError?: string;
    /** The tables whose columns were read, the table first. */
    tablesRead: string[];
    unknown: UnknownField[];
}

/** The columns a record of a table has. */
export type ColumnReader = (table: string) => Promise<EffectiveSchemaResult>;

/** The edit distance of two names, a swap of two neighbouring letters counted as one edit. */
function distance(a: string, b: string): number {
    const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
        }
    }

    return d[a.length][b.length];
}

/** The column the caller most likely meant: one that starts with the name or that it starts with, or one a typo away. */
export function nearestColumn(name: string, columns: string[]): string | undefined {
    let best: undefined | { column: string; score: number };
    for (const column of columns) {
        const prefix = name.length >= 3 && (column.startsWith(name) || name.startsWith(column)) && column.length >= 3;
        const typo = distance(name, column);
        const score = prefix ? Math.abs(column.length - name.length) / 100 : typo <= Math.max(1, Math.floor(name.length / 3)) ? typo : Number.POSITIVE_INFINITY;
        if (score !== Number.POSITIVE_INFINITY && (best === undefined || score < best.score)) best = { column, score };
    }

    return best?.column;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error').replace(/\.$/, '');

/** Each name looked up on the table, a dot-walk segment by segment along the reference of each column. */
export async function checkFields(table: string, names: string[], read: ColumnReader): Promise<FieldCheck> {
    const loaded = new Map<string, Promise<Map<string, EffectiveColumn>>>();
    const tablesRead: string[] = [];
    const incomplete = new Set<string>();
    const columnsOf = (name: string): Promise<Map<string, EffectiveColumn>> => {
        let pending = loaded.get(name);
        if (pending === undefined) {
            tablesRead.push(name);
            pending = read(name).then(result => {
                // Without the whole dictionary a column that is missing may only be unread. One that was read is a column.
                if (result.warnings.some(warning => warning.sourceTable === 'sys_dictionary')) incomplete.add(name);
                return new Map(result.columns.map(column => [column.name, column]));
            });
            loaded.set(name, pending);
        }

        return pending;
    };

    const check: FieldCheck = { notChecked: [], tablesRead, unknown: [] };
    try {
        await columnsOf(table);
    } catch (error) {
        if (isPolicyRefusal(error)) throw error;
        check.schemaError = reason(error);
        return check;
    }

    for (const path of names) {
        const segments = path.split('.');
        let current = table;
        for (const [index, segment] of segments.entries()) {
            let columns: Map<string, EffectiveColumn>;
            try {
                // eslint-disable-next-line no-await-in-loop
                columns = await columnsOf(current);
            } catch (error) {
                if (isPolicyRefusal(error)) throw error;
                check.notChecked.push(`${path}: the columns of ${current} could not be read (${reason(error)})`);
                break;
            }

            const column = columns.get(segment);
            if (column === undefined) {
                // Not dictionary columns, but names a query can use: the variables of a catalog item, and ref_<table>,
                // which reads a field of a table that extends the reference.
                if ((index === 0 && segment === 'variables') || segment.startsWith('ref_')) {
                    check.notChecked.push(`${path}: ${segment} is not a column of ${current}, and may be a name the instance accepts in a query`);
                } else if (incomplete.has(current)) {
                    check.notChecked.push(`${path}: ${segment} is not among the columns of ${current} that could be read, and not all of them could`);
                } else {
                    const suggestion = nearestColumn(segment, [...columns.keys()]);
                    check.unknown.push({ field: segment, path, table: current, ...(suggestion ? { suggestion } : {}) });
                }

                break;
            }

            if (index === segments.length - 1) break;
            if (!column.reference) {
                check.notChecked.push(`${path}: ${segment} on ${current} is not a reference column, so what follows it was not checked`);
                break;
            }

            current = column.reference;
        }
    }

    return check;
}

/** One EffectiveSchema for every table a check reads, so a read two tables share is made once. */
export function queryFieldReader(instance: ServiceNowInstance): ColumnReader {
    const schema = new EffectiveSchema(instance);
    // Inactive columns too: refusing a column the database still has would be a false refusal.
    return table => schema.read(table, { includeInactive: true, inlineChoices: 0 });
}

/** The fields of a query and of a field list, checked in one go: what a caller needs before it sends the query. */
export async function checkQueryFields(table: string, query: string | undefined, fields: string[], read: ColumnReader): Promise<FieldCheck & { unread: string[] }> {
    const parsed = queryFields(query);
    const names = [...parsed.fields, ...fields.filter(field => !parsed.fields.includes(field))];
    if (!names.length) return { notChecked: [], tablesRead: [], unknown: [], unread: parsed.unread };
    return { ...(await checkFields(table, names, read)), unread: parsed.unread };
}
