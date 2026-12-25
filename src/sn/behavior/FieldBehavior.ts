import { tableHierarchy } from "../internal/TableHierarchy";
import { SYS_ID, TABLE_NAME, TableReader } from "../internal/TableReader";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** Something that makes a field mandatory, read-only or hidden, or the opposite. */
export interface FieldEffect {
    source: "dictionary" | "dictionary_override" | "data_policy" | "ui_policy";
    /** Empty for the dictionary. */
    sysId: string;
    name: string;
    property: "mandatory" | "read_only" | "hidden";
    /** What it sets the property to. */
    value: boolean;
    /**
     * Whether it applies to the record: its condition was tested on the instance. A policy that reverses applies also when
     * its condition is false, with the opposite value. `unknown`: see `reason`.
     */
    applies: "yes" | "no" | "unknown";
    reason: string;
    /** `everywhere`: on forms, and for API calls and imports. `form`, `server`: only there. A view name: only on that form view. */
    where: string;
}

/** One property of a field on a record. */
export interface FieldPropertyState {
    /** On the default form view. `unknown` when something that could change it could not be tested. */
    onForm: "yes" | "no" | "unknown";
    /** For API calls and imports; always `no` for `hidden`. */
    onServer: "yes" | "no" | "unknown";
}

/** Result of {@link FieldBehavior.explain}. */
export interface FieldBehaviorResult {
    table: string;
    record: string;
    field: string;
    type: string;
    /** The table, or the parent, that defines the field. */
    definedOn: string;
    mandatory: FieldPropertyState;
    readOnly: FieldPropertyState;
    hidden: FieldPropertyState;
    /** In the order they take effect. */
    effects: FieldEffect[];
    /** Client scripts that name the field. They can change it too, and were not run. */
    clientScripts: Array<{ sysId: string; name: string; table: string; type: string }>;
    notes: string[];
}

/** Result of {@link FieldBehavior.checkFields}. */
export interface FieldNameCheck {
    table: string;
    /** Names that are no field of the table: the platform ignores them without an error. */
    unknown: Array<{ name: string; suggestions: string[] }>;
    /** Condition fields whose value is display text ("Active = true"): it would be stored, and match nothing. */
    displayConditions: string[];
}

type Property = FieldEffect["property"];
const MAX_POLICIES = 200;

/** Explains why a field is mandatory, read-only or hidden on one record, and checks field names before a write. Reads only. */
export class FieldBehavior {
    private readonly _reader: TableReader;

    /** @param instance The instance that holds the table. */
    public constructor(instance: ServiceNowInstance) {
        this._reader = new TableReader(instance);
    }

    /**
     * @param table The record's own class
     * @throws Error when the record or the field does not exist
     */
    public async explain(table: string, record: string, field: string): Promise<FieldBehaviorResult> {
        if (!TABLE_NAME.test(table ?? "") || !TABLE_NAME.test(field ?? "")) throw new Error("Give a table name and a field name");
        if (!SYS_ID.test(record ?? "")) throw new Error("record must be a 32-character lowercase sys_id");
        const tables = await tableHierarchy(this._reader, table);
        if (!await this._reader.exists(table, record)) throw new Error(`${table} has no record ${record}, or you may not read it.`);
        const columns = await this._reader.rows("sys_dictionary", `nameIN${tables.join(",")}^element=${field}`, "sys_id,name,internal_type,mandatory,read_only", { limit: 50 });
        const column = tables.map(name => columns.find(row => row["name"] === name)).find(Boolean);
        if (!column) throw new Error(`${table} has no field ${field}, or you may not read its dictionary.`);

        const effects: FieldEffect[] = (["mandatory", "read_only"] as const).map(property => ({
            source: "dictionary", sysId: column["sys_id"], name: `${column["name"]}.${field}`, property, value: column[property] === "true", applies: "yes", reason: "it is the field's own setting", where: "everywhere"
        }));
        effects.push(...await this._overrides(tables, field), ...await this._policies("data_policy", table, tables, record, field), ...await this._policies("ui_policy", table, tables, record, field));
        const scripts = (await this._reader.rows("sys_script_client", `tableIN${tables.join(",")}^active=true^field=${field}^ORscriptLIKE${field}`, "sys_id,name,table,type,field,applies_extended,script", { limit: 500 }))
            .filter(row => (row["table"] === table || row["applies_extended"] === "true") && (row["field"] === field || new RegExp(`(^|[^A-Za-z0-9_])${field}(?![A-Za-z0-9_])`).test(row["script"] ?? "")));
        const state = (property: Property): FieldPropertyState => ({ onForm: stateOf(effects, property, true), onServer: property === "hidden" ? "no" : stateOf(effects, property, false) });
        return {
            table, record, field, type: column["internal_type"] ?? "", definedOn: column["name"], mandatory: state("mandatory"), readOnly: state("read_only"), hidden: state("hidden"), effects,
            clientScripts: scripts.map(row => ({ sysId: row["sys_id"], name: row["name"] ?? "", table: row["table"] ?? "", type: row["type"] ?? "" })),
            notes: [
                ...(scripts.length ? [`${scripts.length} client script(s) name the field and can change it on the form; they were not run.`] : []),
                "Access controls can make it read-only or hide it as well: AccessAnalyzer checks those for a user.", "Whether the field is on a form layout at all was not checked."
            ]
        };
    }

