import { AggregateQuery } from '../aggregate/AggregateQuery';
import type { BehaviorCategory, BehaviorCategoryResult, BehaviorItem, TableBehaviorResult } from '../behavior/BehaviorModels';
import { BEHAVIOR_CATEGORIES } from '../behavior/BehaviorModels';
import { TableBehaviorDiscovery } from '../behavior/TableBehaviorDiscovery';
import { isPolicyRefusal } from '../../policy/PolicyRefusal';
import { stripSecretsFromError } from '../../util/redact';
import { ServiceNowInstance } from '../ServiceNowInstance';
import { EffectiveSchema } from './EffectiveSchema';
import { flag, Row, hiddenRows, TableReader, text } from './internal/TableReader';
import { TableAccessControls } from './TableAccessControls';
import { TableForm } from './TableForm';
import { TableHierarchy } from './TableHierarchy';
import type { TableWarning } from './TableModels';
import type { TableBehaviorSummary, TableFacet, TableFacetId, TableFacetRuns, TableProfileOptions, TableProfileResult } from './TableProfileModels';

/** The index order: structure, then what runs on the server, then what runs only in a form. */
const FACETS: Array<{ id: TableFacetId; title: string; runs: TableFacetRuns }> = [
    { id: 'columns', title: 'Columns', runs: 'n/a' },
    { id: 'business_rules', title: 'Business rules', runs: 'server' },
    { id: 'data_policies', title: 'Data policies', runs: 'server' },
    { id: 'acls', title: 'Access controls', runs: 'server' },
    { id: 'flows', title: 'Flows', runs: 'server' },
    { id: 'workflows', title: 'Workflows (legacy)', runs: 'server' },
    { id: 'ui_policies', title: 'UI policies', runs: 'form' },
    { id: 'client_scripts', title: 'Client scripts', runs: 'form' },
    { id: 'ui_actions', title: 'UI actions', runs: 'form' },
    { id: 'form', title: 'Form sections', runs: 'form' },
    // Whether a state model is enforced on the server depends on the model; it is listed without a claim.
    { id: 'state_models', title: 'State models', runs: 'n/a' }
];
const BEHAVIOR_LIMIT = 200;
const BEHAVIOR_BYTES = 1_048_576;
/** sys_script.when as stored, in the order the rules run for a write; display rules, which run when a form loads, last. */
const WHEN_ORDER = ['before', 'after', 'async', 'async_always', 'before_display', 'display'];
/** Items on `global` that exist and were not listed. Absent: not asked for, or could not be counted. */
type GlobalCounts = { businessRules?: number; businessRulesWithOperation?: number; uiActions?: number };
const isBehavior = (id: TableFacetId): id is BehaviorCategory => (BEHAVIOR_CATEGORIES as readonly string[]).includes(id);
const set = (target: Record<string, unknown>, key: string, value: unknown): void => {
    if (value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0)) target[key] = value;
};

/**
 * Everything configured on a table, in one call: its place in the hierarchy, every column a record has, and the
 * business rules, policies, access controls, flows, scripts, actions and form that act on it, with the table
 * each is defined on.
 *
 * An agent asked about a table reads one part of it and stops, because each reader answers completely for its
 * own part and says nothing about the others. This composes them, so that the first answer about a table shows
 * what exists.
 *
 * Read-only. Each part degrades on its own: a part that cannot be read is `unavailable` with the reason, and is
 * never reported as empty. Only the table itself failing to resolve throws.
 */
export class TableProfile {
    private readonly _instance: ServiceNowInstance;

    public constructor(instance: ServiceNowInstance) {
        this._instance = instance;
    }

