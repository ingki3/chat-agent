import { describe, expect, it } from "vitest";
import {
  ARTIFACT_CHART_READY_MESSAGE,
  ChartSpec,
  chartIndicators,
  chartShapeOk,
  exactNumber,
  FinanceChartSpec,
  TableData,
  type FinanceMeta,
} from "@agentlee/shared";
import { FINANCE_CHART_TOOL, FINANCE_TOOLS } from "@agentlee/mcp-tools/finance";
import type { MessagePart } from "@agentlee/shared";
import { RAW_JOB_LIMITS } from "../src/web/service.js";
import { finalize } from "../src/finance/records.js";
import { financeEvidence, financeNote } from "../src/finance/checker.js";
import { run as runWorker, RAW_LIMITS } from "../../../packages/mcp-tools/web/worker.mjs";
import {
  buildFinanceArtifacts,
  fetchDataset,
  fxOn,
  indicatorsTold,
  rangeStart,
  type BuiltArtifacts,
  type ChartInput,
  type FinanceDataset,
} from "../src/finance/chart.js";
import { deviation } from "../src/finance/providers.js";
import { FinanceService, splitJobs } from "../src/finance/service.js";
import { fakeBars, fixtureFinanceWorker } from "../src/runtime/fake-finance.js";
import {
  CHART_READY_BRIDGE,
  CHART_READY_HASH,
  ESCAPE_BRIDGE,
  ESCAPE_BRIDGE_HASH,
  chartPage,
  chartSvg,
  escapeHtml,
  serveVersion,
  tableHtml,
  zoomWindows,
} from "../src/artifacts/serve.js";
import { encodeBody } from "../src/artifacts/store.js";

/**
 * Finance table and chart artifacts (#31): one data set → the table and the chart. Completion criterion: the chart's
 * end points are the table's values ("차트 끝점 값 = 표 값").
 */

const SATURDAY = Date.parse("2026-11-14T10:00:00+09:00");
const service = (now = SATURDAY) =>
  new FinanceService(
    fixtureFinanceWorker(() => now),
    async () => ({ url: "http://127.0.0.1:9", port: 9 }),
    {
      now: () => now,
    },
  );
const run = (svc: FinanceService) => async (tool: string, input: Record<string, unknown>) =>
  svc.run(
    FINANCE_TOOLS.find((t) => t.name === tool)!,
    input,
  );

async function dataset(input: ChartInput, now = SATURDAY): Promise<FinanceDataset> {
  const r = await fetchDataset(input, run(service(now)), () => true, now);
  if (!r.ok) throw new Error(r.code);
  return r.data;
}

/** How far two values of four decimals are apart, in whole 0.0001 (0.01 = 100): no rounding of the difference itself. */
const tenThousandths = (a: number, b: number) => Math.abs(Math.round(a * 10_000) - Math.round(b * 10_000));

/** The table cell of a column for a symbol's last row. */
function lastCell(t: TableData, symbol: string, column: string) {
  const col = t.columns.indexOf(column);
  const sym = t.columns.indexOf("종목");
  const rows = t.rows.filter((r) => r[sym] === symbol);
  expect(col, column).toBeGreaterThanOrEqual(0);
  return rows.at(-1)![col];
}
/** Every non-null value a chart draws for a symbol, by series set, with the label it is drawn at. */
function chartPoints(spec: ChartSpec) {
  const sets = [
    { label: spec.seriesLabel ?? "", series: spec.series },
    ...(spec.views ?? []).map((v) => ({ label: v.label, series: v.series })),
  ];
  return sets.map((s) => ({
    label: s.label,
    series: s.series.map((x) => {
      let i = x.values.length - 1;
      while (i >= 0 && x.values[i] === null) i--;
      return { name: x.name, last: x.values[i], at: spec.labels[i], ohlc: x.ohlc?.[i] };
    }),
  }));
}
const COLUMN: Record<string, Record<string, string>> = {
  compare: { "원화 기준": "수익률 원화 기준(%)", "달러 기준": "수익률 달러 기준(%)", "": "수익률(%)" },
  line: { "원화 기준": "종가(KRW)", "달러 기준": "종가(USD)", "": "종가" },
};
function checkEndPoints(b: BuiltArtifacts, kind: "compare" | "line") {
  const t = b.table.data;
  let checked = 0;
  for (const set of chartPoints(b.chart.spec))
    for (const s of set.series) {
      const col = COLUMN[kind]![set.label]!;
      expect(s.last, `${set.label} ${s.name}`).toBe(lastCell(t, s.name, col));
      // …and it is drawn at that row's date.
      expect(s.at).toBe(lastCell(t, s.name, "날짜"));
      checked++;
    }
  return checked;
}

describe("one data set → table and chart (#31)", () => {
  it('"AAPL, 005930 6개월 비교": every chart end point is a table value, in both bases', async () => {
    const ds = await dataset({ symbols: ["AAPL", "005930"], chart: "compare", range: "6mo" });
    const b = buildFinanceArtifacts(ds);
    expect(TableData.safeParse(b.table.data).success).toBe(true);
    expect(ChartSpec.safeParse(b.chart.spec).success && chartShapeOk(b.chart.spec)).toBe(true);
    expect(b.chart.spec.seriesLabel).toBe("원화 기준");
    expect(b.chart.spec.views?.map((v) => v.label)).toEqual(["달러 기준"]);
    expect(checkEndPoints(b, "compare")).toBe(4);
    // Every value, not just the last: the chart is the table's column.
    const t = b.table.data;
    const [di, si, ki] = ["날짜", "종목", "수익률 원화 기준(%)"].map((c) => t.columns.indexOf(c)) as [
      number,
      number,
      number,
    ];
    for (const s of b.chart.spec.series)
      s.values.forEach((v, i) => {
        const row = t.rows.find((r) => r[si] === s.name && r[di] === b.chart.spec.labels[i]);
        expect(v).toBe(row ? row[ki] : null);
      });
  });

  it("price lines and a single-currency chart: end points = the 종가 / converted 종가 columns", async () => {
    const mixed = buildFinanceArtifacts(await dataset({ symbols: ["AAPL", "005930"], chart: "line" }));
    expect(checkEndPoints(mixed, "line")).toBe(4);
    const one = buildFinanceArtifacts(
      await dataset({ symbols: ["AAPL", "NVDA"], chart: "line", range: "3mo" }),
    );
    expect(one.chart.spec.views).toBeUndefined(); // one currency: no exchange rate, no basis switch
    expect(one.table.data.columns).not.toContain("USD/KRW");
    expect(checkEndPoints(one, "line")).toBe(2);
  });

  it("candle: OHLC per day from the table, close = 종가", async () => {
    const b = buildFinanceArtifacts(await dataset({ symbols: ["005930"], chart: "candle", range: "1mo" }));
    expect(b.chart.spec.type).toBe("candle");
    const [p] = chartPoints(b.chart.spec)[0]!.series;
    expect(p!.ohlc).toEqual(["시가", "고가", "저가", "종가"].map((c) => lastCell(b.table.data, "005930", c)));
    expect(p!.last).toBe(lastCell(b.table.data, "005930", "종가"));
    // Candles need one symbol.
    expect(
      (
        await fetchDataset(
          { symbols: ["005930", "AAPL"], chart: "candle" },
          run(service()),
          () => true,
          SATURDAY,
        )
      ).ok,
    ).toBe(false);
  });

  it("every row names its source and as-of; converted values name the rate's as-of too", async () => {
    const b = buildFinanceArtifacts(await dataset({ symbols: ["AAPL", "005930"] }));
    const t = b.table.data;
    const col = (c: string) => t.columns.indexOf(c);
    for (const r of t.rows) {
      expect(r[col("출처")]).toMatch(/^(Yahoo Finance|네이버 증권)$/);
      expect(r[col("기준 시각")]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} (ET|KST) 종가$/);
      // #324 (C4): the rate's own date and, in brackets, when that close was in Korea.
      expect(r[col("환율 출처·기준 시각")]).toMatch(
        /^Yahoo Finance · \d{4}-\d{2}-\d{2} 종가 \(\d{2}-\d{2} \d{2}:\d{2} KST\)$/,
      );
    }
    // Friday's close on Saturday (#30 rule), the last row of each.
    expect(lastCell(t, "AAPL", "기준 시각")).toBe("2026-11-13 16:00 ET 종가");
    expect(lastCell(t, "005930", "기준 시각")).toBe("2026-11-13 15:30 KST 종가");
    expect(b.chart.spec.sources).toEqual([
      expect.stringMatching(/^AAPL: Yahoo Finance · 2026-05-1\d ~ 2026-11-13 16:00 ET 종가$/),
      expect.stringMatching(/^005930: 네이버 증권 · 2026-05-1\d ~ 2026-11-13 15:30 KST 종가$/),
    ]);
    expect(b.chart.spec.notes?.[0]).toMatch(
      /^환율: Yahoo Finance USD\/KRW 일별 환율 .* \(2026-11-13 종가 \(11-14 07:00 KST\)\)$/,
    );
    // A finished day's rate names its own date — the date the conversion used, never after the row's (#324).
    for (const r of t.rows) {
      const rate = r[col("환율 출처·기준 시각")];
      if (typeof rate === "string" && rate.includes(" 종가 ("))
        expect(rate.slice(16, 26) <= String(r[col("날짜")])).toBe(true);
    }
  });

  it("#324 review round 1 (C4): the last daily rate while its market is open is labelled 장중 in KST — its Korean date may be after the row's; the conversion still uses the row's date or before", async () => {
    // Tuesday 2026-12-15 10:00 KST = Monday 20:00 in New York: the FX market is open; the latest bar is Monday's.
    const now = Date.parse("2026-12-15T10:00:00+09:00");
    const ds = await dataset({ symbols: ["AAPL", "005930"], range: "1mo" }, now);
    if (ds.kind === "financials" || !ds.fx) throw new Error("no fx");
    const t = buildFinanceArtifacts(ds).table.data;
    const col = (c: string) => t.columns.indexOf(c);
    const last = ds.fx.at(-1)!;
    expect(last.date).toBe("2026-12-14");
    expect(last.meta).toMatchObject({ kind: "intraday", market: "FX" });
    expect(last.meta.label).toMatch(/^Yahoo Finance · 2026-12-15 \d{2}:\d{2} KST 장중 \(지연\)$/);
    const row = t.rows.find((r) => r[col("날짜")] === "2026-12-14" && r[col("종목")] === "005930")!;
    expect(row[col("환율 출처·기준 시각")]).toBe(last.meta.label);
    expect(row[col("USD/KRW")]).toBe(last.close);
    // Every row's rate is the latest daily rate on or before its date (`fxOn`), whatever its label shows.
    for (const r of t.rows) {
      const used = fxOn(ds.fx, String(r[col("날짜")]));
      expect(r[col("USD/KRW")]).toBe(used?.close ?? null);
      if (used) expect(used.date <= String(r[col("날짜")])).toBe(true);
    }
    // Review round 6: the memo calls the rows daily rates, not closes — the latest one here is 장중, with its label.
    const when = last.meta.label.slice("Yahoo Finance · ".length);
    expect(buildFinanceArtifacts(ds).chart.spec.notes?.[0]).toBe(
      `환율: Yahoo Finance USD/KRW 일별 환율 — 각 날짜의 값을 그날(현지 날짜) 이하의 가장 최근 환율로 환산. 최근 환율 ${last.close} (${when})`,
    );
    expect(when).toMatch(/^2026-12-15 \d{2}:\d{2} KST 장중 \(지연\)$/);
  });

  it("#324 (C4): dates, rates, converted closes and returns are what they were before the rate's labels moved to KST", async () => {
    const t = buildFinanceArtifacts(await dataset({ symbols: ["AAPL", "005930"] })).table.data;
    // Every column but the source and as-of ones, as the code before #324 (8edcef0) made them: the snapshot file was
    // written from that code and is never regenerated for this change.
    const asOf = ["환율 출처·기준 시각", "출처", "기준 시각"];
    const columns = t.columns.filter((c) => !asOf.includes(c));
    const rows = t.rows.map((r) => columns.map((c) => r[t.columns.indexOf(c)]));
    expect(rows.length).toBeGreaterThan(200);
    await expect(JSON.stringify({ columns, rows }, null, 1) + "\n").toMatchFileSnapshot(
      "__snapshots__/finance-chart/compare-6mo-numbers.json",
    );
  });

  it("a converted value uses the latest daily rate on or before its date, never one after", async () => {
    const ds = await dataset({ symbols: ["AAPL", "005930"], range: "1mo" });
    if (ds.kind === "financials" || !ds.fx) throw new Error("no fx");
    const b = buildFinanceArtifacts(ds);
    const t = b.table.data;
    const c = (n: string) => t.columns.indexOf(n);
    for (const r of t.rows) {
      const fx = fxOn(ds.fx, String(r[c("날짜")]));
      expect(r[c("USD/KRW")]).toBe(fx?.close ?? null);
      if (r[c("통화")] === "USD" && fx)
        expect(r[c("종가(KRW)")]).toBe(Math.round((r[c("종가")] as number) * fx.close));
      if (r[c("통화")] === "KRW" && fx)
        expect(r[c("종가(USD)")]).toBe(Number(((r[c("종가")] as number) / fx.close).toFixed(2)));
    }
    expect(fxOn(ds.fx, "1999-01-01")).toBeUndefined();
  });

  it("the model's summary: stamped first/last closes and returns that match the table", async () => {
    const b = buildFinanceArtifacts(await dataset({ symbols: ["AAPL", "005930"] }));
    const items = (b.summary as { items: Record<string, { value: number; asOf: string } & FinanceMeta>[] })
      .items;
    expect(items).toHaveLength(2);
    const aapl = items[0]!;
    expect(aapl.lastClose!.value).toBe(lastCell(b.table.data, "AAPL", "종가"));
    expect(aapl.returnPercentKrw!.value).toBe(lastCell(b.table.data, "AAPL", "수익률 원화 기준(%)"));
    expect(aapl.lastClose).toMatchObject({ source: "Yahoo Finance", asOf: "2026-11-13T16:00:00-05:00" });
  });

  it("financials: US only, bars per fiscal period with the 값 column", async () => {
    expect(
      (await fetchDataset({ symbols: ["005930"], chart: "financials" }, run(service()), () => true, SATURDAY))
        .ok,
    ).toBe(false);
    const ds: FinanceDataset = {
      kind: "financials",
      metric: "revenue",
      period: "annual",
      symbols: [
        {
          symbol: "AAPL",
          currency: "USD",
          rows: ["2024-09-28", "2025-09-27"].map((p, i) => ({
            period: p,
            value: 100 + i,
            meta: {
              source: "Yahoo Finance",
              asOf: `${p}T00:00:00-04:00`,
              timeZone: "America/New_York",
              delayed: false,
              kind: "reported",
              label: `Yahoo Finance · ${p} 보고치`,
            },
          })),
        },
      ],
    };
    const b = buildFinanceArtifacts(ds);
    expect(b.chart.spec.type).toBe("bar");
    expect(b.chart.spec.series[0]!.values.at(-1)).toBe(lastCell(b.table.data, "AAPL", "값"));
  });

  it("permissions per part: a US symbol needs us-stock-skill, mixing needs kr-stock-skill for the rate", async () => {
    const only = (skill: string) => (s: string) => s === skill;
    const r1 = await fetchDataset({ symbols: ["AAPL"] }, run(service()), only("kr-stock-skill"), SATURDAY);
    expect(r1).toEqual({ ok: false, code: "finance_not_allowed" });
    const r2 = await fetchDataset({ symbols: ["AAPL"] }, run(service()), only("us-stock-skill"), SATURDAY);
    expect(r2.ok).toBe(true);
    const r3 = await fetchDataset(
      { symbols: ["AAPL"], currency: "KRW" },
      run(service()),
      only("us-stock-skill"),
      SATURDAY,
    );
    expect(r3).toEqual({ ok: false, code: "finance_not_allowed" });
  });

  it("range starts by Seoul's calendar; synthetic data is the same whenever it is asked", () => {
    expect(rangeStart("6mo", SATURDAY)).toBe("2026-05-14");
    expect(rangeStart("1mo", Date.parse("2026-03-31T12:00:00+09:00"))).toBe("2026-02-28");
    const a = fakeBars("AAPL", SATURDAY);
    const b = fakeBars("AAPL", Date.parse("2026-11-20T10:00:00+09:00"));
    expect(b.slice(0, a.length)).toEqual(a);
    expect(a.at(-1)!.date).toBe("2026-11-13");
  });
});

// ---- drawing: views, zoom, candles, tooltips, escaping ----------------------------------------------------

const HOSTILE = `<script>alert(1)</script>"'><img src=x onerror=alert(1)>`;

