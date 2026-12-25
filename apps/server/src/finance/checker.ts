import {
  FINANCE_DISCLAIMER,
  FINANCE_NOTE_MAX_SOURCES,
  FX_DISPLAY_TIME_ZONE,
  FinanceMeta,
  FinanceNotePart,
  FinanceSource,
  financeLabel,
  financeSourceLines,
  isoLocal,
  type FinanceMissing,
  type MessagePart,
} from "@agentlee/shared";
import { isInvestmentTool } from "../instructions/assemble.js";
import { sourceKindOf } from "../sources/provenance.js";
import { FX_TIME_ZONE } from "./calendar.js";

/**
 * The finance part of an answer's source note (#30, #185, PRD FR-7.6·7.8). Finance results are one kind of source
 * (`sources/provenance.ts`): the note is due **only when this answer called a finance tool** — never because the
 * answer's text has figures or because earlier answers of the conversation used finance tools (#185: that
 * conversation-wide carry-over put finance sources and the disclaimer under answers that used none). It runs on
 * every such answer — any user, scheduled runs (#33), stopped answers and partial answers recovered after a restart —
 * whichever runtime wrote it:
 * - collects the sources (provider, as-of time and zone, delayed, kind) and the numbers this answer's finance tools
 *   returned;
 * - checks the answer **figure by figure** against them: each figure needs its source and its as-of date (and, for
 *   an intraday value, the time with its zone) in the same sentence or in a sentence without figures of the same
 *   paragraph (a header or a footnote). A figure that equals a tool value must name *that* value's source and date.
 *   The check only says what to warn about; whether there is a note at all is decided by the tool calls alone;
 * - returns a `finance_note` part with the sources, what was missing, and the investment disclaimer — only when the
 *   answer called an investment tool (#256, `isInvestmentTool`: any finance tool but the exchange rate, a failed
 *   call too). An answer whose only finance tool was `fx_usdkrw` keeps its sources and warning, with the disclaimer
 *   `""` (none). The chat screen shows the note in the answer's one source note, with the citation note
 *   (`citations/checker.ts`) if there is one.
 * The note is the server's, after the runtime's text: a runtime cannot leave it out or word it away.
 */

/** One number a finance tool returned, with the label of its stamp. */
export type FinanceValue = { n: number; source: FinanceSource };

/** What one answer's finance tool calls returned. */
export type FinanceEvidence = {
  /** A finance tool was called. */
  used: boolean;
  /** An investment finance tool was called (#256: any but the exchange rate — a failed or refused call counts). */
  investment: boolean;
  /** In the order the results ended — what the answer check reads. */
  sources: FinanceSource[];
  /** The same sources in the order their tools were called (#400) — what the note shows. */
  noteSources: FinanceSource[];
  values: FinanceValue[];
  /** Codes, tickers, names and other identifiers in the calls and results: not figures in the answer. */
  identifiers: string[];
  /** A finance result came back without complete stamps (or from a tool that does not stamp). */
  toolMetaMissing: boolean;
};

/** A tool result as an object (adapters hand our JSON text through parsed; a string is parsed here). */
function asObject(output: unknown): Record<string, unknown> | undefined {
  let o = output;
  if (typeof o === "string") {
    try {
      o = JSON.parse(o) as unknown;
    } catch {
      return undefined;
    }
  }
  return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, unknown>) : undefined;
}

const META_KEYS = new Set(["source", "asOf", "timeZone", "delayed", "kind", "unit", "label", "stale"]);
const ID_KEYS = new Set([
  "code",
  "symbol",
  "ticker",
  "cik",
  "corpCode",
  "stockCode",
  "accessionNumber",
  "receiptNo",
  "name",
  "company",
  "index",
  "exchange",
  "title",
  "form",
  "items",
  "tickers",
]);

