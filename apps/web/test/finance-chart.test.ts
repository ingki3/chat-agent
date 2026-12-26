import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider, QueryObserver, onlineManager } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_CHART_READY_MESSAGE,
  CHART_PANE_HEIGHT,
  textWidth,
  type ChartSpec,
  type FinanceChartSpec,
  type PublicPart,
} from "@agentlee/shared";
import { Parts } from "../src/chat/Parts.js";
import { autoShowRef, chartFrameHeight, chartOf, isChartReady } from "../src/chat/finance-chart.js";
import { Rounds, backIntoView, countingFetch, nextGeneration, readFresh, waitersOn } from "../src/rounds.js";

/**
 * The finance chart in an answer (#306): the table part names the chart `finance_chart` made (ids only); the screen
 * shows that exact version's server-drawn page in the sandboxed frame above the table, and the run never leaves the
 * chat for these two artifacts.
 */

const SPEC: ChartSpec = {
  type: "candle",
  title: "NVDA 3개월 캔들 차트",
  unit: "USD",
  labels: ["2026-11-12", "2026-11-13"],
  series: [
    {
      name: "NVDA",
      values: [11, 10],
      ohlc: [
        [10, 12, 9, 11],
        [11, 11, 9, 10],
      ],
      volume: [5, 0],
    },
  ],
  sources: ["NVDA: Yahoo Finance · 2026-11-12 ~ 2026-11-13 16:00 ET 종가"],
};

describe("finance cards never open by themselves (#306 review P1·P2)", () => {
  const card = (artifactId: string, finance?: true): PublicPart => ({
    type: "artifact_ref",
    artifactId,
    version: 1,
    ...(finance ? { finance } : {}),
  });
  it("cards the server marked as finance are skipped from the first card on, whatever tool ended first", () => {
    // Another tool ended first: its tool_end brought the finance cards before any finance result or table part.
    const parts: PublicPart[] = [
      { type: "tool_call", id: "c1", name: "mcp__agentlee__finance_chart", input: {} },
      { type: "tool_call", id: "c2", name: "mcp__agentlee__web_search", input: {} },
      { type: "tool_result", callId: "c2", output: { n: 1 } },
      card("T", true),
      card("C", true),
    ];
    expect(autoShowRef(parts)).toBeUndefined();
    // An ordinary card of the same run still opens by itself (#172), even after the finance ones.
    expect(autoShowRef([...parts, card("X")])).toEqual(card("X"));
    expect(autoShowRef([card("X"), card("T", true)])).toEqual(card("X"));
  });
});

