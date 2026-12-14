import { describe, expect, it } from "vitest";
import {
  ARTIFACT_CHART_READY_MESSAGE,
  ChartSpec,
  chartShapeOk,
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
  rangeStart,
  type BuiltArtifacts,
  type ChartInput,
  type FinanceDataset,
} from "../src/finance/chart.js";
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
