const ENTITIES: Readonly<Record<string, string>> = { quot: '"', amp: "&", lt: "<", gt: ">", "#39": "'", apos: "'" };

/**
 * Turn a line of Scripts - Background output back into the text the script printed: `<BR/>` tags removed, the HTML
 * entities the page encodes decoded, trimmed. One pass, so printed text that itself reads `&lt;` stays `&lt;`.
 */
export function decodeScriptOutput(text: string): string {
    return text
        .replace(/<BR\s*\/?>/gi, "")
        .replace(/&(quot|amp|lt|gt|#39|apos);/g, (_match, name: string) => ENTITIES[name])
        .trim();
}
