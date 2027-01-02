import {
  ampleWidth,
  alignedTicks,
  axisLabels,
  fitText,
  formatTotal,
  formatUnits,
  formatNumber,
  formatValue,
  niceTicks,
  textWidth,
  withUnit,
  wrapText,
  type Ticks,
} from "./format.js";
import { exactSum, toUnits, unitsNumber } from "./decimal.js";
import { DIAGRAM_FONT, HEAT_DEEPEST } from "./palette.js";
import {
  CHART_TYPE_NAME,
  type BarLikeChart,
  type ComboChart,
  type DumbbellChart,
  type HeatmapChart,
  type InlineChart,
  type PieChart,
  type ScatterChart,
  type Stacked100Chart,
  type WaterfallChart,
  dumbbellChanges,
  rowTotal,
  runningTotals,
} from "./spec.js";

/**
 * The one layout of an answer chart (#265): a pure function from a validated spec and a width to the shapes of the
 * drawing — the app turns them into React SVG (with hover), the server into an escaped SVG string (public links, PDF),
 * and "SVG 저장" into a file. Colours are named roles (`Paint`), resolved by whoever draws: the app's palette of the
 * current theme, or CSS variables on the server page. Every coordinate is a finite number (a unit test checks).
 *
 * The look follows the chart rules the app keeps to: thin bars (at most 24px) with a 4px rounded data end and a square
 * base, 2px lines with round joins, 8px+ dots with a ring in the panel colour, an area as a 12% wash, hairline grid,
 * a legend only for two series or more, values in text colours (never the series colour), sparing direct labels.
 */

export type Paint = "fg" | "muted" | "grid" | "axis" | "panel" | "hover" | `s${number}` | `on${number}`;

export type VzShape =
  | {
      k: "path";
      d: string;
      fill?: Paint;
      /** Fill opacity (an area's wash). */
      fo?: number;
      stroke?: Paint;
      sw?: number;
    }
  | { k: "line"; x1: number; y1: number; x2: number; y2: number; stroke: Paint; sw: number }
  | { k: "circle"; cx: number; cy: number; r: number; fill: Paint; ring?: number }
  | {
      k: "text";
      x: number;
      y: number;
      t: string;
      size: number;
      fill: Paint;
      anchor: "start" | "middle" | "end";
      weight?: 600;
    };

export type VzTip = { title: string; rows: { name: string; value: string; paint?: Paint }[] };
export type VzArea =
  | { k: "rect"; x: number; y: number; w: number; h: number }
  | { k: "path"; d: string }
  | { k: "circle"; cx: number; cy: number; r: number };
/** A hover target: where it is, what the tooltip says, and what is drawn while it is hovered. */
export type VzHit = {
  area: VzArea;
  tip: VzTip;
  /** A crosshair (lines, areas). */
  guide?: { x1: number; y1: number; x2: number; y2: number };
  /** A soft band behind the hovered category (bars). */
  band?: { x: number; y: number; w: number; h: number };
  /** Where the tooltip points. */
  at: { x: number; y: number };
};

export type ChartLayout = {
  width: number;
  height: number;
  shapes: VzShape[];
  hits: VzHit[];
  /** The drawing's accessible name. */
  label: string;
  /** Each axis' ticks, their labels and where they are drawn (y pixels for left/right/y, x pixels for x). */
  axes: {
    side: "left" | "right" | "x" | "y";
    ticks: number[];
    labels: string[];
    px: number[];
    /** Which labels are drawn (a horizontal axis leaves out any that would touch). Absent: all. */
    show?: boolean[];
  }[];
};

/** The fonts of a drawing (system fonts with Korean glyphs — an SVG file or image cannot use the page's web fonts). */
export const CHART_FONT = DIAGRAM_FONT;

const PAD = 12;
const TICK = 11;
const LEGEND = 12;
const TITLE = 15;

/** One decimal is plenty for a coordinate. */
const n1 = (v: number) => Math.round(v * 10) / 10;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** A vertical bar from `y0` (the baseline, square) to `y1` (the data end, rounded 4px). */
function vbar(x: number, w: number, y0: number, y1: number): string {
  const h = Math.abs(y1 - y0);
  const r = n1(Math.max(0, Math.min(4, w / 2, h)));
  const up = y1 < y0;
  const [X, W, Y0, Y1] = [n1(x), n1(w), n1(y0), n1(y1)];
  return up
    ? `M${X} ${Y0}V${n1(Y1 + r)}A${r} ${r} 0 0 1 ${n1(X + r)} ${Y1}H${n1(X + W - r)}A${r} ${r} 0 0 1 ${n1(X + W)} ${n1(Y1 + r)}V${Y0}Z`
    : `M${X} ${Y0}V${n1(Y1 - r)}A${r} ${r} 0 0 0 ${n1(X + r)} ${Y1}H${n1(X + W - r)}A${r} ${r} 0 0 0 ${n1(X + W)} ${n1(Y1 - r)}V${Y0}Z`;
}
/** A horizontal bar from `x0` (the baseline) to `x1` (the data end, rounded). */
function hbar(y: number, h: number, x0: number, x1: number): string {
  const w = Math.abs(x1 - x0);
  const r = n1(Math.max(0, Math.min(4, h / 2, w)));
  const right = x1 > x0;
  const [Y, H, X0, X1] = [n1(y), n1(h), n1(x0), n1(x1)];
  return right
    ? `M${X0} ${Y}H${n1(X1 - r)}A${r} ${r} 0 0 1 ${X1} ${n1(Y + r)}V${n1(Y + H - r)}A${r} ${r} 0 0 1 ${n1(X1 - r)} ${n1(Y + H)}H${X0}Z`
    : `M${X0} ${Y}H${n1(X1 + r)}A${r} ${r} 0 0 0 ${X1} ${n1(Y + r)}V${n1(Y + H - r)}A${r} ${r} 0 0 0 ${n1(X1 + r)} ${n1(Y + H)}H${X0}Z`;
}

/** `wide`: a name the model wrote, with the room it takes in a wide font (a dumbbell's, #412). */
type LegendItem = { name: string; paint: Paint; mark: "bar" | "line" | "dot"; wide?: boolean };

/** The one series' name (a chart of one series has no legend), or undefined. */
const single = (spec: InlineChart): string | undefined =>
  spec.series.length === 1 ? spec.series[0]!.name.trim() || undefined : undefined;
const valueAxis = (spec: InlineChart) => ("yLabel" in spec ? spec.yLabel?.trim() : undefined);

/**
 * What the drawing shows at its top (#265 reviews 8–12): its title, and for one series (no legend) the series' name —
 * as the title when there is none, else always as a line under it — so a saved or printed chart still says what is
 * measured (`매출` on an axis is the measure, `강남점` what is measured; a title naming two places does not say which
 * one is drawn). Only a name shown exactly so already is not repeated: the title itself, or the value axis' name.
 */
function heading(spec: InlineChart): { title?: string; subtitle?: string } {
  const name = single(spec);
  const title = spec.title?.trim();
  if (title) return name && name !== title ? { title: spec.title!, subtitle: name } : { title: spec.title! };
  return !name || name === valueAxis(spec) ? {} : { title: name };
}

/** Title (up to `most` lines), the one series' name under it, and legend rows at the top; returns where the plot may start. */
function header(
  shapes: VzShape[],
  width: number,
  head: { title?: string; subtitle?: string },
  legend: readonly LegendItem[],
  wide = false,
  most = 2,
): number {
  let y = PAD;
  const { title, subtitle } = head;
  if (title) {
    for (const line of wrapText(title, TITLE, width - 2 * PAD, most, wide)) {
      shapes.push({
        k: "text",
        x: PAD,
        y: n1(y + TITLE),
        t: line,
        size: TITLE,
        fill: "fg",
        anchor: "start",
        weight: 600,
      });
      y += 21;
    }
    y += 4;
  }
  if (subtitle) {
    shapes.push({
      k: "text",
      x: PAD,
      y: n1(y + LEGEND),
      t: fitText(subtitle, LEGEND, width - 2 * PAD, wide),
      size: LEGEND,
      fill: "muted",
      anchor: "start",
    });
    y += 20;
  }
  if (legend.length) {
    let x = PAD;
    const rowH = 18;
    let rowTop = y;
    for (const it of legend) {
      const label = fitText(it.name, LEGEND, width - 2 * PAD - 22, it.wide);
      const w = 18 + textWidth(label, LEGEND, it.wide) + 14;
      if (x > PAD && x + w > width - PAD) {
        x = PAD;
        rowTop += rowH;
      }
      const cy = rowTop + 9;
      if (it.mark === "line") {
        shapes.push({ k: "line", x1: x, y1: cy, x2: x + 14, y2: cy, stroke: it.paint, sw: 2 });
        shapes.push({ k: "circle", cx: x + 7, cy, r: 3, fill: it.paint });
      } else if (it.mark === "dot") shapes.push({ k: "circle", cx: x + 6, cy, r: 4, fill: it.paint });
      else
        shapes.push({
          k: "path",
          d: `M${x} ${cy - 5}h10v10h-10Z`,
          fill: it.paint,
        });
      shapes.push({ k: "text", x: x + 18, y: cy + 4, t: label, size: LEGEND, fill: "fg", anchor: "start" });
      x += w;
    }
    y = rowTop + rowH + 6;
  }
  return y;
}