describe("chart page (#31)", () => {
  it("a basis switch and zoom made of radio buttons and CSS — no script; the first set over all is shown first", async () => {
    const b = buildFinanceArtifacts(await dataset({ symbols: ["AAPL", "005930"] }));
    const html = chartPage(b.chart.title, b.chart.spec);
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain('<input type="radio" name="cv" id="cv0" checked>');
    expect(html).toContain('<input type="radio" name="cz" id="cz0" checked>');
    expect(html).toMatch(/<label for="cv1">달러 기준<\/label>/);
    expect(zoomWindows(b.chart.spec).map((z) => z.label)).toEqual(["전체", "3개월", "1개월"]);
    expect(html.match(/<div class="cv /g)).toHaveLength(6);
    expect(html).toContain("#cv0:checked~#cz0:checked~.views .v0.z0{display:block}");
    // Tooltips: one hover band per date naming every series' value.
    expect(html).toMatch(
      /<rect class="hit"[^>]*><title>2026-11-13\nAAPL: [\d,.-]+ %\n005930: [\d,.-]+ %<\/title>/,
    );
    // Sources and the rate under the chart.
    expect(html).toContain('<ul class="src" aria-label="출처·기준 시각"><li>AAPL: Yahoo Finance');
    // The served page: no script but the chart-ready message (#306) and the Escape bridge in the app's frame — each
    // allowed by its hash, nothing else; the ready script sends one fixed message only.
    const served = serveVersion("chart", b.chart.title, JSON.stringify(b.chart.spec), {
      escapeBridge: true,
    })!;
    expect(served.body.match(/<script>/g)).toHaveLength(2);
    expect(served.body.endsWith(CHART_READY_BRIDGE + ESCAPE_BRIDGE)).toBe(true);
    expect(served.csp).toHaveLength(1);
    expect(served.csp[0]).toContain(CHART_READY_HASH);
    expect(served.csp[0]).toContain(ESCAPE_BRIDGE_HASH);
    expect(CHART_READY_BRIDGE).toBe(
      `<script>if(window.parent!==window)window.parent.postMessage({type:"${ARTIFACT_CHART_READY_MESSAGE}"},"*")</script>`,
    );
    // Not in a download, nor in a table's page.
    expect(serveVersion("chart", "t", JSON.stringify(b.chart.spec))!.body).not.toContain("<script");
    expect(
      serveVersion("table", "t", JSON.stringify(b.table.data), { escapeBridge: true })!.body,
    ).not.toContain(ARTIFACT_CHART_READY_MESSAGE);
    // The download SVG carries the sources too.
    expect(chartSvg(b.chart.spec)).toMatch(/<text[^>]*>출처 AAPL: Yahoo Finance/);
  });

  it("candles: wicks and bodies, rising red and falling blue", async () => {
    const b = buildFinanceArtifacts(await dataset({ symbols: ["005930"], chart: "candle", range: "1mo" }));
    const svg = chartSvg(b.chart.spec);
    const n = b.chart.spec.labels.length;
    expect(svg.match(/class="candle"/g)).toHaveLength(n);
    expect(svg.match(/class="wick"/g)).toHaveLength(n);
    expect(svg).toMatch(/fill="#d9443a"/);
  });

  it("every text of a chart is escaped: title, labels, series, views, sources, notes, units", () => {
    const spec: ChartSpec = {
      type: "line",
      title: HOSTILE,
      xLabel: HOSTILE,
      yLabel: HOSTILE,
      unit: "<u>",
      labels: [HOSTILE, "b"],
      series: [{ name: HOSTILE, values: [1, 2] }],
      seriesLabel: HOSTILE.slice(0, 40),
      views: [{ label: HOSTILE.slice(0, 40), unit: "<i>", series: [{ name: HOSTILE, values: [3, 4] }] }],
      sources: [HOSTILE],
      notes: [HOSTILE],
    };
    expect(encodeBody("chart", { chart: spec }).content).toBeTruthy();
    for (const out of [
      chartPage("t", spec),
      chartSvg(spec),
      serveVersion("chart", HOSTILE, JSON.stringify(spec))!.body,
    ])
      expect(out).not.toMatch(/<script|<img|<u>|<i>|onerror=alert\(1\)>/);
    expect(chartPage("t", spec)).toContain(escapeHtml(HOSTILE.slice(0, 16)));
    const t = tableHtml({ columns: [HOSTILE], rows: [[HOSTILE]] });
    expect(t).not.toMatch(/<script|<img/);
  });

  it("the store refuses a chart whose views or candles do not fit its labels", () => {
    const bad = (chart: unknown) => () => encodeBody("chart", { chart });
    const base = { type: "line", labels: ["a", "b"], series: [{ name: "s", values: [1, 2] }] };
    expect(bad({ ...base, views: [{ label: "v", series: [{ name: "s", values: [1] }] }] })).toThrow();
    expect(bad({ ...base, type: "candle" })).toThrow(); // no OHLC
    expect(bad({ ...base, series: [{ name: "s", values: [1, 2], ohlc: [[1, 2, 0, 1], null] }] })).toThrow();
    expect(
      encodeBody("chart", {
        chart: {
          ...base,
          type: "candle",
          series: [{ name: "s", values: [1, 2], ohlc: [[1, 2, 0, 1], null] }],
        },
      }).content,
    ).toContain("ohlc");
  });
});

// ---- review #111: the worker's job contract, the checker reads finance_chart's numbers ---------------------

describe("every supported range fits the real worker's job contract (review #111)", () => {
  it("each job the finance tools send passes worker.mjs's own input check, for every range and market", async () => {
    const jobs: number[] = [];
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const svc = new FinanceService(
      async (job, proxy) => {
        jobs.push(job.steps.length);
        // The real worker, against a closed port: a job it refuses is `web_bad_input` before any connection.
        const real = (await runWorker(job, { proxy: "http://127.0.0.1:9" })) as {
          ok: boolean;
          code?: string;
        };
        expect(real.code, JSON.stringify(job.steps.map((s) => s.url))).not.toBe("web_bad_input");
        return fixture(job, proxy);
      },
      async () => ({ url: "http://127.0.0.1:9", port: 9 }),
      { now: () => SATURDAY },
    );
    for (const range of ["1mo", "3mo", "6mo", "1y"] as const) {
      const r = await fetchDataset({ symbols: ["AAPL", "005930"], range }, run(svc), () => true, SATURDAY);
      expect(r.ok, range).toBe(true);
    }
    expect(Math.max(...jobs)).toBeLessThanOrEqual(RAW_JOB_LIMITS.maxSteps);
    expect(RAW_JOB_LIMITS.maxSteps).toBe(RAW_LIMITS.maxSteps);
    expect(RAW_JOB_LIMITS.maxBytes).toBe(RAW_LIMITS.maxBytes);
    // 1y of KRX is 5 pages of 60: two jobs, joined in order.
    expect(
      splitJobs(Array.from({ length: 5 }, (_, i) => ({ url: `https://x/${i}` })))!.map((j) => j.length),
    ).toEqual([4, 1]);
    // Session steps share one job's cookie jar: such a plan is never split.
    expect(
      splitJobs([
        { url: "https://x", mode: "cookie" },
        ...Array.from({ length: 4 }, () => ({ url: "https://y" })),
      ]),
    ).toBe(undefined);
    const ds = await dataset({ symbols: ["005930"], range: "1y" });
    if (ds.kind === "financials") throw new Error("kind");
    expect(ds.symbols[0]!.rows.length).toBeGreaterThan(200);
  });

  it("the synthetic worker refuses what the real one refuses", async () => {
    const w = fixtureFinanceWorker(() => SATURDAY);
    const step = { url: "https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=1mo&interval=1d" };
    expect(
      await w({ op: "raw", steps: Array.from({ length: 5 }, () => step) }, { url: "x", port: 9 }),
    ).toEqual({
      ok: false,
      code: "web_bad_input",
    });
    expect(await w({ op: "raw", steps: [] }, { url: "x", port: 9 })).toEqual({
      ok: false,
      code: "web_bad_input",
    });
  });
});

describe("the finance note checks finance_chart's own numbers (review #111)", () => {
  async function chartParts(text: string) {
    const b = buildFinanceArtifacts(await dataset({ symbols: ["AAPL", "005930"] }));
    const out = finalize(FINANCE_CHART_TOOL.name, b.summary);
    const item = (out as unknown as { items: Record<string, { value: number }>[] }).items[0]!;
    const parts: MessagePart[] = [
      {
        type: "tool_call",
        id: "c1",
        name: "mcp__agentlee__finance_chart",
        input: { symbols: ["AAPL", "005930"] },
      },
      { type: "tool_result", callId: "c1", output: out },
      {
        type: "text",
        text: text
          .replace("{close}", String(item.lastClose!.value))
          .replace("{ret}", String(item.returnPercent!.value)),
      },
    ];
    return parts;
  }
  const missing = (parts: MessagePart[]) => financeNote(parts, undefined)?.missing;

  it("a close or a return with its own source and date passes; the wrong source or date is flagged", async () => {
    expect(financeEvidence(await chartParts("x")).values.length).toBeGreaterThan(10);
    expect(
      missing(await chartParts("AAPL 종가는 {close}달러예요 (Yahoo Finance · 2026-11-13 16:00 ET 종가).")),
    ).toEqual([]);
    expect(
      missing(await chartParts("AAPL 종가는 {close}달러예요 (네이버 증권 · 2026-11-13 15:30 KST 종가).")),
    ).not.toEqual([]);
    expect(
      missing(await chartParts("AAPL 종가는 {close}달러예요 (Yahoo Finance · 2026-11-12 16:00 ET 종가).")),
    ).not.toEqual([]);
    expect(
      missing(await chartParts("AAPL 수익률은 {ret}%예요 (Yahoo Finance · 2026-11-13 16:00 ET 종가).")),
    ).toEqual([]);
    expect(
      missing(await chartParts("AAPL 수익률은 {ret}%예요 (네이버 증권 · 2026-11-13 15:30 KST 종가).")),
    ).not.toEqual([]);
    expect(
      missing(await chartParts("AAPL 수익률은 {ret}%예요 (Yahoo Finance · 2026-11-10 16:00 ET 종가).")),
    ).not.toEqual([]);
  });

  it("a financial value with its own date passes; another date or source is flagged", () => {
    const meta = (p: string) => ({
      source: "Yahoo Finance",
      asOf: `${p}T00:00:00-04:00`,
      timeZone: "America/New_York",
      delayed: false,
      kind: "reported" as const,
      label: `Yahoo Finance · ${p} 보고치`,
    });
    const b = buildFinanceArtifacts({
      kind: "financials",
      metric: "revenue",
      period: "annual",
      symbols: [
        {
          symbol: "AAPL",
          currency: "USD",
          rows: [
            { period: "2024-09-28", value: 391035, meta: meta("2024-09-28") },
            { period: "2025-09-27", value: 416161, meta: meta("2025-09-27") },
          ],
        },
      ],
    });
    const out = finalize(FINANCE_CHART_TOOL.name, b.summary);
    const parts = (text: string): MessagePart[] => [
      {
        type: "tool_call",
        id: "c1",
        name: "finance_chart",
        input: { symbols: ["AAPL"], chart: "financials" },
      },
      { type: "tool_result", callId: "c1", output: out },
      { type: "text", text },
    ];
    expect(missing(parts("AAPL 매출은 416,161달러예요 (Yahoo Finance · 2025-09-27 보고치)."))).toEqual([]);
    expect(missing(parts("AAPL 매출은 416,161달러예요 (Yahoo Finance · 2024-09-28 보고치)."))).not.toEqual(
      [],
    );
    expect(missing(parts("AAPL 매출은 416,161달러예요 (네이버 증권 · 2025-09-27 보고치)."))).not.toEqual([]);
  });
});

describe("a candle day without open/high/low (review #111 round 2, P3)", () => {
  it("draws no candle for it, and says so in the tooltip and under the chart", () => {
    const meta = {
      source: "Yahoo Finance",
      asOf: "2026-11-13T16:00:00-05:00",
      timeZone: "America/New_York",
      delayed: false,
      kind: "close" as const,
      label: "Yahoo Finance · 2026-11-13 16:00 ET 종가",
    };
    const b = buildFinanceArtifacts({
      kind: "candle",
      range: "1mo",
      currency: undefined,
      fx: undefined,
      symbols: [
        {
          symbol: "AAPL",
          market: "US",
          currency: "USD",
          rows: [
            { date: "2026-11-12", open: 10, high: 12, low: 9, close: 11, meta },
            { date: "2026-11-13", open: null, high: null, low: null, close: 20, meta },
          ],
        },
      ],
    });
    const svg = chartSvg(b.chart.spec);
    expect(svg.match(/class="candle"/g)).toHaveLength(1);
    expect(svg).toContain("AAPL: 20 USD (시가·고가·저가 없음)");
    expect(b.chart.spec.notes).toContain("시가·고가·저가가 없는 날은 캔들 없이 종가만 있어요(툴팁에 표시).");
    // A complete candle chart has neither.
    const full = buildFinanceArtifacts({
      kind: "candle",
      range: "1mo",
      currency: undefined,
      fx: undefined,
      symbols: [
        {
          symbol: "AAPL",
          market: "US",
          currency: "USD",
          rows: [{ date: "2026-11-12", open: 10, high: 12, low: 9, close: 11, meta }],
        },
      ],
    });
    expect(chartSvg(full.chart.spec)).not.toContain("없음");
    expect(full.chart.spec.notes ?? []).not.toContain(
      "시가·고가·저가가 없는 날은 캔들 없이 종가만 있어요(툴팁에 표시).",
    );
  });
});

// ---- #306: the answer's chart — volumes, exact tooltips, whole sources, as-of marks ------------------------

const closeMeta = (date: string) => ({
  source: "Yahoo Finance",
  asOf: `${date}T16:00:00-05:00`,
  timeZone: "America/New_York",
  delayed: false,
  kind: "close" as const,
  label: `Yahoo Finance · ${date} 16:00 ET 종가`,
});

describe("volumes: the 거래량 column is the candle chart's volume panel (#306)", () => {
  it("NVDA candle 3개월: every volume of the chart is the row's 거래량, in both bases", async () => {
    const b = buildFinanceArtifacts(
      await dataset({ symbols: ["NVDA"], chart: "candle", range: "3mo", currency: "KRW" }),
    );
    const t = b.table.data;
    const spec = b.chart.spec;
    expect(ChartSpec.safeParse(spec).success && chartShapeOk(spec)).toBe(true);
    const [di, vi] = [t.columns.indexOf("날짜"), t.columns.indexOf("거래량")];
    expect(vi).toBe(t.columns.indexOf("종가") + 1);
    for (const set of [spec.series, spec.views![0]!.series]) {
      const s = set[0]!;
      expect(s.volume).toHaveLength(spec.labels.length);
      s.volume!.forEach((v, i) => {
        const row = t.rows.find((r) => r[di] === spec.labels[i])!;
        expect(v, spec.labels[i]).toBe(row[vi]);
      });
    }
    // Shares, not money: the same in 원화 기준 and 달러 기준.
    expect(spec.views![0]!.series[0]!.volume).toEqual(spec.series[0]!.volume);
  });

  it("converted candles: the table has the converted open/high/low of the same computation (review P1)", async () => {
    const b = buildFinanceArtifacts(
      await dataset({ symbols: ["NVDA"], chart: "candle", range: "1mo", currency: "KRW" }),
    );
    const t = b.table.data;
    const spec = b.chart.spec;
    expect(spec.seriesLabel).toBe("원화 기준");
    const col = (c: string) => t.columns.indexOf(c);
    for (const [series, cur] of [
      [spec.series[0]!, "KRW"],
      [spec.views![0]!.series[0]!, "USD"],
    ] as const)
      series.ohlc!.forEach((q, i) => {
        const row = t.rows.find((r) => r[col("날짜")] === spec.labels[i])!;
        const cells = [`시가(${cur})`, `고가(${cur})`, `저가(${cur})`, `종가(${cur})`].map(
          (c) => row[col(c)],
        );
        expect(q, `${cur} ${spec.labels[i]}`).toEqual(cells.some((c) => c === null) ? null : cells);
      });
    // A comparison has no converted OHLC columns (it draws closes and returns only).
    const cmp = buildFinanceArtifacts(await dataset({ symbols: ["AAPL", "005930"], range: "1mo" }));
    expect(cmp.table.data.columns).not.toContain("시가(KRW)");
    expect(cmp.table.data.columns).toContain("거래량");
  });

  it("0 and a missing volume are different: 0 is a cell and no bar, missing is empty; none at all → no panel", () => {
    const rows = [
      {
        date: "2026-11-11",
        open: 10,
        high: 12,
        low: 9,
        close: 11,
        volume: 1_500_000,
        meta: closeMeta("2026-11-11"),
      },
      {
        date: "2026-11-12",
        open: 11,
        high: 12,
        low: 10,
        close: 10,
        volume: 0,
        meta: closeMeta("2026-11-12"),
      },
      {
        date: "2026-11-13",
        open: 10,
        high: 11,
        low: 9,
        close: 10.5,
        volume: null,
        meta: closeMeta("2026-11-13"),
      },
    ];
    const ds = (r: typeof rows): FinanceDataset => ({
      kind: "candle",
      range: "1mo",
      currency: undefined,
      fx: undefined,
      symbols: [{ symbol: "AAPL", market: "US", currency: "USD", rows: r }],
    });
    const b = buildFinanceArtifacts(ds(rows));
    const vi = b.table.data.columns.indexOf("거래량");
    expect(b.table.data.rows.map((r) => r[vi])).toEqual([1_500_000, 0, null]);
    expect(b.chart.spec.series[0]!.volume).toEqual([1_500_000, 0, null]);
    const svg = chartSvg(b.chart.spec);
    expect(svg.match(/class="vol"/g)).toHaveLength(1); // 0: no bar
    expect(svg).toContain("거래량 1,500,000");
    expect(svg).toContain("거래량 0");
    expect(svg).toContain("거래량 없음");
    expect(svg).toMatch(/class="vol-tick"[^>]*>\d/);
    // No volume at all: no panel, no 거래량 in the tooltips (the table still has the empty column).
    const none = buildFinanceArtifacts(ds(rows.map((r) => ({ ...r, volume: null }))));
    expect(none.chart.spec.series[0]!.volume).toBeUndefined();
    expect(chartSvg(none.chart.spec)).not.toContain("거래량");
    // The store refuses a volume that is not a whole non-negative number, or does not fit the labels.
    const spec = b.chart.spec;
    const bad = (volume: unknown) => () =>
      encodeBody("chart", { chart: { ...spec, series: [{ ...spec.series[0]!, volume }] } });
    expect(bad([1, 2])).toThrow();
    expect(bad([1, -2, 3])).toThrow();
    expect(bad([1, 2.5, 3])).toThrow();
    expect(() =>
      encodeBody("chart", {
        chart: { type: "line", labels: ["a"], series: [{ name: "s", values: [1], volume: [1] }] },
      }),
    ).toThrow(); // volumes are a candle chart's
    expect(encodeBody("chart", { chart: spec }).content).toContain('"volume"');
  });

  it("zoom windows cut the volumes at the same index as the candles", async () => {
    const b = buildFinanceArtifacts(await dataset({ symbols: ["005930"], chart: "candle", range: "6mo" }));
    const spec = b.chart.spec;
    const html = chartPage(b.chart.title, spec);
    const zooms = zoomWindows(spec);
    expect(zooms.map((z) => z.label)).toEqual(["전체", "3개월", "1개월"]);
    for (const [zi, z] of zooms.entries()) {
      const view = html.slice(html.indexOf(`class="cv v0 z${zi}"`)).split('<div class="cv ')[0]!;
      const n = spec.labels.length - z.start;
      const bars = spec.series[0]!.volume!.slice(z.start).filter((v) => v !== null && v > 0).length;
      expect(view.match(/class="candle"/g), z.label).toHaveLength(n);
      expect(view.match(/class="vol"/g), z.label).toHaveLength(bars);
    }
  });
});

describe("tooltips and sources are never cut (#306)", () => {
  it("a tooltip shows the value exactly as the spec has it, not rounded to 4 decimals", () => {
    const spec: ChartSpec = {
      type: "line",
      unit: "USD",
      labels: ["2026-11-12", "2026-11-13"],
      series: [{ name: "X", values: [0.123456789, 1234567.891] }],
    };
    const svg = chartSvg(spec);
    expect(svg).toContain("X: 0.123456789 USD");
    expect(svg).toContain("X: 1,234,567.891 USD");
  });

  it("any finite value the chart schema takes: every digit of String(v) in the tooltip and the table cell (review P1)", () => {
    for (const [v, text] of [
      [1e-13, "1e-13"],
      [-1.25e-10, "-1.25e-10"],
      [2.5e21, "2.5e+21"],
      [0.30000000000000004, "0.30000000000000004"],
      [1234567.891, "1,234,567.891"],
    ] as const) {
      const spec: ChartSpec = {
        type: "bar",
        unit: "USD",
        labels: ["2025-09-27"],
        series: [{ name: "AAPL", values: [v] }],
      };
      expect(ChartSpec.safeParse(spec).success).toBe(true);
      expect(chartSvg(spec)).toContain(`AAPL · 2025-09-27: ${text} USD</title>`);
      // The table page: the same digits (no separators there, as before).
      expect(tableHtml({ columns: ["값"], rows: [[v]] })).toContain(
        `<td class="n">${text.replace(/,/g, "")}</td>`,
      );
    }
  });

  it("a date before the first exchange rate: no converted price, but its volume is still read (review P2)", () => {
    const usd = (date: string) => closeMeta(date);
    const b = buildFinanceArtifacts({
      kind: "candle",
      range: "1mo",
      currency: "KRW",
      fx: [
        {
          date: "2026-11-13",
          close: 1400,
          meta: { ...usd("2026-11-13"), label: "Yahoo Finance · 2026-11-13 17:00 ET 종가" },
        },
      ],
      symbols: [
        {
          symbol: "AAPL",
          market: "US",
          currency: "USD",
          rows: [
            {
              date: "2026-11-12",
              open: 10,
              high: 12,
              low: 9,
              close: 11,
              volume: 123,
              meta: usd("2026-11-12"),
            },
            {
              date: "2026-11-13",
              open: 11,
              high: 12,
              low: 10,
              close: 12,
              volume: 456,
              meta: usd("2026-11-13"),
            },
          ],
        },
      ],
    });
    expect(b.chart.spec.series[0]!.values).toEqual([null, 16800]);
    const svg = chartSvg(b.chart.spec);
    expect(svg.match(/class="vol"/g)).toHaveLength(2);
    expect(svg.match(/class="hit"/g)).toHaveLength(2);
    expect(svg).toContain("2026-11-12\nAAPL: 환산 가격 없음 · 거래량 123</title>");
  });

  it("a long source line wraps under the drawing in full (no 140-character cut)", () => {
    const long = `AAPL: Yahoo Finance · 2026-05-14 ~ 2026-11-13 16:00 ET 종가 ${"가나다라마바사 ".repeat(20)}끝`;
    const spec: ChartSpec = {
      type: "line",
      labels: ["a", "b"],
      series: [{ name: "X", values: [1, 2] }],
      sources: [long],
    };
    const svg = chartSvg(spec);
    const texts = [...svg.matchAll(/<text x="8" [^>]*>([^<]*)<\/text>/g)].map((m) => m[1]!);
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.join(" ").replace(/\s+/g, " ")).toBe(`출처 ${long}`.replace(/\s+/g, " "));
    // The drawing grows with its lines (the viewBox holds them all).
    const h = Number(/viewBox="0 0 760 (\d+)"/.exec(svg)![1]);
    expect(h).toBe(420 + texts.length * 16);
  });

  it("an intraday value names its as-of in the tooltip, as its row's 기준 시각 does; a close does not", () => {
    const live = {
      source: "네이버 증권",
      asOf: "2026-11-13T10:12:00+09:00",
      timeZone: "Asia/Seoul",
      delayed: true,
      kind: "intraday" as const,
      label: "네이버 증권 · 2026-11-13 10:12 KST 장중 (지연)",
    };
    const kr = (date: string) => ({
      ...live,
      asOf: `${date}T15:30:00+09:00`,
      delayed: false,
      kind: "close" as const,
      label: `네이버 증권 · ${date} 15:30 KST 종가`,
    });
    const b = buildFinanceArtifacts({
      kind: "candle",
      range: "1mo",
      currency: undefined,
      fx: undefined,
      symbols: [
        {
          symbol: "005930",
          market: "KR",
          currency: "KRW",
          rows: [
            {
              date: "2026-11-12",
              open: 100,
              high: 110,
              low: 90,
              close: 105,
              volume: 10,
              meta: kr("2026-11-12"),
            },
            { date: "2026-11-13", open: 105, high: 108, low: 101, close: 107, volume: 4, meta: live },
          ],
        },
      ],
    });
    expect(b.chart.spec.series[0]!.asOf).toEqual([null, "2026-11-13 10:12 KST 장중 (지연)"]);
    expect(b.table.data.rows.at(-1)!.at(-1)).toBe("2026-11-13 10:12 KST 장중 (지연)");
    const svg = chartSvg(b.chart.spec);
    expect(svg).toContain("종가 107 KRW · 거래량 4 · 2026-11-13 10:12 KST 장중 (지연)");
    expect(svg).toMatch(/종가 105 KRW · 거래량 10<\/title>/);
    // All closes: no as-of labels in the chart.
    const closes = buildFinanceArtifacts({
      kind: "line",
      range: "1mo",
      currency: undefined,
      fx: undefined,
      symbols: [
        {
          symbol: "005930",
          market: "KR",
          currency: "KRW",
          rows: [
            {
              date: "2026-11-12",
              open: 100,
              high: 110,
              low: 90,
              close: 105,
              volume: 10,
              meta: kr("2026-11-12"),
            },
          ],
        },
      ],
    });
    expect(closes.chart.spec.series[0]!.asOf).toBeUndefined();
  });

  it("a day with a close but no open/high/low is drawn as its close only (a dot, no candle)", () => {
    const b = buildFinanceArtifacts({
      kind: "candle",
      range: "1mo",
      currency: undefined,
      fx: undefined,
      symbols: [
        {
          symbol: "AAPL",
          market: "US",
          currency: "USD",
          rows: [
            { date: "2026-11-12", open: 10, high: 12, low: 9, close: 11, meta: closeMeta("2026-11-12") },
            {
              date: "2026-11-13",
              open: null,
              high: null,
              low: null,
              close: 20,
              meta: closeMeta("2026-11-13"),
            },
          ],
        },
      ],
    });
    const svg = chartSvg(b.chart.spec);
    expect(svg.match(/class="candle"/g)).toHaveLength(1);
    expect(svg.match(/class="close-only"/g)).toHaveLength(1);
  });
});

// ---- #402: indicators of one symbol — RSI(14) under the price, moving averages over it ----------------------

describe("indicators on the price line and the candles (#402)", () => {
  const RSI = { indicators: ["rsi14"] };
  /** Every indicator, in the order of the drawing. */
  const ALL = ["bollinger", "sma20", "sma50", "sma200", "rsi14", "macd"];
  const LABEL: Record<string, string> = {
    bollinger: "볼린저(20, 2σ)",
    sma20: "20일 이동평균",
    sma50: "50일 이동평균",
    sma200: "200일 이동평균",
    rsi14: "RSI(14)",
    macd: "MACD(12, 26, 9)",
  };
  /** The table columns and the summary's names of an indicator: one of each a value. */
  const MACD = ["MACD", "MACD 신호선", "MACD 막대"];
  const BAND = ["볼린저 위", "볼린저 가운데", "볼린저 아래"];
  const columnsOf = (id: string) => ({ macd: MACD, bollinger: BAND })[id] ?? [LABEL[id]!];
  const keysOf = (id: string) =>
    ({
      macd: ["macd", "macdSignal", "macdHistogram"],
      bollinger: ["bollingerUpper", "bollingerMiddle", "bollingerLower"],
    })[id] ?? [id];
  /** The drawing without what a day says when pointed at. */
  const noTips = (svg: string) => svg.replace(/<title>[^<]*<\/title>/g, "");
  const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
  const priceRow = (date: string, close: number) => ({
    date,
    open: close,
    high: close,
    low: close,
    close,
    volume: 1,
    meta: closeMeta(date),
  });
  /** Indicators over fixed closes: the first `before` of them are the history before the first day shown. */
  const lineOf = (
    closes: number[],
    before = 0,
    indicators = ["rsi14"],
    kind: "line" | "candle" = "line",
  ): FinanceDataset => {
    const rows = closes.map((c, i) => priceRow(day(i), c));
    return {
      kind,
      indicators,
      range: "6mo",
      currency: undefined,
      fx: undefined,
      symbols: [
        {
          symbol: "TEST",
          market: "US",
          currency: "USD",
          rows: rows.slice(before),
          earlier: rows.slice(0, before),
        },
      ],
    };
  };
  const column = (b: BuiltArtifacts, name: string) =>
    b.table.data.rows.map((r) => r[b.table.data.columns.indexOf(name)]);
  const rsiOf = (b: BuiltArtifacts) => column(b, "RSI(14)") as (number | null)[];
  const paneOf = (b: BuiltArtifacts) => b.chart.spec.panes![0]!.series[0]!;
  /** The MACD panel's line, signal line and bars, by day. */
  const macdPane = (b: BuiltArtifacts) => {
    const pane = b.chart.spec.panes?.find((p) => p.kind === "macd");
    return pane && b.chart.spec.labels.map((_, i) => pane.series.map((x) => x.values[i]));
  };
  /** Some columns of the table, row by row. */
  const cellsOf = (b: BuiltArtifacts, names: string[]) => {
    const cells = names.map((name) => column(b, name));
    return b.table.data.rows.map((_, i) => cells.map((c) => c[i]));
  };
  const macdCells = (b: BuiltArtifacts) => cellsOf(b, MACD);
  const bandCells = (b: BuiltArtifacts, suffix = "") =>
    cellsOf(
      b,
      BAND.map((name) => name + suffix),
    );
  type Overlay = NonNullable<FinanceChartSpec["overlays"]>[number];
  /** A Bollinger band as it is drawn: upper, middle and lower of each day. */
  const bandOf = (o: Overlay) => o.values.map((v, i) => [o.band!.upper[i], v, o.band!.lower[i]]);
  const bandLine = (b: BuiltArtifacts) => {
    const o = b.chart.spec.overlays?.find((x) => x.band);
    return o && bandOf(o);
  };
  /** What a line or band over the price draws, by the table's column. */
  const overPrice = (o: Overlay) =>
    o.band
      ? [o.band.upper, o.values, o.band.lower].map((values, i) => ({ name: BAND[i]!, values }))
      : [{ name: o.name, values: o.values }];
  /** Every URL a call asks, in order. */
  async function asked(input: ChartInput, now = SATURDAY) {
    const urls: string[] = [];
    const fixture = fixtureFinanceWorker(() => now);
    const svc = new FinanceService(
      async (job, proxy) => {
        urls.push(...job.steps.map((s) => s.url));
        return fixture(job, proxy);
      },
      async () => ({ url: "http://127.0.0.1:9", port: 9 }),
      { now: () => now },
    );
    const r = await fetchDataset(input, run(svc), () => true, now);
    return { r, urls };
  }

  it("C2: 30 closes against a table worked out by hand (Wilder: the mean of 14 changes, then 13/14 of it and the new one)", () => {
    // Changes: +2, −1 seven times (mean gain 1, mean loss 0.5: 100 − 100/3 = 66.67), then the ones below.
    const closes = [
      100, 102, 101, 103, 102, 104, 103, 105, 104, 106, 105, 107, 106, 108, 107, 107, 108, 109, 107, 107, 107,
      110, 109, 108, 107, 109, 109, 105, 106, 107,
    ];
    const expected = [
      ...Array<null>(14).fill(null),
      66.67,
      66.67, // no change: both means shrink alike
      68.41, // +1: gain (13/14·13 + 1)/14, loss (6.5/14·13)/14
      70.1,
      62.87, // −2
      62.87,
      62.87,
      68.88, // +3
      65.1,
      61.46,
      57.98,
      62.55,
      62.55,
      49.94, // −4
      52.52,
      55.01,
    ];
    const b = buildFinanceArtifacts(lineOf(closes, 0, ALL));
    expect(rsiOf(b)).toEqual(expected);
    // 20-day sums 2101, 2108, 2116, … over 20.
    expect(column(b, LABEL.sma20!)).toEqual([
      ...Array<null>(19).fill(null),
      105.05,
      105.4,
      105.8,
      106.2,
      106.45,
      106.7,
      106.95,
      107.25,
      107.25,
      107.35,
      107.4,
    ]);
    expect(column(b, LABEL.sma50!)).toEqual(Array(30).fill(null));
    // MACD in exact fractions, from the first close on: EMA 12 is 100, then 2/13 of the new close and 11/13 of it
    // (100.3077 on day 2), EMA 26 with 2/27 (100.1481); the signal 1/5 of their difference and 4/5 of itself. The bars
    // are the difference before rounding: 0.2030 and 0.0661 on day 3, but 0.1368.
    const macd = [
      [0, 0, 0],
      [0.1595, 0.0319, 0.1276],
      [0.203, 0.0661, 0.1368],
      [0.3942, 0.1317, 0.2625],
      [0.4598, 0.1973, 0.2624],
      [0.6654, 0.291, 0.3745],
      [0.7392, 0.3806, 0.3586],
      [0.9482, 0.4941, 0.454],
      [1.0213, 0.5996, 0.4217],
      [1.2265, 0.7249, 0.5015],
      [1.2935, 0.8386, 0.4548],
      [1.4908, 0.9691, 0.5217],
      [1.5486, 1.085, 0.4636],
      [1.7358, 1.2151, 0.5207],
      [1.7829, 1.3287, 0.4542],
      [1.7995, 1.4229, 0.3767],
      [1.8718, 1.5126, 0.3591],
      [1.9868, 1.6075, 0.3794],
      [1.8948, 1.6649, 0.2299],
      [1.8011, 1.6922, 0.1089],
      [1.7071, 1.6952, 0.012],
      [1.8534, 1.7268, 0.1266],
      [1.8671, 1.7549, 0.1122],
      [1.7768, 1.7593, 0.0175],
      [1.606, 1.7286, -0.1226],
      [1.6135, 1.7056, -0.0921],
      [1.6009, 1.6846, -0.0837],
      [1.2537, 1.5985, -0.3447],
      [1.0472, 1.4882, -0.441],
      [0.9532, 1.3812, -0.428],
    ];
    expect(macdCells(b)).toEqual(macd);
    expect(macdPane(b)).toEqual(macd);
    // Bollinger in whole numbers: sum S and sum of squares Q of the 20 closes give S/20 ± √(20Q − S²)/10 — the mean
    // square is over 20, not 19. The first: S 2101, Q 220835, √2499 = 49.98999.
    const band = [
      ...Array<null[]>(19).fill([null, null, null]),
      [110.049, 105.05, 100.051],
      [109.89, 105.4, 100.91],
      [110.4303, 105.8, 101.1697],
      [110.4708, 106.2, 101.9292],
      [110.5231, 106.45, 102.3769],
      [110.227, 106.7, 103.173],
      [110.3837, 106.95, 103.5163],
      [110.2749, 107.25, 104.2251],
      [110.2749, 107.25, 104.2251],
      [110.0537, 107.35, 104.6463],
      [110.0382, 107.4, 104.7618],
    ];
    expect(bandCells(b)).toEqual(band);
    expect(bandLine(b)).toEqual(band);
  });

  it("C2, C15: 19, 20 and 21 days of closes, those before the first day counted: no band, one day of it (dots), a band", () => {
    const closes = [...Array(21)].map((_, i) => 100 + ((i * 3) % 7));
    const missing = "볼린저(20, 2σ)를 계산할 이력이 모자라요.";
    const drawn = (n: number, before = 0) => {
      const b = buildFinanceArtifacts(lineOf(closes.slice(0, n), before, ["bollinger"]));
      const svg = chartSvg(b.chart.spec);
      const values = bandCells(b).filter((day) => day.every((v) => typeof v === "number")).length;
      expect(bandCells(b).filter((day) => day.every((v) => v === null))).toHaveLength(n - before - values);
      expect(bandLine(b) ?? Array(n - before).fill([null, null, null])).toEqual(bandCells(b));
      return {
        values,
        overlays: b.chart.spec.overlays?.length ?? 0,
        dots: svg.match(/<circle class="dot (overlay|band-edge)"/g)?.length ?? 0,
        notes: b.chart.spec.notes!,
      };
    };
    const how = expect.stringMatching(
      /^볼린저\(20, 2σ\): 서버가 일봉 종가로 계산\(20일 단순 평균 ± 2 × 모표준편차, 소수점 아래 4자리\) — 계산에 쓴 이력 2026-01-01부터\.$/,
    ) as string;
    const blank = `${missing} 앞쪽 19거래일은 빈칸이에요.`; // one line for the three values
    expect(drawn(19)).toEqual({ values: 0, overlays: 0, dots: 0, notes: [missing] });
    expect(drawn(20)).toEqual({ values: 1, overlays: 1, dots: 3, notes: [how, blank] });
    expect(drawn(21)).toEqual({ values: 2, overlays: 1, dots: 0, notes: [how, blank] });
    expect(drawn(19, 12)).toEqual({ values: 0, overlays: 0, dots: 0, notes: [missing] });
    expect(drawn(21, 19)).toEqual({ values: 2, overlays: 1, dots: 0, notes: [how] });
  });

  it("C2, C15: a close so large that its square is no number: the band has its values, the middle those of the 20-day average, and no history is called short", () => {
    const usual = [...Array(24)].map((_, i) => 100 + ((i * 3) % 7));
    for (const big of [1e155, 1e200, 1.7e308, Number.MAX_VALUE]) {
      const b = buildFinanceArtifacts(lineOf([...usual, big], 0, ["bollinger", "sma20"]));
      expect(column(b, "볼린저 가운데")).toEqual(column(b, "20일 이동평균"));
      expect(bandLine(b)).toEqual(bandCells(b));
      // One of 20 closes is `big`, the others next to nothing: mean big/20, deviation big × √19/20.
      const [upper, middle, lower] = bandCells(b).at(-1) as [number, number, number];
      expect(middle / big).toBeCloseTo(1 / 20, 12);
      expect(upper / big).toBeCloseTo((1 + 2 * Math.sqrt(19)) / 20, 12);
      expect(lower / big).toBeCloseTo((1 - 2 * Math.sqrt(19)) / 20, 12);
      const short = b.chart.spec.notes!.filter((n) => n.includes("모자라요"));
      expect(short).toEqual(
        ["볼린저(20, 2σ)를", "20일 이동평균을"].map(
          (x) => `${x} 계산할 이력이 모자라요. 앞쪽 19거래일은 빈칸이에요.`,
        ),
      );
      // The days before it are what they were without it.
      const without = buildFinanceArtifacts(lineOf(usual, 0, ["bollinger"]));
      expect(bandCells(b).slice(0, -1)).toEqual(bandCells(without));
    }
  });

  it("C10, C19: a line drawn in one basis only — every close before the first exchange rate — is told to the model", () => {
    const closes = [...Array(30)].map((_, i) => 100 + ((i * 3) % 7));
    const ds = lineOf(closes, 0, ["bollinger", "sma20", "macd"]) as FinanceDataset & { kind: "line" };
    const late = day(closes.length);
    const spec = buildFinanceArtifacts({
      ...ds,
      currency: "KRW",
      fx: [{ date: late, close: 1400, meta: closeMeta(late) }],
    }).chart.spec;
    expect([spec.overlays, spec.views![0]!.overlays?.length]).toEqual([undefined, 2]);
    expect(indicatorsTold("line", spec)).toBe(
      "moving averages and Bollinger bands (20, 2σ) over the price, MACD(12, 26, 9) under it",
    );
  });

  it("C1, C4: the deviation of usual closes is, to the last bit, the root of the mean square; equal closes are 0 apart, whatever their size", () => {
    const plain = (xs: number[]) => {
      const from = xs.map((x) => x - xs[0]!);
      const mean = from.reduce((a, b) => a + b, 0) / xs.length;
      return Math.sqrt(from.map((x) => (x - mean) ** 2).reduce((a, b) => a + b, 0) / xs.length);
    };
    let seed = 402;
    const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (const price of [0.0123, 1, 97.31, 206_000, 3_456_789, 1e9])
      for (let k = 0; k < 200; k++) {
        const closes = [...Array(20)].map(() => Number((price * (0.8 + 0.4 * next())).toFixed(4)));
        expect(deviation([1, ...closes], 20)).toBe(plain(closes));
      }
    for (const same of [0, 0.1, 111, 1e155, 1.7e308, Number.MAX_VALUE])
      expect(deviation(Array<number>(20).fill(same), 20)).toBe(0);
    expect(deviation(Array<number>(19).fill(1), 20)).toBeNull();
  });

  it("C2, C15: 29 and 30 days of closes, those before the first day counted: no MACD, then every day of it", () => {
    const closes = [...Array(30)].map((_, i) => 100 + ((i * 3) % 7));
    const missing = "MACD(12, 26, 9)를 계산할 이력이 모자라요.";
    for (const before of [0, 12]) {
      const short = buildFinanceArtifacts(lineOf(closes.slice(1), before, ["macd"]));
      expect(short.chart.spec.panes).toBeUndefined();
      expect(short.chart.spec.notes).toEqual([missing]); // one line for the three values
      expect(macdCells(short)).toEqual(Array(29 - before).fill([null, null, null]));
      const b = buildFinanceArtifacts(lineOf(closes, before, ["macd"]));
      expect(
        macdPane(b)!
          .flat()
          .every((v) => typeof v === "number"),
      ).toBe(true);
      expect(macdPane(b)).toEqual(macdCells(b));
      expect(b.chart.spec.notes).toEqual([
        "MACD(12, 26, 9): 서버가 일봉 종가로 계산(EMA는 첫 종가부터, 소수점 아래 4자리) — 계산에 쓴 이력 2026-01-01부터.",
      ]);
    }
  });

  /** An independent reference: each mean written out as a weighted sum (13/14 per day), not updated day by day. */
  const reference = (closes: number[], at: number): number | null => {
    if (at < 14) return null;
    const mean = (sign: 1 | -1) => {
      const change = (i: number) => Math.max(sign * (closes[i]! - closes[i - 1]!), 0);
      let sum = 0;
      for (let i = 1; i <= 14; i++) sum += (change(i) / 14) * (13 / 14) ** (at - 14);
      for (let i = 15; i <= at; i++) sum += (change(i) / 14) * (13 / 14) ** (at - i);
      return sum;
    };
    const [up, down] = [mean(1), mean(-1)];
    return down === 0 ? 100 : Number(((100 * up) / (up + down)).toFixed(2));
  };

  it("C2: 250 closes (rising, falling, flat, mixed) equal an independent reference, with 200 of them before the first day", () => {
    const closes: number[] = [];
    for (let i = 0; i < 250; i++) {
      const last = closes.at(-1) ?? 50;
      const step =
        i < 60 ? 0.37 : i < 120 ? -0.29 : i < 150 ? 0 : Math.sin(i * 1.7) * 1.3 + (i % 7 === 0 ? -0.9 : 0.2);
      closes.push(Number((last + step).toFixed(4)));
    }
    const all = closes.map((_, i) => reference(closes, i));
    expect(rsiOf(buildFinanceArtifacts(lineOf(closes)))).toEqual(all);
    expect(rsiOf(buildFinanceArtifacts(lineOf(closes, 200)))).toEqual(all.slice(200));
    expect(new Set(all).size).toBeGreaterThan(60);
    // The moving averages, against whole ten-thousandths summed and divided apart: every cell to four decimals.
    const units = closes.map((c) => BigInt(Math.round(c * 10_000)));
    const mean = (at: number, n: number) => {
      if (at < n - 1) return null;
      const sum = units.slice(at - n + 1, at + 1).reduce((a, b) => a + b, 0n);
      return Number((2n * sum + BigInt(n)) / (2n * BigInt(n))) / 10_000; // half up
    };
    const whole = buildFinanceArtifacts(lineOf(closes, 0, ALL));
    const shown = buildFinanceArtifacts(lineOf(closes, 200, ALL));
    for (const n of [20, 50, 200]) {
      const means = closes.map((_, i) => mean(i, n));
      expect(column(whole, LABEL[`sma${n}`]!), `${n}`).toEqual(means);
      expect(column(shown, LABEL[`sma${n}`]!), `${n} shown`).toEqual(means.slice(200));
    }
    expect(rsiOf(shown)).toEqual(all.slice(200)); // asked with the averages: the same RSI
    // MACD, against each mean written out as a weighted sum of all the closes, not updated day by day.
    const ema = (xs: number[], n: number, at: number) => {
      const keep = 1 - 2 / (n + 1);
      let sum = xs[0]! * keep ** at;
      for (let i = 1; i <= at; i++) sum += (1 - keep) * keep ** (at - i) * xs[i]!;
      return sum;
    };
    const line = closes.map((_, i) => ema(closes, 12, i) - ema(closes, 26, i));
    const macd = line.map((v, i) => {
      const signal = ema(line, 9, i);
      return [v, signal, v - signal].map((x) => Number(x.toFixed(4)));
    });
    expect(macdCells(whole)).toEqual(macd);
    expect(macdPane(whole)).toEqual(macd);
    expect(macdCells(shown)).toEqual(macd.slice(200));
    expect(macdPane(shown)).toEqual(macd.slice(200));
    expect(new Set(macd.map(String)).size).toBeGreaterThan(200);
    // Bollinger, from the whole ten-thousandths too: S/20 ± √(20Q − S²)/10, exact up to the square root.
    const band = closes.map((_, i) => {
      const middle = mean(i, 20);
      if (middle === null) return [null, null, null];
      const days = units.slice(i - 19, i + 1);
      const sum = days.reduce((a, b) => a + b, 0n);
      const square = days.reduce((a, b) => a + b * b, 0n);
      const width = Math.sqrt(Number(20n * square - sum * sum)) / 10;
      const at = (side: 1 | -1) =>
        width ? Number(((Number(sum) / 20 + side * width) / 10_000).toFixed(4)) : middle;
      return [at(1), middle, at(-1)];
    });
    expect(bandCells(whole)).toEqual(band);
    expect(bandLine(whole)).toEqual(band);
    expect(bandCells(shown)).toEqual(band.slice(200));
    expect(bandLine(shown)).toEqual(band.slice(200));
    expect(new Set(band.map(String)).size).toBeGreaterThan(200);
  });

  it("C2: a mean exactly between two of four decimals is the product's own rounding (toFixed), as us_technicals'", () => {
    // 199 × 100.00 and one 100.01: 100.00005 — by hand 100.0001, by `round` 100.
    const b = buildFinanceArtifacts(lineOf([...Array<number>(199).fill(100), 100.01], 0, ["sma200"]));
    expect(column(b, LABEL.sma200!).at(-1)).toBe(100);
  });

  // Two ranges a test: one with all of them came near its time limit on a loaded machine.
  it.each(
    (["AAPL", "005930"] as const).flatMap((symbol) =>
      (
        [
          ["1mo", "3mo"],
          ["3mo", "6mo"],
          ["6mo", "1y"],
        ] as const
      ).map((ranges) => [symbol, ranges] as const),
    ),
  )(
    "C1, C3, C8, C19: every indicator, %s over %j, line and candles: the RSI chart's requests, values from the first day, drawn = the table",
    async (symbol, ranges) => {
      let compared = 0;
      const seen = new Map<string, number>();
      for (const range of ranges)
        for (const chart of ["line", "candle"] as const) {
          const what = `${symbol} ${range} ${chart}`;
          const rsi = await asked({ symbols: [symbol], range, ...RSI });
          const { r, urls } = await asked({ symbols: [symbol], range, chart, indicators: ALL });
          if (!r.ok || !rsi.r.ok) throw new Error("no data");
          expect(urls, what).toEqual(rsi.urls);
          const b = buildFinanceArtifacts(r.data);
          const spec = b.chart.spec;
          expect(rsiOf(b), what).toEqual(rsiOf(buildFinanceArtifacts(rsi.r.data)));
          expect(spec.panes!.map((p) => [p.kind, p.label])).toEqual([
            ["rsi", "RSI(14)"],
            ["macd", "MACD(12, 26, 9)"],
          ]);
          expect(spec.overlays!.map((o) => [o.name, o.style, !!o.band])).toEqual([
            ["볼린저(20, 2σ)", "solid", true],
            ["20일 이동평균", "solid", false],
            ["50일 이동평균", "dash", false],
            ["200일 이동평균", "dot", false],
          ]);
          const dates = column(b, "날짜");
          const macd = spec.panes![1]!.series.map((x, i) => ({ name: MACD[i]!, values: x.values }));
          for (const o of [...spec.overlays!.flatMap(overPrice), ...macd]) {
            expect(o.values.every((v) => typeof v === "number")).toBe(true);
            const cells = column(b, o.name);
            expect(spec.labels.map((d) => cells[dates.indexOf(d)])).toEqual(o.values);
            // The same day's value from range to range, on this named synthetic data: 0.01 at most.
            spec.labels.forEach((d, i) => {
              const before = seen.get(`${o.name} ${d}`);
              if (before !== undefined) {
                compared++;
                expect(tenThousandths(before, o.values[i]!), `${what} ${o.name} ${d}`).toBeLessThanOrEqual(
                  100,
                );
              }
              seen.set(`${o.name} ${d}`, o.values[i]!);
            });
          }
          expect(JSON.parse(encodeBody("chart", { chart: spec }, FinanceChartSpec).content)).toEqual(spec);
        }
      expect(compared).toBeGreaterThan(500);
    },
  );

  it("C19: every combination of the six, line and candles, in any order: one chart with what was asked and nothing else", () => {
    const closes = [...Array(230)].map((_, i) => 100 + ((i * 7) % 13));
    const styles: Record<string, string> = {};
    for (const kind of ["line", "candle"] as const) {
      const plain = buildFinanceArtifacts(lineOf(closes, 200, [], kind));
      const every = buildFinanceArtifacts(lineOf(closes, 200, ALL, kind));
      for (let bits = 1; bits < 64; bits++) {
        const ids = ALL.filter((_, i) => bits & (1 << i));
        const b = buildFinanceArtifacts(lineOf(closes, 200, ids, kind));
        const what = `${kind} ${ids.join()}`;
        expect(
          buildFinanceArtifacts(lineOf(closes, 200, [...ids].reverse().concat(ids[0]!), kind)),
          what,
        ).toEqual(b);
        const { columns } = b.table.data;
        const at = plain.table.data.columns.indexOf("출처");
        expect(columns, what).toEqual(plain.table.data.columns.toSpliced(at, 0, ...ids.flatMap(columnsOf)));
        // Each value is the same whatever else is asked with it.
        for (const name of ids.flatMap(columnsOf)) expect(column(b, name), what).toEqual(column(every, name));
        const averages = ids.filter((x) => x.startsWith("sma"));
        const band = ids.includes("bollinger");
        const over = [...(band ? ["bollinger"] : []), ...averages]; // the band under the averages
        const under = ids.filter((x) => !over.includes(x)); // RSI, then MACD
        const spec = b.chart.spec;
        expect(spec.overlays?.map((o) => o.name) ?? [], what).toEqual(over.map((x) => LABEL[x]));
        expect(spec.panes?.map((p) => p.label) ?? [], what).toEqual(under.map((x) => LABEL[x]));
        const names = [
          ...(band ? ["볼린저"] : []),
          ...(averages.length ? ["이동평균"] : []),
          ...under.map((x) => (x === "macd" ? "MACD" : "RSI")),
        ];
        expect(b.chart.title).toBe(`TEST 6개월 ${[kind === "line" ? "가격" : "캔들", ...names].join("·")}`);
        const how = [
          ...(band ? ["볼린저: 20일 단순 평균 ± 2 × 모표준편차, 소수점 아래 4자리"] : []),
          ...(averages.length ? ["이동평균: 단순 평균, 소수점 아래 4자리"] : []),
          ...(ids.includes("rsi14") ? ["RSI: 와일더 방식, 소수점 아래 2자리"] : []),
          ...(ids.includes("macd") ? ["MACD: EMA는 첫 종가부터, 소수점 아래 4자리"] : []),
        ];
        expect(spec.notes, what).toEqual([
          `${ids.map((x) => LABEL[x]).join("·")}: 서버가 일봉 종가로 계산(${how.length > 1 ? how.join("; ") : how[0]!.replace(/^[^:]*: /, "")}) — 계산에 쓴 이력 2026-01-01부터.`,
        ]);
        const item = (b.summary as { items: Record<string, unknown>[] }).items[0]!;
        const before = (plain.summary as { items: Record<string, unknown>[] }).items[0]!;
        expect(Object.keys(item)).toEqual([...Object.keys(before), ...ids.flatMap(keysOf)]);
        const svg = chartSvg(spec);
        expect(svg.match(/<polyline class="line overlay"/g) ?? []).toHaveLength(over.length);
        expect(svg.match(/<polyline class="line band-edge"/g) ?? []).toHaveLength(band ? 2 : 0);
        expect(svg.match(/<polygon class="band"/g) ?? []).toHaveLength(band ? 1 : 0);
        const price = svg.replace(/<g class="pane">.*<\/g>/s, "");
        expect(price.match(/class="key"/g) ?? []).toHaveLength(over.length); // the legend
        expect(svg.match(/<g class="pane">/g) ?? []).toHaveLength(under.length);
        expect(svg.match(/class="line rsi"/g) ?? []).toHaveLength(ids.includes("rsi14") ? 1 : 0);
        expect(svg.match(/class="line macd"/g) ?? []).toHaveLength(ids.includes("macd") ? 2 : 0);
        // One look for one average, whatever is drawn with it — in the legend too.
        averages.forEach((x, i) => {
          const look = (el: string) =>
            /stroke="[^"]*"/.exec(el)![0] + (/stroke-dasharray="[^"]*"/.exec(el)?.[0] ?? "");
          const line = look(svg.match(/<polyline class="line overlay"[^>]*>/g)![i + (band ? 1 : 0)]!);
          expect(look(svg.match(/<line class="key"[^>]*>/g)![i]!)).toBe(line);
          expect((styles[x] ??= line), what).toBe(line);
        });
        // The height grows by the panels only.
        expect(/viewBox="0 0 760 (\d+)"/.exec(chartPage("t", { ...spec, sources: [], notes: [] }))![1]).toBe(
          String(420 + 140 * under.length),
        );
      }
    }
    expect(new Set(Object.values(styles)).size).toBe(3);
  });

  it("C4: all the values of a day are in one box, over the price and over the panel alike — the price axis holds every line", () => {
    const closes = [...Array(230)].map((_, i) => 1000 - i); // the 200-day mean far above the last closes
    const b = buildFinanceArtifacts(lineOf(closes, 200, ALL, "candle"));
    const svg = chartSvg(b.chart.spec);
    const last = b.chart.spec.labels.at(-1)!;
    const title =
      `${last}\nTEST: 시가 771 · 고가 771 · 저가 771 · 종가 771 USD · 거래량 1\n` +
      "볼린저(20, 2σ): 위 792.0326 · 가운데 780.5 · 아래 768.9674 USD\n20일 이동평균: 780.5 USD\n50일 이동평균: 795.5 USD\n200일 이동평균: 870.5 USD\nTEST RSI(14): 0\n" +
      "MACD(12, 26, 9): 선 -7 · 신호선 -7 · 막대 0 USD</title>";
    expect(svg.split(title)).toHaveLength(4);
    for (const pane of svg.match(/<g class="pane">[^]*?<\/g>/g)!) expect(pane).toContain(title);
    const ys = [...svg.matchAll(/<polyline class="line (?:overlay|band-edge)" points="([^"]*)"/g)].flatMap(
      (m) => m[1]!.split(" ").map((p) => Number(p.split(",")[1])),
    );
    const volumeTop = Number(/class="vol-sep"[^>]* y1="([\d.]+)"/.exec(svg)![1]);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(40);
    expect(Math.max(...ys)).toBeLessThan(volumeTop);
  });

  it("C8, C15: the volume panel is taller only when an indicator is drawn, not when one was only asked for", () => {
    const top = (indicators: string[], n: number) => {
      const closes = [...Array(n)].map((_, i) => 100 + ((i * 3) % 7));
      const svg = chartSvg(buildFinanceArtifacts(lineOf(closes, 0, indicators, "candle")).chart.spec);
      return Number(/class="vol-sep"[^>]* y1="([\d.]+)"/.exec(svg)![1]);
    };
    const plain = top([], 30);
    expect(top(["sma200"], 30)).toBe(plain);
    for (const drawn of [["sma20"], ["rsi14"], ["macd"], ["bollinger"], ["sma20", "sma200"]])
      expect(top(drawn, 30)).toBeLessThan(plain);
  });

  it("C2, C15: 199, 200 and 201 closes: no 200-day line, one dot, a line", () => {
    const drawn = (n: number) => {
      const closes = [...Array(n)].map((_, i) => 100 + ((i * 3) % 7));
      const b = buildFinanceArtifacts(lineOf(closes, 0, ["sma200"]));
      const svg = chartSvg(b.chart.spec);
      return {
        lines: b.chart.spec.overlays?.length ?? 0,
        points: /class="line overlay" points="([^"]*)"/.exec(svg)?.[1]!.split(" ").length ?? 0,
        dots: svg.match(/<circle class="dot overlay"/g)?.length ?? 0,
        notes: b.chart.spec.notes!.at(-1),
      };
    };
    const missing = "200일 이동평균을 계산할 이력이 모자라요.";
    expect(drawn(199)).toEqual({ lines: 0, points: 0, dots: 0, notes: missing });
    const blank = `${missing} 앞쪽 199거래일은 빈칸이에요.`;
    expect(drawn(200)).toEqual({ lines: 1, points: 1, dots: 1, notes: blank });
    expect(drawn(201)).toEqual({ lines: 1, points: 2, dots: 0, notes: blank });
  });

  it("C1, C2, C6: in another basis a line or a band is converted at that day's rate — table cells — and follows the zoom, its words too", async () => {
    for (const [symbol, currency, own] of [
      ["AAPL", "KRW", "USD"],
      ["005930", "USD", "KRW"],
    ] as const) {
      const b = buildFinanceArtifacts(
        await dataset({ symbols: [symbol], chart: "candle", currency, indicators: ALL }),
      );
      const spec = b.chart.spec;
      const view = spec.views![0]!;
      const dates = column(b, "날짜");
      const at = (col: string) => spec.labels.map((d) => column(b, col)[dates.indexOf(d)]);
      // The band's three values and the 20-day average: each its own column and, next to it, the converted one.
      const four = [...BAND, "20일 이동평균"];
      expect(b.table.data.columns.filter((c) => four.some((name) => c.startsWith(name)))).toEqual(
        four.flatMap((name) => [name, `${name}(${currency})`]),
      );
      for (const [set, suffix] of [
        [spec, `(${currency})`],
        [view, ""],
      ] as const)
        for (const [i, name] of four.entries())
          expect(set.overlays!.slice(0, 2).flatMap(overPrice)[i]!.values, name).toEqual(at(name + suffix));
      // One rounding for the two that are the same line: the middle and the 20-day average, in both bases.
      for (const suffix of ["", `(${currency})`])
        expect(column(b, `볼린저 가운데${suffix}`)).toEqual(column(b, `20일 이동평균${suffix}`));
      for (const name of four)
        column(b, `${name}(${currency})`).forEach((v, i) => {
          const [mean, rate] = [column(b, name)[i] as number, column(b, "USD/KRW")[i] as number | null];
          const want =
            rate === null ? null : own === "USD" ? Math.round(mean * rate) : Number((mean / rate).toFixed(2));
          expect(v, `${name} ${String(dates[i])}`).toBe(want);
        });
      const html = chartPage(b.chart.title, spec);
      const part = (si: number, zi: number) =>
        html.slice(html.indexOf(`class="cv v${si} z${zi}"`)).split('<div class="cv ')[0]!;
      for (const [zi, z] of zoomWindows(spec).entries())
        for (const [si, set] of [spec, view].entries()) {
          const drawn = (cls: string) =>
            [...part(si, zi).matchAll(new RegExp(`class="${cls}" points="([^"]*)"`, "g"))].map(
              (m) => m[1]!.split(" ").length,
            );
          const days = set.overlays![0]!.values.slice(z.start).filter((v) => v !== null).length;
          expect(drawn("line overlay")).toHaveLength(4);
          expect(drawn("line overlay")[0]).toBe(days);
          expect(drawn("line band-edge")).toEqual([days, days]);
          expect(drawn("band")).toEqual([2 * days]);
          // Every day of the window says the band's cells of that very day, in the basis shown.
          const said = part(si, zi).split('<g class="pane')[0]!; // over the price
          const tips = [...said.matchAll(/<title>([^<]*)<\/title>/g)].map((m) => m[1]!.split("\n"));
          expect(tips).toHaveLength(spec.labels.length - z.start);
          const [unit, suffix] = si ? [own, ""] : [currency, `(${currency})`];
          tips.forEach(([day, ...lines], i) => {
            expect(day).toBe(spec.labels[z.start + i]);
            const [up, mid, low] = bandCells(b, suffix)[dates.indexOf(day!)]!;
            const [u, m, l] = [up, mid, low].map((v) => exactNumber((v ?? 0) as number));
            expect(lines.filter((x) => x.startsWith("볼린저"))).toEqual(
              mid === null ? [] : [`볼린저(20, 2σ): 위 ${u} · 가운데 ${m} · 아래 ${l} ${unit}`],
            );
          });
        }
    }
  });

  /** What the page of a chart says of its indicator buttons. */
  const buttonsOf = (html: string) => ({
    inputs: [
      ...html.matchAll(
        /<input type="checkbox" id="(ci\d+)" aria-label="([^"]*)" autocomplete="off" checked>/g,
      ),
    ].map((m) => [m[1], m[2]]),
    labels: [...html.matchAll(/<label for="(ci\d+)">([^<]*)<\/label>/g)].map((m) => [m[1], m[2]]),
  });

  it("C22, C23, C19: a button per drawn indicator, all on, in every combination; none for one that is not drawn", () => {
    const closes = [...Array(230)].map((_, i) => 100 + ((i * 7) % 13));
    for (let bits = 0; bits < 64; bits++) {
      const ids = ALL.filter((_, i) => bits & (1 << i));
      const { spec } = buildFinanceArtifacts(lineOf(closes, 200, ids, bits % 2 ? "candle" : "line")).chart;
      const want = ids.map((x, i) => [`ci${i}`, LABEL[x]!]);
      const html = chartPage("t", spec);
      expect(buttonsOf(html), ids.join()).toEqual({ inputs: want, labels: want });
      expect(html.match(/type="checkbox"/g) ?? []).toHaveLength(ids.length);
      expect(html).not.toMatch(/<script/i);
    }
    // One month, one basis: no other switch — a button still, and no radio the keyboard would stop at.
    const month = chartPage("t", buildFinanceArtifacts(lineOf(closes.slice(0, 220), 200, ALL)).chart.spec);
    expect(buttonsOf(month).inputs).toHaveLength(6);
    expect(month).not.toContain('role="radiogroup"');
    expect(month.match(/<input type="radio"[^>]*>/g)).toEqual([
      '<input type="radio" name="cv" id="cv0" checked hidden>',
      '<input type="radio" name="cz" id="cz0" checked hidden>',
    ]);
    // C15: a line without enough history is not drawn and has no button.
    const short = chartPage("t", buildFinanceArtifacts(lineOf(closes.slice(0, 60), 0, ALL)).chart.spec);
    expect(buttonsOf(short).inputs.map((x) => x[1])).toEqual([
      "볼린저(20, 2σ)",
      "20일 이동평균",
      "50일 이동평균",
      "RSI(14)",
      "MACD(12, 26, 9)",
    ]);
    // Without indicators nothing of it is there.
    const plain = chartPage("t", buildFinanceArtifacts(lineOf(closes, 200, [])).chart.spec);
    expect(plain).not.toMatch(/checkbox|\.ind|hidden|class="i\d/);
  });

  it("C22: each button has the rules of the other switches — on, keyboard focus — and hides its own drawing only", () => {
    const closes = [...Array(260)].map((_, i) => 100 + ((i * 7) % 13));
    const html = chartPage("t", buildFinanceArtifacts(lineOf(closes, 200, ALL, "candle")).chart.spec);
    const rule = (s: string) => /<style>(.*?)<\/style>/.exec(html)![1]!.split(s).length - 1;
    for (const i of [0, 1, 2, 3, 4, 5]) {
      const label = `.controls label[for=ci${i}]`;
      expect(rule(`#ci${i}:not(:checked)~.views .i${i}{display:none}`)).toBe(1);
      expect(rule(`#ci${i}:checked~${label}{background:#2f6fb0;`)).toBe(1);
      expect(rule(`#ci${i}:checked~${label}::before{visibility:visible}`)).toBe(1);
      expect(rule(`#ci${i}:focus-visible~${label}{outline:2px solid #d9822b;`)).toBe(1);
    }
    // The inputs come before the switches and the drawings (`~` selects what follows).
    expect(html.lastIndexOf("<input")).toBeLessThan(html.indexOf('<div class="controls">'));
    // A line's group is the line and its legend; a panel's the whole panel.
    const view = html.split('<div class="cv ')[1]!;
    for (const [i, name] of ["20일 이동평균", "50일 이동평균", "200일 이동평균"].entries())
      expect(view).toMatch(
        new RegExp(
          `<g class="i${i + 1}"><polyline class="line overlay"[^>]*/><line class="key"[^>]*/><text[^>]*>${name}</text></g>`,
        ),
      );
    // The band's group: its area, both edges, its middle line and its legend — the 20-day average is not in it, so each
    // of the two lines at the same place follows its own button.
    expect(view).toMatch(
      /<g class="i0"><polygon class="band"[^>]*\/>(<polyline class="line band-edge"[^>]*\/>){2}<polyline class="line overlay"[^>]*\/><rect class="key"[^>]*\/><text[^>]*>볼린저\(20, 2σ\)<\/text><\/g><g class="i1">/,
    );
    expect(view).toMatch(/<g class="pane i4"><text[^>]*>RSI\(14\)<\/text>/);
    expect(view).toMatch(/<g class="pane i5"><text[^>]*>MACD\(12, 26, 9\) · USD<\/text>/);
    expect(view.match(/class="(pane )?i\d"/g)).toHaveLength(6);
  });

  it("C22: the lines are matched by name — a basis without one of them still hides the right ones; names are escaped", () => {
    const line = (name: string, style: "solid" | "dash" | "dot") => ({ name, style, values: [1, 2] });
    const [a, b, c] = [line(`<b>"20"`, "solid"), line("50일", "dash"), line("200일", "dot")];
    const series = [{ name: "TEST", values: [1, 2] }];
    const spec: FinanceChartSpec = {
      type: "line",
      labels: ["a", "b"],
      series,
      overlays: [b],
      views: [{ label: "달러 기준", series, overlays: [a, b, c] }],
    };
    expect(chartIndicators(spec)).toEqual(["50일", `<b>"20"`, "200일"]);
    const html = chartPage("t", spec);
    expect(buttonsOf(html).inputs).toEqual([
      ["ci0", "50일"],
      ["ci1", "&lt;b&gt;&quot;20&quot;"],
      ["ci2", "200일"],
    ]);
    expect(html).not.toContain("<b>");
    const marks = (view: string) =>
      [...view.matchAll(/<g class="(i\d)">.*?font-size="12">([^<]*)<\/text><\/g>/g)].map((m) => [m[1], m[2]]);
    const [, won, dollar] = html.split('<div class="cv ');
    expect(marks(won!)).toEqual([["i0", "50일"]]);
    expect(marks(dollar!)).toEqual([
      ["i1", "&lt;b&gt;&quot;20&quot;"],
      ["i0", "50일"],
      ["i2", "200일"],
    ]);
    // The download has the lines, no groups to hide.
    expect(chartSvg(spec)).not.toMatch(/<g|<input/);
  });

  it("C2, C3: four ranges, Korean and US: the requests, a value from the first day shown, the rest of the chart unchanged", async () => {
    const byDate: Record<string, Map<string, number>> = { AAPL: new Map(), "005930": new Map() };
    const longer = { "1mo": "1y", "3mo": "2y", "6mo": "2y", "1y": "2y" };
    const pages = { "1mo": 4, "3mo": 5, "6mo": 6, "1y": 8 };
    let compared = 0;
    for (const symbol of ["AAPL", "005930"])
      for (const range of ["1mo", "3mo", "6mo", "1y"] as const) {
        const plain = await asked({ symbols: [symbol], range });
        const { r, urls } = await asked({ symbols: [symbol], range, ...RSI });
        if (!r.ok || !plain.r.ok) throw new Error("no data");
        // The requests: the plain one and a longer one (US), more price pages and the one trade check (Korean).
        if (symbol === "AAPL") {
          expect(plain.urls).toHaveLength(1);
          expect(urls).toEqual([
            plain.urls[0],
            plain.urls[0]!.replace(/range=\w+/, `range=${longer[range]}`),
          ]);
        } else {
          expect(urls.filter((u) => u.includes("/price?pageSize=60&"))).toHaveLength(pages[range]);
          expect(urls.filter((u) => u.endsWith("/basic"))).toHaveLength(1);
          expect(urls).toHaveLength(pages[range] + 1);
        }
        const [before, after] = [buildFinanceArtifacts(plain.r.data), buildFinanceArtifacts(r.data)];
        // 200 rows before the first day, and a value on every day shown.
        if (r.data.kind === "financials") throw new Error("kind");
        const earlier = r.data.symbols[0]!.earlier!;
        expect(earlier, `${symbol} ${range}`).toHaveLength(200);
        expect(earlier.at(-1)!.date < r.data.symbols[0]!.rows[0]!.date).toBe(true);
        expect(rsiOf(after).every((v) => typeof v === "number")).toBe(true);
        // Every point of the panel is the table's cell of that day.
        const dates = column(after, "날짜");
        expect(after.chart.spec.labels.map((d) => rsiOf(after)[dates.indexOf(d)])).toEqual(
          paneOf(after).values,
        );
        // The days, the prices and the returns are the chart's without RSI.
        const at = after.table.data.columns.indexOf("RSI(14)");
        expect(after.table.data.columns[at + 1]).toBe("출처");
        const without = (row: unknown[]) => row.filter((_, i) => i !== at);
        expect(without(after.table.data.columns)).toEqual(before.table.data.columns);
        expect(after.table.data.rows.map(without)).toEqual(before.table.data.rows);
        const { panes, notes, title, ...rest } = after.chart.spec;
        const { title: plainTitle, ...plainRest } = before.chart.spec;
        expect(rest).toEqual(plainRest);
        expect([title, plainTitle]).toEqual([
          expect.stringMatching(/ 가격·RSI$/),
          expect.stringMatching(/ 가격$/),
        ]);
        expect(panes).toHaveLength(1);
        expect(notes).toEqual([
          `RSI(14): 서버가 일봉 종가로 계산(와일더 방식, 소수점 아래 2자리) — 계산에 쓴 이력 ${earlier[0]!.date}부터.`,
        ]);
        // The same day's value from range to range, on this named synthetic data (Q8): 0.01 at most.
        dates.forEach((d, i) => {
          const seen = byDate[symbol]!.get(String(d));
          const v = rsiOf(after)[i]!;
          if (seen !== undefined) {
            compared++;
            expect(tenThousandths(seen, v), `${symbol} ${range} ${String(d)}`).toBeLessThanOrEqual(100);
          }
          byDate[symbol]!.set(String(d), v);
        });
      }
    expect(compared).toBeGreaterThan(300);
  });

  it("C2: the last value is us_technicals' own (0.01 at most), stamped as computed", async () => {
    const b = buildFinanceArtifacts(await dataset({ symbols: ["AAPL"], range: "1y", indicators: ALL }));
    const t = await run(service())("us_technicals", { symbol: "AAPL" });
    if (!t.ok) throw new Error(t.code);
    const item = (b.summary as { items: Record<string, { value: number }>[] }).items[0]!;
    const theirs = t.output as unknown as Record<string, { value: number }>;
    // That tool has no Bollinger band: its 20-day average is the middle, and the other two are stamped as it is.
    expect(Object.keys(theirs).filter((k) => /bollinger/i.test(k))).toEqual([]);
    expect(item.bollingerMiddle).toEqual(item.sma20);
    keysOf("bollinger").forEach((key, i) => {
      expect({ ...item[key]!, value: 0 }).toEqual({ ...theirs.sma20!, value: 0 });
      expect(item[key]!.value).toBe(lastCell(b.table.data, "AAPL", BAND[i]!));
    });
    for (const id of ALL.filter((x) => x !== "bollinger"))
      for (const [i, key] of keysOf(id).entries()) {
        const own = theirs[key]!;
        const mine = item[key]!;
        expect(tenThousandths(mine.value, own.value), key).toBeLessThanOrEqual(100);
        // The chart's MACD says its currency; `us_technicals` never did, and stays as it was.
        expect({ ...mine, value: 0 }).toEqual({
          ...own,
          ...(id === "macd" ? { unit: "USD" } : {}),
          value: 0,
        });
        expect(mine).toMatchObject({ source: "Yahoo Finance (Agent Lee 계산)", kind: "computed" });
        expect(mine.value).toBe(lastCell(b.table.data, "AAPL", columnsOf(id)[i]!));
      }
  });

  /** US answers made up here: the shown rows (oldest first), then the longer ones. */
  const usRun =
    (shown: Record<string, unknown>[], longer: Record<string, unknown>[], more: object = {}) =>
    async (tool: string, input: Record<string, unknown>) => {
      expect(tool).toBe("us_history");
      const second = input.range !== "1mo";
      return {
        ok: true as const,
        output: {
          symbol: "TEST",
          currency: "USD",
          rows: [...(second ? longer : shown)].reverse(),
          ...(second ? more : {}),
        } as never,
      };
    };
  const out = (date: string, close: number | null, meta: object = {}) => {
    const m: Record<string, unknown> = { ...closeMeta(date) };
    delete m.label;
    return { date, open: close, high: close, low: close, close, volume: 1, ...m, ...meta };
  };
  const NOW = Date.parse("2026-11-14T10:00:00+09:00");
  const back = (n: number) =>
    new Date(Date.parse("2026-11-13T00:00:00Z") - n * 86_400_000).toISOString().slice(0, 10);

  it("C3, C4: rows without a close or a stamp and a date given twice are no history; the 200 valid ones before them are used", async () => {
    const shown = Array.from({ length: 20 }, (_, i) => out(back(19 - i), 100 + (i % 5)));
    const longer: Record<string, unknown>[] = Array.from({ length: 260 }, (_, i) =>
      out(back(259 - i), 90 + ((i * 7) % 11)),
    );
    // Near the first day shown: a day without a close, one without a stamp, one twice.
    longer[230] = out(back(29), null);
    longer[231] = { ...longer[231], asOf: undefined, source: undefined };
    longer.splice(233, 0, out(back(27), 1));
    const r = await fetchDataset(
      { symbols: ["TEST"], range: "1mo", ...RSI },
      usRun(shown, longer),
      () => true,
      NOW,
    );
    if (!r.ok || r.data.kind === "financials") throw new Error("no data");
    const earlier = r.data.symbols[0]!.earlier!;
    expect(earlier).toHaveLength(200);
    expect(new Set(earlier.map((x) => x.date)).size).toBe(200);
    expect(earlier.map((x) => x.date)).not.toContain(back(29));
    expect(earlier.map((x) => x.date)).not.toContain(back(28));
    // 20 shown + 200 + the two days left out.
    expect(earlier[0]!.date).toBe(back(221));
    expect(earlier.at(-1)!.date).toBe(back(20));
  });

  /**
   * A Korean stock whose price pages are `pages`, made of its synthetic rows (newest first; read once). A page that is
   * a number is an answer of that status, a text an answer with that body.
   */
  type NaverRow = { localTradedAt: string; closePrice: string | null };
  const krAll: NaverRow[] = [];
  const krFrom = (pages: (all: NaverRow[]) => (NaverRow[] | number | string)[]) => {
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const body = async (step: { url: string }) => {
      const r = await fixture({ op: "raw", steps: [step] } as never, { url: "http://127.0.0.1:9", port: 9 });
      return (r as unknown as { responses: { body: string }[] }).responses[0]!.body;
    };
    const svc = new FinanceService(
      async (job) => {
        const responses = [];
        for (const step of job.steps) {
          const m = /^(.*\/price\?pageSize=)(\d+)&page=(\d+)$/.exec(step.url);
          if (!m) {
            responses.push({ status: 200, contentType: "application/json", body: await body(step) });
            continue;
          }
          if (!krAll.length)
            for (let k = 1; k <= 9; k++)
              krAll.push(...(JSON.parse(await body({ url: `${m[1]!}60&page=${k}` })) as NaverRow[]));
          const page = pages(krAll)[Number(m[3]) - 1] ?? [];
          responses.push(
            typeof page === "number"
              ? { status: page, contentType: "application/json", body: "{}" }
              : {
                  status: 200,
                  contentType: "application/json",
                  body: typeof page === "string" ? page : JSON.stringify(page.slice(0, Number(m[2]))),
                },
          );
        }
        return { ok: true, responses } as never;
      },
      async () => ({ url: "http://127.0.0.1:9", port: 9 }),
      { now: () => SATURDAY },
    );
    return async (input: Partial<ChartInput>) => {
      const r = await fetchDataset({ symbols: ["005930"], ...input }, run(svc), () => true, SATURDAY);
      if (!r.ok) return { code: r.code };
      if (r.data.kind === "financials") throw new Error("kind");
      return { ...r.data.symbols[0]!, rsi: input.indicators ? rsiOf(buildFinanceArtifacts(r.data)) : [] };
    };
  };
  const paged = (rows: NaverRow[], first = 60) => [
    rows.slice(0, first),
    ...Array.from({ length: 8 }, (_, k) => rows.slice(first + k * 60, first + (k + 1) * 60)),
  ];

  it("C3, C4: a Korean day whose first row has no usable close is still that day's valid row in the history", async () => {
    const clean = await krFrom((all) => paged(all))({ range: "1mo", ...RSI });
    expect(clean.earlier).toHaveLength(200);
    // In the pages of the history (40), and the last row of the 25 asked for the days shown, before the first of them:
    // its valid twin is the first row after those 25.
    // No close at all, and digits past the largest number (they are read as Infinity).
    for (const closePrice of [null, "9".repeat(309)])
      for (const at of [40, 24]) {
        const ask = krFrom((all) =>
          paged([...all.slice(0, at), { ...all[at]!, closePrice }, ...all.slice(at)]),
        );
        const r = await ask({ range: "1mo", ...RSI });
        const what = `${closePrice?.length ?? "null"} at ${at}`;
        expect(r.rows, what).toEqual(clean.rows);
        expect(r.earlier, what).toEqual(clean.earlier);
        expect(r.rsi, what).toEqual(clean.rsi);
        expect(r.rows).toEqual((await ask({ range: "1mo" })).rows);
      }
  });

  /** AAPL's (and any other symbol's) artifacts when AAPL's history also has a row dated on each of `extra` (#369). */
  const built = async (input: ChartInput, extra: readonly string[]) => {
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    let added = 0;
    const svc = new FinanceService(
      async (job, proxy) => {
        const r = (await fixture(job, proxy)) as unknown as { responses: { body: string }[] };
        job.steps.forEach((step, k) => {
          if (!step.url.includes("/chart/AAPL")) return;
          const body = JSON.parse(r.responses[k]!.body) as {
            chart: {
              result: { timestamp: number[]; indicators: { quote: Record<string, number[]>[] } }[];
            };
          };
          const c = body.chart.result[0]!;
          for (const day of extra) {
            const t = Date.parse(`${day}T09:30:00-05:00`) / 1000;
            const at = c.timestamp.findIndex((x) => x > t);
            if (at < 1) continue; // before this answer's first day
            c.timestamp.splice(at, 0, t);
            for (const col of Object.values(c.indicators.quote[0]!)) col.splice(at, 0, 1);
            added++;
          }
          r.responses[k]!.body = JSON.stringify(body);
        });
        return r as never;
      },
      async () => ({ url: "http://127.0.0.1:9", port: 9 }),
      { now: () => SATURDAY },
    );
    const r = await fetchDataset(input, run(svc), () => true, SATURDAY);
    if (!r.ok) throw new Error(r.code);
    return { b: buildFinanceArtifacts(r.data), added };
  };

  it("#369 (C2): a weekend row among the days shown or before them changes nothing — the chart of the same days without it", async () => {
    // 2026-11-07 is shown; 2026-08-08 is before the first day of one month, in the RSI's own history.
    const days = ["2026-08-08", "2026-11-07"];
    for (const [input, added] of [
      [{ symbols: ["AAPL"], range: "1mo", ...RSI }, 3],
      [{ symbols: ["AAPL"], range: "1mo", chart: "candle" }, 1],
      [{ symbols: ["AAPL", "005930"], range: "1mo" }, 1],
    ] as [ChartInput, number][]) {
      const mixed = await built(input, days);
      expect(mixed.added, JSON.stringify(input)).toBe(added);
      expect(mixed.b).toEqual((await built(input, [])).b);
    }
    // Korea: a Sunday-dated row in the days shown, a Saturday-dated one in the pages before them.
    const row = (localTradedAt: string) => ({ ...krAll[0]!, localTradedAt, closePrice: "1" });
    const clean = await krFrom((all) => paged(all))({ range: "1mo", ...RSI });
    const kr = await krFrom((all) => {
      const add = (rows: NaverRow[], day: string) => {
        const at = rows.findIndex((x) => x.localTradedAt < day);
        return [...rows.slice(0, at), row(day), ...rows.slice(at)];
      };
      return paged(add(add(all, "2026-08-08"), "2026-11-08"));
    })({ range: "1mo", ...RSI });
    expect(kr).toEqual(clean);
  });

  it("#369 (C2), #402: weekend rows among the days shown and before them change no indicator, on the line or the candles", async () => {
    const days = ["2026-08-08", "2026-11-07"];
    for (const chart of ["line", "candle"] as const) {
      const input: ChartInput = { symbols: ["AAPL"], range: "1mo", chart, indicators: ALL };
      const mixed = await built(input, days);
      expect(mixed.added).toBe(3); // the day shown in both answers, the earlier one in the longer history
      const clean = await built(input, []);
      expect(mixed.b).toEqual(clean.b);
      // Every day shown has all of them, so the 200 days before it are really in use.
      for (const name of ALL.flatMap(columnsOf))
        expect(column(clean.b, name).every((v) => typeof v === "number")).toBe(true);
    }
  });

  it("#369 (C2): in a comparison only that symbol's value of the day is left out — the other keeps the date", async () => {
    // Hangeul Day (2026-10-09): closed in Korea, a trading day in the US.
    const DAY = "2026-10-09";
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const svc = new FinanceService(
      async (job, proxy) => {
        const r = (await fixture(job, proxy)) as unknown as { responses: { body: string }[] };
        job.steps.forEach((step, k) => {
          if (!/\/price\?/.test(step.url)) return;
          const rows = JSON.parse(r.responses[k]!.body) as { localTradedAt: string }[];
          const at = rows.findIndex((x) => x.localTradedAt < DAY);
          if (at > 0) rows.splice(at, 0, { ...rows[at]!, localTradedAt: DAY });
          r.responses[k]!.body = JSON.stringify(rows);
        });
        return r as never;
      },
      async () => ({ url: "http://127.0.0.1:9", port: 9 }),
      { now: () => SATURDAY },
    );
    const history = await svc.run(
      FINANCE_TOOLS.find((t) => t.name === "kr_history")!,
      {
        code: "005930",
        days: 60,
      },
    );
    if (!history.ok) throw new Error(history.code);
    expect((history.output as unknown as { rows: { date: string }[] }).rows.map((x) => x.date)).toContain(
      DAY,
    );
    const r = await fetchDataset(
      { symbols: ["AAPL", "005930"], range: "3mo" },
      run(svc),
      () => true,
      SATURDAY,
    );
    if (!r.ok) throw new Error(r.code);
    const spec = buildFinanceArtifacts(r.data).chart.spec;
    const at = spec.labels.indexOf(DAY);
    expect(at).toBeGreaterThan(0);
    expect(typeof spec.series.find((s) => s.name === "AAPL")!.values[at]).toBe("number");
    expect(spec.series.find((s) => s.name === "005930")!.values[at]).toBeNull();
  });

  it("C3: a first page one row short does not end the Korean history; the days shown stay the public ones", async () => {
    const clean = await krFrom((all) => paged(all))({ range: "1mo", ...RSI });
    const ask = krFrom((all) => paged(all, 59));
    expect(await ask({ range: "1mo", ...RSI })).toEqual(clean);
    // Three months ask 70 days: the public history ends with the short page, and so do the days shown.
    const [plain, r] = [await ask({ range: "3mo" }), await ask({ range: "3mo", ...RSI })];
    expect(r.rows).toEqual(plain.rows);
    expect(r.earlier).toHaveLength(200);
    expect(r.earlier!.at(-1)!.date < r.rows![0]!.date).toBe(true);
  });

  it("C3, C15: every Korean page asked for RSI must come; only an empty one is the end of the history", async () => {
    const month = { range: "1mo", ...RSI } as const; // four pages
    for (const [bad, code] of [
      [500, "finance_http_error"],
      [404, "finance_not_found"],
      ["<html>", "finance_bad_response"],
      ["{}", "finance_bad_response"],
    ] as const)
      for (const first of [60, 59, 30])
        for (const failing of [[0], [1], [3], [1, 2, 3]]) {
          const ask = krFrom((all) => paged(all, first).map((p, k) => (failing.includes(k) ? bad : p)));
          expect(await ask(month), `${bad} on ${failing.join()} after ${first}`).toEqual({ code });
        }
    // An answer that never came is no empty page.
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const cut = new FinanceService(
      async (job, proxy) => {
        const r = (await fixture(job, proxy)) as unknown as { responses: unknown[] };
        return { ...r, responses: r.responses.slice(0, 3) } as never;
      },
      async () => ({ url: "http://127.0.0.1:9", port: 9 }),
      { now: () => SATURDAY },
    );
    expect(await fetchDataset({ symbols: ["005930"], ...month }, run(cut), () => true, SATURDAY)).toEqual({
      ok: false,
      code: "finance_bad_response",
    });
    // A new listing: 30 days, then empty pages. Nothing after an empty page is history either (no hole in it).
    const clean = await krFrom((all) => paged(all))(month);
    const young = await krFrom((all) => [all.slice(0, 30)])(month);
    expect(young.rows).toEqual(clean.rows);
    expect(young.earlier).toEqual(clean.earlier!.slice(-(30 - clean.rows!.length)));
    expect(
      await krFrom((all) => [all.slice(0, 30), [], all.slice(60, 120), all.slice(120, 180)])(month),
    ).toEqual(young);
    // Without RSI a short page still ends the public history, whatever comes after it.
    const plain = await krFrom((all) => [all.slice(0, 59), 500])({ range: "3mo" });
    expect(plain.rows).toHaveLength(59);
  });

  it("C4: one day in two rows is one step of the calculation — the row the line draws — and both table rows show it", () => {
    const ds = lineOf(
      [...Array(32)].map((_, i) => 100 + ((i * 3) % 7)),
      0,
      ["bollinger", "sma20", "rsi14", "macd"],
    );
    if (ds.kind === "financials") throw new Error("kind");
    const rows = ds.symbols[0]!.rows;
    const same = buildFinanceArtifacts(ds);
    rows.splice(17, 0, { ...rows[17]!, close: 1 }); // the same date before it: not the one drawn
    const twice = buildFinanceArtifacts(ds);
    expect(twice.chart.spec.series[0]!.values).toEqual(same.chart.spec.series[0]!.values);
    expect(paneOf(twice)).toEqual(paneOf(same));
    expect(rsiOf(twice)).toEqual([...rsiOf(same).slice(0, 18), ...rsiOf(same).slice(17)]);
    expect(twice.chart.spec.overlays).toEqual(same.chart.spec.overlays);
    expect(macdPane(twice)).toEqual(macdPane(same));
    for (const cells of [macdCells, bandCells])
      expect(cells(twice)).toEqual([...cells(same).slice(0, 18), ...cells(same).slice(17)]);
    expect(column(twice, LABEL.sma20!).slice(-3)).toEqual(column(same, LABEL.sma20!).slice(-3));
  });

  it("C4: a running last day is computed and named in the panel's tooltip as in its row", () => {
    const ds = lineOf(
      [...Array(31)].map((_, i) => 100 + ((i * 3) % 7)),
      0,
      ["bollinger", "sma20", "rsi14", "macd"],
    );
    if (ds.kind === "financials") throw new Error("kind");
    const last = ds.symbols[0]!.rows.at(-1)!;
    last.meta = {
      ...last.meta,
      kind: "intraday",
      delayed: true,
      label: `Yahoo Finance · ${last.date} 10:12 ET 장중 (지연)`,
    };
    const b = buildFinanceArtifacts(ds);
    const v = rsiOf(b).at(-1);
    expect(typeof v).toBe("number");
    expect(column(b, "기준 시각").at(-1)).toBe(`${last.date} 10:12 ET 장중 (지연)`);
    const svg = chartSvg(b.chart.spec);
    const now = ` · ${last.date} 10:12 ET 장중 (지연)`;
    const [mean, before] = [column(b, LABEL.sma20!).at(-1), column(b, LABEL.sma20!).at(-2)];
    const macd = (at: number) => {
      const [line, signal, bar] = macdCells(b).at(at)!;
      return `MACD(12, 26, 9): 선 ${line} · 신호선 ${signal} · 막대 ${bar} USD`;
    };
    const band = (at: number) => {
      const [up, middle, low] = bandCells(b).at(at)!;
      return `볼린저(20, 2σ): 위 ${up} · 가운데 ${middle} · 아래 ${low} USD`;
    };
    expect(svg).toContain(
      `${last.date}\nTEST: ${last.close} USD${now}\n${band(-1)}${now}\n20일 이동평균: ${mean} USD${now}\nTEST RSI(14): ${v}${now}\n${macd(-1)}${now}</title>`,
    );
    const prev = ds.symbols[0]!.rows.at(-2)!;
    expect(svg).toContain(
      `${prev.date}\nTEST: ${prev.close} USD\n${band(-2)}\n20일 이동평균: ${before} USD\nTEST RSI(14): ${rsiOf(b).at(-2)}\n${macd(-2)}</title>`,
    );
  });

  it("C4: a flat stretch keeps the value of its first day; closes that never fell are 100", () => {
    const moving = [...Array(20)].map((_, i) => 100 + ((i * 3) % 7));
    const flat = rsiOf(buildFinanceArtifacts(lineOf([...moving, ...Array<number>(22).fill(111)])));
    expect(flat[20]).not.toBe(flat[19]);
    expect(new Set(flat.slice(20)).size).toBe(1);
    // 59.375 exactly: computed again each day, float noise crosses the rounding edge (59.38, 59.37, 59.38).
    const edge = [1000, 1015, ...Array<number>(13).fill(1004), ...Array<number>(22).fill(1005)];
    const held = rsiOf(buildFinanceArtifacts(lineOf(edge)));
    expect(rsiOf(buildFinanceArtifacts(lineOf(edge, 0, ALL)))).toEqual(held);
    expect(held.slice(15)).toEqual(Array(22).fill(held[15]));
    // The same when the stretch began before the first day shown; the next move is Wilder's own step over every day.
    expect(rsiOf(buildFinanceArtifacts(lineOf(edge, 20)))).toEqual(held.slice(20));
    const moved = rsiOf(buildFinanceArtifacts(lineOf([...edge, 1010, 1007])));
    expect(moved.slice(0, -2)).toEqual(held);
    expect(moved.slice(-2)).toEqual([37, 38].map((n) => reference([...edge, 1010, 1007], n)));
    const up = rsiOf(buildFinanceArtifacts(lineOf([...Array(20)].map((_, i) => 100 + i))));
    expect(up.slice(14)).toEqual(Array(6).fill(100));
  });

  it("C4: a flat stretch: the band is one line from its 20th day on — also where the mean is at a rounding edge", () => {
    const moving = [...Array(20)].map((_, i) => 100 + ((i * 3) % 7));
    for (const flat of [111, 0.1, 10.00005, 59.37005, 1234.56785]) {
      const b = buildFinanceArtifacts(
        lineOf([...moving, ...Array<number>(25).fill(flat), flat + 1], 0, ["bollinger"]),
      );
      const width = bandCells(b).map(([up, , low]) => (up as number) - (low as number));
      expect(width.slice(19, 39).every((w) => w > 0)).toBe(true);
      expect(width.slice(39, 45), String(flat)).toEqual(Array(6).fill(0));
      for (const [up, middle, low] of bandCells(b).slice(39, 45)) expect([up, low]).toEqual([middle, middle]);
      expect(width[45]).toBeGreaterThan(0);
    }
  });

  it("C5, C14: what it does not support is refused before any request — after the permission", async () => {
    for (const input of [
      { symbols: ["AAPL"], indicators: ["sma60"] },
      { symbols: ["AAPL"], indicators: ["rsi14", "MACD"] },
      { symbols: ["AAPL"], indicators: ["macd", "macdSignal"] },
      { symbols: ["AAPL"], indicators: ["Bollinger"] },
      { symbols: ["AAPL"], indicators: ["bollinger", "bollingerUpper"] },
      { symbols: ["AAPL", "NVDA"], indicators: ["bollinger"] },
      { symbols: ["AAPL"], chart: "financials", indicators: ["bollinger"] },
      { symbols: ["AAPL", "NVDA"], indicators: ["macd"] },
      { symbols: ["AAPL"], chart: "financials", indicators: ["macd"] },
      { symbols: ["AAPL"], chart: "candle", indicators: ["sma20", "SMA50"] },
      { symbols: ["AAPL", "005930"], indicators: ["sma20"] },
      { symbols: ["AAPL", "NVDA"], chart: "candle", ...RSI },
      // On a comparison RSI only: another with it refuses the whole request.
      { symbols: ["AAPL", "005930"], indicators: ["rsi14", "sma20"] },
      { symbols: ["AAPL", "005930"], indicators: ["macd", "rsi14"] },
      { symbols: ["AAPL", "NVDA"], chart: "compare", indicators: ["rsi14", "bollinger"] },
      { symbols: ["AAPL", "NVDA"], indicators: ALL },
      { symbols: ["AAPL"], chart: "compare", indicators: ["sma50"] },
      { symbols: ["AAPL", "NVDA"], chart: "line", ...RSI },
      { symbols: ["AAPL"], chart: "financials", ...RSI },
    ] as ChartInput[]) {
      const { r, urls } = await asked(input);
      expect(r, JSON.stringify(input)).toEqual({ ok: false, code: "finance_bad_input" });
      expect(urls).toEqual([]);
    }
    expect(
      await fetchDataset({ symbols: ["005930"], indicators: ["x"] }, run(service()), () => false, SATURDAY),
    ).toEqual({ ok: false, code: "finance_not_allowed" });
    // No indicator named is a plain chart.
    expect((await asked({ symbols: ["AAPL"], indicators: [] })).urls).toHaveLength(1);
  });

  it("C15: either US request failing is the call's failure; answers of another symbol or currency are never joined", async () => {
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const answers = {
      finance_http_error: {
        ok: true,
        responses: [{ status: 500, contentType: "application/json", body: "{}" }],
      },
      finance_timeout: { ok: false, code: "web_timeout" },
      finance_bad_response: {
        ok: true,
        responses: [{ status: 200, contentType: "text/html", body: "<html>" }],
      },
    };
    for (const [code, answer] of Object.entries(answers))
      for (const range of ["range=6mo", "range=2y"]) {
        const svc = new FinanceService(
          async (job, proxy) => (job.steps[0]!.url.includes(range) ? (answer as never) : fixture(job, proxy)),
          async () => ({ url: "http://127.0.0.1:9", port: 9 }),
          { now: () => SATURDAY },
        );
        const r = await fetchDataset({ symbols: ["AAPL"], indicators: ALL }, run(svc), () => true, SATURDAY);
        expect(r, `${code} ${range}`).toEqual({ ok: false, code });
      }
    const rows = [out(back(1), 1), out(back(0), 2)];
    for (const more of [{ symbol: "OTHER" }, { currency: "KRW" }])
      expect(
        await fetchDataset(
          { symbols: ["TEST"], range: "1mo", ...RSI },
          usRun(rows, rows, more),
          () => true,
          NOW,
        ),
      ).toEqual({ ok: false, code: "finance_bad_response" });
  });

  it("C3, C15: two US answers are joined only when both say the symbol and the currency; the public tool is as it was", async () => {
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    type Meta = { symbol?: string; currency?: string };
    const service = (change: (meta: Meta, longer: boolean) => void) =>
      run(
        new FinanceService(
          async (job, proxy) => {
            const r = (await fixture(job, proxy)) as unknown as { responses: { body: string }[] };
            const body = JSON.parse(r.responses[0]!.body) as { chart: { result: { meta: Meta }[] } };
            change(body.chart.result[0]!.meta, job.steps[0]!.url.includes("range=2y"));
            return { ...r, responses: [{ ...r.responses[0]!, body: JSON.stringify(body) }] } as never;
          },
          async () => ({ url: "http://127.0.0.1:9", port: 9 }),
          { now: () => SATURDAY },
        ),
      );
    const ask = (change: (meta: Meta, longer: boolean) => void) =>
      fetchDataset({ symbols: ["AAPL"], ...RSI }, service(change), () => true, SATURDAY);
    expect((await ask(() => {})).ok).toBe(true);
    const changes: Record<string, (meta: Meta, longer: boolean) => void> = {
      "no symbol in the longer one": (m, longer) => void (longer && delete m.symbol),
      "no symbol in the shown one": (m, longer) => void (!longer && delete m.symbol),
      "no symbol in either": (m) => void delete m.symbol,
      "another symbol": (m, longer) => void (longer && (m.symbol = "NVDA")),
      "symbols that differ past the length kept": (m, longer) =>
        void (m.symbol = longer ? "ABCDEFGHIJKLX" : "ABCDEFGHIJKL"),
      "symbols too long, the same start": (m, longer) =>
        void (m.symbol = longer ? "ABCDEFGHIJKLX" : "ABCDEFGHIJKLY"),
      "currencies too long, the same start": (m, longer) =>
        void (m.currency = longer ? "USDUSDX" : "USDUSDY"),
      "no currency in the longer one": (m, longer) => void (longer && delete m.currency),
      "no currency in either": (m) => void delete m.currency,
      "another currency": (m, longer) => void (longer && (m.currency = "KRW")),
    };
    for (const [what, change] of Object.entries(changes))
      expect(await ask(change), what).toEqual({ ok: false, code: "finance_bad_response" });
    const open = await service((m) => void (delete m.symbol, delete m.currency))("us_history", {
      symbol: "AAPL",
      range: "1mo",
    });
    expect(open).toMatchObject({ ok: true, output: { symbol: "AAPL", currency: null } });
    const long = await service((m) => void ((m.symbol = "ABCDEFGHIJKLX"), (m.currency = "USDUSDX")))(
      "us_history",
      { symbol: "AAPL", range: "1mo" },
    );
    expect(long).toMatchObject({ ok: true, output: { symbol: "ABCDEFGHIJKL", currency: "USDUSD" } });
  });

  it("C1, C2, C15: 14, 15 and 16 closes: nothing, one dot, a line; a value alone between gaps has its dot", () => {
    const closes = [...Array(16)].map((_, i) => 100 + ((i * 3) % 7));
    const drawn = (n: number) => {
      const b = buildFinanceArtifacts(lineOf(closes.slice(0, n)));
      const svg = chartSvg(b.chart.spec);
      return {
        values: rsiOf(b).filter((v) => v !== null).length,
        points: /class="line rsi" points="([^"]*)"/.exec(svg)?.[1]!.split(" ").length ?? 0,
        dots: svg.match(/<circle class="dot rsi"/g)?.length ?? 0,
        panes: b.chart.spec.panes?.length ?? 0,
      };
    };
    expect(drawn(14)).toEqual({ values: 0, points: 0, dots: 0, panes: 0 });
    expect(drawn(15)).toEqual({ values: 1, points: 1, dots: 1, panes: 1 });
    expect(drawn(16)).toEqual({ values: 2, points: 2, dots: 0, panes: 1 });
    // The dot is where the day's tooltip is, at the value's height.
    const one = chartSvg(buildFinanceArtifacts(lineOf(closes.slice(0, 15))).chart.spec);
    const [cx, cy] = /class="dot rsi" cx="([\d.]+)" cy="([\d.]+)"/.exec(one)!.slice(1);
    expect(one).toContain(`class="line rsi" points="${cx!},${cy!}"`);
    // Masked numbers leave gaps: the one between two of them is drawn too, its neighbours' line as it was.
    const spec = buildFinanceArtifacts(lineOf([...closes, 101, 105, 103, 104])).chart.spec;
    const s = spec.panes![0]!.series[0]!;
    const values = s.values.map((v, i) => (i === 15 || i === 17 ? null : v));
    const svg = chartSvg({ ...spec, panes: [{ ...spec.panes![0]!, series: [{ ...s, values }] }] });
    expect(svg.match(/<circle class="dot rsi"/g)).toHaveLength(2); // the 15th (a gap after it) and the 17th day
  });

  it("C15: 10 days of history: the prices and the table, no panel, one line saying why, null for the model", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => out(back(9 - i), 100 + i));
    const r = await fetchDataset(
      { symbols: ["TEST"], range: "1mo", ...RSI },
      usRun(rows, rows),
      () => true,
      NOW,
    );
    if (!r.ok) throw new Error(r.code);
    const b = buildFinanceArtifacts(r.data);
    expect(b.chart.spec.series[0]!.values).toHaveLength(10);
    expect(b.chart.spec.panes).toBeUndefined();
    expect(b.chart.spec.notes).toEqual(["RSI(14)를 계산할 이력이 모자라요."]);
    expect(rsiOf(b)).toEqual(Array(10).fill(null));
    expect((b.summary as { items: { rsi14: { value: null } }[] }).items[0]!.rsi14.value).toBeNull();
    expect(chartSvg(b.chart.spec)).toContain("RSI(14)를 계산할 이력이 모자라요.");
    expect(encodeBody("chart", { chart: b.chart.spec }).content).not.toContain("panes");
  });

  it("C15: 10 and 150 trading days with every one: what can be computed is drawn, one line for each that is short", () => {
    const at = (n: number) => {
      const closes = [...Array(n)].map((_, i) => 100 + ((i * 3) % 7));
      const b = buildFinanceArtifacts(lineOf(closes, 0, ALL, "candle"));
      encodeBody("chart", { chart: b.chart.spec }, FinanceChartSpec);
      return {
        lines: b.chart.spec.overlays?.map((o) => o.name) ?? [],
        panes: b.chart.spec.panes?.length ?? 0,
        notes: b.chart.spec.notes!,
        last: ALL.flatMap(keysOf).map(
          (key) => (b.summary as { items: Record<string, { value: unknown }>[] }).items[0]![key]!.value,
        ),
      };
    };
    const short = (id: string, blank?: number) =>
      `${LABEL[id]}${id.startsWith("sma") ? "을" : "를"} 계산할 이력이 모자라요.${blank ? ` 앞쪽 ${blank}거래일은 빈칸이에요.` : ""}`;
    expect(at(10)).toEqual({
      lines: [],
      panes: 0,
      notes: ALL.map((id) => short(id)),
      last: Array(10).fill(null),
    });
    const some = at(150);
    expect(some.lines).toEqual([LABEL.bollinger, LABEL.sma20, LABEL.sma50]);
    expect(some.panes).toBe(2);
    expect(some.notes).toEqual([
      expect.stringMatching(
        /^볼린저\(20, 2σ\)·20일 이동평균·50일 이동평균·RSI\(14\)·MACD\(12, 26, 9\): 서버가 /,
      ),
      short("bollinger", 19),
      short("sma20", 19),
      short("sma50", 49),
      short("sma200"),
      short("rsi14", 14),
    ]);
    expect(some.last.map((v) => typeof v)).toEqual([
      ...Array<string>(5).fill("number"),
      "object",
      ...Array<string>(4).fill("number"),
    ]);
  });

  it("C15: 25 days, every indicator, a conversion and a candle without its open: one line an indicator, stored", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      ...out(back(24 - i), 100 + ((i * 3) % 7)),
      ...(i === 12 ? { open: null } : {}),
    }));
    const r = await fetchDataset(
      { symbols: ["TEST"], range: "1mo", chart: "candle", currency: "KRW", indicators: ALL },
      async (tool, input) =>
        tool === "fx_usdkrw" ? run(service())(tool, input) : usRun(rows, rows)(tool, input),
      () => true,
      NOW,
    );
    if (!r.ok) throw new Error(r.code);
    const { spec } = buildFinanceArtifacts(r.data).chart;
    expect(spec.notes!.map((n) => n.replace(/(:|을|를) .*/s, ""))).toEqual([
      "환율",
      "시가·고가·저가가 없는 날은 캔들 없이 종가만 있어요(툴팁에 표시).",
      "볼린저(20, 2σ)·20일 이동평균·RSI(14)",
      ...ALL.map((id) => LABEL[id]),
    ]);
    expect(spec.panes!.map((p) => p.kind)).toEqual(["rsi"]);
    expect(() => encodeBody("chart", { chart: spec }, FinanceChartSpec)).not.toThrow();
  });

  it("C15, C7: no history before the first day: 14 empty days in the table and the panel, stored and drawn", () => {
    const b = buildFinanceArtifacts(lineOf([...Array(40)].map((_, i) => 100 + ((i * 3) % 7))));
    expect(rsiOf(b).slice(0, 14)).toEqual(Array(14).fill(null));
    expect(
      rsiOf(b)
        .slice(14)
        .every((v) => typeof v === "number"),
    ).toBe(true);
    expect(paneOf(b).values).toEqual(rsiOf(b));
    expect(b.chart.spec.notes).toEqual([
      expect.stringMatching(/^RSI\(14\): .* 이력 2026-01-01부터\.$/),
      "RSI(14)를 계산할 이력이 모자라요. 앞쪽 14거래일은 빈칸이에요.",
    ]);
    const { content } = encodeBody("chart", { chart: b.chart.spec }, FinanceChartSpec);
    expect(JSON.parse(content)).toEqual(b.chart.spec);
    const svg = chartSvg(b.chart.spec);
    expect(/class="line rsi" points="([^"]*)"/.exec(svg)![1]!.split(" ")).toHaveLength(26);
    // 26 days have a value: said over the price and over the panel.
    expect(svg.match(/TEST RSI\(14\): /g)).toHaveLength(52);
  });

  it("D4: only the finance tool stores a panel — a model's chart with one is refused, and so is one that does not fit", () => {
    const closes = [...Array(40)].map((_, i) => 100 + (i % 7));
    const spec = buildFinanceArtifacts(lineOf(closes)).chart.spec;
    const over = buildFinanceArtifacts(lineOf(closes, 0, ["sma20"])).chart.spec;
    const banded = buildFinanceArtifacts(lineOf(closes, 0, ["bollinger"])).chart.spec;
    for (const s of [
      spec,
      over,
      banded,
      { ...over, overlays: undefined, views: [{ label: "x", ...over }] },
    ]) {
      expect(ChartSpec.safeParse(s).success).toBe(false);
      expect(() => encodeBody("chart", { chart: s })).toThrow("artifact_bad_input");
    }
    const line = over.overlays![0]!;
    const overlay = (o: object) => () =>
      encodeBody("chart", { chart: { ...over, overlays: [{ ...line, ...o }] } }, FinanceChartSpec);
    expect(overlay({})).not.toThrow();
    expect(overlay({ values: line.values.map(() => null) })).not.toThrow(); // every number masked: still a chart
    expect(overlay({ values: line.values.slice(1) })).toThrow();
    expect(overlay({ values: line.values.map(() => "1") })).toThrow();
    expect(overlay({ style: "wave" })).toThrow();
    const inView = { label: "x", series: over.series, overlays: [{ ...line, values: [1] }] };
    expect(() => encodeBody("chart", { chart: { ...over, views: [inView] } }, FinanceChartSpec)).toThrow();
    // A band: both edges, each of one number or gap a day — in the chart's own basis and in the other.
    const { band } = banded.overlays![0]!;
    const withBand = (o: object) => overlay({ band: { ...band!, ...o } });
    expect(withBand({})).not.toThrow();
    const gaps = closes.map(() => null);
    expect(withBand({ upper: gaps, lower: gaps })).not.toThrow(); // every number masked: still a chart
    expect(withBand({ upper: band!.upper.slice(1) })).toThrow();
    expect(withBand({ lower: [...band!.lower, 1] })).toThrow();
    expect(withBand({ lower: undefined })).toThrow();
    expect(withBand({ upper: closes.map(() => "1") })).toThrow();
    expect(withBand({ middle: band!.upper })).toThrow();
    const other = (upper: unknown) => () =>
      encodeBody(
        "chart",
        {
          chart: {
            ...over,
            views: [{ label: "x", series: over.series, overlays: [{ ...line, band: { ...band!, upper } }] }],
          },
        },
        FinanceChartSpec,
      );
    expect(other(band!.upper)).not.toThrow();
    expect(other([1])).toThrow();
    const pane = spec.panes![0]!;
    const s = pane.series[0]!;
    const bad = (panes: unknown) => () =>
      encodeBody("chart", { chart: { ...spec, panes } }, FinanceChartSpec);
    const values = (v: unknown) => bad([{ ...pane, series: [{ ...s, values: v }] }]);
    expect(values(s.values.slice(1))).toThrow();
    expect(values(s.values.map(() => 100.01))).toThrow();
    expect(values(s.values.map(() => -1))).toThrow();
    expect(values(s.values.map(() => "50"))).toThrow();
    expect(bad([{ ...pane, series: [{ ...s, asOf: [null] }] }])).toThrow();
    expect(bad([{ ...pane, kind: "later" }])).toThrow();
    expect(bad([])).toThrow();
    expect(values(s.values.map(() => null))).not.toThrow(); // every number masked: still a chart
    // The MACD panel: its currency and its three values in their own looks; RSI's shape under its name is refused, and
    // so is the other way round.
    const macd = buildFinanceArtifacts(lineOf(closes, 0, ["macd"])).chart.spec.panes![0]!;
    const three = (change: (x: object, i: number) => object) =>
      bad([{ ...macd, series: macd.series.map(change) }]);
    expect(bad([macd])).not.toThrow();
    expect(bad([pane, macd])).not.toThrow();
    // A panel a symbol where several are compared: RSI's and five, each with its symbol's name — or none.
    const of = (symbol: unknown) => ({ ...macd, symbol });
    expect(bad([pane, ...["A", "B", "C", "D", "E"].map(of)])).not.toThrow();
    expect(bad([pane, ...["A", "B", "C", "D", "E", "F"].map(of)])).toThrow();
    expect(bad([of("A".repeat(100))])).not.toThrow();
    for (const symbol of ["", "A".repeat(101), 5930, null]) expect(bad([of(symbol)])).toThrow();
    expect(bad([{ ...pane, symbol: "A" }])).toThrow();
    expect(bad([{ ...pane, kind: "macd" }])).toThrow();
    expect(bad([{ ...macd, kind: "rsi" }])).toThrow();
    expect(bad([{ ...macd, unit: undefined }])).toThrow();
    expect(bad([{ ...macd, series: macd.series.slice(1) }])).toThrow();
    expect(three((x) => ({ ...x, style: "dot" }))).toThrow();
    expect(three((x, i) => (i === 2 ? { ...x, values: [1] } : x))).toThrow();
    expect(three((x, i) => (i === 1 ? { ...x, asOf: [null] } : x))).toThrow();
    expect(three((x) => ({ ...x, values: closes.map(() => null) }))).not.toThrow();
    for (const panes of [[macd], [of("A")]]) {
      const { success } = ChartSpec.safeParse({ ...spec, panes });
      expect(success).toBe(false);
      expect(() => encodeBody("chart", { chart: { ...spec, panes } })).toThrow("artifact_bad_input");
    }
  });

  it("#402 (C7): a MACD panel with a symbol has its name before the indicator's, over the panel and in a day's words, escaped; one button for all; without one as before", () => {
    const spec = buildFinanceArtifacts(
      lineOf(
        [...Array(40)].map((_, i) => 100 + (i % 7)),
        0,
        ["macd"],
      ),
    ).chart.spec;
    const macd = spec.panes![0]!;
    const named = { ...spec, panes: [HOSTILE, "AAPL"].map((symbol) => ({ ...macd, symbol })) };
    const label = "MACD(12, 26, 9)";
    const heads = (svg: string) =>
      [...svg.matchAll(/<text[^>]*>([^<]*MACD\([^)]*\) · [A-Z]{3})<\/text>/g)].map((m) => m[1]!);
    const said = (svg: string) =>
      [...svg.matchAll(/<title>(\d{4}-[^<]*)<\/title>/g)]
        .at(-1)![1]!
        .split("\n")
        .filter((l) => l.includes("MACD"));
    const hostile = "&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&gt;&lt;img src=x onerror=alert(1)&gt;";
    const one = chartSvg(spec);
    expect(heads(one)).toEqual([`${label} · USD`]);
    expect(said(one)).toEqual([expect.stringMatching(/^MACD\(12, 26, 9\): 선 /)]);
    const two = chartSvg(named);
    expect(heads(two)).toEqual([`${hostile} ${label} · USD`, `AAPL ${label} · USD`]);
    expect(said(two)).toEqual([`${hostile} ${said(one)[0]}`, `AAPL ${said(one)[0]}`]);
    const page = chartPage("t", named);
    expect(page).not.toContain("<script>alert");
    expect(page.match(/<input type="checkbox"[^>]*>/g)).toEqual([
      expect.stringContaining(`aria-label="${label}"`),
    ]);
  });

  it("C1, C6: the band: a pale area between two thin lines, a thinner one in the middle, a small band in the legend — the price axis holds it", () => {
    const flat = [...Array(30)].map((_, i) => 100 + (i % 2)); // the band is wider than the prices, both ways
    const b = buildFinanceArtifacts(lineOf(flat, 0, ["bollinger", "sma20"]));
    const spec = b.chart.spec;
    const points = (svg: string, cls: string) =>
      [...svg.matchAll(new RegExp(`class="${cls}" points="([^"]*)"`, "g"))].map((m) =>
        m[1]!.split(" ").map((p) => p.split(",").map(Number) as [number, number]),
      );
    const svg = chartSvg(spec);
    const [upper, lower] = points(svg, "line band-edge") as [[number, number][], [number, number][]];
    const [middle, average] = points(svg, "line overlay");
    const price = points(svg, "line")[0]!;
    expect(upper).toHaveLength(11);
    // Above, between and below, at the days' own places, inside the drawing (its title above, the days' names under it).
    const x = price.slice(19).map((p) => p[0]);
    for (const line of [upper, middle!, lower]) expect(line.map((p) => p[0])).toEqual(x);
    upper.forEach((p, i) => {
      expect(p[1]).toBeLessThan(Math.min(...price.map((q) => q[1])));
      expect(p[1]).toBeGreaterThanOrEqual(40);
      expect(lower[i]![1]).toBeGreaterThan(Math.max(...price.map((q) => q[1])));
      expect(lower[i]![1]).toBeLessThanOrEqual(356);
      // One axis: the middle is half way, as its value is.
      expect(Math.abs((p[1] + lower[i]![1]) / 2 - middle![i]![1])).toBeLessThan(0.02);
    });
    // The area is exactly between the two edges, and the 20-day average on top of the middle line.
    expect(points(svg, "band")).toEqual([[...upper, ...[...lower].reverse()]]);
    expect(average).toEqual(middle);
    const looks = [
      ...svg.matchAll(/<(?:polygon|polyline|rect) class="(band|line band-edge|line overlay|key)"[^>]*>/g),
    ];
    const [area, up, low, mid, key, averageLine] = looks.map((m) => m[0]);
    const width = (el: string) => Number(/stroke-width="([^"]*)"/.exec(el)![1]);
    // No colour of its own: the text's, in light and dark; told apart by being filled.
    for (const el of [area, key]) expect(el).toMatch(/fill="currentColor" fill-opacity="0?\.\d+"/);
    for (const el of [up, low, mid]) {
      expect(el).toContain('stroke="currentColor"');
      expect(el).not.toContain("stroke-dasharray");
    }
    expect(width(up!)).toBe(width(low!));
    expect(width(mid!)).toBeLessThan(width(up!));
    expect(width(up!)).toBeLessThan(width(averageLine!));
    // A masked number is a gap of that line, and of the area; the rest stays where it is.
    const o = spec.overlays![0]!;
    const masked = o.band!.upper.map((v, i) => (i === 25 ? null : v));
    const cut = chartSvg({ ...spec, overlays: [{ ...o, band: { ...o.band!, upper: masked } }] });
    expect(points(cut, "line band-edge")).toEqual([upper.toSpliced(6, 1), lower]);
    expect(points(cut, "band")[0]).toHaveLength(20);
    expect(cut).toContain(
      `${spec.labels[25]}\nTEST: ${flat[25]} USD\n볼린저(20, 2σ): 가운데 100.5 · 아래 99.5 USD</title>`,
    );
    expect(cut).not.toMatch(/NaN|null|undefined/);
  });

  it("C1, C6: the MACD panel: two lines and grey bars from a darker zero line, its axis with 0, one name for each in its legend", () => {
    type Pane = NonNullable<FinanceChartSpec["panes"]>[number];
    const drawn = (closes: number[]) => {
      const b = buildFinanceArtifacts(lineOf(closes, 0, ["macd"]));
      const pane = b.chart.spec.panes![0] as Extract<Pane, { kind: "macd" }>;
      const svg = /<g class="pane">.*<\/g>/s.exec(chartSvg(b.chart.spec))![0];
      const num = (el: string, name: string) => Number(new RegExp(` ${name}="([^"]*)"`).exec(el)![1]);
      const lines = svg.match(/<line x1[^>]*>/g)!; // the grid, the darker line last
      const zero = num(svg.match(/<line class="zero"[^>]*>/)![0], "y1");
      const ticks = [...svg.matchAll(/<text x="66" y="([\d.]+)"[^>]*>([^<]*)<\/text>/g)].map((m) => ({
        y: Number(m[1]) - 4,
        v: Number(m[2]!.replace(/,/g, "")),
      }));
      return { pane, svg, num, lines, zero, ticks };
    };
    const up = [...Array(40)].map((_, i) => 100 + i * i); // every value above 0
    const down = up.map((v) => 3000 - v); // below it
    const both = [...Array(60)].map((_, i) => 100 + 10 * Math.sin(i / 5));
    for (const closes of [up, down, both]) {
      const { pane, svg, num, lines, zero, ticks } = drawn(closes);
      expect(ticks.length).toBeGreaterThanOrEqual(3);
      expect(ticks.find((t) => t.v === 0)!.y).toBeCloseTo(zero, 1);
      // Every value at its height, between the first and the last tick: the axis is a straight one.
      const [a, z] = [ticks[0]!, ticks.at(-1)!];
      const y = (v: number) => a.y + ((v - a.v) / (z.v - a.v)) * (z.y - a.y);
      const [top, bottom] = [Math.min(a.y, z.y), Math.max(a.y, z.y)];
      expect([top, bottom]).toEqual([440, 540]);
      const polylines = svg.match(/<polyline class="line macd"[^>]*>/g)!;
      pane.series.slice(0, 2).forEach((s, i) => {
        const points = /points="([^"]*)"/.exec(polylines[i]!)![1]!.split(" ");
        expect(points).toHaveLength(closes.length);
        points.forEach((p, at) => {
          const got = Number(p.split(",")[1]);
          expect(Math.abs(got - y(s.values[at]!))).toBeLessThan(0.02);
          expect(got).toBeGreaterThanOrEqual(top);
          expect(got).toBeLessThanOrEqual(bottom);
        });
      });
      const bars = svg.match(/<rect class="macd-bar"[^>]*>/g)!;
      expect(bars).toHaveLength(closes.length);
      bars.forEach((bar, at) => {
        const v = pane.series[2]!.values[at]!;
        const [from, to] = [num(bar, "y"), num(bar, "y") + num(bar, "height")];
        // A value above 0 stands on the zero line, one below hangs from it.
        expect(Math.abs((v >= 0 ? to : from) - zero)).toBeLessThan(0.02);
        expect(Math.abs((v >= 0 ? from : to) - y(v))).toBeLessThan(0.02);
      });
      // Told apart without colour: the line is whole, the signal dashed, the bars filled in neither candle colour.
      expect(polylines.map((p) => p.includes("stroke-dasharray"))).toEqual([false, true]);
      expect(new Set(polylines.map((p) => /stroke="([^"]*)"/.exec(p)![1])).size).toBe(2);
      for (const bar of bars) expect(bar).toContain('fill="#888"');
      expect(lines.every((l) => l.includes('stroke="#8884"'))).toBe(true);
      expect(svg).not.toContain("#d9443a");
      // The legend: right of the panel's name, each with its look, inside the drawing.
      const legend = [...svg.matchAll(/<text x="([\d.]+)" y="432" font-size="12">([^<]*)<\/text>/g)];
      expect(legend.map((m) => m[2])).toEqual(["MACD(12, 26, 9) · USD", "선", "신호선", "막대"]);
      expect(svg.match(/<line class="key"[^>]*>/g)!.map((k) => k.includes("stroke-dasharray"))).toEqual([
        false,
        true,
      ]);
      expect(Number(legend.at(-1)![1])).toBeLessThan(744 - 24);
      expect(Number(legend[1]![1])).toBeGreaterThan(300);
    }
  });

  it("C1, C6, C22: in every basis the MACD panel is the same, in the stock's own currency, and follows the zoom", async () => {
    for (const [symbol, currency, own] of [
      ["AAPL", "KRW", "USD"],
      ["005930", "USD", "KRW"],
    ] as const) {
      const b = buildFinanceArtifacts(
        await dataset({ symbols: [symbol], currency, indicators: ["macd", "rsi14"] }),
      );
      const spec = b.chart.spec;
      expect(b.table.data.columns.filter((c) => c.startsWith("MACD"))).toEqual(MACD); // no converted column
      const html = chartPage(b.chart.title, spec);
      const view = (si: number, zi: number) =>
        html.slice(html.indexOf(`class="cv v${si} z${zi}"`)).split('<div class="cv ')[0]!;
      const panel = (v: string) => /<g class="pane i1">.*?<\/g>/s.exec(v)![0];
      for (const [zi, z] of zoomWindows(spec).entries()) {
        expect(noTips(panel(view(1, zi)))).toBe(noTips(panel(view(0, zi))));
        expect(panel(view(0, zi))).toContain(`>MACD(12, 26, 9) · ${own}</text>`);
        const days = spec.labels.length - z.start;
        expect(panel(view(0, zi)).match(/class="macd-bar"/g)).toHaveLength(days);
        for (const si of [0, 1]) {
          // What the first day of the window says: that day's cells, with their own currency in both bases.
          const row = b.table.data.rows.findIndex((r) => r[0] === spec.labels[z.start]);
          const [line, signal, bar] = macdCells(b)[row]!.map((v) => exactNumber(v as number));
          expect(
            /<title>([^<]*)<\/title>/
              .exec(panel(view(si, zi)))![1]!
              .split("\n")
              .at(-1),
          ).toMatch(`MACD(12, 26, 9): 선 ${line} · 신호선 ${signal} · 막대 ${bar} ${own}`);
        }
      }
    }
  });

  it("C1, C6: the panel follows the zoom, is the same in every basis, and the download has both drawings", async () => {
    const b = buildFinanceArtifacts(await dataset({ symbols: ["AAPL"], currency: "KRW", ...RSI }));
    const spec = b.chart.spec;
    expect(spec.seriesLabel).toBe("원화 기준");
    const html = chartPage(b.chart.title, spec);
    expect(html).not.toMatch(/<script/i);
    const view = (si: number, zi: number) =>
      html.slice(html.indexOf(`class="cv v${si} z${zi}"`)).split('<div class="cv ')[0]!;
    const panel = (v: string) => /<g class="pane[^"]*">[^]*?<\/g>/.exec(v)![0].replace("pane i0", "pane");
    for (const [zi, z] of zoomWindows(spec).entries()) {
      const n = spec.labels.length - z.start;
      expect(panel(view(0, zi)).match(/class="hit"/g), z.label).toHaveLength(n);
      expect(noTips(panel(view(1, zi)))).toBe(noTips(panel(view(0, zi))));
      expect(view(1, zi)).not.toBe(view(0, zi));
      expect(view(0, zi)).toContain('viewBox="0 0 760 560"');
    }
    const svg = chartSvg(spec);
    expect(svg.match(/<svg/g)).toHaveLength(1);
    expect(panel(svg)).toBe(panel(view(0, 0)));
    expect(panel(svg).match(/class="guide"/g)).toHaveLength(2);
    expect(svg).toContain("출처 AAPL: Yahoo Finance");
    // The price drawing is the one without a panel, line for line (only the height differs).
    const plain = { ...spec };
    delete plain.panes;
    expect(
      noTips(svg)
        .replace(/<g class="pane">[^]*?<\/g>/, "")
        .split(/viewBox="[^"]*"/)[1]!
        .split('<text x="8"')[0],
    ).toBe(
      noTips(chartSvg(plain))
        .split(/viewBox="[^"]*"/)[1]!
        .split('<text x="8"')[0],
    );
  });

  it("C9: the value with its computed label passes the source check; a figure without one is flagged", async () => {
    const b = buildFinanceArtifacts(
      await dataset({ symbols: ["AAPL"], indicators: ["bollinger", "sma20", "rsi14", "macd"] }),
    );
    const output = finalize(FINANCE_CHART_TOOL.name, b.summary);
    const label = "Yahoo Finance (Agent Lee 계산) · 2026-11-13 16:00 ET 계산값";
    expect((output.sources as { label: string }[]).filter((s) => s.label === label)).toHaveLength(1);
    const note = (text: string) =>
      financeNote(
        [
          { type: "tool_call", id: "c1", name: "mcp__agentlee__finance_chart", input: {} },
          { type: "tool_result", callId: "c1", output },
          { type: "text", text },
        ] as MessagePart[],
        undefined,
      );
    const item = (
      b.summary as {
        items: Record<
          "rsi14" | "sma20" | "macd" | "macdSignal" | "bollingerUpper" | "bollingerLower",
          { value: number }
        >[];
      }
    ).items[0]!;
    expect(note(`AAPL의 RSI(14)는 ${item.rsi14.value}예요 (${label}).`)!.missing).toEqual([]);
    expect(note(`AAPL의 20일 이동평균은 ${item.sma20.value}달러예요 (${label}).`)!.missing).toEqual([]);
    const macd = `MACD는 ${item.macd.value}달러, 신호선은 ${item.macdSignal.value}달러예요`;
    expect(note(`AAPL의 ${macd} (${label}).`)!.missing).toEqual([]);
    expect(note(`AAPL의 ${macd}.`)!.missing).toEqual(["source", "as_of"]);
    const band = `볼린저 밴드는 위 ${item.bollingerUpper.value}달러, 아래 ${item.bollingerLower.value}달러예요`;
    expect(note(`AAPL의 ${band} (${label}).`)!.missing).toEqual([]);
    expect(note(`AAPL의 ${band}.`)!.missing).toEqual(["source", "as_of"]);
    expect(note(`AAPL의 20일 이동평균은 ${item.sma20.value}달러예요.`)!.missing).toEqual(["source", "as_of"]);
    expect(note("AAPL은 RSI가 70을 넘으면 과매수예요.")!.missing).toEqual(["source", "as_of"]);
  });

  describe("RSI under a comparison: one panel, a line a symbol (C17)", () => {
    const FIVE = ["005930", "000660", "005380", "AAPL", "NVDA"];
    type Pane = NonNullable<FinanceChartSpec["panes"]>[number];
    const panesOf = (b: BuiltArtifacts): Pane[] => b.chart.spec.panes ?? [];
    /** The RSI(14) cells of the table by symbol and day. */
    const cells = (b: BuiltArtifacts) => {
      const [dates, symbols, values] = ["날짜", "종목", "RSI(14)"].map((name) => column(b, name));
      return new Map(
        dates!.map((d, i) => [`${String(symbols![i])} ${String(d)}`, values![i] as number | null]),
      );
    };
    const built = async (input: ChartInput, now = SATURDAY) =>
      buildFinanceArtifacts(await dataset(input, now));
    /** The colours of the lines over the price and of the panel's, in the order they are drawn. */
    const strokes = (svg: string, cls: string) =>
      [...svg.matchAll(new RegExp(`<polyline class="${cls}"[^>]* stroke="([^"]*)"`, "g"))].map((m) => m[1]!);
    const points = (svg: string) =>
      [...svg.matchAll(/<polyline class="line rsi" points="([^"]*)"/g)].map(
        (m) => m[1]!.split(" ").filter(Boolean).length,
      );
    const dots = (svg: string) =>
      [...svg.matchAll(/<circle class="dot rsi"[^>]* fill="([^"]*)"/g)].map((m) => m[1]!);
    /** A symbol of fixed closes, `step` days apart from day `at` on; the first `before` of them are not shown. */
    const symbolOf = (symbol: string, closes: number[], { at = 0, step = 1, before = 0 } = {}) => {
      const rows = closes.map((c, i) => priceRow(day(at + i * step), c));
      return {
        symbol,
        market: "US" as const,
        currency: "USD",
        rows: rows.slice(before),
        earlier: rows.slice(0, before),
      };
    };
    const compareOf = (...symbols: ReturnType<typeof symbolOf>[]) => ({
      kind: "compare" as const,
      indicators: ["rsi14"],
      range: "6mo" as const,
      currency: undefined,
      fx: undefined,
      symbols,
    });
    const wave = (n: number, by = 3) => [...Array(n)].map((_, i) => 100 + ((i * by) % 7));

    it.each(["KRW", "USD"] as const)(
      "C1, C2, C9: three Korean and two US symbols over a year, %s first: the returns as without it, five lines in their symbols' colours, every point a table cell",
      async (currency) => {
        const [plain, rsi] = [
          await asked({ symbols: FIVE, range: "1y", currency }),
          await asked({ symbols: FIVE, range: "1y", currency, ...RSI }),
        ];
        if (!plain.r.ok || !rsi.r.ok) throw new Error("no data");
        expect([plain.urls.length, rsi.urls.length]).toEqual([21, 32]);
        const [without, b] = [buildFinanceArtifacts(plain.r.data), buildFinanceArtifacts(rsi.r.data)];
        const { panes, notes, title, ...rest } = b.chart.spec;
        const { notes: notesBefore, title: titleBefore, ...before } = without.chart.spec;
        expect(rest).toEqual(before);
        expect([titleBefore, title]).toEqual([
          `${FIVE.join(", ")} 1년 수익률 비교`,
          `${FIVE.join(", ")} 1년 수익률 비교·RSI`,
        ]);
        expect(notes!.slice(0, -1)).toEqual(notesBefore);
        const from = rsi.r.data.kind === "compare" && rsi.r.data.symbols.map((s) => s.earlier![0]!.date);
        expect(notes!.at(-1)).toBe(
          `RSI(14): 서버가 일봉 종가로 계산(와일더 방식, 소수점 아래 2자리) — 계산에 쓴 이력 ${FIVE.map((s, i) => `${s} ${(from as string[])[i]}`).join(", ")}부터.`,
        );
        // One panel: every point is that symbol's cell of that day, every cell a point; no row that day, no value.
        expect(panes!.map((p) => [p.kind, p.label, p.series.map((s) => s.name)])).toEqual([
          ["rsi", "RSI(14)", FIVE],
        ]);
        const table = cells(b);
        expect([...table.values()].every((v) => typeof v === "number")).toBe(true);
        const drawn = panes![0]!.series.flatMap((s) =>
          s.values.flatMap((v, i) => (v === null ? [] : [[`${s.name} ${rest.labels[i]}`, v] as const])),
        );
        expect(new Map(drawn)).toEqual(table);
        // The table is the one without it, a column more.
        const at = without.table.data.columns.indexOf("출처");
        expect(b.table.data.columns).toEqual(without.table.data.columns.toSpliced(at, 0, "RSI(14)"));
        expect(b.table.data.rows.map((r) => r.toSpliced(at, 1))).toEqual(without.table.data.rows);
        // Each symbol in one colour, in every basis and zoom.
        const views = chartPage(title!, b.chart.spec).split('<div class="cv ').slice(1);
        expect(views).toHaveLength(6);
        for (const svg of [chartSvg(b.chart.spec), ...views]) {
          const lines = strokes(svg, "line");
          expect(new Set(lines).size).toBe(5);
          expect(strokes(svg, "line rsi")).toEqual(lines);
          expect(dots(svg)).toEqual([]);
        }
        expect(chartIndicators(b.chart.spec)).toEqual(["RSI(14)"]);
        // Stored whole, well under the limit of 512 KiB each.
        const stored = [
          encodeBody("chart", { chart: b.chart.spec }, FinanceChartSpec).content,
          encodeBody("table", { table: b.table.data }).content,
        ];
        expect(JSON.parse(stored[0]!)).toEqual(b.chart.spec);
        for (const text of stored) expect(Buffer.byteLength(text)).toBeLessThan(300 * 1024);
      },
    );

    it("C1, C2: a symbol's RSI is the one of its own chart, whatever the basis, the other symbols and their order", async () => {
      const b = await built({ symbols: FIVE, range: "3mo", ...RSI });
      const table = cells(b);
      let compared = 0;
      for (const symbol of FIVE)
        for (const [key, v] of cells(await built({ symbols: [symbol], range: "3mo", ...RSI }))) {
          expect(table.get(key), key).toBe(v);
          compared++;
        }
      expect(compared).toBe(table.size);
      expect(compared).toBeGreaterThan(250);
      expect(cells(await built({ symbols: [...FIVE].reverse(), range: "3mo", ...RSI }))).toEqual(table);
      const usd = await built({ symbols: FIVE, range: "3mo", currency: "USD", ...RSI });
      expect(panesOf(usd)).toEqual(panesOf(b));
      expect(usd.chart.spec.series).not.toEqual(b.chart.spec.series);
      // What the model gets: each symbol's own last value, computed by the server.
      const { items } = b.summary as { items: { symbol: string; lastDate: string; rsi14: object }[] };
      expect(items.map((x) => [x.symbol, x.rsi14])).toEqual(
        FIVE.map((s, i) => [
          s,
          expect.objectContaining({
            value: table.get(`${s} ${items[i]!.lastDate}`),
            kind: "computed",
            source: `${s.startsWith("0") ? "네이버 증권" : "Yahoo Finance"} (Agent Lee 계산)`,
          }),
        ]),
      );
    });

    it("C3: a day only one market traded has no value of the other, the line goes on over it, no dot on the day between two holidays, and none is called short", async () => {
      // Labour Day (Friday 05-01) and Children's Day (Tuesday 05-05): Korea closed, the US open; Good Friday (04-03)
      // the other way round. Monday 05-04 stands between the two.
      const b = await built(
        { symbols: ["005930", "AAPL"], range: "3mo", ...RSI },
        Date.parse("2026-06-13T10:00:00+09:00"),
      );
      const { labels, notes, series } = b.chart.spec;
      const at = (d: string) => panesOf(b)[0]!.series.map((s) => typeof s.values[labels.indexOf(d)]);
      expect(at("2026-05-01")).toEqual(["object", "number"]);
      expect(at("2026-05-04")).toEqual(["number", "number"]);
      expect(at("2026-05-05")).toEqual(["object", "number"]);
      expect(at("2026-04-03")).toEqual(["number", "object"]);
      for (const [i, s] of panesOf(b)[0]!.series.entries())
        expect(s.values.map((v) => v === null)).toEqual(series[i]!.values.map((v) => v === null));
      const svg = chartSvg(b.chart.spec);
      expect(dots(svg)).toEqual([]);
      expect(points(svg)).toEqual(
        panesOf(b)[0]!.series.map((s) => s.values.filter((v) => v !== null).length),
      );
      expect(notes!.join()).not.toContain("모자라");
      // One symbol's own chart keeps its rule: a value alone between two gaps has its dot (above, C15).
    });

    it("C3: a dot only where a line has one value in the view: one in all, or one left after the zoom", () => {
      const spec = buildFinanceArtifacts(
        compareOf(
          symbolOf("FULL", wave(60)),
          symbolOf("ENDS", wave(33, 4)), // its last day is the first one of the last month
          symbolOf("ONE", wave(15, 5)), // the 15th close is its first value and its last
          symbolOf("GAPS", wave(30, 2), { step: 2 }), // every value alone between two days without one
        ),
      ).chart.spec;
      expect(zoomWindows(spec).map((z) => [z.label, z.start])).toEqual([
        ["전체", 0],
        ["1개월", 32],
      ]);
      const [all, month] = chartPage("t", spec).split('<div class="cv ').slice(1);
      const colours = strokes(all!, "line");
      expect(points(all!)).toEqual([46, 19, 1, 16]);
      expect(dots(all!)).toEqual([colours[2]]);
      expect(points(month!)).toEqual([28, 1, 0, 14]);
      expect(dots(month!)).toEqual([colours[1]]);
    });

    it("C1: a comparison of one symbol has its RSI as its price line does", async () => {
      const [b, line] = [
        await built({ symbols: ["AAPL"], chart: "compare", range: "1mo", ...RSI }),
        await built({ symbols: ["AAPL"], range: "1mo", ...RSI }),
      ];
      expect(panesOf(b)).toEqual(panesOf(line));
      const pane = (x: BuiltArtifacts) => noTips(/<g class="pane">.*<\/g>/s.exec(chartSvg(x.chart.spec))![0]);
      expect(pane(b)).toBe(pane(line));
    });

    it("C4: the symbols that are short of history share one line; the others are drawn, null for the model; none at all: no panel", () => {
      const said = (...symbols: ReturnType<typeof symbolOf>[]) => {
        const b = buildFinanceArtifacts(compareOf(...symbols));
        encodeBody("chart", { chart: b.chart.spec }, FinanceChartSpec);
        const items = (b.summary as { items: { rsi14: { value: number | null } }[] }).items;
        return { b, notes: b.chart.spec.notes!.slice(1), last: items.map((x) => x.rsi14.value) };
      };
      const full = symbolOf("FULL", wave(230), { at: -200, before: 200 });
      const late = symbolOf("LATE", wave(30, 4)); // no day before the first one shown
      const new_ = symbolOf("NEW", wave(10), { at: 20 });
      const some = said(full, late, new_);
      const since = (rest: string) =>
        `RSI(14): 서버가 일봉 종가로 계산(와일더 방식, 소수점 아래 2자리) — 계산에 쓴 이력 ${rest}부터.`;
      expect(some.notes).toEqual([
        since(`FULL ${day(-200)}, LATE ${day(0)}`),
        "RSI(14)를 계산할 이력이 모자라 빈칸이 있어요: LATE 앞쪽 14거래일, NEW 전체.",
      ]);
      expect(some.last).toEqual([expect.any(Number), expect.any(Number), null]);
      expect(panesOf(some.b)[0]!.series.map((s) => s.values.filter((v) => v !== null).length)).toEqual([
        30, 16, 0,
      ]);
      expect(points(chartSvg(some.b.chart.spec))).toEqual([30, 16, 0]);
      expect(indicatorsTold("compare", some.b.chart.spec)).toBe("RSI(14) under the returns, a line a symbol");
      // The first symbol being the short one changes nothing for the others.
      expect(said(new_, full).notes).toEqual([
        since(`FULL ${day(-200)}`),
        "RSI(14)를 계산할 이력이 모자라 빈칸이 있어요: NEW 전체.",
      ]);
      const none = said(new_, symbolOf("OLD", wave(14)));
      expect(none.notes).toEqual(["RSI(14)를 계산할 이력이 모자라 빈칸이 있어요: NEW 전체, OLD 전체."]);
      expect([none.b.chart.spec.panes, none.last]).toEqual([undefined, [null, null]]);
      expect(cells(none.b).size).toBe(24);
      expect(indicatorsTold("compare", none.b.chart.spec)).toBe("");
      // Five of the longest names the tool takes, all short: still one line the store takes.
      const long = said(...[1, 2, 3, 4, 5].map((i) => symbolOf(`ABCDEFGH-${i}`, wave(30))));
      expect(long.notes).toHaveLength(2);
      for (const n of long.notes) expect(n.length).toBeLessThan(300);
    });

    it("C1: a running last day is named at its own symbol only, over the returns and in the panel", () => {
      const ds = compareOf(symbolOf("DONE", wave(30)), symbolOf("RUNS", wave(30, 4)));
      const last = ds.symbols[1]!.rows.at(-1)!;
      const now = `${last.date} 10:12 ET 장중 (지연)`;
      Object.assign(last.meta, { kind: "intraday", delayed: true, label: `Yahoo Finance · ${now}` });
      const b = buildFinanceArtifacts(ds);
      expect(panesOf(b)[0]!.series.map((s) => s.asOf?.at(-1))).toEqual([undefined, now]);
      const [one, two] = ["DONE", "RUNS"].map((s) => cells(b).get(`${s} ${last.date}`));
      expect(chartSvg(b.chart.spec)).toContain(
        `\nDONE RSI(14): ${one}\nRUNS RSI(14): ${two} · ${now}</title>`,
      );
    });

    it("C6: whichever symbol's required request fails is the call's failure; the Korean trade check alone is not", async () => {
      const fixture = fixtureFinanceWorker(() => SATURDAY);
      const failing = async (part: string) => {
        const svc = new FinanceService(
          async (job, proxy) =>
            job.steps.some((s) => s.url.includes(part))
              ? { ok: true, responses: [{ status: 500, contentType: "application/json", body: "{}" }] }
              : fixture(job, proxy),
          async () => ({ url: "http://127.0.0.1:9", port: 9 }),
          { now: () => SATURDAY },
        );
        const input: ChartInput = { symbols: ["AAPL", "005930", "NVDA"], range: "1mo", ...RSI };
        const r = await fetchDataset(input, run(svc), () => true, SATURDAY);
        return r.ok ? "ok" : r.code;
      };
      for (const part of ["AAPL?range=1y", "005930/price", "NVDA?range=1mo", "NVDA?range=1y", "KRW%3DX"])
        expect(await failing(part), part).toBe("finance_http_error");
      expect(await failing("005930/basic")).toBe("ok");
    });
  });
});
