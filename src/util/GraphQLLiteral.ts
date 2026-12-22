/**
 * GraphQL input literals, written the way Flow Designer's `/api/now/graphql` endpoint is fed.
 *
 * Flow Designer is sent every value inline in the document rather than through GraphQL
 * variables, so a flow patch is one long input-object literal. The output here is
 * byte-identical to what Flow Designer's editor sends for the same values: keys are
 * written unquoted, strings are JSON-quoted, numbers and booleans are bare, `null` and
 * `undefined` become `null`, arrays and objects recurse with `", "` separators.
 *
 * Two deliberate differences, neither of which changes a payload the editor produces:
 *
 *   - An object key that is not a valid GraphQL name throws instead of producing a
 *     document the server rejects. A map keyed by UUID is the usual way to hit this;
 *     send the array form instead.
 *   - An object member whose value is `undefined` is omitted rather than written as
 *     `null`. An array element that is `undefined` is still written as `null`.
 *
 * Gotcha: the instance validates literal types, so a field declared
 * as a String must be given a JS string. A bare number or boolean is rejected with
 * `Validation error (WrongType): Expected an AST type of 'StringValue'`. Stringify step
 * orders and input values before serializing.
 */

const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;

function serializeString(value: string): string {
    return JSON.stringify(value);
}

function serializeObject(value: object, seen: Set<object>): string {
    const parts: string[] = [];
    for (const [key, item] of Object.entries(value)) {
        if (item === undefined) {
            continue;
        }
        if (!GRAPHQL_NAME.test(key)) {
            throw new Error(`Invalid GraphQL input key "${key}"`);
        }
        parts.push(`${key}: ${serialize(item, seen)}`);
    }
    return `{${parts.join(", ")}}`;
}

function serialize(value: unknown, seen: Set<object>): string {
    if (value === null || value === undefined) {
        return "null";
    }
    if (typeof value === "string") {
        return serializeString(value);
    }
    if (typeof value === "boolean") {
        return value ? "true" : "false";
    }
    if (typeof value === "number") {
        return Number.isFinite(value) ? String(value) : "null";
    }
    if (typeof value === "object") {
        if (seen.has(value)) {
            throw new Error("Cannot serialize a circular structure as a GraphQL literal");
        }
        seen.add(value);
        try {
            if (Array.isArray(value)) {
                return `[${value.map((item: unknown) => serialize(item, seen)).join(", ")}]`;
            }
            return serializeObject(value, seen);
        } finally {
            seen.delete(value);
        }
    }
    // bigint, symbol, function: String(value), quoted.
    if (typeof value === "bigint" || typeof value === "symbol") {
        return serializeString(value.toString());
    }
    return serializeString(Function.prototype.toString.call(value) as string);
}

/**
 * Serialize a JS value as a GraphQL input literal: unquoted keys, JSON-quoted strings.
 *
 * Sends nothing; the result is meant to be inlined into a document passed to
 * `GraphQLRequest`. Verifies that every object key is a valid GraphQL name and that the
 * value is not circular, and throws otherwise.
 */
export function toGraphQLLiteral(value: unknown): string {
    return serialize(value, new Set<object>());
}

/**
 * Serialize a plain object as a GraphQL input object literal (`{key: value, ...}`).
 *
 * Sends nothing. Throws `Error('Invalid GraphQL input key "<key>"')` on a key that is not a
 * valid GraphQL name, and throws when `value` is not a non-array object or is circular.
 */
export function toGraphQLInputObject(value: Record<string, unknown>): string {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("toGraphQLInputObject expects a plain object");
    }
    const seen = new Set<object>([value]);
    return serializeObject(value, seen);
}
