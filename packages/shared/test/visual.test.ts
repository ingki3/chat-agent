import { describe, expect, it } from "vitest";
import {
  CHART_SERIES,
  CHART_SERIES_MAX,
  CHART_TYPES,
  DIAGRAM_PALETTE,
  VISUAL_LIMITS,
  alignedTicks,
  ampleWidth,
  axisLabels,
  exactSum,
  formatTotal,
  formatUnits,
  calloutType,
  chartLayout,
  chartPaints,
  chartTable,
  citationMarkers,
  citationUnits,
  contrastRatio,
  csvText,
  fenceClosed,
  fitText,
  formatNumber,
  niceTicks,
  parseVisualBlock,
  runningTotals,
  svgMarkup,
  textWidth,
  uncitedUnits,
  withUnit,
  type ChartLayout,
  type InlineChart,
  type VzShape,
} from "../src/index.js";
import { overlaps as widestOverlaps, texts, widest } from "./visual-letters.js";

/** The spec of a valid chart (the test fails on a reason). */
function chart(spec: unknown): InlineChart {
  const r = parseVisualBlock("chart", JSON.stringify(spec));
  if (!r.ok) throw new Error(r.reason);
  return r.block.spec as InlineChart;
}
const reason = (lang: Parameters<typeof parseVisualBlock>[0], spec: unknown) => {
  const r = parseVisualBlock(lang, typeof spec === "string" ? spec : JSON.stringify(spec));
  return r.ok ? "ok" : r.reason;
};

const BAR = {
  type: "bar",
  labels: ["1월", "2월", "3월"],
  series: [{ name: "매출", values: [120, -20, null] }],
  unit: "억 원",
};

/** Every number of every shape and hit — finite (no `NaN` coordinate anywhere, R9). */
function numbersOf(l: ChartLayout): number[] {
  const out: number[] = [l.width, l.height];
  const fromPath = (d: string) => (d.match(/-?\d+(?:\.\d+)?(?:e-?\d+)?/g) ?? []).map(Number);
  for (const s of l.shapes) {
    if (s.k === "path") {
      if (/NaN|Infinity|undefined/.test(s.d)) out.push(NaN);
      out.push(...fromPath(s.d));
    } else out.push(...Object.values(s).filter((v): v is number => typeof v === "number"));
  }
  for (const h of l.hits) {
    if (h.area.k === "path") out.push(...fromPath(h.area.d));
    else out.push(...Object.values(h.area).filter((v): v is number => typeof v === "number"));
    out.push(h.at.x, h.at.y);
  }
  return out;
}

const SPECS: Record<string, unknown> = {
  bar: BAR,
  hbar: {
    type: "hbar",
    labels: ["배송", "가격", "품질"],
    series: [{ name: "점수", values: [4.6, -0.5, null] }],
  },
  stacked: {
    type: "stacked",
    labels: ["1분기", "2분기"],
    series: [
      { name: "가", values: [30, 32] },
      { name: "나", values: [-5, null] },
      { name: "다", values: [15, 18] },
    ],
  },
  line: {
    type: "line",
    labels: ["a", "b", "c", "d"],
    series: [
      { name: "한국", values: [1, null, 3, 2.5] },
      { name: "미국", values: [0.25, 4.5, 5.5, 4] },
    ],
  },
  area: { type: "area", labels: ["a", "b", "c"], series: [{ name: "방문", values: [12000, 18000, 15000] }] },
  pie: { type: "pie", labels: ["주거", "식비", "기타"], series: [{ name: "지출", values: [120, 80, null] }] },
  donut: { type: "donut", labels: ["하나"], series: [{ name: "전부", values: [5] }] },
  scatter: {
    type: "scatter",
    series: [
      {
        name: "A",
        points: [
          { x: 1, y: 2, label: "가" },
          { x: 1, y: 2 },
        ],
      },
    ],
  },
  combo: {
    type: "combo",
    labels: ["2024", "2025"],
    series: [
      { name: "매출", values: [1200, 1500], mark: "bar" },
      { name: "이익률", values: [-2.5, 11.3], mark: "line", axis: "right" },
    ],
    unit: "억 원",
    unit2: "%",
  },
  waterfall: {
    type: "waterfall",
    labels: ["10월", "식비", "통신"],
    series: [{ name: "생활비", values: [234, 26, -3] }],
    unit: "만 원",
  },
  heatmap: {
    type: "heatmap",
    labels: ["월", "화"],
    series: [
      { name: "오전", values: [10, null] },
      { name: "오후", values: [0, 25] },
    ],
    unit: "분",
  },
  dumbbell: {
    type: "dumbbell",
    labels: ["식비", "통신"],
    series: [
      { name: "10월", values: [92, 18] },
      { name: "11월", values: [118, null] },
    ],
    unit: "만 원",
  },
  stacked100: {
    type: "stacked100",
    labels: ["10월", "11월"],
    series: [
      { name: "식비", values: [92, 118] },
      { name: "통신", values: [18, null] },
    ],
    unit: "만 원",
  },
};

