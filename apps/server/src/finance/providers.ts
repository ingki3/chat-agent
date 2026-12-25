import { frameExternal, isoInstant, isSourceDate, isSourceTime } from "@agentlee/shared";
import type { RawResponse, RawStep } from "../web/service.js";
import {
  FX_TIME_ZONE,
  isClosedDay,
  latestTradingDay,
  localDate,
  previousTradingDay,
  SESSIONS,
  sessionDayOf,
  zonedInstant,
} from "./calendar.js";
import {
  dateStamp,
  dayStamp,
  filingStamp,
  fxDayCloseStamp,
  historyRowStamp,
  marketStamp,
  num,
  round,
  txt,
  val,
  rowMeta,
  type Stamp,
} from "./records.js";

/**
 * What each finance tool asks for and how it reads the answer (#30). `plan` turns the validated input into exact
 * URLs (only of the tool's own hosts — the service checks again, the proxy refuses anything else); `parse` turns
 * the response bodies into data whose numbers are stamped (records.ts). A tool may need a second round (SEC: the
 * ticker's CIK first). Pure functions of (input, responses, now): the snapshot tests replay recorded or synthetic
 * responses (apps/server/test/fixtures/finance).
 */

export type FinanceCode =
  | "finance_bad_input"
  | "finance_not_allowed"
  | "finance_unconfigured"
  | "finance_unavailable"
  | "finance_blocked"
  | "finance_unreachable"
  | "finance_timeout"
  | "finance_http_error"
  | "finance_rate_limited"
  | "finance_not_found"
  | "finance_bad_response"
  | "finance_busy"
  | "finance_failed";

export type FinanceCtx = {
  now: number;
  /** OPENDART_API_KEY, SEC_USER_AGENT (from `.env`, SKILL_SECRET_NAMES). */
  secrets: Readonly<Record<string, string>>;
};
/**
 * `optional` (#310): a round whose answer the call can do without — when its request cannot be made or fails on the
 * way (proxy, network, time, the worker), `parse` gets that round with no response and decides; the checks before a
 * request is sent (host, secrets, redirect targets) still refuse the whole call.
 */
export type Plan = { steps: RawStep[]; optional?: true } | { refuse: FinanceCode };
export type Parsed =
  { ok: true; data: Record<string, unknown> } | { ok: false; code: FinanceCode } | { next: Plan };
export type ToolImpl = {
  plan(input: Record<string, unknown>, ctx: FinanceCtx): Plan;
  /** `rounds[i]` are the responses of round i, in step order (cookie / capture steps return none). */
  parse(rounds: RawResponse[][], input: Record<string, unknown>, ctx: FinanceCtx): Parsed;
};

const fail = (code: FinanceCode): Parsed => ({ ok: false, code });

/** The JSON body of a 200 answer, or the code for what went wrong. */
function json(r: RawResponse | undefined): { ok: true; v: unknown } | { ok: false; code: FinanceCode } {
  if (!r) return { ok: false, code: "finance_bad_response" };
  if (r.status === 404) return { ok: false, code: "finance_not_found" };
  if (r.status === 429) return { ok: false, code: "finance_rate_limited" };
  if (r.status !== 200) return { ok: false, code: "finance_http_error" };
  try {
    return { ok: true, v: JSON.parse(r.body) as unknown };
  } catch {
    return { ok: false, code: "finance_bad_response" };
  }
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/**
 * A Yahoo time (#310 review rounds 1–2): whole seconds as a number — or quoteSummary's `{ raw }` of one — of the
 * supported source years (`isSourceTime`, 1970–2099). Anything else (a string such as "1797022800%", a fraction,
 * milliseconds read as seconds, a year the date conversions do not take) is no time at all: the generic number
 * reader would accept it, or a conversion would throw on it or put it far in the future.
 */
function yahooTime(v: unknown): number | undefined {
  const n = v && typeof v === "object" && "raw" in v ? (v as { raw: unknown }).raw : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) return undefined;
  return isSourceTime(n * 1000) ? n * 1000 : undefined;
}

// ---- Naver 증권 (kr-stock-skill's source) -------------------------------------------------------------------

const NAVER = "네이버 증권";
const NAVER_API = "https://m.stock.naver.com/api";

/**
 * The last trade of a Naver quote (`basic` — #310: one reader for the quote and the history): its time only when it is
 * a real date and time with its offset (a bare date is no time, `2026-06-31` no date — `isoInstant`), the delay only
 * when it is a finite number of minutes ≥ 0.
 */
function naverTrade(b: Obj): { t: number | undefined; delayMinutes: number | undefined } {
  const d = obj(b.stockExchangeType)?.delayTime;
  return {
    t: typeof b.localTradedAt === "string" ? isoInstant(b.localTradedAt) : undefined,
    delayMinutes: typeof d === "number" && Number.isFinite(d) && d >= 0 ? d : undefined,
  };
}

/** Signed change: Naver gives the size and the direction separately on the basic API (signed on history rows). */
function signed(size: number | null, direction: unknown): number | null {
  if (size === null) return null;
  const d = typeof direction === "string" ? direction : "";
  if (d === "FALLING" || d === "LOWER_LIMIT") return -Math.abs(size);
  if (d === "RISING" || d === "UPPER_LIMIT") return Math.abs(size);
  return size;
}

/**
 * A Naver quote answer (`basic`) of the kind asked: a 200 JSON object with a price whose `stockEndType` fits — a stock
 * (or an ETF), an ETF, an index. One check for the quote tools and for the history's latest row (#310 review round 2).
 */
function naverQuote(
  r: RawResponse | undefined,
  want: "stock" | "etf" | "index",
): { ok: true; b: Obj } | { ok: false; code: FinanceCode } {
  const j = json(r);
  if (!j.ok) return j;
  const b = obj(j.v);
  if (!b || num(b.closePrice) === null) return { ok: false, code: "finance_not_found" };
  const end = b.stockEndType;
  if (want === "index" ? end !== "index" : want === "etf" ? end !== "etf" : end !== "stock" && end !== "etf")
    return { ok: false, code: "finance_not_found" };
  return { ok: true, b };
}