describe("the chart above the finance table (#306)", () => {
  const table: PublicPart = {
    type: "table",
    columns: [{ key: "c0", label: "날짜" }],
    rows: [{ c0: "2026-11-13" }],
    artifactId: "T",
    artifactVersion: 1,
    chart: { artifactId: "C", version: 1 },
  };
  const render = () =>
    renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          QueryClientProvider,
          { client: new QueryClient() },
          createElement(Parts, { parts: [table] }),
        ),
      ),
    );

  it("before its first round's own read is in: no frame, no table rows, no way to the chart's page", () => {
    const html = render();
    expect(html).toContain('data-testid="finance-chart-checking"');
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("크게 보기");
    expect(html).toContain("표로 보기");
    // The answer's rows are never shown from the message as they are (the table is read again first).
    expect(html).not.toContain("2026-11-13");
    expect(html).not.toContain('data-testid="table-part"');
  });

  it("only the chart page's own message counts as loaded", () => {
    expect(isChartReady({ type: ARTIFACT_CHART_READY_MESSAGE })).toBe(true);
    expect(isChartReady({ type: ARTIFACT_CHART_READY_MESSAGE, x: 1 })).toBe(false);
    expect(isChartReady({ type: "agentlee:escape" })).toBe(false);
    expect(isChartReady(ARTIFACT_CHART_READY_MESSAGE)).toBe(false);
  });

  it("a table part without a chart is the plain table, as before (#31)", () => {
    const { chart: _chart, ...plain } = table as Extract<PublicPart, { type: "table" }>;
    void _chart;
    const html = renderToStaticMarkup(createElement(Parts, { parts: [plain] }));
    expect(html).toContain('data-testid="table-part"');
    expect(html).not.toContain("finance-chart");
  });

  it("the table shows every digit of each value — no rounding to 6 decimals, an exponent kept as it is (#306)", () => {
    const html = renderToStaticMarkup(
      createElement(Parts, {
        parts: [
          {
            type: "table",
            columns: [{ key: "c0", label: "값" }],
            rows: [{ c0: 1e-13 }, { c0: 0.1234567891 }, { c0: 1234567.5 }, { c0: -2.5e21 }],
          },
        ],
      }),
    );
    expect(html).toContain('<td class="num">1e-13</td>');
    expect(html).toContain('<td class="num">0.1234567891</td>');
    expect(html).toContain('<td class="num">1,234,567.5</td>');
    expect(html).toContain('<td class="num">-2.5e+21</td>');
  });

  it("chartOf reads only a chart that fits its labels; the frame's height grows with the width and the lines", () => {
    expect(chartOf(JSON.stringify(SPEC))).toEqual(SPEC);
    expect(chartOf("{")).toBeUndefined();
    expect(
      chartOf(JSON.stringify({ ...SPEC, series: [{ ...SPEC.series[0]!, volume: [1] }] })),
    ).toBeUndefined();
    const narrow = chartFrameHeight(SPEC, 360);
    const wide = chartFrameHeight(SPEC, 760);
    expect(wide).toBeGreaterThan(narrow);
    // The drawing (760×420 scaled) fits: at least its height plus the page's padding.
    expect(wide).toBeGreaterThanOrEqual(Math.ceil(((760 - 32) * 420) / 760) + 32);
    const more = { ...SPEC, notes: ["가".repeat(200)] };
    expect(chartFrameHeight(more, 360)).toBeGreaterThan(narrow + 18 * 3);
  });

  it("lines over the price (#402) are read and take no height of their own; one that does not fit is a notice", () => {
    const plain: ChartSpec = {
      ...SPEC,
      type: "line",
      series: [{ name: SPEC.series[0]!.name, values: SPEC.series[0]!.values }],
    };
    const over = (o: object) =>
      chartOf(
        JSON.stringify({
          ...plain,
          overlays: [{ name: "20일 이동평균", style: "solid", values: [null, 5], ...o }],
        }),
      );
    // … but for its button's row (36px and 8px under it).
    for (const width of [360, 760])
      expect(chartFrameHeight(over({})!, width)).toBe(chartFrameHeight(plain, width) + 44);
    // The note under four indicators on a phone: three lines as estimated, four with a slightly wider system font.
    const note =
      "20일 이동평균·50일 이동평균·200일 이동평균·RSI(14): 서버가 일봉 종가로 계산(이동평균: 단순 평균, 소수점 아래 4자리; RSI: 와일더 방식, 소수점 아래 2자리) — 계산에 쓴 이력 2025-09-08부터.";
    expect(
      chartFrameHeight({ ...plain, notes: [note] }, 386) - chartFrameHeight({ ...plain, notes: [] }, 386),
    ).toBe(4 + 4 * 18);
    expect(over({ values: [5] })).toBeUndefined();
    // A band (#402): one line with two edges, one button; cut edges are a notice too.
    const band = { upper: [null, 6], lower: [null, 4] };
    expect(over({ band })!.overlays![0]!.band).toEqual(band);
    for (const width of [360, 760])
      expect(chartFrameHeight(over({ band })!, width)).toBe(chartFrameHeight(plain, width) + 44);
    for (const cut of [{ upper: [6] }, { lower: [4] }, { lower: undefined }])
      expect(over({ band: { ...band, ...cut } })).toBeUndefined();
    expect(over({ style: "later" })).toBeUndefined();
  });

  it("a chart with an RSI panel (#402) is read, its frame taller by the panel; one that does not fit is a notice", () => {
    const line = { name: SPEC.series[0]!.name, values: SPEC.series[0]!.values };
    const plain: ChartSpec = { ...SPEC, type: "line", series: [line] };
    const pane = (values: unknown[]) => ({
      ...plain,
      panes: [{ kind: "rsi", label: "RSI(14)", series: [{ name: "NVDA", values }] }],
    });
    const spec = chartOf(JSON.stringify(pane([null, 61.2])))!;
    expect(spec.panes![0]!.series[0]!.values).toEqual([null, 61.2]);
    for (const width of [360, 760])
      expect(chartFrameHeight(spec, width) - chartFrameHeight(plain, width)).toBeGreaterThanOrEqual(
        Math.floor(((width - 32) * CHART_PANE_HEIGHT) / 760),
      );
    expect(chartOf(JSON.stringify(pane([61.2])))).toBeUndefined();
    expect(chartOf(JSON.stringify(pane([null, 101])))).toBeUndefined();
    // The MACD panel under it: read with its three values, and as much taller again.
    const values = [0.5, -0.25];
    const macd = {
      kind: "macd",
      label: "MACD(12, 26, 9)",
      unit: "USD",
      series: [
        { name: "선", style: "solid", values },
        { name: "신호선", style: "dash", values },
        { name: "막대", style: "bar", values },
      ],
    };
    const both = { ...pane([null, 61.2]), panes: [...pane([null, 61.2]).panes, macd] };
    const two = chartOf(JSON.stringify(both))!;
    expect(two.panes![1]).toEqual(macd);
    for (const width of [360, 760])
      expect(chartFrameHeight(two, width) - chartFrameHeight(spec, width)).toBeGreaterThanOrEqual(
        Math.floor(((width - 32) * CHART_PANE_HEIGHT) / 760),
      );
    expect(
      chartOf(JSON.stringify({ ...both, panes: [{ ...macd, series: macd.series.slice(1) }] })),
    ).toBeUndefined();
    // A comparison: a MACD panel a symbol, under RSI's or alone — also when only one symbol has enough history.
    const of = (symbol: string) => ({ ...macd, symbol });
    const five = ["005930", "000660", "005380", "AAPL", "NVDA"].map(of);
    for (const panes of [[...pane([null, 61.2]).panes, ...five], five.slice(2, 4), five.slice(3, 4)]) {
      const compared = chartOf(JSON.stringify({ ...plain, panes }))!;
      expect(compared.panes).toEqual(panes);
      for (const width of [360, 760]) {
        const row = 44; // the buttons' line: one for MACD, whatever the panels
        const more = chartFrameHeight(compared, width) - chartFrameHeight(plain, width) - row;
        expect(Math.abs(more - ((width - 32) * CHART_PANE_HEIGHT * panes.length) / 760)).toBeLessThan(2);
      }
    }
    expect(chartOf(JSON.stringify({ ...plain, panes: [...five, of("A"), of("B")] }))).toBeUndefined();
    // A panel of a later build: the whole chart is a notice, never a chart without it.
    expect(
      chartOf(JSON.stringify({ ...plain, panes: [{ kind: "later", label: "MACD", series: [] }] })),
    ).toBeUndefined();
  });
});

