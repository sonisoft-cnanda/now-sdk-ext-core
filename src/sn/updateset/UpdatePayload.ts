import { DOMParser } from "@xmldom/xmldom";

/** One record in an update payload. */
export interface PayloadRecord {
    table: string;
    /** `INSERT_OR_UPDATE`, `DELETE` or `delete_multiple`. */
    action: string;
    /** Empty for `delete_multiple`, which names a query instead. */
    sysId: string;
    /** Raw values. */
    fields: Record<string, string>;
}

/** Line changes of a multi-line value. */
export interface LineDiff {
    /** `-` with the line number before, `+` with the line number after. */
    changes: Array<{ op: "-" | "+"; line: number; text: string }>;
    /** True when the texts differ too much to compare line by line: all differing lines are then given as removed and added. */
    coarse: boolean;
}

/** One field that differs. `added` and `removed`: only one of the payloads holds the field. */
export interface PayloadFieldChange {
    field: string;
    status: "changed" | "added" | "removed";
    before: string | null;
    after: string | null;
    /** For a changed value of several lines. */
    lines?: LineDiff;
}

/** One record that differs. */
export interface PayloadRecordChange {
    table: string;
    sysId: string;
    label: string;
    status: "changed" | "added" | "removed";
    /** Empty for `added` and `removed`. */
    fields: PayloadFieldChange[];
}

/** Bookkeeping fields: every save changes them. */
export const VERSION_IGNORED_FIELDS: readonly string[] = ["sys_created_by", "sys_created_on", "sys_mod_count", "sys_updated_by", "sys_updated_on"];

const MAX_CELLS = 4_000_000;

interface XmlNode {
    nodeType: number;
    nodeName: string;
    textContent: string | null;
    childNodes: { length: number; [index: number]: XmlNode };
    getAttribute?(name: string): string | null;
    hasAttribute?(name: string): boolean;
}

/**
 * The records in an update payload (`sys_update_version.payload`, `sys_update_xml.payload`). A payload can hold several:
 * a form layout, a choice list or a dictionary entry does. Pure.
 *
 * @throws Error for a doctype, malformed XML, or a payload without a record
 */
export function parseUpdatePayload(xml: string): PayloadRecord[] {
    if (typeof xml !== "string" || !xml.trim()) throw new Error("The payload is empty; you may not be allowed to read it.");
    if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) throw new Error("The payload has a document type, which update payloads never have.");
    let root: XmlNode | null;
    try {
        root = new DOMParser({
            onError: (level: string, message: string) => { if (level !== "warning") throw new Error(message); }
        }).parseFromString(xml, "text/xml").documentElement;
    } catch (error) {
        throw new Error("The payload is not well-formed XML.", { cause: error });
    }
    const records: PayloadRecord[] = [];
    const visit = (node: XmlNode): void => {
        const isRecord = node.hasAttribute?.("action") === true;
        const fields: Record<string, string> = {};
        for (const child of elements(node)) {
            if (!isRecord || child.hasAttribute?.("action") || elements(child).some(grandchild => grandchild.hasAttribute?.("action"))) visit(child);
            else fields[child.nodeName] = child.textContent ?? "";
        }
        if (isRecord) records.push({ table: node.nodeName, action: node.getAttribute("action") ?? "", sysId: fields["sys_id"] ?? "", fields });
    };
    if (root) visit(root);
    if (!records.length) throw new Error("The payload holds no record.");
    return records;
}

/** What changes from one payload to another, without the {@link VERSION_IGNORED_FIELDS}. Pure. */
export function diffPayloads(before: PayloadRecord[], after: PayloadRecord[]): PayloadRecordChange[] {
    const keyed = (records: PayloadRecord[]): Map<string, PayloadRecord> => new Map(records.map(record => [`${record.table}:${record.sysId || JSON.stringify([record.action, record.fields])}`, record]));
    const [from, to] = [keyed(before), keyed(after)], changes: PayloadRecordChange[] = [];
    for (const key of new Set([...from.keys(), ...to.keys()])) {
        const a = from.get(key), b = to.get(key), one = b ?? a;
        const change = (status: PayloadRecordChange["status"], fields: PayloadFieldChange[] = []): PayloadRecordChange =>
            ({ table: one.table, sysId: one.sysId, label: one.fields["sys_name"] || one.fields["name"] || one.fields["element"] || one.sysId, status, fields });
        if (!a || !b) {
            changes.push(change(a ? "removed" : "added"));
            continue;
        }
        const fields = [...new Set([...Object.keys(a.fields), ...Object.keys(b.fields)])].sort().flatMap(field => compare(field, a.fields[field], b.fields[field]));
        if (a.action !== b.action) fields.unshift({ field: "(action)", status: "changed", before: a.action, after: b.action });
        if (fields.length) changes.push(change("changed", fields));
    }
    return changes;
}

/** Line changes between two texts, `\r\n` and `\n` being the same. Pure. */
export function lineDiff(before: string, after: string): LineDiff {
    const a = lines(before), b = lines(after), changes: LineDiff["changes"] = [];
    let start = 0, endA = a.length, endB = b.length;
    while (start < endA && start < endB && a[start] === b[start]) start++;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) [endA, endB] = [endA - 1, endB - 1];
    const [rows, columns] = [endA - start, endB - start];
    const removed = (index: number): void => { changes.push({ op: "-", line: index + 1, text: a[index] }); };
    const added = (index: number): void => { changes.push({ op: "+", line: index + 1, text: b[index] }); };
    if (rows * columns > MAX_CELLS) {
        for (let i = start; i < endA; i++) removed(i);
        for (let j = start; j < endB; j++) added(j);
        return { changes, coarse: true };
    }
    // Longest common subsequence of what is left between the common head and tail.
    const width = columns + 1, common = new Uint32Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i--) {
        for (let j = columns - 1; j >= 0; j--) {
            common[i * width + j] = a[start + i] === b[start + j] ? common[(i + 1) * width + j + 1] + 1 : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
        }
    }
    let i = 0, j = 0;
    while (i < rows || j < columns) {
        if (i < rows && j < columns && a[start + i] === b[start + j]) [i, j] = [i + 1, j + 1];
        else if (i < rows && (j === columns || common[(i + 1) * width + j] >= common[i * width + j + 1])) removed(start + i++);
        else added(start + j++);
    }
    return { changes, coarse: false };
}

function compare(field: string, before: string | undefined, after: string | undefined): PayloadFieldChange[] {
    if (VERSION_IGNORED_FIELDS.includes(field)) return [];
    if (before === undefined || after === undefined) return [{ field, status: before === undefined ? "added" : "removed", before: before ?? null, after: after ?? null }];
    if (lines(before).join("\n") === lines(after).join("\n")) return [];
    return [{ field, status: "changed", before, after, ...(/\n/.test(before + after) ? { lines: lineDiff(before, after) } : {}) }];
}

function lines(text: string): string[] {
    return text.split(/\r\n|\r|\n/);
}

function elements(node: XmlNode): XmlNode[] {
    return Array.from({ length: node.childNodes.length }, (_, index) => node.childNodes[index]).filter(child => child.nodeType === 1);
}