/** Numbers of stamped records (a value record or a row) and identifiers, at any depth. */
function walkResult(x: unknown, values: FinanceValue[], ids: Set<string>, depth = 0): void {
  if (depth > 8 || !x || typeof x !== "object") return;
  if (Array.isArray(x)) {
    for (const y of x) walkResult(y, values, ids, depth + 1);
    return;
  }
  const o = x as Record<string, unknown>;
  let stamp: FinanceSource | undefined;
  if (Object.prototype.hasOwnProperty.call(o, "asOf")) {
    const m = FinanceMeta.safeParse(o);
    if (m.success) stamp = { ...m.data, label: financeLabel(m.data) };
  }
  for (const [k, v] of Object.entries(o)) {
    if (ID_KEYS.has(k)) {
      // Only the strings under an identifier key are identifiers; objects under it (`items: [{ lastClose: … }]`,
      // finance_chart #31) are records like any other — their numbers are figures (review #111).
      const list = Array.isArray(v) ? v : [v];
      for (const s of list) if (typeof s === "string" && /\d/.test(s)) ids.add(s);
      for (const x of list) if (x && typeof x === "object") walkResult(x, values, ids, depth + 1);
      continue;
    }
    if (stamp && typeof v === "number" && Number.isFinite(v) && !META_KEYS.has(k))
      values.push({ n: v, source: stamp });
    else walkResult(v, values, ids, depth + 1);
  }
}

export function financeEvidence(parts: readonly MessagePart[]): FinanceEvidence {
  /** The finance calls in the order they were made, each with the labels its result returned. */
  const calls = new Map<string, string[]>();
  const ids = new Set<string>();
  // By the calls, never their results: a call that failed was still made (as for `used`).
  let investment = false;
  for (const p of parts)
    if (p.type === "tool_call" && sourceKindOf(p.name) === "finance") {
      calls.set(p.id, []);
      if (isInvestmentTool(p.name)) investment = true;
      for (const v of Object.values(asObject(p.input) ?? {})) if (typeof v === "string") ids.add(v);
    }
  const sources = new Map<string, FinanceSource>();
  const values: FinanceValue[] = [];
  let toolMetaMissing = false;
  for (const p of parts) {
    if (p.type !== "tool_result" || p.isError) continue;
    const labels = calls.get(p.callId);
    if (!labels) continue;
    const o = asObject(p.output);
    // An error answer carries no numbers.
    if (!o || typeof o.error === "string") continue;
    walkResult(o, values, ids);
    if (!Array.isArray(o.sources)) {
      // A finance result that does not say where its numbers come from (e.g. the kr-stock-skill fallback).
      toolMetaMissing = true;
      continue;
    }
    for (const s of o.sources) {
      const r = FinanceSource.safeParse(s);
      if (r.success) {
        sources.set(r.data.label, r.data);
        labels.push(r.data.label);
      } else toolMetaMissing = true;
    }
    if (Array.isArray(o.warnings) && o.warnings.includes("finance_meta_missing")) toolMetaMissing = true;
  }
  return {
    used: calls.size > 0,
    investment,
    sources: [...sources.values()],
    noteSources: [...new Set([...calls.values()].flat())].map((label) => sources.get(label)!),
    values,
    identifiers: [...ids],
    toolMetaMissing,
  };
}

// ---- figures ----------------------------------------------------------------------------------------------

/**
 * Digits that are not figures: dates, times, years and quarters, filing forms (8-K, 10-Q, Form 4, 13F-HR, S-1),
 * index names with numbers (S&P 500, KOSPI 200), ordinals and list markers, and 6-digit codes with a leading zero.
 */
/** A unit or magnitude after a number makes it an amount, never an identifier. */
const UNIT_AFTER = String.raw`\s*(?:원|달러|불|엔|위안|유로|%|퍼센트|pt|포인트|주|배|bp|천|만|억|조|[KMBT](?![A-Za-z])|USD|KRW)`;
const NUM_END = String.raw`(?!\d|[,.]\d|${UNIT_AFTER})`;
const NUM_START = String.raw`(?<![\d,.$₩])`;
/** Words around the number in Korean ETF names. */
const ETF_WORDS = [
  "미국",
  "코리아",
  "차이나",
  "중국",
  "일본",
  "인도",
  "글로벌",
  "선진국",
  "S&P",
  "나스닥",
  "NASDAQ",
  "코스피",
  "KOSPI",
  "코스닥",
  "KOSDAQ",
  "KRX",
  "MSCI",
  "TOP",
  "선물",
  "레버리지",
  "인버스",
  "커버드콜",
  "채권",
  "국채",
  "액티브",
  "TR",
  "IT",
  "반도체",
].join("|");