describe("the row of indicator buttons (#402 C22, C7)", () => {
  /** The height as the builds before the buttons count it (fixed here: `chartFrameHeight` of #436). */
  function heightBefore(spec: FinanceChartSpec, width: number): number {
    const lines = (s: string, size: number, w: number) =>
      Math.max(1, Math.ceil((textWidth(s, size) * 1.08) / Math.max(40, w)));
    const inner = Math.max(120, width - 32);
    const switches = !!spec.views?.length || (spec.type !== "bar" && spec.labels.length >= 30);
    const controls = switches ? (inner < 430 && spec.views?.length ? 68 : 34) : 0;
    const drawing = Math.ceil((inner * (420 + (spec.panes?.length ?? 0) * 140)) / 760);
    const sources = spec.sources?.length
      ? 8 + spec.sources.reduce((n, s) => n + lines(s, 12, inner - 18) * 18, 0)
      : 0;
    const notes = (spec.notes ?? []).reduce((n, s) => n + 4 + lines(s, 12, inner) * 18, 0);
    return 32 + controls + drawing + sources + notes + 12;
  }
  const labels = [...Array(120)].map((_, i) => `day ${i}`);
  const values = labels.map((_, i) => 40 + (i % 9));
  const plain: FinanceChartSpec = {
    type: "line",
    labels,
    series: [{ name: "AAPL", values }],
    seriesLabel: "원화 기준",
    views: [{ label: "달러 기준", series: [{ name: "AAPL", values }] }],
    sources: ["AAPL: 합성 자료 · 2026-05-14 ~ 2026-11-13 16:00 ET 종가"],
    notes: ["서버가 일봉 종가로 계산했어요."],
  };
  const rsi: FinanceChartSpec = {
    ...plain,
    panes: [{ kind: "rsi", label: "RSI(14)", series: [{ name: "AAPL", values }] }],
  };
  const four: FinanceChartSpec = {
    ...rsi,
    overlays: (["solid", "dash", "dot"] as const).map((style, i) => ({
      name: `${[20, 50, 200][i]}일 이동평균`,
      style,
      values,
    })),
  };

  it("the frame is taller than an earlier build's by exactly the row: 44px a line; without indicators the same", () => {
    const more = (spec: FinanceChartSpec, width: number) =>
      chartFrameHeight(spec, width) - heightBefore(spec, width);
    for (const width of [360, 760]) {
      expect(more(plain, width)).toBe(0);
      expect(more(rsi, width)).toBe(44);
    }
    expect(more(four, 360)).toBe(88);
    expect(more(four, 760)).toBe(44);
    // Every indicator: the band's button first, the MACD's last.
    const gaps = labels.map(() => null);
    const six: FinanceChartSpec = {
      ...four,
      overlays: [
        { name: "볼린저(20, 2σ)", style: "solid", values, band: { upper: values, lower: gaps } },
        ...four.overlays!,
      ],
      panes: [
        ...four.panes!,
        {
          kind: "macd",
          label: "MACD(12, 26, 9)",
          unit: "USD",
          series: (["solid", "dash", "bar"] as const).map((style) => ({ name: style, style, values })),
        },
      ],
    };
    // Three lines on a phone and two at 760px, as Chromium lays them out (2 + 3 + 1 and 5 + 1 buttons).
    expect([360, 380, 760].map((width) => more(six, width))).toEqual([132, 132, 88]);
    // A line only another basis has is counted too, once.
    const views = [{ ...plain.views![0]!, overlays: four.overlays }];
    expect(more({ ...plain, views }, 360)).toBe(more({ ...plain, views, overlays: four.overlays }, 360));
    expect(more({ ...plain, views }, 360)).toBe(88);
  });
});

