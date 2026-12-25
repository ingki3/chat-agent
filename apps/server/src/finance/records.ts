import {
  FINANCE_DISCLAIMER,
  FinanceMeta,
  financeLabel,
  type FinanceKind,
  type FinanceSource,
} from "@agentlee/shared";
import { isInvestmentTool } from "../instructions/assemble.js";
import {
  closeInstant,
  FX_TIME_ZONE,
  isClosedDay,
  isOpen,
  isoLocal,
  latestTradingDay,
  localDate,
  SESSIONS,
  sessionDayOf,
  zonedInstant,
  type Market,
} from "./calendar.js";

/**
 * Finance records (#30): how a tool stamps its numbers with `{ source, asOf, timeZone, delayed, kind }` and how
 * the service checks every stamp before a result leaves (`finalize`). A record is any object of the result with
 * an own `asOf` key; one whose stamp is incomplete is flagged (`metaMissing`) and the result gets the
 * `finance_meta_missing` warning — the answer check (checker.ts) then marks the answer.
 */

/** A stamp shared by the values observed together (one quote, one row). `asOf` null = not known. */
export type Stamp = {
  source: string;
  asOf: string | null;
  timeZone: string;
  delayed: boolean;
  kind: FinanceKind;
  /** The trading day the value belongs to (markets with sessions). */
  tradingDay?: string;
  /** The value is from before the latest trading day (the source lags). */
  stale?: boolean;
  /** An exchange-rate value (#324): labelled in KST (shared `financeAsOfLabel`), its `asOf` in New York time. */
  market?: "FX";
  /** `asOf` is when the tool asked, not a trade's time (#310): labelled "조회 기준", never a close. */
  queried?: true;
};

export type Value = Stamp & { value: number | null; unit?: string };

/** A value with its stamp (every value carries its own copy: "값마다"). */
export function val(value: number | null | undefined, stamp: Stamp, unit?: string): Value {
  const v = typeof value === "number" && Number.isFinite(value) ? value : null;
  return { value: v, ...(unit ? { unit } : {}), ...rowMeta(stamp) };
}

/** The stamp's metadata as it goes on a value or a row (the trading day is said once, above; `stale` when so). */
export function rowMeta(stamp: Stamp): Omit<Stamp, "tradingDay"> {
  return {
    source: stamp.source,
    asOf: stamp.asOf,
    timeZone: stamp.timeZone,
    delayed: stamp.delayed,
    kind: stamp.kind,
    ...(stamp.stale ? { stale: true } : {}),
    ...(stamp.market ? { market: stamp.market } : {}),
    ...(stamp.queried ? { queried: true as const } : {}),
  };
}

/**
 * The stamp of a value observed at `t` (ms) on a market, asked at `now`. Two questions, decided separately:
 * - **Is it the close?** Only when `t` is at or after that session's close. A market state outside the regular
 *   session (Naver `CLOSE`, Yahoo `POST`) does not confirm it: a delayed feed can still be showing a 15:40 trade
 *   after 16:00 (review #93 round 2). None of our sources has an explicit "this is the close" field for a quote.
 *   Then it is 종가 (`close`) of the trading day `t` belongs to, stamped with that day's own close time (13:00 ET
 *   on an early close). On a weekend or holiday the values are the latest trading day's — usually Friday for a
 *   Saturday request, the trading day before when Friday is a holiday — and still a close only when such a trade
 *   confirms it (#310; a history row without that day's trade time is "조회 기준": `historyRowStamp`). A close is
 *   final, never delayed; `stale` when that day is before the latest trading day.
 * - Otherwise it is a **장중 value with its own time**, never relabelled: delayed when the source says so (or does
 *   not say), and — once the session is over or the value is not from today's open session — `delayed` and
 *   `stale`: the close is not known yet (a 15:40 US value fetched at 16:01 stays "15:40 장중 (지연)").
 * FX trades around the clock: its value keeps its own time; it is the close only while the FX market is shut. Its
 * stamp says `market: "FX"`: the label shows the instant in KST (#324), the `asOf` stays in New York time.
 */