describe("visual blocks: schemas and limits (#265, R9)", () => {
  it("accepts every chart type and the four cards", () => {
    expect(Object.keys(SPECS).sort()).toEqual([...CHART_TYPES].sort());
    for (const [k, v] of Object.entries(SPECS)) expect(reason("chart", v), k).toBe("ok");
    expect(
      reason("stats", {
        items: [{ label: "매출", value: 1720, unit: "억 원", delta: "+3%", trend: "up", tone: "good" }],
      }),
    ).toBe("ok");
    expect(reason("steps", { steps: [{ title: "설치", detail: "앱을 받아요" }] })).toBe("ok");
    expect(
      reason("compare", {
        columns: [
          { title: "A", pros: ["싸다"] },
          { title: "B", cons: ["비싸다"] },
        ],
      }),
    ).toBe("ok");
    expect(reason("timeline", { events: [{ date: "2026-03", title: "출시" }] })).toBe("ok");
  });

  it("says in one Korean line why a block is not drawn", () => {
    expect(reason("chart", "{oops")).toBe("JSON 문법 오류예요 (1번째 줄)");
    expect(reason("chart", '{\n  "type": "bar"\n  "labels": []\n}')).toBe("JSON 문법 오류예요 (3번째 줄)");
    // Where the engine names no position, no line.
    expect(reason("chart", '{"labels": [1,]}')).toBe("JSON 문법 오류예요");
    expect(reason("chart", "")).toBe("내용이 비어 있어요");
    expect(reason("chart", "[1,2]")).toBe("JSON 객체({ … })가 아니에요");
    expect(reason("chart", { labels: [] })).toMatch(/^차트 종류\(type\)가 없어요/);
    expect(reason("chart", { type: "radar" })).toMatch(/^지원하지 않는 차트 종류예요: "radar" — bar, hbar/);
    expect(reason("chart", { ...BAR, colors: ["red"] })).toBe("(전체): 쓸 수 없는 항목이 있어요 — colors");
    expect(reason("chart", { ...BAR, labels: undefined })).toBe("labels: 꼭 있어야 하는 항목이 없어요");
    expect(reason("chart", { ...BAR, series: [{ name: "a", values: ["1", 2, 3] }] })).toBe(
      "series[0].values[0]: 형식이 맞지 않아요 (숫자 필요)",
    );
    expect(reason("chart", { ...BAR, series: [{ name: "a", values: [1, 2] }] })).toBe(
      "series[0].values: 값이 2개인데 labels는 3개예요 — 개수가 같아야 해요",
    );
    expect(reason("chart", { ...BAR, series: [{ name: "a", values: [null, null, null] }] })).toBe(
      "series[0].values: 값이 모두 비어 있어요(null)",
    );
    expect(reason("chart", { ...BAR, labels: Array.from({ length: 61 }, (_, i) => `${i}`) })).toBe(
      "labels: 최대 60개까지예요",
    );
    expect(
      reason("chart", {
        ...BAR,
        series: Array.from({ length: 9 }, () => ({ name: "a", values: [1, 2, 3] })),
      }),
    ).toBe("series: 최대 8개까지예요");
    expect(reason("chart", { ...BAR, title: "가".repeat(101) })).toBe("title: 최대 100자까지예요");
    expect(reason("chart", { ...BAR, series: [{ name: "a", values: [1, 2, 1e16] }] })).toMatch(
      /^series\[0\]\.values\[2\]: 값이 너무 커요/,
    );
    // JSON's 1e400 is Infinity: refused by its token, before JSON.parse turns it into one.
    expect(reason("chart", '{"type":"bar","labels":["a"],"series":[{"name":"a","values":[1e400]}]}')).toBe(
      "값 1e400: 값이 너무 커요 (절댓값 1,000조 이하만 그려요)",
    );
    expect(reason("chart", "x".repeat(VISUAL_LIMITS.source + 1))).toBe(
      "너무 길어요 (원본 20,001자, 최대 20,000자)",
    );
    expect(reason("stats", { items: [] })).toBe("items: 1개 이상 있어야 해요");
    expect(reason("stats", { items: Array.from({ length: 7 }, () => ({ label: "a", value: 1 })) })).toBe(
      "items: 최대 6개까지예요",
    );
    expect(reason("compare", { columns: [{ title: "혼자" }] })).toBe("columns: 2개 이상 있어야 해요");
    expect(reason("steps", { steps: [{ title: "" }] })).toBe("steps[0].title: 비어 있어요");
    expect(reason("stats", { items: [{ label: "a", value: 1, trend: "sideways" }] })).toBe(
      "items[0].trend: 값이 맞지 않아요 (up, down, flat 중 하나)",
    );
  });

  it("per type: what each type needs and refuses", () => {
    // Pie and donut: one series, no negatives, a total above 0, at most 8 slices.
    expect(reason("chart", { ...(SPECS.pie as object), series: [{ name: "a", values: [1, -1, 2] }] })).toBe(
      "series[0].values[1]: 원·도넛 차트에는 음수를 쓸 수 없어요",
    );
    expect(reason("chart", { ...(SPECS.pie as object), series: [{ name: "a", values: [0, 0, null] }] })).toBe(
      "원·도넛 차트의 합계가 0이에요",
    );
    expect(
      reason("chart", {
        ...(SPECS.pie as object),
        series: [
          { name: "a", values: [1, 2, 3] },
          { name: "b", values: [1, 2, 3] },
        ],
      }),
    ).toBe("원·도넛 차트는 계열(series)이 하나여야 해요 (지금 2개)");
    expect(
      reason("chart", {
        type: "pie",
        labels: Array.from({ length: CHART_SERIES_MAX + 1 }, (_, i) => `${i}`),
        series: [{ name: "a", values: Array(9).fill(1) }],
      }),
    ).toBe("labels: 최대 8개까지예요");
    // Scatter: points only, never categories.
    expect(
      reason("chart", { type: "scatter", labels: ["a"], series: [{ name: "a", points: [{ x: 1, y: 1 }] }] }),
    ).toBe("(전체): 쓸 수 없는 항목이 있어요 — labels");
    expect(reason("chart", { type: "scatter", series: [{ name: "a", values: [1] }] })).toBe(
      "series[0].points: 꼭 있어야 하는 항목이 없어요",
    );
    expect(
      reason("chart", { type: "scatter", series: [{ name: "a", values: [1], points: [{ x: 1, y: 1 }] }] }),
    ).toBe("series[0]: 쓸 수 없는 항목이 있어요 — values");
    expect(
      reason("chart", {
        type: "scatter",
        series: [
          { name: "a", points: Array.from({ length: 300 }, (_, i) => ({ x: i, y: i })) },
          { name: "b", points: Array.from({ length: 201 }, (_, i) => ({ x: i, y: i })) },
        ],
      }),
    ).toBe("점은 모두 합쳐 500개까지예요 (지금 501개)");
    // Combo: both marks, and its second unit only with a right axis (#765, visual-combo.test.ts); a bar chart has no
    // marks or axes.
    const combo = SPECS.combo as { series: object[] };
    expect(
      reason("chart", {
        ...combo,
        series: [
          { name: "a", values: [1, 2], mark: "bar" },
          { name: "b", values: [1, 2], mark: "bar", axis: "right" },
        ],
      }),
    ).toMatch(/^콤보 차트에는 막대\(mark: "bar"\) 계열과 선/);
    expect(
      reason("chart", {
        ...combo,
        series: [
          { name: "a", values: [1, 2], mark: "bar" },
          { name: "b", values: [1, 2], mark: "line" },
        ],
      }),
    ).toBe('unit2와 y2Label은 오른쪽(axis: "right") 축을 쓰는 계열이 있을 때만 쓸 수 있어요');
    expect(reason("chart", { ...combo, series: [{ name: "a", values: [1, 2], mark: "bar" }] })).toBe(
      "series: 2개 이상 있어야 해요",
    );
    expect(reason("chart", { ...BAR, series: [{ name: "a", values: [1, 2, 3], mark: "bar" }] })).toBe(
      "series[0]: 쓸 수 없는 항목이 있어요 — mark",
    );
    expect(reason("chart", { ...BAR, unit2: "%" })).toBe("(전체): 쓸 수 없는 항목이 있어요 — unit2");
  });
});

