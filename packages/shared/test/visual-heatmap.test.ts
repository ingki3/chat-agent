import { describe, expect, it } from "vitest";
import {
  VISUAL_LIMITS,
  cellText,
  chartLayout,
  chartPaints,
  chartTable,
  contrastRatio,
  csvText,
  formatNumber,
  parseVisualBlock,
  svgMarkup,
  textWidth,
  wrapText,
  type ChartLayout,
  type InlineChart,
  type VzShape,
} from "../src/index.js";
import { overlaps, texts, widest } from "./visual-letters.js";

/**
 * The heatmap (#412): a value a cell, as a depth of one colour — of two that part at 0 where there are values on both
 * sides of it. Its numbers are written in every cell or in none, the unit is always whole, a missing value is no 0.
 */
type Spec = Record<string, unknown>;
type Grid = (number | null)[][];
const WALK: Spec = {
  type: "heatmap",
  title: "요일별 걸음 수",
  labels: ["월", "화", "수"],
  series: [
    { name: "오전", values: [1200, null, 300] },
    { name: "오후", values: [0, 2500, 4200] },
  ],
  xLabel: "요일",
  yLabel: "시간대",
  unit: "보",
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
const grid = (rows: Grid, more: Spec = {}): Spec => ({
  type: "heatmap",
  labels: rows[0]!.map((_, i) => `${i + 1}열`),
  series: rows.map((values, i) => ({ name: `${i + 1}행`, values })),
  ...more,
});
const of = (rows: Grid, more: Spec = {}) => chart(grid(rows, more));
/** `rows` × `columns` of what `at` says. */
const filled = (rows: number, columns: number, at: (r: number, c: number) => number | null): Grid =>
  Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => at(r, c)));

type Path = Extract<VzShape, { k: "path" }>;
const said = (l: ChartLayout) => texts(l).map((s) => s.t);
/** What a point of the drawing is painted with: `s0 0.6`, `outline`, or undefined. The last one drawn is on top. */
function paintAt(l: ChartLayout, x: number, y: number): string | undefined {
  const on = l.shapes
    .filter((s): s is Path => s.k === "path")
    .filter((s) =>
      [...s.d.matchAll(/M(-?[\d.]+) (-?[\d.]+)h([\d.]+)v([\d.]+)h-[\d.]+Z/g)].some(
        ([, X, Y, w, h]) => x > +X! && x < +X! + +w! && y > +Y! && y < +Y! + +h!,
      ),
    )
    .map((s) => (s.fill ? `${s.fill} ${s.fo}` : s.stroke ? "outline" : "nothing"));
  return on.at(-1);
}
/** The cells' paints, row by row: each at the middle of its hover target. */
function cells(l: ChartLayout, columns: number): (string | undefined)[][] {
  const all = l.hits.map((h) => {
    const a = h.area as { x: number; y: number; w: number; h: number };
    return paintAt(l, a.x + a.w / 2, a.y + a.h / 2);
  });
  return Array.from({ length: all.length / columns }, (_, r) => all.slice(r * columns, (r + 1) * columns));
}
/** The scale under the cells: each number with the colour beside it. */
function scale(l: ChartLayout, rows: number): [string, string | undefined][] {
  const last = l.hits.at(-1)!.area as { y: number; h: number };
  expect(new Set(l.hits.map((h) => (h.area as { y: number }).y)).size).toBe(rows);
  return texts(l)
    .filter((s) => s.y > last.y + last.h && s.x > 12 && s.anchor === "start")
    .map((s) => [s.t, paintAt(l, s.x - 14, s.y - 4)]);
}