export function marketStamp(o: {
  market: Market;
  t: number | undefined;
  now: number;
  source: string;
  delayMinutes?: number | undefined;
  /** Time zone the asOf is written in (FX default: New York, whose 17:00 ends the FX day). */
  timeZone?: string;
}): Stamp {
  const intradayDelay = o.delayMinutes === undefined ? true : o.delayMinutes > 0;
  if (o.market === "FX") {
    const timeZone = o.timeZone ?? FX_TIME_ZONE;
    const fx = { source: o.source, timeZone, market: "FX" as const };
    if (o.t === undefined || !Number.isFinite(o.t))
      return { ...fx, asOf: null, delayed: false, kind: "close" };
    const asOf = isoLocal(o.t, timeZone);
    if (!isOpen("FX", o.now)) return { ...fx, asOf, delayed: false, kind: "close" };
    const fresh = o.now - o.t < 2 * 3600_000;
    return {
      ...fx,
      asOf,
      delayed: fresh ? intradayDelay : true,
      kind: "intraday",
      ...(fresh ? {} : { stale: true }),
    };
  }
  const { timeZone } = SESSIONS[o.market];
  if (o.t === undefined || !Number.isFinite(o.t))
    return { source: o.source, asOf: null, timeZone, delayed: false, kind: "close" };
  const day = sessionDayOf(o.market, o.t);
  const closeAt = closeInstant(o.market, day);
  if (o.t >= closeAt) {
    const stale = day < latestTradingDay(o.market, o.now);
    return {
      source: o.source,
      asOf: isoLocal(closeAt, timeZone),
      timeZone,
      delayed: false,
      kind: "close",
      tradingDay: day,
      ...(stale ? { stale } : {}),
    };
  }
  const live = isOpen(o.market, o.now) && day === localDate(o.now, timeZone);
  return {
    source: o.source,
    asOf: isoLocal(o.t, timeZone),
    timeZone,
    delayed: live ? intradayDelay : true,
    kind: "intraday",
    tradingDay: day,
    ...(live ? {} : { stale: true }),
  };
}

/**
 * The close of a given trading day (a history row, a finished week or month) — or the live stamp when that day is
 * today's open session. A daily history row goes through `historyRowStamp` (#310), which leaves to this the past
 * trading days' rows.
 */
export function dayStamp(o: {
  market: "KRX" | "US";
  day: string;
  now: number;
  source: string;
  /** When the row is today's open session: the time of its last value (default `now`). */
  liveAt?: number;
}): Stamp {
  const { timeZone } = SESSIONS[o.market];
  const today = localDate(o.now, timeZone);
  if (o.day === today && isOpen(o.market, o.now))
    return {
      source: o.source,
      asOf: isoLocal(o.liveAt ?? o.now, timeZone),
      timeZone,
      delayed: true,
      kind: "intraday",
      tradingDay: o.day,
    };
  return {
    source: o.source,
    asOf: isoLocal(closeInstant(o.market, o.day), timeZone),
    timeZone,
    delayed: false,
    kind: "close",
    tradingDay: o.day,
  };
}

/**
 * The stamp of a daily history row (#310): the row of the latest trading day is judged like a quote — by the
 * source's last trade (`trade.t`), with `marketStamp`, so the same trade gets the same label in the quote and in the
 * history (the close only when that trade is at or after the session's close). When there is no trade time, or it
 * belongs to another trading day, the row is not confirmed: it is stamped with the time the tool asked, labelled
 * "조회 기준" — never written as if that were a trade's time. Every other row is its day's close (`dayStamp`) only
 * when that day has one (`isClosedDay`, as #363's previous close): a row dated on a weekend or a holiday, or on a day
 * whose session is not over (today before the open), has no as-of (flagged, #379) — its prices stay.
 */
export function historyRowStamp(o: {
  market: "KRX" | "US";
  day: string;
  now: number;
  source: string;
  /** The source's last trade: its time (ms) and the delay the source states (minutes), when known and valid. */
  trade?: { t: number | undefined; delayMinutes?: number | undefined } | undefined;
}): Stamp {
  if (o.day !== latestTradingDay(o.market, o.now))
    return isClosedDay(o.market, o.day, o.now)
      ? dayStamp({ market: o.market, day: o.day, now: o.now, source: o.source })
      : marketStamp({ market: o.market, t: undefined, now: o.now, source: o.source });
  const t = o.trade?.t;
  if (t !== undefined && Number.isFinite(t) && sessionDayOf(o.market, t) === o.day)
    return marketStamp({
      market: o.market,
      t,
      now: o.now,
      source: o.source,
      delayMinutes: o.trade?.delayMinutes,
    });
  const { timeZone } = SESSIONS[o.market];
  const live = isOpen(o.market, o.now) && o.day === localDate(o.now, timeZone);
  return {
    source: o.source,
    asOf: isoLocal(o.now, timeZone),
    timeZone,
    delayed: true,
    kind: "intraday",
    tradingDay: o.day,
    queried: true,
    ...(live ? {} : { stale: true }),
  };
}