describe("confirmation rounds (#306 replan RX2)", () => {
  /** A request the test answers itself. */
  const deferred = <T>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("an answer to a request of an earlier round is never the confirmation; the current round's own one is", async () => {
    const asked: ReturnType<typeof deferred<string>>[] = [];
    const r = new Rounds<string>(() => {
      const d = deferred<string>();
      asked.push(d);
      return d.promise;
    });
    r.next(); // round 1: its request on its way
    r.next(); // a trigger (focus, back into view): round 2 asks again, never reuses round 1's request
    expect(asked).toHaveLength(2);
    asked[0]!.resolve("old");
    await tick();
    expect(r.state()).toMatchObject({ confirmed: false, data: undefined, round: 2 });
    asked[1]!.resolve("new");
    await tick();
    expect(r.state()).toMatchObject({ confirmed: true, data: "new" });
    // The next round hides again until its own request is in; meanwhile the last answer is kept (for layout only).
    r.next();
    expect(r.state()).toMatchObject({ confirmed: false, data: "new" });
    asked[2]!.reject(new Error("403"));
    await tick();
    expect(r.state().confirmed).toBe(false);
    expect(r.state().error).toBeInstanceOf(Error);
  });

  it("a success in the same millisecond still counts (no clock is compared)", async () => {
    const now = Date.now;
    Date.now = () => 1_000; // every step in the same millisecond
    try {
      const r = new Rounds<number>(async () => 1);
      r.next();
      await tick();
      expect(r.state()).toMatchObject({ confirmed: true, data: 1 });
    } finally {
      Date.now = now;
    }
  });

  it("no state outside a screen: two rounds (two accounts, two screens) never share a confirmation", async () => {
    const a = new Rounds<string>(async () => "a");
    const b = new Rounds<string>(() => new Promise<string>(() => {}));
    a.next();
    b.next();
    await tick();
    expect(a.state().confirmed).toBe(true);
    expect(b.state()).toMatchObject({ confirmed: false, data: undefined });
  });
});

describe("frames follow what was confirmed, in memory (#306 review)", () => {
  it("a new generation only for a confirmed change of content hash or title; none before the first confirmation", () => {
    let g = { signature: "", generation: 0 };
    g = nextGeneration(g, "h1\u0000제목", false);
    expect(g.generation).toBe(0); // a cached, unconfirmed value never makes a frame
    g = nextGeneration(g, "h1\u0000제목", true);
    expect(g.generation).toBe(1);
    expect(nextGeneration(g, "h1\u0000제목", true)).toBe(g); // the same: the same frame
    expect(nextGeneration(g, "h1\u0000[숨김]", false)).toBe(g); // not confirmed yet: unchanged (it is hidden)
    expect(nextGeneration(g, "h1\u0000[숨김]", true).generation).toBe(2); // only the title masked: a new frame
    expect(nextGeneration(g, "h2\u0000제목", true).generation).toBe(2);
  });

  it("out → in within one observer batch (in time order) is a return into view", () => {
    expect(backIntoView(false, [{ time: 1, isIntersecting: true }])).toEqual({ out: false, back: false });
    expect(
      backIntoView(false, [
        { time: 2, isIntersecting: true },
        { time: 1, isIntersecting: false },
      ]),
    ).toEqual({ out: false, back: true });
    expect(backIntoView(true, [{ time: 5, isIntersecting: true }])).toEqual({ out: false, back: true });
    expect(
      backIntoView(false, [
        { time: 1, isIntersecting: true },
        { time: 2, isIntersecting: false },
      ]),
    ).toEqual({ out: true, back: false });
  });
});

