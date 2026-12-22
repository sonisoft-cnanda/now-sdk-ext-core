/**
 * The keys accepted on the GraphQL input type `global_snFlowDesigner_FlowDesignParameter`.
 *
 * GraphQL introspection is disabled on ServiceNow instances, so this list was established empirically by
 * probing each candidate field; an unknown key is answered with
 * `contains a field not in 'global_snFlowDesigner_FlowDesignParameter'`. Anything else the ProcessFlow read
 * side returns on an input (for example `default`, `scriptActive`, `value`, `displayValue`) must be dropped
 * before the input's metadata is sent back as a `parameter` block.
 */
export const FLOW_DESIGN_PARAMETER_FIELDS: readonly string[] = Object.freeze([
    'id', 'label', 'name', 'type', 'type_label', 'hint', 'order', 'extended',
    'mandatory', 'readonly', 'maxsize', 'children', 'data_structure', 'reference',
    'reference_display', 'ref_qual', 'choiceOption', 'table', 'columnName',
    'defaultValue', 'defaultDisplayValue', 'use_dependent', 'dependent_on',
    'show_ref_finder', 'local', 'attributes', 'sys_class_name', 'choices',
    'defaultChoices', 'uiDisplayType', 'uiDisplayTypeLabel', 'placeholder',
    'comments', 'internal_link', 'dynamic', 'searchField',
]);

/** One attribute value as text: scalars as `String(value)`, `null`/`undefined` as `"null"`/`"undefined"`, anything else as JSON. */
function attributeText(item: unknown): string {
    if (item === null) return "null";
    if (item === undefined) return "undefined";
    if (typeof item === "string") return item;
    if (typeof item === "number" || typeof item === "boolean" || typeof item === "bigint") return String(item);
    return JSON.stringify(item) ?? "";
}

/**
 * Converts an input's `attributes` to the string form the snFlowDesigner GraphQL input types require.
 *
 * The ProcessFlow read side renders `attributes` as a map, but the mutation input types take a String
 * (`key=value,key=value`); sending the map fails with `not a valid 'String'`.
 *
 * @param value `undefined`/`null` (becomes `""`), a string (returned unchanged) or a flat object
 *   (becomes `key=value` pairs joined by commas, in the object's key order; a nested value is written as JSON).
 * @returns The attribute string.
 * @throws Error when the value is an array or any other non-object, non-string value.
 */
export function attributesToString(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Provider attributes must be a string or a flat object');
    }
    return Object.entries(value as Record<string, unknown>)
        .map(([key, item]) => `${key}=${attributeText(item)}`)
        .join(',');
}

/**
 * Narrows a schema entry (an action, trigger or subflow input as read from the ProcessFlow API) to a
 * `global_snFlowDesigner_FlowDesignParameter` input object.
 *
 * Keeps only the keys in {@link FLOW_DESIGN_PARAMETER_FIELDS} whose value is not `undefined`, in that
 * list's order, and always sets `attributes` to a string via {@link attributesToString} (appended last
 * when the entry has no `attributes`). Nothing is sent; this is a pure transformation.
 *
 * @param entry The schema entry; a non-object yields `{ attributes: '' }`.
 * @returns A new object safe to send as `parameter`.
 * @throws Error when `entry.attributes` is neither a string, a flat object, nor absent.
 */
export function flowDesignParameter(entry: unknown): Record<string, unknown> {
    const source: Record<string, unknown> =
        entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Record<string, unknown>) : {};
    const out: Record<string, unknown> = {};
    for (const key of FLOW_DESIGN_PARAMETER_FIELDS) {
        if (source[key] !== undefined) out[key] = source[key];
    }
    out.attributes = attributesToString(source.attributes);
    return out;
}
