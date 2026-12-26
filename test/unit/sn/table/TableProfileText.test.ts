import { describe, expect, it } from '@jest/globals';
import type { TableFacetId } from '../../../../src/sn/table/TableProfileModels';
import { PLAIN_WORDING, TABLE_PROFILE_TEXT_BYTES, TableProfileText, TableProfileWording } from '../../../../src/sn/table/TableProfileText';
import { incidentProfile } from './fixtures/incidentProfile';

/** A caller's wording: commands of a CLI called nex. The renderer prints whatever it is given. */
const wording = (bin = 'nex'): TableProfileWording => ({
    acl: () => `${bin} acl show <sys_id>`,
    choiceList: table => `${bin} metadata choice get --table ${table} --column <column>`,
    includeGlobal: table => `${bin} table ${table} --include-global`,
    partsHelp: `part names are in ${bin} table --help`,
    scripts: (table, category) => `${bin} behavior ${table} --category ${category} --details scripts`,
    show: (table, parts) => `${bin} table ${table} --show ${parts}`,
    table: name => `${bin} table ${name}`,
    view: (table, view) => `${bin} table ${table} --view ${view}`
});
type Options = { bin?: string; brief?: boolean; maxBytes?: number; show?: TableFacetId[] };
const DEFAULT_MAX_BYTES = TABLE_PROFILE_TEXT_BYTES;
const renderer = new TableProfileText();
const service = {
    next: (profile = incidentProfile(), { bin, ...rest }: Options = {}) => renderer.next(profile, { ...rest, wording: wording(bin) }),
    render: (profile = incidentProfile(), { bin, ...rest }: Options = {}) => renderer.render(profile, { ...rest, wording: wording(bin) })
};
const lines = (options: Options = {}, profile = incidentProfile()): string[] => service.render(profile, options);
const text = (options: Options = {}, profile = incidentProfile()): string => lines(options, profile).join('\n');
const block = (output: string, title: string): string => output.slice(output.indexOf(`\n${title}`)).split('\n\n')[0];