    /**
     * Check names and values before they are written: the platform ignores a name that is no field, without an error.
     *
     * @throws Error when the dictionary cannot be read; a write must not be refused because of that
     */
    public async checkFields(table: string, values: Record<string, unknown>): Promise<FieldNameCheck> {
        if (!TABLE_NAME.test(table ?? "")) throw new Error("table must be a table name");
        const tables = await tableHierarchy(this._reader, table), columns = new Map<string, string>();
        for (let offset = 0; ;) {
            const rows = await this._reader.rows("sys_dictionary", `nameIN${tables.join(",")}^elementISNOTEMPTY^ORDERBYsys_id`, "sys_id,element,internal_type", { limit: 1000, offset });
            rows.forEach(row => columns.set(row["element"], row["internal_type"] ?? ""));
            offset += rows.length;
            if (rows.length < 1000) break;
        }
        if (!columns.has("sys_id")) throw new Error(`The dictionary of ${table} cannot be read completely.`);
        const names = Object.keys(values);
        return {
            table,
            unknown: names.filter(name => !columns.has(name)).map(name => ({ name, suggestions: suggestionsFor(name, [...columns.keys()]) })),
            displayConditions: names.filter(name => { const value = values[name]; return columns.get(name) === "conditions" && typeof value === "string" && /^\s*[A-Z][a-z][\w.]*\s|\s\.(?:and|or)\.\s/.test(value); })
        };
    }

    private async _overrides(tables: string[], field: string): Promise<FieldEffect[]> {
        const rows = await this._reader.rows("sys_dictionary_override", `nameIN${tables.join(",")}^element=${field}`, "sys_id,name,mandatory,mandatory_override,read_only,read_only_override", { limit: 50 });
        const nearest = (flag: string): Record<string, string> | undefined => tables.map(name => rows.find(row => row["name"] === name && row[flag] === "true")).find(Boolean);
        return (["mandatory", "read_only"] as const).flatMap((property): FieldEffect[] => {
            const row = nearest(`${property}_override`);
            return row ? [{ source: "dictionary_override", sysId: row["sys_id"], name: `${row["name"]}.${field}`, property, value: row[property] === "true", applies: "yes", reason: "it overrides the field's setting for this table", where: "everywhere" }] : [];
        });
    }

