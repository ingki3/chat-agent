import {
  FinanceMeta,
  financeLabel,
  marketOf,
  type ChartOverlay,
  type ChartPane,
  type ChartSeries,
  type ChartSpec,
  type FinanceChartSpec,
  type FinanceChartView,
  type TableData,
  type StockMarket,
} from "@agentlee/shared";
import type { SkillResult } from "@agentlee/mcp-tools";
import { z } from "zod";
import { localDate } from "./calendar.js";
import { round, val, type Stamp } from "./records.js";
import { deviation, HISTORY_ROWS, macd, MACD_ROWS, rsi, sma, type FinanceCode } from "./providers.js";

/**
 * Finance table and chart from one data set (#31, PRD FR-7.5·7.6, 수용 기준 4). `finance_chart` fetches the prices
 * (or US financial figures) and, when Korean and US stocks are mixed, the USD/KRW daily rates through the finance
 * tools; `buildFinanceArtifacts` then computes every figure **once** — converted closes, returns — and writes the
 * same numbers into the table rows and the chart series. The chart's end points therefore are table cells
 * (test: finance-chart.test.ts "chart end points = table values").
 *
 * Every row keeps its own source and as-of (FR-7.6): the table has 출처 and 기준 시각 columns (and the exchange rate's
 * own as-of where a value was converted), the chart lists the sources and the rate used under the drawing.
 */

export type ChartKind = "compare" | "line" | "candle" | "financials";
export type Range = "1mo" | "3mo" | "6mo" | "1y";
export type Currency = "KRW" | "USD";
export type Metric = "revenue" | "operatingIncome" | "netIncome" | "dilutedEps" | "freeCashFlow";

export type ChartInput = {
  symbols: string[];
  chart?: ChartKind;
  range?: Range;
  currency?: Currency;
  metric?: Metric;
  period?: "annual" | "quarterly";
  /** Indicators (#402), only `INDICATORS`: any on one symbol's price line or candles, RSI on a comparison too. */
  indicators?: string[];
  title?: string;
};

/**
 * A source row's stamp as the chart keeps it: the label's fields, and `stale` (#310 review: a 장중 value after the
 * session — the model's summary says so too, as the tool's own row did).
 */
const RowMeta = FinanceMeta.extend({ stale: z.literal(true).optional() });
/** One stamped number of a source row (`meta` is that row's stamp). */
type Meta = z.infer<typeof RowMeta> & { label: string };
export type PriceRow = {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  /** Traded shares (#306): null where the source gave none (0 is a day without a trade). */
  volume?: number | null;
  meta: Meta;
};
export type SymbolData = {
  symbol: string;
  market: StockMarket;
  currency: string;
  rows: PriceRow[];
  /** Indicators are asked for (#402): the rows before `rows` they are computed with, oldest first — never shown. */
  earlier?: PriceRow[];
};
export type FxRow = { date: string; close: number; meta: Meta };
export type FinancialRow = { period: string; value: number | null; meta: Meta };
export type FinancialData = { symbol: string; currency: string; rows: FinancialRow[] };

export type FinanceDataset =
  | {
      kind: "compare" | "line" | "candle";
      range: Range;
      /** The basis shown first (and the chart's own series); the other is a view. */
      currency: Currency | undefined;
      symbols: SymbolData[];
      /** Oldest first; present when values are converted. */
      fx: FxRow[] | undefined;
      /** The indicators asked for (#402), computed for every symbol; drawn in the order of `INDICATORS`. */
      indicators?: readonly string[];
    }
  | {
      kind: "financials";
      metric: Metric;
      period: "annual" | "quarterly";
      symbols: FinancialData[];
    };

const RANGE_MONTHS: Record<Range, number> = { "1mo": 1, "3mo": 3, "6mo": 6, "1y": 12 };
const RANGE_LABEL: Record<Range, string> = { "1mo": "1개월", "3mo": "3개월", "6mo": "6개월", "1y": "1년" };
/** Trading days asked of Naver per range (a few more than the range has; the cut-off trims them). */
const KR_DAYS: Record<Range, number> = { "1mo": 25, "3mo": 70, "6mo": 135, "1y": 260 };
/** Rows before the first one shown that every indicator is computed with (#402: the longest window, SMA 200). */
const EARLIER_ROWS = 200;
/** The US range that has them, and the most rows it may bring (`us_history` itself stops at 260). */
const US_LONGER: Record<Range, string> = { "1mo": "1y", "3mo": "2y", "6mo": "2y", "1y": "2y" };
const US_LONGER_ROWS = 520;
/** Closes the first RSI(14) needs: 14 changes. */
const RSI_ROWS = 15;
const METRIC_LABEL: Record<Metric, string> = {
  revenue: "매출",
  operatingIncome: "영업이익",
  netIncome: "순이익",
  dilutedEps: "희석 EPS",
  freeCashFlow: "잉여현금흐름",
};
const CURRENCY_LABEL: Record<Currency, string> = { KRW: "원화 기준", USD: "달러 기준" };

const fail = (code: FinanceCode) => ({ ok: false as const, code });

