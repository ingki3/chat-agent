import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  cellText,
  chartLayout,
  chartTable,
  csvText,
  parseVisualBlock,
  svgMarkup,
  type InlineChart,
} from "../src/index.js";

/**
 * #412 C6, #765 C12: the earlier chart types are drawn as they were, to the letter — the layout with its
 * hover texts, the SVG, the table and the CSV at three widths, pinned by SHA-256: the nine as made at dev `5dbac2e0`,
 * the waterfall at `51a8d15b`, the heatmap at `8f08fa08`,
 * the dumbbell at `b64559d8`. The horizontal bars' was updated for #575: of the twelve months,
 * "10…", "11…" and "12…" became "10월", "11월" and "12월" at each width, and nothing else changed. A change to one of them on purpose updates its pin here.
 */
const months = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}월`);
const wave = (n: number, k: number) =>
  Array.from({ length: n }, (_, i) => (i === 3 ? null : Math.round(Math.sin(i + k) * 900) / 10));
const words = {
  title: "우리 집 생활비가 지난해와 견주어 달마다 얼마나 달라졌는지 살펴본 그림",
  source: "가계부",
  note: "값이 없는 달은 비워 두었다",
};
const axes = { xLabel: "달", yLabel: "생활비", unit: "만 원" };
const two = (n: number) => [
  { name: "식비", values: wave(n, 0) },
  { name: "교통과 통신", values: wave(n, 2) },
];
const long = ["장보기와 외식을 모두 더한 식비", "통신", "대중교통과 자동차에 쓴 돈을 모두 더한 교통비"];

const SPECS: Record<string, object[]> = {
  bar: [
    { labels: months(8), series: two(8), ...axes, ...words },
    { labels: long, series: [{ name: "생활비", values: [120, -20, null] }], unit: "만 원" },
  ],
  hbar: [
    { labels: long, series: [{ name: "생활비", values: [12.5, -3, 0.25] }], ...axes, ...words },
    { labels: months(12), series: two(12) },
  ],
  stacked: [{ labels: months(6), series: two(6), ...axes, ...words }],
  line: [
    { labels: months(12), series: two(12), ...axes, ...words },
    { labels: ["가", "나"], series: [{ name: "x", values: [10_000, 10_001] }] },
  ],
  area: [{ labels: months(12), series: [{ name: "식비", values: wave(12, 1) }], ...axes, ...words }],
  pie: [{ labels: long, series: [{ name: "생활비", values: [92, 18, null] }], unit: "만 원", ...words }],
  donut: [{ labels: long, series: [{ name: "생활비", values: [0.1, 0.2, 0] }], unit: "만 원", ...words }],
  scatter: [
    {
      series: [
        {
          name: "평일",
          points: [
            { x: 1, y: 12, label: "가" },
            { x: 2.5, y: -18 },
          ],
        },
        { name: "주말", points: [{ x: 4, y: 25, label: "나" }] },
      ],
      xLabel: "시간",
      xUnit: "분",
      yLabel: "걸음",
      unit: "보",
      ...words,
    },
  ],
  combo: [
    {
      labels: months(4),
      series: [
        { name: "생활비", values: [234, 257, 240, 251], mark: "bar" },
        { name: "저축률", values: [7.2, -1.5, 11.3, null], mark: "line", axis: "right" },
      ],
      ...axes,
      unit2: "%",
      y2Label: "저축률",
      ...words,
    },
  ],
  waterfall: [
    {
      labels: ["10월", "식비", "통신", "기타"],
      series: [{ name: "생활비", values: [234, 26.5, -3, 0] }],
      totalLabel: "11월",
      ...axes,
      ...words,
    },
    { labels: long, series: [{ name: "값", values: [-999_999_999_999_999, 0.000000001, 5] }] },
  ],
  heatmap: [
    { labels: months(6), series: two(6), ...axes, ...words },
    {
      labels: long,
      series: [
        { name: "평일", values: [12, 0, 7.5] },
        { name: "주말", values: [null, null, null] },
      ],
      note: `${"나".repeat(22)}12345678${"나".repeat(270)}`,
    },
    { labels: ["가", "나"], series: [{ name: "x", values: [4, 4] }] },
  ],
  dumbbell: [
    { labels: months(6), series: two(6), ...axes, ...words },
    {
      labels: long,
      series: [
        { name: "지난해 같은 달에 쓴 돈", values: [12.5, -3, 1000] },
        { name: "이번 달", values: [12.6, null, 0.25] },
      ],
      note: `${"나".repeat(22)}12345678${"나".repeat(270)}`,
    },
  ],
};

const PINS: Record<string, string> = {
  bar: "7f96f1d35d19ffa7eff479325379b5cff1d28ce385c37423abd43c252fd7ec48",
  hbar: "f3674a2a8cbd5e821696511bd2dac69c2218a2ae875bcb9406677036a4216698",
  stacked: "72f5e3e7a6ba4e28a3a42c33588a9308783c9dea0c2ae4ad89cd3fd88dcd5fcc",
  line: "b054a683b9b31753e0e68bededf618cf5223379f38c5cf5ec6f23cc89a9e3e2d",
  area: "f7fd48d620023bd8e544a22e9d2086b3c4eb4d28c6e5fb9367c45197fe6d3076",
  pie: "4c956db775bdf809097d358f434a1d759e1a5a460740eb5a426b5bd366eb0c49",
  donut: "13df72c38fe115e6a822f02441488cfffa841fd27361859b328edcb6d435dc38",
  scatter: "48b816ebb595fd27d20277925d78ce58355c5b51281702c74e657f5683910b29",
  combo: "806582eca7fdbd316b91528110e7f25c5e96f69f5d974e94c2e3eb4f48114138",
  waterfall: "9a3a7fc3bb201cf3496bd4ce57e714b330fa7227ad45fdb46c7f966a941e4d7a",
  dumbbell: "0ee8c46911b4b46ead51eeabd11d0d76e95f82e4646552545a5a520331cb8eb8",
  heatmap: "b9fd167dcf9c1dfe92117cd9d9c3e2da8caa72e243fc01f4176ffe71e54109b4",
};

describe("the earlier chart types (#412 C6)", () => {
  it.each(Object.entries(SPECS))("%s is drawn as before: layout, SVG, table and CSV", (type, specs) => {
    const hash = crypto.createHash("sha256");
    for (const spec of specs) {
      const r = parseVisualBlock("chart", JSON.stringify({ type, ...spec }));
      if (!r.ok) throw new Error(r.reason);
      const chart = r.block.spec as InlineChart;
      for (const width of [280, 360, 760]) {
        const layout = chartLayout(chart, width);
        hash.update(JSON.stringify(layout));
        hash.update(svgMarkup(layout, (p) => `var(--vz-${p})`, { fluid: true, titles: true }));
      }
      const t = chartTable(chart);
      // A waterfall's levels are `bigint`s.
      hash.update(JSON.stringify(t, (_, v: unknown) => (typeof v === "bigint" ? `${v}n` : v)));
      hash.update(JSON.stringify(t.rows.map((row) => row.map(cellText))));
      hash.update(csvText(t.columns, t.rows));
    }
    expect(hash.digest("hex")).toBe(PINS[type]);
  });

  // Not the heatmap's nor the dumbbell's: they take the lines they need (visual-heatmap.test.ts, visual-dumbbell.test.ts).
  it.each(Object.entries(SPECS).filter(([type]) => type !== "heatmap" && type !== "dumbbell"))(
    "%s: a long source and note take three lines each, a line may end within a number, as before",
    (type, specs) => {
      const long = { source: "가".repeat(200), note: `${"나".repeat(22)}12345678${"나".repeat(270)}` };
      const r = parseVisualBlock("chart", JSON.stringify({ type, ...specs[0], ...long }));
      if (!r.ok) throw new Error(r.reason);
      const lines = chartLayout(r.block.spec as InlineChart, 280).shapes.flatMap((s) =>
        s.k === "text" && /^(출처: )?(가{9,}|\d*나{9,}\d*)…?$/.test(s.t)
          ? [s.t.at(-1)!.replace(/\d/, "0")]
          : [],
      );
      expect(lines).toEqual(["가", "가", "…", "0", "나", "…"]);
    },
  );
});
