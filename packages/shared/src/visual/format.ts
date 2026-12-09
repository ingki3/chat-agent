/**
 * Numbers and text measures of the answer charts (#265): Korean number formatting (thousands separators; 만·억·조 only on
 * axes that reach 10,000), units, "nice" axis ticks, and a text width estimate for layout (the layout is pure — it
 * never measures with a DOM, so the app and the server place every label at the same spot).
 */

import { SCALE, ceilDiv, floorDiv, toUnits, unitsNumber, unitsText } from "./decimal.js";

/*
 * How numbers are shown (#265 replan — one rule set over a supported range, `spec.ts`: |v| ≤ 10¹⁵, a nonzero |v| ≥ 10⁻⁹,
 * at most 9 decimals, each axis' spread at least 10⁻⁹ of its size; anything else is refused with a reason):
 * 1. A value the spec gave (table, tooltip, number card, direct label): its exact decimal — `String(v)`'s digits —
 *    with thousands separators. `formatNumber`.
 * 2. A value computed from them (a stack's total, a donut's total): added up exactly in decimal units (`decimal.ts`:
 *    `0.1 + 0.2 - 0.3` is `0`), shown the same way. `formatUnits`.
 * 3. Axis ticks: round multiples `k × m × 10^e` (m ∈ 1, 2, 2.5, 5) computed in decimal units — no float rounding; the
 *    first tick at or below the smallest value, the last at or above the largest; each label the exact tick, in 만·억·조
 *    only when that reads exactly (`10,250` → `1.025만`), else in full. `niceTicks`, `alignedTicks`, `axisLabels`.
 */

/** `1234567` → `1,234,567` (digits only, no rounding). */
const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** An exact decimal text (`-1234.5`) with thousands separators (`-1,234.5`). */
function grouped(text: string): string {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(text);
  return m ? `${m[1]}${group(m[2]!)}${m[3] ?? ""}` : text;
}

/** A value as it was written (rule 1). */
export function formatNumber(v: number): string {
  if (v === 0) return "0";
  const s = String(v);
  return grouped(/e/.test(s) ? unitsText(toUnits(v)) : s);
}

/**
 * Any finite number as plain decimal text with every significant digit `String(v)` has — its exponent written out
 * (#306: `1e-13` → `0.0000000000001`, `1.5e21` → `1500000000000000000000`). For values beyond rule 1's range (a
 * finance chart or table of any finite number), never rounded.
 */
export function decimalText(v: number): string {
  const s = String(v);
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = "", exp] = m as unknown as [string, string, string, string | undefined, string];
  const digits = `${int}${frac}`;
  const point = int.length + Number(exp);
  const text =
    point <= 0
      ? `0.${"0".repeat(-point)}${digits}`
      : point >= digits.length
        ? `${digits}${"0".repeat(point - digits.length)}`
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return `${sign}${text.replace(/^0+(?=\d)/, "")}`;
}

/** `decimalText` with thousands separators (#306: a finance tooltip or table cell). */
export const exactNumber = (v: number): string => grouped(decimalText(v));

/** A computed value in decimal units (rule 2). */
export const formatUnits = (u: bigint): string => grouped(unitsText(u));

const UNITS: [number, string][] = [
  [1e12, "조"],
  [1e8, "억"],
  [1e4, "만"],
];

/** `12억 원`, `35%`, `1,200원`, `12 kg`: no space before `%` or a unit that starts with Hangul. */
export function withUnit(text: string, unit: string | undefined): string {
  if (!unit) return text;
  return /^[%‰°\p{Script=Hangul}]/u.test(unit) ? `${text}${unit}` : `${text} ${unit}`;
}

/** A value as a tooltip or the table shows it: as written, with its unit; a missing one says so. */
export const formatValue = (v: number | null | undefined, unit?: string): string =>
  v === null || v === undefined ? "값 없음" : withUnit(formatNumber(v), unit);

/** Ticks in decimal units: `units[k]` exact, `ticks[k]` its number (for positions), `text[k]` its exact decimal. */
export type Ticks = {
  lo: number;
  hi: number;
  step: number;
  ticks: number[];
  text: string[];
  units: bigint[];
};