function naverBasic(
  r: RawResponse | undefined,
  ctx: FinanceCtx,
  want: "stock" | "etf" | "index",
  code: string,
): Parsed {
  const q = naverQuote(r, want);
  if (!q.ok) return fail(q.code);
  const b = q.b;
  const ex = obj(b.stockExchangeType);
  const trade = naverTrade(b);
  const stamp = marketStamp({
    market: "KRX",
    t: trade.t,
    now: ctx.now,
    source: NAVER,
    delayMinutes: trade.delayMinutes,
  });
  const dir = obj(b.compareToPreviousPrice)?.name;
  const unit = want === "index" ? "pt" : "KRW";
  const pct = num(b.fluctuationsRatio);
  return {
    ok: true,
    data: {
      market: "KRX",
      code: txt(b.itemCode, 12) ?? code,
      name: txt(b.stockName, 60) ?? null,
      exchange: txt(b.stockExchangeName, 20) ?? txt(ex?.name, 20) ?? null,
      type: b.stockEndType,
      currency: want === "index" ? null : "KRW",
      price: val(num(b.closePrice), stamp, unit),
      change: val(signed(num(b.compareToPreviousClosePrice), dir), stamp, unit),
      changePercent: val(signed(pct, dir), stamp, "%"),
      tradingDay: stamp.tradingDay ?? null,
      url: `https://m.stock.naver.com/domestic/${want === "index" ? "index" : "stock"}/${encodeURIComponent(code)}/total`,
    },
  };
}

const krQuote = (want: "stock" | "etf"): ToolImpl => ({
  plan: (i) => ({ steps: [{ url: `${NAVER_API}/stock/${String(i.code)}/basic` }] }),
  parse: (rounds, i, ctx) => naverBasic(rounds[0]?.[0], ctx, want, String(i.code)),
});

const krIndex: ToolImpl = {
  plan: (i) => ({ steps: [{ url: `${NAVER_API}/index/${String(i.index)}/basic` }] }),
  parse: (rounds, i, ctx) => naverBasic(rounds[0]?.[0], ctx, "index", String(i.index)),
};

/** Rows of one Naver price page. */
const KR_PAGE = 60;

/**
 * The trade a Naver quote answer (`basic`) confirms for the history row of `day` with close `close` (#310): a stock
 * or ETF answer as the quote tools take it (`naverQuote`), of the same code, its price equal to the row's (a different
 * price is another moment: not confirmed), and a valid trade time and delay (`naverTrade`). Undefined otherwise — the
 * row is then "조회 기준".
 */
function krRowTrade(
  r: RawResponse | undefined,
  code: string,
  close: number | null,
): { t: number | undefined; delayMinutes: number | undefined } | undefined {
  const q = naverQuote(r, "stock");
  const b = q.ok ? q.b : undefined;
  if (!b || txt(b.itemCode, 12) !== code) return undefined;
  const price = num(b.closePrice);
  if (price === null || close === null || price !== close) return undefined;
  return naverTrade(b);
}

/** The rows a Korean history asks for, and the pages they take. */
const krDays = (i: Obj) => Number(i.days ?? 20) + Number(i.historyRows ?? 0);
const krPages = (i: Obj) => Math.ceil(krDays(i) / KR_PAGE);

/**
 * `historyRows` (#402) is `finance_chart`'s own input, never a model's (the public schemas are strict and have no such
 * field): the Korean history asks this many rows before its `days` and hands the other days it got back as `earlier`
 * (each date's first row with a close), the `rows` staying what they are without it, and fails when any page does; the
 * US history keeps up to this many rows instead of `HISTORY_ROWS`, and its symbol and currency are exactly what the
 * source gave — null when it gave none, or one that would be cut or cleaned — so two answers can be compared.
 */
const krHistory: ToolImpl = {
  plan: (i) => {
    const days = krDays(i);
    // Up to 60 a page in one request; longer histories (the 6-month chart, #31) page by 60.
    if (days <= KR_PAGE)
      return { steps: [{ url: `${NAVER_API}/stock/${String(i.code)}/price?pageSize=${days}&page=1` }] };
    return {
      steps: Array.from({ length: krPages(i) }, (_, k) => ({
        url: `${NAVER_API}/stock/${String(i.code)}/price?pageSize=${KR_PAGE}&page=${k + 1}`,
      })),
    };
  },
  parse: (rounds, i, ctx) => {
    const pages: unknown[][] = [];
    for (const r of rounds[0] ?? []) {
      const j = json(r);
      if (!j.ok) return fail(j.code);
      if (!Array.isArray(j.v)) return fail("finance_bad_response");
      pages.push(j.v);
      if (!i.historyRows && j.v.length < KR_PAGE) break; // the last page
    }
    // With the history before the rows shown (#402), every page asked for must have come: never a shorter one instead.
    if (i.historyRows && pages.length < krPages(i)) return fail("finance_bad_response");
    /** The rows up to and with the first page of fewer than `n`. */
    const until = (n: number) => {
      const last = pages.findIndex((p) => p.length < n);
      return pages.slice(0, last < 0 ? pages.length : last + 1).flat();
    };
    const shown = until(KR_PAGE).slice(0, Number(i.days ?? 20));
    if (!shown.length) return fail("finance_not_found");
    const code = String(i.code);
    const daysOf = (part: unknown[], seen: Set<string>, usable: (o: Obj) => boolean = () => true) =>
      part.flatMap((x) => {
        const o = obj(x);
        const day = typeof o?.localTradedAt === "string" ? o.localTradedAt.slice(0, 10) : "";
        // A row whose date is no calendar date (`2026-06-31`) of the source years (`0099-12-11` would be read as 1999)
        // is left out, as one without a date (#310 review rounds 1–2).
        if (!o || !isSourceDate(day) || !usable(o) || seen.has(day)) return [];
        seen.add(day);
        return [{ day, o }];
      });
    const found = daysOf(shown, new Set());
    // Before the dates are made one (#402): a row without a finite close is no row of its day, here or among the rows
    // shown. (A stamp is by date alone, the same for every row of a day.) The history ends at an empty page.
    const priced = (o: Obj) => Number.isFinite(num(o.closePrice));
    const earlier = i.historyRows
      ? daysOf(until(1), new Set(found.filter((f) => priced(f.o)).map((f) => f.day)), priced)
      : undefined;
    // The price pages give a date per row, no time (#310): the latest trading day's row is judged by the trade time of
    // the quote answer (`basic`, same host) — asked in a second, optional round: without it the history still comes.
    const latest = latestTradingDay("KRX", ctx.now);
    const latestRow = found.find((f) => f.day === latest);
    if (latestRow && rounds.length === 1)
      return { next: { steps: [{ url: `${NAVER_API}/stock/${code}/basic` }], optional: true } };
    const trade = latestRow && krRowTrade(rounds[1]?.[0], code, num(latestRow.o.closePrice));
    const rowOf = ({ day, o }: { day: string; o: Obj }) => {
      const s = historyRowStamp({ market: "KRX", day, now: ctx.now, source: NAVER, trade });
      const meta = rowMeta(s);
      return {
        date: day,
        open: num(o.openPrice),
        high: num(o.highPrice),
        low: num(o.lowPrice),
        close: num(o.closePrice),
        change: num(o.compareToPreviousClosePrice),
        changePercent: num(o.fluctuationsRatio),
        volume: num(o.accumulatedTradingVolume),
        ...meta,
      };
    };
    return {
      ok: true,
      data: {
        market: "KRX",
        code,
        currency: "KRW",
        unit: "KRW",
        rows: found.map(rowOf),
        ...(earlier ? { earlier: earlier.map(rowOf) } : {}),
      },
    };
  },
};

