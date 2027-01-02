import { z } from "zod";
import { exactSum, toUnits, unitsText } from "./decimal.js";
import { CHART_SERIES_MAX } from "./palette.js";

/**
 * Charts and cards inside an answer (#265): a fenced code block whose language is one of `VISUAL_LANGS` and whose
 * body is a JSON object of that kind. The app (React SVG) and the server (escaped SVG/HTML for public links and PDF)
 * draw it with the same layout (`layout.ts`). A block that does not parse, breaks a limit or asks for something not
 * supported is never drawn: it stays a code block with a one-line reason (`parseVisualBlock`). Text in a spec is
 * plain text — never markdown, never HTML.
 */

export const VISUAL_LANGS = ["chart", "stats", "steps", "compare", "timeline"] as const;
export type VisualLang = (typeof VISUAL_LANGS)[number];
export const isVisualLang = (lang: string | null | undefined): lang is VisualLang =>
  (VISUAL_LANGS as readonly string[]).includes(lang ?? "");

/** What each block is called on the screen ("차트를 그리지 못했어요: …"). */
export const VISUAL_NAME: Record<VisualLang, string> = {
  chart: "차트",
  stats: "숫자 카드",
  steps: "단계",
  compare: "비교 카드",
  timeline: "타임라인",
};

export const CHART_TYPES = [
  "bar",
  "hbar",
  "stacked",
  "line",
  "area",
  "pie",
  "donut",
  "scatter",
  "combo",
  "waterfall",
  "heatmap",
  "dumbbell",
  "stacked100",
] as const;
export type ChartType = (typeof CHART_TYPES)[number];

/** Korean names of the chart types (accessible names, the table caption). */
export const CHART_TYPE_NAME: Record<ChartType, string> = {
  bar: "세로 막대",
  hbar: "가로 막대",
  stacked: "누적 막대",
  line: "선",
  area: "영역",
  pie: "원",
  donut: "도넛",
  scatter: "산점도",
  combo: "막대·선 이중 축",
  waterfall: "폭포",
  heatmap: "히트맵",
  dumbbell: "덤벨",
  stacked100: "100% 누적 막대",
};

/** Limits of one block (characters are UTF-16 units, as `string.length`). */
export const VISUAL_LIMITS = {
  /** The block's JSON source. */
  source: 20_000,
  /** Categories of a bar, line, area or combo chart. */
  labels: 60,
  series: CHART_SERIES_MAX,
  /** Items of a waterfall: its start value and the changes (#412) — the total the app adds is not one of them. */
  waterfall: 20,
  /** Series of a waterfall. */
  waterfallSeries: 1,
  /** Rows (series) and columns (labels) of a heatmap: one colour for all, so not the series' limit (#412). */
  heatmapRows: 24,
  heatmapColumns: 31,
  /** Series of a dumbbell (#412): before and after. */
  dumbbellSeries: 2,
  /** Rows of a 100% stacked bar (#765): each has up to eight shares written on it, which take room in a deck. */
  stacked100: 30,
  /** Slices of a pie or donut. */
  slices: CHART_SERIES_MAX,
  /** Points of a scatter chart, all series together. */
  points: 500,
  /** Largest absolute value. */
  value: 1e15,
  /** Smallest nonzero absolute value. */
  tiny: 1e-9,
  /** Decimals of a value. */
  decimals: 9,
  /** Smallest spread of an axis, relative to its largest absolute value (all-equal values are fine). */
  spread: 1e-9,
  title: 100,
  label: 40,
  name: 40,
  unit: 20,
  axis: 40,
  source_: 200,
  note: 300,
  stats: 6,
  steps: 10,
  compareMin: 2,
  compareMax: 3,
  compareItems: 8,
  timeline: 20,
  value_: 24,
  detail: 300,
  item: 160,
  date: 40,
} as const;
const L = VISUAL_LIMITS;

