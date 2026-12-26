import type { TableAcl } from './TableAccessModels';
import type { TableFormResult } from './TableFormModels';
import type { EffectiveColumn } from './TableModels';
import type { TableBehaviorSummary, TableFacet, TableFacetId, TableProfileResult } from './TableProfileModels';

/**
 * How the text names the way to ask for more. The text ends each part it left out, and its MORE section, with
 * the exact thing to run next; a command line and a tool call spell that differently.
 */
export interface TableProfileWording {
    /** The parts named, in full: `nex table incident --show acls`. `parts` is one part id, or a placeholder. */
    show(table: string, parts: string): string;
    /** The same table with what is defined on `global` listed. */
    includeGlobal(table: string): string;
    /** Script bodies of one behaviour category. */
    scripts(table: string, category: string): string;
    /** A long choice list in full, for a column the caller names. */
    choiceList(table: string): string;
    /** One access control with its condition and script. */
    acl(): string;
    /** The form in another view. */
    view(table: string, view: string): string;
    /** Another table. */
    table(name: string): string;
    /** Where the part names are listed: `part names are in nex table --help`. */
    partsHelp: string;
}

/** Names the options in words. A caller with commands or tools of its own passes its own wording. */
export const PLAIN_WORDING: TableProfileWording = {
    acl: () => 'the access control by its sys_id',
    choiceList: table => `the choice list of a column of ${table}`,
    includeGlobal: table => `${table} with what is defined on global included`,
    partsHelp: 'parts: columns, business_rules, data_policies, acls, flows, workflows, ui_policies, client_scripts, ui_actions, form, state_models',
    scripts: (table, category) => `${category} of ${table} with their scripts`,
    show: (table, parts) => `${table}, showing ${parts}`,
    table: name => name,
    view: (table, view) => `${table} in the view ${view}`
};

/** How a profile is rendered as text. */
export interface TableProfileTextOptions {
    /** How to name the way to ask for more. Default: in words. */
    wording?: TableProfileWording;
    /** The index only. */
    brief?: boolean;
    /** The budget for the whole text, in bytes. Ignored with `show`: the caller asked for those parts. */
    maxBytes?: number;
    /** Only these parts, in full: conditions uncut, every column and field. */
    show?: TableFacetId[];
}

/** What to run next, and what it returns. */
export interface TableProfileNext {
    command: string;
    what: string;
}

/**
 * Inside what Claude Code reads back from a shell command (30,000 characters). A real incident table, with 91
 * columns, 70 business rules, 142 access controls and 15 UI policies, is about 38 KB at one line per item.
 */
export const TABLE_PROFILE_TEXT_BYTES = 28_000;
/**
 * The order in which parts are given room when the lists do not all fit. A part that does not fit falls back to
 * its count line, and the parts after it still get their turn: on a real table two large parts (access controls,
 * UI actions) are what overflow, and dropping the small ones first to make room for them left only the columns.
 * What a record is made of and what rejects or changes a save come first; where a field sits on a form and what
 * buttons it has come last.
 */
const FILL_ORDER: TableFacetId[] = ['columns', 'business_rules', 'data_policies', 'ui_policies', 'client_scripts', 'flows', 'workflows', 'form', 'acls', 'ui_actions', 'state_models'];
/** Above this many, the brief lists the table-level access controls and counts the field-level ones. */
const ACL_BRIEF_LIMIT = 40;
const CONDITION_WIDTH = 100;
const HIDDEN_ROLE = /^[0-9a-f]{32}$/;
const INLINE_CHOICES_WIDTH = 110;

const bytes = (lines: string[]): number => Buffer.byteLength(lines.join('\n'), 'utf8') + 1;
const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;
const cut = (value: string, width: number | undefined): string => {
    // `^EQ` ends every encoded query the condition builder stores; it says nothing.
    const flat = value.replaceAll(/\s+/g, ' ').trim().replace(/\^EQ$/, '');
    return width === undefined || flat.length <= width ? flat : `${flat.slice(0, width - 1)}…`;
};

/** A business rule on `global` with no operation set: it runs on no record and only defines functions. */
const library = (item: TableBehaviorSummary): boolean =>
    item.category === 'business_rules' &&
    item.table === 'global' &&
    !(Array.isArray(item.summary.operations) && item.summary.operations.length > 0) &&
    !(typeof item.summary.when === 'string' && item.summary.when.includes('display'));