/** The round step for about `raw` per interval, as `int × 10^exp` (int ∈ 1, 2, 25, 5): never below one unit. */
function niceStep(raw: number): { int: bigint; exp: number } {
  const e = Math.floor(Math.log10(raw));
  const f = raw / 10 ** e;
  let int: bigint;
  let exp = e;
  if (f <= 1) int = 1n;
  else if (f <= 2) int = 2n;
  else if (f <= 2.5) {
    int = 25n;
    exp = e - 1;
  } else if (f <= 5) int = 5n;
  else {
    int = 1n;
    exp = e + 1;
  }
  if (exp < -SCALE) return { int: 1n, exp: -SCALE };
  return { int, exp };
}
const stepUnits = (s: { int: bigint; exp: number }) => s.int * 10n ** BigInt(s.exp + SCALE);
/** The next round step up: 1 → 2 → 2.5 → 5 → 10. */
function nextStep(s: { int: bigint; exp: number }): { int: bigint; exp: number } {
  if (s.int === 1n) return { int: 2n, exp: s.exp };
  if (s.int === 2n) return { int: 25n, exp: s.exp - 1 };
  if (s.int === 25n) return { int: 5n, exp: s.exp + 1 };
  return { int: 1n, exp: s.exp + 1 };
}

function ticksOf(lo: bigint, step: bigint, n: number): Ticks {
  const units = Array.from({ length: n + 1 }, (_, k) => lo + BigInt(k) * step);
  const text = units.map(unitsText);
  const ticks = text.map(Number);
  return { lo: ticks[0]!, hi: ticks.at(-1)!, step: unitsNumber(step), ticks, text, units };
}

/** The domain in units: `zero` takes 0 in; a flat one becomes the 0-based axis (or 0–1 for all zeros). */
/** An end of a range: a number, or exact decimal units already (`bigint` — a stack's exact sum, #265 review 10). */
export type Bound = number | bigint;

function domain(min: Bound, max: Bound, zero: boolean): [bigint, bigint] {
  const x = typeof min === "bigint" ? min : toUnits(min, "floor");
  const y = typeof max === "bigint" ? max : toUnits(max, "ceil");
  let a = x < y ? x : y;
  let b = x < y ? y : x;
  if (zero || a === b) {
    if (a > 0n) a = 0n;
    if (b < 0n) b = 0n;
  }
  if (a === b) b = a + 10n ** BigInt(SCALE);
  return [a, b];
}

/**
 * Round ticks covering `[min, max]` with about `count` intervals (rule 3): `lo = ⌊min / step⌋ × step`,
 * `hi = ⌈max / step⌉ × step`, all in decimal units.
 */
export function niceTicks(min: Bound, max: Bound, count = 5, zero = false, room = false): Ticks {
  const [a, b] = domain(min, max, zero);
  const step = stepUnits(niceStep(unitsNumber(b - a) / Math.max(1, count)));
  let lo = floorDiv(a, step) * step;
  let hi = ceilDiv(b, step) * step;
  // `room`: a value right on an end tick gets one more step (a scatter's points never sit on the plot's edge).
  if (room && lo === a && a !== 0n) lo -= step;
  if (room && hi === b && b !== 0n) hi += step;
  return ticksOf(lo, step, Number((hi - lo) / step));
}

/**
 * Ticks for a second axis with exactly `intervals` intervals, so both axes share one pixel grid: the smallest round
 * step from which `intervals` steps reach from a multiple at or below the minimum to the maximum.
 */
export function alignedTicks(min: Bound, max: Bound, intervals: number, zero = false): Ticks {
  const [a, b] = domain(min, max, zero);
  let s = niceStep(unitsNumber(b - a) / Math.max(1, intervals));
  for (let k = 0; k < 64; k++) {
    const step = stepUnits(s);
    const lo = floorDiv(a, step) * step;
    if (lo + BigInt(intervals) * step >= b) return ticksOf(lo, step, intervals);
    s = nextStep(s);
  }
  return niceTicks(min, max, intervals, zero);
}

/** A unit that already names a magnitude (`만 원`, `억 달러`): its numbers are never compacted again ("1만만 원"). */
const scaledUnit = (unit: string | undefined) => !!unit && /^(?:천|만|백만|천만|억|조)/u.test(unit.trim());