    public async describe(table: string, options: TableProfileOptions = {}): Promise<TableProfileResult> {
        const wanted = new Set<TableFacetId>(options.facets ?? FACETS.map(facet => facet.id));
        // One reader for every part: the hierarchy is read once however many parts walk it.
        const reader = new TableReader(this._instance);
        const identity = await new TableHierarchy(this._instance, reader).resolve(table);
        const warnings: TableWarning[] = [...identity.warnings];
        const facets = new Map<TableFacetId, TableFacet>();
        const result: TableProfileResult = { table: identity, facets: [], asOf: new Date().toISOString(), status: 'complete', warnings };
        const unavailable = (id: TableFacetId, error: unknown, sourceTable?: string): void => {
            // Rethrows a policy refusal and a lost session: nothing read after those would be trustworthy.
            const warning = reader.warning(error, sourceTable);
            facets.set(id, { ...this._meta(id), status: 'unavailable', byTable: [], reason: warning.message });
        };
        const categories = [...wanted].filter(isBehavior);

        await Promise.all([
            wanted.has('columns') ? this._columns(table, reader, options, result, facets).catch(error => unavailable('columns', error, 'sys_dictionary')) : undefined,
            wanted.has('acls') ? this._acls(table, reader, options, result, facets).catch(error => unavailable('acls', error, 'sys_security_acl')) : undefined,
            wanted.has('form') ? this._form(table, reader, options, result, facets).catch(error => unavailable('form', error, 'sys_ui_section')) : undefined,
            categories.length ? this._behavior(table, categories, reader, options, result, facets).catch(error => { for (const category of categories) unavailable(category, error); }) : undefined,
            options.records === false ? undefined : this._records(table, result, warnings)
        ]);

        result.facets = FACETS.filter(facet => facets.has(facet.id)).map(facet => facets.get(facet.id));
        if (warnings.length || result.facets.some(facet => facet.status !== 'complete')) result.status = 'partial';
        return result;
    }

    private _meta(id: TableFacetId): { id: TableFacetId; title: string; runs: TableFacetRuns } {
        return FACETS.find(facet => facet.id === id);
    }

    private async _columns(table: string, reader: TableReader, options: TableProfileOptions, result: TableProfileResult, facets: Map<TableFacetId, TableFacet>): Promise<void> {
        const schema = await new EffectiveSchema(this._instance, reader).read(table, { language: options.language, inlineChoices: options.inlineChoices, includeInactive: options.includeInactive });
        result.columns = schema.columns;
        result.warnings.push(...schema.warnings);
        facets.set('columns', {
            ...this._meta('columns'), status: schema.status, total: schema.counts.total, byTable: schema.counts.byTable,
            summary: { mandatory: schema.counts.mandatory, reference: schema.counts.reference, withChoices: schema.counts.withChoices, system: schema.counts.system },
            ...(schema.status === 'partial' ? { reason: schema.warnings.map(warning => warning.message).join(' ') } : {})
        });
    }

    private async _acls(table: string, reader: TableReader, options: TableProfileOptions, result: TableProfileResult, facets: Map<TableFacetId, TableFacet>): Promise<void> {
        const access = await new TableAccessControls(this._instance, reader).read(table, { includeInactive: options.includeInactive });
        result.acls = access.acls;
        result.aclRolesRead = access.rolesRead;
        if (access.wildcard) result.wildcardAcls = access.wildcard;
        if (access.hiddenRoles) result.hiddenRoles = access.hiddenRoles;
        result.warnings.push(...access.warnings);
        facets.set('acls', {
            ...this._meta('acls'), status: access.status, total: access.counts.total, byTable: access.counts.byTable,
            summary: {
                tableLevel: access.counts.tableLevel, fieldLevel: access.counts.fieldLevel, shadowed: access.counts.shadowed,
                // Counted apart, like what is on the global table: they are for every table.
                ...(access.wildcard ? { wildcard: access.wildcard.acls.length + access.wildcard.others } : {})
            },
            ...(access.status === 'partial' ? { reason: access.warnings.map(warning => warning.message).join(' ') } : {})
        });
    }