/**
 * Markdown marks an answer may put in or around an exchange rate's label (#324 review round 7): bold, italic, strike
 * and code — `**`, `__`, `~~`, `*`, `_`, `` ` ``. They are not what the answer reads.
 */
const MARKS = /\*\*|__|~~|\*|_|`/g;

/**
 * `text` as it reads — the marks dropped — with, for each character of the reading, its place in `text` (and one more
 * for the end). The exchange rate's labels are found in this reading (`readMatches`), so a label with emphasis in it
 * — "(12-12 **06:59** KST)", "**2026-12-11 종가** (…)" — is the plain label: no figures in it, the same pair of
 * dates. One reading for the figures (`figuresOf`) and for the as-of (`hasAsOf`).
 */
function reading(text: string): { text: string; at: number[] } {
  let read = "";
  const at: number[] = [];
  let i = 0;
  const keep = (to: number) => {
    for (; i < to; i++) {
      read += text[i];
      at.push(i);
    }
  };
  for (const m of text.matchAll(MARKS)) {
    keep(m.index);
    i = m.index + m[0].length;
  }
  keep(text.length);
  at.push(text.length);
  return { text: read, at };
}

/** Where `re` (global) matches `text` as it reads: each match, with its place (start, end) in `text`. */
function readMatches(text: string, re: RegExp) {
  const r = reading(text);
  return [...r.text.matchAll(re)].map((m) => ({
    m,
    start: r.at[m.index]!,
    end: r.at[m.index + m[0].length - 1]! + 1,
  }));
}

/** As many spaces: what is taken out of a text leaves everything after it where it was. */
const blank = (s: string) => " ".repeat(s.length);

/** `text` with each of those places blanked. */
function blankOut(text: string, places: readonly { start: number; end: number }[]): string {
  let out = text;
  for (const p of places) out = out.slice(0, p.start) + blank(out.slice(p.start, p.end)) + out.slice(p.end);
  return out;
}

/** The KST moment in brackets of an exchange rate's close label (#324): "(11-26 07:00 KST)", "(11.26 07:00 KST)". */
const FX_LABEL_MOMENT = /[(（]\s*\d{1,2}[-./]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\s*KST\s*[)）]/g;

const NOT_FIGURES: RegExp[] = [
  /\d{4}\s*[-./년]\s*\d{1,2}\s*[-./월]\s*\d{1,2}\s*일?/g,
  /\d{1,2}\s*월\s*\d{1,2}\s*일/g,
  /(?<![\d.,])\d{1,2}\/\d{1,2}(?![\d/])/g,
  /\d{1,2}:\d{2}(:\d{2})?/g,
  /\d{1,2}\s*시(\s*\d{1,2}\s*분)?(?![가-힣])/g,
  /\d{4}\s*년/g,
  /\d\s*분기/g,
  /\b(?:[1-4]Q\d{0,4}|Q[1-4]|FY\s*\d{2,4})\b/gi,
  /\b\d{1,2}-[A-Z]{1,2}\b/g,
  /\b[A-Z]{1,2}-\d{1,2}\b/g,
  /\b13[FDG](?:-[A-Z]{1,3})?(?:\/A)?\b/gi,
  /\bForm\s*\d+[A-Z]?\b/gi,
  /\b(?:items?|아이템)\s*\d+(?:\.\d+)?(?:\s*,\s*\d+(?:\.\d+)?)*/gi,
  // Index names with numbers — the number must end there (나스닥 10000pt is a level, not "NASDAQ 100").
  new RegExp(
    String.raw`(?:S&P\s*500|Russell\s*2000|(?:KOSPI|코스피)\s*200|(?:NASDAQ|나스닥)[-\s]*100|(?:Dow|다우)\s*30)${NUM_END}`,
    "gi",
  ),
  // Korean ETF brands carry numbers in their names (KODEX 200, TIGER 미국S&P500, KODEX 200선물인버스2X): the brand,
  // known market words, the number — which must not be an amount (no unit right after its digits: KODEX 84540원
  // is a price) — and known suffix words. Nothing else is taken with it.
  new RegExp(
    String.raw`\b(?:KODEX|TIGER|KBSTAR|RISE|ACE|SOL|HANARO|KOSEF|ARIRANG|PLUS|KIWOOM)(?:\s*(?:${ETF_WORDS}))*\s*\d+${NUM_END}(?:\s*(?:${ETF_WORDS}|\d?X))*`,
    "g",
  ),
  /\d+\s*번째/g,
  /^\s*\d+[.)]\s/gm,
  /\[\d+\]/g,
  new RegExp(String.raw`${NUM_START}0\d{5}${NUM_END}`, "g"),
];

const ANY_MARKS = "[*_~`]*";
/**
 * The indicators' names as the user settled them (#369 C4), and no other spelling or setting: a wider pattern would
 * take a real value for a name. Only unbroken, as written: a mark inside one (`RSI(1*4)`, `**20일** 이동평균`) breaks
 * it, whatever the screen makes of the mark. What stands before a name is read through the marks around it — `1**20일
 * 이동평균**` is 120일 — and a comma there is a list's (`RSI(14),20일 이동평균`), or after a digit the number's own.
 */
