import { DOMParser } from "@xmldom/xmldom";
import { parseUpdatePayload } from "./UpdatePayload";

/** One update in an exported set. */
export interface UpdateSetXmlMember {
    /** `sys_update_xml` sys_id. */
    sysId: string;
    /** Update name, for example `sys_script_<sys_id>`. */
    name: string;
    targetName: string;
    action: "INSERT_OR_UPDATE" | "DELETE";
    /** Table of the record it holds; empty when the payload does not say. */
    table: string;
}

/** What an exported update set holds. */
export interface UpdateSetXmlInspection {
    name: string;
    /** Its `sys_remote_update_set` sys_id. */
    sysId: string;
    /** The set on the instance it was exported from. */
    remoteSysId: string;
    application: string;
    members: UpdateSetXmlMember[];
    /** Members by table and action. */
    summary: Array<{ table: string; action: string; count: number }>;
}

/** Thrown when a file is not one loadable update set. `batch`: it holds several sets, which is not supported. */
export class UpdateSetXmlError extends Error {
    public constructor(message: string, public readonly batch = false, options: { cause?: unknown } = {}) {
        super(message, options);
        this.name = new.target.name;
    }
}

const MAX_CHARACTERS = 50 * 1024 * 1024;
const SYS_ID = /^[0-9a-f]{32}$/;

interface XmlElement {
    nodeType: number;
    nodeName: string;
    textContent: string | null;
    childNodes: { length: number; [index: number]: XmlElement };
    getAttribute(name: string): string | null;
}

/**
 * Check that an XML export is exactly one update set that has not been loaded, previewed or committed, with updates that
 * belong to it, and say what it holds. Pure: nothing is sent.
 *
 * @throws UpdateSetXmlError
 */
export function inspectUpdateSetXml(xml: string): UpdateSetXmlInspection {
    if (typeof xml !== "string" || !xml.trim()) throw new UpdateSetXmlError("The file is empty.");
    if (xml.length > MAX_CHARACTERS) throw new UpdateSetXmlError("The file is larger than 50 MB.");
    if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) throw new UpdateSetXmlError("The file has a document type, which update set exports never have.");
    let root: XmlElement | null;
    try {
        root = new DOMParser({ onError: (level: string, message: string) => { if (level !== "warning") throw new Error(message); } }).parseFromString(xml, "text/xml").documentElement as unknown as XmlElement | null;
    } catch (error) {
        throw new UpdateSetXmlError("The file is not well-formed XML.", false, { cause: error });
    }
    if (root?.nodeName !== "unload") throw new UpdateSetXmlError("The file is not an XML export (unload).");
    const records = elements(root).map(element => ({ table: element.nodeName, action: element.getAttribute("action"), fields: fieldsOf(element) }));
    const other = records.find(record => !["sys_remote_update_set", "sys_update_xml"].includes(record.table) || record.action !== "INSERT_OR_UPDATE");
    if (other) throw new UpdateSetXmlError(`The file holds more than an update set: ${other.table} with action ${other.action ?? "none"}.`);
    const sets = records.filter(record => record.table === "sys_remote_update_set");
    if (sets.length !== 1) throw new UpdateSetXmlError(sets.length ? `The file holds ${sets.length} update sets (a batch), which is not supported.` : "The file holds no update set.", sets.length > 1);
    const set = sets[0].fields, sysId = set["sys_id"] ?? "", name = set["name"] ?? "";
    if (!SYS_ID.test(sysId) || !SYS_ID.test(set["remote_sys_id"] ?? "") || !name.trim()) throw new UpdateSetXmlError("The update set in the file has no usable name or sys_id.");
    if (set["state"] !== "loaded" || set["update_set"]) throw new UpdateSetXmlError(`The update set in the file is not in state loaded (${set["state"] || "none"}).`);

    const seen = new Set<string>(), summary = new Map<string, { table: string; action: string; count: number }>();
    const members = records.filter(record => record.table === "sys_update_xml").map(({ fields }): UpdateSetXmlMember => {
        const id = fields["sys_id"] ?? "", action = fields["action"], label = fields["name"] || id;
        if (!SYS_ID.test(id) || seen.has(id)) throw new UpdateSetXmlError(`Update ${label} has no sys_id of its own.`);
        seen.add(id);
        if (fields["remote_update_set"] !== sysId || fields["update_set"]) throw new UpdateSetXmlError(`Update ${label} belongs to another update set.`);
        if (!fields["name"] || (action !== "INSERT_OR_UPDATE" && action !== "DELETE")) throw new UpdateSetXmlError(`Update ${label} has no usable name or action.`);
        const table = tableOf(fields["payload"] ?? "", label), key = `${table} ${action}`;
        const count = summary.get(key) ?? { table, action, count: 0 };
        count.count++;
        summary.set(key, count);
        return { sysId: id, name: fields["name"], targetName: fields["target_name"] ?? "", action, table };
    });
    if (!members.length) throw new UpdateSetXmlError("The update set in the file holds no updates.");
    return {
        name, sysId, remoteSysId: set["remote_sys_id"], application: set["application_name"] ?? "", members,
        summary: [...summary.values()].sort((a, b) => b.count - a.count || a.table.localeCompare(b.table))
    };
}

function tableOf(payload: string, label: string): string {
    if (!payload.trim()) throw new UpdateSetXmlError(`Update ${label} has no payload.`);
    if (!/\saction\s*=/.test(payload)) return "";
    try {
        const records = parseUpdatePayload(payload);
        return (records.find(record => record.action !== "delete_multiple") ?? records[0]).table;
    } catch (error) {
        throw new UpdateSetXmlError(`The payload of update ${label} cannot be read.`, false, { cause: error });
    }
}

function fieldsOf(record: XmlElement): Record<string, string> {
    const fields: Record<string, string> = {};
    for (const field of elements(record)) {
        if (field.nodeName in fields || elements(field).length) throw new UpdateSetXmlError(`${record.nodeName}.${field.nodeName} in the file is not one plain value.`);
        fields[field.nodeName] = field.textContent ?? "";
    }
    return fields;
}

function elements(node: XmlElement): XmlElement[] {
    return Array.from({ length: node.childNodes.length }, (_, index) => node.childNodes[index]).filter(child => child.nodeType === 1);
}