const pad = (value: string, width: number): string => (value.length >= width ? `${value} ` : value.padEnd(width));
/** The first few view names; a real table has a dozen. */
const views = (names: string[] | undefined): string => (!names || names.length === 0 ? '' : `${names.slice(0, 4).join(', ')}${names.length > 4 ? `, and ${names.length - 4} more` : ''}`);

/**
 * A table profile as text: a discovery brief of one table.
 *
 * The order is fixed so that a harness which cuts long output loses the least: the index of everything that
 * exists comes first, the commands for more come last, and the lists are in between.
 */
export class TableProfileText {
    /** The commands that return more than the brief does. Every one is a real command with the table filled in. */
    next(profile: TableProfileResult, options: TableProfileTextOptions = {}): TableProfileNext[] {
        const wording = options.wording ?? PLAIN_WORDING;
        const table = profile.table.name;
        const has = (id: TableFacetId): boolean => (profile.facets.find(facet => facet.id === id)?.total ?? 0) > 0;
        const next: TableProfileNext[] = [];
        const scripted = (['business_rules', 'client_scripts', 'ui_actions'] as const).filter(id => has(id));
        if (scripted.length > 0) next.push({ command: wording.scripts(table, scripted[0]), what: 'script bodies; other categories the same way' });
        if (profile.columns?.some(column => column.choices && !column.choices.values)) {
            next.push({ command: wording.choiceList(table), what: 'a long choice list in full' });
        }

        if (has('acls') || profile.wildcardAcls?.acls.length) next.push({ command: wording.acl(), what: 'one access control with its condition and script' });
        const other = profile.form?.otherViews ?? [];
        // Only a view the command can be asked for by name: core accepts letters, digits and underscores.
        const askable = other.filter(view => /^\w+$/.test(view.name));
        if (askable.length > 0) next.push({ command: wording.view(table, askable[0].name), what: `the form in another view: ${views(askable.map(view => view.name))}` });
        for (const parent of profile.table.ancestors.slice(0, 1)) next.push({ command: wording.table(parent.name), what: `the parent table, ${parent.label || parent.name}, on its own` });
        next.push({ command: wording.show(table, '<part,...>'), what: `parts in full, with uncut conditions; ${wording.partsHelp}` });
        return next;
    }

    render(profile: TableProfileResult, options: TableProfileTextOptions = {}): string[] {
        const full = Boolean(options.show && options.show.length > 0);
        const head = [...this.identity(profile), '', ...this.index(profile, options.wording ?? PLAIN_WORDING)];
        if (options.brief) return [...head, '', ...this.more(profile, options)];

        const wanted = full ? options.show : profile.facets.map(facet => facet.id);
        const blocks = new Map<TableFacetId, string[]>();
        for (const id of wanted) {
            const facet = profile.facets.find(candidate => candidate.id === id);
            // A table with no access control of its own can still have the ones named for every table, which then decide.
            const wild = id === 'acls' && (profile.wildcardAcls?.acls.length || profile.wildcardAcls?.others);
            if (!facet || facet.status === 'unavailable' || !(facet.total || wild)) continue;
            const block = this.block(profile, facet, full, options.wording ?? PLAIN_WORDING);
            if (block.length > 0) blocks.set(id, block);
        }

        const tail = this.more(profile, options);
        // The output exactly as it is printed, so that what is measured is what is sent. In the order of the index,
        // whatever order the parts were asked for in.
        const assemble = (listed: Map<TableFacetId, string[]>, left: TableFacet[]): string[] => {
            const lines = [...head];
            for (const facet of profile.facets) {
                const block = listed.get(facet.id);
                if (block) lines.push('', ...block);
            }

            const notListed = this.dropped(profile, left, options);
            if (notListed.length > 0) lines.push('', ...notListed);
            lines.push('', ...tail);
            return lines;
        };

        const budget = options.maxBytes ?? TABLE_PROFILE_TEXT_BYTES;
        if (full || bytes(assemble(blocks, [])) <= budget) return assemble(blocks, []);

        const facetOf = (id: TableFacetId): TableFacet => profile.facets.find(candidate => candidate.id === id);
        const kept = new Map<TableFacetId, string[]>();
        let dropped: TableFacet[] = [];
        // A part that does not fit whole is tried again with only what the table itself defines: on a real
        // change_request, 110 business rules did not fit and were dropped to a count while smaller parts were
        // listed; its own 79 fit. What is left out is a whole, named group (the inherited ones), never a tail.
        const versions = (id: TableFacetId): string[][] => {
            const own = this.ownOnly(profile, facetOf(id), options.wording ?? PLAIN_WORDING);
            return own ? [blocks.get(id), own] : [blocks.get(id)];
        };
        for (const id of FILL_ORDER) {
            if (!blocks.has(id)) continue;
            // Does it fit, with everything still waiting counted as not listed? A part that does not is skipped, and
            // the smaller ones after it still get their turn.
            const waiting = FILL_ORDER.slice(FILL_ORDER.indexOf(id) + 1)
                .filter(other => blocks.has(other))
                .map(other => facetOf(other));
            const fits = versions(id).find(block => bytes(assemble(new Map([...kept, [id, block]]), [...dropped, ...waiting])) <= budget);
            if (fits) kept.set(id, fits);
            else dropped.push(facetOf(id));
        }

        // Counting the waiting parts as not listed is the worst case. Now that it is known which are, a part that was
        // skipped for want of a few bytes may fit after all.
        for (const facet of dropped) {
            const rest = dropped.filter(other => other !== facet);
            const fits = versions(facet.id).find(block => bytes(assemble(new Map([...kept, [facet.id, block]]), rest)) <= budget);
            if (fits) {
                kept.set(facet.id, fits);
                dropped = rest;
            }
        }

        return assemble(kept, dropped);
    }