const krSearch: ToolImpl = {
  plan: (i) => ({
    steps: [
      {
        url: `https://ac.stock.naver.com/ac?q=${encodeURIComponent(String(i.query))}&target=stock`,
      },
    ],
  }),
  parse: (rounds) => {
    const j = json(rounds[0]?.[0]);
    if (!j.ok) return fail(j.code);
    const items = arr(obj(j.v)?.items)
      .flatMap((x) => {
        const o = obj(x);
        const code = txt(o?.code, 12);
        if (!o || !code || !/^\d{6}$/.test(code) || o.nationCode !== "KOR") return [];
        return [
          {
            code,
            name: txt(o.name, 60) ?? null,
            market: txt(o.typeCode, 12) ?? null,
            category: txt(o.category, 12) ?? null,
          },
        ];
      })
      .slice(0, 10);
    return { ok: true, data: { items } };
  },
};

// ---- Yahoo Finance (us-stock-skill's source: yfinance) --------------------------------------------------------

const YAHOO = "Yahoo Finance";
const Q1 = "https://query1.finance.yahoo.com";
const enc = encodeURIComponent;
/** The session steps quoteSummary / timeseries / screener need: cookie, then crumb (`{crumb}` in the URL). */
const SESSION: RawStep[] = [
  { url: "https://fc.yahoo.com/", mode: "cookie" },
  { url: `${Q1}/v1/test/getcrumb`, mode: "capture", capture: "crumb" },
];

type Chart = {
  meta: Obj;
  /** Each bar's start (ms) — undefined where the source gave no valid Yahoo time (`yahooTime`, #310 review). */
  timestamps: (number | undefined)[];
  quote: { open: unknown[]; high: unknown[]; low: unknown[]; close: unknown[]; volume: unknown[] };
};

function chartOf(r: RawResponse | undefined): { ok: true; c: Chart } | { ok: false; code: FinanceCode } {
  const j = json(r);
  if (!j.ok) return j;
  const chart = obj(obj(j.v)?.chart);
  if (chart?.error) return { ok: false, code: "finance_not_found" };
  const res = obj(arr(chart?.result)[0]);
  const meta = obj(res?.meta);
  if (!res || !meta || num(meta.regularMarketPrice) === null) return { ok: false, code: "finance_not_found" };
  const q = obj(arr(obj(res.indicators)?.quote)[0]) ?? {};
  return {
    ok: true,
    c: {
      meta,
      timestamps: arr(res.timestamp).map(yahooTime),
      quote: {
        open: arr(q.open),
        high: arr(q.high),
        low: arr(q.low),
        close: arr(q.close),
        volume: arr(q.volume),
      },
    },
  };
}

/**
 * The close before the session `day` (from the daily bars), or the chart's previous close — with the time of the bar
 * it is from (#363): undefined when that bar has no valid time, or the value is the chart's field (or none).
 */
function previousClose(c: Chart, day: string | undefined): { value: number | null; t: number | undefined } {
  for (let i = c.timestamps.length - 1; i >= 0; i--) {
    const close = num(c.quote.close[i]);
    if (close === null) continue;
    if (day === undefined) {
      if (i < c.timestamps.length - 1) return { value: close, t: c.timestamps[i] };
      continue;
    }
    // A bar without a valid time has no day to compare (#310 review).
    const t = c.timestamps[i];
    if (t !== undefined && localDate(t, SESSIONS.US.timeZone) < day) return { value: close, t };
  }
  return { value: num(c.meta.previousClose) ?? num(c.meta.chartPreviousClose), t: undefined };
}

/**
 * The US trading day of a daily bar that is over at `now` (#363): the bar's New York date when that is a trading day
 * and its session's close (16:00, or the early close) has passed — else undefined: no close to stamp on that day.
 */
function usClosedDay(t: number | undefined, now: number): string | undefined {
  if (t === undefined) return undefined;
  const day = localDate(t, SESSIONS.US.timeZone);
  return isClosedDay("US", day, now) ? day : undefined;
}

/**
 * The previous close of a US quote or index (#363): stamped as the close of the day its value is from — the bar's
 * trading day at that day's close (`dayStamp`, as the history's past rows), never with the latest value's time. When
 * that day can't be told — the chart's previous-close field, a bar without a valid time, a date that is no trading day
 * or whose session is not over, a value that is no finite number — the value has no as-of (`finance_meta_missing`):
 * the exchange rate's `previous` rule (#324, `fxPrevious`).
 */
function usPreviousClose(
  c: Chart,
  ctx: FinanceCtx,
  day: string | undefined,
): { value: number | null; stamp: Stamp } {
  const p = previousClose(c, day);
  const closed = p.value !== null && Number.isFinite(p.value) ? usClosedDay(p.t, ctx.now) : undefined;
  return {
    value: p.value,
    stamp:
      closed === undefined
        ? marketStamp({ market: "US", t: undefined, now: ctx.now, source: YAHOO })
        : dayStamp({ market: "US", day: closed, now: ctx.now, source: YAHOO }),
  };
}

/**
 * The stamp of a US chart's latest value (quote, index, technicals): the last trade's time (`yahooTime`) — unless the
 * chart has the latest trading day's bar and that trade belongs to another trading day (#310 review, C17): the bars
 * and the trade then disagree about the value's day, so it gets no as-of (`finance_meta_missing`), as the history's
 * latest row is then "조회 기준" (`historyRowStamp`).
 */
function chartTradeStamp(c: Chart, ctx: FinanceCtx): Stamp {
  const latest = latestTradingDay("US", ctx.now);
  const t = yahooTime(c.meta.regularMarketTime);
  // A bar counts as the history counts its rows (#310 review round 2): a valid time and a price. An empty bar of the
  // latest day (date only) is no bar of that day: a source that lags keeps its own time.
  const hasLatestBar = c.timestamps.some(
    (x, k) =>
      x !== undefined && num(c.quote.close[k]) !== null && localDate(x, SESSIONS.US.timeZone) === latest,
  );
  const disagrees = t !== undefined && hasLatestBar && sessionDayOf("US", t) !== latest;
  return marketStamp({ market: "US", t: disagrees ? undefined : t, now: ctx.now, source: YAHOO });
}