    /** The policies with an action on the field, in the order they run, each tested on the record. */
    private async _policies(source: "data_policy" | "ui_policy", table: string, tables: string[], record: string, field: string): Promise<FieldEffect[]> {
        const ui = source === "ui_policy", [policies, actions, link, on] = ui ? ["sys_ui_policy", "sys_ui_policy_action", "ui_policy", "table"] : ["sys_data_policy2", "sys_data_policy_rule", "sys_data_policy", "model_table"];
        const rows = await this._reader.rows(actions, `field=${field}^${link}.active=true^${link}.${on}IN${tables.join(",")}`, `sys_id,${link},mandatory,disabled${ui ? ",visible" : ""}`, { limit: MAX_POLICIES + 1 });
        if (rows.length > MAX_POLICIES) throw new Error(`More than ${MAX_POLICIES} policies act on the field.`);
        const ids = [...new Set(rows.map(row => row[link]))].filter(id => SYS_ID.test(id));
        if (!ids.length) return [];
        const found = await this._reader.rows(policies, `sys_idIN${ids.join(",")}^active=true${ui ? "^ORDERBYorder" : ""}^ORDERBYsys_id`, `sys_id,short_description,${on},conditions,inherit,reverse_if_false${ui ? ",global,view,order" : ",enforce_ui"}`, { limit: ids.length });
        const effects: FieldEffect[] = [];
        for (const policy of found.filter(entry => entry[on] === table || entry["inherit"] === "true")) {
            const test = await this._matches(table, record, policy["conditions"] ?? ""), reverses = policy["reverse_if_false"] === "true";
            for (const action of rows.filter(row => row[link] === policy["sys_id"])) {
                for (const [column, property] of [["mandatory", "mandatory"], ["disabled", "read_only"], ["visible", "hidden"]] as const) {
                    const set = action[column];
                    if (set !== "true" && set !== "false") continue;
                    const value = property === "hidden" ? set === "false" : set === "true", reversed = test.matches === false && reverses;
                    effects.push({
                        source, sysId: policy["sys_id"], name: policy["short_description"] ?? "", property, value: reversed ? !value : value, applies: test.matches === null ? "unknown" : test.matches || reverses ? "yes" : "no",
                        reason: test.matches === null ? test.why : test.matches ? test.why : `its condition is false${reversed ? ", which reverses it" : ""}`,
                        where: !ui ? policy["enforce_ui"] === "false" ? "server" : "everywhere" : policy["global"] === "false" && policy["view"] ? policy["view"] : "form"
                    });
                }
            }
        }
        return effects;
    }

    /** Whether the record meets a condition: asked of the instance, group by group; null when that cannot tell. */
    private async _matches(table: string, record: string, condition: string): Promise<{ matches: boolean | null; why: string }> {
        const groups = condition.split("^NQ").map(group => group.split("^").filter(term => term && term !== "EQ" && !/^ORDERBY/.test(term)).join("^")).filter(Boolean);
        if (!groups.length) return { matches: true, why: "it has no condition" };
        let untested = "";
        for (const group of groups) {
            if (/javascript:/i.test(group)) untested = "its condition runs a script";
            else if (/CHANGES(?:TO|FROM)?|VALCHANGES/.test(group)) untested = "its condition is about a change, not a state";
            else {
                try {
                    // The sys_id goes last: ^OR in the condition would otherwise reach past it.
                    if ((await this._reader.rows(table, `${group}^sys_id=${record}`, "sys_id", { limit: 1 }))[0]?.["sys_id"] === record) return { matches: true, why: "its condition is true for the record" };
                } catch {
                    untested = "its condition could not be tested";
                }
            }
        }
        return untested ? { matches: null, why: untested } : { matches: false, why: "its condition is false" };
    }
}

/** What the last effect that applies says; unknown when an untested one after it could say otherwise. */
function stateOf(effects: FieldEffect[], property: Property, form: boolean): "yes" | "no" | "unknown" {
    let state: "yes" | "no" | "unknown" = "no";
    for (const effect of effects) {
        if (effect.property !== property || !(effect.where === "everywhere" || effect.where === (form ? "form" : "server"))) continue;
        const value = effect.value ? "yes" : "no";
        if (effect.applies === "yes") state = value;
        else if (effect.applies === "unknown" && value !== state) state = "unknown";
    }
    return state;
}

function suggestionsFor(name: string, columns: string[]): string[] {
    const wanted = name.toLowerCase();
    return columns.filter(column => column.includes(wanted) || wanted.includes(column)).concat(columns.filter(column => column.slice(0, 3) === wanted.slice(0, 3))).filter((column, index, all) => all.indexOf(column) === index).slice(0, 3);
}