describe("the page's read starts (#306 review)", () => {
  it("every request attempt counts — React Query's automatic retry too", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } });
    let n = 0;
    let calls = 0;
    const fn = countingFetch(
      async () => {
        if (calls++ === 0) throw new Error("once");
        return "ok";
      },
      () => n++,
    );
    await qc.fetchQuery({ queryKey: ["messages", "c1"], queryFn: fn, retry: 1, retryDelay: 0 });
    expect(calls).toBe(2);
    expect(n).toBe(2);
    qc.clear();
  });
});

describe("resume and continuous rounds (stale-while-revalidate for continuous viewing)", () => {
  const deferred = <T>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const setup = () => {
    const asked: ReturnType<typeof deferred<string>>[] = [];
    const r = new Rounds<string>(() => {
      const d = deferred<string>();
      asked.push(d);
      return d.promise;
    });
    return { r, asked };
  };

  it("a continuous round keeps the last confirmed content until its answer: replaced, or refused into the notice", async () => {
    const { r, asked } = setup();
    r.next("resume");
    asked[0]!.resolve("v1");
    await tick();
    r.next("continuous");
    expect(r.state()).toMatchObject({ confirmed: true, data: "v1" }); // still shown while it runs
    asked[1]!.resolve("v1-masked");
    await tick();
    expect(r.state()).toMatchObject({ confirmed: true, data: "v1-masked" });
    r.next("continuous");
    asked[2]!.reject(new Error("403"));
    await tick();
    expect(r.state().confirmed).toBe(false);
    expect(r.state().error).toBeInstanceOf(Error);
  });

  it("a resume round hides until its own answer, and a continuous round on the way never shows anything early", async () => {
    const { r, asked } = setup();
    r.next("resume");
    asked[0]!.resolve("v1");
    await tick();
    r.next("resume"); // back after being away
    expect(r.state().confirmed).toBe(false);
    r.next("continuous"); // the list's re-read starts meanwhile: coalesced, nothing shows early
    expect(asked).toHaveLength(2);
    expect(r.state().confirmed).toBe(false);
    asked[1]!.resolve("v2"); // the resume round's own answer
    await tick();
    expect(r.state()).toMatchObject({ confirmed: true, data: "v2" });
    // …and the coalesced continuous read follows right after it, showing v2 meanwhile.
    expect(asked).toHaveLength(3);
    expect(r.state().confirmed).toBe(true);
    // A resume trigger invalidates a slower earlier answer at once.
    r.next("resume");
    asked[2]!.resolve("late");
    await tick();
    expect(r.state()).toMatchObject({ confirmed: false, data: "v2" });
  });

  it("continuous reads never throw a slow answer away: one in flight, the next is a single follow-up", async () => {
    const { r, asked } = setup();
    r.next("resume");
    asked[0]!.resolve("v1");
    await tick();
    r.next("continuous"); // a live share's 5 s read
    for (let k = 0; k < 4; k++) r.next("continuous"); // more 5 s reads while its answer is slow
    expect(asked).toHaveLength(2); // still one request on its way
    asked[1]!.resolve("v1-masked");
    await tick();
    expect(r.state()).toMatchObject({ confirmed: true, data: "v1-masked" }); // applied, not discarded
    expect(asked).toHaveLength(3); // one follow-up
    asked[2]!.reject(new Error("403"));
    await tick();
    expect(r.state().confirmed).toBe(false);
  });

  it("a refusal stays on screen while a follow-up continuous read runs; a later success replaces it; resume ⇒ checking", async () => {
    const { r, asked } = setup();
    r.next("resume");
    asked[0]!.resolve("v1");
    await tick();
    r.next("continuous");
    let k = 1;
    for (let i = 0; i < 3; i++) {
      r.next("continuous"); // the next 5 s read while this one is slow: a follow-up is scheduled
      asked[k++]!.reject(new Error("403"));
      await tick();
      // The follow-up has started, the refusal still shows (the notice), nothing of v1.
      expect(r.state().confirmed).toBe(false);
      expect(r.state().error).toBeInstanceOf(Error);
    }
    asked[k++]!.resolve("v2"); // a later read succeeds: the content again
    await tick();
    expect(r.state()).toMatchObject({ confirmed: true, data: "v2", error: undefined });
    r.next("continuous");
    asked[k]!.reject(new Error("403"));
    await tick();
    r.next("resume"); // back after being away: checking, no notice
    expect(r.state()).toMatchObject({ confirmed: false, error: undefined });
  });

  it("another key (a version switch) is a resume round, and nothing confirmed for the old key counts for the new", async () => {
    const { r, asked } = setup();
    r.next("resume", "a:2");
    asked[0]!.resolve("v2");
    await tick();
    expect(r.state("a:2").confirmed).toBe(true);
    // The first render with the new key, before its round started: not confirmed.
    expect(r.state("a:1").confirmed).toBe(false);
    r.next("continuous", "a:1"); // even a continuous trigger with a new key is a resume round
    expect(r.state("a:1").confirmed).toBe(false);
    asked[1]!.resolve("v1");
    await tick();
    expect(r.state("a:1")).toMatchObject({ confirmed: true, data: "v1" });
  });

  it("nothing shows before the first answer, whatever the kind", async () => {
    const { r } = setup();
    r.next("continuous");
    expect(r.state()).toMatchObject({ confirmed: false, data: undefined });
  });
});