describe("what a heatmap's colours say (#412 C2)", () => {
  it("values of one sign: one colour, from the smallest (faint) to the largest (deep)", () => {
    for (const rows of [
      [
        [0, 5],
        [10, 2],
      ],
      [
        [-20, -15],
        [-10, -18],
      ],
    ]) {
      const [[lo, half], [hi, some]] = cells(chartLayout(of(rows), 640), 2) as [string[], string[]];
      expect([lo, half, hi]).toEqual(["s0 0.08", "s0 0.34", "s0 0.6"]);
      expect(some).toBe("s0 0.18");
    }
  });

  it("values on both sides of 0: two colours that part there, as deep as they are far from it by the farthest", () => {
    const l = chartLayout(
      of([
        [-2, 10],
        [0, 5],
      ]),
      640,
    );
    // -2 is a fifth of 10: faint, though it is the smallest there is.
    expect(cells(l, 2)).toEqual([
      ["s1 0.18", "s0 0.6"],
      ["s0 0.08", "s0 0.34"],
    ]);
    // The farthest may be under 0.
    expect(cells(chartLayout(of([[-10, 5]]), 640), 2)).toEqual([["s1 0.6", "s0 0.34"]]);
  });

  it.each([[7], [0], [-7]])("every value the same (%s): one middle depth, one number in the scale", (v) => {
    const l = chartLayout(of([[v, v, null]]), 640);
    expect(cells(l, 3)).toEqual([["s0 0.34", "s0 0.34", "outline"]]);
    expect(scale(l, 1)).toEqual([[String(v), "s0 0.34"]]);
  });

  it("a missing value is an outline, never the faintest colour; it says `값 없음`", () => {
    const l = chartLayout(chart(WALK), 640);
    expect(cells(l, 3)).toEqual([
      ["s0 0.23", "outline", "s0 0.12"],
      ["s0 0.08", "s0 0.39", "s0 0.6"],
    ]);
    expect(l.hits.map((h) => h.tip)).toEqual([
      { title: "오전 · 월", rows: [{ name: "값", value: "1,200보" }] },
      { title: "오전 · 화", rows: [{ name: "값", value: "값 없음" }] },
      { title: "오전 · 수", rows: [{ name: "값", value: "300보" }] },
      { title: "오후 · 월", rows: [{ name: "값", value: "0보" }] },
      { title: "오후 · 화", rows: [{ name: "값", value: "2,500보" }] },
      { title: "오후 · 수", rows: [{ name: "값", value: "4,200보" }] },
    ]);
    expect(l.label).toBe("요일별 걸음 수 — 히트맵 차트, 행 2개, 열 3개");
  });

  it("a row or a column without a value is drawn as outlines, its name with it", () => {
    const row = chartLayout(
      of([
        [null, null],
        [0, 1],
      ]),
      640,
    );
    expect(cells(row, 2)).toEqual([
      ["outline", "outline"],
      ["s0 0.08", "s0 0.6"],
    ]);
    expect(said(row)).toEqual(expect.arrayContaining(["1행", "2행", "1열", "2열"]));
    const column = chartLayout(
      of([
        [null, 1],
        [null, 2],
      ]),
      640,
    );
    expect(cells(column, 2)).toEqual([
      ["outline", "s0 0.08"],
      ["outline", "s0 0.6"],
    ]);
  });

  it("the scale: the smallest and the largest value beside their colours, 0 between two signs", () => {
    expect(scale(chartLayout(chart(WALK), 640), 2)).toEqual([
      ["0", "s0 0.08"],
      ["4,200", "s0 0.6"],
    ]);
    expect(scale(chartLayout(of([[-2, 10.5]]), 640), 1)).toEqual([
      ["-2", "s1 0.18"],
      ["0", "s0 0.08"],
      ["10.5", "s0 0.6"],
    ]);
  });

  it("the letters read on every depth of both colours, light and dark: 4.5 to 1 or more (#412 C5)", () => {
    // Every depth there is: a value for each hundredth, on both sides of 0.
    const values = Array.from({ length: 24 * 31 }, (_, i) => i - 372);
    const l = chartLayout(of(filled(24, 31, (r, c) => values[r * 31 + c]!)), 760);
    const fills = new Map(
      l.shapes.flatMap((s) => (s.k === "path" && s.fill ? [[`${s.fill} ${s.fo}`, s] as const] : [])),
    );
    expect(fills.size).toBe(2 * 53);
    const over = (top: string, under: string, a: number) =>
      `#${[1, 3, 5]
        .map((i) =>
          Math.round(parseInt(top.slice(i, i + 2), 16) * a + parseInt(under.slice(i, i + 2), 16) * (1 - a))
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")}`;
    for (const dark of [false, true]) {
      const p = chartPaints(dark);
      const least = Math.min(
        ...[...fills.values()].map((s) => contrastRatio(p.fg, over(p[s.fill!]!, p.panel!, s.fo!))),
      );
      expect(least, dark ? "dark" : "light").toBeGreaterThanOrEqual(4.5);
    }
    // The numbers in the cells are in that text colour.
    const small = chartLayout(chart(WALK), 640);
    for (const t of ["1,200", "0", "4,200"])
      expect(texts(small).find((s) => s.t === t && s.anchor === "middle")).toMatchObject({ fill: "fg" });
  });
});