const INDICATOR_NAMES = new RegExp(
  [
    String.raw`(?=RSI|MACD)(?<![A-Za-z0-9]${ANY_MARKS})(?:RSI\(14\)|MACD\(12, ?26, ?9\))`,
    String.raw`볼린저(?: ?밴드)?\(20, ?2σ?\)`,
    String.raw`(?=[25])(?<!(?:[\d.$₩]|\d${ANY_MARKS},)${ANY_MARKS})(?:20·50·200|20일·50일·200|20|50|200)일 ?이동평균`,
  ].join("|"),
  "g",
);

/** What stands between two whole names joined by a "+"; and a sign before what follows, marks or not. */
const JOINED = new RegExp(String.raw`^${ANY_MARKS}\+${ANY_MARKS}$`);
const SIGNED = new RegExp(String.raw`[+-]${ANY_MARKS}$`);

/**
 * The names' places in a sentence as written, in order: a ticker spelled `RSI` is still in it. `left` is the sentence
 * with what is no figure blanked: a name whose first number went with a date (`11월 20일·50일·200일 이동평균`) is none.
 */
function indicatorNames(text: string, left: string) {
  const names: { start: number; end: number }[] = [];
  let [at, isName] = [0, false]; // where the last match ended, and whether it was a name
  for (const m of text.matchAll(INDICATOR_NAMES)) {
    // A "+" right after a whole name joins the next one to it (`RSI(14)+20일 이동평균`); any other is the number's sign.
    const before = text.slice(at, m.index);
    const joined = isName && JOINED.test(before);
    isName = !/^\d/.test(m[0]) || (left[m.index] !== " " && (joined || !SIGNED.test(before)));
    at = m.index + m[0].length;
    if (isName) names.push({ start: m.index - (joined ? 1 : 0), end: at });
  }
  return names;
}

/**
 * A number and an optional magnitude (20.6만, 1.2억, 3.5조, 1.2B, 500K). Korean compound amounts (`20만 6000원`,
 * `20만6000원`, `1억 2,300만 4,000원`) are joined into one figure in `figuresOf`.
 */
const FIGURE = /[+-]?\d[\d,]*(?:\.\d+)?(?:\s*([십백천]?[만억조]|천|[KMBT](?![A-Za-z])))?/g;
const KOREAN_PREFIX: Record<string, number> = { 십: 10, 백: 100, 천: 1000 };
/** 만 = 1e4, 천만 = 1e7, 백억 = 1e10, K = 1e3 … */
const magnitude = (u: string) => (u.length === 2 ? KOREAN_PREFIX[u[0]!]! * MAGNITUDE[u[1]!]! : MAGNITUDE[u]!);
const MAGNITUDE: Record<string, number> = {
  천: 1e3,
  만: 1e4,
  억: 1e8,
  조: 1e12,
  K: 1e3,
  M: 1e6,
  B: 1e9,
  T: 1e12,
};
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A figure: its value (magnitude applied) and how far a value may be from it and still be the same number. `inName`:
 * it is part of an indicator's name — a figure of its sentence, but not one to check.
 */