/** `text` (an exact decimal) divided by 10^digits, still exact: `10250`, 4 → `1.025`. */
function shifted(text: string, digits: number): string {
  const neg = text.startsWith("-");
  const [int = "0", frac = ""] = (neg ? text.slice(1) : text).split(".");
  const padded = int.padStart(digits + 1, "0");
  const head = padded.slice(0, padded.length - digits).replace(/^0+(?=\d)/, "");
  const tail = `${padded.slice(padded.length - digits)}${frac}`.replace(/0+$/, "");
  const s = tail ? `${head}.${tail}` : head;
  return neg && s !== "0" ? `-${s}` : s;
}

/**
 * Exact decimals in 만·억·조 when each reads exactly with at most 3 decimals (`10,250` → `1.025만`, `20,000` → `2만`) —
 * all of them with one unit — or null (then in full).
 */
function compactAll(texts: readonly string[], unit: string | undefined): string[] | null {
  if (scaledUnit(unit)) return null;
  const top = Math.max(...texts.map((t) => Math.abs(Number(t))));
  const u = UNITS.find(([n]) => top >= n);
  if (!u) return null;
  const digits = Math.round(Math.log10(u[0]));
  const out = texts.map((t) => (Number(t) === 0 ? "0" : shifted(t, digits)));
  if (out.some((t) => (t.split(".")[1]?.length ?? 0) > 3)) return null;
  return out.map((t) => (t === "0" ? "0" : `${grouped(t)}${u[1]}`));
}

/** An axis' labels (rule 3): every tick exactly, in 만·억·조 for the whole axis when that is exact, else in full. */
export const axisLabels = (t: Ticks, unit?: string): string[] =>
  compactAll(t.text, unit) ?? t.text.map(grouped);

/** A computed headline value (a donut's total): exact, in 만·억·조 only when that is exact. */
export const formatTotal = (u: bigint, unit?: string): string =>
  compactAll([unitsText(u)], unit)?.[0] ?? formatUnits(u);

/**
 * The width of a text in a system sans font at `size` px, estimated (Hangul and CJK near a full em, Latin and digits
 * about half): enough to keep labels apart and inside the drawing. Generous rather than tight.
 */
export function textWidth(s: string, size: number): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (
      c >= 0x1100 &&
      (c <= 0x11ff ||
        (c >= 0x2e80 && c <= 0xa4cf) ||
        (c >= 0xac00 && c <= 0xd7a3) ||
        (c >= 0xf900 && c <= 0xfaff) ||
        (c >= 0xff00 && c <= 0xffef) ||
        c >= 0x1f000)
    )
      w += 0.95;
    else if (ch === " ") w += 0.3;
    else if (/[il.,:;'|!()[\]]/.test(ch)) w += 0.32;
    else if (/[MWmw%@]/.test(ch)) w += 0.85;
    else if (/[A-Z]/.test(ch)) w += 0.66;
    else w += 0.57;
  }
  return w * size;
}

/** `s` cut with "…" to fit `max` px. */
export function fitText(s: string, size: number, max: number): string {
  if (textWidth(s, size) <= max) return s;
  const chars = [...s];
  while (chars.length > 1 && textWidth(`${chars.join("")}…`, size) > max) chars.pop();
  return `${chars.join("")}…`;
}

/** `s` in lines of at most `max` px (at spaces where it can, anywhere where it must), at most `lines` of them. */
export function wrapText(s: string, size: number, max: number, lines: number): string[] {
  const out: string[] = [];
  let rest = s.trim();
  while (rest && out.length < lines) {
    if (textWidth(rest, size) <= max) {
      out.push(rest);
      rest = "";
      break;
    }
    const chars = [...rest];
    let n = 0;
    let w = 0;
    while (n < chars.length && w + textWidth(chars[n]!, size) <= max) w += textWidth(chars[n++]!, size);
    n = Math.max(1, n);
    const space = chars.slice(0, n).join("").lastIndexOf(" ");
    const cut = space > n * 0.4 ? [...chars.slice(0, n).join("").slice(0, space)].length : n;
    out.push(chars.slice(0, cut).join("").trimEnd());
    rest = chars.slice(cut).join("").trimStart();
  }
  if (rest && out.length) out[out.length - 1] = fitText(`${out.at(-1)!}${rest}`, size, max);
  return out;
}