describe("the artifact page's first read of the detail (#306 review)", () => {
  it("a read on its way before the page mounted is never taken: cancelled, read again, the title from the fresh answer", async () => {
    const qc = new QueryClient();
    const key = ["artifact", "a1"];
    let release!: (v: { title: string }) => void;
    // Another screen's read, started before the page: it would bring the title from before a rescrub.
    void qc
      .fetchQuery({ queryKey: key, queryFn: () => new Promise<{ title: string }>((r) => (release = r)) })
      .catch(() => {});
    let fresh = 0;
    const got = await readFresh(
      qc,
      key,
      async () => {
        fresh++;
        return { title: "[숨김]" };
      },
      false, // a read was on its way before the page mounted
    );
    release({ title: "옛 제목" });
    expect(fresh).toBe(1);
    expect(got.title).toBe("[숨김]");
    expect(qc.getQueryData<{ title: string }>(key)?.title).toBe("[숨김]");
    qc.clear();
  });

  it("a cold cache: the page's own mount read is the round's — one read only", async () => {
    const qc = new QueryClient();
    const key = ["artifact", "a2"];
    let reads = 0;
    const read = async () => {
      reads++;
      await new Promise((r) => setTimeout(r, 1));
      return { title: "제목" };
    };
    // The page's useQuery starts its read as it mounts; the first round joins it.
    void qc.fetchQuery({ queryKey: key, queryFn: read });
    const got = await readFresh(qc, key, read, true);
    expect(reads).toBe(1);
    expect(got.title).toBe("제목");
    // Nothing on its way at all: still one read.
    const qc2 = new QueryClient();
    let reads2 = 0;
    await readFresh(
      qc2,
      ["artifact", "a3"],
      async () => {
        reads2++;
        return { title: "x" };
      },
      true,
    );
    expect(reads2).toBe(1);
    qc.clear();
    qc2.clear();
  });
});