    private async _form(table: string, reader: TableReader, options: TableProfileOptions, result: TableProfileResult, facets: Map<TableFacetId, TableFacet>): Promise<void> {
        const form = await new TableForm(this._instance, reader).read(table, { view: options.view });
        result.form = form;
        // A view with no sections is a complete answer; only a failed or cut-off read makes the profile partial.
        // A view that does not exist is neither, and has to be said: the form shown would be an empty one. A view that
        // exists and has no sections here is an answer.
        const missingView = form.warnings.filter(warning => warning.code === 'not_found' && warning.sourceTable === 'sys_ui_view');
        if (form.status === 'partial') result.warnings.push(...form.warnings);
        else result.warnings.push(...missingView);
        facets.set('form', {
            ...this._meta('form'), status: form.status, total: form.sections.length,
            byTable: form.sections.length ? [{ table: form.sectionsFrom, count: form.sections.length, inherited: form.inherited }] : [],
            summary: { view: form.view.title, fields: form.fieldCount, otherViews: form.otherViews.map(view => view.title || view.name) },
            ...(form.status === 'partial' ? { reason: form.warnings.map(warning => warning.message).join(' ') } : {})
        });
    }

    private async _behavior(table: string, categories: BehaviorCategory[], reader: TableReader, options: TableProfileOptions, result: TableProfileResult, facets: Map<TableFacetId, TableFacet>): Promise<void> {
        const includeGlobal = options.includeGlobal === true;
        // One call per kind, at the same time. The behaviour reader takes the kinds it is given one after another,
        // and each needs three to ten requests in a row: asked for together they were thirty-odd requests end to
        // end, which on a real instance was four to six seconds of a six-second answer. They share this profile's
        // reader, so the table's hierarchy is still read once.
        // The behaviour reader checks, before it queries a metadata table, that the table has the column it filters
        // on. Read those column lists ahead, all at once: one at a time they were thirty requests of fifty-seven.
        await reader.prime(TableBehaviorDiscovery.sourceTables(categories, { includeInactive: options.includeInactive }));
        const discovery = new TableBehaviorDiscovery(this._instance, reader);
        const [sections, global]: [TableBehaviorResult[], GlobalCounts] = await Promise.all([
            Promise.all(categories.map(category => discovery.discoverTableBehavior(table, {
                categories: [category], includeGlobal, includeInactive: options.includeInactive, limit: BEHAVIOR_LIMIT, maxBytes: BEHAVIOR_BYTES
            }))),
            includeGlobal ? Promise.resolve({}) : this._global(reader, categories, options, result.warnings)
        ]);
        const behavior = { ancestors: sections[0]?.ancestors ?? [], categories: sections.flatMap(section => section.categories) };
        const chain = [table, ...behavior.ancestors];
        const depth = (name: string): number => (chain.indexOf(name) === -1 ? chain.length : chain.indexOf(name));
        const summaries: TableBehaviorSummary[] = [];
        for (const category of behavior.categories) {
            const items = category.items.map(item => this._summarise(category.category, item, table));
            items.sort((a, b) => this._order(a) - this._order(b) || depth(a.table) - depth(b.table) || a.name.localeCompare(b.name));
            summaries.push(...items);
            const facet = this._behaviorFacet(category, items, category.items, chain);
            const notListed = category.category === 'business_rules' ? global.businessRules : category.category === 'ui_actions' ? global.uiActions : undefined;
            if (notListed !== undefined && facet.status !== 'unavailable') {
                facet.summary = { ...facet.summary, globalNotListed: notListed, ...(category.category === 'business_rules' ? { globalWithOperation: global.businessRulesWithOperation ?? 0 } : {}) };
            }
            facets.set(category.category, facet);
        }
        result.behavior = summaries;
    }

