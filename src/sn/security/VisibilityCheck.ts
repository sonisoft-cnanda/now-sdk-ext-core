import { exactMatchQueryProblem } from "../flow/authoring/FlowAuthoringModels";
import { SYS_ID, TableReader } from "../internal/TableReader";
import { MarkerScriptRunner } from "../script/internal/MarkerScriptRunner";
import type { ServiceNowInstance } from "../ServiceNowInstance";

/** One active user criteria record, and whether the user meets it. */
export interface CriteriaMatch {
    sysId: string;
    name: string;
    /** Null when its script failed; the platform then counts it as not met. */
    matches: boolean | null;
}

/** Result of {@link VisibilityCheck.catalogItem}. */
export interface CatalogItemVisibility {
    user: { sysId: string; userName: string };
    item: { sysId: string; name: string; active: boolean };
    /** The platform's own answer. */
    visible: boolean;
    availableFor: CriteriaMatch[];
    /** Meeting one of these hides the item, whatever `availableFor` says. */
    notAvailableFor: CriteriaMatch[];
    notes: string[];
}

/** The criteria lists of a knowledge base or article. */
export interface KnowledgeCriteria {
    canRead: CriteriaMatch[];
    cannotRead: CriteriaMatch[];
    canContribute: CriteriaMatch[];
    cannotContribute: CriteriaMatch[];
}

/** Result of {@link VisibilityCheck.knowledge}. */
export interface KnowledgeVisibility {
    user: { sysId: string; userName: string };
    knowledgeBase: { sysId: string; title: string; active: boolean };
    /** Null when a knowledge base was asked about. */
    article: { sysId: string; number: string; title: string; state: string } | null;
    /** The answer of the platform's own User Criteria Diagnostics. `contribute` includes reading. */
    access: "contribute" | "read" | "none";
    /** The user owns or manages the knowledge base, or is an administrator, so criteria are not asked. */
    byRole: boolean;
    baseCriteria: KnowledgeCriteria;
    /** Criteria on the article itself. */
    articleCriteria: Pick<KnowledgeCriteria, "canRead" | "cannotRead"> | null;
    notes: string[];
}

const MARKER = "NEX_VISIBLE:";
const MAX_CRITERIA = 100;

interface RawCriterion {
    id: string;
    name: string;
}
interface Envelope {
    visible?: unknown;
    summary?: unknown;
    lists?: Record<string, RawCriterion[]>;
    matched?: unknown;
}

/**
 * Says whether a user can see a catalog item, a knowledge base or an article, and which user criteria decide it. The
 * platform's own checks give the answer. Changes nothing. Needs `execute` and the admin role.
 */
export class VisibilityCheck {
    private readonly _reader: TableReader;

    /** @param _instance The instance to ask; its own user must be an administrator. */
    public constructor(private readonly _instance: ServiceNowInstance) {
        this._reader = new TableReader(_instance);
    }

    /**
     * @param item sys_id or exact name of a catalog item
     * @param user sys_id or exact user name
     */
    public async catalogItem(item: string, user: string): Promise<CatalogItemVisibility> {
        const who = await this._one("sys_user", "user_name", user, "sys_id,user_name"), what = await this._one("sc_cat_item", "name", item, "sys_id,name,active");
        const [envelope, criteria] = await this._ask(who["sys_id"], what["sys_id"], `
  out.visible = GlideappCatalogItem.get(ID).canViewCheck(false, null, GlideUser.getUserByID(USER)) == true;
  out.lists.availableFor = linked('sc_cat_item_user_criteria_mtom', 'sc_cat_item');
  out.lists.notAvailableFor = linked('sc_cat_item_user_criteria_no_mtom', 'sc_cat_item');`);
        if (typeof envelope.visible !== "boolean") throw new Error("The instance gave no usable answer about the catalog item.");
        const availableFor = criteria("availableFor"), notAvailableFor = criteria("notAvailableFor"), { visible } = envelope, active = what["active"] === "true";
        const byCriteria = !notAvailableFor.some(entry => entry.matches) && (!availableFor.length || availableFor.some(entry => entry.matches));
        return {
            user: { sysId: who["sys_id"], userName: who["user_name"] }, item: { sysId: what["sys_id"], name: what["name"], active }, visible, availableFor, notAvailableFor,
            notes: [
                ...(!active ? ["The item is not active, so it is not in the catalog for anyone."] : []),
                ...(!visible && notAvailableFor.some(entry => entry.matches) ? ["The user meets a criterion under Not available for, which goes before Available for."] : []),
                ...(!visible && availableFor.length && !availableFor.some(entry => entry.matches) ? ["The user meets no criterion under Available for."] : []),
                ...(byCriteria !== visible ? [`User criteria alone would ${byCriteria ? "show" : "hide"} it, so something else decides: ${visible ? "for example the admin or catalog_admin role" : "for example roles on the item, or its catalog and category"}.`] : []),
                ...failedNote([...availableFor, ...notAvailableFor])
            ]
        };
    }

