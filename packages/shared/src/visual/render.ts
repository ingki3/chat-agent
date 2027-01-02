import { formatNumber, formatUnits, withUnit } from "./format.js";
import {
  CHANGE,
  CHART_FONT,
  ROW_TOTAL,
  WATERFALL_TOTAL,
  percent,
  type ChartLayout,
  type Paint,
  type VzArea,
  type VzShape,
} from "./layout.js";
import { chartColors, diagramPalette, inkOn, CHART_SERIES_MAX } from "./palette.js";
import { dumbbellChanges, rowTotal, runningTotals, type InlineChart } from "./spec.js";
import { exactSum, unitsText } from "./decimal.js";

/** An exact decimal as a table cell: a number when the double is it exactly, else its text. */
const exactCell = (u: bigint): Cell => {
  const t = unitsText(u);
  return String(Number(t)) === t ? Number(t) : t;
};

/** The halfway colour of two `#rrggbb` colours. */
const mix = (a: string, b: string) =>
  `#${[1, 3, 5]
    .map((i) =>
      Math.round((parseInt(a.slice(i, i + 2), 16) + parseInt(b.slice(i, i + 2), 16)) / 2)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

/** Every colour role of a chart in one theme (`Paint` → `#rrggbb`). */
export function chartPaints(dark: boolean): Record<Paint, string> {
  const p = diagramPalette(dark);
  const series = chartColors(dark);
  const out: Record<string, string> = {
    fg: p.fg,
    muted: p.muted,
    grid: dark ? p.line : mix(p.line, p.panel),
    axis: mix(p.line, p.muted),
    panel: p.panel,
    hover: p.chip,
  };
  for (let i = 0; i < CHART_SERIES_MAX; i++) {
    out[`s${i}`] = series[i]!;
    out[`on${i}`] = inkOn(series[i]!);
  }
  return out as Record<Paint, string>;
}

export const escapeXml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A number as an attribute value: finite, at most one decimal (never `NaN` — a unit test checks every shape). */
const num = (v: number) => (Number.isFinite(v) ? String(Math.round(v * 10) / 10) : "0");

/** One shape as SVG markup; `paint` turns a role into a CSS colour (a `#hex`, or `var(--…)` on the server's pages). */
export function shapeMarkup(s: VzShape, paint: (p: Paint) => string): string {
  switch (s.k) {
    case "path": {
      const style = [
        `fill:${s.fill ? paint(s.fill) : "none"}`,
        ...(s.fo !== undefined ? [`fill-opacity:${s.fo}`] : []),
        ...(s.stroke
          ? [
              `stroke:${paint(s.stroke)}`,
              `stroke-width:${s.sw ?? 1}`,
              "stroke-linejoin:round",
              "stroke-linecap:round",
            ]
          : []),
      ].join(";");
      return `<path d="${escapeXml(s.d)}" style="${style}"/>`;
    }
    case "line":
      return `<line x1="${num(s.x1)}" y1="${num(s.y1)}" x2="${num(s.x2)}" y2="${num(s.y2)}" style="stroke:${paint(s.stroke)};stroke-width:${s.sw}" shape-rendering="crispEdges"/>`;
    case "circle":
      return `<circle cx="${num(s.cx)}" cy="${num(s.cy)}" r="${num(s.r)}" style="fill:${paint(s.fill)}${s.ring ? `;stroke:${paint("panel")};stroke-width:${s.ring}` : ""}"/>`;
    case "text":
      return `<text x="${num(s.x)}" y="${num(s.y)}" font-size="${s.size}" text-anchor="${s.anchor}"${s.weight ? ` font-weight="${s.weight}"` : ""} style="fill:${paint(s.fill)}">${escapeXml(s.t)}</text>`;
  }
}

const areaMarkup = (a: VzArea, inner: string) =>
  a.k === "rect"
    ? `<rect x="${num(a.x)}" y="${num(a.y)}" width="${num(a.w)}" height="${num(a.h)}" style="fill:transparent">${inner}</rect>`
    : a.k === "circle"
      ? `<circle cx="${num(a.cx)}" cy="${num(a.cy)}" r="${num(a.r)}" style="fill:transparent">${inner}</circle>`
      : `<path d="${escapeXml(a.d)}" style="fill:transparent">${inner}</path>`;

export type SvgOptions = {
  /** A rectangle of this colour under everything (a saved file: its theme's panel colour). */
  background?: string;
  /** Width 100%, the height following the viewBox (the server's pages). */
  fluid?: boolean;
  /** Each hover target with its tooltip as an SVG `<title>` (the server's pages: the browser's own tooltip). */
  titles?: boolean;
  className?: string;
};

/** The chart as a standalone SVG document — every text escaped, no script, no external reference. */
export function svgMarkup(layout: ChartLayout, paint: (p: Paint) => string, o: SvgOptions = {}): string {
  const { width: w, height: h } = layout;
  const size = o.fluid ? `width="100%"` : `width="${w}" height="${h}"`;
  const body = [
    `<title>${escapeXml(layout.label)}</title>`,
    ...(o.background ? [`<rect width="${w}" height="${h}" style="fill:${o.background}"/>`] : []),
    ...layout.shapes.map((s) => shapeMarkup(s, paint)),
    ...(o.titles
      ? layout.hits.map((hit) =>
          areaMarkup(
            hit.area,
            `<title>${escapeXml([hit.tip.title, ...hit.tip.rows.map((r) => `${r.name}: ${r.value}`)].join("\n"))}</title>`,
          ),
        )
      : []),
  ].join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" ${size} role="img" aria-label="${escapeXml(layout.label)}"${o.className ? ` class="${escapeXml(o.className)}"` : ""} font-family="${escapeXml(CHART_FONT)}">${body}</svg>`;
}