const text = (max: number) => z.string().min(1).max(max);
/** Digits after the point of a number's shortest form (`1.234` → 3, `1e-9` → 9). */
function decimals(v: number): number {
  const m = /^-?\d+(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(v));
  return m ? Math.max(0, (m[1]?.length ?? 0) - Number(m[2] ?? 0)) : Infinity;
}
/**
 * A number of a chart or card (#265 replan — the supported range): |v| ≤ 10¹⁵, a nonzero |v| ≥ 10⁻⁹, at most 9
 * decimals. Every number in it is then shown and computed exactly (`decimal.ts`).
 */
const num = z.number().superRefine((v, ctx) => {
  const a = Math.abs(v);
  if (a > L.value) ctx.addIssue({ code: "custom", message: "too_large" });
  else if (a !== 0 && a < L.tiny) ctx.addIssue({ code: "custom", message: "too_small" });
  else if (decimals(v) > L.decimals) ctx.addIssue({ code: "custom", message: "too_precise" });
});
const values = z.array(num.nullable()).min(1).max(L.labels);
const common = {
  title: text(L.title).optional(),
  source: text(L.source_).optional(),
  note: text(L.note).optional(),
};
const catSeries = z.strictObject({ name: text(L.name), values });
const categorical = {
  ...common,
  labels: z.array(text(L.label)).min(1).max(L.labels),
  unit: text(L.unit).optional(),
  xLabel: text(L.axis).optional(),
  yLabel: text(L.axis).optional(),
};

const BarLike = z.strictObject({
  type: z.enum(["bar", "hbar", "stacked", "line", "area"]),
  ...categorical,
  series: z.array(catSeries).min(1).max(L.series),
});
const Pie = z.strictObject({
  type: z.enum(["pie", "donut"]),
  ...common,
  labels: z.array(text(L.label)).min(1).max(L.slices),
  unit: text(L.unit).optional(),
  series: z.array(catSeries).min(1).max(L.series),
});
const Scatter = z.strictObject({
  type: z.literal("scatter"),
  ...common,
  xLabel: text(L.axis).optional(),
  yLabel: text(L.axis).optional(),
  xUnit: text(L.unit).optional(),
  unit: text(L.unit).optional(),
  series: z
    .array(
      z.strictObject({
        name: text(L.name),
        points: z
          .array(z.strictObject({ x: num, y: num, label: text(L.label).optional() }))
          .min(1)
          .max(L.points),
      }),
    )
    .min(1)
    .max(L.series),
});
const Combo = z.strictObject({
  type: z.literal("combo"),
  ...categorical,
  unit2: text(L.unit).optional(),
  y2Label: text(L.axis).optional(),
  series: z
    .array(
      z.strictObject({
        name: text(L.name),
        values,
        mark: z.enum(["bar", "line"]),
        axis: z.enum(["left", "right"]).optional(),
      }),
    )
    .min(2)
    .max(L.series),
});

/** `labels[0]` is the start value and each other one a change; the total is added up here, never written (#412). */
const Waterfall = z.strictObject({
  type: z.literal("waterfall"),
  ...categorical,
  labels: z.array(text(L.label)).min(2).max(L.waterfall),
  totalLabel: text(L.label).optional(),
  // No `null`: a level after a missing value would be made up. As many values as labels: `chartShape`.
  series: z.array(z.strictObject({ name: text(L.name), values: z.array(num) })).length(L.waterfallSeries),
});

/** `labels` across, a series a row, each value a cell; `null` is an empty one (#412). */
const Heatmap = z.strictObject({
  type: z.literal("heatmap"),
  ...categorical,
  labels: z.array(text(L.label)).min(1).max(L.heatmapColumns),
  series: z.array(catSeries).min(1).max(L.heatmapRows),
});

/** Two values an item: the first series is before, the second after; the change is worked out here, never written (#412). */
const Dumbbell = z.strictObject({
  type: z.literal("dumbbell"),
  ...categorical,
  series: z.array(catSeries).length(L.dumbbellSeries),
});