    private acls(acls: TableAcl[], full: boolean, rolesKnown: boolean): string[] {
        const name = Math.min(Math.max(...acls.map(acl => acl.name.length), 4) + 2, 44);
        const operation = Math.min(Math.max(...acls.map(acl => acl.operation.length), 5) + 2, 32);
        return acls.map(acl => {
            const notes = [
                // A role this user may not read has no name: it is there by sys_id.
                acl.roles.length > 0 ? acl.roles.map(role => (HIDDEN_ROLE.test(role) ? `a role hidden from this user (${role})` : role)).join(', ') : rolesKnown ? 'no role required' : 'roles unknown',
                acl.hasCondition ? 'has a condition' : '',
                acl.hasScript ? 'has a script' : '',
                acl.decisionType && acl.decisionType !== 'allow' ? `decision: ${acl.decisionType}` : '',
                acl.active ? '' : 'inactive',
                acl.shadowed ? `not consulted: ${acl.shadowedBy} takes its place` : '',
                full ? acl.sysId : ''
            ].filter(Boolean);
            return `  ${pad(acl.name, name)}${pad(acl.operation, operation)}${notes.join(' · ')}`;
        });
    }

    /** Whether an access control with no roles listed has none. */
    private rolesKnown(profile: TableProfileResult): boolean {
        return (profile.aclRolesRead ?? 'complete') === 'complete';
    }