    /**
     * @param target The article, by number or sys_id, or the knowledge base, by title or sys_id
     * @param user sys_id or exact user name
     */
    public async knowledge(target: { article: string } | { knowledgeBase: string }, user: string): Promise<KnowledgeVisibility> {
        const who = await this._one("sys_user", "user_name", user, "sys_id,user_name");
        const article = "article" in target ? await this._article(target.article) : undefined;
        const base = await this._one("kb_knowledge_base", "title", article ? article["kb_knowledge_base"] : (target as { knowledgeBase: string }).knowledgeBase, "sys_id,title,active");
        const [envelope, criteria] = await this._ask(who["sys_id"], base["sys_id"], `
  out.summary = new KBDiagnostics(${article ? "true" : "false"}, USER, ${MarkerScriptRunner.literal(article?.["sys_id"] ?? base["sys_id"])}).getDiagnostics().summary;
  out.lists.canRead = linked('kb_uc_can_read_mtom', 'kb_knowledge_base');
  out.lists.cannotRead = linked('kb_uc_cannot_read_mtom', 'kb_knowledge_base');
  out.lists.canContribute = linked('kb_uc_can_contribute_mtom', 'kb_knowledge_base');
  out.lists.cannotContribute = linked('kb_uc_cannot_contribute_mtom', 'kb_knowledge_base');${article ? `
  out.lists.articleCanRead = listed(${MarkerScriptRunner.literal(article["can_read_user_criteria"] ?? "")});
  out.lists.articleCannotRead = listed(${MarkerScriptRunner.literal(article["cannot_read_user_criteria"] ?? "")});` : ""}`);
        const summary = Number(envelope.summary);
        if (envelope.summary === undefined || envelope.summary === null || !Number.isInteger(summary) || summary < 0 || summary > 5) throw new Error("The platform's knowledge diagnostics gave no usable answer.");
        const access = summary === 0 || summary === 2 ? "contribute" : summary === 1 ? "read" : "none", state = article?.["workflow_state"] ?? "";
        const baseCriteria = { canRead: criteria("canRead"), cannotRead: criteria("cannotRead"), canContribute: criteria("canContribute"), cannotContribute: criteria("cannotContribute") };
        const articleCriteria = article ? { canRead: criteria("articleCanRead"), cannotRead: criteria("articleCannotRead") } : null;
        const all = [...Object.values(baseCriteria).flat(), ...Object.values(articleCriteria ?? {}).flat()];
        return {
            user: { sysId: who["sys_id"], userName: who["user_name"] }, knowledgeBase: { sysId: base["sys_id"], title: base["title"], active: base["active"] === "true" },
            article: article ? { sysId: article["sys_id"], number: article["number"], title: article["short_description"], state } : null, access, byRole: summary === 0, baseCriteria, articleCriteria,
            notes: [
                ...(summary === 5 ? ["The knowledge base belongs to another domain than the user."] : []),
                ...(access === "none" && [...baseCriteria.cannotRead, ...(articleCriteria?.cannotRead ?? [])].some(entry => entry.matches) ? ["The user meets a Cannot read criterion, which goes before all others."] : []),
                ...(access === "none" && ![...baseCriteria.canRead, ...baseCriteria.canContribute].length ? ["The knowledge base has no Can read or Can contribute criteria. Whether that opens or closes it is a setting of the instance."] : []),
                ...(article && state !== "published" && access !== "contribute" ? [`The article is in state "${state}"; readers see published articles.`] : []),
                ...(article?.["roles"] ? [`The article also asks for one of the roles ${article["roles"]}, which these diagnostics do not check.`] : []),
                "Access controls can still refuse it: AccessAnalyzer checks those.", ...failedNote(all)
            ]
        };
    }