/** Amounts, each drawn as its share of its row (#765); the shares and the totals are worked out here, never written. */
const Stacked100 = z.strictObject({
  type: z.literal("stacked100"),
  ...categorical,
  labels: z.array(text(L.label)).min(1).max(L.stacked100),
  series: z.array(catSeries).min(2).max(L.series),
});

export type BarLikeChart = z.infer<typeof BarLike>;
export type PieChart = z.infer<typeof Pie>;
export type ScatterChart = z.infer<typeof Scatter>;
export type ComboChart = z.infer<typeof Combo>;
export type WaterfallChart = z.infer<typeof Waterfall>;
export type HeatmapChart = z.infer<typeof Heatmap>;
export type DumbbellChart = z.infer<typeof Dumbbell>;
export type Stacked100Chart = z.infer<typeof Stacked100>;
export type InlineChart =
  | BarLikeChart
  | PieChart
  | ScatterChart
  | ComboChart
  | WaterfallChart
  | HeatmapChart
  | DumbbellChart
  | Stacked100Chart;

const Trend = z.enum(["up", "down", "flat"]);
export const StatsBlock = z.strictObject({
  ...common,
  items: z
    .array(
      z.strictObject({
        label: text(L.label),
        value: z.union([text(L.value_), num]),
        unit: text(L.unit).optional(),
        delta: text(L.value_).optional(),
        trend: Trend.optional(),
        /** Whether the change is good news: the delta's colour (none when absent — a change is not judged for the reader). */
        tone: z.enum(["good", "bad", "neutral"]).optional(),
        note: text(L.item).optional(),
      }),
    )
    .min(1)
    .max(L.stats),
});
export type StatsBlock = z.infer<typeof StatsBlock>;

export const StepsBlock = z.strictObject({
  title: text(L.title).optional(),
  note: text(L.note).optional(),
  steps: z
    .array(z.strictObject({ title: text(L.title), detail: text(L.detail).optional() }))
    .min(1)
    .max(L.steps),
});
export type StepsBlock = z.infer<typeof StepsBlock>;

const items = z.array(text(L.item)).min(1).max(L.compareItems);
export const CompareBlock = z.strictObject({
  ...common,
  columns: z
    .array(
      z.strictObject({
        title: text(L.title),
        summary: text(L.detail).optional(),
        pros: items.optional(),
        cons: items.optional(),
        points: items.optional(),
        note: text(L.item).optional(),
      }),
    )
    .min(L.compareMin)
    .max(L.compareMax),
});
export type CompareBlock = z.infer<typeof CompareBlock>;

export const TimelineBlock = z.strictObject({
  ...common,
  events: z
    .array(z.strictObject({ date: text(L.date), title: text(L.title), detail: text(L.detail).optional() }))
    .min(1)
    .max(L.timeline),
});
export type TimelineBlock = z.infer<typeof TimelineBlock>;

export type VisualBlock =
  | { lang: "chart"; spec: InlineChart }
  | { lang: "stats"; spec: StatsBlock }
  | { lang: "steps"; spec: StepsBlock }
  | { lang: "compare"; spec: CompareBlock }
  | { lang: "timeline"; spec: TimelineBlock };

export type VisualParse = { ok: true; block: VisualBlock } | { ok: false; reason: string };

const fmtInt = (n: number) => n.toLocaleString("ko-KR");

/** `series[0].values[2]` for a zod path. */
function pathText(path: readonly PropertyKey[]): string {
  let out = "";
  for (const k of path) out += typeof k === "number" ? `[${k}]` : out ? `.${String(k)}` : String(k);
  return out || "(전체)";
}

const KIND: Record<string, string> = {
  number: "숫자",
  string: "글자",
  array: "목록([ … ])",
  object: "객체({ … })",
};

/**
 * Why a number token of a JSON text (outside its strings) cannot be drawn, as written — or null: more than 15
 * significant digits (the digits without the sign, the exponent, leading zeros and trailing zeros of the fraction), or
 * a magnitude a double turns into 0 or Infinity. JSON.parse would change such a number silently.
 */