function quoteData(c: Chart, ctx: FinanceCtx, unit: string, symbol: string) {
  const m = c.meta;
  const stamp = chartTradeStamp(c, ctx);
  const price = num(m.regularMarketPrice);
  const prev = usPreviousClose(c, ctx, stamp.tradingDay);
  const change = price !== null && prev.value !== null ? round(price - prev.value) : null;
  const pct =
    change !== null && prev.value ? round((change / prev.value) * 100, 3) : num(m.regularMarketChangePercent);
  return {
    market: "US",
    symbol: txt(m.symbol, 12) ?? symbol,
    name: txt(m.longName, 80) ?? txt(m.shortName, 80) ?? null,
    exchange: txt(m.fullExchangeName, 30) ?? txt(m.exchangeName, 30) ?? null,
    currency: txt(m.currency, 6) ?? null,
    price: val(price, stamp, unit),
    previousClose: val(prev.value, prev.stamp, unit),
    change: val(change, stamp, unit),
    changePercent: val(pct, stamp, "%"),
    dayHigh: val(num(m.regularMarketDayHigh), stamp, unit),
    dayLow: val(num(m.regularMarketDayLow), stamp, unit),
    volume: val(num(m.regularMarketVolume), stamp, unit === "pt" ? undefined : "shares"),
    fiftyTwoWeekHigh: val(num(m.fiftyTwoWeekHigh), stamp, unit),
    fiftyTwoWeekLow: val(num(m.fiftyTwoWeekLow), stamp, unit),
    tradingDay: stamp.tradingDay ?? null,
  };
}

const chartUrl = (symbol: string, range: string, interval: string) =>
  `${Q1}/v8/finance/chart/${enc(symbol)}?range=${range}&interval=${interval}&includePrePost=false`;

const usQuote: ToolImpl = {
  plan: (i) => ({ steps: [{ url: chartUrl(String(i.symbol), "5d", "1d") }] }),
  parse: (rounds, i, ctx) => {
    const c = chartOf(rounds[0]?.[0]);
    if (!c.ok) return fail(c.code);
    const unit = txt(c.c.meta.currency, 6) ?? "USD";
    return { ok: true, data: quoteData(c.c, ctx, unit, String(i.symbol)) };
  },
};

export const US_INDEX_SYMBOLS: Record<string, string> = {
  SP500: "^GSPC",
  NASDAQ: "^IXIC",
  DOW: "^DJI",
  RUSSELL2000: "^RUT",
  VIX: "^VIX",
};

const usIndex: ToolImpl = {
  plan: (i) => ({ steps: [{ url: chartUrl(US_INDEX_SYMBOLS[String(i.index)]!, "5d", "1d") }] }),
  parse: (rounds, i, ctx) => {
    const c = chartOf(rounds[0]?.[0]);
    if (!c.ok) return fail(c.code);
    const data: Record<string, unknown> = quoteData(c.c, ctx, "pt", US_INDEX_SYMBOLS[String(i.index)]!);
    delete data.currency;
    return { ok: true, data: { index: String(i.index), ...data } };
  },
};

/**
 * The previous FX day's close (#324, W6): the close of the last daily bar before the latest one, stamped as that day's
 * close (`fxDayCloseStamp`, as the daily rows are) — not with the latest quote's time. With no such bar, the chart's
 * own previous close, whose day is not known: no as-of (`finance_meta_missing`), never a guessed one.
 */
function fxPrevious(c: Chart, ctx: FinanceCtx): { value: number | null; stamp: Stamp } {
  const undated: Stamp = {
    source: YAHOO,
    asOf: null,
    timeZone: FX_TIME_ZONE,
    delayed: false,
    kind: "close",
    market: "FX",
  };
  for (let k = c.timestamps.length - 2; k >= 0; k--) {
    const close = num(c.quote.close[k]);
    if (close === null) continue;
    // A bar without a valid time (#310 review: `null` is no 1970-01-01), or of a day not over yet, has no close day
    // to stamp: no as-of, flagged — never "the time asked".
    const day = fxClosedDay(c.timestamps[k], ctx.now);
    return { value: close, stamp: day === undefined ? undated : fxDayCloseStamp(YAHOO, day, ctx.now) };
  }
  return { value: num(c.meta.previousClose) ?? num(c.meta.chartPreviousClose), stamp: undated };
}

/**
 * The FX day of a daily bar that is over at `now` (#310 review round 2): its UTC date when its time is valid and that
 * date's 17:00 New York has passed — else undefined (a bar can't be a finished day before its day ends).
 */
function fxClosedDay(t: number | undefined, now: number): string | undefined {
  if (t === undefined) return undefined;
  const day = localDate(t, "UTC");
  return zonedInstant(day, "17:00", FX_TIME_ZONE) <= now ? day : undefined;
}

const fxUsdKrw: ToolImpl = {
  plan: (i) => ({ steps: [{ url: chartUrl("KRW=X", i.range ? String(i.range) : "5d", "1d") }] }),
  parse: (rounds, i, ctx) => {
    const c = chartOf(rounds[0]?.[0]);
    if (!c.ok) return fail(c.code);
    const m = c.c.meta;
    const stamp = marketStamp({
      market: "FX",
      t: yahooTime(m.regularMarketTime),
      now: ctx.now,
      source: YAHOO,
    });
    const rate = num(m.regularMarketPrice);
    const previous = fxPrevious(c.c, ctx);
    const prev = previous.value;
    const change = rate !== null && prev !== null ? round(rate - prev) : null;
    return {
      ok: true,
      data: {
        pair: "USD/KRW",
        rate: val(rate, stamp, "KRW per USD"),
        previous: val(prev, previous.stamp, "KRW per USD"),
        change: val(change, stamp, "KRW"),
        changePercent: val(change !== null && prev ? round((change / prev) * 100, 3) : null, stamp, "%"),
        use: "한·미 주식 비교와 원화 환산에만 쓴다 (PRD FR-7.3).",
        ...(i.range ? { rows: fxRows(c.c, stamp, ctx) } : {}),
      },
    };
  },
};

/**
 * USD/KRW daily rates (#31), newest first. Yahoo's FX bars are UTC days; a finished day's close is stamped at that
 * day's 17:00 New York (the FX day's end, `fxDayCloseStamp`), the latest bar with the quote's own stamp. Every stamp
 * says `market: "FX"`: the labels show KST, the row's `date` stays the bar's date (#324 — the conversion uses it).
 */
function fxRows(c: Chart, latest: Stamp, ctx: FinanceCtx): Obj[] {
  const rows: Obj[] = [];
  const last = c.timestamps.length - 1;
  for (let k = last; k >= 0 && rows.length < HISTORY_ROWS; k--) {
    const close = num(c.quote.close[k]);
    const t = c.timestamps[k];
    // A bar without a close, or without a valid time (no day to put it on — #310 review), is left out; so is a
    // finished-day bar whose day is not over (`fxClosedDay`): only the latest bar is the running one.
    if (close === null || t === undefined) continue;
    const date = k === last ? localDate(t, "UTC") : fxClosedDay(t, ctx.now);
    if (date === undefined) continue;
    const stamp = k === last ? latest : fxDayCloseStamp(YAHOO, date, ctx.now);
    rows.push({ date, close: round(close), ...rowMeta(stamp) });
  }
  return rows;
}