describe("numbers: Korean formatting and round ticks", () => {
  it("formats values, units and compact axes", () => {
    // As written (replan rule 1): the exact decimal, separators only.
    expect(formatNumber(1234.567)).toBe("1,234.567");
    expect(formatNumber(1.234)).toBe("1.234");
    expect(formatNumber(-42)).toBe("-42");
    expect(formatNumber(0.012345)).toBe("0.012345");
    expect(formatNumber(1234567.891)).toBe("1,234,567.891");
    expect(formatNumber(1.5e-7)).toBe("0.00000015");
    expect(formatNumber(1e-9)).toBe("0.000000001");
    expect(formatNumber(999999999999999.9)).toBe("999,999,999,999,999.9");
    expect(withUnit("12", "억 원")).toBe("12억 원");
    expect(withUnit("35", "%")).toBe("35%");
    expect(withUnit("12", "kg")).toBe("12 kg");
    // One unit per axis, only when exact; never a second magnitude on a unit that has one.
    expect(axisLabels(niceTicks(0, 19600, 4))).toEqual(["0", "0.5만", "1만", "1.5만", "2만"]);
    expect(axisLabels(niceTicks(0, 20000, 4), "만 원").at(-1)).toBe("20,000");
    expect(axisLabels(niceTicks(0, 5000, 5)).at(-1)).toBe("5,000");
    expect(axisLabels(niceTicks(10000, 10500, 2))).toEqual(["1만", "1.025만", "1.05만"]);
    expect(axisLabels(niceTicks(10000, 10001, 5))).toContain("10,000.2");
    // Computed values: exact decimal sums.
    expect(formatUnits(exactSum([0.1, 0.2, -0.3])!)).toBe("0");
    expect(formatUnits(exactSum([0.1, 0.2])!)).toBe("0.3");
    expect(formatTotal(exactSum([10000, 49])!)).toBe("10,049");
    expect(formatTotal(exactSum([10000, 250])!)).toBe("1.025만");
    expect(exactSum([null, null])).toBeNull();
  });

  it("round ticks cover the data; zero is in for bars; a flat range is 0-based; a second axis has as many", () => {
    expect(niceTicks(0, 172, 5)).toMatchObject({ lo: 0, hi: 200, step: 50 });
    expect(niceTicks(-20, 172, 5).ticks).toEqual([-50, 0, 50, 100, 150, 200]);
    expect(niceTicks(5, 9, 4, true).lo).toBe(0);
    expect(niceTicks(0.1, 0.35, 5).ticks).toEqual([0.1, 0.15, 0.2, 0.25, 0.3, 0.35]);
    expect(niceTicks(7, 7, 4)).toMatchObject({ lo: 0 });
    expect(niceTicks(7, 7, 4).hi).toBeGreaterThanOrEqual(7);
    expect(niceTicks(1800000000000, 1800000000010, 4).text.at(-1)).toBe("1800000000010");
    const r = alignedTicks(-2.5, 11.3, 4);
    expect(r.ticks).toHaveLength(5);
    expect(r.lo).toBeLessThanOrEqual(-2.5);
    expect(r.hi).toBeGreaterThanOrEqual(11.3);
    // One interval cannot cross 0 from a round start: the plain ticks instead, still covering.
    const one = alignedTicks(-2.5, 11.3, 1);
    expect(one.lo).toBeLessThanOrEqual(-2.5);
    expect(one.hi).toBeGreaterThanOrEqual(11.3);
  });
});

describe("chart layout (#265): one pure function for the app, the server and the saved file", () => {
  it("every type at 280–760px: finite coordinates, inside the drawing, a hover target per category or point", () => {
    for (const [k, v] of Object.entries(SPECS))
      for (const w of [280, 358, 640, 760]) {
        const l = chartLayout(chart(v), w);
        for (const n of numbersOf(l)) expect(Number.isFinite(n), `${k} ${w}`).toBe(true);
        expect(l.width).toBe(w);
        for (const s of l.shapes)
          if (s.k === "text") {
            expect(s.x, `${k} ${s.t}`).toBeGreaterThanOrEqual(0);
            expect(s.x).toBeLessThanOrEqual(w);
            expect(s.y).toBeLessThanOrEqual(l.height);
          }
        expect(l.label).toMatch(/ 차트, /);
      }
    expect(chartLayout(chart(BAR), 640).hits).toHaveLength(3);
    expect(chartLayout(chart(SPECS.scatter), 640).hits).toHaveLength(2);
    expect(chartLayout(chart(SPECS.pie), 640).hits).toHaveLength(2); // the null slice is not drawn
  });

  it("bars: grow from 0 (negatives down), a missing value draws nothing, a value on each cap, at most 24px", () => {
    const l = chartLayout(chart(BAR), 640);
    const bars = l.shapes.filter(
      (s): s is Extract<VzShape, { k: "path" }> => s.k === "path" && s.fill === "s0",
    );
    expect(bars).toHaveLength(2);
    const zero = l.shapes.find((s) => s.k === "line" && s.stroke === "axis") as Extract<
      VzShape,
      { k: "line" }
    >;
    const ys = (d: string) => [...d.matchAll(/[MVA][^MVAHZ]*?(-?\d+(?:\.\d+)?)(?=[A-Z])/g)].length;
    expect(ys(bars[0]!.d)).toBeGreaterThan(0);
    // Both bars start at the zero line: up for 120, down for −20.
    expect(bars[0]!.d.startsWith(`M`)).toBe(true);
    expect(bars.every((b) => b.d.includes(` ${zero.y1}V`))).toBe(true);
    const first = Number(/V(-?[\d.]+)A/.exec(bars[0]!.d)![1]);
    const second = Number(/V(-?[\d.]+)A/.exec(bars[1]!.d)![1]);
    expect(first).toBeLessThan(zero.y1);
    expect(second).toBeGreaterThan(zero.y1);
    // 4px rounded data end, ≤ 24px wide.
    expect(bars[0]!.d).toMatch(/A4 4 /);
    const xs = [...bars[0]!.d.matchAll(/(?:M|H)(-?[\d.]+)/g)].map((m) => Number(m[1]));
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThanOrEqual(24.1);
    expect(l.shapes.filter((s) => s.k === "text").map((s) => (s as { t: string }).t)).toEqual(
      expect.arrayContaining(["120", "-20"]),
    );
    // The tooltip says the value with its unit, and a missing one as such.
    expect(l.hits.map((h) => h.tip.rows[0]!.value)).toEqual(["120억 원", "-20억 원", "값 없음"]);
  });

  it("stacked: positive and negative sums apart, a total in the tooltip", () => {
    const l = chartLayout(chart(SPECS.stacked), 640);
    expect(l.hits[0]!.tip.rows.at(-1)).toEqual({ name: "합계", value: "40" });
    expect(l.hits[1]!.tip.rows.map((r) => r.value)).toEqual(["32", "값 없음", "18", "50"]);
  });

  it("lines break at a missing value; areas are a wash; the legend only with two series", () => {
    const l = chartLayout(chart(SPECS.line), 640);
    const lines = l.shapes.filter((s) => s.k === "path" && s.stroke === "s0");
    // 1, null, 3, 2.5: one segment of two points, the lone first point a dot.
    expect(lines).toHaveLength(1);
    expect(l.shapes.filter((s) => s.k === "circle" && s.fill === "s0")).toHaveLength(3 + 1); // three dots + its legend key
    const one = chartLayout(chart(SPECS.area), 640);
    expect(one.shapes.some((s) => s.k === "path" && s.fo === 0.12)).toBe(true);
    expect(one.shapes.some((s) => s.k === "line" && s.y1 === s.y2 && s.x2 - s.x1 === 14)).toBe(false); // no legend key
  });

  it("combo: the right axis has as many ticks as the left and its own unit in the tooltip", () => {
    const l = chartLayout(chart(SPECS.combo), 640);
    const tick = (s: VzShape) => s.k === "text" && /^-?[\d.,]+(?:만|억)?$/.test(s.t);
    const left = l.shapes.filter((s) => tick(s) && s.k === "text" && s.anchor === "end");
    const right = l.shapes.filter((s) => tick(s) && s.k === "text" && s.anchor === "start" && s.x > 500);
    expect(left.length).toBeGreaterThanOrEqual(3);
    expect(right.length).toBe(left.length);
    expect(l.hits[0]!.tip.rows).toEqual([
      { name: "매출", value: "1,200억 원", paint: "s0" },
      { name: "이익률", value: "-2.5%", paint: "s1" },
    ]);
    expect(l.shapes.some((s) => s.k === "text" && s.t === "매출 · 왼쪽 축")).toBe(true);
    expect(l.shapes.some((s) => s.k === "text" && s.t === "이익률 · 오른쪽 축")).toBe(true);
  });

  it("pie and donut: the slices go round once; shares in the legend; a single slice is a whole ring", () => {
    const spec = chart({ type: "pie", labels: ["a", "b", "c"], series: [{ name: "x", values: [1, 2, 1] }] });
    const l = chartLayout(spec, 640);
    expect(l.hits.map((h) => h.tip.rows[0]!.value)).toEqual(["1 · 25%", "2 · 50%", "1 · 25%"]);
    // The last slice ends where the first began (12 o'clock).
    const d = (l.hits[2]!.area as { d: string }).d;
    const first = (l.hits[0]!.area as { d: string }).d;
    const end = /A[\d.]+ [\d.]+ 0 [01] 1 ([\d.]+) ([\d.]+)Z$/.exec(d)!;
    const start = /L([\d.]+) ([\d.]+)A/.exec(first)!;
    expect(Number(end[1])).toBeCloseTo(Number(start[1]), 0);
    expect(Number(end[2])).toBeCloseTo(Number(start[2]), 0);
    expect(l.shapes.filter((s) => s.k === "text" && s.t === "50%").length).toBeGreaterThanOrEqual(1);
    const ring = chartLayout(chart(SPECS.donut), 400);
    const slices = ring.shapes.filter((s) => s.k === "path" && s.stroke === "panel");
    expect(slices).toHaveLength(1);
    expect((slices[0] as { d: string }).d.match(/A/g)).toHaveLength(4); // two halves outside, two inside
    expect(ring.shapes.some((s) => s.k === "text" && s.t === "합계")).toBe(true);
  });

  it("scatter: both axes fit the points with room around them; the same point twice has two targets", () => {
    const l = chartLayout(
      chart({
        type: "scatter",
        xLabel: "광고비",
        series: [
          {
            name: "a",
            points: [
              { x: 0, y: 10 },
              { x: 5, y: 25 },
            ],
          },
        ],
      }),
      640,
    );
    expect(l.hits[1]!.tip.rows).toEqual([
      { name: "광고비", value: "5" },
      { name: "y", value: "25" },
    ]);
    const dots = l.shapes.filter(
      (s): s is Extract<VzShape, { k: "circle" }> => s.k === "circle" && s.ring === 2,
    );
    expect(dots).toHaveLength(2);
    const grid = l.shapes.filter((s): s is Extract<VzShape, { k: "line" }> => s.k === "line");
    const top = Math.min(...grid.map((g) => Math.min(g.y1, g.y2)));
    expect(Math.min(...dots.map((d) => d.cy))).toBeGreaterThan(top);
  });
});

