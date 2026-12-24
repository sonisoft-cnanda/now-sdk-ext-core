import { MarkerScriptRunner } from "../script/internal/MarkerScriptRunner";

/** What the article form's buttons do; see `KnowledgeManager.runLifecycle`. */
export type KnowledgeLifecycleAction = "checkout" | "publish" | "retire" | "republish" | "recall";

/**
 * Outcome of `KnowledgeManager.runLifecycle`, read from the article after the platform's method ran.
 * - `in_review`, `scheduled` and `pending_retirement`: the base's publish or retire process took over; not an error.
 * - `checked_out`: a new draft version exists (`newVersion`); the published one is untouched.
 * - `refused`: nothing ran; see `refusal`.
 * - `unchanged`: the platform's method ran and the state is the same. Other fields can still have changed.
 * - `other_state`: the process moved the article to a state the action does not define (a custom flow); see `after`.
 * - `failed`: the platform's method threw; see `error`, and `after` for where the article is now.
 */
export type KnowledgeLifecycleStatus = "published" | "in_review" | "scheduled" | "retired" | "pending_retirement" | "draft"
    | "checked_out" | "refused" | "unchanged" | "other_state" | "failed";

/** An article version's identity and state. */
export interface ArticleSnapshot {
    sysId: string;
    number: string;
    /** Display version, null when versioning is not installed. */
    version: string | null;
    state: string;
    /** Null when versioning is not installed. */
    latest: boolean | null;
}

/** How the knowledge base handles this action. */
export interface KnowledgeProcess {
    /** `direct`: a version 2 base, the state is set at once. `none`: a version 3 base without a flow or workflow. */
    type: "direct" | "workflow" | "flow" | "none";
    name?: string;
}

/** Why an action is not possible. */
export interface KnowledgeRefusal {
    code: "wrong_state" | "versioning_off" | "knowledge_block" | "already_checked_out" | "duplicates" | "not_latest"
        | "no_process" | "replacement_off" | "replacement_invalid" | "not_allowed";
    message: string;
}

/** Result of `KnowledgeManager.previewLifecycle`. */
export interface KnowledgeLifecyclePreview {
    action: KnowledgeLifecycleAction;
    /** The user the platform's checks ran as; empty when the state alone refused the action and no script ran. */
    user: string;
    article: ArticleSnapshot;
    allowed: boolean;
    refusal: KnowledgeRefusal | null;
    /** Publish and retire only. */
    process?: KnowledgeProcess;
    /** Recall only: approvals still requested, which the recall cancels when a flow asked for them. */
    approvals?: number;
}

/** Result of `KnowledgeManager.runLifecycle`. */
export interface KnowledgeLifecycleResult extends KnowledgeLifecyclePreview {
    status: KnowledgeLifecycleStatus;
    /** False for `refused`, `unchanged`, `other_state` and `failed`. */
    ok: boolean;
    /** The article read back in the same script, null when nothing ran or it could not be read. */
    after: ArticleSnapshot | null;
    /** Checkout only: the draft version it made. */
    newVersion?: ArticleSnapshot;
    error?: string;
    /** `sys_script_execution_history` sys_id of the run, which was recorded for rollback. Absent when nothing ran. */
    executionId?: string;
}

/** Options of the lifecycle methods. */
export interface KnowledgeLifecycleOptions {
    /** Retire only: sys_id of the published article that replaces this one. */
    replacement?: string;
}

interface ActionRule {
    from: readonly string[];
    end: Readonly<Record<string, KnowledgeLifecycleStatus>>;
    /** The check the form's button makes. */
    check: string;
    act: string;
    /** The knowledge base's workflow and flow fields for this action. */
    process?: readonly [workflow: string, flow: string];
}

/** The checks and methods the article form's own buttons call (`KnowledgeUIAction`, `KBKnowledge`, `KBVersioning`). */
const RULES: Readonly<Record<KnowledgeLifecycleAction, ActionRule>> = {
    checkout: {
        from: ["published"], end: {}, check: "out.versioning && new global.KBVersioning().canCheckout(gr)",
        act: "var made = new global.KBVersioning().checkout(gr); if (made) out.made = snap(load(made.getUniqueValue()));"
    },
    publish: {
        from: ["draft"], end: { published: "published", review: "in_review", scheduled_publish: "scheduled" },
        check: "!out.duplicates && new global.KBKnowledge().canPublish(gr)", act: "new global.KnowledgeUIAction().publish(gr);",
        process: ["workflow", "kb_publish_flow"]
    },
    retire: {
        from: ["published", "draft"], end: { retired: "retired", pending_retirement: "pending_retirement" },
        check: "!out.block && new global.KBKnowledge().canRetire(gr)", act: "new global.KnowledgeUIAction().retireKnowledgeRecord(gr);",
        process: ["retire_workflow", "kb_retire_flow"]
    },
    republish: { from: ["retired"], end: { published: "published" }, check: "new global.KBKnowledge().canRepublish(gr)", act: "new global.KBKnowledge().republish(gr);" },
    recall: {
        from: ["review", "scheduled_publish"], end: { draft: "draft" }, check: "out.versioning && new global.KBVersioning().canRecall(gr)",
        act: "new global.KBVersioning().recall(gr);"
    }
};