    /** Run the checks for a user, and give the envelope with a reader of its criteria lists. */
    private async _ask(user: string, id: string, checks: string): Promise<[Envelope, (list: string) => CriteriaMatch[]]> {
        const script = `(function () {
  var USER = ${MarkerScriptRunner.literal(user)}, ID = ${MarkerScriptRunner.literal(id)}, out = { lists: {}, matched: [] }, all = [];
  function add(rows, id, name) {
    if (rows.length > ${MAX_CRITERIA}) return;
    rows.push({ id: String(id), name: String(name) });
    all.push(String(id));
  }
  function linked(table, field) {
    var rows = [], link = new GlideRecord(table);
    link.addQuery(field, ID);
    link.addNotNullQuery('user_criteria');
    link.addQuery('user_criteria.active', true);
    link.orderBy('user_criteria.name');
    link.setLimit(${MAX_CRITERIA + 1});
    link.query();
    while (link.next()) add(rows, link.getValue('user_criteria'), link.getDisplayValue('user_criteria'));
    return rows;
  }
  function listed(ids) {
    var rows = [], criteria = new GlideRecord('user_criteria');
    if (!ids) return rows;
    criteria.addQuery('sys_id', 'IN', ids);
    criteria.addQuery('active', true);
    criteria.orderBy('name');
    criteria.query();
    while (criteria.next()) add(rows, criteria.getUniqueValue(), criteria.getDisplayValue());
    return rows;
  }${checks}
  var matched = all.length ? SNC.UserCriteriaLoader.getMatchingCriteria(USER, all) : [];
  for (var i = 0; matched && i < matched.length; i++) out.matched.push(String(matched[i]));
  gs.print(${MarkerScriptRunner.literal(MARKER)} + JSON.stringify(out));
})();`;
        const run = await new MarkerScriptRunner(this._instance).run<Envelope>({ script, marker: MARKER, declaredVerbs: [], timeoutMs: 120_000 });
        const { envelope } = run;
        if (run.status !== "ok" || !envelope?.lists || !Array.isArray(envelope.matched)) throw new Error(`The check gave no readable answer${run.raw.platformError ? ` (${run.raw.platformError})` : ""}.`);
        const matched = new Set(envelope.matched.map(String)), lists = envelope.lists;
        // The platform logs a criteria script that throws, and goes on.
        const failed = new Set([...run.raw.output.join("\n").matchAll(/user_criteria\.([0-9a-f]{32})/g)].map(([, sysId]) => sysId));
        return [envelope, list => {
            const rows = lists[list];
            if (!Array.isArray(rows)) throw new Error("The check gave no readable answer about user criteria.");
            if (rows.length > MAX_CRITERIA) throw new Error(`There are more than ${MAX_CRITERIA} user criteria in one list, which is more than can be checked.`);
            return rows.map(({ id: sysId, name }) => ({ sysId, name, matches: matched.has(sysId) ? true : failed.has(sysId) ? null : false }));
        }];
    }

    private async _article(value: string): Promise<Record<string, string>> {
        if (typeof value !== "string" || !(SYS_ID.test(value) || /^[A-Z]+\d+$/i.test(value))) throw new Error("The article must be given by its number or sys_id");
        const rows = await this._reader.rows("kb_knowledge", SYS_ID.test(value) ? `sys_id=${value}` : `number=${value.toUpperCase()}^ORDERBYDESClatest^ORDERBYDESCsys_updated_on`,
            "sys_id,number,short_description,workflow_state,latest,kb_knowledge_base,roles,can_read_user_criteria,cannot_read_user_criteria", { limit: 50 });
        // Versions share a number: readers get the published one.
        const row = rows.find(entry => entry["workflow_state"] === "published") ?? rows[0];
        if (!row?.["kb_knowledge_base"]) throw new Error(`There is no article ${value} in a knowledge base, or you may not read it.`);
        return row;
    }

    private async _one(table: string, field: string, value: string, fields: string): Promise<Record<string, string>> {
        const byId = SYS_ID.test(value ?? "");
        if (typeof value !== "string" || !value.trim() || (!byId && exactMatchQueryProblem(value))) throw new Error(`"${value}" is not usable as a name or sys_id`);
        const rows = await this._reader.rows(table, `${byId ? "sys_id" : field}=${value}`, fields, { limit: 2 });
        if (!rows.length) throw new Error(`There is no ${table} "${value}", or you may not read it.`);
        if (rows.length > 1) throw new Error(`More than one ${table} is named "${value}"; use the sys_id.`);
        return rows[0];
    }
}

function failedNote(criteria: CriteriaMatch[]): string[] {
    const names = [...new Set(criteria.filter(entry => entry.matches === null).map(entry => `"${entry.name}"`))];
    return names.length ? [`The script of ${names.join(", ")} failed; the platform counts that as not met.`] : [];
}