/**
 * A table cell. `bigint`: a value the app worked out, in exact decimal units (`decimal.ts`, #412) — JSON has none, so it
 * is never the model's text.
 */
export type Cell = string | number | bigint | null;
/** A chart's values as a table (the "표로 보기" view and the CSV): columns and raw cells (numbers stay numbers). */
export type ChartTable = { columns: string[]; rows: Cell[][]; numeric: boolean[] };

const head = (name: string, unit: string | undefined) => (unit ? `${name} (${unit})` : name);

/** The values behind a chart, as they were written (no rounding): what "표로 보기" and "CSV 저장" show. */
export function chartTable(spec: InlineChart): ChartTable {
  if (spec.type === "scatter") {
    // The series' name on every row, one series too (#265 review 9: a saved CSV says which group it measured).
    return {
      columns: ["계열", "이름", head(spec.xLabel ?? "x", spec.xUnit), head(spec.yLabel ?? "y", spec.unit)],
      rows: spec.series.flatMap((s) => s.points.map((p) => [s.name, p.label ?? null, p.x, p.y])),
      numeric: [false, false, true, true],
    };
  }
  if (spec.type === "pie" || spec.type === "donut") {
    const s = spec.series[0]!;
    const total = exactSum(s.values) ?? 0n;
    return {
      columns: ["항목", head(s.name, spec.unit), "비율"],
      rows: [
        ...spec.labels.map((l, i): Cell[] => {
          // A real 0 is a 0% share; a missing value has none (empty in the CSV, "—" in the table).
          const v = s.values[i] ?? null;
          return [l, v, v === null ? null : percent(v, total)];
        }),
        // The total, computed exactly (a number while a double holds it exactly, else its exact decimal text).
        ["합계", exactCell(total), "100%"],
      ],
      numeric: [false, true, true],
    };
  }
  if (spec.type === "waterfall") {
    const s = spec.series[0]!;
    const levels = runningTotals(s.values);
    return {
      columns: [spec.xLabel ?? "항목", head(s.name, spec.unit), head("누계", spec.unit)],
      rows: [
        ...spec.labels.map((l, i): Cell[] => [l, s.values[i]!, levels[i]!]),
        [spec.totalLabel ?? WATERFALL_TOTAL, null, levels.at(-1)!],
      ],
      numeric: [false, true, true],
    };
  }
  if (spec.type === "dumbbell") {
    const change = dumbbellChanges(spec);
    return {
      columns: [
        spec.xLabel ?? "항목",
        ...[...spec.series.map((s) => s.name), CHANGE].map((c) => head(c, spec.unit)),
      ],
      rows: spec.labels.map((l, i): Cell[] => [l, ...spec.series.map((s) => s.values[i]!), change[i]!]),
      numeric: [false, true, true, true],
    };
  }
  if (spec.type === "stacked100") {
    const totals = spec.labels.map((_, i) => rowTotal(spec, i));
    return {
      columns: [
        spec.xLabel ?? "항목",
        ...spec.series.flatMap((s) => [head(s.name, spec.unit), `${s.name} 비중`]),
        head(ROW_TOTAL, spec.unit),
      ],
      rows: spec.labels.map((l, i): Cell[] => {
        const total = totals[i]!;
        const parts = spec.series.flatMap((s): Cell[] => {
          const v = s.values[i]!;
          return [v, v === null || !total ? null : percent(v, total)];
        });
        return [l, ...parts, total];
      }),
      numeric: [false, ...spec.series.flatMap(() => [true, true]), true],
    };
  }
  const c = spec as Exclude<
    InlineChart,
    { type: "pie" | "donut" | "scatter" | "waterfall" | "dumbbell" | "stacked100" }
  >;
  const unitOf = (s: (typeof c.series)[number]) =>
    c.type === "combo" && "axis" in s && s.axis === "right" ? c.unit2 : c.unit;
  return {
    columns: [c.xLabel ?? "항목", ...c.series.map((s) => head(s.name, unitOf(s)))],
    rows: c.labels.map((l, i) => [l, ...c.series.map((s) => s.values[i] ?? null)]),
    numeric: [false, ...c.series.map(() => true)],
  };
}

/** A cell as the table view shows it: numbers in full (Korean separators), a missing value as "—". */
export const cellText = (v: Cell): string =>
  v === null ? "—" : typeof v === "number" ? formatNumber(v) : typeof v === "bigint" ? formatUnits(v) : v;

/** `withUnit` again for callers that only import the renderer. */
export { withUnit };

/**
 * CSV (RFC 4180) with a BOM so spreadsheet apps read UTF-8 (Korean). A text cell starting with `= + - @` or a tab/CR
 * is prefixed with `'` so a spreadsheet does not run it as a formula (CSV injection); numbers — negative ones too —
 * are written as numbers, one the app worked out (`bigint`) digit by digit; an empty cell is empty.
 */
export function csvText(columns: readonly string[], rows: readonly (readonly Cell[])[]): string {
  const cell = (v: Cell) => {
    if (v === null) return "";
    let s = typeof v === "bigint" ? unitsText(v) : String(v);
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `\uFEFF${[columns, ...rows].map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
}