    private behavior(items: TableBehaviorSummary[], table: string, full: boolean): string[] {
        const width = full ? undefined : CONDITION_WIDTH;
        const name = Math.min(Math.max(...items.map(item => item.name.length), 4) + 2, 62);
        return items.flatMap(item => {
            const s = item.summary as Record<string, Array<Record<string, string>> | boolean | number | string | string[] | undefined>;
            // Said first, so that an inherited rule is not mistaken for one of the table's own.
            const where = item.table === table ? '' : item.table === 'global' ? 'global' : `from ${item.table}`;
            const text = (key: string): string => (typeof s[key] === 'string' ? cut(s[key], width) : '');
            const list = (key: string): string => (Array.isArray(s[key]) ? (s[key] as string[]).join(', ') : '');
            // A policy's effect on each field, in the words of the form: mandatory, read-only, hidden.
            const effects = (): string =>
                Array.isArray(s.fields)
                    ? (s.fields as Array<Record<string, string>>)
                          .map(field => {
                              const parts = [
                                  field.mandatory === 'true' ? 'mandatory' : field.mandatory === 'false' ? 'not mandatory' : '',
                                  field.readOnly === 'true' ? 'read-only' : field.readOnly === 'false' ? 'editable' : '',
                                  field.visible === 'true' ? 'visible' : field.visible === 'false' ? 'hidden' : ''
                              ].filter(Boolean);
                              return `${field.field}${parts.length > 0 ? ` ${parts.join(' and ')}` : ''}`;
                          })
                          .join('; ')
                    : '';
            let lead = '';
            let notes: string[] = [];
            switch (item.category) {
                case 'business_rules': {
                    // A display rule runs when a form loads and has no operation. Any other rule with none set runs on no
                    // operation: on `global` that is a library of functions other scripts call.
                    lead = pad([text('when').replace('before_display', 'display'), list('operations') || (/display/.test(text('when')) ? '' : '(no operation)')].filter(Boolean).join(' '), 30);
                    notes = [text('condition'), text('scriptCondition') ? `if ${text('scriptCondition')}` : '', s.aborts ? 'aborts the operation' : ''];
                    break;
                }

                case 'client_scripts': {
                    // The field matters to the types that watch one; an onLoad or onSubmit script keeps a stale value there.
                    lead = pad([text('type'), /onchange|oncelledit/i.test(text('type')) ? text('field') : ''].filter(Boolean).join(' '), 30);
                    notes = [text('view') ? `view ${text('view')}` : ''];
                    break;
                }

                case 'data_policies': {
                    const channels = [s.enforceUi ? 'forms' : '', s.applyImportSet ? 'import sets' : '', s.applySoap ? 'SOAP' : ''].filter(Boolean);
                    notes = [text('conditions') ? `when ${text('conditions')}` : 'always', effects(), channels.length > 0 ? `also set to apply to: ${channels.join(', ')}` : ''];
                    break;
                }

                case 'flows': {
                    lead = pad([text('trigger'), list('on')].filter(Boolean).join(' '), 30);
                    notes = [text('condition')];
                    break;
                }

                case 'ui_actions': {
                    notes = [list('form') ? `form ${list('form')}` : '', list('list') ? `list ${list('list')}` : '', text('condition') ? `shown if ${text('condition')}` : ''];
                    break;
                }

                case 'ui_policies': {
                    notes = [
                        text('conditions') ? `when ${text('conditions')}` : 'always',
                        effects(),
                        s.reverseIfFalse === false ? 'not reversed when false' : '',
                        text('view') ? `view ${text('view')}` : ''
                    ];
                    break;
                }

                default: {
                    notes = [text('condition'), text('stateField') ? `state field ${text('stateField')}` : ''];
                }
            }

            const line = `  ${lead}${pad(item.name, name)}${[where, ...notes, item.active ? '' : 'inactive'].filter(Boolean).join(' · ')}`.trimEnd();
            return full ? [line, `      ${item.reference.kind}:${item.reference.sourceTable}:${item.reference.sysId}`] : [line];
        });
    }

    private block(profile: TableProfileResult, facet: TableFacet, full: boolean, wording: TableProfileWording): string[] {
        const table = profile.table.name;
        const where = facet.runs === 'server' ? ' (server)' : facet.runs === 'form' ? ' (form only)' : '';
        const title = `${facet.title.toUpperCase()}${where}`;
        if (facet.id === 'columns') return profile.columns ? [title, ...this.columns(profile.columns, table, full)] : [];
        if (facet.id === 'acls') {
            if (!profile.acls) return [];
            // A real table has over a hundred, nearly all for single fields. The brief lists the ones that decide access
            // to the table and to every field without a rule of its own, and counts the rest.
            const brief = !full && profile.acls.length > ACL_BRIEF_LIMIT;
            const listed = brief ? profile.acls.filter(acl => !acl.shadowed && (acl.field === undefined || acl.field === '*')) : profile.acls;
            const rest = profile.acls.length - listed.length;
            return [
                title,
                ...this.acls(listed, full, this.rolesKnown(profile)),
                ...(rest > 0 ? [`  ${rest} more, for single fields or replaced by a nearer one, are not listed: ${wording.show(table, 'acls')}`] : []),
                ...this.wildcard(profile, full, wording)
            ];
        }

        if (facet.id === 'form')
            return profile.form
                ? [`${title}: ${profile.form.view.title || profile.form.view.name}${profile.form.inherited ? `, shown from ${profile.form.sectionsFrom}` : ''}`, ...this.form(profile.form, full)]
                : [];
        const items = (profile.behavior ?? []).filter(item => item.category === facet.id);
        if (items.length === 0) return [];
        // With --include-global: a global business rule that has an operation set is a rule like any other. One that
        // has none only defines functions; the brief names those on one line, and --show lists each.
        const libraries = full ? [] : items.filter(item => library(item));
        const listed = full ? items : items.filter(item => !library(item));
        return [
            title,
            ...(listed.length > 0 ? this.behavior(listed, table, full) : []),
            ...(libraries.length > 0 ? [`  ${libraries.length} on global with no operation set, which only define functions for other scripts: ${libraries.map(item => item.name).join(', ')}`] : [])
        ];
    }

