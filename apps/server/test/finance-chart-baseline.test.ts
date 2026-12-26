import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { type ChartSpec, FinanceChartSpec } from "@agentlee/shared";
import { FINANCE_TOOLS } from "@agentlee/mcp-tools/finance";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { chartPage, chartSvg, serveVersion } from "../src/artifacts/serve.js";
import { FinanceService, type FinanceWorker } from "../src/finance/service.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { fixtureFinanceWorker } from "../src/runtime/fake-finance.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * The finance charts as they were before #402 (indicators): price lines, comparison, candles, financials bars — the
 * tool result (its `shown` text too), the table, the stored chart and its drawing, byte for byte. The snapshot files
 * were written from the code before #402 and are never regenerated for it. One month in full (a difference can be
 * read), six months by hash (the zoom windows). Synthetic data only.
 */

const SATURDAY = Date.parse("2026-11-14T10:00:00+09:00");
const DIR = "__snapshots__/finance-chart";
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** The synthetic worker, plus one synthetic Yahoo fundamentals answer (financials, never real numbers). */
const worker: FinanceWorker = async (job, proxy) => {
  if (!job.steps.some((s) => !s.mode && /fundamentals-timeseries/.test(s.url)))
    return fixtureFinanceWorker(() => SATURDAY)(job, proxy);
  const point = (asOfDate: string, raw: number) => ({
    asOfDate,
    currencyCode: "USD",
    periodType: "12M",
    reportedValue: { raw },
  });
  const body = {
    timeseries: {
      result: [
        {
          meta: { type: ["annualDilutedEPS"] },
          annualDilutedEPS: [point("2023-09-30", -1.2), point("2024-09-28", 6.1), point("2025-09-27", 7.5)],
        },
      ],
    },
  };
  return {
    ok: true,
    responses: [{ status: 200, contentType: "application/json", body: JSON.stringify(body) }],
  };
};

const KINDS = {
  line: { symbols: ["AAPL"], chart: "line" },
  compare: { symbols: ["AAPL", "005930"], chart: "compare" },
  candle: { symbols: ["NVDA"], chart: "candle", currency: "KRW" },
  financials: { symbols: ["AAPL"], chart: "financials", metric: "dilutedEps" },
} as const;

