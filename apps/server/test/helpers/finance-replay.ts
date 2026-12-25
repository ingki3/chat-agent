import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isTradingDay, zonedInstant } from "../../src/finance/calendar.js";
import type { FinanceWorker } from "../../src/finance/service.js";
import { RAW_JOB_LIMITS, type RawResponse, type RawStep } from "../../src/web/service.js";

/**
 * Recorded (or synthetic) answers of the finance tools' data sources (#30), replayed instead of the network.
 *
 * A fixture (`test/fixtures/finance/<name>.json`) is one tool call: the tool, its input, the moment it is asked
 * (`now`, which decides 장중 / 종가 and the latest trading day) and the HTTP answers it gets, by URL. Session
 * values never appear: Yahoo's crumb is `{crumb}` and the OpenDART key `{key}` in the stored URLs, cookie and
 * crumb steps are not stored (the replay skips them), and no headers are kept.
 *
 * `synthetic: true` fixtures are hand-made in the shapes of the live APIs; `pnpm tsx apps/server/test/record-finance.ts`
 * replaces one with a real recording (docs/ops.md §19.5).
 */

export type Exchange = { url: string; status: number; contentType: string; body: unknown };
export type FinanceFixture = {
  tool: string;
  input: Record<string, unknown>;
  /** ISO time with offset: when the call is made. */
  now: string;
  synthetic: boolean;
  note?: string;
  recordedAt?: string;
  exchanges: Exchange[];
};

export const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/finance");

/** A URL as stored: session values replaced by fixed placeholders. */
export function storedUrl(url: string): string {
  return url.replace(/([?&]crumb=)[^&]*/g, "$1{crumb}").replace(/([?&]crtfc_key=)[^&]*/g, "$1{key}");
}

export function loadFixtures(dir = FIXTURE_DIR): { name: string; fixture: FinanceFixture }[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({
      name: f.replace(/\.json$/, ""),
      fixture: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as FinanceFixture,
    }));
}

/**
 * A worker that answers from fixtures. `requested` collects every URL a job asked for (cookie and crumb steps
 * included), so a test can check them against the tool's allow-list; a URL no fixture has fails the job as the
 * network would (`web_unreachable`) and is listed in `missing`.
 */
export function replayWorker(exchanges: readonly Exchange[]) {
  const requested: RawStep[] = [];
  const missing: string[] = [];
  const used = new Set<Exchange>();
  const worker: FinanceWorker = async (job) => {
    // The real worker's step limit (worker.mjs RAW_LIMITS): a job it would refuse is refused here too.
    if (job.steps.length < 1 || job.steps.length > RAW_JOB_LIMITS.maxSteps)
      return { ok: false, code: "web_bad_input" };
    const responses: RawResponse[] = [];
    for (const step of job.steps) {
      requested.push(step);
      if (step.mode) continue;
      const want = storedUrl(step.url);
      const ex = exchanges.find((e) => e.url === want);
      if (!ex) {
        missing.push(want);
        return { ok: false, code: "web_unreachable" };
      }
      used.add(ex);
      responses.push({
        status: ex.status,
        contentType: ex.contentType,
        body: typeof ex.body === "string" ? ex.body : JSON.stringify(ex.body),
      });
    }
    return { ok: true, responses };
  };
  return { worker, requested, missing, unused: () => exchanges.filter((e) => !used.has(e)) };
}

/** A Yahoo chart answer in the fixtures' shape, for synthetic bars (`t`: the bar's start, ISO with offset). */
export function yahooChart(
  symbol: string,
  bars: readonly { t: string; close: number }[],
  regularMarketTime: string | undefined,
  currency = "USD",
) {
  const closes = bars.map((b) => b.close);
  return {
    chart: {
      result: [
        {
          meta: {
            currency,
            symbol,
            exchangeName: "NMS",
            fullExchangeName: "NasdaqGS",
            instrumentType: "EQUITY",
            ...(regularMarketTime
              ? { regularMarketTime: Math.floor(Date.parse(regularMarketTime) / 1000) }
              : {}),
            exchangeTimezoneName: "America/New_York",
            regularMarketPrice: closes.at(-1),
            longName: `${symbol} (SYNTHETIC)`,
          },
          timestamp: bars.map((b) => Math.floor(Date.parse(b.t) / 1000)),
          indicators: {
            quote: [
              { open: closes, high: closes, low: closes, close: closes, volume: closes.map(() => 1000) },
            ],
          },
        },
      ],
      error: null,
    },
  };
}
export const chartExchange = (symbol: string, range: string, interval: string, body: unknown): Exchange => ({
  url: `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`,
  status: 200,
  contentType: "application/json",
  body,
});

/**
 * #400: what Yahoo answers for six months of a synthetic stock's daily bars — the 127 US trading days from 2026-06-22
 * to 2026-12-18, 189 → 220.5 dollars (as `/finance history` of the FakeRuntime has them).
 */
export function sixMonthHistory(lastTrade: string | undefined): Exchange {
  const bars: { t: string; close: number }[] = [];
  for (let t = Date.parse("2026-06-22"); t <= Date.parse("2026-12-18"); t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (!isTradingDay("US", day)) continue;
    const open = zonedInstant(day, "09:30", "America/New_York");
    bars.push({ t: new Date(open).toISOString(), close: 189 + bars.length / 4 });
  }
  return chartExchange("TEST", "6mo", "1d", yahooChart("TEST", bars, lastTrade));
}
