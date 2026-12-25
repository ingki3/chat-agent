import { z } from "zod";
import { isoLocal, localDate } from "./zoned-time.js";

/**
 * Finance values (#30, PRD FR-7.6·7.8). Every number a finance tool returns carries where it came from and as of
 * when: `{ source, asOf, timeZone, delayed, kind }`. `asOf` is an ISO time *with its offset* in the market's own
 * time zone (`2026-11-13T15:30:00+09:00`), so it can be shown as "15:30 KST" without guessing.
 */

/** 종가 · 장중 · 보고치(재무) · 추정치(컨센서스) · 공시 · 계산값(기술 지표). */
export const FinanceKind = z.enum(["close", "intraday", "reported", "estimate", "filing", "computed"]);
export type FinanceKind = z.infer<typeof FinanceKind>;

/** ISO 8601 date-time with an explicit offset (or Z). */
export const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

export const FinanceMeta = z.object({
  source: z.string().trim().min(1).max(80),
  asOf: z.string().regex(ISO_WITH_OFFSET),
  timeZone: z.string().min(1).max(64),
  delayed: z.boolean(),
  kind: FinanceKind,
  /**
   * An exchange-rate value (#324): its `asOf` stays in New York time (the FX day ends there), and its label shows the
   * same instant in KST. Optional, so a web build from before reads it (it drops the field) and shows the label.
   */
  market: z.literal("FX").optional(),
  /**
   * `asOf` is when the tool asked, not the time of a trade: the source gave none that could be trusted (#310 — the
   * latest trading day's history row). Its label says so ("조회 기준"); it is never a close.
   */
  queried: z.literal(true).optional(),
});
export type FinanceMeta = z.infer<typeof FinanceMeta>;

/** One distinct source + as-of of an answer, with its human label ("네이버 증권 · 2026-11-13 15:30 KST 종가"). */
export const FinanceSource = FinanceMeta.extend({ label: z.string().min(1).max(160) });
export type FinanceSource = z.infer<typeof FinanceSource>;

/**
 * Shown in the source note of an answer that used an investment finance tool — and only of such an answer (FR-7.8,
 * #185; #256: not of an answer whose only finance tool was the exchange rate).
 */
export const FINANCE_DISCLAIMER =
  "투자 판단의 참고 자료일 뿐이며 투자 권유가 아닙니다. Agent Lee는 매수·매도 같은 거래를 하지 않습니다.";

/**
 * What the finance output check found missing in an answer: no source named, no as-of date, or a tool value
 * that came back without its metadata (or from a finance tool that does not report it).
 */
export const FinanceMissing = z.enum(["source", "as_of", "tool_meta"]);
export type FinanceMissing = z.infer<typeof FinanceMissing>;

/** How many lines a note's `sources` holds; the ones after them are in its `more` (#400) — none is left out. */
export const FINANCE_NOTE_MAX_SOURCES = 12;

const KIND_LABEL: Record<FinanceKind, string> = {
  close: "종가",
  intraday: "장중",
  reported: "보고치",
  estimate: "추정치",
  filing: "공시",
  computed: "계산값",
};
const ZONE_LABEL: Record<string, string> = {
  "Asia/Seoul": "KST",
  "America/New_York": "ET",
  UTC: "UTC",
};

/** "Yahoo Finance · 2026-11-13 16:00 ET 종가", "네이버 증권 · 2026-11-13 10:12 KST 장중 (지연)". */
export function financeLabel(m: FinanceMeta): string {
  return `${m.source} · ${financeAsOfLabel(m)}`;
}

/** The zone an exchange rate's as-of is shown in (#324: the users read Korean time). */
export const FX_DISPLAY_TIME_ZONE = "Asia/Seoul";
/** Where the FX day ends (17:00) — the date of an exchange rate's close. */
const FX_DAY_TIME_ZONE = "America/New_York";

/**
 * The as-of part of a finance source (#185: shown next to the source's name in the answer's source note):
 * "2026-11-13 16:00 ET 종가", "2026-11-13 10:12 KST 장중 (지연)", "2026-09-30 보고치".
 * - An exchange rate (#324, `market: "FX"`) is shown in KST: "2026-12-15 09:58 KST 장중 (지연)". Its close keeps the
 *   date of its FX day (which ends at 17:00 New York time) and says in brackets when that was in Korea:
 *   "2026-11-25 종가 (11-26 07:00 KST)" — the date of the rate's table row, not one day later.
 * - A time that is only when the tool asked (#310, `queried`): "2026-12-14 10:15 KST 조회 기준 장중 (지연)".
 */