describe("what a heatmap writes (#412 C2, C5)", () => {
  const WIDTHS = [280, 320, 360, 560, 760];
  /** The numbers written in cells: centred, under the columns' names. */
  const written = (l: ChartLayout) => {
    const top = (l.hits[0]!.area as { y: number }).y;
    return texts(l)
      .filter((s) => s.anchor === "middle" && s.y > top)
      .map((s) => s.t);
  };

  it("a number in every cell that has one, or in none: one that has no room takes the others with it", () => {
    const rows = [
      [1200, null, 0],
      [-3.25, 40, 5],
    ];
    expect(written(chartLayout(of(rows), 360))).toEqual(["1,200", "0", "-3.25", "40", "5"]);
    const one = [
      [1200, null, 0],
      [-3.25, 123_456_789.123456, 5],
    ];
    expect(written(chartLayout(of(one), 360))).toEqual([]);
    expect(written(chartLayout(of(one), 760))).toHaveLength(5);
    // At every width: none while the widest has no room, all from where it has — and never back.
    let before = false;
    for (let width = 280; width <= 760; width++) {
      const l = chartLayout(of(one), width);
      const n = written(l).length;
      const cell = (l.hits[0]!.area as { w: number }).w;
      expect(n, `${width}`).toBe(cell >= textWidth("123,456,789.123456", 11, true) + 4 ? 5 : 0);
      expect(before && n === 0, `${width}`).toBe(false);
      before = n > 0;
    }
  });

  it.each(["가".repeat(20), "W".repeat(20), "만 원"])(
    "names of 40 characters are cut, the unit (%s) is whole on a line of its own",
    (unit) => {
      const l = chartLayout(
        of([[1234.5, -20]], { unit, xLabel: "열의이름".repeat(10), yLabel: "행의이름".repeat(10) }),
        280,
      );
      expect(said(l)).toContain(`단위: ${unit}`);
      // Each has its half of the line.
      expect(said(l).filter((t) => /^세로: 행의이름.*… · 가로: 열의이름.*…$/.test(t))).toHaveLength(1);
      expect(overlaps(l)).toEqual([]);
    },
  );

  /** What of a sentence the drawing does not have as written: all of it, or a `number` that a line's end parts. */
  const lost = (l: ChartLayout, t: string, number = /\d+/g) => {
    const numbers = (s: string) => s.match(number) ?? [];
    const bare = (s: string) => s.replace(/\s/g, "");
    const whole = bare(said(l).join("")).includes(bare(t));
    const lines = said(l).flatMap(numbers).join(" ");
    return [...(whole ? [] : [t]), ...(lines.includes(numbers(t).join(" ")) ? [] : ["a number in two"])];
  };

  it("the source and the note to their end, in as many lines as they take, a number never in two (review r1 P1)", () => {
    const at = (more: Spec, width = 280) => chartLayout(of([[1, 2]], more), width);
    const bare = at({}).height;
    // 73 of the 300 characters a note may have: the third line has room for 12345 only.
    const l = at({ note: `${"가".repeat(66)}123456명` });
    expect(said(l).slice(-4)).toEqual(["가".repeat(23), "가".repeat(23), "가".repeat(20), "123456명"]);
    expect(l.height).toBe(bare + 6 + 4 * 15);
    expect(overlaps(l)).toEqual([]);
    // The longest there may be, at every width: words, digits and signs anywhere on a line.
    const long = (max: number) =>
      "가나다 라마바사아 -1,234.5만 원과 98%, 2026년12월 123456명으로 ".repeat(9).slice(0, max);
    const most = { title: long(100), source: long(200), note: long(300) };
    for (let width = 280; width <= 760; width += 7) {
      const all = at(most, width);
      for (const t of [most.title, `출처: ${most.source}`, most.note])
        expect(lost(all, t, /-1,234\.5|\d+/g), `${width}`).toEqual([]);
      expect(overlaps(all), `${width}`).toEqual([]);
    }
    // A number longer than a line has to go on in the next one; nothing of it is left out.
    const digits = "1234567890".repeat(30);
    const lines = said(at({ note: digits })).filter((t) => /^\d{3,}$/.test(t));
    expect(lines.join("")).toBe(digits);
    expect(lines).toHaveLength(9);
    // One that ends where the line does, before a space, stays on it.
    expect(said(at({ note: `${"가".repeat(20)}12345 명` })).slice(-2)).toEqual([
      `${"가".repeat(20)}12345`,
      "명",
    ]);
  });

  it("numbers in a list are each their own, a full stop is no part of one (review r2 P1)", () => {
    const at = (more: Spec, width = 280) => chartLayout(of([[1, 2]], more), width);
    expect(said(at({ title: "2021,2022,2023,2024,2025,2026" })).slice(0, 2)).toEqual([
      "2021,2022,2023,2024,2025,",
      "2026",
    ]);
    expect(said(at({ note: `${"가".repeat(22)}.다음` })).slice(-2)).toEqual([`${"가".repeat(22)}.`, "다음"]);
    // As long as the texts may be, at every width; of three digits each they read as thousands, and still are not parted.
    for (const [list, number] of [
      [Array.from({ length: 60 }, (_, i) => `${2001 + i}`), /\d+/g],
      [Array.from({ length: 75 }, (_, i) => `${101 + i * 7}`), /\d+/g],
      [Array.from({ length: 40 }, (_, i) => `${"-+"[i % 2]}${1 + (i % 9)},${234 + i}.5`), /[+-]\d,\d{3}\.5/g],
    ] as const) {
      const long = (max: number) => {
        const t = list.join(",").slice(0, max + 1);
        return t.slice(0, t.lastIndexOf(","));
      };
      const most = { title: long(100), source: long(200), note: long(300) };
      for (let width = 280; width <= 760; width += 7) {
        const l = at(most, width);
        for (const t of [most.title, `출처: ${most.source}`, most.note])
          expect(lost(l, t, number), `${width}`).toEqual([]);
        expect(overlaps(l), `${width}`).toEqual([]);
      }
    }
  });

  it.each([
    // Whole: a sign, thousands, a fraction.
    "-1,234.5",
    "1,234,567",
    "\u22125|도",
    "+5|%",
    // Each its own.
    "2021|,|2022",
    "12|,|2022",
    "2021|,|202",
    "1,234.5|,|-6.75",
    "3.14|.|15",
    // A hyphen after a digit or a Latin letter is no sign.
    "10|-|20",
    "2026|-|12|-|28",
    "Q|-|4",
    "-3|~|-1",
    // The end of a sentence, before a word or a number.
    "1|.",
    ".|다|음",
    ".|5|명",
  ])("a line may end in %s only at the bars", (parts) => {
    const t = parts.replaceAll("|", "");
    const before = "가".repeat(20);
    const ends = new Set<number>();
    const whole = Math.ceil(textWidth(`${before}${t}다`, 11, true));
    for (let max = 20 * 11; max < whole; max++) {
      const end = wrapText(`${before}${t}다`, 11, max, Infinity, true)[0]!.length - before.length;
      if (end > 0 && end < t.length) ends.add(end);
    }
    let at = 0;
    const bars = parts.split("|").map((p) => (at += p.length));
    expect([...ends]).toEqual(bars.slice(0, -1));
  });

  /** The lines of `t`, each its next part: nothing is left out but a space where a line ends, none is empty or too long. */
  const broken = (t: string, max: number) => {
    const lines = wrapText(t, 11, max, Infinity, true);
    const ends: number[] = [];
    let at = 0;
    for (const line of lines) {
      if (at && t[at] === " ") at++;
      expect(line, `${t} in ${max}`).not.toBe("");
      expect(t.slice(at, at + line.length), `${t} in ${max}`).toBe(line);
      expect(textWidth(line, 11, true), `${t} in ${max}`).toBeLessThanOrEqual(max);
      ends.push((at += line.length));
    }
    expect(at, `${t} in ${max}`).toBe(t.length);
    return { lines, ends };
  };
  const wide = (t: string) => textWidth(t, 11, true);

  it("a list longer than a line goes on after a comma; none of its numbers is in two (review r3 P1)", () => {
    const list = "100,200,300,400,500,600,700.25";
    const top = (title: string) => said(chartLayout(of([[1, 2]], { title }), 280)).slice(0, 2);
    expect(top(list)).toEqual(["100,200,300,400,500,600,", "700.25"]);
    expect(top(`가나${list}`)).toEqual(["가나100,200,300,400,500,600,", "700.25"]);
    const lines = (t: string, max: number) => broken(t, max).lines;
    // The first number of a list has no comma before it: it goes to the next line whole.
    expect(lines(`가가가${list}`, wide("가가가10"))).toEqual([
      "가가가",
      "100,",
      "200,",
      "300,",
      "400,",
      "500,",
      "600,",
      "700.25",
    ]);
    // One that has just the room is whole, on the next line or on its own; with a pixel less it goes on after a comma.
    const one = "-1,234,567.25";
    expect(lines(`가가${one}`, wide(one))).toEqual(["가가", one]);
    expect(lines(`${one}도`, wide(one))).toEqual([one, "도"]);
    // 40 digits take 286 px, and a hair more where their widths are added one by one.
    expect(lines(`${"7".repeat(40)}도`, 286)).toEqual(["7".repeat(40), "도"]);
    expect(lines(one, wide(one) - 1)).toEqual(["-1,234,", "567.25"]);
    expect(lines(`가가${one}`, wide(one) - 1)).toEqual(["가가-1,234,", "567.25"]);
    // Thousands longer than a line, and digits with no comma to go on after.
    expect(lines("123,456,789,012,345,678", wide("123,456,789,0"))).toEqual(["123,456,789,", "012,345,678"]);
    expect(lines("1234567890".repeat(2), wide("1234567"))).toEqual(["1234567", "8901234", "567890"]);
    // What is left of such digits is no part of the next number.
    expect(lines("1234567890,378,547", wide("1234567"))).toEqual(["1234567", "890,", "378,547"]);
  });

  it("lists of any numbers, at any width: a number that has room on a line is on one (seeded)", () => {
    // mulberry32, as in redact.test.ts: a failure can be replayed.
    let seed = 412;
    const upTo = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return Math.floor((((x ^ (x >>> 14)) >>> 0) / 4294967296) * n);
    };
    const digits = (n: number) => `${1 + upTo(9)}${Array.from({ length: n - 1 }, () => upTo(10)).join("")}`;
    let parted = 0;
    for (let k = 0; k < 4000; k++) {
      // What is written, part by part. `whole`: what is one number, or cannot be told from one: `1,234` · `100,200`.
      const atoms: [number, number][] = [];
      const whole: [number, number][] = [];
      let t = ["", "가나다 ", "값은", "합계: "][upTo(4)]!;
      let open = false;
      for (let i = 0, n = 1 + upTo(30); i < n; i++) {
        const sign = ["", "", "", "-", "\u2212", "+"][upTo(6)]!;
        const groups = upTo(3) ? 0 : 1 + upTo(3);
        const first = digits(groups ? 1 + upTo(3) : upTo(2) ? 3 : 1 + upTo(upTo(9) ? 7 : 40));
        const fraction = upTo(4) ? "" : `.${digits(1 + upTo(3))}`;
        const mark = i ? [",", ",", ",", " ", ", "][upTo(5)]! : "";
        const joined = open && mark === "," && !sign && first.length === 3;
        t += mark;
        const start = t.length;
        [
          `${sign}${first}`,
          ...Array.from({ length: groups }, () => `${upTo(10)}${upTo(10)}${upTo(10)}`),
        ].forEach((part, g, all) => {
          if (g) t += ",";
          const from = t.length;
          t += g === all.length - 1 ? `${part}${fraction}` : part;
          atoms.push([from, t.length]);
        });
        if (joined) whole.at(-1)![1] = t.length;
        else whole.push([start, t.length]);
        open = first.length <= 3 && !fraction;
      }
      const max = 40 + upTo(480);
      const { ends } = broken(t, max);
      for (const [from, to] of [...atoms, ...whole]) {
        const inside = ends.some((end) => from < end && end < to);
        if (wide(t.slice(from, to)) <= max)
          expect(inside, `${t.slice(from, to)} of ${t} in ${max}`).toBe(false);
        else if (inside) parted++;
      }
    }
    expect(parted).toBeGreaterThan(100);
  });

  it("the names of the rows and the columns, whole where both fit; one alone says which it is", () => {
    expect(said(chartLayout(chart(WALK), 280))).toContain("세로: 시간대 · 가로: 요일");
    expect(said(chartLayout(of([[1, 2]], { xLabel: "요일" }), 280))).toContain("가로: 요일");
    expect(said(chartLayout(of([[1, 2]], { yLabel: "시간대" }), 280))).toContain("세로: 시간대");
  });

  it("a column's name that would touch the one before is left out; none is out of the drawing", () => {
    const month = filled(2, 31, (r, c) => r * 31 + c);
    const names = (labels: string[], width: number) => {
      const l = chartLayout(of(month, { labels }), width);
      expect(overlaps(l), `${width}`).toEqual([]);
      const top = (l.hits[0]!.area as { y: number }).y;
      return texts(l)
        .filter((s) => s.y < top && s.anchor === "middle")
        .map((s) => s.t);
    };
    const days = Array.from({ length: 31 }, (_, i) => `${i + 1}일`);
    // Every fifth has the room; the last of them, pushed into the drawing, would touch the one before.
    expect(names(days, 280)).toEqual(["1일", "6일", "11일", "16일", "21일", "26일"]);
    expect(names(days, 760).length).toBeGreaterThan(names(days, 280).length);
    for (const width of WIDTHS) {
      const long = names(
        days.map((d) => `${d} 하루 동안 걸은 걸음의 수`),
        width,
      );
      expect(long.length).toBeGreaterThan(0);
      expect(long[0]).toMatch(/^1일/);
    }
    // Long names beside each other are cut to their columns, none left out.
    const four = chartLayout(
      of([[1, 2, 3, 4]], { labels: ["가", "나", "다", "라"].map((t) => t.repeat(40)) }),
      760,
    );
    expect(said(four).filter((t) => /^[가나다라]+…$/.test(t))).toHaveLength(4);
  });

  it("the scale's numbers are whole, over to the next line where they have no room", () => {
    const l = chartLayout(of([[-999_999_999_999_999, 999_999_999.999999]]), 280);
    expect(scale(l, 1).map(([t]) => t)).toEqual(["-999,999,999,999,999", "0", "999,999,999.999999"]);
    const ys = ["-999,999,999,999,999", "0", "999,999,999.999999"].map(
      (t) => texts(l).findLast((s) => s.t === t)!.y,
    );
    expect(ys[1]).toBe(ys[0]);
    expect(ys[2]).toBe(ys[0]! + 18);
    expect(overlaps(l)).toEqual([]);
  });

  it("a row's name that has room is never cut: up to 30% of the width", () => {
    for (const width of WIDTHS)
      for (let n = 1; n <= 40; n++)
        for (const name of ["가".repeat(n), "a1".repeat(20).slice(0, n), `${n}월`]) {
          const l = chartLayout(chart({ ...WALK, series: [{ name, values: [1, 2, 3] }] }), width);
          const shown = texts(l).find((s) => s.anchor === "end")!.t;
          expect(shown === name, `${width} ${name}`).toBe(textWidth(name, 11, true) <= width * 0.3);
          expect(l.hits[0]!.tip.title).toBe(`${name} · 월`);
        }
  });

  it("random specs: nothing out of the drawing, no text on another, no value, unit or sentence cut", () => {
    let seed = 413;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
    const word = (max: number) =>
      Array.from({ length: int(1, max) }, () => "가나다ABCWm12 ilr()…%"[int(0, 18)])
        .join("")
        .replace(/^ | $/g, "x");
    const some = (max: number) => (rnd() < 0.5 ? word(max) : undefined);
    const bad: string[] = [];
    let cut = 0;
    let full = 0;
    for (let k = 0; k < 100; k++) {
      const [m, n] = [int(1, rnd() < 0.3 ? 24 : 6), int(1, rnd() < 0.3 ? 31 : 8)];
      const size = int(1, 15);
      const value = () => {
        const digits = int(1, size);
        const v = Number(
          `${Array.from({ length: digits }, () => int(0, 9)).join("")}e-${Math.min(int(0, 9), digits)}`,
        );
        return rnd() < 0.3 ? -v : v;
      };
      const rows = filled(m, n, () => (rnd() < 0.1 ? null : value()));
      rows[0]![0] ??= 1;
      const unit = some(20);
      const spec = chart({
        type: "heatmap",
        labels: Array.from({ length: n }, () => word(rnd() < 0.5 ? 4 : 40)),
        series: rows.map((values) => ({ name: word(rnd() < 0.5 ? 4 : 40), values })),
        title: some(100),
        xLabel: some(40),
        yLabel: some(40),
        unit,
        source: some(200),
        note: some(300),
      });
      const sentences = [spec.title, spec.source, spec.note].filter((t) => t !== undefined);
      const vs = rows.flat().filter((v) => v !== null);
      for (const width of WIDTHS) {
        const l = chartLayout(spec, width);
        const where = `#${k} ${width}`;
        bad.push(...overlaps(l).map((t) => `${where}: ${t}`));
        bad.push(...sentences.flatMap((t) => lost(l, t)).map((t) => `${where}: ${t}`));
        if (unit && !said(l).includes(`단위: ${unit}`)) bad.push(`${where}: unit`);
        const nums = written(l);
        if (nums.length && nums.join("|") !== vs.map(formatNumber).join("|")) bad.push(`${where}: values`);
        const cell = (l.hits[0]!.area as { w: number }).w;
        if (nums.some((t) => widest(t, 11) > cell)) bad.push(`${where}: a number over its cell`);
        if (nums.length) full++;
        if (said(l).some((t) => t.endsWith("…"))) cut++;
      }
    }
    expect(bad).toEqual([]);
    expect(cut).toBeGreaterThan(50);
    expect(full).toBeGreaterThan(50);
  });
});