export type Figure = { n: number; tolerance: number; inName?: true };

/** The figures of a text, identifiers and non-figure digits taken out — blanked, so each stands where it is written. */
export function figuresOf(text: string, identifiers: readonly string[] = []): Figure[] {
  let t = text;
  // Longest first, so a code inside a longer identifier goes with it. Only as a whole token, and never when an
  // amount is written: 373220원 (code 373220) or 4달러 (CIK 4) are prices, ₩373220 too.
  for (const id of [...new Set(identifiers)].sort((a, b) => b.length - a.length)) {
    if (!id.trim()) continue;
    const re = new RegExp(
      String.raw`(?<![A-Za-z0-9,.$₩])${escapeRe(id)}(?![A-Za-z0-9]|[,.]\d|${UNIT_AFTER})`,
      "g",
    );
    t = t.replace(re, (m) => blank(m));
  }
  // The KST moment of an exchange rate's close label, "2026-11-25 종가 (11-26 07:00 KST)" (#324), as the answer reads
  // it — emphasis in it or not (review round 7): before the time pattern below takes its time and leaves "11-26" as
  // two numbers — a label quoted as a paragraph's header must stay a sentence without figures.
  t = blankOut(t, readMatches(t, FX_LABEL_MOMENT));
  for (const re of NOT_FIGURES) t = t.replace(re, (m) => blank(m));
  type Part = { n: number; mult: number; korean: boolean; tolerance: number; start: number; end: number };
  const parts: Part[] = [...t.matchAll(FIGURE)].flatMap((m) => {
    const digits = /[+-]?\d[\d,]*(?:\.\d+)?/.exec(m[0])![0].replace(/,/g, "");
    const base = Number(digits);
    if (!Number.isFinite(base)) return [];
    const mult = m[1] ? magnitude(m[1]) : 1;
    const decimals = digits.includes(".") ? digits.split(".")[1]!.length : 0;
    // Half a unit of the last written digit: 20.6만 covers 205,500–206,500; 206,000 only 206,000 (±0.5).
    return [
      {
        n: base * mult,
        mult,
        korean: !!m[1] && /[천만억조]/.test(m[1]),
        tolerance: 0.5 * 10 ** -decimals * mult,
        start: m.index,
        end: m.index + m[0].length,
      },
    ];
  });
  // Marked, not blanked: the other figures stay exactly as they are read without the names.
  const names = parts.length ? indicatorNames(text, t) : [];
  let k = 0;
  // Korean compound amounts: 조 → 억 → 만 → (천) → units, each part a smaller unit, only spaces between.
  const out: Figure[] = [];
  for (let i = 0; i < parts.length;) {
    const head = parts[i]!;
    let n = head.n;
    let last = head;
    let j = i + 1;
    while (j < parts.length) {
      const next = parts[j]!;
      const gap = t.slice(last.end, next.start);
      if (
        !last.korean ||
        !(next.korean || next.mult === 1) ||
        !/^\s*$/.test(gap) ||
        next.mult >= last.mult ||
        next.n < 0
      )
        break;
      // A leading sign applies to the whole amount: -1만 2천원 is -12,000, not -8,000.
      n += head.n < 0 ? -next.n : next.n;
      last = next;
      j++;
    }
    // The precision is that of the last written part (20만 6000원: ±0.5).
    while (k < names.length && names[k]!.end < last.end) k++;
    const inName = k < names.length && names[k]!.start <= head.start;
    out.push({ n, tolerance: last.tolerance, ...(inName ? { inName } : {}) });
    i = j;
  }
  return out;
}

// ---- naming a source, a date, a time ------------------------------------------------------------------------

/** Names a reader would recognise for each source (the answer may say "네이버", "Yahoo", "DART"…). */
const ALIASES: [RegExp, RegExp][] = [
  [/네이버/, /네이버|naver/i],
  [/yahoo/i, /yahoo|야후/i],
  [/dart/i, /dart|다트|전자공시/i],
  [/sec|edgar/i, /\bsec\b|edgar|미국\s*증권거래위원회/i],
];

