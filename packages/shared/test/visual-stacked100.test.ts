import { describe, expect, it } from "vitest";
import {
  VISUAL_LIMITS,
  cellText,
  chartLayout,
  chartTable,
  csvText,
  parseVisualBlock,
  textWidth,
  type ChartLayout,
  type InlineChart,
} from "../src/index.js";
import { overlaps, texts } from "./visual-letters.js";

/**
 * The 100% stacked bar (#765): the amounts as the model wrote them, each row as wide as the next, its parts as shares of
 * it. The shares and the totals are worked out here, exactly; a row whose shares cannot be known says so and has no bar.
 */
type Values = (number | null)[];
/** One series a column, one row an item. */
function chart(rows: Values[], more: object = {}): InlineChart {
  const r = parseVisualBlock(
    "chart",
    JSON.stringify({
      type: "stacked100",
      labels: rows.map((_, i) => `항목 ${i + 1}`),
      series: rows[0]!.map((_, k) => ({ name: `계열 ${k + 1}`, values: rows.map((v) => v[k]) })),
      ...more,
    }),
  );
  if (!r.ok) throw new Error(r.reason);
  return r.block.spec as InlineChart;
}
/** The painted parts of each row, in whole tenths of a pixel: where each starts and ends, and its series. */
const painted = (l: ChartLayout) =>
  l.hits.map(({ area }) =>
    l.shapes.flatMap((s) => {
      if (s.k !== "path") return [];
      const m = /^M(\S+) (\S+)H(\S+)V\S+H\S+Z$/.exec(s.d);
      const a = area as { y: number; h: number };
      if (!m || Number(m[2]) < a.y || Number(m[2]) > a.y + a.h) return [];
      return [[s.fill!, Math.round(Number(m[1]) * 10), Math.round(Number(m[3]) * 10)] as const];
    }),
  );
/** Where the row's edges are by its shares' sums, to the tenth of a pixel the axis' places are themselves rounded to. */
function edges(l: ChartLayout, row: number[]) {
  const { px } = l.axes[0]!;
  const total = row.reduce((a, b) => a + b, 0);
  let sum = 0;
  return row.flatMap((v) => (v ? [(px[0]! + ((px.at(-1)! - px[0]!) * (sum += v)) / total) * 10] : []));
}

/** The shares written on the bars, from the top left. */
const shares = (l: ChartLayout) =>
  texts(l)
    .filter((s) => s.fill.startsWith("on"))
    .map((s) => s.t);
/** What is written at the drawing's right edge. */
const atEdge = (l: ChartLayout) =>
  texts(l)
    .filter((s) => s.anchor === "end" && s.x === l.width - 12)
    .map((s) => s.t);
const reason = (spec: object) => {
  const r = parseVisualBlock("chart", JSON.stringify(spec));
  return r.ok ? "ok" : r.reason;
};