describe("a heatmap's table and files (#412 C3, C8)", () => {
  it("a row a column, the values as written, the unit in the head; no value is empty", () => {
    const t = chartTable(chart(WALK));
    expect(t.columns).toEqual(["요일", "오전 (보)", "오후 (보)"]);
    expect(t.rows.map((r) => r.map(cellText))).toEqual([
      ["월", "1,200", "0"],
      ["화", "—", "2,500"],
      ["수", "300", "4,200"],
    ]);
    expect(csvText(t.columns, t.rows)).toBe(
      "\uFEFF요일,오전 (보),오후 (보)\r\n월,1200,0\r\n화,,2500\r\n수,300,4200\r\n",
    );
    const risky = chartTable(chart({ ...grid([[1, -2]]), labels: ["=1+1", "@나"] }));
    expect(csvText(risky.columns, risky.rows)).toContain("\r\n'=1+1,1\r\n'@나,-2\r\n");
  });

  it("every text is escaped in the saved file", () => {
    const p = chartPaints(false);
    const spec = chart({
      ...grid([[1, 2]], { xLabel: "<b>", yLabel: "<i>", unit: "<u>", title: "<img src=x>" }),
      labels: ["<a>", "나"],
    });
    const svg = svgMarkup(chartLayout(spec, 640), (x) => p[x]!, { titles: true });
    expect(svg).not.toMatch(/<img|<b>|<i>|<u>|<a>|<script|NaN|undefined/);
    for (const t of ["&lt;img src=x&gt;", "단위: &lt;u&gt;", "&lt;a&gt;"]) expect(svg).toContain(t);
  });

  it("the cells of one depth are one shape: the largest heatmap has at most a hundred or so", () => {
    const l = chartLayout(of(filled(24, 31, (r, c) => (r * 31 + c) * (c % 2 ? 1 : -1))), 360);
    expect(l.hits).toHaveLength(24 * 31);
    expect(l.shapes.filter((s) => s.k === "path").length).toBeLessThanOrEqual(2 * 53 + 1 + 3);
  });
});

