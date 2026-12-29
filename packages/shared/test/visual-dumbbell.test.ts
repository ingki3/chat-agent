import { describe, expect, it } from "vitest";
import {
  VISUAL_LIMITS,
  cellText,
  chartLayout,
  chartPaints,
  chartTable,
  csvText,
  parseVisualBlock,
  svgMarkup,
  textWidth,
  type ChartLayout,
  type InlineChart,
} from "../src/index.js";
import { overlaps, texts, widest } from "./visual-letters.js";

/**
 * The dumbbell (#412): two values an item, before and after, as two dots on one axis with a line between them, and the
 * change as text — worked out exactly, in the drawing, the table and the CSV alike. A value and the unit are never cut or
 * rounded; only a name may be.
 */
type Spec = Record<string, unknown>;
type Values = (number | null)[];
const MONTHS: Spec = {
  type: "dumbbell",
  title: "지난달과 이번 달",
  labels: ["식비", "교육", "통신"],
  series: [
    { name: "10월", values: [92, 60, 18] },
    { name: "11월", values: [118, 60, 15] },
  ],
  unit: "만 원",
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
const of = (before: Values, after: Values, more: Spec = {}) =>
  chart({
    type: "dumbbell",
    labels: before.map((_, i) => `항목 ${i + 1}`),
    series: [
      { name: "전", values: before },
      { name: "후", values: after },
    ],
    ...more,
  });

const said = (l: ChartLayout) => texts(l).map((s) => s.t);
const areaOf = (l: ChartLayout, i = 0) => l.hits[i]!.area as { x: number; y: number; w: number; h: number };
/** What is drawn in a row: its dots, the ring that a dot is where the other lies on it, the line between (left to right). */
function row(l: ChartLayout, i: number) {
  const { y, h } = areaOf(l, i);
  const inside = (at: number) => at > y && at < y + h;
  return {
    dots: l.shapes.flatMap((s) => (s.k === "circle" && inside(s.cy) ? [{ x: s.cx, paint: s.fill }] : [])),
    rings: l.shapes.flatMap((s) => {
      const m = s.k === "path" && !s.fill ? /^M(\S+) (\S+)a(\S+) /.exec(s.d) : null;
      return m && inside(Number(m[2]))
        ? [{ x: Number(m[1]) + Number(m[3]), paint: (s as { stroke?: string }).stroke }]
        : [];
    }),
    lines: l.shapes.flatMap((s) =>
      s.k === "line" && s.y1 === s.y2 && inside(s.y1) ? [[s.x1, s.x2].sort((a, b) => a - b)] : [],
    ),
  };
}
/** The two dots of a row as drawn: how far apart, in the tenths of a pixel every place is written to, and in which form. */
function pair(l: ChartLayout, i: number) {
  const { dots, rings, lines } = row(l, i);
  const [before, after] = [rings[0] ?? dots[0]!, dots.at(-1)!];
  const form = [
    ...rings.map((r) => `ring ${r.paint}`),
    ...dots.map((d) => d.paint),
    ...lines.map(() => "line"),
  ];
  return { before: before.x, gap: Math.abs(Math.round(after.x * 10) - Math.round(before.x * 10)), form };
}
const RING = ["ring s0", "s1"];
const TWO = ["s0", "s1", "line"];
/** The changes written at the drawing's edge, from the top. */
const ends = (l: ChartLayout) =>
  texts(l)
    .filter((s) => s.anchor === "end" && s.x === l.width - 12)
    .map((s) => s.t);
/** Where the value axis has a value. */
const at = (l: ChartLayout, v: number) => {
  const { ticks, px } = l.axes[0]!;
  return px[0]! + ((v - ticks[0]!) / (ticks.at(-1)! - ticks[0]!)) * (px.at(-1)! - px[0]!);
};

describe("what a dumbbell says (#412 C1's exact sums, C3)", () => {
  it("a dot for before and one for after, each at its value on one axis from 0, a line between; the key names both", () => {
    const l = chartLayout(chart(MONTHS), 640);
    const [food, , phone] = [0, 1, 2].map((i) => row(l, i));
    expect(l.axes[0]!.ticks[0]).toBe(0);
    for (const [r, before, after] of [
      [food!, 92, 118],
      [phone!, 18, 15],
    ] as const) {
      expect(r.dots.map((d) => d.paint)).toEqual(["s0", "s1"]);
      expect(r.dots[0]!.x).toBeCloseTo(at(l, before), 0);
      expect(r.dots[1]!.x).toBeCloseTo(at(l, after), 0);
      expect(r.rings).toEqual([]);
      expect(r.lines).toEqual([r.dots.map((d) => d.x).sort((a, b) => a - b)]);
    }
    expect(said(l).slice(0, 3)).toEqual(["지난달과 이번 달", "10월", "11월"]);
    expect(l.label).toBe("지난달과 이번 달 — 덤벨 차트, 항목 3개");
    // The dots lie on the lines, not under them.
    const kinds = l.shapes.map((s) => (s.k === "line" && s.y1 === s.y2 ? "between" : s.k));
    expect(kinds.lastIndexOf("between")).toBeLessThan(kinds.lastIndexOf("circle") - 1);
  });

  it("the change has its sign, `0` none; the tooltip has both values and the change with the unit", () => {
    const l = chartLayout(chart(MONTHS), 640);
    expect(ends(l)).toEqual(["+26", "0", "-3"]);
    expect(l.hits.map((h) => h.tip)).toEqual([
      {
        title: "식비",
        rows: [
          { name: "10월", value: "92만 원", paint: "s0" },
          { name: "11월", value: "118만 원", paint: "s1" },
          { name: "변화", value: "+26만 원" },
        ],
      },
      {
        title: "교육",
        rows: [
          { name: "10월", value: "60만 원", paint: "s0" },
          { name: "11월", value: "60만 원", paint: "s1" },
          { name: "변화", value: "0만 원" },
        ],
      },
      {
        title: "통신",
        rows: [
          { name: "10월", value: "18만 원", paint: "s0" },
          { name: "11월", value: "15만 원", paint: "s1" },
          { name: "변화", value: "-3만 원" },
        ],
      },
    ]);
  });

  it("two dots within 3px of each other: the one before is a ring around, so both are seen; further apart, two dots", () => {
    // An axis from 0 to 1,000 over some 500px: a step of 1 is about half a pixel.
    const after = Array.from({ length: 21 }, (_, i) => 500 + i);
    const l = chartLayout(
      of(
        after.map(() => 500),
        after,
        { labels: after.map((_, i) => `${i}`), note: "눈금 0부터" },
      ),
      640,
    );
    const rows = after.map((_, i) => pair(l, i));
    for (const [i, { before, gap, form }] of rows.entries()) {
      expect(before).toBeCloseTo(at(l, 500), 0);
      expect(form, `${i}: ${gap / 10}px`).toEqual(gap <= 30 ? RING : TWO);
    }
    const close = rows.filter((r) => r.gap <= 30).length;
    expect(Math.min(close, rows.length - close)).toBeGreaterThan(3);
    // The same on the other side of it, and no other mark of theirs on the ring.
    const back = chartLayout(of([500, 1000], [499, 0]), 640);
    expect(row(back, 0)).toMatchObject({ dots: [{ paint: "s1" }], rings: [{ paint: "s0" }], lines: [] });
    const marks = back.shapes.filter((s) => s.k === "circle" || (s.k === "path" && !s.fill));
    // The key's two, then the first row's: its dot and the ring over it.
    expect(marks.slice(2, 4).map((s) => s.k)).toEqual(["circle", "path"]);
  });

  it.each([
    // 65.4 - 62.4 is 3.000000000000007 where 66 - 63 is 3 (#638 review 1).
    ["3px apart is a ring", 374, 30, RING],
    ["3.1px apart is two dots", 384, 31, TWO],
  ] as const)("the same distance is the same form, wherever the dots are: %s", (_what, width, gap, form) => {
    const [low, high] = [
      [98, 100, 1000],
      [108, 110, 1000],
    ];
    const labels = ["가", "나", "다"];
    for (const spec of [of(low!, high!, { labels }), of(high!, low!, { labels })]) {
      const l = chartLayout(spec, width);
      expect([0, 1].map((i) => pair(l, i))).toMatchObject([
        { gap, form },
        { gap, form },
      ]);
    }
  });

  it("every width from 280 to 900: the form follows the distance as drawn, to the tenth of a pixel", () => {
    // All along an axis to 1,000, up and down by what is about 3px at the width (the names and changes take some 75px).
    const from = Array.from({ length: 59 }, (_, i) => 16 * i + 20);
    const wrong: string[] = [];
    const seen = new Map<number, number>();
    for (let width = 280; width <= 900; width++) {
      const by = Math.round(3000 / (width - 75));
      const to = from.map((v, i) => (i % 2 ? v - by : v + by));
      const l = chartLayout(
        of([...from, 1000], [...to, 1000], { labels: [...from, 1000].map((_, i) => `${i}`) }),
        width,
      );
      for (let i = 0; i <= from.length; i++) {
        const { gap, form } = pair(l, i);
        seen.set(gap, (seen.get(gap) ?? 0) + 1);
        if (form.join() !== (gap <= 30 ? RING : TWO).join())
          wrong.push(`${width} row ${i}: ${gap / 10}px ${form.join()}`);
      }
    }
    expect(wrong).toEqual([]);
    // Both sides of the edge, and the edge itself, many times.
    for (const gap of [29, 30, 31]) expect(seen.get(gap), `${gap / 10}px`).toBeGreaterThan(100);
  });

  it("a missing side: one dot, no line, no change — not a 0; both missing: the name alone", () => {
    const spec = of([10, null, null, 40], [null, 20, null, 30]);
    for (const width of [280, 640]) {
      const l = chartLayout(spec, width);
      expect(row(l, 0)).toMatchObject({ dots: [{ paint: "s0" }], rings: [], lines: [] });
      expect(row(l, 1)).toMatchObject({ dots: [{ paint: "s1" }], rings: [], lines: [] });
      expect(row(l, 2)).toEqual({ dots: [], rings: [], lines: [] });
      expect(ends(l)).toEqual(["-10"]);
      expect(said(l)).toContain("항목 3");
      // No text of nothing.
      expect(said(l).every((t) => t.trim())).toBe(true);
      expect(l.hits.map((h) => h.tip.rows.map((r) => `${r.name} ${r.value}`))).toEqual([
        ["전 10", "후 값 없음"],
        ["전 값 없음", "후 20"],
        ["전 값 없음", "후 값 없음"],
        ["전 40", "후 30", "변화 -10"],
      ]);
    }
    const t = chartTable(spec);
    expect(t.rows.map((r) => r.map(cellText))).toEqual([
      ["항목 1", "10", "—", "—"],
      ["항목 2", "—", "20", "—"],
      ["항목 3", "—", "—", "—"],
      ["항목 4", "40", "30", "-10"],
    ]);
    expect(csvText(t.columns, t.rows)).toBe(
      "\uFEFF항목,전,후,변화\r\n항목 1,10,,\r\n항목 2,,20,\r\n항목 3,,,\r\n항목 4,40,30,-10\r\n",
    );
    // No item with both sides: nothing at the edge.
    expect(ends(chartLayout(of([1, null], [null, 2]), 360))).toEqual([]);
  });

  it.each<[string, number, number, string]>([
    ["without binary noise", 0.1, 0.3, "+0.2"],
    ["none", 0.3, 0.3, "0"],
    ["through 0", 100, -50, "-150"],
    ["below 0", -20, -5, "+15"],
    ["both 0", 0, 0, "0"],
    ["the largest and the smallest", 1e15, 1e-9, "-999,999,999,999,999.999999999"],
    ["the longest", -1e15, 1e-9, "+1,000,000,000,000,000.000000001"],
    ["from the smallest to the largest", -1e15, 1e15, "+2,000,000,000,000,000"],
    ["of numbers next to each other", 999_999_999_999_999, 999_999_999_999_998, "-1"],
  ])("the change is exact in the drawing, the tooltip, the table and the CSV — %s", (_what, a, b, change) => {
    const spec = of([a], [b]);
    for (const width of [280, 640]) {
      const l = chartLayout(spec, width);
      expect(ends(l)).toEqual([change]);
      expect(l.hits[0]!.tip.rows[2]!.value).toBe(change);
      expect(l.axes[0]!.ticks).toContain(0);
      expect(svgMarkup(l, () => "#000")).not.toMatch(/NaN|Infinity|undefined/);
    }
    const t = chartTable(spec);
    expect(cellText(t.rows[0]![3]!)).toBe(change.replace("+", ""));
    expect(csvText(t.columns, t.rows).split("\r\n")[1]!.split(",")[3]).toBe(change.replace(/[+,]/g, ""));
  });
});

describe("a dumbbell's table and files (#412 C3, C8)", () => {
  it("the values as written and the change; the unit in each head, the items' name in the first", () => {
    const t = chartTable(chart({ ...MONTHS, xLabel: "쓴 곳" }));
    expect(t.columns).toEqual(["쓴 곳", "10월 (만 원)", "11월 (만 원)", "변화 (만 원)"]);
    expect(t.numeric).toEqual([false, true, true, true]);
    expect(t.rows.map((r) => r.map(cellText))).toEqual([
      ["식비", "92", "118", "26"],
      ["교육", "60", "60", "0"],
      ["통신", "18", "15", "-3"],
    ]);
  });

  it("a change below 0 is written as a number; the model's text that would run as a formula is defused", () => {
    const t = chartTable(
      chart({
        type: "dumbbell",
        labels: ["=HYPERLINK(1)", "-뺌"],
        series: [
          { name: "@전", values: [5, 1] },
          { name: "+후", values: [-100000000, 1.000000001] },
        ],
      }),
    );
    expect(csvText(t.columns, t.rows)).toBe(
      "\uFEFF항목,'@전,'+후,변화\r\n'=HYPERLINK(1),5,-100000000,-100000005\r\n'-뺌,1,1.000000001,0.000000001\r\n",
    );
  });

  it("every text is escaped in the saved file", () => {
    const p = chartPaints(false);
    const series = [
      { name: "<img src=x>", values: [1] },
      { name: "<script>", values: [2] },
    ];
    const svg = svgMarkup(
      chartLayout(chart({ ...MONTHS, labels: ["<b>"], series, yLabel: "<u>", unit: "<i>" }), 640),
      (x) => p[x]!,
      { titles: true },
    );
    expect(svg).not.toMatch(/<img|<b>|<i>|<u>|<script/);
    for (const t of ["&lt;img src=x&gt;", "&lt;b&gt;", "단위: &lt;i&gt;"]) expect(svg).toContain(t);
  });
});

describe("what a dumbbell refuses (#412 C4)", () => {
  const items = (n: number, more: Spec = {}) =>
    ({
      type: "dumbbell",
      labels: Array.from({ length: n }, (_, i) => `${i + 1}`),
      series: ["전", "후"].map((name) => ({ name, values: Array(n).fill(1) })),
      ...more,
    }) as Spec;

  it("1 to 60 items", () => {
    expect(reason(items(0))).toBe("labels: 1개 이상 있어야 해요");
    expect(reason(items(1))).toBe("ok");
    expect(reason(items(60))).toBe("ok");
    expect(chartLayout(chart(items(60)), 360).hits).toHaveLength(60);
    expect(reason(items(61))).toBe("labels: 최대 60개까지예요");
    expect([VISUAL_LIMITS.labels, VISUAL_LIMITS.dumbbellSeries]).toEqual([60, 2]);
  });

  const s = (name: string, ...values: Values) => ({ name, values });
  it.each<[string, Spec, string]>([
    ["one series", { series: [s("전", 1, 2)] }, "series: 2개 이상 있어야 해요"],
    ["three series", { series: [s("가", 1, 2), s("나", 1, 2), s("다", 1, 2)] }, "series: 최대 2개까지예요"],
    [
      "nothing before",
      { series: [s("전", null, null), s("후", 1, 2)] },
      "series[0].values: 값이 모두 비어 있어요(null)",
    ],
    [
      "nothing after",
      { series: [s("전", 1, 2), s("후", null, null)] },
      "series[1].values: 값이 모두 비어 있어요(null)",
    ],
    [
      "fewer values than items",
      { series: [s("전", 1, 2), s("후", 1)] },
      "series[1].values: 값이 1개인데 labels는 2개예요 — 개수가 같아야 해요",
    ],
    ["another type's field", { totalLabel: "합" }, "(전체): 쓸 수 없는 항목이 있어요 — totalLabel"],
    [
      "a series' unknown field",
      { series: [{ ...s("전", 1, 2), mark: "bar" }, s("후", 1, 2)] },
      "series[0]: 쓸 수 없는 항목이 있어요 — mark",
    ],
    ["a unit of 21 characters", { unit: "가".repeat(21) }, "unit: 최대 20자까지예요"],
    ["an item's name of 41 characters", { labels: ["가".repeat(41), "나"] }, "labels[0]: 최대 40자까지예요"],
    [
      "a value too large",
      { series: [s("전", 1, 1e16), s("후", 1, 2)] },
      "series[0].values[1]: 값이 너무 커요 (절댓값 1,000조 이하만 그려요)",
    ],
  ])("%s", (_what, more, why) => expect(reason(items(2, more))).toBe(why));

  it("values next to each other are drawn: the axis has 0, so its values are never too close together", () => {
    expect(reason({ ...items(1), series: [s("전", 1e15), s("후", 999_999_999_999_999)] })).toBe("ok");
  });

  it("a source of 20,000 characters is drawn, one more is not", () => {
    const source = JSON.stringify(MONTHS);
    const pad = (n: number) => source + " ".repeat(n - source.length);
    expect(parseVisualBlock("chart", pad(20_000)).ok).toBe(true);
    expect(parseVisualBlock("chart", pad(20_001))).toEqual({
      ok: false,
      reason: "너무 길어요 (원본 20,001자, 최대 20,000자)",
    });
  });
});

const WIDTHS = [280, 320, 360, 560, 760];
/** Marks out of the drawing or on a word (each text drawn as wide as it may be). */
function touching(l: ChartLayout): string[] {
  const words = texts(l).map((s) => {
    const w = widest(s.t, s.size);
    const x0 = s.anchor === "start" ? s.x : s.anchor === "end" ? s.x - w : s.x - w / 2;
    return { t: s.t, x0, x1: x0 + w, y0: s.y - s.size * 0.8, y1: s.y + s.size * 0.2 };
  });
  return l.hits.flatMap((_, i) => {
    const { dots, rings } = row(l, i);
    const { y, h } = areaOf(l, i);
    const middle = h === 28 ? y + 14 : y + 27;
    return [...dots.map((d) => ({ ...d, r: 6 })), ...rings.map((d) => ({ ...d, r: 7.25 }))].flatMap((d) => [
      ...(d.x - d.r < 0 || d.x + d.r > l.width ? [`${i} out`] : []),
      ...words
        .filter((w) => d.x - d.r < w.x1 && w.x0 < d.x + d.r && middle - d.r < w.y1 && w.y0 < middle + d.r)
        .map((w) => `${i} on ${w.t}`),
    ]);
  });
}

describe("a dumbbell can be read at every width (#412 C5)", () => {
  it.each(["가".repeat(20), "W".repeat(20), "만 원"])(
    "axis names of 40 characters are cut, the unit (%s) is whole on a line of its own",
    (unit) => {
      const l = chartLayout(
        of([1234.5, -20], [3, 4], { unit, xLabel: "항목이름".repeat(10), yLabel: "값의이름".repeat(10) }),
        280,
      );
      expect(said(l)).toContain(`단위: ${unit}`);
      expect(said(l).filter((t) => /^(항목이름|값의이름).*…$/.test(t))).toHaveLength(2);
      expect(overlaps(l)).toEqual([]);
    },
  );

  it("names of 40 characters give way to the change, which is whole; the full name is in the tooltip and the table", () => {
    const name = "대중교통과자동차에쓴돈".repeat(4).slice(0, 40);
    const spec = of([-1e15, 1, 5], [1e-9, 2, 5], { labels: [name, "통신", "2026".repeat(10)] });
    for (const width of WIDTHS) {
      const l = chartLayout(spec, width);
      expect(ends(l), `${width}`).toEqual(["+1,000,000,000,000,000.000000001", "+1", "0"]);
      expect(said(l)).toContain("통신");
      expect(overlaps(l), `${width}`).toEqual([]);
      expect(touching(l), `${width}`).toEqual([]);
      expect(l.hits[0]!.tip.title).toBe(name);
    }
    expect(chartTable(spec).rows[0]![0]).toBe(name);
  });

  it("the title, the source and the note take the lines they need; a long run of numbers breaks after a comma", () => {
    const run = "100,200,300,400,500,600,700.25";
    const words = {
      title: `${"제".repeat(70)}123456명`,
      source: "출".repeat(200),
      note: `${"가".repeat(66)}${run}`,
    };
    for (const width of WIDTHS) {
      const l = chartLayout(chart({ ...MONTHS, ...words }), width);
      const all = said(l).join("");
      for (const t of [words.title, `출처: ${words.source}`, words.note])
        expect(all, `${width}`).toContain(t);
      expect(said(l).some((t) => t.endsWith("123456명"))).toBe(true);
      expect(said(l).some((t) => t.includes("700.25"))).toBe(true);
      expect(said(l).filter((t) => t.endsWith("…"))).toEqual([]);
      expect(overlaps(l)).toEqual([]);
    }
    // Longer than a line: after a comma, no number cut.
    const lines = said(chartLayout(chart({ ...MONTHS, title: run }), 280)).slice(0, 2);
    expect(lines).toEqual(["100,200,300,400,500,600,", "700.25"]);
  });

  it("the series' names in the key: cut where a line has no room, on two lines, whole in the tooltip and the table", () => {
    const names = ["대중교통과자동차에쓴돈".repeat(4).slice(0, 40), "W".repeat(40)];
    const spec = chart({ ...MONTHS, series: names.map((name) => ({ name, values: [1, 2, 3] })) });
    for (const width of WIDTHS) {
      const l = chartLayout(spec, width);
      expect(overlaps(l), `${width}`).toEqual([]);
      expect(l.hits[0]!.tip.rows.map((r) => r.name)).toEqual([...names, "변화"]);
    }
    expect(said(chartLayout(spec, 280)).filter((t) => /^(대중|WW).*…$/.test(t))).toHaveLength(2);
    expect(chartTable(spec).columns).toEqual(["항목", ...names.map((n) => `${n} (만 원)`), "변화 (만 원)"]);
  });

  it("two lines a row where the dots would have under 96px, else one; the grid keeps off the words there", () => {
    const h = (l: ChartLayout) => new Set(l.hits.map((_, i) => areaOf(l, i).h));
    expect(h(chartLayout(chart(MONTHS), 640))).toEqual(new Set([28]));
    const narrow = chartLayout(of([123_456_789_012, 1], [-0.000000001, 5]), 280);
    expect(h(narrow)).toEqual(new Set([40]));
    const words = texts(narrow).filter((s) => s.fill === "fg" && s.size === 11);
    expect(words).toHaveLength(4);
    for (const s of narrow.shapes)
      if (s.k === "line")
        for (const w of words) expect(s.y1 > w.y + 2 || s.y2 < w.y - 9, `${w.t} ${s.y1}–${s.y2}`).toBe(true);
  });

  it("random specs: nothing out of the drawing, no text or dot on a text, no change or unit cut, a dot a value", () => {
    let seed = 4123;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
    const word = (max: number) =>
      Array.from({ length: int(1, max) }, () => "가나다ABCWm12 ilr()…%"[int(0, 17)])
        .join("")
        .replace(/^ | $/g, "x");
    const some = (max: number) => (rnd() < 0.5 ? word(max) : undefined);
    const value = () => {
      const digits = int(1, 15);
      const after = Math.min(int(0, 9), digits);
      const v = Number(`${Array.from({ length: digits }, () => int(0, 9)).join("")}e-${after}`);
      return rnd() < 0.4 ? -v : v;
    };
    const bad: string[] = [];
    const seen = { cut: 0, ring: 0, missing: 0, tall: 0 };
    for (let k = 0; k < 600; k++) {
      const n = k % 50 ? int(1, 20) : 60;
      const before: Values = Array.from({ length: n }, (_, i) => (i && rnd() < 0.15 ? null : value()));
      const after: Values = before.map((v, i) =>
        i && rnd() < 0.15 ? null : v !== null && rnd() < 0.2 ? v : value(),
      );
      const spec = chart({
        type: "dumbbell",
        labels: before.map(() => word(40)),
        series: [
          { name: word(40), values: before },
          { name: word(40), values: after },
        ],
        title: some(100),
        xLabel: some(40),
        yLabel: some(40),
        unit: some(20),
        source: some(200),
        note: some(300),
      });
      const both = before.filter((v, i) => v !== null && after[i] !== null).length;
      for (const width of WIDTHS) {
        const l = chartLayout(spec, width);
        const where = `#${k} ${width}`;
        bad.push(...[...overlaps(l), ...touching(l)].map((t) => `${where}: ${t}`));
        if (ends(l).length !== both || ends(l).some((t) => !/^([+-][\d,.]+|0)$/.test(t)))
          bad.push(`${where}: changes`);
        const unit = (spec as { unit?: string }).unit;
        if (unit && !said(l).includes(`단위: ${unit}`)) bad.push(`${where}: unit`);
        for (let i = 0; i < n; i++) {
          const { dots, rings } = row(l, i);
          const want = [before[i], after[i]].filter((v) => v !== null).length;
          if (dots.length + rings.length !== want) bad.push(`${where}: row ${i} has ${dots.length} dots`);
          seen.ring += rings.length;
          seen.missing += 2 - want;
        }
        if (areaOf(l).h === 40) seen.tall++;
        else if (areaOf(l).w < 96) bad.push(`${where}: dots of ${areaOf(l).w}px in one line`);
        if (said(l).some((t) => t.endsWith("…"))) seen.cut++;
      }
    }
    expect(bad).toEqual([]);
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(100);
  });

  it("the longest change has room at the narrowest, in the widest digits", () => {
    expect(textWidth("+1,000,000,000,000,000.000000001", 11, true)).toBeLessThan(280 - 2 * 12 - 8);
  });
});
