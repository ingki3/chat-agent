import { describe, expect, it } from "vitest";
import {
  VISUAL_LIMITS,
  cellText,
  chartLayout,
  chartPaints,
  chartTable,
  csvText,
  formatUnits,
  parseVisualBlock,
  svgMarkup,
  textWidth,
  toUnits,
  type ChartLayout,
  type InlineChart,
  type VzShape,
} from "../src/index.js";

/**
 * The waterfall (#412): a start value, what was added and taken, and a total the app adds up — exactly, in the drawing,
 * the table and the CSV alike. A value and the unit are never cut or rounded; only a name may be.
 */
type Spec = Record<string, unknown>;
const COST: Spec = {
  type: "waterfall",
  title: "생활비가 달라진 까닭",
  labels: ["10월", "식비", "통신", "기타"],
  series: [{ name: "생활비", values: [234, 26, -3, 0] }],
  totalLabel: "11월",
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
const of = (values: number[], more: Spec = {}) =>
  chart({
    type: "waterfall",
    labels: values.map((_, i) => `항목 ${i + 1}`),
    series: [{ name: "값", values }],
    ...more,
  });

type Text = Extract<VzShape, { k: "text" }>;
const texts = (l: ChartLayout) => l.shapes.filter((s): s is Text => s.k === "text");
const said = (l: ChartLayout) => texts(l).map((s) => s.t);
/** The bars: each path but the legend's keys, with where it starts and ends across. */
const bars = (l: ChartLayout) =>
  l.shapes.flatMap((s) => {
    if (s.k !== "path" || /h10v10h-10Z$/.test(s.d)) return [];
    const xs = [...s.d.matchAll(/(?:M|H|A\S+ \S+ 0 0 [01] )(-?[\d.]+)/g)].map((m) => Number(m[1]));
    const from = xs[0]!;
    return [
      { paint: s.fill, from, to: xs.reduce((a, b) => (Math.abs(b - from) > Math.abs(a - from) ? b : a)) },
    ];
  });
/** The row's values, from the top (right-aligned at the drawing's edge). */
const ends = (l: ChartLayout) =>
  texts(l)
    .filter((s) => s.anchor === "end" && s.x === l.width - 12)
    .map((s) => s.t);

/**
 * A text's width where it is widest (review 1 P1), as browsers drew each kind of letter at 11px: Hangul and "…" a full em
 * on a device without the fonts the drawing names, digits in Apple's, capitals in Arial's.
 */
const EM: [RegExp, number][] = [
  [/[가-힣…]/, 1],
  [/[MWmw%]/, 0.974],
  [/[A-Z]/, 0.778],
  [/[ilr.,:() ]/, 0.32],
  [/./, 0.643],
];
const widest = (s: string, size: number) =>
  size * [...s].reduce((w, ch) => w + EM.find(([kind]) => kind.test(ch))![1], 0);
/** Texts that lie on each other, drawn that wide (80% of the size over the baseline, 20% under it). */
function overlaps(l: ChartLayout): string[] {
  const box = texts(l).map((s) => {
    const w = widest(s.t, s.size);
    const x0 = s.anchor === "start" ? s.x : s.anchor === "end" ? s.x - w : s.x - w / 2;
    return { t: s.t, x0, x1: x0 + w, y0: s.y - s.size * 0.8, y1: s.y + s.size * 0.2 };
  });
  return box.flatMap((p, i) => [
    ...(p.x0 < -0.1 || p.x1 > l.width + 0.1 || p.y0 < 0 || p.y1 > l.height ? [`${p.t} is out`] : []),
    ...box
      .slice(i + 1)
      .filter((q) => p.x0 < q.x1 - 0.1 && q.x0 < p.x1 - 0.1 && p.y0 < q.y1 && q.y0 < p.y1)
      .map((q) => `${p.t} × ${q.t}`),
  ]);
}

/** Whether two shown ticks of the value axis lie on each other, drawn that wide. */
function ticksTouch(l: ChartLayout): boolean {
  const { ticks, px, labels, show } = l.axes[0]!;
  const at = ticks.map((_, i) => i).filter((i) => show![i]);
  return at.some(
    (i, k) =>
      k > 0 && px[i]! - px[at[k - 1]!]! < (widest(labels[i]!, 11) + widest(labels[at[k - 1]!]!, 11)) / 2,
  );
}

describe("what a waterfall says (#412 C1)", () => {
  it("each change begins where the last one ended; the total is a bar from 0 to the end; no bar for 0", () => {
    const l = chartLayout(chart(COST), 640);
    const [start, food, phone, total, ...rest] = bars(l);
    expect(rest).toEqual([]); // 기타 is 0: none
    expect([start, food, phone, total].map((b) => b!.paint)).toEqual(["s0", "s2", "s1", "s0"]);
    expect(food!.from).toBe(start!.to);
    expect(phone!.from).toBe(food!.to);
    expect(phone!.to).toBeLessThan(food!.to);
    expect([total!.from, total!.to]).toEqual([start!.from, phone!.to]);
    // The axis begins at 0, and so does the start value.
    expect(l.axes[0]!.ticks[0]).toBe(0);
    expect(start!.from).toBe(l.axes[0]!.px[0]);
  });

  it("a sign only on what changed: none on the start and the total, `0` for no change", () => {
    const l = chartLayout(chart(COST), 640);
    expect(ends(l)).toEqual(["234", "+26", "-3", "0", "257"]);
    expect(l.hits.map((h) => h.tip)).toEqual([
      { title: "10월", rows: [{ name: "생활비", value: "234만 원", paint: "s0" }] },
      {
        title: "식비",
        rows: [
          { name: "변화", value: "+26만 원", paint: "s2" },
          { name: "여기까지", value: "260만 원" },
        ],
      },
      {
        title: "통신",
        rows: [
          { name: "변화", value: "-3만 원", paint: "s1" },
          { name: "여기까지", value: "257만 원" },
        ],
      },
      {
        title: "기타",
        rows: [
          { name: "변화", value: "0만 원" },
          { name: "여기까지", value: "257만 원" },
        ],
      },
      { title: "11월", rows: [{ name: "생활비", value: "257만 원", paint: "s0" }] },
    ]);
    expect(l.label).toBe("생활비가 달라진 까닭, 생활비 — 폭포 차트, 항목 4개와 합계");
  });

  it("the legend names only the kinds there are; without `totalLabel` the total is `합계`", () => {
    const kinds = ["처음·합계", "늘어남", "줄어듦"];
    const shown = (values: number[]) => said(chartLayout(of(values), 640)).filter((t) => kinds.includes(t));
    expect(shown([1, 2, -1])).toEqual(kinds);
    expect(shown([1, 2])).toEqual(["처음·합계", "늘어남"]);
    // The start is no change, whatever its sign.
    expect(shown([-1, -2])).toEqual(["처음·합계", "줄어듦"]);
    expect(shown([5, 0])).toEqual(["처음·합계"]);
    expect(said(chartLayout(of([1, 2]), 640))).toContain("합계");
  });

  it.each<[string, number[], string[], string]>([
    ["a sum without binary noise", [0.1, 0.2, -0.3], ["0.1", "0.3", "0"], "0"],
    ["through 0 and below it", [100, -150, 20], ["100", "-50", "-30"], "-30"],
    ["from below 0", [-20, -5, 40], ["-20", "-25", "15"], "15"],
    ["all of it taken away again", [70, -70], ["70", "0"], "0"],
    ["all 0", [0, 0, 0], ["0", "0", "0"], "0"],
    [
      "the largest and the smallest",
      [1e15, 1e-9],
      ["1e15", "1000000000000000.000000001"],
      "1,000,000,000,000,000.000000001",
    ],
    [
      "more digits than a number holds",
      [-1e8, -1e-9],
      ["-1e8", "-100000000.000000001"],
      "-100,000,000.000000001",
    ],
  ])(
    "the level after each item and the total are exact in the drawing, the table and the CSV — %s",
    (_what, values, levels, total) => {
      const spec = of(values);
      const units = levels.map((t) =>
        // An exact text with more digits than a number holds: its two parts apart.
        /\d{9,}\./.test(t)
          ? toUnits(Number(t.split(".")[0])) +
            (t.startsWith("-") ? -1n : 1n) * toUnits(Number(`0.${t.split(".")[1]}`))
          : toUnits(Number(t)),
      );
      for (const width of [280, 640]) {
        const l = chartLayout(spec, width);
        expect(ends(l).at(-1)).toBe(total);
        expect(l.hits.at(-1)!.tip.rows[0]!.value).toBe(total);
        expect(l.hits.slice(1, -1).map((h) => h.tip.rows[1]!.value)).toEqual(units.slice(1).map(formatUnits));
        expect(svgMarkup(l, () => "#000")).not.toMatch(/NaN|Infinity|undefined/);
        const axis = l.axes[0]!;
        expect(axis.ticks).toContain(0);
      }
      const t = chartTable(spec);
      expect(t.rows.map((r) => r[2])).toEqual([...units, units.at(-1)]);
      expect(t.rows.at(-1)!.map(cellText)).toEqual(["합계", "—", total]);
      expect(csvText(t.columns, t.rows).split("\r\n").at(-2)).toBe(`합계,,${total.replaceAll(",", "")}`);
    },
  );
});

describe("a waterfall's table and CSV (#412 C3, C8)", () => {
  it("the values as written, the level after each, the total last; the unit in the head", () => {
    const t = chartTable(chart({ ...COST, xLabel: "까닭" }));
    expect(t.columns).toEqual(["까닭", "생활비 (만 원)", "누계 (만 원)"]);
    expect(t.numeric).toEqual([false, true, true]);
    expect(t.rows.map((r) => r.map(cellText))).toEqual([
      ["10월", "234", "234"],
      ["식비", "26", "260"],
      ["통신", "-3", "257"],
      ["기타", "0", "257"],
      ["11월", "—", "257"],
    ]);
  });

  it("a number the app worked out is written as it is; the model's text that would run as a formula is defused", () => {
    const t = chartTable(
      chart({
        type: "waterfall",
        labels: ["=HYPERLINK(1)", "+더함"],
        series: [{ name: "@값", values: [-100000000, -0.000000001] }],
        totalLabel: "=1+1",
      }),
    );
    expect(csvText(t.columns, t.rows)).toBe(
      "\uFEFF항목,'@값,누계\r\n'=HYPERLINK(1),-100000000,-100000000\r\n'+더함,-1e-9,-100000000.000000001\r\n'=1+1,,-100000000.000000001\r\n",
    );
    // A text that only looks like a number the app made is still a text.
    expect(csvText(["a"], [["-5"], [-5n * 10n ** 12n]])).toBe("\uFEFFa\r\n'-5\r\n-5\r\n");
  });

  it("every text is escaped in the saved file, the total's name too", () => {
    const p = chartPaints(false);
    const svg = svgMarkup(
      chartLayout(chart({ ...COST, totalLabel: "<img src=x>", yLabel: "<b>", unit: "<i>" }), 640),
      (x) => p[x]!,
      { titles: true },
    );
    expect(svg).not.toMatch(/<img|<b>|<i>|<script/);
    expect(svg).toContain("&lt;img src=x&gt;");
    expect(svg).toContain("단위: &lt;i&gt;");
  });
});

describe("what a waterfall refuses (#412 C4)", () => {
  const items = (n: number, more: Spec = {}) =>
    ({
      type: "waterfall",
      labels: Array.from({ length: n }, (_, i) => `${i + 1}`),
      series: [{ name: "값", values: Array(n).fill(1) }],
      ...more,
    }) as Spec;

  it("2 to 20 items, the start one of them and the total none", () => {
    expect(reason(items(1))).toBe("labels: 2개 이상 있어야 해요");
    expect(reason(items(2))).toBe("ok");
    expect(reason(items(20))).toBe("ok");
    expect(chartLayout(chart(items(20)), 360).hits).toHaveLength(21);
    expect(reason(items(21))).toBe("labels: 최대 20개까지예요");
    expect(VISUAL_LIMITS.waterfall).toBe(20);
  });

  it.each<[string, Spec, string]>([
    [
      "a missing value",
      { series: [{ name: "값", values: [1, null] }] },
      "series[0].values[1]: 형식이 맞지 않아요 (숫자 필요, null은 쓸 수 없어요)",
    ],
    [
      "two series",
      {
        series: [
          { name: "가", values: [1, 2] },
          { name: "나", values: [1, 2] },
        ],
      },
      "series: 최대 1개까지예요",
    ],
    ["no series", { series: [] }, "series: 1개 이상 있어야 해요"],
    [
      "fewer values than items",
      { series: [{ name: "값", values: [1] }] },
      "series[0].values: 값이 1개인데 labels는 2개예요 — 개수가 같아야 해요",
    ],
    [
      "more values than items",
      { series: [{ name: "값", values: Array(21).fill(1) }] },
      "series[0].values: 값이 21개인데 labels는 2개예요 — 개수가 같아야 해요",
    ],
    ["an unknown field", { total: 3 }, "(전체): 쓸 수 없는 항목이 있어요 — total"],
    ["an empty total name", { totalLabel: "" }, "totalLabel: 비어 있어요"],
    ["a total name of 41 characters", { totalLabel: "가".repeat(41) }, "totalLabel: 최대 40자까지예요"],
    ["a unit of 21 characters", { unit: "가".repeat(21) }, "unit: 최대 20자까지예요"],
  ])("%s", (_what, more, why) => expect(reason(items(2, more))).toBe(why));

  it("a source of 20,000 characters is drawn, one more is not", () => {
    const source = JSON.stringify(COST);
    const pad = (n: number) => source + " ".repeat(n - source.length);
    expect(parseVisualBlock("chart", pad(20_000)).ok).toBe(true);
    expect(parseVisualBlock("chart", pad(20_001))).toEqual({
      ok: false,
      reason: "너무 길어요 (원본 20,001자, 최대 20,000자)",
    });
  });
});

const WIDTHS = [280, 320, 360, 560, 760];

describe("a waterfall can be read at every width (#412 C5)", () => {
  it.each(["가".repeat(20), "W".repeat(20), "만 원"])(
    "axis names of 40 characters are cut, the unit (%s) is whole on a line of its own",
    (unit) => {
      const l = chartLayout(
        of([1234.5, -20], { unit, xLabel: "항목이름".repeat(10), yLabel: "값의이름".repeat(10) }),
        280,
      );
      expect(said(l)).toContain(`단위: ${unit}`);
      expect(said(l).filter((t) => /^(항목이름|값의이름).*…$/.test(t))).toHaveLength(2);
      expect(overlaps(l)).toEqual([]);
    },
  );

  it("names of 40 characters give way to the values, which are whole; the full name is in the tooltip", () => {
    const name = "대중교통과자동차에쓴돈".repeat(4).slice(0, 40);
    const spec = of([999_999_999_999_999, 0.999999999, -999_999.999999999], {
      labels: [name, `나${name.slice(1)}`, "통신"],
      totalLabel: name,
    });
    for (const width of WIDTHS) {
      const l = chartLayout(spec, width);
      expect(ends(l), `${width}`).toEqual([
        "999,999,999,999,999",
        "+0.999999999",
        "-999,999.999999999",
        "999,999,999,000,000",
      ]);
      expect(said(l)).toContain("통신");
      expect(overlaps(l), `${width}`).toEqual([]);
      expect(l.hits[0]!.tip.title).toBe(name);
    }
  });

  it("a name that has room is never cut — in one line of up to 34% of the width, or beside its own value", () => {
    // Every width of a name, not only round ones: the room is measured, not worked back from a sum (`10월` → `10…`).
    for (const width of WIDTHS)
      for (let n = 1; n <= 40; n++)
        for (const name of ["가".repeat(n), "a1".repeat(20).slice(0, n), `${n}월`]) {
          for (const values of [
            [234, 26],
            [999_999_999_999_999, 0.000000001],
          ]) {
            const l = chartLayout(of(values, { labels: [name, "나"], totalLabel: name }), width);
            const own = texts(l).filter((s) => s.fill === "fg" && s.size === 11);
            const [first] = own;
            const tall = first!.anchor === "start";
            // Beside its value a name has what the value leaves, both measured as wide as they may be.
            const fits = tall
              ? textWidth(name, 11, true) <= width - 24 - 8 - textWidth(ends(l)[0]!, 11, true)
              : textWidth(name, 11) <= width * 0.34;
            expect(first!.t === name, `${width} ${name} ${values[0]}`).toBe(fits);
          }
        }
  });

  it("review 1 P1: a full line stays in the drawing and off its value where Hangul and `…` are a full em wide", () => {
    const long = "대중교통과자동차에쓴돈".repeat(4).slice(0, 40);
    const end = (s: Text) => s.x + widest(s.t, s.size);
    // An axis name of 40 characters at 360: 31 letters and "…" would end at 364.
    const axis = texts(chartLayout(of([1, 2], { xLabel: long }), 360)).find((s) => s.t.startsWith("대중"))!;
    expect(axis.t).toMatch(/…$/);
    expect(end(axis)).toBeLessThanOrEqual(348);
    // Two lines a row: a name of 40 characters beside the value `0` would run 5px into it.
    const l = chartLayout(of([999_999_999_999_999, 0], { labels: ["처음", long] }), 360);
    const name = texts(l).find((s) => s.t.startsWith("대중"))!;
    const zero = texts(l).find((s) => s.anchor === "end" && s.y === name.y)!;
    expect([name.anchor, name.t.at(-1), zero.t]).toEqual(["start", "…", "0"]);
    expect(end(name)).toBeLessThanOrEqual(zero.x - widest("0", 11) - 8 + 0.1);
    // The words around the rows as well: title, series name, source and note.
    const words = { title: "제목".repeat(50), source: "출처".repeat(100), note: "설명".repeat(150) };
    // And names of digits or capitals, which every chart's estimate takes for narrower than most fonts draw them.
    for (const n of [long, "2026".repeat(10), "CNGOQ".repeat(8)])
      for (const values of [
        [1, 2],
        [-888_888_888_888_888, 0.000000001],
      ])
        for (const width of WIDTHS) {
          const names = { labels: [n, "나"], totalLabel: n, xLabel: n, yLabel: n };
          const l = chartLayout(of(values, { ...words, ...names, series: [{ name: n, values }] }), width);
          expect(overlaps(l), `${n} ${width}`).toEqual([]);
        }
  });

  it("review 1 P2: the room of the bars is what the axis leaves them, a long first label's half taken off", () => {
    const spec = of([-999_999_999_999_999, 1], { labels: ["가", "나"], unit: "만 원" });
    const area = (width: number) => chartLayout(spec, width).hits[0]!.area as { w: number; h: number };
    expect(area(280).h).toBe(40); // in one line the bars had 71px
    const heights = new Set<number>();
    for (let width = 280; width <= 760; width++) {
      const { w, h } = area(width);
      heights.add(h);
      expect(w, `${width}`).toBeGreaterThanOrEqual(96);
      expect(ticksTouch(chartLayout(spec, width)), `${width}`).toBe(false);
    }
    expect(heights).toEqual(new Set([40, 28]));
  });

  it("review 2 P2: a wider drawing never goes back from one line to two", () => {
    /** Each width at which the rows change, and to what: one layout a width. */
    const turns = (spec: InlineChart) => {
      const at: [number, number][] = [];
      let before = 0;
      for (let width = 280; width <= 760; width++) {
        const { h } = chartLayout(spec, width).hits[0]!.area as { h: number };
        if (before && h !== before) at.push([width, h]);
        before = h;
      }
      return at;
    };
    // The first: one line at 307 and two again at 308, where the name of ten letters first was whole.
    for (const [name, values] of [
      ["가".repeat(10), [10_000_000, 0]],
      ["가".repeat(16), [55_996.754576, 444]],
      ["A".repeat(16), [10_000_000, 0]],
      ["8".repeat(20), [-91_827_889.764, 717_097_524.298]],
      ["a1 ".repeat(10).trim(), [10_000_000, 0]],
      ["가".repeat(40), [10_000_000, 0]],
      ["가", [-999_999_999_999_999, 0.000000001]],
    ] as const)
      expect(turns(of([...values], { labels: [name, "나"] })), name).toEqual([[expect.any(Number), 28]]);
  });

  it("two lines a row where the bars would have under 96px, for every row; the grid keeps off the words there", () => {
    const wide = chartLayout(chart(COST), 640);
    const rows = (l: ChartLayout) => new Set(l.hits.map((h) => (h.area as { h: number }).h));
    expect(rows(wide)).toEqual(new Set([28]));
    const narrow = chartLayout(of([123_456_789_012, -0.000000001, 5]), 280);
    expect(rows(narrow)).toEqual(new Set([40]));
    const words = texts(narrow).filter((s) => s.fill === "fg" && s.size === 11);
    expect(words).toHaveLength(8);
    for (const s of narrow.shapes)
      if (s.k === "line")
        for (const w of words) expect(s.y1 > w.y + 2 || s.y2 < w.y - 9, `${w.t} ${s.y1}–${s.y2}`).toBe(true);
  });

  it("random specs: nothing out of the drawing, no text on another, no value or unit cut", () => {
    let seed = 412;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
    const word = (max: number) =>
      Array.from({ length: int(1, max) }, () => "가나다ABCWm12 ilr()…%"[int(0, 18)])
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
    let cut = 0;
    for (let k = 0; k < 800; k++) {
      const n = int(2, 20);
      const values = Array.from({ length: n }, value);
      const spec = chart({
        type: "waterfall",
        labels: Array.from({ length: n }, () => word(40)),
        series: [{ name: word(40), values }],
        title: some(100),
        totalLabel: some(40),
        xLabel: some(40),
        yLabel: some(40),
        unit: some(20),
        source: some(200),
        note: some(300),
      });
      for (const width of WIDTHS) {
        const l = chartLayout(spec, width);
        const where = `#${k} ${width}`;
        bad.push(...overlaps(l).map((t) => `${where}: ${t}`));
        const shown = ends(l);
        const total = l.hits.at(-1)!.tip.rows[0]!.value;
        if (shown.length !== n + 1 || !total.startsWith(shown.at(-1)!)) bad.push(`${where}: values`);
        const unit = (spec as { unit?: string }).unit;
        if (unit && !said(l).includes(`단위: ${unit}`)) bad.push(`${where}: unit`);
        const area = l.hits[0]!.area as { w: number; h: number };
        if (area.h === 28 && area.w < 96) bad.push(`${where}: bars of ${area.w}px in one line`);
        if (ticksTouch(l)) bad.push(`${where}: ticks touch`);
        if (said(l).some((t) => t.endsWith("…"))) cut++;
      }
    }
    expect(bad).toEqual([]);
    expect(cut).toBeGreaterThan(100); // names long enough to be cut were among them
  });
});
