const ENTITIES: Readonly<Record<string, string>> = { quot: '"', amp: "&", lt: "<", gt: ">", "#39": "'", apos: "'" };

/**
 * Turn a line of Scripts - Background output back into the text the script printed: `<BR/>` tags removed, the HTML
 * entities the page encodes decoded, trimmed. One pass, so printed text that itself reads `&lt;` stays `&lt;`.
 */
export function decodeScriptOutput(text: string): string {
    return decodeEntities(text.replace(/<BR\s*\/?>/gi, "")).trim();
}

/**
 * The lines of a run's whole output as the script and the platform wrote them: entities decoded, indentation kept, the
 * `*** Script: ` prefix of printed lines removed. The page puts a whole run on one line, separated by `<BR/>`.
 */
export function scriptOutputLines(output: string): string[] {
    const lines = String(output ?? "").split(/<BR\s*\/?>\n?|\n/i).map(line => decodeEntities(line.replace(/^\s*\*\*\* Script: /, "")).replace(/\r$/, ""));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines;
}

function decodeEntities(text: string): string {
    return text.replace(/&(quot|amp|lt|gt|#39|apos);/g, (_match, name: string) => ENTITIES[name]);
}