export function numberTokenProblem(json: string): string | null {
  const token = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < json.length;) {
    const ch = json[i]!;
    if (ch === '"') {
      // Skip a string, escapes included.
      i++;
      while (i < json.length && json[i] !== '"') i += json[i] === "\\" ? 2 : 1;
      i++;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      token.lastIndex = i;
      const m = token.exec(json);
      if (!m) {
        i++;
        continue;
      }
      const [, int = "", frac = ""] = /^-?(\d+)(?:\.(\d+))?/.exec(m[0])!;
      const digits = `${int}${frac.replace(/0+$/, "")}`.replace(/^0+/, "").replace(frac ? /$^/ : /0+$/, "");
      if (digits.length > 15) return `값 ${m[0]}: 유효숫자가 너무 많아요 (15자리까지만 그려요)`;
      // A token a double cannot hold at all (#265 review 5): `1e-400` would read as 0, `1e400` as Infinity.
      const v = Number(m[0]);
      if (!Number.isFinite(v)) return `값 ${m[0]}: 값이 너무 커요 (절댓값 1,000조 이하만 그려요)`;
      if (v === 0 && digits.length > 0)
        return `값 ${m[0]}: 값이 너무 작아요 (0이 아니면 절댓값 0.000000001 이상만 그려요)`;
      i += m[0].length;
      continue;
    }
    i++;
  }
  return null;
}

/** The first problem zod found, as one Korean line. */
function issueText(issue: z.core.$ZodIssue): string {
  const where = pathText(issue.path);
  switch (issue.code) {
    case "unrecognized_keys":
      return `${where}: 쓸 수 없는 항목이 있어요 — ${issue.keys.join(", ")}`;
    case "invalid_type":
      return issue.input === undefined
        ? `${where}: 꼭 있어야 하는 항목이 없어요`
        : `${where}: 형식이 맞지 않아요 (${KIND[issue.expected] ?? issue.expected} 필요${issue.input === null ? ", null은 쓸 수 없어요" : ""})`;
    case "too_big":
      return issue.origin === "array"
        ? `${where}: 최대 ${fmtInt(Number(issue.maximum))}개까지예요`
        : issue.origin === "string"
          ? `${where}: 최대 ${fmtInt(Number(issue.maximum))}자까지예요`
          : `${where}: 값이 너무 커요`;
    case "too_small":
      return issue.origin === "array"
        ? `${where}: ${fmtInt(Number(issue.minimum))}개 이상 있어야 해요`
        : issue.origin === "string"
          ? `${where}: 비어 있어요`
          : `${where}: 값이 너무 작아요`;
    case "invalid_value":
      return `${where}: 값이 맞지 않아요 (${issue.values.map((v) => String(v)).join(", ")} 중 하나)`;
    case "custom":
      return issue.message === "too_large"
        ? `${where}: 값이 너무 커요 (절댓값 1,000조 이하만 그려요)`
        : issue.message === "too_small"
          ? `${where}: 값이 너무 작아요 (0이 아니면 절댓값 0.000000001 이상만 그려요)`
          : issue.message === "too_precise"
            ? `${where}: 소수점 아래가 너무 길어요 (9자리까지만 그려요)`
            : `${where}: 값이 맞지 않아요`;
    case "invalid_union":
      return `${where}: 형식이 맞지 않아요`;
    default:
      return `${where}: 형식이 맞지 않아요`;
  }
}

/** Where a JSON syntax error is, as "n번째 줄" — from the engine's message (V8 names the position). */
function jsonErrorLine(source: string, e: unknown): string {
  const m = e instanceof Error ? e.message : "";
  const line = /\(line (\d+) column \d+\)/.exec(m)?.[1];
  if (line) return ` (${line}번째 줄)`;
  const pos = /at position (\d+)/.exec(m)?.[1];
  if (pos) return ` (${source.slice(0, Number(pos)).split("\n").length}번째 줄)`;
  return "";
}