/** Source and note under the plot, up to `most` lines each; returns the bottom of the drawing. */
function footer(
  shapes: VzShape[],
  width: number,
  y: number,
  spec: InlineChart,
  wide = false,
  most = 3,
): number {
  const lines = [
    ...(spec.source ? wrapText(`출처: ${spec.source}`, TICK, width - 2 * PAD, most, wide) : []),
    ...(spec.note ? wrapText(spec.note, TICK, width - 2 * PAD, most, wide) : []),
  ];
  if (!lines.length) return y + PAD;
  y += 6;
  for (const l of lines) {
    y += 15;
    shapes.push({ k: "text", x: PAD, y: n1(y), t: l, size: TICK, fill: "muted", anchor: "start" });
  }
  return y + PAD;
}

const tickCount = (px: number, per: number) => clamp(Math.round(px / per), 2, 6);

/** Room between two neighbouring labels of a horizontal axis. */
const LABEL_GAP = 6;

/**
 * Ticks along a horizontal axis whose labels never touch (#265 review 4): from `count` intervals down to one, the first
 * whose neighbouring labels (estimated widths) fit their spacing over the plot width `span(labels)` gives; if even one
 * interval is too tight, every label that would touch the one before it is left out (`show`). Labels are never cut.
 */
function spreadTicks(
  make: (count: number) => Ticks,
  count: number,
  unit: string | undefined,
  span: (labels: readonly string[]) => number,
  wide = false,
): { t: Ticks; labels: string[]; show: boolean[] } {
  const need = (a: string, b: string) =>
    (textWidth(a, TICK, wide) + textWidth(b, TICK, wide)) / 2 + LABEL_GAP;
  const fits = (t: Ticks, labels: string[]) => {
    const gap = span(labels) / Math.max(1, t.ticks.length - 1);
    return labels.every((l, i) => i === 0 || gap >= need(l, labels[i - 1]!));
  };
  let last: { t: Ticks; labels: string[] } | null = null;
  for (let c = count; c >= 1; c--) {
    const t = make(c);
    const labels = axisLabels(t, unit);
    last = { t, labels };
    if (fits(t, labels)) return { t, labels, show: labels.map(() => true) };
  }
  const { t, labels } = last!;
  const gap = span(labels) / Math.max(1, t.ticks.length - 1);
  const show: boolean[] = [];
  let prev = -1;
  labels.forEach((l, i) => {
    const ok = prev < 0 || (i - prev) * gap >= need(l, labels[prev]!);
    show.push(ok);
    if (ok) prev = i;
  });
  return { t, labels, show };
}

function categoryLabels(
  labels: readonly string[],
  band: number,
  wide = false,
): { show: boolean; text: string }[] {
  const widest = Math.max(...labels.map((l) => textWidth(l, TICK, wide)));
  const want = Math.min(widest, 84) + 8;
  let k = 1;
  while (k < labels.length && band * k < want) k++;
  return labels.map((l, i) => ({ show: i % k === 0, text: fitText(l, TICK, band * k - 6, wide) }));
}

/** `(억 원)` after an axis label, or `단위: 억 원` alone. */
const axisCaption = (label: string | undefined, unit: string | undefined) =>
  label ? (unit ? `${label} (${unit})` : label) : unit ? `단위: ${unit}` : "";

/** Whether `own` px, the room a caption always had, cut its unit — the one place a drawing says it (#575). */
const cutsUnit = (label: string | undefined, unit: string | undefined, own: number) =>
  !!unit && textWidth(axisCaption(label, unit), TICK) > own;

/**
 * A wide font's width of a caption drawn anew: a few letters `textWidth` takes for narrow are as wide as a digit there.
 * Not `ampleWidth`: by it a unit of 20 letters and one of the name (256.5px in Hangul) have no room in 256px.
 */
