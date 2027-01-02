import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  cellText,
  chartLayout,
  chartTable,
  csvText,
  parseVisualBlock,
  svgMarkup,
  type ChartLayout,
  type InlineChart,
  type VzShape,
} from "../src/index.js";
import { overlaps, texts } from "./visual-letters.js";

/**
 * A combo of one axis (#765): bars and a line of one unit are on one scale, which has 0 in it — a month short of its
 * goal is under the goal's line. A combo of two axes is as it was: its pin is in visual-golden.test.ts.
 */
type Spec = Record<string, unknown>;
const WIDTHS = [280, 360, 640, 760];
const GOAL: Spec = {
  type: "combo",
  title: "모은 책과 목표",
  labels: ["1월", "2월", "3월", "4월"],
  series: [
    { name: "모은 책", values: [12, 21, 33, 52], mark: "bar" },
    { name: "목표", values: [15, 30, 45, 50], mark: "line" },
  ],
  xLabel: "달",
  yLabel: "책",
  unit: "권",
  source: "책장",
};
/** A Pareto chart as the instructions say: shares and their running total, both in percent. */
const PARETO: Spec = {
  type: "combo",
  title: "늦은 까닭",
  labels: ["늦잠", "버스", "준비물", "기타"],
  series: [
    { name: "비율", values: [50, 25, 15, 10], mark: "bar" },
    { name: "누적 비율", values: [50, 75, 90, 100], mark: "line" },
  ],
  unit: "%",
};
const parsed = (spec: Spec) => parseVisualBlock("chart", JSON.stringify(spec));
function chart(spec: Spec): InlineChart {
  const r = parsed(spec);
  if (!r.ok) throw new Error(r.reason);
  return r.block.spec as InlineChart;
}
const reason = (spec: Spec) => {
  const r = parsed(spec);
  return r.ok ? "ok" : r.reason;
};
type Series = { name: string; values: (number | null)[]; mark: "bar" | "line"; axis?: string };
const withAxes = (...axes: (string | undefined)[]): Spec => ({
  ...GOAL,
  series: (GOAL.series as Series[]).map((s, i) => (axes[i] ? { ...s, axis: axes[i] } : s)),
});
/** Everything a chart gives: its layout with the hover texts, its SVG, its table and its CSV at each width. */
function all(spec: Spec) {
  const c = chart(spec);
  const t = chartTable(c);
  return [
    ...[280, 360, 760].map((w) => {
      const l = chartLayout(c, w);
      return JSON.stringify(l) + svgMarkup(l, (p) => `var(--vz-${p})`, { fluid: true, titles: true });
    }),
    JSON.stringify(t) + JSON.stringify(t.rows.map((row) => row.map(cellText))),
    csvText(t.columns, t.rows),
  ].join("\n");
}

/** Where a value is on the left axis, from its first and last tick. */
function at(l: ChartLayout) {
  const { ticks, px } = l.axes![0]!;
  const [t0, t1, p0, p1] = [ticks[0]!, ticks.at(-1)!, px[0]!, px.at(-1)!];
  return (v: number) => p0 + ((v - t0) / (t1 - t0)) * (p1 - p0);
}
/** The line's dots, without its key in the legend. */
const dots = (l: ChartLayout, paint: string) => {
  const top = l.axes![0]!.px.at(-1)!;
  return l.shapes.filter(
    (s): s is Extract<VzShape, { k: "circle" }> => s.k === "circle" && s.fill === paint && s.cy >= top - 5,
  );
};
/** The bars' paths. */
const barPaths = (l: ChartLayout, paint: string) =>
  l.shapes.flatMap((s) => (s.k === "path" && s.fill === paint ? [s.d] : []));