/** The shape rules zod's schema cannot say (R9): counts that must agree, signs, a combo's marks and axes. */
/**
 * An axis whose values are too close together for a chart (#265 replan): their spread under 10⁻⁹ of their largest
 * absolute value (all-equal values are fine — a 0-based axis). `zero`: the axis takes 0 in (bars, areas).
 */
function narrow(values: readonly number[], zero: boolean, axis: string): string | null {
  if (!values.length) return null;
  // In exact decimal units (#265 review 4: `[0.999999999, 1]` is exactly at the limit — drawn).
  const us = values.map((v) => toUnits(v));
  if (zero) us.push(0n);
  const lo = us.reduce((a, b) => (b < a ? b : a));
  const hi = us.reduce((a, b) => (b > a ? b : a));
  const size = (hi < 0n ? -hi : hi) > (lo < 0n ? -lo : lo) ? (hi < 0n ? -hi : hi) : lo < 0n ? -lo : lo;
  if (hi === lo || (hi - lo) * 1_000_000_000n >= size) return null;
  return `${axis}: 값의 범위가 차트로 그리기에 너무 좁아요 (가장 큰 값과 작은 값의 차이가 값 크기의 10억분의 1보다 작아요)`;
}
const nums = (vs: readonly (number | null)[]) => vs.filter((v): v is number => v !== null);

/** The level a waterfall is at after each of its values (#412), in exact decimal units: the last one is its total. */
export function runningTotals(values: readonly number[]): bigint[] {
  let sum = 0n;
  return values.map((v) => (sum += toUnits(v)));
}

/** How much each item of a dumbbell changed (#412), in exact decimal units; null where a side is missing. */
export function dumbbellChanges({ series }: DumbbellChart): (bigint | null)[] {
  const [before, after] = series;
  return before!.values.map((a, i) => {
    const b = after!.values[i] ?? null;
    return a === null || b === null ? null : toUnits(b) - toUnits(a);
  });
}

/** What a row of a 100% stacked bar adds up to (#765), in exact decimal units; null where a part is not known. */
export function rowTotal({ series }: Stacked100Chart, i: number): bigint | null {
  const row = series.map((s) => s.values[i] ?? null);
  return row.includes(null) ? null : exactSum(row);
}