function namesSource(text: string, source: string): boolean {
  if (text.includes(source)) return true;
  return ALIASES.some(([which, alias]) => which.test(source) && alias.test(text));
}

/** The as-of date of a source written the ways an answer may write it: 2026-11-13, 2026.11.13, 11월 13일, 11/13. */
function namesDate(text: string, asOf: string): boolean {
  const [y, m, d] = asOf.slice(0, 10).split("-") as [string, string, string];
  const mm = String(Number(m));
  const dd = String(Number(d));
  const pats = [
    `${y}\\s*[-./년]\\s*0?${mm}\\s*[-./월]\\s*0?${dd}(?!\\d)`,
    `(?<!\\d)0?${mm}\\s*월\\s*0?${dd}\\s*일`,
    `(?<![\\d./-])0?${mm}[./]0?${dd}(?![\\d./])`,
  ];
  return pats.some((p) => new RegExp(p).test(text));
}

const ZONE_WORDS: Record<string, RegExp> = {
  "Asia/Seoul": /KST|한국\s*시[간각]|서울/,
  "America/New_York": /\bE[SD]?T\b|뉴욕|미\s*동부|미국\s*동부\s*시[간각]/,
};

/** The as-of time (HH:MM) with its zone — required for an intraday value, whose time is part of the fact. */
function namesTime(text: string, asOf: string, timeZone: string): boolean {
  const hh = Number(asOf.slice(11, 13));
  const mm = asOf.slice(14, 16);
  const time = new RegExp(`(?<!\\d)0?${hh}:${mm}(?!\\d)`).test(text);
  const zone = (ZONE_WORDS[timeZone] ?? new RegExp(timeZone.replace(/[/]/g, "\\/"))).test(text);
  return time && zone;
}

/**
 * An exchange rate's close as its label writes it (#324): "2026-12-11 종가 (12-12 06:59 KST)" — and the same shape
 * with other separators ("2026.12.11 종가 (12/12 06:59 KST)"). Groups: the FX day (y, m, d), the date in Korea (m, d).
 * Matched on the text as it reads (`readMatches`), emphasis in the label or not (review round 7).
 */
const FX_CLOSE_LABEL =
  /(\d{4})[-./](\d{1,2})[-./](\d{1,2})\s*종가\s*[(（]\s*(\d{1,2})[-./](\d{1,2})\s+\d{1,2}:\d{2}(?::\d{2})?\s*KST\s*[)）]/g;

/**
 * The source's as-of is named: its date (and for an intraday value its time with its zone). An exchange rate (#324)
 * is stamped in New York time and shown in KST — either zone's spelling of that one instant counts:
 * - intraday: the date and the time of one zone, and that zone's words in the text (`namesTime`);
 * - a close: its label as written — the FX day's date and, in brackets, the date in Korea, checked as one pair (a
 *   label of another pair names nothing, and its dates are not read again — review round 2) — or either zone's date.
 * A zone word is not paired with the date or time it is written at (W7 decision, 2026-12-14): a date written with the
 * other zone — "12월 12일 16:59 ET" for Friday 16:59 New York = Saturday 06:59 Seoul — still counts. A known gap: #369.
 */
function hasAsOf(text: string, s: FinanceSource): boolean {
  if (s.market !== "FX")
    return namesDate(text, s.asOf) && (s.kind !== "intraday" || namesTime(text, s.asOf, s.timeZone));
  const t = Date.parse(s.asOf);
  const ny = { asOf: isoLocal(t, FX_TIME_ZONE), zone: FX_TIME_ZONE };
  const kst = { asOf: isoLocal(t, FX_DISPLAY_TIME_ZONE), zone: FX_DISPLAY_TIME_ZONE };
  if (s.kind === "intraday")
    return [ny, kst].some((f) => namesDate(text, f.asOf) && namesTime(text, f.asOf, f.zone));
  const part = (iso: string, from: number, to: number) => Number(iso.slice(from, to));
  const labels = readMatches(text, FX_CLOSE_LABEL);
  for (const { m } of labels)
    if (
      Number(m[1]) === part(ny.asOf, 0, 4) &&
      Number(m[2]) === part(ny.asOf, 5, 7) &&
      Number(m[3]) === part(ny.asOf, 8, 10) &&
      Number(m[4]) === part(kst.asOf, 5, 7) &&
      Number(m[5]) === part(kst.asOf, 8, 10)
    )
      return true;
  const rest = blankOut(text, labels);
  return [ny, kst].some((f) => namesDate(rest, f.asOf));
}