describe("100% stacked bar: the edges and the paint (#765 C1)", () => {
  it("starts and ends by the rule: parts of 0, just under 3px, 3px, just over; a first part next to nothing", () => {
    const seen = new Set<number>();
    // The plot is some 480px: a step of 1 in 10,000 is half a tenth of a pixel.
    // After a first part of 20 two of 3px are a little under 3 as doubles: the widths are compared in whole tenths.
    for (const first of [0, 1, 5, 20, 60, 3000]) {
      const rows = Array.from({ length: 30 }, (_, i) => [first, 50 + i, 0, 10_000 - first - 50 - i]);
      const l = chartLayout(chart(rows), 640);
      const got = painted(l);
      rows.forEach((row, i) => {
        const at = edges(l, row);
        expect(got[i]!.map(([fill]) => fill)).toEqual(row.flatMap((v, k) => (v ? [`s${k}`] : [])));
        // A part ends on its edge. It starts on the one before, or 2px after it where it is 3px or wider; the first on 0%.
        let before = Math.round(l.axes[0]!.px[0]! * 10);
        got[i]!.forEach(([fill, from, to], k) => {
          expect(Math.abs(to - at[k]!), `${row} ${fill}`).toBeLessThanOrEqual(1);
          expect(from - before, `${row} ${fill}`).toBe(k && to - before >= 30 ? 20 : 0);
          if (k && fill === "s1") seen.add(to - before);
          before = to;
        });
      });
    }
    for (const w of [29, 30, 31]) expect([...seen]).toContain(w);
  });

  it("the last edge is 100% whatever the shares round to: three equal parts are 33.3% each, never made up to 100", () => {
    const l = chartLayout(chart([[1, 1, 1]]), 720);
    const [parts] = painted(l);
    const { px } = l.axes[0]!;
    expect([parts![0]![1], parts!.at(-1)![2]]).toEqual([px[0]!, px.at(-1)!].map((x) => Math.round(x * 10)));
    edges(l, [1, 1, 1]).forEach((at, k) => expect(Math.abs(parts![k]![2] - at)).toBeLessThanOrEqual(1));
    expect(shares(l)).toEqual(["33.3%", "33.3%", "33.3%"]);
    expect(l.hits[0]!.tip.rows.map((r) => r.value)).toEqual(["1 · 33.3%", "1 · 33.3%", "1 · 33.3%", "3"]);
  });

  it("the total is exact, at the edge of its row: decimals, and the largest number with the smallest", () => {
    const l = chartLayout(
      chart([
        [0.1, 0.2],
        [999_999_999_999_999, 0.123456789],
        [1_000_000, 234_567.5],
      ]),
      720,
    );
    const ends = ["0.3", "999,999,999,999,999.123456789", "1,234,567.5"];
    expect(atEdge(l)).toEqual(ends);
    expect(l.hits.map((h) => h.tip.rows.at(-1))).toEqual(ends.map((value) => ({ name: "합계", value })));
    expect(l.hits[0]!.tip.rows.map((r) => r.value).slice(0, 2)).toEqual(["0.1 · 33.3%", "0.2 · 66.7%"]);
  });

  it("a row is one place to press: its name, its bar, its total; a row without shares says what it has", () => {
    const rows: Values[] = [
      [1, 3],
      [5, null],
      [0, 0],
    ];
    for (const width of [280, 360, 720]) {
      const l = chartLayout(chart(rows, { unit: "개", labels: ["가".repeat(40), "나", "다"] }), width);
      l.hits.forEach((h, i) => {
        expect(h.area).toMatchObject({ x: 0, w: width });
        if (i)
          expect(h.area).toMatchObject({
            y: (l.hits[i - 1]!.area as { y: number; h: number }).y + (h.area as { h: number }).h,
          });
      });
      expect(l.hits.map((h) => h.tip.rows.map((r) => `${r.name} ${r.value}`))).toEqual([
        ["계열 1 1개 · 25%", "계열 2 3개 · 75%", "합계 4개"],
        ["계열 1 5개", "계열 2 값 없음"],
        ["계열 1 0개", "계열 2 0개", "합계 0개"],
      ]);
    }
  });

  it("only the names of the items, the series and the axes are cut; the title, the source and the note are whole", () => {
    const long = (c: string, n: number) => c.repeat(n);
    const c = chart(
      [
        [999_999_999_999_999, 0.123456789],
        [1, 2],
      ],
      {
        title: long("가", 100),
        labels: [long("나", 40), "짧음"],
        series: [
          { name: long("다", 40), values: [999_999_999_999_999, 1] },
          { name: "짧은 계열", values: [0.123456789, 2] },
        ],
        xLabel: long("라", 40),
        yLabel: long("마", 40),
        unit: long("바", 20),
        source: long("사", 200),
        note: long("아", 300),
      },
    );
    for (const width of [280, 360, 720, 1000]) {
      const l = chartLayout(c, width);
      const said = texts(l).map((s) => s.t);
      const count = (ch: string) => said.join("").split(ch).length - 1;
      expect(overlaps(l)).toEqual([]);
      expect([count("사"), count("아")]).toEqual([200, 300]);
      expect(said.filter((t) => /^가+$/.test(t)).join("")).toHaveLength(100);
      expect(said).toEqual(
        expect.arrayContaining([
          "비중 (%) · 오른쪽 숫자는 합계",
          `단위: ${long("바", 20)}`,
          "999,999,999,999,999.123456789",
          "100%",
        ]),
      );
      const cut = ["나", "다", "라", "마"].filter((ch) =>
        said.some((t) => t.startsWith(ch) && t.endsWith("…")),
      );
      // The axes' names and the series' have the whole width, the items' a third of it.
      expect(cut, `${width}`).toEqual(width < 500 ? ["나", "다", "라", "마"] : ["나"]);
    }
    const t = chartTable(c);
    expect(t.columns[0]).toBe(long("라", 40));
    expect(t.columns[1]).toContain(long("다", 40));
    expect(t.rows[0]![0]).toBe(long("나", 40));
  });
});