describe("what a heatmap refuses (#412 C4)", () => {
  const ones = (rows: number, columns: number) => grid(filled(rows, columns, () => 1));
  it("up to 24 rows and 31 columns", () => {
    expect([VISUAL_LIMITS.heatmapRows, VISUAL_LIMITS.heatmapColumns]).toEqual([24, 31]);
    expect(reason(ones(1, 1))).toBe("ok");
    expect(reason(ones(24, 31))).toBe("ok");
    expect(reason(ones(25, 31))).toBe("series: 최대 24개까지예요");
    expect(reason(ones(24, 32))).toBe("labels: 최대 31개까지예요");
  });

  it.each<[string, Spec, string]>([
    [
      "no value at all",
      grid([
        [null, null],
        [null, null],
      ]),
      "series: 값이 모두 비어 있어요(null)",
    ],
    [
      "a row of another length",
      { ...grid([[1, 2]]), labels: ["가"] },
      "series[0].values: 값이 2개인데 labels는 1개예요 — 개수가 같아야 해요",
    ],
    ["no rows", { ...ones(1, 1), series: [] }, "series: 1개 이상 있어야 해요"],
    ["an unknown field", { ...ones(1, 1), max: 3 }, "(전체): 쓸 수 없는 항목이 있어요 — max"],
    ["a unit of 21 characters", { ...ones(1, 1), unit: "가".repeat(21) }, "unit: 최대 20자까지예요"],
  ])("%s", (_what, spec, why) => expect(reason(spec)).toBe(why));

  it("values as far apart or as close as they may be are drawn: no axis, so no range too narrow", () => {
    for (const rows of [[[1e15, 1e-9]], [[-1e15, 1e-9]], [[999_999_999_999_999, 999_999_999_999_998]]]) {
      expect(reason(grid(rows))).toBe("ok");
      expect(svgMarkup(chartLayout(of(rows), 280), () => "#000")).not.toMatch(/NaN|Infinity/);
    }
  });
});