/**
 * The close of a finished FX day (#31, #324): Yahoo's FX bars are UTC days; the day's close is stamped at that date's
 * 17:00 New York time (the FX day's end, `FX_TIME_ZONE`) — or when asked, if that is earlier.
 */
export function fxDayCloseStamp(source: string, ymd: string, now: number): Stamp {
  return {
    source,
    asOf: isoLocal(Math.min(zonedInstant(ymd, "17:00", FX_TIME_ZONE), now), FX_TIME_ZONE),
    timeZone: FX_TIME_ZONE,
    delayed: false,
    kind: "close",
    market: "FX",
  };
}

/** A figure of a period or a date (financial statements, estimates): stamped with that date. */
export function dateStamp(source: string, ymd: string, timeZone: string, kind: FinanceKind): Stamp {
  return {
    source,
    asOf: isoLocal(zonedInstant(ymd, "00:00", timeZone), timeZone),
    timeZone,
    delayed: false,
    kind,
  };
}

/** A filing: stamped with when it was filed. */
export function filingStamp(source: string, t: number | undefined, timeZone: string): Stamp {
  return {
    source,
    asOf: t !== undefined && Number.isFinite(t) ? isoLocal(t, timeZone) : null,
    timeZone,
    delayed: false,
    kind: "filing",
  };
}

export { FX_TIME_ZONE };

// ---- the check before a result leaves --------------------------------------------------------------------

/** What a label is made of: the five fields every stamp has, and the two optional ones (#324, #310). */
const META_KEYS = ["source", "asOf", "timeZone", "delayed", "kind", "market", "queried"] as const;

/**
 * Checks every record (object with an own `asOf`) of a tool's data: a complete stamp adds its source to the
 * result's `sources`; an incomplete one gets `metaMissing: [fields]` and counts as missing.
 */
export function checkRecords(data: unknown): { sources: FinanceSource[]; missing: number } {
  const sources = new Map<string, FinanceSource>();
  let missing = 0;
  const walk = (x: unknown, depth: number) => {
    if (depth > 8 || !x || typeof x !== "object") return;
    if (Array.isArray(x)) {
      for (const y of x) walk(y, depth + 1);
      return;
    }
    const o = x as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(o, "asOf")) {
      // Only the keys the record has: an optional one it lacks is not made `undefined` in what the sources carry.
      const r = FinanceMeta.safeParse(
        Object.fromEntries(META_KEYS.flatMap((k) => (o[k] === undefined ? [] : [[k, o[k]]]))),
      );
      if (r.success) {
        const label = financeLabel(r.data);
        if (!sources.has(label)) sources.set(label, { ...r.data, label });
      } else {
        o.metaMissing = [...new Set(r.error.issues.map((i) => String(i.path[0])))];
        missing++;
      }
    }
    for (const [k, v] of Object.entries(o)) if (k !== "metaMissing") walk(v, depth + 1);
  };
  walk(data, 0);
  return { sources: [...sources.values()], missing };
}

/**
 * The result a finance tool returns: its data, the distinct sources of its numbers, warnings and — from an investment
 * tool only (#256, `isInvestmentTool`, the rule of the answer's note too) — the disclaimer. The exchange rate's result
 * has none: an amount converted to won is no investment advice.
 */
export function finalize(tool: string, data: Record<string, unknown>) {
  const { sources, missing } = checkRecords(data);
  return {
    tool,
    ...data,
    sources,
    warnings: missing ? ["finance_meta_missing"] : [],
    ...(isInvestmentTool(tool) ? { disclaimer: FINANCE_DISCLAIMER } : {}),
  };
}

// ---- untrusted values ------------------------------------------------------------------------------------

/** A short third-party string: control characters out, whitespace collapsed, bounded. */
export function txt(v: unknown, max = 80): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v
    // eslint-disable-next-line no-control-regex -- removing control characters is the point
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t ? t.slice(0, max) : undefined;
}

/** A number from a source: numbers as they are, "206,000" / "-1,700" / "3.57" / "1.2%" as numbers, else null. */
export function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (v && typeof v === "object" && "raw" in v) return num((v as { raw: unknown }).raw);
  if (typeof v !== "string") return null;
  const t = v.replace(/[,%\s]/g, "");
  if (!/^[+-]?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}

/** Rounds a computed figure for display (no float noise in the output). */
export const round = (v: number | null, digits = 4): number | null =>
  v === null || !Number.isFinite(v) ? null : Number(v.toFixed(digits));