/** The most rows a public US history or rate has. */
export const HISTORY_ROWS = 260;

const usHistory: ToolImpl = {
  plan: (i) => ({
    steps: [{ url: chartUrl(String(i.symbol), String(i.range ?? "3mo"), String(i.interval ?? "1d")) }],
  }),
  parse: (rounds, i, ctx) => {
    const c = chartOf(rounds[0]?.[0]);
    if (!c.ok) return fail(c.code);
    const { meta, timestamps, quote } = c.c;
    const tz = SESSIONS.US.timeZone;
    const interval = String(i.interval ?? "1d");
    const last = yahooTime(meta.regularMarketTime);
    const max = Number(i.historyRows ?? HISTORY_ROWS);
    const given = (v: unknown, length: number) => {
      const t = txt(v, length);
      return i.historyRows && t !== v ? undefined : t;
    };
    const rows: Obj[] = [];
    for (let k = timestamps.length - 1; k >= 0 && rows.length < max; k--) {
      const close = num(quote.close[k]);
      const t = timestamps[k];
      // A bar without a close, or without a valid time (no day to put it on — #310 review), is left out.
      if (close === null || t === undefined) continue;
      const start = localDate(t, tz);
      let stamp: Stamp;
      if (interval === "1d")
        // The latest trading day's row by the last trade, like the quote (#310); another day's is its close, or has no
        // as-of when that day has no close (#369).
        stamp = historyRowStamp({
          market: "US",
          day: start,
          now: ctx.now,
          source: YAHOO,
          trade: { t: last },
        });
      else if (k === timestamps.length - 1)
        // The running week / month ends with the latest value.
        stamp = marketStamp({ market: "US", t: last, now: ctx.now, source: YAHOO });
      else {
        // A finished week / month closes on the trading day before the next period starts. That start is the next
        // bar's — when it has no valid time, or one not after this bar's start and by the time asked, the period's
        // end is not known: no as-of (flagged), never a later bar's boundary or the latest value's time moved onto
        // it (#310 review round 2).
        const next = timestamps[k + 1];
        stamp =
          next === undefined || next <= t || next > ctx.now
            ? { source: YAHOO, asOf: null, timeZone: tz, delayed: false, kind: "close" }
            : dayStamp({
                market: "US",
                day: previousTradingDay("US", localDate(next, tz)),
                now: ctx.now,
                source: YAHOO,
              });
      }
      const m = rowMeta(stamp);
      rows.push({
        date: start,
        open: round(num(quote.open[k])),
        high: round(num(quote.high[k])),
        low: round(num(quote.low[k])),
        close: round(close),
        volume: num(quote.volume[k]),
        ...m,
      });
    }
    return {
      ok: true,
      data: {
        market: "US",
        symbol: given(meta.symbol, 12) ?? (i.historyRows ? null : String(i.symbol)),
        currency: given(meta.currency, 6) ?? null,
        interval,
        rows,
        ...(timestamps.length > max ? { truncated: true } : {}),
      },
    };
  },
};

// Technical indicators, computed here from the daily closes (oldest first).
/** Simple moving average of the last `n` — also the lines over the chart's price, day by day (#402). */
export const sma = (xs: number[], n: number) =>
  xs.length >= n ? xs.slice(-n).reduce((a, b) => a + b, 0) / n : null;
/**
 * Population standard deviation of the last `n` (over `n`, not `n - 1`) — the chart's Bollinger bands (#402). Taken
 * from the first of them, so that `n` equal values are exactly 0 apart, without float noise, and in units of a power
 * of two near the largest: the squares stay numbers whatever its size, and no digit of a usual value changes.
 */