export function financeAsOfLabel(m: FinanceMeta): string {
  const kind = `${KIND_LABEL[m.kind]}${m.delayed ? " (지연)" : ""}`;
  if (m.market === "FX") {
    const t = Date.parse(m.asOf);
    const kst = isoLocal(t, FX_DISPLAY_TIME_ZONE);
    if (m.kind === "close")
      return `${localDate(t, FX_DAY_TIME_ZONE)} ${kind} (${kst.slice(5, 10)} ${kst.slice(11, 16)} KST)`;
    return `${kst.slice(0, 10)} ${kst.slice(11, 16)} KST ${kind}`;
  }
  const date = m.asOf.slice(0, 10);
  const time = m.asOf.slice(11, 16);
  const zone = ZONE_LABEL[m.timeZone] ?? m.timeZone;
  // Reported figures belong to a period, not a moment, and a filing known by its date only has no time.
  const dateOnly =
    m.kind === "reported" ||
    m.kind === "estimate" ||
    (m.kind === "filing" && m.asOf.slice(11, 19) === "00:00:00");
  const when = dateOnly ? date : `${date} ${time} ${zone}`;
  return `${when} ${m.queried ? "조회 기준 " : ""}${kind}`;
}

/** The as-of part of a source's stored label (what the server wrote), or the same text made from its fields. */
export function financeSourceAsOf(s: FinanceSource): string {
  const prefix = `${s.source} · `;
  return s.label.startsWith(prefix) ? s.label.slice(prefix.length) : financeAsOfLabel(s);
}

/** This many sources that differ only in their date and time read as one line (#400). */
export const FINANCE_LINE_MERGE_MIN = 3;

/** What makes two sources the same one: everything but the date and time. */
const lineKey = (s: FinanceSource) =>
  JSON.stringify([s.source, s.kind, s.delayed, s.timeZone, s.market ?? null, s.queried ?? null]);

/**
 * The lines an answer's data sources read as (#400, docs/decisions/sources.md 13절). Fewer than
 * `FINANCE_LINE_MERGE_MIN` of the same source stay as they are, in place. More become one line where the first of
 * them stood: the latest one's fields, labelled "Yahoo Finance · 2026-12-03 ~ 2026-12-18 16:00 ET 종가 (12개)".
 * Pure, and the same again on its own result.
 */
export function financeSourceLines(sources: readonly FinanceSource[]): FinanceSource[] {
  const groups = new Map<string, FinanceSource[]>();
  for (const s of sources) {
    const group = groups.get(lineKey(s));
    if (group) group.push(s);
    else groups.set(lineKey(s), [s]);
  }
  const merged = new Set<string>();
  return sources.flatMap((s) => {
    const key = lineKey(s);
    const group = groups.get(key)!;
    if (group.length < FINANCE_LINE_MERGE_MIN) return [s];
    if (merged.has(key)) return [];
    merged.add(key);
    let earliest = s;
    let latest = s;
    for (const g of group) {
      if (Date.parse(g.asOf) < Date.parse(earliest.asOf)) earliest = g;
      if (Date.parse(g.asOf) > Date.parse(latest.asOf)) latest = g;
    }
    const from = financeSourceAsOf(earliest).slice(0, 10);
    const label = `${s.source} · ${from} ~ ${financeSourceAsOf(latest)} (${group.length}개)`;
    return [{ ...latest, label }];
  });
}

// ---- Stock symbols (#31) --------------------------------------------------------------------------------------

/** KR = KOSPI/KOSDAQ (6-digit KRX code), US = a US ticker. */
export const StockMarket = z.enum(["KR", "US"]);
export type StockMarket = z.infer<typeof StockMarket>;
export const KR_CODE = /^\d{6}$/;
export const US_TICKER = /^[A-Z][A-Z0-9.-]{0,9}$/;
/** "005930" → KR, "AAPL" → US (6 digits are always a KRX code). */
export function marketOf(symbol: string): StockMarket | undefined {
  if (KR_CODE.test(symbol)) return "KR";
  if (US_TICKER.test(symbol)) return "US";
  return undefined;
}