async function charts() {
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
    db: createTestDb(),
    logger: false,
    runtimes: new RuntimeRegistry(),
    mcp: {
      skills: [SELFTEST_SKILL],
      egress: () => ({
        endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
        close: async () => {},
      }),
      finance: { worker, now: () => SATURDAY },
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const host = (
    app.mcp! as unknown as {
      host(): {
        runTool(
          n: string,
          i: unknown,
          s: unknown,
        ): Promise<{
          ok: boolean;
          output: { table: { artifactId: string }; chartArtifact: { artifactId: string } };
        }>;
      };
    }
  ).host();
  return async (input: Record<string, unknown>) => {
    const c = app.conversations!.create(f.users.owner.id);
    const r = await host.runTool("finance_chart", input, {
      userId: f.users.owner.id,
      conversationId: c.id,
      runId: crypto.randomUUID(),
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const chart = app.artifacts!.version(r.output.chartArtifact.artifactId, 1)!;
    const spec = JSON.parse(chart.content) as ChartSpec;
    return {
      // The artifacts' random ids are the only thing that differs from run to run.
      "result.json": JSON.stringify(r, null, 1).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>"),
      "table.json": app.artifacts!.version(r.output.table.artifactId, 1)!.content,
      "chart.json": chart.content,
      "page.html": chartPage(chart.title, spec),
      "served.html": serveVersion("chart", chart.title, chart.content, { escapeBridge: true })!.body,
      "download.svg": chartSvg(spec),
    };
  };
}

describe("the finance charts of before #402 are unchanged (C5, C7)", () => {
  it("four kinds over one month: result, table, chart and drawing, byte for byte", async () => {
    const make = await charts();
    for (const [kind, input] of Object.entries(KINDS)) {
      const files = await make({ ...input, ...(kind === "financials" ? {} : { range: "1mo" }) });
      for (const [name, text] of Object.entries(files))
        if (name !== "served.html")
          await expect(text + "\n", `${kind} ${name}`).toMatchFileSnapshot(
            `${DIR}/before-402-${kind}-${name}`,
          );
    }
  });

  it("four kinds over six months (zoom windows, the served page), and comparisons with RSI: the same bytes by hash", async () => {
    const make = await charts();
    const hashes: Record<string, Record<string, string>> = {};
    for (const [kind, input] of Object.entries(KINDS))
      hashes[kind] = Object.fromEntries(
        Object.entries(await make(input)).map(([name, text]) => [
          name,
          crypto.createHash("sha256").update(text).digest("hex"),
        ]),
      );
    await expect(JSON.stringify(hashes, null, 1) + "\n").toMatchFileSnapshot(
      `${DIR}/before-402-6mo-hashes.json`,
    );
    // #402's comparisons with RSI, from the code before a comparison's MACD could be read; never regenerated for it.
    const compared: Record<string, Record<string, string>> = {};
    for (const [name, input] of Object.entries({
      "two 1mo": { symbols: ["AAPL", "005930"], range: "1mo" },
      "two 6mo krw": { symbols: ["005930", "AAPL"], range: "6mo", currency: "KRW" },
      "five 6mo": { symbols: ["005930", "000660", "005380", "AAPL", "NVDA"], range: "6mo" },
    }))
      compared[name] = Object.fromEntries(
        Object.entries(await make({ ...input, chart: "compare", indicators: ["rsi14"] })).map(
          ([file, text]) => [file, crypto.createHash("sha256").update(text).digest("hex")],
        ),
      );
    await expect(JSON.stringify(compared, null, 1) + "\n").toMatchFileSnapshot(
      `${DIR}/before-compare-macd-hashes.json`,
    );
  });

  it("the RSI charts of #402's first PR: stored content, table and drawing; only the hover text of a day and the row of indicator buttons may change", async () => {
    const make = await charts();
    const sha = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
    /** The drawing without what a day says when pointed at. */
    const noTips = (text: string) => text.replace(/(<rect class="hit"[^>]*>)<title>[^<]*<\/title>/g, "$1");
    /**
     * The page without its indicator buttons (#402): their inputs, row, rules and marks taken out — and, where there
     * was no switch at all before them, the switches' frame around the drawing too. What is left is the page as the
     * PR before drew it, byte for byte.
     */
    const noButtons = (page: string) => {
      const some = page
        .replace(/\.ind\{.*?(?=#cv0:checked~#cz0:checked~\.views)/, "")
        .replace(/<input type="checkbox"[^>]*>/g, "")
        .replace(/<div class="seg ind".*?<\/div>/, "")
        .replace(/(<input type="radio"[^>]*) hidden>/g, "$1>")
        .replace(/<g class="pane i\d+">/g, '<g class="pane">');
      return /id="c[vz]1"/.test(some)
        ? some
        : some
            .replace(/#cv0:checked~\.controls.*?(?=<\/style>)/, "")
            .replace(/<div class="chart">.*?<div class="cv v0 z0">/, "")
            .replace("</svg></div></div></div>", "</svg>");
    };
    const still: Record<string, Record<string, string>> = {};
    for (const [name, input] of Object.entries({
      kr: { symbols: ["005930"], indicators: ["rsi14"] },
      "us-krw": { symbols: ["AAPL"], currency: "KRW", indicators: ["rsi14"] },
    }))
      for (const range of ["1mo", "6mo"]) {
        const files = await make({ ...input, range });
        still[`${name} ${range}`] = {
          "chart.json": sha(files["chart.json"]),
          "table.json": sha(files["table.json"]),
          "page.html": sha(noTips(noButtons(files["page.html"]))),
          "download.svg": sha(noTips(files["download.svg"])),
        };
        expect(files["page.html"].match(/<input type="checkbox"/g), name).toHaveLength(1);
        expect(files["download.svg"]).not.toMatch(/<input|<label|class="(pane )?i\d/);
        if (range === "1mo")
          for (const file of ["chart.json", "page.html", "download.svg"] as const)
            await expect(files[file] + "\n", `${name} ${file}`).toMatchFileSnapshot(
              `${DIR}/rsi-402-${name}-${file}`,
            );
      }
    // Never regenerated for the later indicators; the pages above were, for the shared hover text and for
    // the buttons.
    await expect(JSON.stringify(still, null, 1) + "\n").toMatchFileSnapshot(
      `${DIR}/rsi-402-without-hover-hashes.json`,
    );
  });

  it("the charts of #402 with moving averages and RSI as they were before MACD: result, table, chart and every drawing by hash", async () => {
    const make = await charts();
    const FOUR = ["sma20", "sma50", "sma200", "rsi14"];
    // A call with averages alone or RSI alone was told to the model with both (until #402's comparison PR): the names
    // are all that is new in that result. Put back here — the file of hashes is never regenerated.
    const [told, before] = [
      "in the chart (moving averages over the price)",
      "in the chart (moving averages over the price, RSI(14) under it)",
    ];
    const hashes: Record<string, Record<string, string>> = {};
    for (const [name, input] of Object.entries({
      "kr candle 1y": { symbols: ["005930"], chart: "candle", range: "1y", indicators: FOUR },
      "us line 1mo": { symbols: ["AAPL"], range: "1mo", indicators: ["rsi14", "sma20"] },
      "us candle 6mo krw": { symbols: ["AAPL"], chart: "candle", currency: "KRW", indicators: FOUR },
      "kr line 3mo usd": { symbols: ["005930"], range: "3mo", currency: "USD", indicators: ["sma200"] },
    }))
      hashes[name] = Object.fromEntries(
        Object.entries(await make(input)).map(([file, text]) => {
          const alone = name === "kr line 3mo usd" && file === "result.json";
          expect(text.includes(told), `${name} ${file}`).toBe(alone);
          return [file, crypto.createHash("sha256").update(text.replace(told, before)).digest("hex")];
        }),
      );
    await expect(JSON.stringify(hashes, null, 1) + "\n").toMatchFileSnapshot(
      `${DIR}/before-macd-hashes.json`,
    );
  });

  it("the charts of #402 with averages, RSI and MACD as they were before Bollinger bands: result, table, chart and every drawing by hash", async () => {
    const make = await charts();
    const FIVE = ["sma20", "sma50", "sma200", "rsi14", "macd"];
    // MACD alone was told to the model with averages and RSI that are not in the chart: the names of the indicators
    // drawn are all that is new in that result. Put back here — the file of hashes is never regenerated.
    const [told, before] = [
      "in the chart (MACD(12, 26, 9) under the price)",
      "in the chart (moving averages over the price, RSI(14) and MACD(12, 26, 9) under it)",
    ];
    const hashes: Record<string, Record<string, string>> = {};
    for (const [name, input] of Object.entries({
      "kr candle 1y": { symbols: ["005930"], chart: "candle", range: "1y", indicators: FIVE },
      "us candle 6mo krw": { symbols: ["AAPL"], chart: "candle", currency: "KRW", indicators: FIVE },
      "us line 1mo": { symbols: ["AAPL"], range: "1mo", indicators: ["macd"] },
    }))
      hashes[name] = Object.fromEntries(
        Object.entries(await make(input)).map(([file, text]) => {
          const alone = name === "us line 1mo" && file === "result.json";
          expect(text.includes(told), `${name} ${file}`).toBe(alone);
          return [file, crypto.createHash("sha256").update(text.replace(told, before)).digest("hex")];
        }),
      );
    await expect(JSON.stringify(hashes, null, 1) + "\n").toMatchFileSnapshot(
      `${DIR}/before-bollinger-hashes.json`,
    );
  });

  it("the MACD charts of #402's third PR: a stored one is read as it is and drawn the same, byte for byte", async () => {
    const make = await charts();
    const files = await make({
      symbols: ["AAPL"],
      chart: "candle",
      range: "1mo",
      currency: "KRW",
      indicators: ["rsi14", "macd"],
    });
    for (const file of ["chart.json", "table.json", "page.html", "download.svg"] as const)
      await expect(files[file] + "\n", file).toMatchFileSnapshot(`${DIR}/macd-402-us-krw-${file}`);
    expect(FinanceChartSpec.safeParse(JSON.parse(files["chart.json"])).success).toBe(true);
  });

  it("the public histories keep their own rows and their 260-row limit (C3)", async () => {
    const svc = new FinanceService(worker, async () => ({ url: "http://127.0.0.1:9", port: 9 }), {
      now: () => SATURDAY,
    });
    const out: Record<string, unknown> = {};
    for (const [tool, input] of [
      ["us_history", { symbol: "AAPL", range: "2y" }],
      ["us_history", { symbol: "AAPL", range: "1y" }],
      ["fx_usdkrw", { range: "1y" }],
      ["kr_history", { code: "005930", days: 260 }],
    ] as const) {
      const r = await svc.run(
        FINANCE_TOOLS.find((t) => t.name === tool)!,
        input,
      );
      if (!r.ok) throw new Error(r.code);
      const data = r.output as { rows: { date: string }[]; truncated?: boolean };
      out[`${tool} ${JSON.stringify(input)}`] = {
        keys: Object.keys(data),
        rows: data.rows.length,
        truncated: data.truncated ?? null,
        first: data.rows[0],
        last: data.rows.at(-1),
        sha256: crypto.createHash("sha256").update(JSON.stringify(r.output)).digest("hex"),
      };
    }
    await expect(JSON.stringify(out, null, 1) + "\n").toMatchFileSnapshot(`${DIR}/before-402-histories.json`);
  });
});