/** Same number as written, within the precision it was written with (the sign may be said in words). */
function sameNumber(figure: Figure, v: number): boolean {
  return Math.abs(Math.abs(v) - Math.abs(figure.n)) <= figure.tolerance * (1 + 1e-9);
}

/** Paragraphs → sentences (a decimal point is not a sentence end). */
function sentences(text: string): string[][] {
  return text
    .split(/\n\s*\n/)
    .map((block) =>
      block
        .split(/\n|(?<=[.!?。])\s+/)
        .map((s) => s.trim())
        .filter(Boolean),
    )
    .filter((b) => b.length);
}

export type AnswerEvidence = Pick<FinanceEvidence, "sources" | "values" | "identifiers">;

/**
 * What an answer leaves out, figure by figure. A figure's context is its sentence plus the paragraph's sentences
 * without figures (a header such as "네이버 증권 · 11월 13일 종가 기준" or a footnote). A figure equal to a tool
 * value must name one of the sources that returned it, with that source's date (and time + zone if intraday);
 * any other figure (a sum, a conversion) one of the answer's sources with its date. The numbers in an indicator's
 * name (RSI(14), 20일 이동평균) are not checked, but a sentence with one still has figures: it is no header (#369 C4).
 */
export function checkAnswer(text: string, ev: AnswerEvidence): FinanceMissing[] {
  let noSource = false;
  let noAsOf = false;
  for (const block of sentences(text)) {
    const figs = block.map((s) => figuresOf(s, ev.identifiers));
    const shared = block.filter((_, i) => figs[i]!.length === 0).join("\n");
    block.forEach((sentence, i) => {
      if (!figs[i]!.length) return;
      const ctx = `${sentence}\n${shared}`;
      for (const f of figs[i]!) {
        if (f.inName) continue;
        const own = ev.values.filter((v) => sameNumber(f, v.n)).map((v) => v.source);
        const candidates = own.length ? own : ev.sources;
        // The source and its as-of must be one stamp's, not one value's source and another's date.
        const named = candidates.filter((s) => namesSource(ctx, s.source));
        if (!named.length) {
          noSource = true;
          if (!candidates.some((s) => hasAsOf(ctx, s))) noAsOf = true;
        } else if (!named.some((s) => hasAsOf(ctx, s))) noAsOf = true;
      }
    });
  }
  return [...(noSource ? (["source"] as const) : []), ...(noAsOf ? (["as_of"] as const) : [])];
}

/** The answer text (public text parts). */
export const answerText = (parts: readonly MessagePart[]): string =>
  parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");

/**
 * The note for an answer, or undefined when none is due: only when the answer called a finance tool (and wrote
 * something). The figures it states are then checked against what *this* answer's finance tools returned. The
 * investment disclaimer only when it called an investment tool (#256); otherwise `""` — an empty string, not a
 * missing field: every web build already open reads it with the schema it has and shows no disclaimer.
 * Its sources are all of them, in the order the tools were called, the same source of many dates as one line (#400):
 * merged over the whole list first, then split into `sources` and `more`. Throws for a note its schema refuses (the
 * run manager then keeps the answer without one).
 */
export function financeNote(parts: readonly MessagePart[]): FinanceNotePart | undefined {
  const text = answerText(parts);
  if (!text.trim()) return undefined;
  const ev = financeEvidence(parts);
  if (!ev.used) return undefined;
  const missing = checkAnswer(text, ev);
  if (ev.toolMetaMissing) missing.push("tool_meta");
  const lines = financeSourceLines(ev.noteSources);
  const more = lines.slice(FINANCE_NOTE_MAX_SOURCES);
  return FinanceNotePart.parse({
    type: "finance_note",
    sources: lines.slice(0, FINANCE_NOTE_MAX_SOURCES),
    ...(more.length ? { more } : {}),
    missing,
    disclaimer: ev.investment ? FINANCE_DISCLAIMER : "",
  });
}
