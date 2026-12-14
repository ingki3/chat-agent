/**
 * Wall-clock time of an instant in an IANA time zone (#30; shared since #324 so the finance labels, drawn here, and
 * the server's checks use the same conversion). `Intl.DateTimeFormat` does the zone rules (DST included).
 */

export type ZonedParts = {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
  weekday: number;
};

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(timeZone: string): Intl.DateTimeFormat {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    fmtCache.set(timeZone, f);
  }
  return f;
}
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Wall-clock parts of an instant in a time zone. */
export function localParts(ms: number, timeZone: string): ZonedParts {
  const p = Object.fromEntries(
    fmt(timeZone)
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );
  return {
    y: Number(p.year),
    m: Number(p.month),
    d: Number(p.day),
    hh: Number(p.hour),
    mm: Number(p.minute),
    ss: Number(p.second),
    weekday: WEEKDAYS[p.weekday!] ?? 0,
  };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** Offset of the time zone at that instant, in minutes east of UTC. */
export function offsetMinutes(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000);
}

/** `2026-11-13T15:30:00+09:00` — the instant written in that time zone, with its offset. */
export function isoLocal(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  const off = offsetMinutes(ms, timeZone);
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.hh)}:${pad(p.mm)}:${pad(p.ss)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** The local date (YYYY-MM-DD) of an instant in a time zone. */
export function localDate(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

/**
 * A real calendar date "YYYY-MM-DD": month lengths and leap years checked (2027-02-29, 2027-04-31 are not). Here since
 * #310, next to `isoInstant` (the schedules use it too).
 */
export function isCalendarDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]!;
  return d <= days;
}

/**
 * The years a source's time may have (#310 review round 2): the finance tools look back five years at most, and every
 * date conversion here works for these four-digit years. A time outside is no time — never converted, never adjusted
 * (`Date.UTC` would read the year 0099 as 1999), never "the time asked".
 */
export const SOURCE_YEARS = { from: 1970, to: 2099 } as const;
const SOURCE_FROM = Date.UTC(SOURCE_YEARS.from, 0, 1);
const SOURCE_TO = Date.UTC(SOURCE_YEARS.to + 1, 0, 1);

/** An instant (ms) inside `SOURCE_YEARS` (UTC). */
export function isSourceTime(ms: number): boolean {
  return Number.isFinite(ms) && ms >= SOURCE_FROM && ms < SOURCE_TO;
}

/** A source's date (`YYYY-MM-DD`): a calendar date (`isCalendarDate`) of `SOURCE_YEARS`. */
export function isSourceDate(v: string): boolean {
  const year = Number(v.slice(0, 4));
  return isCalendarDate(v) && year >= SOURCE_YEARS.from && year <= SOURCE_YEARS.to;
}

const ISO_PARTS =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * An ISO date-time with its offset (`2026-12-14T10:14:55+09:00`, or `Z`) as an instant (ms) — only when it is a real
 * calendar date of `SOURCE_YEARS` (`isSourceDate`) and a wall time with a valid offset (#310 review rounds 1–2).
 * `Date.parse` would roll `2026-06-31` over to July; `Date.UTC` would read the year 0099 as 1999.
 */
export function isoInstant(s: string): number | undefined {
  const m = ISO_PARTS.exec(s);
  if (!m || !isSourceDate(`${m[1]}-${m[2]}-${m[3]}`)) return undefined;
  const year = Number(m[1]);
  const [hh, mi, ss] = [Number(m[4]), Number(m[5]), Number(m[6] ?? "0")];
  if (hh > 23 || mi > 59 || ss > 59) return undefined;
  let offset = 0;
  if (m[8]) {
    const [oh, om] = [Number(m[9]), Number(m[10])];
    if (oh > 23 || om > 59) return undefined;
    offset = (m[8] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  const wall = Date.UTC(year, Number(m[2]) - 1, Number(m[3]), hh, mi, ss);
  const t = wall + Math.round(Number(m[7] ?? "0") * 1000) - offset * 60_000;
  return isSourceTime(t) ? t : undefined;
}