/** The marker of {@link buildLifecycleScript}. */
export const KNOWLEDGE_LIFECYCLE_MARKER = "NEX_KB_LIFECYCLE:";

/** What the script prints. */
export interface KnowledgeLifecycleEnvelope {
    found: boolean;
    user: string;
    before?: ArticleSnapshot;
    versioning?: boolean;
    block?: boolean;
    duplicates?: boolean;
    checkedOut?: boolean;
    process?: KnowledgeProcess;
    approvals?: number;
    replacement?: { enabled: boolean; valid: boolean };
    allowed?: boolean;
    ran?: boolean;
    after?: ArticleSnapshot | null;
    made?: ArticleSnapshot;
    error?: string;
}

/** Whether `value` names a lifecycle action. */
export function isKnowledgeLifecycleAction(value: unknown): value is KnowledgeLifecycleAction {
    return typeof value === "string" && Object.hasOwn(RULES, value);
}

/** Null when the action can start from `state`, else the refusal. Pure. */
export function refuseState(action: KnowledgeLifecycleAction, state: string): KnowledgeRefusal | null {
    const { from } = RULES[action];
    return from.includes(state) ? null : { code: "wrong_state", message: `Cannot ${action} an article in state "${state}"; it must be ${from.join(" or ")}.` };
}

/**
 * The one script of an action: load the article in its own class, ask the platform's check and, with `act`, call the
 * platform's method and read the article again. It never sets `workflow_state` itself. The state is checked again
 * inside the script, so a change since the caller's read is refused. Pure.
 */
export function buildLifecycleScript(action: KnowledgeLifecycleAction, sysId: string, act: boolean, options: KnowledgeLifecycleOptions = {}): string {
    const rule = RULES[action];
    const literal = (value: unknown): string => MarkerScriptRunner.literal(value);
    const lines = [
        "(function () {",
        "  var out = { found: false, user: String(gs.getUserName()), ran: false };",
        "  var snap = function (r) { return r ? { sysId: String(r.getUniqueValue()), number: String(r.getValue('number') || ''), version: r.isValidField('version') ? String(r.getDisplayValue('version') || '') : null, state: String(r.getValue('workflow_state') || ''), latest: r.isValidField('latest') ? (r.latest.nil() || String(r.latest) == 'true') : null } : null; };",
        "  var load = function (id) { var r = new GlideRecord('kb_knowledge'); if (!r.get(id)) return null; var c = r.getValue('sys_class_name'); if (c && c != 'kb_knowledge') { var x = new GlideRecord(c); if (x.isValid() && x.get(id)) return x; } return r; };",
        `  var id = ${literal(sysId)};`,
        "  var gr = load(id);",
        "  if (gr) {",
        "    out.found = true;",
        "    out.before = snap(gr);",
        "    out.versioning = !!new global.KBCommon().isVersioningEnabled();",
        "    out.block = gr.getValue('sys_class_name') == 'kb_knowledge_block';"
    ];
    if (action === "publish") lines.push("    out.duplicates = !!new global.KnowledgeUIAction().checkDuplicateExists(id);");
    if (action === "checkout") {
        lines.push("    var others = new GlideRecord('kb_knowledge');",
            "    out.checkedOut = false;",
            "    if (others.isValidField('article_id') && gr.getValue('article_id')) { others.addQuery('article_id', gr.getValue('article_id')); others.addQuery('sys_id', '!=', id); others.addQuery('workflow_state', 'NOT IN', 'published,outdated,retired'); others.setLimit(1); others.query(); out.checkedOut = others.hasNext(); }");
    }
    if (action === "recall") {
        lines.push("    var waiting = new GlideAggregate('sysapproval_approver'); waiting.addQuery('document_id', id); waiting.addQuery('state', 'requested'); waiting.addAggregate('COUNT'); waiting.query();",
            "    out.approvals = waiting.next() ? parseInt(waiting.getAggregate('COUNT'), 10) : 0;");
    }
    if (rule.process) {
        const [workflow, flow] = rule.process.map(literal);
        lines.push("    var ui = new global.KnowledgeUIAction(), kb = gr.kb_knowledge_base.getRefRecord();",
            `    out.process = String(kb.kb_version) == '2' ? { type: 'direct' } : ui.checkIfWorkflowFieldExists(gr, ${workflow}) ? { type: 'workflow', name: String(kb.getDisplayValue(${workflow})) } : ui.checkIfFlowFieldExists(gr, ${flow}) ? { type: 'flow', name: String(kb.getDisplayValue(${flow})) } : { type: 'none' };`);
    }
    let { check, act: actStatement } = rule;
    if (options.replacement !== undefined) {
        lines.push(`    var rep = load(${literal(options.replacement)});`,
            "    out.replacement = { enabled: !!new global.KBCommon().canProvideReplacementArticle(), valid: !!rep && rep.getValue('workflow_state') == 'published' && !!new global.KBKnowledge().canRead(rep) };");
        check = `out.replacement.enabled && out.replacement.valid && ${check}`;
        actStatement = `new global.KBKnowledge().retireKnowledgeWithReplacementByIds(id, ${literal(options.replacement)});`;
    }
    lines.push(`    out.allowed = ${literal(rule.from)}.indexOf(out.before.state) >= 0 && !(out.process && out.process.type == 'none') && !!(${check});`);
    if (act) {
        lines.push("    if (out.allowed) {",
            "      out.ran = true;",
            `      try { ${actStatement} } catch (e) { out.error = String(e && e.message ? e.message : e); }`,
            "      out.after = snap(load(id));",
            "    }");
    }
    lines.push("  }", `  gs.print(${literal(KNOWLEDGE_LIFECYCLE_MARKER)} + JSON.stringify(out));`, "})();");
    return lines.join("\n");
}