describe("a round's read replaced again and again by refetches (#306 review)", () => {
  it("six invalidations before the first answer: the round waits each time and the last success shows", async () => {
    const qc = new QueryClient();
    const key = ["artifact", "a9"];
    let calls = 0;
    const pending: ((v: { title: string }) => void)[] = [];
    const read = () => {
      const k = ++calls;
      return new Promise<{ title: string }>((resolve) => {
        pending.push(resolve);
        void k;
      });
    };
    // A detail already cached (a refetch cancels a read on its way only then), the page's own detail query (its
    // observer starts the mount read), and the first round joining it.
    qc.setQueryData(key, { title: "캐시의 제목" });
    const page = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: 0, retry: false });
    const stop = page.subscribe(() => {});
    const r = new Rounds<{ title: string }>(({ current }) => readFresh(qc, key, read, true, current));
    r.next("resume", "a9:1");
    await new Promise((res) => setTimeout(res, 0));
    // A run followed on the page invalidates the detail on each new version: every one cancels the read on its way.
    for (let i = 0; i < 6; i++) {
      void qc.invalidateQueries({ queryKey: key, exact: true });
      await new Promise((res) => setTimeout(res, 0));
    }
    expect(calls).toBe(7);
    expect(r.state("a9:1").confirmed).toBe(false); // still waiting, not given up
    pending.at(-1)!({ title: "마지막 제목" });
    await new Promise((res) => setTimeout(res, 0));
    await new Promise((res) => setTimeout(res, 0));
    expect(r.state("a9:1")).toMatchObject({ confirmed: true, data: { title: "마지막 제목" } });
    stop();
    qc.clear();
  });

  it("a read whose round is no longer current, or whose screen is gone, stops waiting", async () => {
    const qc = new QueryClient();
    const key = ["artifact", "a10"];
    let live = true;
    const read = () => new Promise<{ title: string }>(() => {});
    const p = readFresh(qc, key, read, true, () => live).catch((e: unknown) => e);
    await new Promise((res) => setTimeout(res, 0));
    live = false;
    await qc.cancelQueries({ queryKey: key, exact: true });
    expect(await p).toBeInstanceOf(Error);
    qc.clear();
  });
});

describe("a screen's lifetimes (#306 review: StrictMode, closing a screen)", () => {
  const flush = () => new Promise((res) => setTimeout(res, 0));

  it("StrictMode's setup → cleanup → setup: the second lifetime shows the last success after several invalidations", async () => {
    const qc = new QueryClient();
    const key = ["artifact", "s1"];
    qc.setQueryData(key, { title: "캐시의 제목" });
    const pending: ((v: { title: string }) => void)[] = [];
    const read = () => new Promise<{ title: string }>((resolve) => pending.push(resolve));
    const page = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: 0, retry: false });
    const stop = page.subscribe(() => {});
    const r = new Rounds<{ title: string }>(({ n, current, signal }) =>
      readFresh(qc, key, read, n === 1, current, signal),
    );
    // React's StrictMode in development: the effects are set up, cleaned up and set up again.
    r.open();
    r.next("resume", "s1:1");
    r.dispose();
    r.open();
    r.next("resume", "s1:1");
    await flush();
    for (let i = 0; i < 3; i++) {
      void qc.invalidateQueries({ queryKey: key, exact: true });
      await flush();
    }
    expect(r.state("s1:1").confirmed).toBe(false);
    pending.at(-1)!({ title: "마지막 제목" });
    await flush();
    await flush();
    expect(r.state("s1:1")).toMatchObject({ confirmed: true, data: { title: "마지막 제목" } });
    stop();
    qc.clear();
  });

  it("closed screens never pile up waits offline, nor settle when the connection is back", async () => {
    const qc = new QueryClient();
    const key = ["artifact", "s2"];
    qc.setQueryData(key, { title: "캐시의 제목" });
    onlineManager.setOnline(false);
    try {
      let settled = 0;
      const waits: Promise<unknown>[] = [];
      let reads = 0;
      const read = async () => {
        reads++;
        return { title: "새 제목" };
      };
      for (let i = 0; i < 12; i++) {
        const r = new Rounds<{ title: string }>(
          ({ current, signal }) => {
            const w = readFresh(qc, key, read, false, current, signal);
            waits.push(w.catch((e: unknown) => e));
            return w;
          },
          () => settled++,
        );
        r.open();
        r.next("resume", "s2:1");
        const before = settled;
        r.dispose(); // the viewer closed while offline
        await flush();
        expect(settled).toBe(before); // nothing settled after closing
      }
      // Every wait was released when its screen closed (none still pending).
      const results = await Promise.all(waits);
      expect(results.every((e) => e instanceof DOMException && e.name === "AbortError")).toBe(true);
      const after = settled;
      onlineManager.setOnline(true);
      await flush();
      await flush();
      expect(settled).toBe(after); // no closed screen settles on reconnect
      expect(reads).toBeLessThanOrEqual(1); // the paused query reads once for whoever is left (none waits)
    } finally {
      onlineManager.setOnline(true);
      qc.clear();
    }
  });

  it("closing with a follow-up scheduled: no second read", async () => {
    const pending: ((v: string) => void)[] = [];
    let reads = 0;
    const r = new Rounds<string>(() => {
      reads++;
      return new Promise<string>((resolve) => pending.push(resolve));
    });
    r.open();
    r.next("resume");
    pending[0]!("v1");
    await flush();
    r.next("continuous"); // on its way
    r.next("continuous"); // a follow-up scheduled
    expect(reads).toBe(2);
    r.dispose(); // the screen goes
    pending[1]!("v2");
    await flush();
    expect(reads).toBe(2);
    r.next("resume"); // nothing starts on a closed screen
    expect(reads).toBe(2);
  });
});