    private columns(columns: EffectiveColumn[], table: string, full: boolean): string[] {
        const listed = full ? columns : columns.filter(column => !column.system);
        const system = columns.filter(column => column.system);
        const name = Math.min(Math.max(...listed.map(column => column.name.length), 4) + 2, 34);
        const label = Math.min(Math.max(...listed.map(column => column.label.length), 5) + 2, 30);
        const lines: string[] = [];
        for (const owner of new Set(listed.map(column => column.definedOn))) {
            lines.push(`  ${owner === table ? `on ${table}` : `from ${owner}`}`);
            for (const column of listed.filter(candidate => candidate.definedOn === owner)) {
                const type = column.type === 'string' && column.maxLength ? `string(${column.maxLength})` : column.type;
                const { choices } = column;
                const values = choices?.values?.map(choice => (choice.value === choice.label ? choice.value : `${choice.value} ${choice.label}`)).join(' · ');
                const inline = values !== undefined && (full || values.length <= INLINE_CHOICES_WIDTH);
                const notes = [
                    column.reference ? `-> ${column.reference}` : '',
                    column.mandatory ? 'mandatory' : '',
                    column.readOnly ? 'read-only' : '',
                    column.active ? '' : 'inactive',
                    column.default ? `default ${column.default.dynamic ? (/^javascript:/i.test(column.default.value) ? '(script)' : '(dynamic)') : cut(column.default.value, 40)}` : '',
                    column.overriddenOn ? `overridden on ${column.overriddenOn}` : '',
                    choices
                        ? `${choices.kind === 'suggestion' ? 'suggestions, any text allowed: ' : ''}${choices.table === column.definedOn ? '' : `${choices.table}'s list: `}${inline ? values : plural(choices.count, choices.kind === 'suggestion' ? 'suggestion' : 'choice')}${choices.dependsOn ? ` (which are offered depends on ${choices.dependsOn})` : ''}`
                        : ''
                ].filter(Boolean);
                lines.push(`    ${pad(column.name, name)}${pad(cut(column.label, label - 2), label)}${pad(type, 22)}${notes.join(' · ')}`.trimEnd());
            }
        }

        if (!full && system.length > 0) {
            lines.push(
                `  ${plural(system.length, 'system column')} not listed: ${system
                    .slice(0, 6)
                    .map(column => column.name)
                    .join(', ')}${system.length > 6 ? `, and ${system.length - 6} more` : ''}.`
            );
        }

        return lines;
    }

    private dropped(profile: TableProfileResult, dropped: TableFacet[], options: TableProfileTextOptions): string[] {
        if (dropped.length === 0) return [];
        const wording = options.wording ?? PLAIN_WORDING;
        return [
            `NOT LISTED (the output limit is ${options.maxBytes ?? TABLE_PROFILE_TEXT_BYTES} bytes; they exist, and are counted above)`,
            ...dropped.map(facet => `  ${pad(facet.title, 22)}${pad(String(facet.total), 6)}${wording.show(profile.table.name, facet.id)}`)
        ];
    }

    /**
     * A behaviour part with only the items the table itself defines, and a line counting the inherited ones.
     * Undefined when the part is not a behaviour list, or has nothing of its own or nothing inherited.
     */
    private ownOnly(profile: TableProfileResult, facet: TableFacet, wording: TableProfileWording): string[] | undefined {
        const table = profile.table.name;
        const items = (profile.behavior ?? []).filter(item => item.category === facet.id && !library(item));
        const own = items.filter(item => item.table === table);
        if (own.length === 0 || own.length === items.length) return undefined;
        const from = [...new Set(items.filter(item => item.table !== table).map(item => item.table))];
        return [
            `${facet.title.toUpperCase()}${facet.runs === 'server' ? ' (server)' : facet.runs === 'form' ? ' (form only)' : ''}: the ${own.length} defined on ${table}`,
            ...this.behavior(own, table, false),
            `  ${items.length - own.length} more from ${from.join(', ')} apply too and are not listed: ${wording.show(table, facet.id)}`
        ];
    }