/** The first precondition the facts show failing; the platform's own checks only answer yes or no. Pure. */
function explain(action: KnowledgeLifecycleAction, facts: KnowledgeLifecycleEnvelope): KnowledgeRefusal {
    const wrongState = refuseState(action, facts.before?.state ?? "");
    if (wrongState) return wrongState;
    if (!facts.versioning && (action === "checkout" || action === "recall")) {
        return { code: "versioning_off", message: `Cannot ${action}: knowledge versioning is off (glide.knowman.versioning.enabled).` };
    }
    if (facts.block && action === "retire") return { code: "knowledge_block", message: "Knowledge blocks are not retired this way." };
    if (facts.checkedOut) return { code: "already_checked_out", message: "Another version of this article is already checked out." };
    if (facts.duplicates) return { code: "duplicates", message: "Duplicate articles are waiting to be merged into this one; resolve them first." };
    if (facts.process?.type === "none") {
        return { code: "no_process", message: `The knowledge base has no ${action} flow or workflow, so the platform would change nothing. Set one on the knowledge base.` };
    }
    if (facts.replacement && !facts.replacement.enabled) {
        return { code: "replacement_off", message: "Replacement articles are off (glide.knowman.enable_article_replacement_on_retire)." };
    }
    if (facts.replacement && !facts.replacement.valid) {
        return { code: "replacement_invalid", message: "The replacement must be a published article this user can read." };
    }
    if (facts.before?.latest === false) return { code: "not_latest", message: "This is not the latest version of the article." };
    return { code: "not_allowed", message: `The platform does not allow ${facts.user || "this user"} to ${action} this article.` };
}

function isSnapshot(value: unknown): value is ArticleSnapshot {
    const record = value as Partial<ArticleSnapshot> | null | undefined;
    return typeof record === "object" && record !== null && /^[0-9a-f]{32}$/.test(String(record.sysId)) && typeof record.state === "string";
}

/** Whether the script answered about the article it was sent for. Pure. */
export function isLifecycleEnvelope(value: unknown, sysId: string): value is KnowledgeLifecycleEnvelope {
    const facts = value as KnowledgeLifecycleEnvelope | null | undefined;
    if (typeof facts !== "object" || facts === null || typeof facts.found !== "boolean") return false;
    return !facts.found || (isSnapshot(facts.before) && facts.before.sysId === sysId && typeof facts.allowed === "boolean");
}

/** The preview part of a script answer. Pure. */
export function lifecyclePreview(action: KnowledgeLifecycleAction, facts: KnowledgeLifecycleEnvelope): KnowledgeLifecyclePreview {
    return {
        action, user: facts.user, article: facts.before, allowed: facts.allowed === true, refusal: facts.allowed ? null : explain(action, facts),
        ...(facts.process ? { process: facts.process } : {}), ...(facts.approvals !== undefined ? { approvals: facts.approvals } : {})
    };
}

/** The full result of a script that was sent to act: the status comes from the state read back, never from the call. Pure. */
export function lifecycleResult(action: KnowledgeLifecycleAction, facts: KnowledgeLifecycleEnvelope): KnowledgeLifecycleResult {
    const preview = lifecyclePreview(action, facts);
    const after = isSnapshot(facts.after) ? facts.after : null;
    const done = (status: KnowledgeLifecycleStatus, ok: boolean): KnowledgeLifecycleResult => ({
        ...preview, status, ok, after, ...(facts.made ? { newVersion: facts.made } : {}), ...(facts.error ? { error: facts.error } : {})
    });
    if (!preview.allowed || !facts.ran) return done("refused", false);
    if (facts.error) return done("failed", false);
    if (action === "checkout") {
        return isSnapshot(facts.made) && facts.made.sysId !== facts.before.sysId && facts.made.state === "draft" ? done("checked_out", true) : done("unchanged", false);
    }
    if (!after) return { ...done("failed", false), error: "The article could not be read back." };
    if (after.state === facts.before.state) return done("unchanged", false);
    const status = RULES[action].end[after.state];
    return status ? done(status, true) : done("other_state", false);
}
