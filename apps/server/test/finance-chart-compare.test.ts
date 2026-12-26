import { describe, expect, it } from "vitest";
import { chartIndicators, FinanceChartSpec } from "@agentlee/shared";
import { encodeBody } from "../src/artifacts/store.js";
import { chartPage, chartSvg, zoomWindows } from "../src/artifacts/serve.js";
import {
  buildFinanceArtifacts,
  fetchDataset,
  indicatorsTold,
  type BuiltArtifacts,
  type ChartInput,
} from "../src/finance/chart.js";
import { FinanceService } from "../src/finance/service.js";
import { fixtureFinanceWorker } from "../src/runtime/fake-finance.js";
import {
  asked,
  column,
  dataset,
  day,
  noTips,
  priceRow,
  run,
  SATURDAY,
} from "./helpers/finance-chart-data.js";

/**
 * The indicators under a comparison of several symbols (#402): the calculation and the drawing, without an app. One
 * symbol's are in `finance-chart.test.ts`.
 */

const RSI = { indicators: ["rsi14"] };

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
  const built = async (input: ChartInput, now = SATURDAY) => buildFinanceArtifacts(await dataset(input, now));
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
    expect(points(svg)).toEqual(panesOf(b)[0]!.series.map((s) => s.values.filter((v) => v !== null).length));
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
    expect(chartSvg(b.chart.spec)).toContain(`\nDONE RSI(14): ${one}\nRUNS RSI(14): ${two} · ${now}</title>`);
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