function chartShape(c: InlineChart): string | null {
  if (c.type === "scatter") {
    const total = c.series.reduce((n, s) => n + s.points.length, 0);
    if (total > L.points) return `점은 모두 합쳐 ${fmtInt(L.points)}개까지예요 (지금 ${fmtInt(total)}개)`;
    const pts = c.series.flatMap((s) => s.points);
    return (
      narrow(
        pts.map((p) => p.x),
        false,
        "x",
      ) ??
      narrow(
        pts.map((p) => p.y),
        false,
        "y",
      )
    );
  }
  for (const [i, s] of c.series.entries()) {
    if (s.values.length !== c.labels.length)
      return `series[${i}].values: 값이 ${s.values.length}개인데 labels는 ${c.labels.length}개예요 — 개수가 같아야 해요`;
    if (c.type !== "heatmap" && s.values.every((v) => v === null))
      return `series[${i}].values: 값이 모두 비어 있어요(null)`;
  }
  // A heatmap's empty row is a row of empty cells: only one without any value is not drawn.
  if (c.type === "heatmap" && c.series.every((s) => s.values.every((v) => v === null)))
    return "series: 값이 모두 비어 있어요(null)";
  if (c.type === "pie" || c.type === "donut") {
    if (c.series.length !== 1)
      return `원·도넛 차트는 계열(series)이 하나여야 해요 (지금 ${c.series.length}개)`;
    const vs = c.series[0]!.values;
    const neg = vs.findIndex((v) => v !== null && v < 0);
    if (neg !== -1) return `series[0].values[${neg}]: 원·도넛 차트에는 음수를 쓸 수 없어요`;
    if (vs.reduce<number>((a, v) => a + (v ?? 0), 0) <= 0) return "원·도넛 차트의 합계가 0이에요";
  }
  if (c.type === "stacked100") {
    for (const [i, s] of c.series.entries()) {
      const neg = s.values.findIndex((v) => v !== null && v < 0);
      if (neg !== -1) return `series[${i}].values[${neg}]: 100% 누적 막대 차트에는 음수를 쓸 수 없어요`;
    }
    // A row with a part not known, or of 0 in all, has no shares; a chart needs one that has.
    if (!c.labels.some((_, i) => rowTotal(c, i)))
      return "비중을 낼 수 있는 항목이 없어요 (빈 값이 있거나 합계가 0이에요)";
  }
  if (
    c.type === "bar" ||
    c.type === "hbar" ||
    c.type === "line" ||
    c.type === "area" ||
    c.type === "stacked"
  ) {
    const values =
      c.type === "stacked"
        ? c.labels.flatMap((_, i) => {
            const vs = nums(c.series.map((s) => s.values[i] ?? null));
            const sum = (xs: number[]) => Number(unitsText(exactSum(xs) ?? 0n));
            return [sum(vs.filter((v) => v > 0)), sum(vs.filter((v) => v < 0))];
          })
        : c.series.flatMap((s) => nums(s.values));
    const r = narrow(values, c.type !== "line", "values");
    if (r) return r;
  }
  if (c.type === "combo") {
    for (const axis of ["left", "right"] as const) {
      const own = c.series.filter((s) => (s.axis ?? "left") === axis);
      const r = narrow(
        own.flatMap((s) => nums(s.values)),
        own.some((s) => s.mark === "bar"),
        `${axis === "left" ? "왼쪽" : "오른쪽"} 축`,
      );
      if (r) return r;
    }
    const marks = new Set(c.series.map((s) => s.mark));
    if (marks.size < 2)
      return '콤보 차트에는 막대(mark: "bar") 계열과 선(mark: "line") 계열이 모두 있어야 해요';
    // One axis for all is the left one (#765): bars and a line of one unit on one scale.
    const right = c.series.filter((s) => s.axis === "right").length;
    if (right === c.series.length)
      return '콤보 차트의 계열이 모두 오른쪽(axis: "right") 축이에요 — 한 축이면 axis를 빼세요';
    if (!right && (c.unit2 || c.y2Label))
      return 'unit2와 y2Label은 오른쪽(axis: "right") 축을 쓰는 계열이 있을 때만 쓸 수 있어요';
  }
  return null;
}

const SCHEMAS = {
  stats: StatsBlock,
  steps: StepsBlock,
  compare: CompareBlock,
  timeline: TimelineBlock,
} as const;

/**
 * A visual block's source → the block, or the one-line reason it is not drawn (JSON syntax, an unsupported chart
 * type, the schema of that type, a limit, a shape rule). The same function decides for the app, the server and the
 * citation check, so all three agree on which blocks are drawn.
 */
