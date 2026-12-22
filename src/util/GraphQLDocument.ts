/**
 * Read-only detection for GraphQL documents, shared by `GraphQLRequest.query` (which refuses
 * to send anything else) and the permission gate's floor rule in `policy/internal/Classify.ts`.
 *
 * This is deliberately a lexer, not a parser, and it fails closed. A document is treated as
 * read-only only when it is balanced, contains at least one selection set, and no name token
 * at brace depth 0 is `mutation` or `subscription`. Comments, block strings and quoted
 * strings are skipped first, so the word inside them does not count. Anything it cannot
 * account for (an unterminated string, unbalanced braces, no `{`) is not read-only, and a
 * query whose operation name happens to be `mutation` is treated as a write.
 */

const WRITE_KEYWORDS = new Set(["mutation", "subscription"]);

const isNameStart = (c: string): boolean => /[_A-Za-z]/.test(c);
const isNameContinue = (c: string): boolean => /[_0-9A-Za-z]/.test(c);

/**
 * True only when `document` is a string that provably contains no mutation or subscription
 * operation.
 *
 * Sends nothing. Verifies: the value is a string; every quoted string, block string and
 * comment is terminated; `{` and `}` balance and never go negative; there is at least one
 * `{`; and no name token equal to `mutation` or `subscription` appears outside a selection
 * set. Returns false for everything else.
 */
export function isReadOnlyGraphQLDocument(document: unknown): boolean {
    if (typeof document !== "string") {
        return false;
    }
    const text = document;
    let depth = 0;
    let sawBrace = false;
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        if (c === "#") {
            // Comment to end of line (LF or CR, per the GraphQL spec).
            while (i < text.length && text[i] !== "\n" && text[i] !== "\r") {
                i++;
            }
            continue;
        }
        if (c === '"') {
            if (text.startsWith('"""', i)) {
                i += 3;
                let closed = false;
                while (i < text.length) {
                    if (text.startsWith('\\"""', i)) {
                        i += 4;
                        continue;
                    }
                    if (text.startsWith('"""', i)) {
                        i += 3;
                        closed = true;
                        break;
                    }
                    i++;
                }
                if (!closed) {
                    return false;
                }
                continue;
            }
            i++;
            let closed = false;
            while (i < text.length) {
                const s = text[i];
                if (s === "\\") {
                    i += 2;
                    continue;
                }
                if (s === "\n" || s === "\r") {
                    // A quoted string cannot span lines; do not guess where it ends.
                    return false;
                }
                if (s === '"') {
                    i++;
                    closed = true;
                    break;
                }
                i++;
            }
            if (!closed) {
                return false;
            }
            continue;
        }
        if (c === "{") {
            depth++;
            sawBrace = true;
            i++;
            continue;
        }
        if (c === "}") {
            depth--;
            if (depth < 0) {
                return false;
            }
            i++;
            continue;
        }
        if (isNameStart(c)) {
            const start = i;
            while (i < text.length && isNameContinue(text[i])) {
                i++;
            }
            if (depth === 0 && WRITE_KEYWORDS.has(text.slice(start, i))) {
                return false;
            }
            continue;
        }
        i++;
    }
    return sawBrace && depth === 0;
}