describe("waits on a read paused offline (#306 review)", () => {
  const flush = () => new Promise((res) => setTimeout(res, 0));
  it("one callback per read: closed viewers leave no waiter, and none of them settles on reconnect", async () => {
    const qc = new QueryClient();
    qc.mount(); // follows the connection as the app's client does
    const key = ["artifact", "w1"];
    qc.setQueryData(key, { title: "캐시의 제목" });
    onlineManager.setOnline(false);
    let release: ((v: { title: string }) => void) | undefined;
    const read = () => new Promise<{ title: string }>((r) => (release = r));
    // The page's detail query: its read is paused offline.
    const page = new QueryObserver(qc, { queryKey: key, queryFn: read, staleTime: 0, retry: false });
    const stop = page.subscribe(() => {});
    try {
      await flush();
      const query = qc.getQueryCache().find({ queryKey: key, exact: true })!;
      expect(query.state.fetchStatus).toBe("paused");
      const paused = query.promise!;
      let settled = 0;
      for (let i = 0; i < 10; i++) {
        const r = new Rounds<{ title: string }>(
          ({ current, signal }) => readFresh(qc, key, read, true, current, signal),
          () => settled++,
        );
        r.open();
        r.next("resume", "w1:1");
        await flush();
        expect(waitersOn(paused)).toBe(1); // this viewer waits on the paused read (joined, not a new one)
        const before = settled;
        r.dispose(); // closed
        await flush();
        expect(waitersOn(paused)).toBe(0); // its waiter is gone at once
        expect(settled).toBe(before);
      }
      const after = settled;
      onlineManager.setOnline(true);
      // A paused read starts its request only once online again.
      for (let i = 0; i < 20 && typeof release !== "function"; i++) await flush();
      release!({ title: "새 제목" });
      await flush();
      await flush();
      expect(settled).toBe(after); // no closed viewer settles
      expect(qc.getQueryData<{ title: string }>(key)?.title).toBe("새 제목"); // the page's read itself went on
    } finally {
      stop();
      onlineManager.setOnline(true);
      qc.clear();
      qc.unmount();
    }
  });
});

describe("a paused read keeps no closed screen alive (#306 review)", () => {
  const gc = (globalThis as { gc?: () => void }).gc;
  // Runs where the collector can be asked for (`node --expose-gc`, e.g. NODE_OPTIONS=--expose-gc); skipped elsewhere.
  it.skipIf(typeof gc !== "function")(
    "screens opened and closed offline are collectable before the connection is back",
    async () => {
      const qc = new QueryClient();
      qc.mount();
      onlineManager.setOnline(false);
      const key = ["artifact", "g1"];
      qc.setQueryData(key, { title: "캐시의 제목" });
      const page = new QueryObserver(qc, {
        queryKey: key,
        queryFn: () => new Promise<{ title: string }>(() => {}),
        staleTime: 0,
        retry: false,
      });
      const stop = page.subscribe(() => {});
      const refs: WeakRef<object>[] = [];
      try {
        await new Promise((res) => setTimeout(res, 0));
        for (let i = 0; i < 5; i++) {
          let r: Rounds<{ title: string }> | undefined = new Rounds<{ title: string }>(
            ({ current, signal }) =>
              readFresh(qc, key, () => new Promise<{ title: string }>(() => {}), true, current, signal),
          );
          r.open();
          r.next("resume", `g1:${i}`);
          await new Promise((res) => setTimeout(res, 0));
          r.dispose();
          refs.push(new WeakRef(r));
          r = undefined;
        }
        for (let k = 0; k < 5; k++) {
          await new Promise((res) => setTimeout(res, 0));
          gc!();
        }
        expect(refs.filter((x) => x.deref() !== undefined)).toHaveLength(0);
      } finally {
        stop();
        onlineManager.setOnline(true);
        qc.clear();
        qc.unmount();
      }
    },
  );
});