export function parseVisualBlock(lang: VisualLang, raw: string): VisualParse {
  // Line breaks as LF before anything is measured (#265 review): the app reads the code as written (CRLF, CR), the
  // server rebuilds it from its lines — both then count and parse the same text.
  const source = raw.replace(/\r\n?/g, "\n");
  if (source.length > L.source)
    return {
      ok: false,
      reason: `너무 길어요 (원본 ${fmtInt(source.length)}자, 최대 ${fmtInt(L.source)}자)`,
    };
  if (!source.trim()) return { ok: false, reason: "내용이 비어 있어요" };
  // Every number as written (before JSON.parse makes it a double): at most 15 significant digits, so the double is that
  // number exactly (#265 review 4: `12345678.123456781` and `…782` were the same double).
  const token = numberTokenProblem(source);
  if (token) return { ok: false, reason: token };
  let data: unknown;
  try {
    data = JSON.parse(source);
  } catch (e) {
    return { ok: false, reason: `JSON 문법 오류예요${jsonErrorLine(source, e)}` };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data))
    return { ok: false, reason: "JSON 객체({ … })가 아니에요" };
  if (lang === "chart") {
    const type = (data as { type?: unknown }).type;
    const list = CHART_TYPES.join(", ");
    if (type === undefined) return { ok: false, reason: `차트 종류(type)가 없어요 — ${list} 중 하나` };
    if (typeof type !== "string" || !(CHART_TYPES as readonly string[]).includes(type))
      return {
        ok: false,
        reason: `지원하지 않는 차트 종류예요: ${JSON.stringify(type).slice(0, 40)} — ${list} 중 하나`,
      };
    const schema =
      type === "pie" || type === "donut"
        ? Pie
        : type === "scatter"
          ? Scatter
          : type === "combo"
            ? Combo
            : type === "waterfall"
              ? Waterfall
              : type === "heatmap"
                ? Heatmap
                : type === "dumbbell"
                  ? Dumbbell
                  : type === "stacked100"
                    ? Stacked100
                    : BarLike;
    const r = schema.safeParse(data, { reportInput: true });
    if (!r.success) return { ok: false, reason: issueText(r.error.issues[0]!) };
    const spec = r.data as InlineChart;
    const shape = chartShape(spec);
    if (shape) return { ok: false, reason: shape };
    return { ok: true, block: { lang, spec } };
  }
  const r = SCHEMAS[lang].safeParse(data, { reportInput: true });
  if (!r.success) return { ok: false, reason: issueText(r.error.issues[0]!) };
  return { ok: true, block: { lang, spec: r.data } as VisualBlock };
}

/** The words a block shows as sentences (the citation check's opinion rule reads only these, R6). */
export function visibleSentences(block: VisualBlock): string[] {
  switch (block.lang) {
    case "steps":
      return [
        ...(block.spec.title ? [block.spec.title] : []),
        ...block.spec.steps.flatMap((s) => [s.title, ...(s.detail ? [s.detail] : [])]),
        ...(block.spec.note ? [block.spec.note] : []),
      ];
    default:
      return [];
  }
}

/**
 * Whether a fenced code block is finished, by its actual closing fence (#265 review): `markdown` is the code node's
 * source span (fence lines and any container prefixes included), `value` the code it holds. Closed when the span's last
 * line — container prefixes (`>`, indentation) aside — is a fence of the opening's character at least as long, and it
 * is no line of the code (the code's lines fit between the two fences; an empty block, `value` "", has only blank
 * lines there). An indented "```" inside the code, or a "> ```" outside a block quote, stays code.
 */
export function fenceClosed(markdown: string, value: string): boolean {
  const lines = markdown.split(/\r\n?|\n/);
  if (lines.length < 2) return false;
  const strip = (l: string) => l.replace(/^(?:[ \t]*>)*[ \t]*/, "");
  const open = /^(`{3,}|~{3,})/.exec(strip(lines[0]!));
  if (!open) return false;
  const mark = open[1]![0] === "`" ? "`" : "~";
  if (!new RegExp(`^${mark}{${open[1]!.length},}[ \t]*$`).test(strip(lines.at(-1)!))) return false;
  const code = value === "" ? 0 : value.split(/\r\n?|\n/).length;
  return lines.length === code + 2 || value === "";
}

/** Why an unfinished block of a finished answer is not drawn. */
export const UNCLOSED_REASON = "블록이 닫히지 않았어요(끝의 ``` 줄이 없어요)";

const OBJECT_FORM: Record<VisualLang, string> = {
  chart: "차트를",
  stats: "숫자 카드를",
  steps: "단계를",
  compare: "비교 카드를",
  timeline: "타임라인을",
};

/** The notice under a block that is not drawn. */
export const visualFailText = (lang: VisualLang, reason: string) =>
  `${OBJECT_FORM[lang]} 그리지 못했어요: ${reason}`;