    /**
     * The rules named * and *.*. In full, every one. In the brief, only where they decide: an operation for which
     * neither the table nor a parent has a rule of its own.
     */
    private wildcard(profile: TableProfileResult, full: boolean, wording: TableProfileWording): string[] {
        const wild = profile.wildcardAcls;
        if (!wild || (wild.acls.length === 0 && wild.others === 0)) return [];
        const table = profile.table.name;
        const chain = [table, ...profile.table.ancestors.map(parent => parent.name)].join(' or ');
        const decided = [
            wild.tableOperations.length ? `the table: ${wild.tableOperations.join(', ')}` : '',
            wild.fieldOperations.length ? `fields without a rule of their own: ${wild.fieldOperations.join(', ')}` : ''
        ].filter(Boolean);
        const decides = decided.length ? `They decide here for ${decided.join('; ')}` : wild.acls.length === 0 ? 'Each is for one field or field type' : `None decides here: ${table} or a parent has a rule for each operation they cover`;
        const total = wild.acls.length + wild.others;
        // The brief says what they decide in one line: on a real table the list pushed the table's own rules out of the limit.
        if (!full) return [`  ${total}${profile.acls?.length ? ' more' : ''} are for every table (named *) and decide only where ${chain} has no rule of its own. ${decides}. Listed with: ${wording.show(table, 'acls')}`];
        const lines = [`  For every table (rules named * and *.*). One decides only where ${chain} has no rule of its own for the operation:`, `    ${decides}.`];
        lines.push(...this.acls(wild.acls, full, this.rolesKnown(profile)).map(line => `  ${line}`));
        if (wild.others > 0) lines.push(`    Not listed: ${wild.others} named *.<field> or *.[type], for one field or field type on every table.`);
        return lines;
    }

    private form(form: TableFormResult, full: boolean): string[] {
        const off = form.notOnForm?.length
            ? [`  Not on the form, though a section record exists (no form lists it): ${form.notOnForm.map(section => section.caption || '(uncaptioned)').join(', ')}`]
            : [];
        return [...this.sections(form, full), ...off];
    }

    private sections(form: TableFormResult, full: boolean): string[] {
        return form.sections.map((section, index) => {
            const at = (column: string): string =>
                section.elements
                    .filter(element => element.column === column)
                    .map(element => (element.kind === 'field' ? element.name : `(${element.kind})`))
                    .join(', ');
            const parts = [at('left') ? `left: ${at('left')}` : '', at('right') ? `right: ${at('right')}` : '', at('full') ? `full width: ${at('full')}` : ''].filter(Boolean);
            // In full, with the section's sys_id: it is what a caller needs to read or change that section's layout.
            return `  ${index + 1}. ${section.caption || '(main section)'}${full ? `  [${section.sysId}]` : ''}   ${parts.join(' · ') || 'empty'}`;
        });
    }

    private identity(profile: TableProfileResult): string[] {
        const { table } = profile;
        const parents = table.ancestors.map(parent => parent.name);
        const { children } = table;
        const facts = [
            parents.length > 0 ? `extends ${parents.join(' > ')}` : 'extends nothing (a root table)',
            children
                ? children.count === 0
                    ? 'no child tables'
                    : `${plural(children.count, 'child table')}${children.truncated ? ' or more' : ''}: ${children.names.join(', ')}${children.count > children.names.length ? ', ...' : ''}`
                : '',
            table.displayField ? `display field ${table.displayField.name}` : '',
            table.scope?.name ? `scope ${table.scope.name}` : '',
            table.numberPrefix ? `numbers start ${table.numberPrefix}` : '',
            profile.records === undefined ? '' : `${profile.records.toLocaleString('en-US')} ${profile.records === 1 ? 'record' : 'records'}`
        ].filter(Boolean);
        const lines = [`${table.name} — ${table.label || table.name}`, `  ${facts.join(' · ')}`];
        const { access } = table;
        const may = (['read', 'create', 'update', 'delete'] as const).filter(key => access[key] === true);
        const mayNot = (['read', 'create', 'update', 'delete'] as const).filter(key => access[key] === false);
        // Only worth a line when something is restricted: every table open to every scope is the common case.
        if (access.accessibleFrom === 'package_private' || mayNot.length > 0 || access.webServices === false) {
            lines.push(
                `  From other application scopes: ${access.accessibleFrom === 'package_private' ? 'not accessible' : `may ${may.join(', ') || 'do nothing'}${mayNot.length > 0 ? `; may not ${mayNot.join(', ')}` : ''}`}${access.webServices === false ? ' · not reachable through web services (the Table API included)' : ''}`
            );
        }

        return lines;
    }