describe('TableProfileText', () => {
    describe('the brief', () => {
        it('opens with the table and where it sits', () => {
            const [name, facts] = lines();
            expect(name).toBe('incident — Incident');
            expect(facts).toBe('  extends task · no child tables · display field number · scope global · numbers start INC · 14,207 records');
        });

        it('puts the index first and the commands for more last, with the lists in between', () => {
            const output = text();
            const order = ['WHAT EXISTS', 'COLUMNS', 'BUSINESS RULES', 'DATA POLICIES', 'ACCESS CONTROLS', 'FLOWS', 'UI POLICIES', 'CLIENT SCRIPTS', 'UI ACTIONS', 'FORM SECTIONS', 'MORE'];
            const positions = order.map(title => output.indexOf(`\n${title}`));
            expect(positions.every(position => position > 0)).toBe(true);
            expect([...positions].sort((a, b) => a - b)).toEqual(positions);
            expect(output.trimEnd().split('\n\n').at(-1)).toMatch(/^MORE\n/);
        });

        it('counts every part, splits each count by table, and prints a real zero', () => {
            const index = block(text(), 'WHAT EXISTS');
            expect(index).toMatch(/Columns +8 {3}3 on incident, 5 from task · 1 mandatory, 1 reference, 3 with choices/);
            expect(index).toMatch(/Business rules +3 {3}2 on incident, 1 from task · 69 more on global, not listed \(2 with an operation set; the rest only define functions\)/);
            expect(index).toMatch(/Data policies +1 {3}1 from task/);
            expect(index).toMatch(/UI actions +1 {3}1 on incident · 45 more on global, not listed/);
            expect(index).toContain('Items on global apply to every table. List them with: nex table incident --include-global');
            expect(index).toMatch(/Workflows \(legacy\) +0$/m);
            expect(index).toMatch(/Access controls +4 {3}3 on incident, 1 from task · 2 table-level, 2 field-level, 1 not consulted/);
            expect(index).toMatch(/Form sections +2 {3}2 on incident · Default view, 4 fields, other views: Self Service, Major incidents/);
        });

        it('groups the parts by where they take effect', () => {
            const index = block(text(), 'WHAT EXISTS').split('\n');
            const server = index.findIndex(line => line.startsWith('  On the server'));
            const form = index.findIndex(line => line.startsWith('  In a form only'));
            const at = (title: string): number => index.findIndex(line => line.trim().startsWith(title));
            for (const title of ['Business rules', 'Data policies', 'Access controls', 'Flows']) expect(at(title)).toBeGreaterThan(server);
            for (const title of ['Business rules', 'Data policies', 'Access controls', 'Flows']) expect(at(title)).toBeLessThan(form);
            for (const title of ['UI policies', 'Client scripts', 'UI actions', 'Form sections']) expect(at(title)).toBeGreaterThan(form);
        });

        it('shows a part that could not be read as unknown, with the reason, never as 0', () => {
            const profile = incidentProfile();
            const rules = profile.facets.find(facet => facet.id === 'business_rules')!;
            Object.assign(rules, { byTable: [], reason: 'Reading sys_script failed (HTTP 403).', status: 'unavailable', total: undefined });
            profile.behavior = profile.behavior!.filter(item => item.category !== 'business_rules');
            const output = text({}, profile);
            expect(output).toMatch(/Business rules +\? {3}could not be read: Reading sys_script failed \(HTTP 403\)\./);
            expect(output).not.toContain('\nBUSINESS RULES');
        });

        it('says when a count is a lower bound or incomplete', () => {
            const profile = incidentProfile();
            Object.assign(
                profile.facets.find(facet => facet.id === 'client_scripts')!,
                { atLeast: true, reason: 'More than 200 exist; the first 200 were read.', status: 'partial', total: 200 }
            );
            expect(text({}, profile)).toMatch(/Client scripts +200\+ {3}1 on incident {3}\(incomplete: More than 200 exist; the first 200 were read\.\)/);
        });
    });

    describe('columns', () => {
        const columns = (): string => block(text(), 'COLUMNS');

        it("lists the table's own columns, then the inherited ones under the table that defines them", () => {
            const output = columns();
            expect(output.indexOf('  on incident')).toBeLessThan(output.indexOf('  from task'));
            expect(output.indexOf('caller_id')).toBeLessThan(output.indexOf('  from task'));
            expect(output.indexOf('close_notes')).toBeGreaterThan(output.indexOf('  from task'));
        });

        it('gives each column its label, type, reference, flags and default', () => {
            const output = columns();
            expect(output).toMatch(/caller_id +Caller id +reference +-> sys_user · mandatory/);
            expect(output).toMatch(/close_notes +Resolution notes +string\(4000\)/);
            expect(output).toMatch(/number +Number +string +read-only · default \(script\)/);
        });

        it('prints a short choice list in full and a long one as a count', () => {
            const output = columns();
            expect(output).toMatch(/hold_reason .* 1 Awaiting Caller · 5 Awaiting Change/);
            expect(output).toMatch(/close_code .* 9 choices/);
        });

        it('says when a child table has its own choice list or override for an inherited column', () => {
            expect(columns()).toMatch(/state +State +integer +default 1 · overridden on incident · incident's list: 1 New · 2 In Progress · 6 Resolved/);
        });

        it('folds the system columns into one line that names them', () => {
            const output = columns();
            expect(output).toContain('2 system columns not listed: sys_created_on, sys_id.');
            expect(output).not.toMatch(/^ +sys_id /m);
        });
    });

    describe('rules, policies and access controls', () => {
        it('gives a business rule when it runs, on what, its condition and whether it aborts, and marks an inherited one', () => {
            const output = block(text(), 'BUSINESS RULES');
            expect(output).toMatch(/^BUSINESS RULES \(server\)/m);
            expect(output).toMatch(/before update +Abort resolve without resolution data +from task · stateCHANGESTO6\^close_notesISEMPTY · aborts the operation/);
            expect(output).toMatch(/before update +Populate resolved by and resolved at +stateCHANGESTO6$/m);
        });

        it('cuts a long condition and marks the cut', () => {
            const autoclose = block(text(), 'BUSINESS RULES')
                .split('\n')
                .find(line => line.includes('Incident autoclose'))!;
            expect(autoclose.endsWith('…')).toBe(true);
            expect(autoclose.length).toBeLessThan(220);
        });

        it('gives a policy its condition and what it does to each field, in the words of the form', () => {
            const output = text();
            expect(block(output, 'UI POLICIES')).toContain('when stateIN6,7 · close_code mandatory; resolved_by read-only');
            expect(block(output, 'UI POLICIES')).toMatch(/^UI POLICIES \(form only\)/m);
            expect(block(output, 'DATA POLICIES')).toContain('from task · when stateIN6,7 · close_notes mandatory · also set to apply to: forms, import sets, SOAP');
        });

        it('gives an access control its operation and roles, and says when a nearer one takes its place', () => {
            const output = block(text(), 'ACCESS CONTROLS');
            expect(output).toMatch(/incident\.\* +write +itil$/m);
            expect(output).toMatch(/incident\.resolved_by +write +incident_manager · has a script/);
            expect(output).toMatch(/task +read +task_reader · not consulted: incident takes its place/);
        });

        it('lays the form out by section and position', () => {
            const output = block(text(), 'FORM SECTIONS');
            expect(output).toContain('FORM SECTIONS (form only): Default view');
            expect(output).toContain('1. (main section)   left: number · right: state · full width: (formatter)');
            expect(output).toContain('2. Resolution Information   left: close_code · full width: close_notes');
        });

        it('never prints a script body or a reference in the brief', () => {
            const output = text();
            expect(output).not.toMatch(/[0-9a-f]{32}/);
        });
    });

    describe('MORE', () => {
        it('names real commands with the table filled in', () => {
            const commands = service.next(incidentProfile()).map(entry => entry.command);
            expect(commands).toEqual([
                'nex behavior incident --category business_rules --details scripts',
                'nex metadata choice get --table incident --column <column>',
                'nex acl show <sys_id>',
                'nex table incident --view ess',
                'nex table task',
                'nex table incident --show <part,...>'
            ]);
        });

        it('only offers a view that can be asked for by name', () => {
            expect(text()).not.toContain('--view "Major incidents"');
            expect(text()).not.toContain('--view Major');
        });

        it('leaves out what does not apply', () => {
            const profile = incidentProfile();
            profile.table.ancestors = [];
            profile.form!.otherViews = [];
            profile.columns = profile.columns!.filter(column => !column.choices || column.choices.values);
            const commands = service.next(profile).map(entry => entry.command);
            expect(commands.some(command => command.includes('--view'))).toBe(false);
            expect(commands).not.toContain('nex table task');
            expect(commands.some(command => command.includes('metadata choice get'))).toBe(false);
        });

        it('uses the binary name it is given', () => {
            expect(service.next(incidentProfile(), { bin: 'snx' }).every(entry => entry.command.startsWith('snx '))).toBe(true);
        });
    });

    describe('--brief', () => {
        it('prints the table, the index and MORE, and no lists', () => {
            const output = text({ brief: true });
            expect(output).toContain('WHAT EXISTS');
            expect(output).toContain('MORE');
            for (const title of ['COLUMNS', 'BUSINESS RULES', 'ACCESS CONTROLS', 'FORM SECTIONS']) expect(output).not.toContain(`\n${title}`);
            expect(output.split('\n').length).toBeLessThan(35);
        });
    });

    describe('--show', () => {
        it('lists only the parts named, in the order of the index', () => {
            const output = text({ show: ['acls', 'business_rules'] });
            expect(output.indexOf('\nBUSINESS RULES')).toBeLessThan(output.indexOf('\nACCESS CONTROLS'));
            expect(output).not.toContain('\nCOLUMNS');
            expect(output).not.toContain('\nUI POLICIES');
        });

        it('does not cut conditions, and gives each item the reference the detail commands take', () => {
            const output = text({ show: ['business_rules'] });
            expect(output).not.toContain('…');
            expect(output).toContain(`business_rules:sys_business_rules:${'3'.padStart(32, '0')}`);
        });

        it('lists the system columns too', () => {
            expect(text({ show: ['columns'] })).toMatch(/^ +sys_id +/m);
        });

        it('ignores the byte limit: the caller asked for these parts', () => {
            const output = text({ maxBytes: 2000, show: ['columns', 'business_rules', 'acls', 'form'] });
            expect(output).not.toContain('NOT LISTED');
            expect(output).toContain('\nFORM SECTIONS');
        });
    });

    describe('the byte limit', () => {
        it('is 28000 by default, and the sample table fits', () => {
            expect(DEFAULT_MAX_BYTES).toBe(28_000);
            expect(Buffer.byteLength(text())).toBeLessThan(DEFAULT_MAX_BYTES);
            expect(text()).not.toContain('NOT LISTED');
        });

        it('lists everything when everything fits exactly', () => {
            const full = text();
            expect(text({ maxBytes: Buffer.byteLength(full) + 1 })).toBe(full);
        });

        it('stays inside the limit, and never cuts a list part-way', () => {
            const full = text();
            const limit = Buffer.byteLength(full) - 100;
            const tight = text({ maxBytes: limit });
            expect(Buffer.byteLength(tight)).toBeLessThanOrEqual(limit);
            expect(tight).toContain('NOT LISTED');
            // Whatever is still listed is whole.
            for (const title of ['COLUMNS', 'BUSINESS RULES', 'DATA POLICIES', 'ACCESS CONTROLS', 'UI POLICIES', 'FORM SECTIONS']) {
                if (tight.includes(`\n${title}`)) expect(block(tight, title)).toBe(block(full, title));
            }
        });

        it('gives the columns room first', () => {
            const full = text();
            const limit = Buffer.byteLength(text({ brief: true })) + Buffer.byteLength(block(full, 'COLUMNS')) + 750;
            const output = text({ maxBytes: limit });
            expect(Buffer.byteLength(output)).toBeLessThanOrEqual(limit);
            expect(block(output, 'COLUMNS')).toBe(block(full, 'COLUMNS'));
        });

        it('skips a part that does not fit and still lists the smaller ones after it', () => {
            // Seen on a real incident table: 142 access controls and 92 UI actions overflowed, and dropping the small
            // parts first to make room for them left only the columns.
            const profile = incidentProfile();
            const acl = profile.acls![0];
            profile.acls = Array.from({ length: 39 }, (_unused, index) => ({
                ...acl,
                name: `incident.field_with_a_long_name_${index}`,
                field: `field_with_a_long_name_${index}`,
                roles: ['a_role_with_a_long_name', 'another_role']
            }));
            profile.facets.find(facet => facet.id === 'acls')!.total = 39;
            const everything = text({ maxBytes: 1_000_000 }, profile);
            const without = Buffer.byteLength(everything) - Buffer.byteLength(block(everything, 'ACCESS CONTROLS'));
            const output = text({ maxBytes: without + 300 }, profile);
            expect(output).not.toContain('\nACCESS CONTROLS');
            expect(output).toContain('\nFORM SECTIONS');
            expect(output).toContain('\nUI POLICIES');
            expect(block(output, 'NOT LISTED')).toMatch(/Access controls +39 +nex table incident --show acls/);
        });

        it('says what it left out, how many there are, and the command that lists them', () => {
            const tight = text({ maxBytes: Buffer.byteLength(text()) - 100 });
            const notListed = block(tight, 'NOT LISTED');
            expect(notListed).toMatch(/^NOT LISTED \(the output limit is \d+ bytes; they exist, and are counted above\)/m);
            expect(notListed).toMatch(/^ {2}[A-Z][A-Za-z ()]+ +\d+ +nex table incident --show [a-z_]+$/m);
        });

        it('keeps the index and MORE whatever the limit: at the smallest one every list is dropped and counted', () => {
            const tiny = text({ maxBytes: 2000 });
            expect(tiny).toContain('WHAT EXISTS');
            expect(tiny).toContain('\nMORE');
            for (const title of ['COLUMNS', 'BUSINESS RULES', 'ACCESS CONTROLS']) expect(tiny).not.toContain(`\n${title}`);
            expect(block(tiny, 'NOT LISTED')).toMatch(/Columns +8 +nex table incident --show columns/);
            expect(Buffer.byteLength(tiny)).toBeLessThanOrEqual(3600);
        });

        it('stays inside the limit for a table with thousands of items', () => {
            const profile = incidentProfile();
            const rule = profile.behavior!.find(item => item.category === 'business_rules')!;
            profile.behavior = [...profile.behavior!, ...Array.from({ length: 400 }, (_unused, index) => ({ ...rule, name: `Generated rule ${index}` }))];
            profile.facets.find(facet => facet.id === 'business_rules')!.total = 403;
            const output = text({}, profile);
            expect(Buffer.byteLength(output)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
            expect(output).toMatch(/Business rules +403 +nex table incident --show business_rules/);
            expect(output).toContain('\nCOLUMNS');
        });
    });

    describe('access controls on a table that has many', () => {
        const many = () => {
            const profile = incidentProfile();
            const base = profile.acls![1];
            profile.acls = [profile.acls![0], profile.acls![1], ...Array.from({ length: 60 }, (_unused, index) => ({ ...base, field: `f${index}`, name: `incident.f${index}` }))];
            return profile;
        };

        it('lists the table-level ones and the one for every field, and counts the rest with the command that lists them', () => {
            const output = block(text({}, many()), 'ACCESS CONTROLS');
            expect(output).toMatch(/incident +read +itil, sn_incident_read/);
            expect(output).toMatch(/incident\.\* +write +itil/);
            expect(output).not.toContain('incident.f7');
            expect(output).toContain('60 more, for single fields or replaced by a nearer one, are not listed: nex table incident --show acls');
        });

        it('lists every one with --show', () => {
            expect(text({ show: ['acls'] }, many())).toContain('incident.f59');
        });
    });

    describe('what is defined on global', () => {
        const withGlobal = () => {
            const profile = incidentProfile();
            const rule = profile.behavior!.find(item => item.category === 'business_rules')!;
            profile.behavior!.push(
                { ...rule, inherited: true, name: 'global events', summary: { operations: ['insert', 'update'], when: 'after' }, table: 'global' },
                { ...rule, inherited: true, name: 'getMyApprovals', summary: { when: 'before' }, table: 'global' },
                { ...rule, inherited: true, name: 'String functions', summary: { when: 'after' }, table: 'global' }
            );
            const facet = profile.facets.find(candidate => candidate.id === 'business_rules')!;
            Object.assign(facet, { byTable: [...facet.byTable, { count: 3, inherited: true, table: 'global' }], summary: undefined, total: 6 });
            return profile;
        };

        it('lists a global rule that has an operation like any other, and names the function libraries on one line', () => {
            const output = block(text({}, withGlobal()), 'BUSINESS RULES');
            expect(output).toMatch(/after insert, update +global events +global/);
            expect(output).toContain('2 on global with no operation set, which only define functions for other scripts: getMyApprovals, String functions');
            expect(output).not.toMatch(/\(no operation\) +getMyApprovals/);
        });

        it('lists each of them with --show', () => {
            expect(text({ show: ['business_rules'] }, withGlobal())).toMatch(/before \(no operation\) +getMyApprovals/);
        });

        it('counts them by table in the index, with no "not listed" note', () => {
            const index = block(text({}, withGlobal()), 'WHAT EXISTS');
            expect(index).toMatch(/Business rules +6 {3}2 on incident, 1 from task, 3 global/);
            expect(index).not.toMatch(/Business rules.*not listed/);
        });
    });

    describe('choices', () => {
        it('says when a list only suggests, and when what is offered depends on another column', () => {
            const profile = incidentProfile();
            profile.columns!.find(column => column.name === 'close_notes')!.choices = {
                count: 2,
                kind: 'suggestion',
                table: 'task',
                values: [
                    { label: 'Fixed', value: 'Fixed' },
                    { label: 'Replaced', value: 'Replaced' }
                ]
            };
            profile.columns!.find(column => column.name === 'hold_reason')!.choices!.dependsOn = 'state';
            const output = block(text({}, profile), 'COLUMNS');
            expect(output).toMatch(/close_notes .* suggestions, any text allowed: Fixed · Replaced/);
            expect(output).toMatch(/hold_reason .* 1 Awaiting Caller · 5 Awaiting Change \(which are offered depends on state\)/);
        });
    });

    describe('access from other scopes', () => {
        it('is not mentioned when nothing is restricted', () => {
            expect(text()).not.toContain('From other application scopes');
        });

        it('is said when the table is closed to other scopes or to web services', () => {
            const profile = incidentProfile();
            profile.table.access = { accessibleFrom: 'public', create: false, delete: false, read: true, update: false, webServices: false };
            expect(text({}, profile)).toContain('From other application scopes: may read; may not create, update, delete · not reachable through web services (the Table API included)');
            profile.table.access = { accessibleFrom: 'package_private' };
            expect(text({}, profile)).toContain('From other application scopes: not accessible');
        });
    });

    describe('a list that does not fit', () => {
        // Seen on a real change_request: 110 business rules, 79 of its own and 31 from task, did not fit the limit
        // and were dropped to a count while smaller parts were listed.
        const heavy = () => {
            const profile = incidentProfile();
            const rule = profile.behavior!.find(item => item.category === 'business_rules')!;
            const many = (table: string, count: number) =>
                Array.from({ length: count }, (_unused, index) => ({
                    ...rule,
                    name: `${table} rule ${String(index).padStart(3, '0')} with a long descriptive name`,
                    table,
                    inherited: table !== 'incident'
                }));
            profile.behavior = [...profile.behavior!.filter(item => item.category !== 'business_rules'), ...many('incident', 20), ...many('task', 60)];
            Object.assign(
                profile.facets.find(facet => facet.id === 'business_rules')!,
                {
                    total: 80,
                    byTable: [
                        { table: 'incident', count: 20, inherited: false },
                        { table: 'task', count: 60, inherited: true }
                    ]
                }
            );
            return profile;
        };
        const sizes = () => {
            const everything = text({ maxBytes: 1_000_000 }, heavy());
            const rules = block(everything, 'BUSINESS RULES');
            return { everything: Buffer.byteLength(everything), rules: Buffer.byteLength(rules) };
        };

        it('lists what the table itself defines and counts the inherited ones, with the call that lists them', () => {
            const { everything, rules } = sizes();
            const limit = everything - Math.round(rules / 2);
            const output = text({ maxBytes: limit }, heavy());
            expect(Buffer.byteLength(output)).toBeLessThanOrEqual(limit);
            const listed = block(output, 'BUSINESS RULES');
            expect(listed).toMatch(/^\nBUSINESS RULES \(server\): the 20 defined on incident\n/);
            expect(listed).toContain('incident rule 019');
            expect(listed).not.toContain('task rule 000');
            expect(listed).toContain('60 more from task apply too and are not listed: nex table incident --show business_rules');
            // It is not also in NOT LISTED: it is listed, in part, and says which part.
            expect(output).not.toMatch(/NOT LISTED[\s\S]*Business rules/);
        });

        it('lists the whole list when it fits', () => {
            const output = text({ maxBytes: 1_000_000 }, heavy());
            expect(block(output, 'BUSINESS RULES')).toContain('task rule 059');
            expect(output).not.toContain('apply too and are not listed');
        });

        it("falls back to the count when even the table's own do not fit", () => {
            const output = text({ maxBytes: 3500 }, heavy());
            expect(output).not.toContain('\nBUSINESS RULES');
            expect(block(output, 'NOT LISTED')).toMatch(/Business rules +80 +nex table incident --show business_rules/);
        });

        it('has no such fallback for a list with nothing inherited', () => {
            const profile = heavy();
            profile.behavior = profile.behavior!.filter(item => !(item.category === 'business_rules' && item.table === 'task'));
            const { everything, rules } = {
                everything: Buffer.byteLength(text({ maxBytes: 1_000_000 }, profile)),
                rules: Buffer.byteLength(block(text({ maxBytes: 1_000_000 }, profile), 'BUSINESS RULES'))
            };
            const output = text({ maxBytes: everything - Math.round(rules / 2) }, profile);
            expect(output).not.toContain('apply too and are not listed');
        });
    });

    describe('rules for every table, hidden roles and sections no form lists', () => {
        const withWildcard = () => {
            const profile = incidentProfile();
            const base = profile.acls![0];
            profile.wildcardAcls = {
                acls: [
                    { ...base, name: '*', table: '*', inherited: true, operation: 'read', roles: ['snc_internal'], shadowed: true, shadowedBy: 'incident' },
                    { ...base, name: '*', table: '*', inherited: true, operation: 'delete', roles: ['admin'], shadowed: false, shadowedBy: undefined },
                    { ...base, name: '*.*', table: '*', field: '*', inherited: true, operation: 'create', roles: [], shadowed: false, shadowedBy: undefined }
                ],
                tableOperations: ['delete'],
                fieldOperations: ['create'],
                others: 248
            };
            Object.assign(profile.facets.find(facet => facet.id === 'acls')!.summary!, { wildcard: 251 });
            return profile;
        };

        it('counts the rules for every table apart in the index', () => {
            expect(block(text({}, withWildcard()), 'WHAT EXISTS')).toMatch(/Access controls +4 .* 251 more for every table \(\*\)/);
        });

        it('says in one line of the brief how many there are, when one decides, and what lists them', () => {
            const output = block(text({}, withWildcard()), 'ACCESS CONTROLS');
            expect(output).toContain(
                '  251 more are for every table (named *) and decide only where incident or task has no rule of its own. They decide here for the table: delete; fields without a rule of their own: create. Listed with: nex table incident --show acls'
            );
            // The brief does not list them: on a real table the list pushed the table's own rules out of the limit.
            expect(output).not.toMatch(/\* +delete +admin/);
        });

        it('lists every * rule with --show, with the ones that are not consulted marked, and counts the rest', () => {
            const output = text({ show: ['acls'] }, withWildcard());
            expect(output).toContain('For every table (rules named * and *.*). One decides only where incident or task has no rule of its own for the operation:');
            expect(output).toContain('They decide here for the table: delete; fields without a rule of their own: create.');
            expect(output).toMatch(/\* +delete +admin/);
            expect(output).toMatch(/\*\.\* +create +no role required/);
            expect(output).toMatch(/\* +read +snc_internal · not consulted: incident takes its place/);
            expect(output).toContain('Not listed: 248 named *.<field> or *.[type], for one field or field type on every table.');
        });

        it('says so when no * rule decides for the table', () => {
            const profile = withWildcard();
            profile.wildcardAcls!.acls.forEach(entry => Object.assign(entry, { shadowed: true, shadowedBy: 'incident' }));
            Object.assign(profile.wildcardAcls!, { tableOperations: [], fieldOperations: [] });
            expect(block(text({}, profile), 'ACCESS CONTROLS')).toContain('None decides here: incident or a parent has a rule for each operation they cover. Listed with');
        });

        it('prints nothing about * rules when there are none, or when they were not read', () => {
            expect(text()).not.toContain('For every table');
            const none = incidentProfile();
            none.wildcardAcls = { acls: [], tableOperations: [], fieldOperations: [], others: 0 };
            expect(text({}, none)).not.toContain('For every table');
        });

        it.each(['failed', 'partial'] as const)('says the roles are unknown, not that none is required, when reading them %s', read => {
            const profile = withWildcard();
            profile.acls!.forEach(entry => { entry.roles = []; });
            expect(block(text({}, profile), 'ACCESS CONTROLS')).toContain('no role required');
            profile.aclRolesRead = read;
            for (const show of [undefined, ['acls'] as TableFacetId[]]) {
                const output = block(text({ show }, profile), 'ACCESS CONTROLS');
                expect(output).toContain('roles unknown');
                expect(output).not.toContain('no role required');
            }
            // The * rules, with every one listed.
            expect(block(text({ show: ['acls'] }, profile), 'ACCESS CONTROLS')).toMatch(/\*\.\* +create +roles unknown/);
            // Roles that were read are still named.
            profile.acls![0].roles = ['itil'];
            expect(block(text({}, profile), 'ACCESS CONTROLS')).toContain('itil');
        });

        it('shows the * rules of a table that has no access control of its own or inherited', () => {
            const profile = withWildcard();
            profile.acls = [];
            Object.assign(profile.facets.find(facet => facet.id === 'acls')!, { total: 0, byTable: [] });
            expect(block(text({}, profile), 'ACCESS CONTROLS')).toContain('  251 are for every table (named *) and decide only where');
            expect(block(text({ show: ['acls'] }, profile), 'ACCESS CONTROLS')).toMatch(/\* +delete +admin/);
            expect(text({}, profile)).toContain('nex acl show <sys_id>');
            // Only rules for one field or field type: none of them is said to be replaced by one of the table's.
            Object.assign(profile.wildcardAcls!, { acls: [], tableOperations: [], fieldOperations: [] });
            expect(block(text({}, profile), 'ACCESS CONTROLS')).toContain('Each is for one field or field type.');
        });

        it('says a role is hidden from the user where it has only a sys_id', () => {
            const profile = incidentProfile();
            profile.acls![0].roles = ['b05947ca0a0a0aa700fdef030c6bca07', 'itil'];
            expect(block(text({}, profile), 'ACCESS CONTROLS')).toContain('a role hidden from this user (b05947ca0a0a0aa700fdef030c6bca07), itil');
        });

        it('gives each section its sys_id with --show form, and not in the brief', () => {
            const profile = incidentProfile();
            const sysId = profile.form!.sections[0].sysId;
            expect(text({ show: ['form'] }, profile)).toContain(`[${sysId}]`);
            expect(text({}, profile)).not.toContain(`[${sysId}]`);
        });

        it('names a section that has a record and is on no form, apart from the sections', () => {
            const profile = incidentProfile();
            profile.form!.notOnForm = [{ sysId: 'c'.repeat(32), caption: 'Advisory Board' }];
            const output = block(text({}, profile), 'FORM SECTIONS');
            expect(output).toContain('Not on the form, though a section record exists (no form lists it): Advisory Board');
            expect(output).not.toMatch(/\d\. Advisory Board/);
        });
    });

    describe('wording', () => {
        it("names the way to ask for more in the caller's words, wherever the text points onward", () => {
            const tool: TableProfileWording = {
                ...PLAIN_WORDING,
                includeGlobal: table => `describe_table {table: "${table}", include_global: true}`,
                show: (table, parts) => `describe_table {table: "${table}", show: ["${parts}"]}`
            };
            const output = renderer.render(incidentProfile(), { maxBytes: 2500, wording: tool }).join('\n');
            expect(output).toContain('describe_table {table: "incident", include_global: true}');
            expect(output).toMatch(/Access controls +4 +describe_table \{table: "incident", show: \["acls"\]\}/);
            expect(output).not.toContain('nex ');
        });

        it('names the options in words when the caller gives none', () => {
            const output = renderer.render(incidentProfile()).join('\n');
            expect(output).toContain('incident with what is defined on global included');
            expect(output).not.toContain('nex ');
            expect(renderer.next(incidentProfile()).map(entry => entry.command)).toContain('task');
        });
    });
});