describe("chart table, CSV and the SVG file", () => {
  it("the table holds the values as written; the CSV keeps negatives, empties, quotes and defuses formulas", () => {
    const spec = chart({
      type: "bar",
      labels: ['=HYPERLINK("x")', '쉼표, "따옴표"', "빈 값"],
      series: [{ name: "매출", values: [-1.5, 1234567.891, null] }],
      unit: "억 원",
    });
    const t = chartTable(spec);
    expect(t.columns).toEqual(["항목", "매출 (억 원)"]);
    expect(t.rows).toEqual([
      ['=HYPERLINK("x")', -1.5],
      ['쉼표, "따옴표"', 1234567.891],
      ["빈 값", null],
    ]);
    expect(csvText(t.columns, t.rows)).toBe(
      '﻿항목,매출 (억 원)\r\n"\'=HYPERLINK(""x"")",-1.5\r\n"쉼표, ""따옴표""",1234567.891\r\n빈 값,\r\n',
    );
    expect(chartTable(chart(SPECS.scatter)).columns).toEqual(["계열", "이름", "x", "y"]);
    expect(chartTable(chart(SPECS.pie)).rows[2]).toEqual(["기타", null, null]);
  });

  it("the SVG escapes every text, has no script or event attribute, and carries its background", () => {
    const spec = chart({
      type: "bar",
      title: '<script>alert(1)</script> & "q"',
      labels: ["<img src=x onerror=alert(1)>", "b"],
      series: [{ name: "a'b", values: [1, 2] }],
    });
    const p = chartPaints(false);
    const svg = svgMarkup(chartLayout(spec, 640), (x) => p[x]!, { background: "#ffffff", titles: true });
    // Hostile text is text: no element of it, no event attribute on any tag.
    expect(svg).not.toMatch(/<script|<img|javascript:/i);
    expect(svg).not.toMatch(/<[^>]*\son\w+\s*=/i);
    expect(svg).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(svg).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot;");
    expect(svg).toContain('<rect width="640"');
    expect(svg).toContain("fill:#ffffff");
    expect(svg).not.toMatch(/NaN|undefined/);
  });

  it("chart colours: eight per theme, distinct, at least 3:1 on the panel", () => {
    for (const [mode, colours] of Object.entries(CHART_SERIES)) {
      const panel = DIAGRAM_PALETTE[mode as "light" | "dark"].panel;
      expect(colours).toHaveLength(CHART_SERIES_MAX);
      expect(new Set(colours).size).toBe(CHART_SERIES_MAX);
      for (const c of colours) expect(contrastRatio(c, panel), `${mode} ${c}`).toBeGreaterThanOrEqual(3);
      // Text inside a slice (white or near-black) reads at 4.5:1 or more… or 3:1 for the bold 11px share labels.
      const paints = chartPaints(mode === "dark");
      for (let i = 0; i < CHART_SERIES_MAX; i++)
        expect(contrastRatio(paints[`on${i}`]!, paints[`s${i}`]!)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("callouts and fences", () => {
  it("a callout is a quote whose first line is a marker alone", () => {
    expect(calloutType("> [!NOTE]\n> 내용")).toBe("note");
    expect(calloutType(">[!warning]  \n> 내용")).toBe("warning");
    expect(calloutType("> [!CAUTION]")).toBe("caution");
    expect(calloutType("> [!NOTE] 같은 줄의 글")).toBeNull();
    expect(calloutType("> 인용 [!NOTE]")).toBeNull();
    expect(calloutType("> [!DANGER]\n> x")).toBeNull();
    expect(calloutType("> > [!NOTE]")).toBeNull();
  });

  it("a fence is closed only with its closing line", () => {
    expect(fenceClosed("```chart\n{}\n```", "{}")).toBe(true);
    expect(fenceClosed("```chart\n{}", "{}")).toBe(false);
  });
});

describe("citation units of visual blocks (#265 R1, R6)", () => {
  const fence = (lang: string, spec: unknown) => `\`\`\`${lang}\n${JSON.stringify(spec)}\n\`\`\``;
  const units = (t: string) => citationUnits(t);
  const missing = (t: string) => uncitedUnits(t).map((r) => t.slice(r.start, r.end));

  it("a drawn block is one unit, still code for markers: an [n] in its JSON is never a citation", () => {
    const block = fence("chart", { ...BAR, title: "매출 [1]" });
    const t = `매출은 이래요.\n\n${block}`;
    const u = units(t).find((x) => x.visual);
    expect(u).toMatchObject({ kind: "code", visual: "chart" });
    expect(t.slice(u!.start, u!.end)).toBe(block);
    expect(citationMarkers(t)).toEqual([]);
    expect(missing(t)).toEqual(["매출은 이래요.", block]);
  });

  it("cited like a table: by the sentence right before it or a 출처 line right after it", () => {
    const block = fence("stats", { items: [{ label: "매출", value: 1720 }] });
    expect(missing(`첫 문장이에요. 매출은 이래요[1].\n\n${block}`)).toEqual([]);
    expect(missing(`매출 정리:\n\n${block}\n\n출처: 가나다 신문[1]`)).toEqual([]);
    // Not cited: the sentence before has no marker, the line after is no caption.
    expect(missing(`매출은 이래요[1]. 그 밖의 이야기예요.\n\n${block}`)).toEqual([block]);
    expect(missing(`매출은 이래요[1].\n\n${block}\n\n이건 출처 줄이 아니에요[1].`)).toEqual([]);
  });

  it("a block that is not drawn (invalid, unclosed, another language) is ordinary code — never flagged", () => {
    for (const t of [
      `${fence("chart", { type: "radar" })}`,
      '```chart\n{"type":"bar"',
      fence("json", BAR),
      fence("stats", { items: [] }),
    ]) {
      expect(
        units(t).some((u) => u.visual),
        t,
      ).toBe(false);
      expect(missing(t), t).toEqual([]);
    }
  });

  it("steps: its shown words go to the opinion rule — framed in every sentence, not flagged", () => {
    const opinion = fence("steps", {
      steps: [{ title: "제 판단으로는 먼저 예약하는 게 좋아요" }, { title: "제 생각에는 그다음 결제예요" }],
    });
    expect(missing(opinion)).toEqual([]);
    const fact = fence("steps", { steps: [{ title: "예약해요" }] });
    expect(missing(fact)).toEqual([fact]);
    expect(units(fact).find((u) => u.visual)!.shown).toBe("예약해요");
  });

  it("callouts: the marker line is not read; a marker alone is no paragraph; an ordinary quote is unchanged", () => {
    expect(missing("> [!NOTE]\n> 제 생각에는 먼저 확인하는 게 좋아요.")).toEqual([]);
    expect(missing("> [!NOTE]\n>\n> 제 판단으로는 괜찮아요.")).toEqual([]);
    const t = "> [!WARNING]\n> 마감은 금요일이에요.";
    const u = units(t).find((x) => x.kind === "body")!;
    expect(u.lead).toBe("[!WARNING]\n".length);
    expect(missing(t)).toEqual(["[!WARNING]\n> 마감은 금요일이에요."]);
    expect(missing("> 그냥 인용이에요.")).toEqual(["그냥 인용이에요."]);
  });

  it("#391: the units `citationUnits` returns keep a link line's address and a note or tip box's type", () => {
    const t = [
      "[보고서 열기](/a/x1)",
      "> [!TIP]\n> 짧은 안내예요.\n>\n> - 항목이에요",
      "> [!WARNING]\n> 주의예요.",
      "- [목록 속 링크](/a/x2)",
      "> 그냥 인용이에요.",
    ].join("\n\n");
    const body = units(t).filter((u) => u.kind === "body");
    expect(body.map((u) => [t.slice(u.start, u.end), u.link, u.callout])).toEqual([
      ["[보고서 열기](/a/x1)", "/a/x1", undefined],
      ["[!TIP]\n> 짧은 안내예요.", undefined, "tip"],
      ["- 항목이에요", undefined, "tip"],
      ["[!WARNING]\n> 주의예요.", undefined, undefined],
      ["- [목록 속 링크](/a/x2)", undefined, undefined],
      ["그냥 인용이에요.", undefined, undefined],
    ]);
    // A report's cleanup reads no callout (R4): no box there.
    expect(citationUnits(t, [0], new Set(), { visual: false }).some((u) => u.callout)).toBe(false);
    // The tip's two are not flagged; a link line is the server's to judge (whose its artifact is) — flagged here.
    expect(missing(t)).toEqual([
      "[보고서 열기](/a/x1)",
      "[!WARNING]\n> 주의예요.",
      "- [목록 속 링크](/a/x2)",
      "그냥 인용이에요.",
    ]);
    // Joined across a tool call to another part's words, a link line keeps no address (C2 (f)).
    const joined = "[보고서 열기](/a/x1)신청은 금요일에 마감돼요.";
    const cut = citationUnits(joined, [0, "[보고서 열기](/a/x1)".length]);
    expect(cut.map((u) => [joined.slice(u.start, u.end), u.link])).toEqual([[joined, undefined]]);
    expect(citationUnits("[보고서 열기](/a/x1)").map((u) => u.link)).toEqual(["/a/x1"]);
  });

  it("#391 review 1: a link by reference keeps its definition's address; a boxed item where its words begin", () => {
    // The first definition of a label, as the screen follows it; none, no link (its words only).
    const ref = "[보고서 열기][doc]\n\n[DOC]: /a/x1\n[doc]: /a/x2";
    expect(units(ref).map((u) => [ref.slice(u.start, u.end), u.link])).toEqual([
      ["[보고서 열기][doc]", "/a/x1"],
    ]);
    expect(units("[보고서 열기][none]").map((u) => u.link)).toEqual([undefined]);
    // `bullet`: a boxed item's marker to where the parser starts its words — a marker alone on its first line with
    // the line break after it, a task box too; never on an item outside a note or tip box.
    const t = "> [!NOTE]\n> 1. 첫 항목\n> 2.\n>    다음 항목\n> - [ ] 할 일\n\n- 밖의 항목";
    expect(
      units(t)
        .filter((u) => u.kind === "body")
        .map((u) => [t.slice(u.start, u.end), t.slice(u.start, u.start + (u.bullet ?? 0)), u.callout]),
    ).toEqual([
      ["1. 첫 항목", "1. ", "note"],
      ["2.\n>    다음 항목", "2.\n>    ", "note"],
      ["- [ ] 할 일", "- [ ] ", "note"],
      ["- 밖의 항목", "", undefined],
    ]);
    // A number on the first line of a box's paragraph is its words (`2026.` cannot begin a list there): flagged.
    expect(missing("> [!NOTE]\n> 2026. 상반기 매출은 늘었어요.")).toEqual([
      "[!NOTE]\n> 2026. 상반기 매출은 늘었어요.",
    ]);
  });

  it("a lead-in right before a drawn block is a lead-in (not flagged) and cites it", () => {
    const block = fence("timeline", { events: [{ date: "2026", title: "출시" }] });
    expect(missing(`연혁은 이래요[1]:\n\n${block}`)).toEqual([]);
    expect(units(`연혁:\n\n${block}`)[0]!.kind).toBe("lead_in");
  });
});

describe("#265 review: precision, dense bars, missing slices, tiny and narrow ranges", () => {
  it("tooltips, the table and number cards keep the value as written; axis labels are the exact ticks", () => {
    const spec = chart({
      type: "line",
      labels: ["a", "b"],
      series: [{ name: "x", values: [1.234, 10000.5] }],
    });
    const l = chartLayout(spec, 640);
    expect(l.hits.map((h) => h.tip.rows[0]!.value)).toEqual(["1.234", "10,000.5"]);
    expect(chartTable(spec).rows).toEqual([
      ["a", 1.234],
      ["b", 10000.5],
    ]);
    const close = chartLayout(
      chart({ type: "line", labels: ["a", "b"], series: [{ name: "x", values: [10000, 10001] }] }),
      640,
    );
    const left = close.axes[0]!;
    expect(new Set(left.labels).size).toBe(left.labels.length);
    expect(left.labels).toContain("10,000.2");
    expect(close.shapes.some((s) => s.k === "text" && s.t === "10,001")).toBe(true); // the end label, in full
  });

  it("the supported range: the smallest values are drawn exactly; out-of-range values and narrow axes are refused", () => {
    const l = chartLayout(
      chart({ type: "line", labels: ["a", "b"], series: [{ name: "x", values: [1e-9, 3e-9] }] }),
      640,
    );
    for (const n of numbersOf(l)) expect(Number.isFinite(n)).toBe(true);
    expect(l.axes[0]!.labels.every((t) => /^0(\.\d+)?$/.test(t))).toBe(true);
    expect(
      reason("chart", { type: "line", labels: ["a", "b"], series: [{ name: "x", values: [1e-22, 2e-22] }] }),
    ).toBe("series[0].values[0]: 값이 너무 작아요 (0이 아니면 절댓값 0.000000001 이상만 그려요)");
    expect(
      reason("chart", { type: "line", labels: ["a"], series: [{ name: "x", values: [0.1234567891] }] }),
    ).toBe("series[0].values[0]: 소수점 아래가 너무 길어요 (9자리까지만 그려요)");
    expect(
      reason("chart", {
        type: "line",
        labels: ["a", "b"],
        series: [{ name: "x", values: [100000000, 100000000.05] }],
      }),
    ).toMatch(/^values: 값의 범위가 차트로 그리기에 너무 좁아요/);
    // Bars grow from 0: their axis is 0 to the top, never too narrow.
    expect(
      reason("chart", {
        type: "bar",
        labels: ["a", "b"],
        series: [{ name: "x", values: [100000000, 100000000.05] }],
      }),
    ).toBe("ok");
    // All equal: the 0-based axis.
    expect(
      reason("chart", { type: "line", labels: ["a", "b"], series: [{ name: "x", values: [5, 5] }] }),
    ).toBe("ok");
  });

  it("pie and donut: a missing value is no share ('값 없음', empty in the table), a real 0 is 0%", () => {
    const spec = chart({
      type: "donut",
      labels: ["a", "b", "c"],
      series: [{ name: "x", values: [10, null, 0] }],
    });
    const l = chartLayout(spec, 640);
    const texts = l.shapes.filter((s) => s.k === "text").map((s) => (s as { t: string }).t);
    expect(texts).toEqual(expect.arrayContaining(["100%", "값 없음", "0%"]));
    expect(chartTable(spec).rows).toEqual([
      ["a", 10, "100%"],
      ["b", null, null],
      ["c", 0, "0%"],
      ["합계", 10, "100%"],
    ]);
    expect(l.hits).toHaveLength(1);
  });

  it("invariants on many random supported specs: geometry, exact ticks covering the data, one grid for both axes", () => {
    let seed = 265;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
    const bad: string[] = [];
    let checked = 0;
    for (let k = 0; k < 300; k++) {
      const type = CHART_TYPES[k % CHART_TYPES.length]!;
      // Values as decimal tokens (as a model writes them), never via a double: integer digits and up to 9 decimals.
      const d = [0, 1, 2, 3, 6, 9][int(0, 5)]!;
      const intLen = [1, 2, 5, 9, 13][int(0, 4)]!;
      const digits = (len: number) => Array.from({ length: len }, () => int(0, 9)).join("");
      const token = (neg: boolean) => {
        const ip = String(BigInt(`1${digits(intLen - 1)}`) * (rnd() < 0.2 ? 0n : 1n));
        const fp = d ? digits(d) : "";
        return `${neg && rnd() < 0.3 ? "-" : ""}${ip}${fp ? `.${fp}` : ""}`;
      };
      const tokens: string[] = [];
      /** A placeholder for a raw token: replaced in the JSON text below. */
      const always = (neg: boolean) => {
        tokens.push(token(neg));
        return `§${tokens.length - 1}§`;
      };
      const fall = type === "waterfall"; // every value there, one series
      const value = (neg: boolean) => (!fall && rnd() < 0.1 ? null : always(neg));
      const pie = type === "pie" || type === "donut";
      const whole = pie || type === "stacked100"; // no negatives
      const n = pie
        ? int(1, 8)
        : fall
          ? int(2, 20)
          : int(1, type === "heatmap" ? 31 : type === "stacked100" ? 30 : 60);
      const m =
        pie || fall
          ? 1
          : type === "dumbbell"
            ? 2
            : int(type === "combo" || type === "stacked100" ? 2 : 1, type === "heatmap" ? 24 : 8);
      const spec =
        type === "scatter"
          ? {
              type,
              series: Array.from({ length: m }, (_, j) => ({
                name: `s${j}`,
                points: Array.from({ length: int(1, 40) }, () => ({
                  x: always(true),
                  y: always(true),
                })),
              })),
            }
          : {
              type,
              labels: Array.from({ length: n }, (_, i) => `분류 ${i + 1}`),
              series: Array.from({ length: m }, (_, j) => ({
                name: `계열 ${j}`,
                values: Array.from({ length: n }, (_, i) => (i === 0 ? always(false) : value(!whole))),
                ...(type === "combo"
                  ? {
                      mark: j === 0 ? "bar" : j === 1 ? "line" : rnd() < 0.5 ? "bar" : "line",
                      axis: j === 1 ? "right" : "left",
                    }
                  : {}),
              })),
            };
      const raw = JSON.stringify(spec).replace(/"(§(\d+)§|\d+)"/g, (_, all: string, i?: string) =>
        i !== undefined ? tokens[Number(i)]! : all,
      );
      const r = parseVisualBlock("chart", raw);
      const sig = (t: string) =>
        t.replace(/^-/, "").replace(".", "").replace(/^0+/, "").replace(/0+$/, "").length;
      if (!r.ok) {
        // Refused only for a reason of the supported range — never for a token it should take.
        if (!/유효숫자|너무 좁아요|소수점 아래|너무 작아요|합계가 0/.test(r.reason))
          bad.push(`refused: ${r.reason}`);
        if (/유효숫자/.test(r.reason) && !tokens.some((t) => sig(t) > 15))
          bad.push(`refused a short token: ${r.reason}`);
        continue;
      }
      if (tokens.some((t) => sig(t) > 15)) bad.push(`took a token over 15 digits`);
      // Each value reads exactly as its token (trailing zeros of the fraction aside).
      const c0 = r.block.spec as InlineChart;
      if (c0.type !== "scatter") {
        const shown = c0.series
          .flatMap((s) => s.values)
          .filter((v): v is number => v !== null)
          .map(formatNumber);
        const want = (t: string) =>
          t
            .replace(/(\.\d*?)0+$/, "$1")
            .replace(/\.$/, "")
            .replace(
              /^(-?)(\d+)/,
              (_m, sg: string, ip: string) => `${sg}${ip.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`,
            )
            .replace(/^-0$/, "0");
        if (shown.join("|") !== tokens.map(want).join("|"))
          bad.push(`values read differently: ${shown.slice(0, 3)} vs ${tokens.slice(0, 3).map(want)}`);
      }
      const c = r.block.spec as InlineChart;
      for (const width of [280, 360, 760]) {
        const l = chartLayout(c, width);
        const where = `${type} d${d} i${intLen} ${width}`;
        if (!numbersOf(l).every(Number.isFinite)) bad.push(`${where}: not finite`);
        for (const sh of l.shapes) {
          if (sh.k === "path")
            for (const a of sh.d.matchAll(/A(-?[\d.]+) (-?[\d.]+) /g))
              if (Number(a[1]) < 0 || Number(a[2]) < 0) bad.push(`${where}: radius ${a[0]}`);
          if (sh.k === "circle" && sh.r < 0) bad.push(`${where}: circle`);
        }
        for (const h of l.hits)
          if (h.area.k === "rect" && (h.area.w < 0 || h.area.h < 0)) bad.push(`${where}: hit`);
        for (const axis of l.axes) {
          const t = axis.ticks;
          if (!t.every((v, i) => i === 0 || v > t[i - 1]!))
            bad.push(`${where}: ${axis.side} ticks not increasing`);
          if (new Set(axis.labels).size !== axis.labels.length)
            bad.push(`${where}: ${axis.side} labels alike`);
          // Each label is its tick exactly.
          axis.labels.forEach((lab, i) => {
            const u = /(만|억|조)$/.exec(lab)?.[1];
            const v =
              Number(lab.replace(/[,만억조]/g, "")) *
              (u === "만" ? 1e4 : u === "억" ? 1e8 : u === "조" ? 1e12 : 1);
            if (Math.abs(v - t[i]!) > Math.abs(t[i]!) * 1e-12)
              bad.push(`${where}: ${axis.side} label ${lab} ≠ ${t[i]}`);
          });
        }
        // The data inside the ticks (non-stacked kinds — a stack's sums are its own).
        if (c.type !== "stacked" && c.type !== "stacked100" && c.type !== "pie" && c.type !== "donut") {
          const sides =
            c.type === "scatter"
              ? [
                  { side: "x", vs: c.series.flatMap((s) => s.points.map((p) => p.x)) },
                  { side: "y", vs: c.series.flatMap((s) => s.points.map((p) => p.y)) },
                ]
              : c.type === "combo"
                ? (["left", "right"] as const).map((side) => ({
                    side,
                    vs: c.series
                      .filter((s) => (s.axis ?? "left") === side)
                      .flatMap((s) => s.values.filter((v): v is number => v !== null)),
                  }))
                : c.type === "waterfall"
                  ? [
                      {
                        side: "x",
                        vs: [
                          0,
                          ...runningTotals(c.series[0]!.values).map((u) =>
                            Number(formatUnits(u).replaceAll(",", "")),
                          ),
                        ],
                      },
                    ]
                  : [
                      {
                        side: c.type === "hbar" || c.type === "dumbbell" ? "x" : "left",
                        vs: c.series.flatMap((s) => s.values.filter((v): v is number => v !== null)),
                      },
                    ];
          for (const { side, vs } of sides) {
            const a = l.axes.find((x) => x.side === side);
            if (!a || !vs.length) continue;
            if (a.ticks[0]! > Math.min(...vs) || a.ticks.at(-1)! < Math.max(...vs))
              bad.push(`${where}: ${side} ticks miss the data`);
          }
        }
        // Axis labels never touch: across along a horizontal axis, a line apart on a vertical one; inside the drawing.
        for (const axis of l.axes) {
          const idx = axis.labels.map((_, i) => i).filter((i) => axis.show?.[i] ?? true);
          for (let q = 1; q < idx.length; q++) {
            const [i, j] = [idx[q - 1]!, idx[q]!];
            const need =
              axis.side === "x" ? (textWidth(axis.labels[i]!, 11) + textWidth(axis.labels[j]!, 11)) / 2 : 11;
            if (Math.abs(axis.px[j]! - axis.px[i]!) < need)
              bad.push(`${where}: ${axis.side} labels touch (${axis.labels[i]}, ${axis.labels[j]})`);
          }
          if (axis.side === "x")
            for (const i of idx) {
              const w = textWidth(axis.labels[i]!, 11) / 2;
              if (axis.px[i]! - w < 0 || axis.px[i]! + w > width)
                bad.push(`${where}: x label ${axis.labels[i]} cut`);
            }
        }
        // Every text inside the drawing (estimated widths).
        for (const sh of l.shapes)
          if (sh.k === "text") {
            const w = textWidth(sh.t, sh.size);
            const x0 = sh.anchor === "start" ? sh.x : sh.anchor === "end" ? sh.x - w : sh.x - w / 2;
            if (x0 < -0.5 || x0 + w > width + 0.5) bad.push(`${where}: text ${sh.t} outside`);
          }
        // A combo's two axes: one pixel grid.
        if (c.type === "combo") {
          const [left, right] = [
            l.axes.find((a) => a.side === "left")!,
            l.axes.find((a) => a.side === "right")!,
          ];
          if (left.px.length !== right.px.length || left.px.some((p, i) => Math.abs(p - right.px[i]!) > 0.11))
            bad.push(`${where}: combo grids differ`);
        }
      }
      checked++;
    }
    expect(bad).toEqual([]);
    expect(checked).toBeGreaterThan(150);
    // The case the review found: 30 categories × 6 series at 360px.
    const dense = chart({
      type: "bar",
      labels: Array.from({ length: 30 }, (_, i) => `${i + 1}일`),
      series: Array.from({ length: 6 }, (_, j) => ({
        name: `s${j}`,
        values: Array.from({ length: 30 }, (_, i) => i + j + 1),
      })),
    });
    const svg = svgMarkup(chartLayout(dense, 360), () => "#000");
    expect(svg).not.toMatch(/A-|NaN/);
  }, 60_000);

  it("fences: closed by the closing line — an empty closed block is closed, an open one with a blank line is not", () => {
    expect(fenceClosed("```stats\n\n```", "")).toBe(true);
    expect(fenceClosed("```stats\n```", "")).toBe(true);
    expect(fenceClosed("```stats\n\n", "")).toBe(false);
    expect(fenceClosed("```x\n    ```", "    ```")).toBe(false);
    expect(fenceClosed("```x\n> {}\n> ```", "{}")).toBe(true);
    expect(fenceClosed("````x\n```\n````", "```")).toBe(true);
    expect(fenceClosed("````x\n```", "```")).toBe(false);
    expect(reason("stats", "")).toBe("내용이 비어 있어요");
  });
});

describe("#265 review 2차: direct labels never sit on category labels", () => {
  /** Estimated boxes of a layout's texts (the layout's own width estimate; 11px text ≈ 9px above its baseline). */
  const boxes = (l: ChartLayout) =>
    l.shapes.flatMap((s) => {
      if (s.k !== "text") return [];
      const w = textWidth(s.t, s.size);
      const x0 = s.anchor === "start" ? s.x : s.anchor === "end" ? s.x - w : s.x - w / 2;
      return [{ t: s.t, x0, x1: x0 + w, y0: s.y - s.size * 0.8, y1: s.y + s.size * 0.2 }];
    });
  const overlaps = (l: ChartLayout) => {
    const b = boxes(l);
    const out: string[] = [];
    for (let i = 0; i < b.length; i++)
      for (let j = i + 1; j < b.length; j++) {
        const [p, q] = [b[i]!, b[j]!];
        if (p.x0 < q.x1 && q.x0 < p.x1 && p.y0 < q.y1 && q.y0 < p.y1) out.push(`${p.t} × ${q.t}`);
      }
    return out;
  };

  it("negative bars at 360px: their value labels have room, apart from every other text", () => {
    for (const type of ["bar", "hbar"] as const)
      for (const values of [
        [-100, 200],
        [-200, 100],
        [-5, -1],
        [-100, 200, -50, 75],
      ]) {
        const spec = chart({
          type,
          labels: values.map((_, i) => `${i + 1}분기`),
          series: [{ name: "실적", values }],
        });
        for (const width of [280, 360, 640]) {
          const l = chartLayout(spec, width);
          expect(overlaps(l), `${type} ${values} ${width}`).toEqual([]);
          // Every value is still labelled somewhere: on the bar or (when it would not fit) in its tooltip.
          const labelled = l.shapes.filter((s) => s.k === "text" && values.map(String).includes(s.t)).length;
          expect(labelled + 0, `${type} ${values} ${width}`).toBeGreaterThanOrEqual(values.length - 1);
        }
      }
  });
});

describe("#575: a horizontal bar's name is not cut where it surely has room", () => {
  const hbar = (labels: string[]) =>
    chart({ type: "hbar", labels, series: [{ name: "생활비", values: labels.map((_, i) => 120 + i) }] });
  const names = (l: ChartLayout) =>
    texts(l)
      .filter((t) => t.fill === "fg" && t.anchor === "end")
      .map((t) => t.t);
  const months = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `${from + i}월`);
  const HANGUL = Array.from({ length: 20 }, (_, i) =>
    "가나다라마바사아자차카타파하거너더러머버".slice(0, i + 1),
  );
  const MIXED = [
    "2026년 10월",
    "Q3 매출",
    "iPhone 17 Pro",
    "KTX-산천",
    "A동 1203호",
    "CO2 배출량",
    "서울 25개 구",
    "Wi-Fi 6E",
  ];
  const CHARTS = [
    months(8, 12),
    months(1, 40),
    ...[...months(1, 40), ...HANGUL, ...MIXED].map((l) => [l]),
    HANGUL,
    MIXED,
  ];

  it("August to December are written whole (C1)", () => {
    for (const width of [280, 360, 390, 760])
      expect(names(chartLayout(hbar(months(8, 12)), width))).toEqual(["8월", "9월", "10월", "11월", "12월"]);
  });

  /** The names as they were drawn before #575 (at the same place, 11px). */
  const before = (labels: string[], width: number) => {
    const room = Math.min(width * 0.34, Math.max(...labels.map((l) => textWidth(l, 11)))) + 10 - 10;
    return labels.map((l) => fitText(l, 11, room));
  };
  const nameOf = (l: ChartLayout) => texts(l).find((t) => t.fill === "fg" && t.anchor === "end")!;

  it("a name of months or Hangul ends in … only where it is wider than 34%, whatever is beside it (C1)", () => {
    for (const labels of [...[...months(1, 40), ...HANGUL].map((l) => [l]), months(1, 40), HANGUL])
      for (const width of [280, 360, 760])
        expect(
          names(chartLayout(hbar(labels), width)).map((t) => t.endsWith("…")),
          `${labels} ${width}`,
        ).toEqual(labels.map((l) => textWidth(l, 11) > width * 0.34));
    // To the pixel: the narrowest drawing a name is whole in, and the one 1px narrower.
    for (const l of HANGUL.slice(9)) {
      const width = Math.ceil(textWidth(l, 11) / 0.34);
      expect(names(chartLayout(hbar([l]), width))).toEqual([l]);
      expect(names(chartLayout(hbar([l]), width - 1))[0]).toMatch(/…$/);
    }
  });

  it("a name that was whole at the very edge of its room still is (C2)", () => {
    // 127.16000000000003px wide, where 34% of 374 is 127.16000000000001: only `+ 10 - 10` rounds it to a fit.
    expect(names(chartLayout(hbar(["1234567890123456rriiA"]), 374))).toEqual(["1234567890123456rriiA"]);
  });

  it("names of digits and brackets that were cut inside the drawing are as they were (C3, reviews 1 and 2)", () => {
    for (const [l, width] of [
      ["12345678901234567A8", 360],
      ["[0r](00)(00)(00)(00)0000", 390],
    ] as const) {
      const drawn = chartLayout(hbar([l]), width);
      expect(before([l], width)[0]).toMatch(/…$/);
      expect(names(drawn)).toEqual(before([l], width));
      expect(nameOf(drawn).size).toBe(11);
      expect(widestOverlaps(drawn)).toEqual([]);
    }
  });

  it("the ample width is never under the wide estimate, the test's widest letters or a measured one", () => {
    const under: string[] = [];
    for (let c = 0x20; c < 0x20000; c++) {
      if ((c >= 0x7f && c < 0xa0) || (c >= 0xd800 && c < 0xe000) || c === 0x2028 || c === 0x2029) continue;
      const ch = String.fromCodePoint(c);
      if (ampleWidth(ch, 1) < Math.max(textWidth(ch, 1, true), widest(ch, 1))) under.push(ch);
    }
    expect(under).toEqual([]);
    // Chromium at 11px, the widest of the four fonts: the letters both estimates hold too narrow, one of each kind.
    const MEASURED = {
      " ": 0.32003,
      "(": 0.5,
      ":": 0.5,
      ".": 0.345,
      "0": 0.68,
      "~": 0.73,
      "=": 0.768,
      "&": 0.815,
      "%": 1,
    };
    for (const [ch, w] of Object.entries({
      ...MEASURED,
      W: 1.023,
      "@": 1.015,
      "★": 1.022,
      "℃": 1.193,
      "🏠": 1.273,
    }))
      expect(ampleWidth(ch, 1), ch).toBeGreaterThanOrEqual(w);
  });

  it("no name that was inside is out now, and one is whole or as it was (C2, C3)", () => {
    const LETTERS = {
      digits: "1234567890",
      capitals: "MANWOMBERS",
      mixed: "2026년A동1203호KTXm",
      brackets: "[0r](00):[1]r(2024):0",
      // The review's own name, all of it: its counterexample is one of these.
      review: "[0r](00)(00)(00)(00)0000",
    };
    let madeWhole = 0;
    let asItWas = 0;
    for (const letters of Object.values(LETTERS))
      for (const width of [280, 360, 390, 760])
        for (let from = 0; from < letters.length; from++)
          for (let n = 2; n <= 40; n++) {
            const l = letters.repeat(41).slice(from, from + n);
            if (textWidth(l, 11) > width * 0.34) break;
            const now = nameOf(chartLayout(hbar([l]), width));
            const old = before([l], width)[0]!;
            expect(now.size).toBe(11);
            expect(now.t, `${l} ${width}`).toBe(ampleWidth(l, 11) <= now.x ? l : old);
            if (old !== l && now.t === l) madeWhole++;
            else if (old !== l) asItWas++;
            if (widest(old, 11) <= now.x + 0.1)
              expect(widest(now.t, 11), `${l} ${width}`).toBeLessThanOrEqual(now.x + 0.1);
          }
    expect(madeWhole).toBeGreaterThan(0);
    expect(asItWas).toBeGreaterThan(0);
  });

  it("no name leaves the drawing or lies on another text, even in the widest letters (C3)", () => {
    for (const labels of CHARTS)
      for (const width of [280, 360, 760]) {
        const l = chartLayout(hbar(labels), width);
        const drawn = names(l);
        expect(
          widestOverlaps(l).filter((o) => drawn.some((t) => o.includes(t))),
          `${labels} ${width}`,
        ).toEqual([]);
      }
  });
});
