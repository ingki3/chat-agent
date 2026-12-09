import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { ARTIFACT_CHART_READY_MESSAGE, type ChartSpec, type PublicPart } from "@agentlee/shared";
import { Parts } from "../src/chat/Parts.js";
import { autoShowRef, chartFrameHeight, chartOf, isChartReady } from "../src/chat/finance-chart.js";
import { Rounds, backIntoView, nextGeneration, onReadStart } from "../src/rounds.js";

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
  it("every start counts: overlapping reads of the conversation and its messages, and a read cancelled and started again", async () => {
    const qc = new QueryClient();
    let n = 0;
    const stop = onReadStart(
      qc,
      (k) => (k[0] === "conversation" || k[0] === "messages") && k[1] === "c1",
      () => n++,
    );
    const hang = () => new Promise<never>(() => {});
    void qc.fetchQuery({ queryKey: ["messages", "c1"], queryFn: hang }).catch(() => {});
    void qc.fetchQuery({ queryKey: ["conversation", "c1"], queryFn: hang }).catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(n).toBe(2); // the second start, while the first read still runs, is not lost
    await qc.cancelQueries({ queryKey: ["conversation", "c1"] });
    void qc.fetchQuery({ queryKey: ["conversation", "c1"], queryFn: hang }).catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(n).toBe(3);
    // Another conversation's reads never count.
    void qc.fetchQuery({ queryKey: ["messages", "c2"], queryFn: hang }).catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(n).toBe(3);
    stop();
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
    r.next("continuous"); // the list's re-read starts meanwhile
    expect(r.state().confirmed).toBe(false);
    asked[1]!.resolve("old"); // the resume round's answer arrives late: an earlier round's
    await tick();
    expect(r.state().confirmed).toBe(false);
    asked[2]!.resolve("v2"); // a request started after the resume trigger
    await tick();
    expect(r.state()).toMatchObject({ confirmed: true, data: "v2" });
  });

  it("nothing shows before the first answer, whatever the kind", async () => {
    const { r } = setup();
    r.next("continuous");
    expect(r.state()).toMatchObject({ confirmed: false, data: undefined });
  });
});