const captionWidth = (s: string) => textWidth(s.replace(/[;'|![\]]/g, "0").replaceAll(" ", "i"), TICK, true);

/**
 * `axisCaption` in `max` px of a line of its own, only its name cut. A unit of 20 letters and a letter of the name have
 * room in the narrowest drawing (253 of 256px), so the unit is always whole.
 */
function wholeUnit(label: string | undefined, unit: string | undefined, max: number): string {
  let t = axisCaption(label, unit);
  const name = [...(label ?? "")];
  while (name.length > 1 && captionWidth(t) > max) {
    name.pop();
    t = axisCaption(`${name.join("")}…`, unit);
  }
  return t;
}

/** The caption in the line under a value axis, centred on the plot; one drawn anew is moved into the drawing. */
function captionUnder(
  label: string | undefined,
  unit: string | undefined,
  mid: number,
  y: number,
  own: number,
  width: number,
): VzShape {
  const anew = cutsUnit(label, unit, own);
  const t = anew ? wholeUnit(label, unit, width - 2 * PAD) : fitText(axisCaption(label, unit), TICK, own);
  const half = captionWidth(t) / 2;
  const x = anew ? clamp(mid, PAD + half, width - PAD - half) : mid;
  return { k: "text", x: n1(x), y: n1(y), t, size: TICK, fill: "muted", anchor: "middle" };
}

type Cat = {
  name: string;
  values: readonly (number | null)[];
  mark: "bar" | "line" | "area";
  axis: "left" | "right";
  i: number;
};

/** Bar, stacked bar, line, area and the bar + line combo: categories along x, values up. */
function cartesian(spec: BarLikeChart | ComboChart, width: number): ChartLayout {
  const shapes: VzShape[] = [];
  const hits: VzHit[] = [];
  const stacked = spec.type === "stacked";
  const combo = spec.type === "combo";
  const series: Cat[] = spec.series.map((s, i) => ({
    name: s.name,
    values: s.values,
    i,
    mark: "mark" in s ? s.mark : spec.type === "line" ? "line" : spec.type === "area" ? "area" : "bar",
    axis: "axis" in s && s.axis === "right" ? "right" : "left",
  }));
  const labels = spec.labels;
  const n = labels.length;
  // A combo of one axis (#765) has the left one alone.
  const second = combo && series.some((s) => s.axis === "right");
  const unitOf = (s: Cat) => (s.axis === "right" && combo ? (spec as ComboChart).unit2 : spec.unit);

  const legend: LegendItem[] =
    series.length > 1
      ? series.map((s) => ({
          name: second ? `${s.name} · ${s.axis === "right" ? "오른쪽" : "왼쪽"} 축` : s.name,
          paint: `s${s.i}`,
          mark: s.mark === "line" ? "line" : "bar",
        }))
      : [];
  const top = header(shapes, width, heading(spec), legend);

  // Domains: a stack's positive and negative sums apart (R9); bars and areas grow from 0.
  const domain = (axis: "left" | "right") => {
    const own = series.filter((s) => s.axis === axis);
    const vs: number[] = [];
    // A stack's ends stay exact units until the ticks are chosen (#265 review 10: `20000000 + 40000000 + 1e-9` as a
    // number loses its last digit, and the top tick fell short of the total).
    const us: bigint[] = [];
    if (stacked)
      // The stacks' ends added up exactly (#265 review 9: `0.1 + 0.2` reaches the same 0.3 as `0.15 + 0.15`).
      for (let i = 0; i < n; i++) {
        const at = own.map((s) => s.values[i] ?? null);
        us.push(
          exactSum(at.filter((v) => v !== null && v >= 0)) ?? 0n,
          exactSum(at.filter((v) => v !== null && v < 0)) ?? 0n,
        );
      }
    else for (const s of own) for (const v of s.values) if (v !== null) vs.push(v);
    const zero = own.some((s) => s.mark !== "line");
    if (us.length) {
      const lo = us.reduce((p, q) => (q < p ? q : p));
      const hi = us.reduce((p, q) => (q > p ? q : p));
      return { min: unitsNumber(lo), max: unitsNumber(hi), lo, hi, zero, any: own.length > 0 };
    }
    return {
      min: Math.min(...vs),
      max: Math.max(...vs),
      lo: undefined,
      hi: undefined,
      zero,
      any: own.length > 0,
    };
  };
  const dl = domain("left");
  const dr = second ? domain("right") : null;
  const plotH = clamp(Math.round(width * 0.42), 170, 300);
  // Value labels on bar caps (one bar series, ≤ 12 bars): a negative bar's label goes under its end — the axis reaches
  // a little lower so it never sits on the category labels (#265 review).
  const capLabels = !combo && !stacked && series.filter((s) => s.mark === "bar").length === 1 && n <= 12;
  const roomBelow = capLabels && dl.min < 0 ? (dl.max - dl.min) * 0.12 : 0;
  const tl: Ticks = niceTicks(dl.lo ?? dl.min - roomBelow, dl.hi ?? dl.max, tickCount(plotH, 55), dl.zero);
  const tr: Ticks | null = dr
    ? alignedTicks(dr.lo ?? dr.min, dr.hi ?? dr.max, tl.ticks.length - 1, dr.zero)
    : null;
  const ll = axisLabels(tl, spec.unit);
  const rl = tr ? axisLabels(tr, (spec as ComboChart).unit2) : [];
  const leftW = Math.max(...ll.map((t) => textWidth(t, TICK))) + 8;
  const rightW = tr ? Math.max(...rl.map((t) => textWidth(t, TICK))) + 8 : 0;

  // Direct labels: the end value of each line (≤ 4 lines, not on a combo — its axes already carry them), the value on
  // each bar's cap (one bar series, ≤ 12 bars, where it fits).
  const lines = series.filter((s) => s.mark !== "bar");
  const bars = stacked ? [] : series.filter((s) => s.mark === "bar");
  const lastOf = (s: Cat) => {
    for (let i = n - 1; i >= 0; i--) if (s.values[i] !== null && s.values[i] !== undefined) return i;
    return -1;
  };
  const endLabels = !combo && lines.length > 0 && lines.length <= 4;
  // Direct labels show the value as written (#265 review: never the axis' shortened form).
  const endW = endLabels
    ? Math.max(...lines.map((s) => textWidth(formatNumber(s.values[lastOf(s)]!), TICK))) + 10
    : 0;
  const plotL = PAD + leftW;
  const plotR = width - PAD - Math.max(rightW, endW, 4);
  const plotW = Math.max(40, plotR - plotL);
  const band = plotW / n;

  const capL = axisCaption(spec.yLabel, spec.unit);
  const { y2Label, unit2 } = combo ? (spec as ComboChart) : {};
  const capR = axisCaption(y2Label, unit2);
  // Two captions share the line; where that cut a unit, each has a line of its own (#575).
  const full = width - 2 * PAD;
  const ownL = full / (capR ? 2 : 1) - 8;
  const ownR = full / 2 - 8;
  const anew = cutsUnit(spec.yLabel, spec.unit, ownL) || cutsUnit(y2Label, unit2, ownR);
  const apart = anew && !!capL && !!capR;
  const capH = capL || capR ? (apart ? 34 : 18) : 4;
  if (capL)
    shapes.push({
      k: "text",
      x: PAD,
      y: top + 11,
      t: anew ? wholeUnit(spec.yLabel, spec.unit, full) : fitText(capL, TICK, ownL),
      size: TICK,
      fill: "muted",
      anchor: "start",
    });
  if (capR)
    shapes.push({
      k: "text",
      x: width - PAD,
      y: top + (apart ? 27 : 11),
      t: anew ? wholeUnit(y2Label, unit2, full) : fitText(capR, TICK, ownR),
      size: TICK,
      fill: "muted",
      anchor: "end",
    });
  const plotTop = top + capH + (capLabels ? 14 : 6);
  const plotBottom = plotTop + plotH;
  const yOf = (t: Ticks) => (v: number) => plotBottom - ((v - t.lo) / (t.hi - t.lo)) * plotH;
  const yl = yOf(tl);
  const yr = tr ? yOf(tr) : yl;
  const yFor = (s: Cat) => (s.axis === "right" ? yr : yl);
  const cx = (i: number) => plotL + band * (i + 0.5);

  // Grid and ticks: hairlines at the left axis' ticks (the right axis shares them), the zero line or base stronger.
  tl.ticks.forEach((t, k) => {
    const y = n1(yl(t));
    const base = t === 0 || (k === 0 && tl.lo >= 0);
    shapes.push({
      k: "line",
      x1: plotL,
      y1: y,
      x2: n1(plotL + plotW),
      y2: y,
      stroke: base ? "axis" : "grid",
      sw: 1,
    });
    shapes.push({
      k: "text",
      x: n1(plotL - 6),
      y: n1(y + 4),
      t: ll[k]!,
      size: TICK,
      fill: "muted",
      anchor: "end",
    });
    if (tr) {
      shapes.push({
        k: "text",
        x: n1(plotL + plotW + 6),
        y: n1(y + 4),
        t: rl[k]!,
        size: TICK,
        fill: "muted",
        anchor: "start",
      });
    }
  });
  categoryLabels(labels, band).forEach((l, i) => {
    // Never past the drawing's edges (a label wider than its band is centred on it).
    const room = 2 * Math.min(cx(i) - 2, width - cx(i) - 2);
    if (l.show)
      shapes.push({
        k: "text",
        x: n1(cx(i)),
        y: n1(plotBottom + 16),
        t: fitText(l.text, TICK, room),
        size: TICK,
        fill: "muted",
        anchor: "middle",
      });
  });
  let bottom = plotBottom + 22;
  if (spec.xLabel) {
    shapes.push({
      k: "text",
      x: n1(plotL + plotW / 2),
      y: n1(bottom + 10),
      t: fitText(spec.xLabel, TICK, plotW),
      size: TICK,
      fill: "muted",
      anchor: "middle",
    });
    bottom += 16;
  }

  // Bars: grouped side by side (2px apart), or one stack per category (2px gaps between segments).
  const m = stacked ? 1 : bars.length;
  // The gaps shrink with the room (#265 review: 30 categories × 6 series at 360px left no room for fixed 2px gaps —
  // a negative bar width); a bar is never narrower than nothing.
  const avail = band * 0.72;
  const gap = m > 1 ? Math.min(2, (avail / m) * 0.2) : 0;
  const barW = m ? Math.min(24, Math.max(0, (avail - (m - 1) * gap) / m)) : 0;
  const groupW = m ? barW * m + (m - 1) * gap : 0;
  if (stacked) {
    for (let i = 0; i < n; i++) {
      const x = cx(i) - barW / 2;
      for (const dir of [1, -1]) {
        const own = series.filter((s) => {
          const v = s.values[i];
          return v !== null && v !== undefined && v !== 0 && Math.sign(v) === dir;
        });
        let base = 0n;
        own.forEach((s, k) => {
          const v = s.values[i]!;
          const y0 = yl(unitsNumber(base));
          base += toUnits(v);
          const y1 = yl(unitsNumber(base));
          const last = k === own.length - 1;
          // The gap: each segment after the first starts 2px further out.
          const start = k > 0 && Math.abs(y1 - y0) > 3 ? y0 - dir * 2 : y0;
          shapes.push({
            k: "path",
            d: last ? vbar(x, barW, start, y1) : `M${n1(x)} ${n1(start)}H${n1(x + barW)}V${n1(y1)}H${n1(x)}Z`,
            fill: `s${s.i}`,
          });
        });
      }
    }
  } else
    bars.forEach((s, k) => {
      s.values.forEach((v, i) => {
        if (v === null || v === 0) return;
        const x = cx(i) - groupW / 2 + k * (barW + gap);
        const y = yFor(s);
        const t = s.axis === "right" ? tr! : tl;
        shapes.push({ k: "path", d: vbar(x, barW, y(clamp(0, t.lo, t.hi)), y(v)), fill: `s${s.i}` });
        // Where it fits across the bar's slot and above the category labels.
        if (capLabels) {
          const t = formatNumber(v);
          if (textWidth(t, TICK) <= band - 2 && (v >= 0 || y(v) + 15 <= plotBottom))
            shapes.push({
              k: "text",
              x: n1(x + barW / 2),
              y: n1(v >= 0 ? y(v) - 5 : y(v) + 13),
              t,
              size: TICK,
              fill: "muted",
              anchor: "middle",
            });
        }
      });
    });

  // Lines and areas: broken at a missing value; an area is a wash down to its base.
  const segments = (s: Cat) => {
    const out: { i: number; v: number }[][] = [];
    let cur: { i: number; v: number }[] = [];
    s.values.forEach((v, i) => {
      if (v === null) {
        if (cur.length) out.push(cur);
        cur = [];
      } else cur.push({ i, v });
    });
    if (cur.length) out.push(cur);
    return out;
  };
  for (const s of lines.filter((l) => l.mark === "area")) {
    const y = yFor(s);
    const t = s.axis === "right" ? tr! : tl;
    const base = y(clamp(0, t.lo, t.hi));
    for (const seg of segments(s)) {
      if (seg.length < 2) continue;
      const d =
        `M${n1(cx(seg[0]!.i))} ${n1(base)}` +
        seg.map((p) => `L${n1(cx(p.i))} ${n1(y(p.v))}`).join("") +
        `L${n1(cx(seg.at(-1)!.i))} ${n1(base)}Z`;
      shapes.push({ k: "path", d, fill: `s${s.i}`, fo: 0.12 });
    }
  }
  for (const s of lines) {
    const y = yFor(s);
    const segs = segments(s);
    for (const seg of segs)
      if (seg.length > 1)
        shapes.push({
          k: "path",
          d: seg.map((p, k) => `${k ? "L" : "M"}${n1(cx(p.i))} ${n1(y(p.v))}`).join(""),
          stroke: `s${s.i}`,
          sw: 2,
        });
    const dots = n <= 16;
    for (const seg of segs)
      for (const p of seg)
        if (dots || seg.length === 1 || p.i === lastOf(s))
          shapes.push({ k: "circle", cx: n1(cx(p.i)), cy: n1(y(p.v)), r: 4, fill: `s${s.i}`, ring: 2 });
  }
  if (endLabels) {
    const placed: number[] = [];
    lines
      .map((s) => ({ s, i: lastOf(s) }))
      .map(({ s, i }) => ({ s, i, y: yFor(s)(s.values[i]!) }))
      .sort((a, b) => a.y - b.y)
      .forEach(({ s, i, y }) => {
        if (placed.some((p) => Math.abs(p - y) < 13)) return;
        placed.push(y);
        shapes.push({
          k: "text",
          x: n1(cx(i) + 8),
          y: n1(y + 4),
          t: formatNumber(s.values[i]!),
          size: TICK,
          fill: "fg",
          anchor: "start",
        });
      });
  }

  for (let i = 0; i < n; i++) {
    const rows: VzTip["rows"] = series.map((s) => ({
      name: s.name,
      value: formatValue(s.values[i], unitOf(s)),
      paint: `s${s.i}`,
    }));
    if (stacked && series.length > 1) {
      // A computed value (rule 2: no float noise); nothing to add up is no total.
      const sum = exactSum(series.map((s) => s.values[i]));
      rows.push({ name: "합계", value: sum === null ? "값 없음" : withUnit(formatUnits(sum), spec.unit) });
    }
    const ys = series.flatMap((s) => (s.values[i] === null ? [] : [yFor(s)(s.values[i]!)]));
    hits.push({
      area: { k: "rect", x: n1(plotL + band * i), y: n1(plotTop), w: n1(band), h: n1(plotH) },
      tip: { title: labels[i]!, rows },
      ...(lines.length
        ? { guide: { x1: n1(cx(i)), y1: n1(plotTop), x2: n1(cx(i)), y2: n1(plotBottom) } }
        : {}),
      ...(m && !lines.length
        ? { band: { x: n1(cx(i) - groupW / 2 - 4), y: n1(plotTop), w: n1(groupW + 8), h: n1(plotH) } }
        : {}),
      at: { x: n1(cx(i)), y: n1(ys.length ? Math.min(...ys) : plotTop) },
    });
  }
  const height = footer(shapes, width, bottom, spec);
  return {
    width,
    height: Math.ceil(height),
    shapes,
    hits,
    label: chartLabel(spec, `항목 ${n}개, 계열 ${series.length}개`),
    axes: [
      { side: "left", ticks: tl.ticks, labels: ll, px: tl.ticks.map((t) => n1(yl(t))) },
      ...(tr
        ? [{ side: "right" as const, ticks: tr.ticks, labels: rl, px: tr.ticks.map((t) => n1(yr(t))) }]
        : []),
    ],
  };
}

/** Horizontal bars: categories down the left, values to the right. */
function horizontal(spec: BarLikeChart, width: number): ChartLayout {
  const shapes: VzShape[] = [];
  const hits: VzHit[] = [];
  const series = spec.series;
  const m = series.length;
  const n = spec.labels.length;
  const top = header(
    shapes,
    width,
    heading(spec),
    m > 1 ? series.map((s, i) => ({ name: s.name, paint: `s${i}`, mark: "bar" })) : [],
  );
  const vs = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const rowH = Math.max(28, m * 14 + 12);
  const barT = Math.min(16, (rowH - 10 - (m - 1) * 2) / m);
  const nameW = Math.min(width * 0.34, Math.max(...spec.labels.map((l) => textWidth(l, TICK))));
  const labelW = nameW + 10;
  const ends = m === 1 && n <= 30;
  const endW = ends ? Math.max(...vs.map((v) => textWidth(formatNumber(v), TICK))) + 8 : 0;
  // A negative bar's value label goes left of its end: room for it before the category labels (#265 review).
  const lo0 = Math.min(...vs);
  const roomLeft = ends && lo0 < 0 ? (Math.max(...vs, 0) - Math.min(lo0, 0)) * 0.15 : 0;
  // The plot starts after the category labels — and far enough in for half the first tick label (#265 review 5: a
  // long negative first tick lost its sign at the drawing's edge).
  const leftOf = (labels: readonly string[]) => Math.max(PAD + labelW, textWidth(labels[0]!, TICK) / 2 + 2);
  const {
    t: t0,
    labels: tl0,
    show: show0,
  } = spreadTicks(
    (count) => niceTicks(lo0 - roomLeft, Math.max(...vs), count, true),
    tickCount(width - labelW, 90),
    spec.unit,
    (labels) => width - PAD - Math.max(endW, textWidth(labels.at(-1)!, TICK) / 2) - leftOf(labels),
  );
  const plotL = leftOf(tl0);
  const plotR = width - PAD - Math.max(endW, textWidth(tl0.at(-1)!, TICK) / 2);
  const plotW = Math.max(40, plotR - plotL);
  // Above the category labels: what they are (`xLabel` — the categories, no unit); under the value ticks: the values'
  // name and unit (`yLabel`, `unit` — #265 review 6: the unit was put on the category name).
  const cap = spec.xLabel ?? "";
  if (cap)
    shapes.push({
      k: "text",
      x: PAD,
      y: top + 11,
      t: fitText(cap, TICK, width - 2 * PAD),
      size: TICK,
      fill: "muted",
      anchor: "start",
    });
  const plotTop = top + (cap ? 20 : 4);
  const plotH = rowH * n;
  const plotBottom = plotTop + plotH;
  // `+ 10 - 10` may round to a hair less than the longest name ("10월" became "10…", #575): one that surely has room
  // between the drawing's edge and the plot is written whole, any other as it always was.
  const nameText = (l: string) =>
    textWidth(l, TICK) <= nameW && ampleWidth(l, TICK) <= n1(plotL - 8) ? l : fitText(l, TICK, labelW - 10);
  const x = (v: number) => plotL + ((v - t0.lo) / (t0.hi - t0.lo)) * plotW;
  t0.ticks.forEach((t, k) => {
    const X = n1(x(t));
    shapes.push({
      k: "line",
      x1: X,
      y1: n1(plotTop),
      x2: X,
      y2: n1(plotBottom),
      stroke: t === 0 || (k === 0 && t0.lo >= 0) ? "axis" : "grid",
      sw: 1,
    });
    if (show0[k])
      shapes.push({
        k: "text",
        x: X,
        y: n1(plotBottom + 15),
        t: tl0[k]!,
        size: TICK,
        fill: "muted",
        anchor: "middle",
      });
  });
  const zero = x(clamp(0, t0.lo, t0.hi));
  spec.labels.forEach((l, i) => {
    const y0 = plotTop + rowH * i;
    const groupH = barT * m + (m - 1) * 2;
    shapes.push({
      k: "text",
      x: n1(plotL - 8),
      y: n1(y0 + rowH / 2 + 4),
      t: nameText(l),
      size: TICK,
      fill: "fg",
      anchor: "end",
    });
    series.forEach((s, k) => {
      const v = s.values[i];
      if (v === null || v === undefined || v === 0) return;
      const y = y0 + (rowH - groupH) / 2 + k * (barT + 2);
      shapes.push({ k: "path", d: hbar(y, barT, zero, x(v)), fill: `s${k}` });
      if (ends && (v >= 0 || x(v) - 5 - textWidth(formatNumber(v), TICK) >= plotL + 2))
        shapes.push({
          k: "text",
          x: n1(v >= 0 ? x(v) + 5 : x(v) - 5),
          y: n1(y + barT / 2 + 4),
          t: formatNumber(v),
          size: TICK,
          fill: "muted",
          anchor: v >= 0 ? "start" : "end",
        });
    });
    hits.push({
      area: { k: "rect", x: n1(plotL), y: n1(y0), w: n1(plotW), h: n1(rowH) },
      tip: {
        title: l,
        rows: series.map((s, k) => ({
          name: s.name,
          value: formatValue(s.values[i], spec.unit),
          paint: `s${k}`,
        })),
      },
      band: { x: n1(plotL), y: n1(y0 + 2), w: n1(plotW), h: n1(rowH - 4) },
      at: { x: n1(plotL + plotW / 2), y: n1(y0) },
    });
  });
  let bottom = plotBottom + 22;
  if (spec.yLabel || spec.unit) {
    const own = Math.min(plotW, 2 * Math.min(plotL + plotW / 2, width - plotL - plotW / 2) - 4);
    shapes.push(captionUnder(spec.yLabel, spec.unit, plotL + plotW / 2, bottom + 10, own, width));
    bottom += 16;
  }
  const height = footer(shapes, width, bottom, spec);
  return {
    width,
    height: Math.ceil(height),
    shapes,
    hits,
    label: chartLabel(spec, `항목 ${n}개, 계열 ${m}개`),
    axes: [{ side: "x", ticks: t0.ticks, labels: tl0, px: t0.ticks.map((t) => n1(x(t))), show: show0 }],
  };
}

const HIT = 9;

/**
 * The hover target of point `i` (at `x, y`) among `pts`: the 9px disc around it (a 32-gon) clipped to the points
 * nearer it than any other (Sutherland–Hodgman against each perpendicular bisector to a neighbour within 18px). A point
 * on the very spot of another keeps the disc only if it comes later (the one drawn on top).
 */
function nearestTarget(pts: readonly (readonly [number, number])[], i: number, x: number, y: number): VzArea {
  let poly: [number, number][] = Array.from({ length: 32 }, (_, k) => {
    const a = (k / 32) * Math.PI * 2;
    return [x + HIT * Math.cos(a), y + HIT * Math.sin(a)];
  });
  pts.forEach(([u, v], j) => {
    if (j === i || !poly.length) return;
    const d = Math.hypot(u - x, v - y);
    if (d >= HIT * 2) return;
    if (d < 1e-9) {
      if (j > i) poly = []; // the same spot: the later point (drawn on top) has it
      return;
    }
    // Keep p with (p − mid) · (q − self) ≤ 0: the side of the bisector nearer this point.
    const [mx, my] = [(x + u) / 2, (y + v) / 2];
    const side = (p: [number, number]) => (p[0] - mx) * (u - x) + (p[1] - my) * (v - y);
    const out: [number, number][] = [];
    poly.forEach((p, k) => {
      const q = poly[(k + 1) % poly.length]!;
      const [sp, sq] = [side(p), side(q)];
      if (sp <= 0) out.push(p);
      if (sp < 0 !== sq < 0 && sp !== sq) {
        const t = sp / (sp - sq);
        out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
      }
    });
    poly = out;
  });
  if (poly.length < 3) return { k: "circle", cx: n1(x), cy: n1(y), r: 0 };
  return { k: "path", d: `${poly.map(([a, b], k) => `${k ? "L" : "M"}${n1(a)} ${n1(b)}`).join("")}Z` };
}

function scatter(spec: ScatterChart, width: number): ChartLayout {
  const shapes: VzShape[] = [];
  const hits: VzHit[] = [];
  const many = spec.series.length > 1;
  const top = header(
    shapes,
    width,
    heading(spec),
    many ? spec.series.map((s, i) => ({ name: s.name, paint: `s${i}`, mark: "dot" })) : [],
  );
  const pts = spec.series.flatMap((s, si) => s.points.map((p) => ({ ...p, si })));
  const plotH = clamp(Math.round(width * 0.5), 190, 320);
  // A step of room beyond a point that sits on an end tick, so none sits on the plot's edge.
  const ys = pts.map((p) => p.y);
  const xs = pts.map((p) => p.x);
  const ty = niceTicks(Math.min(...ys), Math.max(...ys), tickCount(plotH, 55), false, true);
  const fy = axisLabels(ty, spec.unit);
  const leftW = Math.max(...fy.map((t) => textWidth(t, TICK))) + 8;
  // The x ticks for the width at hand; then the margins make room for half of the first and last label (centred on
  // their ticks — #265 review: a long last label was cut at 360px).
  const {
    t: tx,
    labels: fx,
    show: showX,
  } = spreadTicks(
    (count) => niceTicks(Math.min(...xs), Math.max(...xs), count, false, true),
    tickCount(width - 2 * PAD - leftW, 90),
    spec.xUnit,
    (labels) =>
      width -
      Math.max(PAD + 10, textWidth(labels.at(-1)!, TICK) / 2 + 2) -
      Math.max(PAD + leftW, textWidth(labels[0]!, TICK) / 2 + 2),
  );
  const plotL = Math.max(PAD + leftW, textWidth(fx[0]!, TICK) / 2 + 2);
  const plotR = width - Math.max(PAD + 10, textWidth(fx.at(-1)!, TICK) / 2 + 2);
  const plotW = Math.max(40, plotR - plotL);
  const cap = axisCaption(spec.yLabel, spec.unit);
  if (cap)
    shapes.push({
      k: "text",
      x: PAD,
      y: top + 11,
      t: cutsUnit(spec.yLabel, spec.unit, width - 2 * PAD)
        ? wholeUnit(spec.yLabel, spec.unit, width - 2 * PAD)
        : fitText(cap, TICK, width - 2 * PAD),
      size: TICK,
      fill: "muted",
      anchor: "start",
    });
  const plotTop = top + (cap ? 22 : 8);
  const plotBottom = plotTop + plotH;
  const X = (v: number) => plotL + ((v - tx.lo) / (tx.hi - tx.lo)) * plotW;
  const Y = (v: number) => plotBottom - ((v - ty.lo) / (ty.hi - ty.lo)) * plotH;
  ty.ticks.forEach((t, k) => {
    const y = n1(Y(t));
    shapes.push({
      k: "line",
      x1: n1(plotL),
      y1: y,
      x2: n1(plotL + plotW),
      y2: y,
      stroke: k === 0 || t === 0 ? "axis" : "grid",
      sw: 1,
    });
    shapes.push({
      k: "text",
      x: n1(plotL - 6),
      y: n1(y + 4),
      t: fy[k]!,
      size: TICK,
      fill: "muted",
      anchor: "end",
    });
  });
  tx.ticks.forEach((t, k) => {
    const x = n1(X(t));
    if (k > 0)
      shapes.push({
        k: "line",
        x1: x,
        y1: n1(plotTop),
        x2: x,
        y2: n1(plotBottom),
        stroke: t === 0 ? "axis" : "grid",
        sw: 1,
      });
    if (showX[k])
      shapes.push({
        k: "text",
        x,
        y: n1(plotBottom + 16),
        t: fx[k]!,
        size: TICK,
        fill: "muted",
        anchor: "middle",
      });
  });
  let bottom = plotBottom + 22;
  if (spec.xLabel || spec.xUnit) {
    shapes.push(captionUnder(spec.xLabel, spec.xUnit, plotL + plotW / 2, bottom + 10, plotW, width));
    bottom += 16;
  }
  for (const p of pts)
    shapes.push({ k: "circle", cx: n1(X(p.x)), cy: n1(Y(p.y)), r: 4.5, fill: `s${p.si}`, ring: 2 });
  // Point labels: only for a handful, and never on top of each other.
  const labelled = pts.filter((p) => p.label);
  if (labelled.length && labelled.length <= 15) {
    const boxes: { x: number; y: number; w: number }[] = [];
    for (const p of labelled) {
      const t = fitText(p.label!, TICK, 120);
      const w = textWidth(t, TICK);
      let x = X(p.x) + 8;
      let anchor: "start" | "end" = "start";
      if (x + w > width - PAD) {
        x = X(p.x) - 8;
        anchor = "end";
      }
      const y = Y(p.y) + 4;
      const x0 = anchor === "start" ? x : x - w;
      if (boxes.some((b) => Math.abs(b.y - y) < 13 && x0 < b.x + b.w && x0 + w > b.x)) continue;
      boxes.push({ x: x0, y, w });
      shapes.push({ k: "text", x: n1(x), y: n1(y), t, size: TICK, fill: "fg", anchor });
    }
  }
  // Hover targets: within 9px of each point, the point nearest the pointer (#265 reviews 6–7) — a 9px disc cut by the
  // half-planes toward every close neighbour (its Voronoi cell), so overlapping targets never cover another point's
  // visible disc and no visible part of a point is left without its own target. The app and the server's `<title>`s
  // use the same shapes.
  const at = pts.map((p) => [X(p.x), Y(p.y)] as const);
  const targets = at.map(([x, y], i) => nearestTarget(at, i, x, y));
  for (const [i, p] of pts.entries()) {
    const s = spec.series[p.si]!;
    hits.push({
      area: targets[i]!,
      tip: {
        title: p.label ?? s.name,
        rows: [
          ...(many || p.label ? [{ name: "계열", value: s.name, paint: `s${p.si}` as Paint }] : []),
          { name: spec.xLabel ?? "x", value: withUnit(formatNumber(p.x), spec.xUnit) },
          { name: spec.yLabel ?? "y", value: withUnit(formatNumber(p.y), spec.unit) },
        ],
      },
      at: { x: n1(X(p.x)), y: n1(Y(p.y)) },
    });
  }
  const height = footer(shapes, width, bottom, spec);
  return {
    width,
    height: Math.ceil(height),
    shapes,
    hits,
    label: chartLabel(spec, `점 ${pts.length}개`),
    axes: [
      { side: "x", ticks: tx.ticks, labels: fx, px: tx.ticks.map((t) => n1(X(t))), show: showX },
      { side: "y", ticks: ty.ticks, labels: fy, px: ty.ticks.map((t) => n1(Y(t))) },
    ],
  };
}

/** `42.1%` of a share. */
/**
 * A share to 0.1%, computed in exact decimal units and rounded half up (#265 review 5: `[0.15, 0.65]` and `[15, 65]`
 * are both 18.8%). `total` is the exact sum (`exactSum`).
 */
export function percent(v: number, total: bigint): string {
  if (total <= 0n) return "0%";
  const tenths = (toUnits(v) * 2000n + total) / (2n * total);
  const t = tenths.toString();
  const whole = t.length > 1 ? t.slice(0, -1) : "0";
  const frac = t.slice(-1);
  return `${whole}${frac === "0" ? "" : `.${frac}`}%`;
}

function arc(cx: number, cy: number, r: number, a: number): [number, number] {
  return [n1(cx + r * Math.cos(a)), n1(cy + r * Math.sin(a))];
}

/**
 * One slice from angle `a0` to `a1` (clockwise from the top), a ring when `inner` > 0. A slice the rounding of its
 * end points would close up (all but a sliver of the circle — #265 review 5: `[20000, 1]` drew nothing) is drawn as the
 * whole circle; any other slice over a half turn goes through its middle, so no arc ever ends where it started.
 */
function slice(cx: number, cy: number, r: number, inner: number, a0: number, a1: number): string {
  const [x0, y0] = arc(cx, cy, r, a0);
  const [x1, y1] = arc(cx, cy, r, a1);
  const closes = x0 === x1 && y0 === y1;
  if (a1 - a0 >= Math.PI * 2 - 1e-6 || (closes && a1 - a0 > Math.PI)) {
    const outer = `M${n1(cx)} ${n1(cy - r)}A${n1(r)} ${n1(r)} 0 1 1 ${n1(cx)} ${n1(cy + r)}A${n1(r)} ${n1(r)} 0 1 1 ${n1(cx)} ${n1(cy - r)}Z`;
    return inner > 0
      ? `${outer}M${n1(cx)} ${n1(cy - inner)}A${n1(inner)} ${n1(inner)} 0 1 0 ${n1(cx)} ${n1(cy + inner)}A${n1(inner)} ${n1(inner)} 0 1 0 ${n1(cx)} ${n1(cy - inner)}Z`
      : outer;
  }
  // Two arcs, each at most a half turn: through the middle of the slice.
  const mid = (a0 + a1) / 2;
  const [xm, ym] = arc(cx, cy, r, mid);
  const R = n1(r);
  const outerArcs = `A${R} ${R} 0 0 1 ${xm} ${ym}A${R} ${R} 0 0 1 ${x1} ${y1}`;
  if (inner <= 0) return `M${n1(cx)} ${n1(cy)}L${x0} ${y0}${outerArcs}Z`;
  const I = n1(inner);
  const [i1, j1] = arc(cx, cy, inner, a1);
  const [im, jm] = arc(cx, cy, inner, mid);
  const [i0, j0] = arc(cx, cy, inner, a0);
  return `M${x0} ${y0}${outerArcs}L${i1} ${j1}A${I} ${I} 0 0 0 ${im} ${jm}A${I} ${I} 0 0 0 ${i0} ${j0}Z`;
}

function pie(spec: PieChart, width: number): ChartLayout {
  const shapes: VzShape[] = [];
  const hits: VzHit[] = [];
  const top = header(shapes, width, heading(spec), []);
  const s = spec.series[0]!;
  // A missing value is no slice and no share ("값 없음"); a real 0 is a share of 0% (#265 review).
  const vals = s.values;
  const total = vals.reduce<number>((a, v) => a + (v ?? 0), 0);
  const exactTotal = exactSum(vals) ?? 0n;
  const wide = width >= 440;
  const R = wide ? Math.min(110, (width - 2 * PAD) * 0.22) : Math.min(100, (width - 2 * PAD) / 2 - 12);
  const inner = spec.type === "donut" ? R * 0.6 : 0;
  const cx = wide ? PAD + R + 8 : width / 2;
  const cy = top + R + 6;
  let a = -Math.PI / 2;
  vals.forEach((v, i) => {
    if (v === null || v <= 0) return;
    const a1 = a + (v / total) * Math.PI * 2;
    const d = slice(cx, cy, R, inner, a, a1);
    shapes.push({ k: "path", d, fill: `s${i}`, stroke: "panel", sw: 2 });
    const mid = (a + a1) / 2;
    const pct = percent(v, exactTotal);
    const rl = inner ? (R + inner) / 2 : R * 0.64;
    if (a1 - a >= 0.42 && textWidth(pct, TICK) < (inner ? R - inner : R * 0.7) + 8) {
      const [lx, ly] = arc(cx, cy, rl, mid);
      shapes.push({
        k: "text",
        x: lx,
        y: n1(ly + 4),
        t: pct,
        size: TICK,
        fill: `on${i}`,
        anchor: "middle",
        weight: 600,
      });
    }
    const [ax, ay] = arc(cx, cy, R * 0.8, mid);
    hits.push({
      area: { k: "path", d },
      tip: {
        title: spec.labels[i]!,
        rows: [{ name: s.name, value: `${formatValue(v, spec.unit)} · ${pct}`, paint: `s${i}` }],
      },
      at: { x: ax, y: ay },
    });
    a = a1;
  });
  // The total, exact and whole (#265 review 4): in the hole at 16px, or smaller where that fits; else under the chart.
  const totalText = withUnit(formatTotal(exactTotal, spec.unit), spec.unit);
  const totalSize = inner ? [16, 13, 11].find((z) => textWidth(totalText, z) <= inner * 1.7) : undefined;
  if (inner) {
    shapes.push({
      k: "text",
      x: n1(cx),
      y: n1(cy - 6),
      t: "합계",
      size: TICK,
      fill: "muted",
      anchor: "middle",
    });
    if (totalSize)
      shapes.push({
        k: "text",
        x: n1(cx),
        y: n1(cy + 14),
        t: totalText,
        size: totalSize,
        fill: "fg",
        anchor: "middle",
        weight: 600,
      });
  }
  // The legend lists every slice with its share: identity never rests on colour alone.
  const items = spec.labels.map((l, i) => ({ l, i, v: vals[i] ?? null }));
  const lx = wide ? cx + R + 28 : PAD;
  const maxW = (wide ? width - PAD - lx : width - 2 * PAD) - 20;
  const rowH = 20;
  let ly = wide ? Math.max(top, cy - (items.length * rowH) / 2) : cy + R + 18;
  for (const it of items) {
    const pct = it.v === null ? "값 없음" : percent(it.v, exactTotal);
    shapes.push({ k: "path", d: `M${n1(lx)} ${n1(ly + 4)}h10v10h-10Z`, fill: `s${it.i}` });
    const t = fitText(it.l, LEGEND, maxW - textWidth(pct, LEGEND) - 12);
    shapes.push({ k: "text", x: n1(lx + 16), y: n1(ly + 13), t, size: LEGEND, fill: "fg", anchor: "start" });
    shapes.push({
      k: "text",
      x: n1(lx + 16 + textWidth(t, LEGEND) + 8),
      y: n1(ly + 13),
      t: pct,
      size: LEGEND,
      fill: "muted",
      anchor: "start",
    });
    ly += rowH;
  }
  let bottom = Math.max(cy + R + 10, ly + 4);
  if (inner && !totalSize) {
    bottom += 16;
    shapes.push({
      k: "text",
      x: PAD,
      y: n1(bottom),
      t: fitText(`합계 ${totalText}`, LEGEND, width - 2 * PAD),
      size: LEGEND,
      fill: "fg",
      anchor: "start",
      weight: 600,
    });
  }
  const height = footer(shapes, width, bottom, spec);
  return {
    width,
    height: Math.ceil(height),
    shapes,
    hits,
    label: chartLabel(spec, `조각 ${spec.labels.length}개`),
    axes: [],
  };
}

/** Where a chart of rows draws: the value axis, and each row's place. */
/** Adds the small texts of a drawing. */
const smallText =
  (shapes: VzShape[]) =>
  (x: number, y: number, t: string, anchor: "start" | "middle" | "end", fill: Paint = "muted") =>
    shapes.push({ k: "text", x: n1(x), y: n1(y), t, size: TICK, fill, anchor });

type RowFrame = {
  x: (v: number) => number;
  plotL: number;
  plotW: number;
  /** A row's top; its bar `barY` under it, `barH` high. */
  top: (i: number) => number;
  rowH: number;
  barY: number;
  barH: number;
  /** Name and value on a line of their own over the bar (a narrow drawing). */
  tall: boolean;
};

/** The least room for the bars beside the names and the values; with less, each row takes two lines. */
const ROW_PLOT_MIN = 96;

/**
 * A chart of one row an item (#412): its name, its bar (or its dots) on the one value axis, its value as text at the
 * right edge. All on one line where the bars keep `ROW_PLOT_MIN` px, else the name and the value over the bar. The
 * values and the unit are always whole (the longest is about 220px, the narrowest drawing 280): only a name without the
 * room is cut. Texts have the room they take in a wide font (`textWidth`'s `wide`), so each stays in the drawing and off
 * the next.
 */
function rowsChart(
  spec: WaterfallChart | DumbbellChart | Stacked100Chart,
  width: number,
  rows: {
    names: readonly string[];
    ends: readonly string[];
    range: readonly [bigint, bigint];
    legend: readonly LegendItem[];
    what: string;
    /** The most lines of the title, and of the source and the note, where not as many as in every chart. */
    most?: number;
    /** What the axis is, on a line of its own before the values' name, where it is not the values (#765). */
    axis?: string;
  },
  draw: (f: RowFrame, shapes: VzShape[]) => VzHit[],
): ChartLayout {
  const shapes: VzShape[] = [];
  const { names, ends } = rows;
  const small = smallText(shapes);
  const top = header(shapes, width, heading(spec), rows.legend, true, rows.most);
  const inner = width - 2 * PAD;
  const room = (t: string) => textWidth(t, TICK, true);
  const endW = Math.max(...ends.map(room)) + 8;
  // A name is whole up to 34% of the width as every chart measures it; its room, kept as it was measured (worked back
  // from a sum, the widest name would miss it by a rounding), is what it takes where it is widest. A cut one has its
  // share of that: the room grows with the width without a jump, so a wider drawing never goes back to two lines.
  const cap = width * 0.34;
  const nameRoom = Math.max(...names.map((l) => room(l) * Math.min(1, cap / textWidth(l, TICK))));
  const half = (l: string) => room(l) / 2;
  const across = (before: number, after: number) => {
    // Half of the first and the last tick label stick out of the plot.
    const leftOf = (labels: readonly string[]) => PAD + Math.max(before, half(labels[0]!));
    const rightOf = (labels: readonly string[]) => PAD + Math.max(after, half(labels.at(-1)!));
    const axis = spreadTicks(
      (count) => niceTicks(...rows.range, count, true),
      tickCount(width - before - after, 90),
      spec.unit,
      (ls) => width - rightOf(ls) - leftOf(ls),
      true,
    );
    const plotL = leftOf(axis.labels);
    return { ...axis, plotL, plotW: width - rightOf(axis.labels) - plotL };
  };
  const beside = across(nameRoom + 10, endW);
  const tall = beside.plotW < ROW_PLOT_MIN;
  const { t, labels, show, plotL, plotW } = tall ? across(0, 0) : beside;
  const [rowH, barY, barH] = tall ? [40, 20, 14] : [28, 6, 16];
  if (spec.xLabel) small(PAD, top + 11, fitText(spec.xLabel, TICK, inner, true), "start");
  const plotTop = top + (spec.xLabel ? 20 : 4);
  const plotBottom = plotTop + rowH * names.length;
  const f: RowFrame = {
    x: (v) => plotL + ((v - t.lo) / (t.hi - t.lo)) * plotW,
    plotL,
    plotW,
    top: (i) => plotTop + rowH * i,
    rowH,
    barY,
    barH,
    tall,
  };
  // The grid: down the whole plot, or beside each bar alone — never through a two-line row's words.
  const spans = tall
    ? names.map((_, i) => [f.top(i) + barY - 2, f.top(i) + barY + barH + 2] as const)
    : [[plotTop, plotBottom] as const];
  t.ticks.forEach((v, k) => {
    const X = n1(f.x(v));
    for (const [y1, y2] of spans)
      shapes.push({
        k: "line",
        x1: X,
        y1: n1(y1),
        x2: X,
        y2: n1(y2),
        stroke: v === 0 ? "axis" : "grid",
        sw: 1,
      });
    if (show[k]) small(X, plotBottom + 15, labels[k]!, "middle");
  });
  names.forEach((l, i) => {
    const y = f.top(i) + (tall ? 14 : rowH / 2 + 4);
    const end = ends[i]!;
    if (tall) small(PAD, y, fitText(l, TICK, inner - 8 - room(end), true), "start", "fg");
    else small(plotL - 8, y, fitText(l, TICK, nameRoom, true), "end", "fg");
    if (end) small(width - PAD, y, end, "end", "fg");
  });
  const hits = draw(f, shapes);
  // Under the ticks what the values are, then their unit on a line of its own: cut with a long name, it would be lost.
  let bottom = plotBottom + 22;
  for (const line of [
    rows.axis,
    spec.yLabel && fitText(spec.yLabel, TICK, inner, true),
    spec.unit && axisCaption(undefined, spec.unit),
  ])
    if (line) {
      small(
        clamp(plotL + plotW / 2, PAD + half(line), width - PAD - half(line)),
        bottom + 10,
        line,
        "middle",
      );
      bottom += 16;
    }
  return {
    width,
    height: Math.ceil(footer(shapes, width, bottom, spec, true, rows.most)),
    shapes,
    hits,
    label: chartLabel(spec, rows.what),
    axes: [{ side: "x", ticks: t.ticks, labels, px: t.ticks.map((v) => n1(f.x(v))), show }],
  };
}

/** What a pointer finds in row `i`: the whole row across the plot, or across `over` (its name and its value too). */
const rowHit = (f: RowFrame, i: number, tip: VzTip, over = { x: f.plotL, w: f.plotW }): VzHit => ({
  area: { k: "rect", x: n1(over.x), y: n1(f.top(i)), w: n1(over.w), h: f.rowH },
  tip,
  band: { x: n1(f.plotL), y: n1(f.top(i) + f.barY - 4), w: n1(f.plotW), h: f.barH + 8 },
  at: { x: n1(f.plotL + f.plotW / 2), y: n1(f.top(i)) },
});
/** A change with its sign: none for 0. */
const signed = (u: bigint) => `${u > 0n ? "+" : ""}${formatUnits(u)}`;
/** What an item's change is called, in a tooltip and a table's head. */
export const CHANGE = "변화";

/** What a waterfall's total is called where the spec does not say. */
export const WATERFALL_TOTAL = "합계";
/** What a row of a 100% stacked bar adds up to, in a tooltip and a table's head. */
export const ROW_TOTAL = "합계";

// Up and down, not good and bad: which one is good depends on what is measured.
const WHOLE: LegendItem = { name: "처음·합계", paint: "s0", mark: "bar" };
const RISE: LegendItem = { name: "늘어남", paint: "s2", mark: "bar" };
const FALL: LegendItem = { name: "줄어듦", paint: "s1", mark: "bar" };

/** How a value came to be what it is (#412): the start, each change from where the last one ended, the total. */
function waterfall(spec: WaterfallChart, width: number): ChartLayout {
  const s = spec.series[0]!;
  const n = spec.labels.length;
  const levels = runningTotals(s.values);
  const names = [...spec.labels, spec.totalLabel ?? WATERFALL_TOTAL];
  // The start and the total stand on 0; a sign is only for what changed.
  const whole = (i: number) => i === 0 || i === n;
  const amounts = [...s.values.map((v) => toUnits(v)), levels[n - 1]!];
  const ends = amounts.map((u, i) => (whole(i) ? formatUnits : signed)(u));
  const kindOf = (i: number) =>
    whole(i) ? WHOLE : amounts[i]! > 0n ? RISE : amounts[i]! < 0n ? FALL : undefined;
  const kinds = new Set(names.map((_, i) => kindOf(i)));
  return rowsChart(
    spec,
    width,
    {
      names,
      ends,
      range: [levels.reduce((a, b) => (b < a ? b : a)), levels.reduce((a, b) => (b > a ? b : a))],
      legend: [WHOLE, RISE, FALL].filter((k) => kinds.has(k)),
      what: `항목 ${n}개와 합계`,
    },
    (f, shapes) =>
      names.map((name, i) => {
        const y = f.top(i) + f.barY;
        const paint = kindOf(i)?.paint;
        const from = f.x(whole(i) ? 0 : unitsNumber(levels[i - 1]!));
        const to = f.x(unitsNumber(levels[Math.min(i, n - 1)]!));
        if (paint && from !== to) shapes.push({ k: "path", d: hbar(y, f.barH, from, to), fill: paint });
        // Where this one ends the next begins (not through the words of a two-line row).
        if (i < n && !f.tall) {
          const X = n1(to);
          shapes.push({
            k: "line",
            x1: X,
            y1: n1(y + f.barH),
            x2: X,
            y2: n1(y + f.rowH),
            stroke: "axis",
            sw: 1,
          });
        }
        const value = withUnit(ends[i]!, spec.unit);
        return rowHit(f, i, {
          title: name,
          rows: whole(i)
            ? [{ name: s.name, value, paint: WHOLE.paint }]
            : [
                { name: CHANGE, value, ...(paint ? { paint } : {}) },
                { name: "여기까지", value: withUnit(formatUnits(levels[i]!), spec.unit) },
              ],
        });
      }),
  );
}

/** Dots this near (px) lie on each other: the one before is a ring around the one after. */
const DOTS_MEET = 3;

/** Before and after (#412): two dots an item with a line between, the change at the edge; a missing side has no dot. */
function dumbbell(spec: DumbbellChart, width: number): ChartLayout {
  const change = dumbbellChanges(spec);
  const all = spec.series.flatMap((s) => s.values.flatMap((v) => (v === null ? [] : [toUnits(v)])));
  const legend = spec.series.map((s, i): LegendItem => ({
    name: s.name,
    paint: `s${i}`,
    mark: "dot",
    wide: true,
  }));
  return rowsChart(
    spec,
    width,
    {
      names: spec.labels,
      ends: change.map((u) => (u === null ? "" : signed(u))),
      range: [all.reduce((a, b) => (b < a ? b : a)), all.reduce((a, b) => (b > a ? b : a))],
      legend,
      what: `항목 ${spec.labels.length}개`,
      most: Infinity,
    },
    (f, shapes) =>
      spec.labels.map((title, i) => {
        const cy = n1(f.top(i) + f.barY + f.barH / 2);
        const values = spec.series.map((s) => s.values[i] ?? null);
        const [from, to] = values.map((v) => (v === null ? null : n1(f.x(v))));
        const both = from != null && to != null;
        // In whole tenths of a pixel, as they are drawn: 65.4 - 62.4 is a little over 3.
        const meet = both && Math.abs(Math.round(to * 10) - Math.round(from * 10)) <= DOTS_MEET * 10;
        if (both && !meet)
          shapes.push({ k: "line", x1: from, y1: cy, x2: to, y2: cy, stroke: "axis", sw: 3 });
        if (from != null && !meet) shapes.push({ k: "circle", cx: from, cy, r: 5, fill: "s0", ring: 2 });
        if (to != null) shapes.push({ k: "circle", cx: to, cy, r: 5, fill: "s1", ring: 2 });
        if (meet)
          shapes.push({
            k: "path",
            d: `M${n1(from - 6.5)} ${cy}a6.5 6.5 0 1 0 13 0a6.5 6.5 0 1 0 -13 0Z`,
            stroke: "s0",
            sw: 1.5,
          });
        const u = change[i]!;
        return rowHit(f, i, {
          title,
          rows: [
            ...legend.map(({ name, paint }, k) => ({
              name,
              value: formatValue(values[k], spec.unit),
              paint,
            })),
            ...(u === null ? [] : [{ name: CHANGE, value: withUnit(signed(u), spec.unit) }]),
          ],
        });
      }),
  );
}

/** 100% in exact decimal units. */
const WHOLE_SHARE = toUnits(100);
/** A width in whole tenths of a pixel: as doubles 67.6 - 33 is a little under 34.6. */
const tenths = (px: number) => Math.round(px * 10);

/** Each row whole, its parts as shares of it (#765); the total at the edge, since the bars no longer say it. */
function stacked100(spec: Stacked100Chart, width: number): ChartLayout {
  const totals = spec.labels.map((_, i) => rowTotal(spec, i));
  return rowsChart(
    spec,
    width,
    {
      names: spec.labels,
      ends: totals.map((t) => (t ? formatUnits(t) : "")),
      range: [0n, WHOLE_SHARE],
      legend: spec.series.map((s, i) => ({ name: s.name, paint: `s${i}`, mark: "bar", wide: true })),
      what: `항목 ${spec.labels.length}개, 계열 ${spec.series.length}개`,
      axis: "비중 (%) · 오른쪽 숫자는 합계",
      most: Infinity,
    },
    (f, shapes) =>
      spec.labels.map((title, i) => {
        const y = f.top(i) + f.barY;
        const base = n1(y + f.barH / 2 + 4);
        const total = totals[i]!;
        if (!total) smallText(shapes)(f.plotL + 6, base, total === null ? "빈 값 있음" : "합계 0", "start");
        let sum = 0n;
        const rows: VzTip["rows"] = spec.series.map((s, k) => {
          const v = s.values[i] ?? null;
          const value = formatValue(v, spec.unit);
          if (v === null || !total) return { name: s.name, value, paint: `s${k}` };
          // The edges, in the tenths of a pixel they are drawn in, are the shares' sums. The paint starts at the one before,
          // or 2px after it: where something lies before this part, and this part is 3px or wider.
          const edge = () => n1(f.x(unitsNumber((sum * WHOLE_SHARE) / total)));
          const [before, from] = [sum, edge()];
          sum += toUnits(v);
          const to = edge();
          const x = before && tenths(to - from) >= 30 ? n1(from + 2) : from;
          const share = percent(v, total);
          if (v)
            shapes.push({
              k: "path",
              d: `M${x} ${n1(y)}H${to}V${n1(y + f.barH)}H${x}Z`,
              fill: `s${k}`,
            });
          if (tenths(textWidth(share, TICK, true)) + 60 <= tenths(to - x))
            shapes.push({
              k: "text",
              x: n1((x + to) / 2),
              y: base,
              t: share,
              size: TICK,
              fill: `on${k}`,
              anchor: "middle",
              weight: 600,
            });
          return { name: s.name, value: `${value} · ${share}`, paint: `s${k}` };
        });
        if (total !== null) rows.push({ name: ROW_TOTAL, value: withUnit(formatUnits(total), spec.unit) });
        return rowHit(f, i, { title, rows }, { x: 0, w: width });
      }),
  );
}

/** The height of a heatmap's row. */
const HEAT_ROW = 26;
const HEAT_FAINTEST = 0.08;

/**
 * A value a cell, as a depth of one colour (#412). Of one sign: from the smallest (faint) to the largest (deep). Of both:
 * from 0, a second colour under it, as deep as the value is far from 0 by the farthest one. The numbers are written in
 * every cell, or — where one has no room — in none; the scale under the cells, the table and the tooltips have them.
 * Texts have the room they take in a wide font, as in a waterfall; the unit has a line of its own. Only names are cut:
 * the title, the source and the note take the lines they need.
 */
function heatmap(spec: HeatmapChart, width: number): ChartLayout {
  const shapes: VzShape[] = [];
  const hits: VzHit[] = [];
  const small = smallText(shapes);
  const room = (t: string) => textWidth(t, TICK, true);
  const inner = width - 2 * PAD;
  const n = spec.labels.length;

  const values = spec.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const both = lo < 0 && hi > 0;
  const depth = (v: number) =>
    both ? Math.abs(v) / Math.max(-lo, hi) : lo === hi ? 0.5 : (v - lo) / (hi - lo);
  const colour = (v: number): { fill: Paint; fo: number } => ({
    fill: both && v < 0 ? "s1" : "s0",
    fo: Math.round((HEAT_FAINTEST + (HEAT_DEEPEST - HEAT_FAINTEST) * depth(v)) * 100) / 100,
  });

  const title = spec.title?.trim();
  let y = header(shapes, width, title ? { title } : {}, [], true, Infinity);
  // What the rows and the columns are, each cut to its share of the line where both have no room; then the unit.
  const names = [spec.yLabel && `세로: ${spec.yLabel}`, spec.xLabel && `가로: ${spec.xLabel}`].filter(
    (t): t is string => !!t,
  );
  const gap = " · ";
  const share = (inner - room(gap) * (names.length - 1)) / names.length;
  const named =
    room(names.join(gap)) <= inner
      ? names.join(gap)
      : names.map((t) => fitText(t, TICK, share, true)).join(gap);
  for (const line of [named, axisCaption(undefined, spec.unit)])
    if (line) {
      small(PAD, y + 11, line, "start");
      y += 16;
    }

  const nameRoom = Math.min(width * 0.3, Math.max(...spec.series.map((s) => room(s.name))));
  const plotL = PAD + nameRoom + 8;
  const plotTop = y + 20;
  const cw = (width - PAD - plotL) / n;
  let taken = 0;
  categoryLabels(spec.labels, cw, true).forEach((l, i) => {
    const half = room(l.text) / 2;
    const x = clamp(plotL + cw * (i + 0.5), PAD + half, width - PAD - half);
    if (!l.show || x - half < taken) return;
    taken = x + half + LABEL_GAP;
    small(x, plotTop - 6, l.text, "middle");
  });

  // The cells of one depth are one shape (a deck keeps its drawings), the empty ones another: outlines.
  const depths = new Map<string, { d: string; fill: Paint; fo: number }>();
  let empty = "";
  spec.series.forEach((s, r) => {
    const top = plotTop + HEAT_ROW * r;
    s.values.forEach((v, i) => {
      const x = plotL + cw * i;
      if (v === null) empty += `M${n1(x + 1)} ${n1(top + 1.5)}h${n1(cw - 2)}v${HEAT_ROW - 3}h-${n1(cw - 2)}Z`;
      else {
        const c = colour(v);
        const same = depths.get(`${c.fill} ${c.fo}`) ?? { d: "", ...c };
        same.d += `M${n1(x + 0.5)} ${n1(top + 1)}h${n1(cw - 1)}v${HEAT_ROW - 2}h-${n1(cw - 1)}Z`;
        depths.set(`${c.fill} ${c.fo}`, same);
      }
      hits.push({
        area: { k: "rect", x: n1(x), y: n1(top), w: n1(cw), h: HEAT_ROW },
        tip: {
          title: `${s.name} · ${spec.labels[i]!}`,
          rows: [{ name: "값", value: formatValue(v, spec.unit) }],
        },
        at: { x: n1(x + cw / 2), y: n1(top) },
      });
    });
  });
  if (empty) shapes.push({ k: "path", d: empty, stroke: "axis", sw: 1 });
  for (const c of depths.values()) shapes.push({ k: "path", ...c });
  const written = Math.max(...values.map((v) => room(formatNumber(v)))) + 4 <= cw;
  spec.series.forEach((s, r) => {
    const base = plotTop + HEAT_ROW * (r + 0.5) + 4;
    small(plotL - 8, base, fitText(s.name, TICK, nameRoom, true), "end", "fg");
    if (written)
      s.values.forEach((v, i) => {
        if (v !== null) small(plotL + cw * (i + 0.5), base, formatNumber(v), "middle", "fg");
      });
  });

  // The scale: the smallest and the largest value, 0 between two signs, each beside its colour.
  let x = PAD;
  y = plotTop + HEAT_ROW * spec.series.length + 10;
  for (const v of new Set(both ? [lo, 0, hi] : [lo, hi])) {
    const t = formatNumber(v);
    if (x > PAD && x + 22 + room(t) > width - PAD) {
      x = PAD;
      y += 18;
    }
    shapes.push({ k: "path", d: `M${n1(x)} ${n1(y)}h16v12h-16Z`, ...colour(v) });
    small(x + 22, y + 10, t, "start");
    x += 22 + room(t) + 14;
  }
  return {
    width,
    height: Math.ceil(footer(shapes, width, y + 18, spec, true, Infinity)),
    shapes,
    hits,
    label: chartLabel(spec, `행 ${spec.series.length}개, 열 ${n}개`),
    axes: [],
  };
}

/**
 * The drawing's accessible name: its title and, for one series, the series' name — even where the drawing leaves it
 * out as already shown on the value axis (review 11: the name, not the axis, is what is read), unless it is the title
 * exactly (review 12: a title naming it among others does not say it is the one drawn) — and its kind.
 */
function chartLabel(spec: InlineChart, what: string): string {
  const name = single(spec);
  const title = spec.title?.trim();
  const called = title && name && name !== title ? `${title}, ${name}` : (title ?? name);
  const one = spec.type === "combo" && !spec.series.some((s) => s.axis === "right");
  return `${called ? `${called} — ` : ""}${one ? "막대·선" : CHART_TYPE_NAME[spec.type]} 차트, ${what}`;
}

/** Narrowest and widest drawings. */
export const CHART_WIDTH = { min: 280, max: 760 } as const;

/** The drawing of a chart at `width` px (clamped to `CHART_WIDTH`). */
export function chartLayout(spec: InlineChart, width: number): ChartLayout {
  const w = Math.round(clamp(width, CHART_WIDTH.min, CHART_WIDTH.max));
  switch (spec.type) {
    case "pie":
    case "donut":
      return pie(spec, w);
    case "scatter":
      return scatter(spec, w);
    case "hbar":
      return horizontal(spec, w);
    case "waterfall":
      return waterfall(spec, w);
    case "heatmap":
      return heatmap(spec, w);
    case "dumbbell":
      return dumbbell(spec, w);
    case "stacked100":
      return stacked100(spec, w);
    default:
      return cartesian(spec, w);
  }
}