describe("a combo of one axis (#765 C1, C2)", () => {
  it.each(WIDTHS)("%ipx: one scale with 0 in it, the line's dots on it, no right axis", (width) => {
    for (const spec of [GOAL, PARETO]) {
      const l = chartLayout(chart(spec), width);
      expect(l.axes!.map((a) => a.side)).toEqual(["left"]);
      const { ticks } = l.axes![0]!;
      expect(ticks[0]).toBe(0);
      const y = at(l);
      const [bars, line] = spec.series as [Series, Series];
      expect(dots(l, "s1").map((d) => d.cy)).toEqual(
        line.values.map((v) => expect.closeTo(y(v!), 0) as number),
      );
      // Each bar goes from 0 to its own value on the same scale.
      const ends = barPaths(l, "s0")
        .map((d) => /^M[\d.]+ ([\d.]+)V[\d.]+A[\d.]+ [\d.]+ 0 0 1 [\d.]+ ([\d.]+)H/.exec(d))
        .flatMap((m) => (m ? [[Number(m[1]), Number(m[2])]] : []))
        .slice(-bars.values.length);
      expect(ends).toEqual(
        bars.values.map((v) => [expect.closeTo(y(0), 0) as number, expect.closeTo(y(v!), 0) as number]),
      );
      // No second column of numbers to the right of the plot.
      const right = texts(l).filter(
        (t) => t.anchor === "start" && t.x > width - 60 && /^[\d,.]+%?$/.test(t.t),
      );
      expect(right).toEqual([]);
    }
  });

  it("a month short of its goal is under the goal's dot, one over it above", () => {
    const l = chartLayout(chart(GOAL), 360);
    const y = at(l);
    const goal = dots(l, "s1").map((d) => d.cy);
    const made = (GOAL.series as Series[])[0]!.values.map((v) => y(v!));
    expect(made.map((m, i) => m > goal[i]!)).toEqual([true, true, true, false]);
  });

  it("values far from 0, and below it: 0 is on the scale all the same", () => {
    const of = (a: number[], b: number[]) =>
      chartLayout(
        chart({
          ...GOAL,
          series: [
            { name: "가", values: [...a, null, null], mark: "bar" },
            { name: "나", values: [...b, null, null], mark: "line" },
          ],
        }),
        360,
      ).axes![0]!.ticks;
    expect(of([980, 990], [985, 995])[0]).toBe(0);
    expect(of([-980, -990], [-985, -995]).at(-1)).toBe(0);
    expect(of([5, 6], [-40, 90])).toContain(0);
  });

  it("the legend names the series alone, and the drawing is called 막대·선 차트", () => {
    const l = chartLayout(chart(GOAL), 640);
    const said = texts(l).map((t) => t.t);
    expect(said).toEqual(expect.arrayContaining(["모은 책", "목표", "책 (권)"]));
    expect(said.filter((t) => t.includes("축"))).toEqual([]);
    expect(l.label).toBe("모은 책과 목표 — 막대·선 차트, 항목 4개, 계열 2개");
    const two = chartLayout(chart({ ...withAxes(undefined, "right"), unit2: "%" }), 640);
    expect(two.label).toBe("모은 책과 목표 — 막대·선 이중 축 차트, 항목 4개, 계열 2개");
    expect(texts(two).map((t) => t.t)).toEqual(
      expect.arrayContaining(["모은 책 · 왼쪽 축", "목표 · 오른쪽 축"]),
    );
  });

  it("every series has the one unit in the hover text, the table and the CSV", () => {
    expect(chartLayout(chart(GOAL), 640).hits[1]!.tip).toEqual({
      title: "2월",
      rows: [
        { name: "모은 책", value: "21권", paint: "s0" },
        { name: "목표", value: "30권", paint: "s1" },
      ],
    });
    const t = chartTable(chart(GOAL));
    expect(t.columns).toEqual(["달", "모은 책 (권)", "목표 (권)"]);
    expect(t.rows[2]).toEqual(["3월", 33, 45]);
    expect(csvText(t.columns, t.rows)).toBe(
      "\uFEFF달,모은 책 (권),목표 (권)\r\n1월,12,15\r\n2월,21,30\r\n3월,33,45\r\n4월,52,50\r\n",
    );
  });

  it('`axis: "left"` written on one series or on all is the same as none', () => {
    const plain = all(GOAL);
    for (const axes of [
      ["left", "left"],
      ["left", undefined],
      [undefined, "left"],
    ])
      expect(all(withAxes(...axes))).toBe(plain);
  });

  it("no letter on another or out of the drawing; long names are cut where a bar chart's are", () => {
    const long = "한 해 동안 온 식구가 읽은 책을 모두 더한 수";
    const series = (GOAL.series as Series[]).map((s, i) => ({ ...s, name: `${long} ${i}` }));
    const crowded = { ...GOAL, yLabel: long };
    const bars = series.map(({ name, values }) => ({ name, values }));
    for (const w of WIDTHS) {
      for (const spec of [GOAL, PARETO]) expect(overlaps(chartLayout(chart(spec), w)), `${w}`).toEqual([]);
      // Where Hangul is widest a legend's cut name may reach past the edge, in every chart with such a legend.
      expect(overlaps(chartLayout(chart({ ...crowded, series }), w)), `${w}`).toEqual(
        overlaps(chartLayout(chart({ ...crowded, type: "bar", series: bars }), w)),
      );
    }
  });

  it("is drawn as it was first made: layout, SVG, table and CSV", () => {
    const sha = (t: string) => crypto.createHash("sha256").update(t).digest("hex");
    expect([GOAL, PARETO].map((s) => sha(all(s)))).toEqual([
      "a8fc4e1f9bed2378f4690b2fd35696bff5559b677e21101c1775af7b91be3c42",
      "4c9fc7c9419fc836f16daf18479d7fc8afebf47b3dc425469a27e2d09ee94699",
    ]);
  });
});

describe("what a combo is refused for (#765 C3)", () => {
  const [bar, line] = GOAL.series as [Series, Series];
  it("all on the right axis: leave `axis` out", () => {
    expect(reason({ ...withAxes("right", "right"), unit2: "권" })).toBe(
      '콤보 차트의 계열이 모두 오른쪽(axis: "right") 축이에요 — 한 축이면 axis를 빼세요',
    );
  });
  it.each(["unit2", "y2Label"])("%s with no series on the right axis", (field) => {
    const why = 'unit2와 y2Label은 오른쪽(axis: "right") 축을 쓰는 계열이 있을 때만 쓸 수 있어요';
    expect(reason({ ...GOAL, [field]: "권" })).toBe(why);
    expect(reason({ ...withAxes("left", "left"), [field]: "권" })).toBe(why);
    expect(reason({ ...withAxes(undefined, "right"), [field]: "권" })).toBe("ok");
  });
  it("bars alone, or lines alone, on one axis and on two: as before", () => {
    const why = '콤보 차트에는 막대(mark: "bar") 계열과 선(mark: "line") 계열이 모두 있어야 해요';
    for (const s of [bar, line])
      for (const axis of [undefined, "right"])
        expect(reason({ ...GOAL, series: [s, { ...s, name: "다른 것", ...(axis ? { axis } : {}) }] })).toBe(
          why,
        );
  });
});