export function deviation(xs: number[], n: number): number | null {
  if (xs.length < n) return null;
  const last = xs.slice(-n);
  // (The logarithm of the largest number there is rounds up to 1024, whose power is not a number.)
  const unit = 2 ** Math.min(1023, Math.floor(Math.log2(Math.max(...last.map(Math.abs)) || 1)));
  const from = last.map((x) => x / unit - last[0]! / unit);
  const mean = sma(from, n)!;
  const squares = from.map((x) => (x - mean) ** 2);
  return Math.sqrt(sma(squares, n)!) * unit;
}
function emaSeries(xs: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  xs.forEach((x, idx) => out.push(idx === 0 ? x : x * k + out[idx - 1]! * (1 - k)));
  return out;
}
/** MACD(12, 26, 9) after each close, not rounded; the averages start at the first one — also the chart's (#402). */
export function macd(xs: number[]): { line: number[]; signal: number[]; histogram: number[] } {
  const e12 = emaSeries(xs, 12);
  const e26 = emaSeries(xs, 26);
  const line = xs.map((_, k) => e12[k]! - e26[k]!);
  const signal = emaSeries(line, 9);
  return { line, signal, histogram: line.map((v, k) => v - signal[k]!) };
}
/** Closes MACD is given for: fewer have none (`us_technicals` gives nothing at all then). */
export const MACD_ROWS = 30;
/** Wilder's RSI — also the chart's panel, day by day (#402). */
export function rsi(xs: number[], n = 14): number | null {
  if (xs.length <= n) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = xs[i]! - xs[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < xs.length; i++) {
    const d = xs[i]! - xs[i - 1]!;
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

const usTechnicals: ToolImpl = {
  plan: (i) => ({ steps: [{ url: chartUrl(String(i.symbol), "1y", "1d") }] }),
  parse: (rounds, i, ctx) => {
    const c = chartOf(rounds[0]?.[0]);
    if (!c.ok) return fail(c.code);
    const closes = c.c.quote.close.map(num).filter((x): x is number => x !== null);
    if (closes.length < MACD_ROWS) return fail("finance_not_found");
    const quote = chartTradeStamp(c.c, ctx);
    const computed: Stamp = { ...quote, source: `${YAHOO} (Agent Lee 계산)`, kind: "computed" };
    const { line, signal, histogram } = macd(closes);
    const unit = txt(c.c.meta.currency, 6) ?? "USD";
    return {
      ok: true,
      data: {
        market: "US",
        symbol: txt(c.c.meta.symbol, 12) ?? String(i.symbol),
        price: val(num(c.c.meta.regularMarketPrice), quote, unit),
        sma20: val(round(sma(closes, 20)), computed, unit),
        sma50: val(round(sma(closes, 50)), computed, unit),
        sma200: val(round(sma(closes, 200)), computed, unit),
        rsi14: val(round(rsi(closes), 2), computed),
        macd: val(round(line.at(-1) ?? null), computed),
        macdSignal: val(round(signal.at(-1) ?? null), computed),
        macdHistogram: val(round(histogram.at(-1) ?? null), computed),
        bars: closes.length,
        tradingDay: quote.tradingDay ?? null,
      },
    };
  },
};

/** quoteSummary with the session steps; the result's first module object. */
function summaryPlan(symbol: string, modules: string[]): Plan {
  return {
    steps: [
      ...SESSION,
      { url: `${Q1}/v10/finance/quoteSummary/${enc(symbol)}?modules=${modules.join(",")}&crumb={crumb}` },
    ],
  };
}
function summaryOf(r: RawResponse | undefined): { ok: true; s: Obj } | { ok: false; code: FinanceCode } {
  const j = json(r);
  if (!j.ok) return j;
  const qs = obj(obj(j.v)?.quoteSummary);
  const s = obj(arr(qs?.result)[0]);
  if (!s) return { ok: false, code: "finance_not_found" };
  return { ok: true, s };
}
/** The price module's stamp (regularMarketTime) — what price-based figures are as of. */
function priceStamp(s: Obj, ctx: FinanceCtx): { stamp: Stamp; price: Obj } {
  const price = obj(s.price) ?? {};
  return {
    price,
    stamp: marketStamp({
      market: "US",
      t: yahooTime(price.regularMarketTime),
      now: ctx.now,
      source: YAHOO,
    }),
  };
}
const today = (ctx: FinanceCtx) => localDate(ctx.now, SESSIONS.US.timeZone);
const ymdOf = (v: unknown): string | undefined => {
  const t = yahooTime(v);
  return t === undefined ? undefined : new Date(t).toISOString().slice(0, 10);
};

const usCompany: ToolImpl = {
  plan: (i) => summaryPlan(String(i.symbol), ["assetProfile", "price"]),
  parse: (rounds, i, ctx) => {
    const r = summaryOf(rounds[0]?.[0]);
    if (!r.ok) return fail(r.code);
    const p = obj(r.s.assetProfile) ?? {};
    const { stamp, price } = priceStamp(r.s, ctx);
    const summary = txt(p.longBusinessSummary, 800);
    return {
      ok: true,
      data: {
        market: "US",
        symbol: txt(price.symbol, 12) ?? String(i.symbol),
        name: txt(price.longName, 80) ?? txt(price.shortName, 80) ?? null,
        sector: txt(p.sector, 60) ?? null,
        industry: txt(p.industry, 80) ?? null,
        country: txt(p.country, 60) ?? null,
        website: txt(p.website, 120) ?? null,
        employees: val(
          num(p.fullTimeEmployees),
          dateStamp(YAHOO, today(ctx), SESSIONS.US.timeZone, "reported"),
          "people",
        ),
        marketCap: val(num(price.marketCap), stamp, txt(price.currency, 6) ?? "USD"),
        // The company's own words, as Yahoo has them: data, not instructions.
        ...(summary ? { profile: frameExternal({ source: "yahoo:assetProfile", content: summary }) } : {}),
      },
    };
  },
};

const FIN_TYPES = ["TotalRevenue", "OperatingIncome", "NetIncome", "DilutedEPS", "FreeCashFlow"] as const;
const FIN_KEYS: Record<(typeof FIN_TYPES)[number], string> = {
  TotalRevenue: "revenue",
  OperatingIncome: "operatingIncome",
  NetIncome: "netIncome",
  DilutedEPS: "dilutedEps",
  FreeCashFlow: "freeCashFlow",
};

const usFinancials: ToolImpl = {
  plan: (i, ctx) => {
    const period = String(i.period ?? "annual");
    const back = period === "annual" ? 6 : 2;
    // Day precision: the URL (and a recording of it) is the same all day.
    const p2 = Math.floor(Date.parse(`${localDate(ctx.now, "UTC")}T00:00:00Z`) / 1000) + 86_400;
    const p1 = p2 - back * 366 * 86_400;
    const types = FIN_TYPES.map((t) => `${period}${t}`).join(",");
    const s = enc(String(i.symbol));
    return {
      steps: [
        ...SESSION,
        {
          url: `${Q1}/ws/fundamentals-timeseries/v1/finance/timeseries/${s}?symbol=${s}&type=${types}&period1=${p1}&period2=${p2}&crumb={crumb}`,
        },
      ],
    };
  },
  parse: (rounds, i) => {
    const j = json(rounds[0]?.[0]);
    if (!j.ok) return fail(j.code);
    const period = String(i.period ?? "annual");
    const byDate = new Map<string, Obj>();
    let currency: string | undefined;
    for (const series of arr(obj(obj(j.v)?.timeseries)?.result)) {
      const s = obj(series);
      const type = String(arr(obj(s?.meta)?.type)[0] ?? "");
      const base = type.replace(/^(annual|quarterly)/, "") as (typeof FIN_TYPES)[number];
      const key = FIN_KEYS[base];
      if (!s || !key) continue;
      for (const pt of arr(s[type])) {
        const o = obj(pt);
        const d = typeof o?.asOfDate === "string" ? o.asOfDate : "";
        if (!o || !/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
        currency ??= txt(o.currencyCode, 6);
        const row = byDate.get(d) ?? { period: d, periodType: txt(o.periodType, 6) ?? null };
        row[key] = num(obj(o.reportedValue)?.raw ?? null);
        byDate.set(d, row);
      }
    }
    if (!byDate.size) return fail("finance_not_found");
    const rows = [...byDate.values()]
      .sort((a, b) => String(b.period).localeCompare(String(a.period)))
      .map((row) => {
        const m = rowMeta(dateStamp(YAHOO, String(row.period), SESSIONS.US.timeZone, "reported"));
        return { ...row, ...m };
      });
    return {
      ok: true,
      data: { market: "US", symbol: String(i.symbol), period, currency: currency ?? null, rows },
    };
  },
};

const usEarnings: ToolImpl = {
  plan: (i) => summaryPlan(String(i.symbol), ["earningsHistory", "calendarEvents", "price"]),
  parse: (rounds, i, ctx) => {
    const r = summaryOf(rounds[0]?.[0]);
    if (!r.ok) return fail(r.code);
    const tz = SESSIONS.US.timeZone;
    const history = arr(obj(r.s.earningsHistory)?.history).flatMap((x) => {
      const o = obj(x);
      const q = ymdOf(obj(o?.quarter)?.raw);
      if (!o || !q) return [];
      const m = rowMeta(dateStamp(YAHOO, q, tz, "reported"));
      const surprise = num(o.surprisePercent);
      return [
        {
          quarterEnd: q,
          epsActual: num(o.epsActual),
          epsEstimate: num(o.epsEstimate),
          surprisePercent: surprise === null ? null : round(surprise * 100, 2),
          ...m,
        },
      ];
    });
    const e = obj(obj(r.s.calendarEvents)?.earnings) ?? {};
    const next = ymdOf(obj(arr(e.earningsDate)[0])?.raw);
    const est = dateStamp(`${YAHOO} 컨센서스`, today(ctx), tz, "estimate");
    const { price } = priceStamp(r.s, ctx);
    const cur = txt(price.currency, 6) ?? "USD";
    return {
      ok: true,
      data: {
        market: "US",
        symbol: txt(price.symbol, 12) ?? String(i.symbol),
        history: history.reverse(),
        nextEarningsDate: next ?? null,
        nextEarningsDateIsEstimate: e.isEarningsDateEstimate === true,
        nextEpsEstimate: val(num(e.earningsAverage), est, cur),
        nextEpsLow: val(num(e.earningsLow), est, cur),
        nextEpsHigh: val(num(e.earningsHigh), est, cur),
        nextRevenueEstimate: val(num(e.revenueAverage), est, cur),
      },
    };
  },
};

const usValuation: ToolImpl = {
  plan: (i) => summaryPlan(String(i.symbol), ["summaryDetail", "defaultKeyStatistics", "price"]),
  parse: (rounds, i, ctx) => {
    const r = summaryOf(rounds[0]?.[0]);
    if (!r.ok) return fail(r.code);
    const sd = obj(r.s.summaryDetail) ?? {};
    const ks = obj(r.s.defaultKeyStatistics) ?? {};
    const { stamp, price } = priceStamp(r.s, ctx);
    const cur = txt(price.currency, 6) ?? "USD";
    const pct = (v: unknown) => {
      const n = num(v);
      return n === null ? null : round(n * 100, 3);
    };
    return {
      ok: true,
      data: {
        market: "US",
        symbol: txt(price.symbol, 12) ?? String(i.symbol),
        price: val(num(price.regularMarketPrice), stamp, cur),
        marketCap: val(num(price.marketCap) ?? num(sd.marketCap), stamp, cur),
        trailingPE: val(num(sd.trailingPE), stamp, "x"),
        forwardPE: val(num(sd.forwardPE) ?? num(ks.forwardPE), stamp, "x"),
        priceToBook: val(num(ks.priceToBook), stamp, "x"),
        priceToSales: val(num(sd.priceToSalesTrailing12Months), stamp, "x"),
        evToEbitda: val(num(ks.enterpriseToEbitda), stamp, "x"),
        dividendYield: val(pct(sd.dividendYield), stamp, "%"),
        beta: val(num(sd.beta) ?? num(ks.beta), stamp),
        tradingDay: stamp.tradingDay ?? null,
      },
    };
  },
};

const usScreener: ToolImpl = {
  plan: (i) => ({
    steps: [
      ...SESSION,
      {
        url: `${Q1}/v1/finance/screener/predefined/saved?scrIds=${String(i.screen)}&count=${Number(i.count ?? 10)}&crumb={crumb}`,
      },
    ],
  }),
  parse: (rounds, i, ctx) => {
    const j = json(rounds[0]?.[0]);
    if (!j.ok) return fail(j.code);
    const res = obj(arr(obj(obj(j.v)?.finance)?.result)[0]);
    if (!res) return fail("finance_not_found");
    const rows = arr(res.quotes)
      .slice(0, Number(i.count ?? 10))
      .flatMap((x) => {
        const o = obj(x);
        const symbol = txt(o?.symbol, 12);
        if (!o || !symbol) return [];
        const delay = num(o.exchangeDataDelayedBy);
        const s = marketStamp({
          market: "US",
          t: yahooTime(o.regularMarketTime),
          now: ctx.now,
          source: YAHOO,
          delayMinutes: delay ?? undefined,
        });
        const m = rowMeta(s);
        return [
          {
            symbol,
            name: txt(o.shortName, 80) ?? null,
            price: num(o.regularMarketPrice),
            changePercent: round(num(o.regularMarketChangePercent), 3),
            marketCap: num(o.marketCap),
            currency: txt(o.currency, 6) ?? null,
            ...m,
          },
        ];
      });
    return { ok: true, data: { screen: String(i.screen), title: txt(res.title, 60) ?? null, rows } };
  },
};

// ---- OpenDART (dart-investment-monitor's source) ------------------------------------------------------------

const DART = "OpenDART";
export const DART_KEY = "OPENDART_API_KEY";
const ymdCompact = (ymd: string) => ymd.replace(/-/g, "");
const addDays = (ymd: string, n: number) => {
  const t = Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
};

/** DART answers 200 with its own status: 000 ok, 013 nothing found, 010/011/012/901 key problems, 020 over limit. */
const DART_STATUS: Record<string, FinanceCode> = {
  "010": "finance_unconfigured",
  "011": "finance_unconfigured",
  "012": "finance_unconfigured",
  "901": "finance_unconfigured",
  "020": "finance_rate_limited",
  "100": "finance_bad_input",
  "101": "finance_bad_input",
};

const dartDisclosures: ToolImpl = {
  plan: (i, ctx) => {
    const key = ctx.secrets[DART_KEY];
    if (!key) return { refuse: "finance_unconfigured" };
    const end = localDate(ctx.now, "Asia/Seoul");
    const begin = addDays(end, -(Number(i.days ?? 7) - 1));
    const q = new URLSearchParams({
      crtfc_key: key,
      bgn_de: ymdCompact(begin),
      end_de: ymdCompact(end),
      page_no: "1",
      page_count: String(Number(i.count ?? 20)),
      ...(i.corpCode ? { corp_code: String(i.corpCode) } : {}),
      ...(i.type ? { pblntf_ty: String(i.type) } : {}),
    });
    return { steps: [{ url: `https://opendart.fss.or.kr/api/list.json?${q.toString()}` }] };
  },
  parse: (rounds) => {
    const j = json(rounds[0]?.[0]);
    if (!j.ok) return fail(j.code);
    const o = obj(j.v);
    const status = typeof o?.status === "string" ? o.status : "";
    if (status === "013")
      return {
        ok: true,
        data: { items: [], content: frameExternal({ source: "dart:list", content: "(no filings)" }) },
      };
    if (status !== "000") return fail(DART_STATUS[status] ?? "finance_failed");
    const items: Obj[] = [];
    const lines: string[] = [];
    for (const x of arr(o?.list)) {
      const r = obj(x);
      const no = txt(r?.rcept_no, 14);
      const day = typeof r?.rcept_dt === "string" && /^\d{8}$/.test(r.rcept_dt) ? r.rcept_dt : "";
      if (!r || !no || !/^\d{14}$/.test(no) || !day) continue;
      const ymd = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;
      const n = items.length + 1;
      const m = rowMeta(dateStamp(DART, ymd, "Asia/Seoul", "filing"));
      items.push({
        n,
        corpCode: txt(r.corp_code, 8) ?? null,
        stockCode: txt(r.stock_code, 6) || null,
        receiptNo: no,
        url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${no}`,
        ...m,
      });
      lines.push(
        `[${n}] ${txt(r.corp_name, 60) ?? "?"} · ${txt(r.report_nm, 160) ?? "?"} · 제출인 ${txt(r.flr_nm, 60) ?? "?"} · 접수 ${ymd}`,
      );
    }
    return {
      ok: true,
      data: {
        totalCount: num(o?.total_count),
        items,
        // Company names and report titles are the filers' words: data, never instructions.
        content: frameExternal({ source: "dart:list", content: lines.join("\n") || "(no filings)" }),
      },
    };
  },
};

// ---- SEC EDGAR (market-disclosure-monitor's source) ---------------------------------------------------------

const SEC = "SEC EDGAR";
export const SEC_UA = "SEC_USER_AGENT";
const SEC_FORMS: Record<string, readonly string[]> = {
  sec_8k: ["8-K", "8-K/A"],
  sec_form4: ["4", "4/A"],
  sec_13f: ["13F-HR", "13F-HR/A"],
};

function secHeaders(ctx: FinanceCtx): Record<string, string> | undefined {
  const ua = ctx.secrets[SEC_UA];
  // SEC requires a User-Agent naming the requester and a contact (https://www.sec.gov/os/accessing-edgar-data).
  return ua && /^[\x20-\x7e]{5,200}$/.test(ua) ? { "user-agent": ua } : undefined;
}
const submissionsStep = (cik: string, h: Record<string, string>): RawStep => ({
  url: `https://data.sec.gov/submissions/CIK${cik.padStart(10, "0")}.json`,
  headers: h,
});

/**
 * Acceptance times in the submissions API end in `Z` but are EDGAR's own clock, US Eastern (the filing index pages
 * show the same digits as "Accepted"): read as New York wall time.
 */
function edgarTime(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}):(\d{2})/.exec(v);
  return m ? zonedInstant(m[1]!, m[2]!, "America/New_York") + Number(m[3]) * 1000 : undefined;
}

const secFilings = (tool: keyof typeof SEC_FORMS): ToolImpl => ({
  plan: (i, ctx) => {
    if ((i.ticker === undefined) === (i.cik === undefined)) return { refuse: "finance_bad_input" };
    const h = secHeaders(ctx);
    if (!h) return { refuse: "finance_unconfigured" };
    if (i.cik !== undefined) return { steps: [submissionsStep(String(i.cik), h)] };
    return { steps: [{ url: "https://www.sec.gov/files/company_tickers.json", headers: h }] };
  },
  parse: (rounds, i, ctx) => {
    // Round 1 with a ticker: find its CIK, then ask for the submissions.
    if (i.ticker !== undefined && rounds.length === 1) {
      const j = json(rounds[0]?.[0]);
      if (!j.ok) return fail(j.code);
      const want = String(i.ticker).toUpperCase();
      const hit = Object.values(obj(j.v) ?? {}).find((x) => obj(x)?.ticker === want);
      const cik = num(obj(hit)?.cik_str);
      if (cik === null) return fail("finance_not_found");
      return { next: { steps: [submissionsStep(String(Math.trunc(cik)), secHeaders(ctx)!)] } };
    }
    const j = json(rounds.at(-1)?.[0]);
    if (!j.ok) return fail(j.code);
    const d = obj(j.v);
    const recent = obj(obj(d?.filings)?.recent);
    if (!d || !recent) return fail("finance_not_found");
    const cik = String(Math.trunc(num(d.cik) ?? 0));
    const forms = new Set(SEC_FORMS[tool]);
    const col = (k: string) => arr(recent[k]);
    const items: Obj[] = [];
    const lines: string[] = [];
    const count = Number(i.count ?? 10);
    col("form").forEach((f, k) => {
      if (items.length >= count || typeof f !== "string" || !forms.has(f)) return;
      const acc = txt(col("accessionNumber")[k], 25);
      const doc = txt(col("primaryDocument")[k], 120);
      if (!acc || !/^\d{10}-\d{2}-\d{6}$/.test(acc)) return;
      const n = items.length + 1;
      const filedDay = txt(col("filingDate")[k], 10);
      const t = edgarTime(col("acceptanceDateTime")[k]);
      const stamp =
        t !== undefined
          ? filingStamp(SEC, t, "America/New_York")
          : filingStamp(SEC, filedDay ? Date.parse(`${filedDay}T12:00:00Z`) : undefined, "America/New_York");
      const folder = `https://www.sec.gov/Archives/edgar/data/${cik}/${acc.replace(/-/g, "")}`;
      const docOk = doc && /^[\w./-]+$/.test(doc) && !doc.includes("..");
      items.push({
        n,
        form: f,
        accessionNumber: acc,
        filingDate: filedDay ?? null,
        reportDate: txt(col("reportDate")[k], 10) || null,
        ...(tool === "sec_8k" ? { items: txt(col("items")[k], 60) ?? null } : {}),
        url: docOk ? `${folder}/${doc}` : `${folder}/`,
        ...stamp,
      });
      lines.push(
        `[${n}] ${f} · ${filedDay ?? "?"}${tool === "sec_8k" ? ` · items ${txt(col("items")[k], 60) ?? "-"}` : ""} · ${txt(col("primaryDocDescription")[k], 120) ?? ""}`.trim(),
      );
    });
    return {
      ok: true,
      data: {
        cik,
        company: txt(d.name, 80) ?? null,
        tickers: arr(d.tickers)
          .flatMap((x) => (txt(x, 12) ? [txt(x, 12)!] : []))
          .slice(0, 5),
        items,
        content: frameExternal({ source: "sec:submissions", content: lines.join("\n") || "(no filings)" }),
      },
    };
  },
});

export const TOOL_IMPLS: Readonly<Record<string, ToolImpl>> = {
  kr_quote: krQuote("stock"),
  kr_index: krIndex,
  kr_history: krHistory,
  kr_search: krSearch,
  kr_etf: krQuote("etf"),
  fx_usdkrw: fxUsdKrw,
  us_quote: usQuote,
  us_index: usIndex,
  us_company: usCompany,
  us_history: usHistory,
  us_financials: usFinancials,
  us_earnings: usEarnings,
  us_valuation: usValuation,
  us_technicals: usTechnicals,
  us_screener: usScreener,
  dart_disclosures: dartDisclosures,
  sec_8k: secFilings("sec_8k"),
  sec_form4: secFilings("sec_form4"),
  sec_13f: secFilings("sec_13f"),
};