    /**
     * How many business rules and UI actions exist on `global`, without listing them. A count that cannot be read
     * is a warning and is left out of the summary: it must not read as "none".
     */
    private async _global(reader: TableReader, categories: BehaviorCategory[], options: TableProfileOptions, warnings: TableWarning[]): Promise<GlobalCounts> {
        const counts: GlobalCounts = {};
        const active = options.includeInactive ? '' : '^active=true';
        const read = async (source: string, column: string, fields: string[]): Promise<Row[] | undefined> => {
            try {
                const result = await reader.readAll(source, `${column}=global${active}`, [column, 'active', ...fields], { max: 2000 });
                if (result.truncated) warnings.push({ code: 'truncated', sourceTable: source, message: `More than 2000 rows of ${source} for every table; the count is a lower bound.` });
                warnings.push(...hiddenRows(result, source, `rows of ${source} for every table`));
                // Checked on the values returned: an instance ignores a query term on a column it does not have.
                return result.rows.filter(row => text(row[column]) === 'global' && (options.includeInactive || flag(row.active) !== false));
            } catch (error) {
                warnings.push(reader.warning(error, source));
                return undefined;
            }
        };
        const [rules, actions] = await Promise.all([
            categories.includes('business_rules') ? read('sys_script', 'collection', ['action_insert', 'action_update', 'action_delete', 'action_query']) : undefined,
            categories.includes('ui_actions') ? read('sys_ui_action', 'table', []) : undefined
        ]);
        if (rules) {
            counts.businessRules = rules.length;
            counts.businessRulesWithOperation = rules.filter(row => ['action_insert', 'action_update', 'action_delete', 'action_query'].some(name => flag(row[name]) === true)).length;
        }
        if (actions) counts.uiActions = actions.length;
        return counts;
    }

    private _behaviorFacet(category: BehaviorCategoryResult, items: TableBehaviorSummary[], raw: BehaviorItem[], chain: string[]): TableFacet {
        const meta = this._meta(category.category);
        // What went wrong, said once: the category's own warnings, then what its items reported.
        const messages = [...new Set([...category.warnings, ...raw.flatMap(item => item.warnings)].map(warning => warning.message))];
        const reason = messages.slice(0, 3).join(' ') + (messages.length > 3 ? ` (and ${messages.length - 3} more)` : '');
        // A read that failed and returned nothing is not "none exist": the discovery reports it as partial with no
        // items, which would print as a zero.
        const failed = category.warnings.some(warning => warning.code !== 'truncated' && warning.code !== 'missing_fields' && warning.code !== 'unresolved');
        if (category.status === 'unavailable' || category.status === 'failed' || (failed && items.length === 0)) {
            return { ...meta, status: 'unavailable', byTable: [], reason: reason || 'This kind could not be read.' };
        }
        const tables = [...new Set([...chain, ...items.map(item => item.table)])];
        const byTable = tables.map((name, index) => ({ table: name, count: items.filter(item => item.table === name).length, inherited: index > 0 }))
            .filter((entry, index) => index === 0 || entry.count > 0);
        const more = Boolean(category.nextCursor);
        const explained = [more ? `More than ${items.length} exist; the first ${items.length} were read.` : '', reason].filter(Boolean).join(' ');
        return {
            ...meta, status: more || category.status === 'partial' ? 'partial' : 'complete', total: items.length, byTable,
            ...(more ? { atLeast: true } : {}),
            ...(explained ? { reason: explained } : {})
        };
    }

    /** Business rules in the order they run: before, after, async, display, then by their order number. */
    private _order(item: TableBehaviorSummary): number {
        if (item.category !== 'business_rules') return 0;
        const when = WHEN_ORDER.indexOf(typeof item.summary.when === 'string' ? item.summary.when : '');
        return (when === -1 ? WHEN_ORDER.length : when) * 1_000_000 + (typeof item.summary.order === 'number' ? item.summary.order : 0);
    }