describe("100% stacked bar: what is written on it and under it (#765 C3, C4, C10)", () => {
  it("a share that has just the room is written: 5.4% at 720px, in whole tenths of a pixel", () => {
    const c = chart([[37, 653]], { labels: ["가"] });
    const l = chartLayout(c, 720);
    const [, from, to] = painted(l)[0]![0]!;
    // 34.6px with 6px to spare: 67.6 - 33 is a little under that as a double.
    expect([from, to]).toEqual([330, 676]);
    expect(to - from).toBe(Math.round(textWidth("5.4%", 11, true) * 10) + 60);
    expect(shares(l)).toEqual(["5.4%", "94.6%"]);
    // A tenth narrower, it is left out, and the other stays.
    expect(shares(chartLayout(c, 718))).toEqual(["94.6%"]);
  });

  it("each part has its share where the part's paint has room for it, in its own ink; a part of 0 has none", () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      Array.from({ length: 8 }, (_, k) => (k === i % 8 ? 0 : 1 + ((i * 7 + k * 13) % 40))),
    );
    for (const width of [280, 360, 720, 1000]) {
      const l = chartLayout(chart(rows), width);
      const inks = texts(l).filter((s) => s.fill.startsWith("on"));
      let n = 0;
      painted(l).forEach((parts, i) => {
        const total = rows[i]!.reduce((a, b) => a + b, 0);
        expect(parts).toHaveLength(7);
        for (const [fill, from, to] of parts) {
          const k = Number(fill.slice(1));
          const t = `${Math.round((rows[i]![k]! / total) * 1000) / 10}%`;
          if (Math.round(textWidth(t, 11, true) * 10) + 60 > to - from) continue;
          const ink = inks[n++]!;
          expect([ink.t, ink.fill], `${width} ${i}`).toEqual([t, `on${k}`]);
          expect(Math.abs(ink.x * 20 - from - to)).toBeLessThanOrEqual(2);
        }
      });
      expect(inks).toHaveLength(n);
      expect(overlaps(l)).toEqual([]);
    }
  });

  it("the key has the series in the order of the parts, in their colours; the drawing's name counts both", () => {
    const l = chartLayout(
      chart([[3, 2, 1]], { title: "생활비의 구성", yLabel: "쓴 돈", unit: "만 원" }),
      720,
    );
    const key = l.shapes.filter((s) => s.k === "path").slice(0, 3);
    expect(key.map((s) => s.fill)).toEqual(["s0", "s1", "s2"]);
    expect(painted(l)[0]!.map(([fill]) => fill)).toEqual(["s0", "s1", "s2"]);
    const said = texts(l).map((s) => s.t);
    expect(said.filter((t) => t.startsWith("계열"))).toEqual(["계열 1", "계열 2", "계열 3"]);
    // Under the axis, a line each: what the axis is, what the values are, their unit.
    expect(said.slice(-3)).toEqual(["비중 (%) · 오른쪽 숫자는 합계", "쓴 돈", "단위: 만 원"]);
    expect(l.axes[0]!.labels).toEqual(["0", "20", "40", "60", "80", "100"]);
    expect(l.label).toBe("생활비의 구성 — 100% 누적 막대 차트, 항목 1개, 계열 3개");
  });
});

/** A row as usual, one with a part not known, one of 0 in all, one with a 0 in it. */
const FOUR: Values[] = [
  [90, 60, 30],
  [80, null, 25],
  [0, 0, 0],
  [0, 3, 1],
];