    private index(profile: TableProfileResult, wording: TableProfileWording): string[] {
        const table = profile.table.name;
        const line = (facet: TableFacet, indent: string): string => {
            const title = pad(`${indent}${facet.title}`, 24);
            if (facet.status === 'unavailable') return `${title}${'?'.padStart(4)}   could not be read: ${facet.reason ?? 'unknown reason'}`;
            const split = facet.byTable
                .filter(entry => entry.count > 0)
                .map(entry => `${entry.count} ${entry.table === table ? `on ${table}` : entry.table === 'global' ? 'global' : `from ${entry.table}`}`);
            const summary = facet.summary ?? {};
            // A summary value as text: a number or a word.
            const s = Object.fromEntries(Object.entries(summary).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : String(value)]));
            const extra =
                facet.id === 'columns'
                    ? [`${s.mandatory} mandatory`, `${s.reference} reference`, `${s.withChoices} with choices`]
                    : facet.id === 'acls'
                      ? [
                            `${s.tableLevel} table-level`,
                            `${s.fieldLevel} field-level`,
                            ...(Number(s.shadowed) > 0 ? [`${s.shadowed} not consulted`] : []),
                            ...(Number(s.wildcard) > 0 ? [`${s.wildcard} more for every table (*)`] : [])
                        ]
                      : facet.id === 'form'
                        ? [`${s.view}`, `${s.fields} fields`, ...(views(summary.otherViews as string[] | undefined) ? [`other views: ${views(summary.otherViews as string[] | undefined)}`] : [])]
                        : // Defined on `global`, which applies to every table: counted here, listed with --include-global.
                          Number(s.globalNotListed) > 0
                          ? [
                                `${s.globalNotListed} more on global, not listed${facet.id === 'business_rules' ? ` (${s.globalWithOperation} with an operation set; the rest only define functions)` : ''}`
                            ]
                          : [];
            const count = `${facet.total ?? 0}${facet.atLeast ? '+' : ''}`.padStart(4);
            const detail = [split.join(', '), extra.join(', ')].filter(Boolean).join(' · ');
            return `${title}${count}   ${detail}${facet.status === 'partial' && facet.reason ? `   (incomplete: ${facet.reason})` : ''}`.trimEnd();
        };

        const group = (runs: TableFacet['runs']): TableFacet[] => profile.facets.filter(facet => facet.runs === runs);
        const hasGlobal = profile.facets.some(facet => Number(facet.summary?.globalNotListed) > 0);
        const lines = ["WHAT EXISTS (active items; an inherited item applies to this table's records too)"];
        for (const facet of group('n/a').filter(candidate => candidate.id === 'columns')) lines.push(line(facet, '  '));
        if (group('server').length > 0) lines.push('  On the server: met by API calls and imports as well as forms', ...group('server').map(facet => line(facet, '    ')));
        if (group('form').length > 0) lines.push('  In a form only: an API call or an import does not meet these', ...group('form').map(facet => line(facet, '    ')));
        for (const facet of group('n/a').filter(candidate => candidate.id !== 'columns')) lines.push(line(facet, '  '));
        if (hasGlobal) lines.push(`  Items on global apply to every table. List them with: ${wording.includeGlobal(table)}`);
        for (const warning of profile.warnings.filter(candidate => !profile.facets.some(facet => facet.reason?.includes(candidate.message)))) lines.push(`  Note: ${warning.message}`);
        return lines;
    }

    private more(profile: TableProfileResult, options: TableProfileTextOptions): string[] {
        const next = this.next(profile, options);
        const width = Math.min(Math.max(...next.map(entry => entry.command.length)) + 3, 78);
        return ['MORE', ...next.map(entry => `  ${pad(entry.command, width)}${entry.what}`)];
    }
}
