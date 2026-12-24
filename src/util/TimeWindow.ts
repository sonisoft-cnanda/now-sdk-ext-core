/** The platform spells days `dayofweek` in relative queries; `@day@` matches no row. */
const UNITS: Readonly<Record<string, string>> = { m: "minute", h: "hour", d: "dayofweek" };

/**
 * An encoded-query clause for "since": a relative window (`30m`, `2h`, `7d`) or a UTC date (`2026-05-01`) or date-time
 * (`2026-05-01 10:00:00`). An impossible date is refused: the platform would read it as empty and match everything.
 */
export function sinceClause(value: string, field = "sys_created_on"): string {
    const text = typeof value === "string" ? value.trim() : "";
    const relative = /^([1-9]\d{0,4})([mhd])$/.exec(text);
    if (relative) return `${field}RELATIVEGE@${UNITS[relative[2]]}@ago@${relative[1]}`;
    const absolute = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2})Z?)?$/.exec(text);
    if (absolute) {
        const [, day, time = "00:00:00"] = absolute;
        const date = new Date(`${day}T${time}Z`);
        if (!Number.isNaN(date.getTime()) && date.toISOString().startsWith(`${day}T${time}`)) return `${field}>=${day}${absolute[2] ? ` ${time}` : ""}`;
    }
    throw new Error(`"${text}" is not a time window (30m, 2h, 7d) or a UTC date (YYYY-MM-DD, optionally with HH:MM:SS)`);
}