describe("100% stacked bar: rows without shares, the table, the file (#765 C5, C7)", () => {
  it("a part not known or a total of 0: the row says so, without a bar or a total; the others are drawn", () => {
    for (const width of [280, 720]) {
      const l = chartLayout(chart(FOUR), width);
      expect(painted(l).map((r) => r.map(([fill]) => fill))).toEqual([
        ["s0", "s1", "s2"],
        [],
        [],
        ["s1", "s2"],
      ]);
      const notes = texts(l).filter((s) => /^(빈 값 있음|합계 0)$/.test(s.t));
      expect(notes.map((s) => s.t)).toEqual(["빈 값 있음", "합계 0"]);
      notes.forEach((s, k) => {
        const { y, h } = l.hits[k + 1]!.area as { y: number; h: number };
        expect(s.y > y && s.y < y + h).toBe(true);
      });
      expect(atEdge(l)).toEqual(["180", "4"]);
      expect(overlaps(l)).toEqual([]);
    }
  });

  it("the table: each series' value and share, the total; no share where none can be known", () => {
    const t = chartTable(chart(FOUR, { unit: "만 원", xLabel: "달" }));
    expect(t.columns).toEqual([
      "달",
      "계열 1 (만 원)",
      "계열 1 비중",
      "계열 2 (만 원)",
      "계열 2 비중",
      "계열 3 (만 원)",
      "계열 3 비중",
      "합계 (만 원)",
    ]);
    expect(t.numeric).toEqual([false, ...Array(7).fill(true)]);
    expect(t.rows.map((r) => r.map(cellText))).toEqual([
      ["항목 1", "90", "50%", "60", "33.3%", "30", "16.7%", "180"],
      ["항목 2", "80", "—", "—", "—", "25", "—", "—"],
      ["항목 3", "0", "—", "0", "—", "0", "—", "0"],
      ["항목 4", "0", "0%", "3", "75%", "1", "25%", "4"],
    ]);
  });

  it("the file: a large total in full, an empty cell where there is none, no name that runs as a formula", () => {
    const spec = {
      type: "stacked100",
      labels: ["=1+1", "나"],
      series: [
        { name: "@합", values: [999_999_999_999_999, 1] },
        { name: "둘", values: [0.123456789, null] },
      ],
    };
    const r = parseVisualBlock("chart", JSON.stringify(spec));
    if (!r.ok) throw new Error(r.reason);
    const t = chartTable(r.block.spec as InlineChart);
    expect(csvText(t.columns, t.rows)).toBe(
      "\uFEFF항목,'@합,'@합 비중,둘,둘 비중,합계\r\n" +
        "'=1+1,999999999999999,100%,0.123456789,0%,999999999999999.123456789\r\n나,1,,,,\r\n",
    );
  });
});

describe("what a 100% stacked bar refuses (#765 C6)", () => {
  const of = (items: number, series: number, more: object = {}) => ({
    type: "stacked100",
    labels: Array.from({ length: items }, (_, i) => `${i + 1}`),
    series: Array.from({ length: series }, (_, k) => ({
      name: `${k + 1}`,
      values: Array(items).fill(k + 1),
    })),
    ...more,
  });
  const s = (...values: Values[]) => values.map((v, k) => ({ name: `${k + 1}`, values: v }));
  const NO_SHARE = "비중을 낼 수 있는 항목이 없어요 (빈 값이 있거나 합계가 0이에요)";

  it("1 to 30 items, 2 to 8 series", () => {
    expect([VISUAL_LIMITS.stacked100, VISUAL_LIMITS.series]).toEqual([30, 8]);
    expect(reason(of(0, 2))).toBe("labels: 1개 이상 있어야 해요");
    for (const [items, series] of [
      [1, 2],
      [30, 8],
    ] as const)
      expect(reason(of(items, series))).toBe("ok");
    expect(reason(of(31, 2))).toBe("labels: 최대 30개까지예요");
    expect(reason(of(2, 1))).toBe("series: 2개 이상 있어야 해요");
    expect(reason(of(2, 9))).toBe("series: 최대 8개까지예요");
  });

  it.each<[string, object, string]>([
    [
      "a negative number",
      { series: s([1, 2], [3, -0.5]) },
      "series[1].values[1]: 100% 누적 막대 차트에는 음수를 쓸 수 없어요",
    ],
    [
      "fewer values than items",
      { series: s([1, 2], [3]) },
      "series[1].values: 값이 1개인데 labels는 2개예요 — 개수가 같아야 해요",
    ],
    [
      "a series all empty",
      { series: s([1, 2], [null, null]) },
      "series[1].values: 값이 모두 비어 있어요(null)",
    ],
    ["an unknown field", { total: 3 }, "(전체): 쓸 수 없는 항목이 있어요 — total"],
    [
      "a series' unknown field",
      { series: [{ name: "가", values: [1, 2], share: 3 }, ...s([1, 2])] },
      "series[0]: 쓸 수 없는 항목이 있어요 — share",
    ],
    ["a total of 0 in every row", { series: s([0, 0], [0, 0]) }, NO_SHARE],
    ["a part missing in one row, a total of 0 in the other", { series: s([5, 0], [null, 0]) }, NO_SHARE],
  ])("%s", (_what, more, why) => expect(reason(of(2, 2, more))).toBe(why));
});