/** The first date of a range ending `now` (Seoul's calendar date, months back). */
export function rangeStart(range: Range, now: number): string {
  const [y, m, d] = localDate(now, "Asia/Seoul").split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1 - RANGE_MONTHS[range], 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}

const metaOf = (o: Record<string, unknown>): Meta | undefined => {
  const m = RowMeta.safeParse(o);
  return m.success ? { ...m.data, label: financeLabel(m.data) } : undefined;
};
const numOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** A traded quantity: a whole, non-negative, safe number, else unknown (#306). */
const volumeOf = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const rowsOf = (out: unknown): Record<string, unknown>[] => {
  const rows = (out as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows)
    ? (rows.filter((r) => r && typeof r === "object") as Record<string, unknown>[])
    : [];
};

/** Price rows of a history tool's output, oldest first, from `start` on; rows without a full stamp are left out. */
export function priceRows(out: unknown, start: string): PriceRow[] {
  return rowsOf(out)
    .flatMap((r): PriceRow[] => {
      const meta = metaOf(r);
      const close = numOrNull(r.close);
      const date = typeof r.date === "string" ? r.date : "";
      if (!meta || close === null || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < start) return [];
      return [
        {
          date,
          open: numOrNull(r.open),
          high: numOrNull(r.high),
          low: numOrNull(r.low),
          close,
          volume: volumeOf(r.volume),
          meta,
        },
      ];
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * The rows an indicator is computed with before the first one shown (#402): valid rows (`priceRows`) of an earlier
 * day, one per date (the one the price line draws), the last `EARLIER_ROWS` of them.
 */
function earlierRows(raw: Record<string, unknown>[], firstShown: string): PriceRow[] {
  const rows = priceRows({ rows: raw }, "").filter((r) => r.date < firstShown);
  return [...new Map(rows.map((r) => [r.date, r])).values()].slice(-EARLIER_ROWS);
}

export type ToolRun = (tool: string, input: Record<string, unknown>) => Promise<SkillResult>;

/** What a request that names no kind or no range gets (#31), its symbols one each — the only place with the defaults. */
export function chartDefaults(input: {
  symbols: string[];
  chart?: ChartKind | undefined;
  range?: Range | undefined;
}) {
  const symbols = [...new Set(input.symbols)];
  const chart: ChartKind = input.chart ?? (symbols.length > 1 ? "compare" : "line");
  const range: Range = input.range ?? "6mo";
  return { symbols, chart, range };
}

/**
 * Fetches what `input` needs through the finance tools (`run`, each with its own permission and egress), or a
 * fixed code. `allows(skill)`: the caller may use that finance skill now — a Korean symbol needs kr-stock-skill
 * (as does the exchange rate, FR-7.3), a US one us-stock-skill.
 */
export async function fetchDataset(
  input: ChartInput,
  run: ToolRun,
  allows: (skill: "kr-stock-skill" | "us-stock-skill") => boolean,
  now: number,
): Promise<{ ok: true; data: FinanceDataset } | { ok: false; code: FinanceCode }> {
  const { symbols, chart: kind, range } = chartDefaults(input);
  const markets = symbols.map((s) => marketOf(s));
  if (!symbols.length || markets.some((m) => !m)) return fail("finance_bad_input");
  const skillOf = (m: StockMarket) => (m === "KR" ? "kr-stock-skill" : "us-stock-skill");
  if (markets.some((m) => !allows(skillOf(m!)))) return fail("finance_not_allowed");
  // Indicators (#402): only the known ones, and only where they can be drawn — every one on the price line or the
  // candles of one symbol, on a comparison those with a panel under it — before any provider request.
  const indicators = !!input.indicators?.length;
  const single = (kind === "line" || kind === "candle") && symbols.length === 1;
  const drawable = INDICATORS.filter((d) => single || (kind === "compare" && d.place !== "price"));
  if (indicators && !input.indicators!.every((x) => drawable.some((d) => d.id === x)))
    return fail("finance_bad_input");
  const get = async (tool: string, args: Record<string, unknown>) => {
    const r = await run(tool, args);
    return r.ok ? { ok: true as const, out: r.output } : { ok: false as const, code: r.code as FinanceCode };
  };

  if (kind === "financials") {
    if (markets.some((m) => m !== "US")) return fail("finance_bad_input"); // only US financial statements exist
    const metric = input.metric ?? "revenue";
    const period = input.period ?? "annual";
    const out: FinancialData[] = [];
    for (const symbol of symbols) {
      const r = await get("us_financials", { symbol, period });
      if (!r.ok) return fail(r.code);
      const rows = rowsOf(r.out)
        .flatMap((x): FinancialRow[] => {
          const meta = metaOf(x);
          const p = typeof x.period === "string" ? x.period : "";
          return meta && /^\d{4}-\d{2}-\d{2}$/.test(p)
            ? [{ period: p, value: numOrNull(x[metric]), meta }]
            : [];
        })
        .sort((a, b) => a.period.localeCompare(b.period));
      if (!rows.length) return fail("finance_not_found");
      const currency = (r.out as { currency?: unknown }).currency;
      out.push({ symbol, currency: typeof currency === "string" ? currency : "USD", rows });
    }
    return { ok: true, data: { kind, metric, period, symbols: out } };
  }

  if (kind === "candle" && symbols.length !== 1) return fail("finance_bad_input");
  const start = rangeStart(range, now);
  const data: SymbolData[] = [];
  for (const [i, symbol] of symbols.entries()) {
    const market = markets[i]!;
    const r =
      market === "KR"
        ? await get("kr_history", {
            code: symbol,
            days: KR_DAYS[range],
            ...(indicators ? { historyRows: EARLIER_ROWS } : {}),
          })
        : await get("us_history", {
            symbol,
            range,
            interval: "1d",
            // The same request and rows; the symbol and currency as the source gave them, for the check below.
            ...(indicators ? { historyRows: HISTORY_ROWS } : {}),
          });
    if (!r.ok) return fail(r.code);
    const rows = priceRows(r.out, start);
    if (!rows.length) return fail("finance_not_found");
    const c = (r.out as { currency?: unknown }).currency;
    let earlier: PriceRow[] | undefined;
    if (indicators && market === "KR")
      earlier = earlierRows(
        [...rowsOf(r.out), ...rowsOf({ rows: (r.out as { earlier?: unknown }).earlier })],
        rows[0]!.date,
      );
    else if (indicators) {
      // The US history shown stays the request it always was; the rows before it come from a second, longer one.
      const more = await get("us_history", {
        symbol,
        range: US_LONGER[range],
        interval: "1d",
        historyRows: US_LONGER_ROWS,
      });
      if (!more.ok) return fail(more.code);
      // Both must say whose prices they are, and the same: one that does not say is not joined either.
      const [a, b] = [r.out, more.out] as Record<string, unknown>[];
      if (["symbol", "currency"].some((k) => typeof a![k] !== "string" || a![k] !== b![k]))
        return fail("finance_bad_response");
      earlier = earlierRows(rowsOf(more.out), rows[0]!.date);
    }
    data.push({
      symbol,
      market,
      currency: typeof c === "string" ? c : market === "KR" ? "KRW" : "USD",
      rows,
      ...(earlier ? { earlier } : {}),
    });
  }
  const currencies = new Set(data.map((d) => d.currency));
  const convertible = data.every((d) => d.currency === "KRW" || d.currency === "USD");
  const needFx =
    convertible && (currencies.size > 1 || (input.currency !== undefined && !currencies.has(input.currency)));
  let fx: FxRow[] | undefined;
  if (needFx) {
    if (!allows("kr-stock-skill")) return fail("finance_not_allowed"); // fx_usdkrw is kr-stock-skill's (FR-7.3)
    const r = await get("fx_usdkrw", { range });
    if (!r.ok) return fail(r.code);
    fx = rowsOf(r.out)
      .flatMap((x): FxRow[] => {
        const meta = metaOf(x);
        const close = numOrNull(x.close);
        const date = typeof x.date === "string" ? x.date : "";
        return meta && close !== null && close > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date)
          ? [{ date, close, meta }]
          : [];
      })
      .sort((a, b) => a.date.localeCompare(b.date));
    if (!fx.length) return fail("finance_not_found");
  }
  const currency: Currency | undefined = needFx
    ? (input.currency ?? (data.some((d) => d.currency === "KRW") ? "KRW" : "USD"))
    : undefined;
  return {
    ok: true,
    data: {
      kind,
      range,
      currency,
      symbols: data,
      fx,
      ...(indicators ? { indicators: input.indicators! } : {}),
    },
  };
}

// ---- one computation for the table and the chart ----------------------------------------------------------

/**
 * The latest daily USD/KRW row on or before `date` — a finished day's close, or for the last row the running day's
 * value (장중, #324 review round 6) — none before the first one: never extrapolated.
 */
export function fxOn(fx: readonly FxRow[], date: string): FxRow | undefined {
  let found: FxRow | undefined;
  for (const r of fx) {
    if (r.date > date) break;
    found = r;
  }
  return found;
}

/** A value in `to`: as it is in its own currency, otherwise converted with that day's rate (KRW whole won). */
function convert(v: number | null, from: string, to: Currency, rate: number | undefined): number | null {
  if (v === null) return null;
  if (from === to) return v;
  if (rate === undefined) return null;
  return from === "USD" ? round(v * rate, 0) : round(v / rate, 2);
}
const pct = (v: number | null, base: number | null) =>
  v === null || base === null || base === 0 ? null : round((v / base - 1) * 100, 2);

/** "네이버 증권 · 2026-11-13 15:30 KST 종가" → "2026-11-13 15:30 KST 종가". */
const whenOf = (m: Meta) => m.label.slice(m.source.length + 3);

/** One computed row: what the table shows and the chart draws (per basis). */
type Computed = {
  date: string;
  row: PriceRow;
  fx: FxRow | undefined;
  /** Closes, OHLC and returns by basis: the symbol's own currency, and KRW / USD when converted. */
  close: Record<string, number | null>;
  ohlc: Record<string, [number, number, number, number] | null>;
  ret: Record<string, number | null>;
};

function compute(d: SymbolData, fx: readonly FxRow[] | undefined): Computed[] {
  const bases: string[] = [
    d.currency,
    ...(fx ? (["KRW", "USD"] as const).filter((c) => c !== d.currency) : []),
  ];
  const out: Computed[] = d.rows.map((row) => {
    const f = fx ? fxOn(fx, row.date) : undefined;
    const close: Computed["close"] = {};
    const ohlc: Computed["ohlc"] = {};
    for (const b of bases) {
      const conv = (v: number | null) => convert(v, d.currency, b as Currency, f?.close);
      close[b] = b === d.currency ? row.close : conv(row.close);
      const o = b === d.currency ? row.open : conv(row.open);
      const h = b === d.currency ? row.high : conv(row.high);
      const l = b === d.currency ? row.low : conv(row.low);
      const c = close[b]!;
      ohlc[b] = o !== null && h !== null && l !== null && c !== null ? [o, h, l, c] : null;
    }
    return { date: row.date, row, fx: f, close, ohlc, ret: {} };
  });
  for (const b of bases) {
    // The first day with a value in this basis is the base of the return.
    const base = out.find((c) => c.close[b] !== null)?.close[b] ?? null;
    for (const c of out) c.ret[b] = pct(c.close[b] ?? null, base);
  }
  return out;
}

/**
 * RSI(14) after the last of `closes` (#402): `us_technicals`' own function. While the price does not move it is the
 * value of the day it last moved (C4): both means shrink alike, so the ratio is the same, but computed again each day
 * its float noise could cross a rounding edge (59.38 → 59.37).
 */
function shownRsi(closes: readonly number[]): number | null {
  let n = closes.length;
  while (n > RSI_ROWS && closes[n - 1] === closes[n - 2]) n--;
  return round(rsi(closes.slice(0, n)), 2);
}

type MacdSeries = Extract<ChartPane, { kind: "macd" }>["series"][number];
/** One value a day of an indicator: a table column, a line of the drawing and a value of the summary. */
type IndicatorLine = {
  /** Its name in the summary (as `us_technicals` calls it). */
  key: string;
  /** Its table column. */
  label: string;
  /** The value of every day of `closes` (oldest first), null where there are too few before it. */
  values: (closes: number[]) => (number | null)[];
};
/** A band over the price: its upper, middle and lower value. */
type BandLines = [IndicatorLine, IndicatorLine, IndicatorLine];
/**
 * An indicator (#402 C21): adding one is one entry here — and a new way to draw when it needs one. `place`: over the
 * price (in the price's unit and basis) or in a panel under it. However many values a day it has (`lines`), it is one
 * thing on the chart: one panel or look over the price, one button, one name in the notes.
 */
type Indicator = {
  id: string;
  /** Its own name: legend, tooltip, button and notes. */
  label: string;
  /** Its name in the chart's title, and how it is computed (the note under the chart). */
  name: string;
  method: string;
} & (
  | { place: "price"; style: ChartOverlay["style"]; lines: [IndicatorLine] | BandLines }
  | { place: "rsi"; lines: [IndicatorLine] }
  /** `part`: what the panel calls the value beside its label. */
  | { place: "macd"; lines: (IndicatorLine & { part: string; style: MacdSeries["style"] })[] }
);
const daily = (last: (closes: number[]) => number | null) => (closes: number[]) =>
  closes.map((_, i) => last(closes.slice(0, i + 1)));
const movingAverage = (n: number, style: ChartOverlay["style"]): Indicator => ({
  id: `sma${n}`,
  label: `${n}일 이동평균`,
  name: "이동평균",
  method: "단순 평균, 소수점 아래 4자리",
  place: "price",
  style,
  lines: [{ key: `sma${n}`, label: `${n}일 이동평균`, values: daily((closes) => round(sma(closes, n))) }],
});
/** The 20-day average and `side` × 2 deviations of the same 20 closes. */
const bollinger = (side: 1 | -1) =>
  daily((closes) => {
    const mean = sma(closes, 20);
    return mean === null ? null : round(mean + side * 2 * deviation(closes, 20)!);
  });
/** One of MACD's three values: from the first close on when there are `MACD_ROWS`, else none (`us_technicals`' rule). */
const macdOf = (of: keyof ReturnType<typeof macd>) => (closes: number[]) =>
  closes.length < MACD_ROWS ? closes.map(() => null) : macd(closes)[of].map((v) => round(v));
/** In the order they are drawn, whatever order they are asked in. */
export const INDICATORS: readonly Indicator[] = [
  // First, so the averages are drawn over it: its middle line is where the 20-day one is.
  {
    id: "bollinger",
    label: "볼린저(20, 2σ)",
    name: "볼린저",
    method: "20일 단순 평균 ± 2 × 모표준편차, 소수점 아래 4자리",
    place: "price",
    style: "solid",
    lines: [
      { key: "bollingerUpper", label: "볼린저 위", values: bollinger(1) },
      // The average itself, as `sma20` has it.
      { key: "bollingerMiddle", label: "볼린저 가운데", values: daily((closes) => round(sma(closes, 20))) },
      { key: "bollingerLower", label: "볼린저 아래", values: bollinger(-1) },
    ],
  },
  movingAverage(20, "solid"),
  movingAverage(50, "dash"),
  movingAverage(200, "dot"),
  {
    id: "rsi14",
    label: "RSI(14)",
    name: "RSI",
    method: "와일더 방식, 소수점 아래 2자리",
    place: "rsi",
    lines: [{ key: "rsi14", label: "RSI(14)", values: daily(shownRsi) }],
  },
  {
    id: "macd",
    label: "MACD(12, 26, 9)",
    name: "MACD",
    method: "EMA는 첫 종가부터, 소수점 아래 4자리",
    place: "macd",
    lines: [
      { key: "macd", label: "MACD", part: "선", style: "solid", values: macdOf("line") },
      { key: "macdSignal", label: "MACD 신호선", part: "신호선", style: "dash", values: macdOf("signal") },
      { key: "macdHistogram", label: "MACD 막대", part: "막대", style: "bar", values: macdOf("histogram") },
    ],
  },
];

/** An indicator with its values of each day shown, one per line, in the symbol's own currency. */
type DayIndicator = Indicator & { byDate: Map<string, (number | null)[]> };
/** The value of line `i` on a day (null: too few closes before it, or no row that day). */
const valueOn = (x: DayIndicator, date: string, i = 0) => x.byDate.get(date)?.[i] ?? null;

/**
 * The asked indicators of one symbol, for each day shown (#402): over the closes up to that day — the rows before the
 * first one shown, then one row per date (the one the price line draws), each at the close its table row has.
 */
function dayIndicators(d: SymbolData, asked: readonly string[] = []): DayIndicator[] {
  const shown = new Map(d.rows.map((r) => [r.date, r.close]));
  const earlier = (d.earlier ?? []).map((r) => r.close);
  const closes = [...earlier, ...shown.values()];
  return INDICATORS.filter((x) => asked.includes(x.id)).map((x) => {
    const values = x.lines.map((l) => l.values(closes).slice(earlier.length));
    return { ...x, byDate: new Map([...shown.keys()].map((k, i) => [k, values.map((v) => v[i]!)])) };
  });
}

/**
 * What the model is told the chart has of the indicators asked for (#402): the ones drawn, in any basis — one with too
 * few closes is not, its values are null and the chart's note says so. "" when none is.
 */
export function indicatorsTold(kind: ChartKind, spec: FinanceChartSpec): string {
  const panes = new Map((spec.panes ?? []).map((p) => [p.label, p.kind]));
  // A comparison has panels only: RSI's one with a line a symbol, MACD's one a symbol — named once.
  if (kind === "compare")
    return [...panes]
      .map(([label, k]) => `${label} under the returns, a ${k === "rsi" ? "line" : "panel"} a symbol`)
      .join("; ");
  const lines = [spec, ...(spec.views ?? [])].flatMap((v) => v.overlays ?? []);
  const over = [
    ...(lines.some((o) => !o.band) ? ["moving averages"] : []),
    ...(lines.some((o) => o.band) ? ["Bollinger bands (20, 2σ)"] : []),
  ].join(" and ");
  const under = [...panes.keys()].join(" and ");
  return [over && `${over} over the price`, under && `${under} under ${over ? "it" : "the price"}`]
    .filter(Boolean)
    .join(", ");
}

export type BuiltArtifacts = {
  table: { title: string; data: TableData };
  chart: { title: string; spec: FinanceChartSpec };
  /** What the model gets: per symbol the first and last close and the return, each with its stamp. */
  summary: Record<string, unknown>;
};

/** A row's stamp again (the summary's values): `stale`, the exchange rate's `market` and `queried` kept (#324, #310). */
const stampOf = (m: Meta): Stamp => ({
  source: m.source,
  asOf: m.asOf,
  timeZone: m.timeZone,
  delayed: m.delayed,
  kind: m.kind,
  ...(m.stale ? { stale: true } : {}),
  ...(m.market ? { market: m.market } : {}),
  ...(m.queried ? { queried: true as const } : {}),
});

/** Table and chart of a data set: every chart value is a cell of the table (same computation, same rounding). */
export function buildFinanceArtifacts(ds: FinanceDataset, titleHint?: string): BuiltArtifacts {
  return ds.kind === "financials" ? buildFinancials(ds, titleHint) : buildPrices(ds, titleHint);
}

function buildPrices(
  ds: Extract<FinanceDataset, { kind: "compare" | "line" | "candle" }>,
  titleHint?: string,
) {
  const names = ds.symbols.map((s) => s.symbol).join(", ");
  const span = RANGE_LABEL[ds.range];
  const computed = ds.symbols.map((s) => ({
    s,
    rows: compute(s, ds.fx),
    /** By day (#402), over the symbol's own trading days: the same ones, in the same order, for every symbol. */
    indicators: dayIndicators(s, ds.indicators),
  }));
  // What is drawn over the price or in the price's unit is of one symbol only (`fetchDataset`).
  const one = ds.symbols[0]!;
  const { indicators } = computed[0]!;
  const indicatorNames = [...new Set(indicators.map((x) => x.name))];
  const what =
    ds.kind === "compare"
      ? ["수익률 비교", ...indicatorNames].join("·")
      : indicatorNames.length
        ? [ds.kind === "candle" ? "캔들" : "가격", ...indicatorNames].join("·")
        : ds.kind === "candle"
          ? "캔들 차트"
          : "가격";
  const chartTitle = titleHint ?? `${names} ${span} ${what}`;
  const fx = !!ds.fx;

  // ---- table: one row per symbol and day, every figure with its source and as-of
  const columns = ["날짜", "종목", "시장", "통화", "시가", "고가", "저가", "종가", "거래량", "수익률(%)"];
  // A converted candle chart draws converted OHLC: the table has them too (#306), from the same computation.
  const convertedOhlc = fx && ds.kind === "candle";
  const ohlcCols = (c: Currency) => (convertedOhlc ? [`시가(${c})`, `고가(${c})`, `저가(${c})`] : []);
  if (fx)
    columns.push(
      "USD/KRW",
      ...ohlcCols("KRW"),
      "종가(KRW)",
      ...ohlcCols("USD"),
      "종가(USD)",
      "수익률 원화 기준(%)",
      "수익률 달러 기준(%)",
      "환율 출처·기준 시각",
    );
  // An indicator's columns, and for one in the price's unit another in each basis it is converted to (#402): the same
  // conversion as the day's close.
  const converted = (["KRW", "USD"] as const).filter((c) => fx && c !== one.currency);
  const inBasis = (x: DayIndicator, c: Computed | undefined, b: string, i: number) =>
    c && convert(valueOn(x, c.date, i), one.currency, b as Currency, c.fx?.close);
  for (const x of indicators)
    for (const l of x.lines)
      columns.push(l.label, ...(x.place === "price" ? converted.map((b) => `${l.label}(${b})`) : []));
  columns.push("출처", "기준 시각");
  const rows: TableData["rows"] = [];
  const all = computed
    .flatMap(({ s, rows: cs, indicators }) => cs.map((c) => ({ s, c, indicators })))
    .sort((a, b) => a.c.date.localeCompare(b.c.date) || ds.symbols.indexOf(a.s) - ds.symbols.indexOf(b.s));
  for (const { s, c, indicators } of all) {
    const r = c.row;
    const cells: (string | number | null)[] = [
      c.date,
      s.symbol,
      s.market,
      s.currency,
      r.open,
      r.high,
      r.low,
      r.close,
      r.volume ?? null,
      c.ret[s.currency] ?? null,
    ];
    /** Converted open, high and low of a candle row (the close is its own column), null where there is none. */
    const ohlcIn = (b: Currency) => (convertedOhlc ? (c.ohlc[b]?.slice(0, 3) ?? [null, null, null]) : []);
    if (fx)
      cells.push(
        c.fx?.close ?? null,
        ...ohlcIn("KRW"),
        c.close.KRW ?? null,
        ...ohlcIn("USD"),
        c.close.USD ?? null,
        c.ret.KRW ?? null,
        c.ret.USD ?? null,
        c.fx?.meta.label ?? null,
      );
    for (const x of indicators)
      cells.push(
        ...x.lines.flatMap((_, i) => [
          valueOn(x, c.date, i),
          ...(x.place === "price" ? converted.map((b) => inBasis(x, c, b, i) ?? null) : []),
        ]),
      );
    cells.push(r.meta.source, whenOf(r.meta));
    rows.push(cells);
  }

  // ---- chart: the same computed values, by basis
  const labels = [...new Set(all.map((x) => x.c.date))].sort();
  const seriesFor = (basis: string | undefined): ChartSeries[] =>
    computed.map(({ s, rows: cs }) => {
      const b = basis ?? s.currency;
      const byDate = new Map(cs.map((c) => [c.date, c]));
      const pick = (c: Computed | undefined) =>
        c ? (ds.kind === "compare" ? (c.ret[b] ?? null) : (c.close[b] ?? null)) : null;
      // Volumes (#306): the 거래량 column, shares in every basis; none at all → no volume panel.
      const volume = labels.map((d) => byDate.get(d)?.row.volume ?? null);
      // A value that is not the day's final close names its as-of (#306: 장중 · 지연), as its row's 기준 시각 does.
      const asOf = labels.map((d) => {
        const m = byDate.get(d)?.row.meta;
        return m && m.kind !== "close" ? whenOf(m) : null;
      });
      return {
        name: s.symbol,
        values: labels.map((d) => pick(byDate.get(d))),
        ...(ds.kind === "candle" ? { ohlc: labels.map((d) => byDate.get(d)?.ohlc[b] ?? null) } : {}),
        ...(ds.kind === "candle" && volume.some((v) => v !== null) ? { volume } : {}),
        ...(asOf.some((a) => a !== null) ? { asOf } : {}),
      };
    });
  const unitOf = (basis: string | undefined) =>
    ds.kind === "compare" ? "%" : (basis ?? [...new Set(ds.symbols.map((s) => s.currency))].join("/"));
  const yLabelOf = (basis: string | undefined) =>
    ds.kind === "compare"
      ? `수익률 (%)${basis ? ` · ${CURRENCY_LABEL[basis as Currency]}` : ""}`
      : `가격 (${unitOf(basis)})`;
  const first = ds.currency;
  const other = first ? (first === "KRW" ? "USD" : "KRW") : undefined;
  /** The lines over the price in one basis (#402): cells of the table; one without any value is not drawn. */
  const overlaysFor = (basis: string | undefined): { overlays?: ChartOverlay[] } => {
    const byDate = new Map(computed[0]!.rows.map((c) => [c.date, c]));
    const overlays = indicators.flatMap((x): ChartOverlay[] => {
      if (x.place !== "price") return [];
      const line = (i: number) =>
        labels.map((d) => inBasis(x, byDate.get(d), basis ?? one.currency, i) ?? null);
      const banded = x.lines.length === 3;
      const values = line(banded ? 1 : 0);
      if (values.every((v) => v === null)) return [];
      const band = banded ? { band: { upper: line(0), lower: line(2) } } : {};
      return [{ name: x.label, style: x.style, values, ...band }];
    });
    return overlays.length ? { overlays } : {};
  };
  const views: FinanceChartView[] = other
    ? [
        {
          label: CURRENCY_LABEL[other],
          yLabel: yLabelOf(other),
          unit: unitOf(other),
          series: seriesFor(other),
          ...overlaysFor(other),
        },
      ]
    : [];
  const sources = ds.symbols.map((s) => {
    const a = s.rows[0]!.meta;
    const z = s.rows.at(-1)!.meta;
    return `${s.symbol}: ${z.source} · ${a.asOf.slice(0, 10)} ~ ${whenOf(z)}`;
  });
  const notes: string[] = [];
  if (ds.fx) {
    const last = ds.fx.at(-1)!;
    notes.push(
      `환율: ${last.meta.source} USD/KRW 일별 환율 — 각 날짜의 값을 그날(현지 날짜) 이하의 가장 최근 환율로 환산. 최근 환율 ${last.close} (${whenOf(last.meta)})`,
    );
  }
  if (ds.kind === "compare") notes.push("수익률은 기간 첫 거래일 종가 대비(%)");
  if (
    ds.kind === "candle" &&
    seriesFor(first).some((x) => x.ohlc?.some((q, i) => q === null && x.values[i] !== null))
  )
    notes.push("시가·고가·저가가 없는 날은 캔들 없이 종가만 있어요(툴팁에 표시).");
  // How the indicators drawn were computed (#402), and each that has days without a value (all of its values then).
  // Counted over the symbol's own days: one that only another market traded is not a day it is short of.
  const blanks = (x: DayIndicator) => [...x.byDate.values()].filter((v) => v[0] === null).length;
  const some = (x: DayIndicator) => blanks(x) < x.byDate.size;
  const drawn = indicators.filter((_, k) => computed.some((c) => some(c.indicators[k]!)));
  if (drawn.length) {
    const methods = new Map(drawn.map((x) => [x.name, x.method]));
    const how =
      methods.size === 1 ? drawn[0]!.method : [...methods].map(([name, m]) => `${name}: ${m}`).join("; ");
    const since = ({ s }: (typeof computed)[number]) => (s.earlier?.[0] ?? s.rows[0]!).date;
    const from =
      ds.kind === "compare"
        ? computed.flatMap((c) => (c.indicators.some(some) ? [`${c.s.symbol} ${since(c)}`] : [])).join(", ")
        : since(computed[0]!);
    notes.push(
      `${drawn.map((x) => x.label).join("·")}: 서버가 일봉 종가로 계산(${how}) — 계산에 쓴 이력 ${from}부터.`,
    );
  }
  for (const [k, x] of indicators.entries()) {
    const blank = blanks(x);
    // 을 after a final consonant, 를 otherwise ("이동평균을", "RSI(14)를").
    const last = x.label.charCodeAt(x.label.length - 1) - 0xac00;
    const object = last >= 0 && last % 28 ? "을" : "를";
    if (ds.kind === "compare") {
      // One line for every symbol that is short.
      const short = computed.flatMap(({ s, indicators }) => {
        const n = blanks(indicators[k]!);
        return n ? [`${s.symbol} ${some(indicators[k]!) ? `앞쪽 ${n}거래일` : "전체"}`] : [];
      });
      if (short.length)
        notes.push(`${x.label}${object} 계산할 이력이 모자라 빈칸이 있어요: ${short.join(", ")}.`);
    } else if (blank)
      notes.push(
        `${x.label}${object} 계산할 이력이 모자라요.${drawn.includes(x) ? ` 앞쪽 ${blank}거래일은 빈칸이에요.` : ""}`,
      );
  }
  // The panels (#402): the table's column over the same labels, whatever the basis. RSI has a line a symbol, in the
  // order of the lines over it; MACD a panel a symbol, in that order, but for one too short of history for it.
  const asOf = seriesFor(first).map((s) => s.asOf);
  const panes = drawn.flatMap((x): ChartPane[] => {
    const { label, place } = x;
    const line = (i: number, of: DayIndicator, si: number) => ({
      values: labels.map((d) => valueOn(of, d, i)),
      ...(asOf[si] ? { asOf: asOf[si] } : {}),
    });
    const k = indicators.indexOf(x);
    if (place === "rsi")
      return [
        {
          kind: place,
          label,
          series: computed.map((c, si) => ({ name: c.s.symbol, ...line(0, c.indicators[k]!, si) })),
        },
      ];
    if (place === "macd")
      return computed.flatMap(({ s, indicators }, si) => {
        const own = indicators[k]!;
        if (!some(own)) return [];
        return [
          {
            kind: place,
            label,
            ...(ds.kind === "compare" ? { symbol: s.symbol } : {}),
            unit: s.currency,
            series: x.lines.map((l, i) => ({ name: l.part, style: l.style, ...line(i, own, si) })),
          },
        ];
      });
    return [];
  });
  const spec: FinanceChartSpec = {
    type: ds.kind === "candle" ? "candle" : "line",
    title: chartTitle,
    xLabel: "날짜",
    yLabel: yLabelOf(first),
    unit: unitOf(first),
    labels,
    series: seriesFor(first),
    ...overlaysFor(first),
    ...(views.length ? { seriesLabel: CURRENCY_LABEL[first!], views } : {}),
    sources,
    ...(notes.length ? { notes } : {}),
    ...(panes.length ? { panes } : {}),
  };

  // ---- summary for the model: stamped first/last closes and returns (the checker reads these stamps)
  const items = computed.map(({ s, rows: cs, indicators }) => {
    const a = cs[0]!;
    const z = cs.at(-1)!;
    const st = stampOf(z.row.meta);
    return {
      symbol: s.symbol,
      market: s.market,
      currency: s.currency,
      firstDate: a.date,
      lastDate: z.date,
      firstClose: val(a.row.close, stampOf(a.row.meta), s.currency),
      lastClose: val(z.row.close, st, s.currency),
      returnPercent: val(z.ret[s.currency] ?? null, st, "%"),
      ...(fx
        ? {
            lastCloseKrw: val(z.close.KRW ?? null, st, "KRW"),
            lastCloseUsd: val(z.close.USD ?? null, st, "USD"),
            returnPercentKrw: val(z.ret.KRW ?? null, st, "%"),
            returnPercentUsd: val(z.ret.USD ?? null, st, "%"),
          }
        : {}),
      // Computed here, as `us_technicals` marks its own (#402).
      ...Object.fromEntries(
        indicators.flatMap((x) =>
          x.lines.map((l, i) => [
            l.key,
            val(
              valueOn(x, z.date, i),
              { ...st, source: `${st.source} (Agent Lee 계산)`, kind: "computed" },
              x.place === "rsi" ? undefined : s.currency,
            ),
          ]),
        ),
      ),
    };
  });
  const lastFx = ds.fx?.at(-1);
  const summary = {
    chart: ds.kind,
    range: ds.range,
    ...(ds.currency ? { currency: ds.currency } : {}),
    items,
    ...(lastFx
      ? { fx: { pair: "USD/KRW", latest: val(lastFx.close, stampOf(lastFx.meta), "KRW per USD") } }
      : {}),
  };
  return {
    table: { title: `${names} ${span} 가격 표`, data: { columns, rows } },
    chart: { title: chartTitle, spec },
    summary,
  };
}

function buildFinancials(ds: Extract<FinanceDataset, { kind: "financials" }>, titleHint?: string) {
  const names = ds.symbols.map((s) => s.symbol).join(", ");
  const label = METRIC_LABEL[ds.metric];
  const per = ds.period === "annual" ? "연간" : "분기";
  const title = titleHint ?? `${names} ${per} ${label}`;
  const columns = ["회계 기간", "종목", "항목", "값", "통화", "출처", "기준 시각"];
  const all = ds.symbols
    .flatMap((s) => s.rows.map((r) => ({ s, r })))
    .sort(
      (a, b) => a.r.period.localeCompare(b.r.period) || ds.symbols.indexOf(a.s) - ds.symbols.indexOf(b.s),
    );
  const rows: TableData["rows"] = all.map(({ s, r }) => [
    r.period,
    s.symbol,
    label,
    r.value,
    s.currency,
    r.meta.source,
    whenOf(r.meta),
  ]);
  const labels = [...new Set(all.map((x) => x.r.period))].sort();
  const unit = [...new Set(ds.symbols.map((s) => s.currency))].join("/");
  const spec: ChartSpec = {
    type: "bar",
    title,
    xLabel: "회계 기간",
    yLabel: `${label} (${unit})`,
    unit,
    labels,
    series: ds.symbols.map((s) => {
      const by = new Map(s.rows.map((r) => [r.period, r.value]));
      return { name: s.symbol, values: labels.map((p) => by.get(p) ?? null) };
    }),
    sources: ds.symbols.map((s) => `${s.symbol}: ${s.rows.at(-1)!.meta.source} · 보고치 (${per})`),
  };
  const summary = {
    chart: ds.kind,
    metric: ds.metric,
    period: ds.period,
    items: ds.symbols.map((s) => ({
      symbol: s.symbol,
      currency: s.currency,
      periods: s.rows.map((r) => ({ period: r.period, value: val(r.value, stampOf(r.meta), s.currency) })),
    })),
  };
  return { table: { title: `${title} 표`, data: { columns, rows } }, chart: { title, spec }, summary };
}