    private _summarise(category: BehaviorCategory, item: BehaviorItem, table: string): TableBehaviorSummary {
        const config = item.configuration;
        const summary: Record<string, unknown> = {};
        const on = (name: string): boolean | undefined => flag(config[name]);
        const fields = (): Array<Record<string, string>> => (item.related ?? []).map(related => {
            const entry: Record<string, string> = {};
            set(entry, 'field', text(related.configuration.field));
            set(entry, 'mandatory', text(related.configuration.mandatory));
            // The instance calls a read-only field "disabled".
            set(entry, 'readOnly', text(related.configuration.disabled));
            set(entry, 'visible', text(related.configuration.visible));
            return entry;
        }).filter(entry => entry.field);
        switch (category) {
            case 'business_rules': {
                set(summary, 'when', text(config.when));
                const order = Number(text(config.order));
                if (Number.isFinite(order) && text(config.order) !== '') summary.order = order;
                set(summary, 'operations', ['insert', 'update', 'delete', 'query'].filter(operation => on(`action_${operation}`) === true));
                set(summary, 'condition', text(config.filter_condition));
                set(summary, 'scriptCondition', text(config.condition));
                if (on('abort_action') === true) summary.aborts = true;
                break;
            }
            case 'data_policies': {
                set(summary, 'conditions', text(config.conditions));
                for (const [key, name] of [['reverseIfFalse', 'reverse_if_false'], ['enforceUi', 'enforce_ui'], ['applyImportSet', 'apply_import_set'], ['applySoap', 'apply_soap']] as const) {
                    if (on(name) !== undefined) summary[key] = on(name);
                }
                set(summary, 'fields', fields());
                break;
            }
            case 'ui_policies': {
                set(summary, 'conditions', text(config.conditions));
                for (const [key, name] of [['onLoad', 'on_load'], ['reverseIfFalse', 'reverse_if_false'], ['global', 'global'], ['runScripts', 'run_scripts']] as const) {
                    if (on(name) !== undefined) summary[key] = on(name);
                }
                set(summary, 'view', text(config.view));
                set(summary, 'fields', fields());
                break;
            }
            case 'client_scripts': {
                set(summary, 'type', text(config.type));
                set(summary, 'field', text(config.field));
                set(summary, 'uiType', text(config.ui_type));
                set(summary, 'view', text(config.view));
                if (on('global') !== undefined) summary.global = on('global');
                break;
            }
            case 'ui_actions': {
                set(summary, 'actionName', text(config.action_name));
                set(summary, 'condition', text(config.condition));
                if (on('client') !== undefined) summary.client = on('client');
                set(summary, 'form', [['button', 'form_button'], ['link', 'form_link'], ['context menu', 'form_context_menu']].filter(([, name]) => on(name) === true).map(([label]) => label));
                set(summary, 'list', [['button', 'list_button'], ['link', 'list_link'], ['context menu', 'list_context_menu'], ['banner button', 'list_banner_button'], ['choice', 'list_choice']]
                    .filter(([, name]) => on(name) === true).map(([label]) => label));
                break;
            }
            case 'flows': {
                set(summary, 'trigger', text(config.trigger_type) || text(config.type));
                set(summary, 'condition', text(config.condition) || text(config.conditions));
                set(summary, 'on', ['insert', 'update', 'delete'].filter(operation => on(`on_${operation}`) === true));
                break;
            }
            case 'workflows': {
                set(summary, 'condition', text(config.condition));
                break;
            }
            case 'state_models': {
                set(summary, 'stateField', text(config.state_field));
                break;
            }
        }
        const definedOn = item.table || table;
        return { category, name: item.name, table: definedOn, inherited: item.inherited ?? definedOn !== table, active: item.active !== false, reference: item.reference, summary };
    }

    /** How many records the table holds. A table whose data this user cannot read is a warning, not a failure. */
    private async _records(table: string, result: TableProfileResult, warnings: TableWarning[]): Promise<void> {
        try {
            const records: number = await new AggregateQuery(this._instance).count({ table });
            result.records = records;
        } catch (error) {
            if (isPolicyRefusal(error)) throw error;
            const clean: unknown = stripSecretsFromError(error);
            warnings.push({ code: 'request_failed', sourceTable: table, message: `The records of ${table} could not be counted${clean instanceof Error && /Status: 403/.test(clean.message) ? ': this user may not read them' : ''}.` });
        }
    }
}
