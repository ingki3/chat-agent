/**
 * Numbers and text measures of the answer charts (#265): Korean number formatting (thousands separators; 만·억·조 only on
 * axes that reach 10,000), units, "nice" axis ticks, and a text width estimate for layout (the layout is pure — it
 * never measures with a DOM, so the app and the server place every label at the same spot).
 */

const full = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 });
const small = new Intl.NumberFormat("ko-KR", { maximumSignificantDigits: 3 });

/** A value in full: `1,234.5`, `0.0123`, `-42`. */
export function formatNumber(v: number): string {
  if (v === 0) return "0";
  return Math.abs(v) < 1 ? small.format(v) : full.format(v);
}

const UNITS: [number, string][] = [
  [1e12, "조"],
  [1e8, "억"],
  [1e4, "만"],
];

/** A value with 만·억·조 (`3.5만`, `-1.2억`); under 10,000 in full. */
export function formatCompact(v: number): string {
  const a = Math.abs(v);
  for (const [n, u] of UNITS)
    if (a >= n) return `${new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 }).format(v / n)}${u}`;
  return formatNumber(v);
}

/** `12억 원`, `35%`, `1,200원`, `12 kg`: no space before `%` or a unit that starts with Hangul. */
export function withUnit(text: string, unit: string | undefined): string {
  if (!unit) return text;
  return /^[%‰°\p{Script=Hangul}]/u.test(unit) ? `${text}${unit}` : `${text} ${unit}`;
}

/** A value as a tooltip or the table shows it: in full, with its unit; a missing one says so. */
export const formatValue = (v: number | null | undefined, unit?: string): string =>
  v === null || v === undefined ? "값 없음" : withUnit(formatNumber(v), unit);

export type Ticks = { lo: number; hi: number; step: number; ticks: number[] };

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return Number((nf * p).toPrecision(12));
}

/** Digits after the point of a round step (`0.25` → 2, `2.5` → 1, `50` → 0). */
function decimalsOf(step: number): number {
  const s = String(step);
  if (s.includes("e-"))
    return Math.min(20, Number(s.split("e-")[1]) + (s.split("e-")[0]!.split(".")[1]?.length ?? 0));
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
}

const round = (v: number, d: number) => {
  const r = Number(v.toFixed(Math.min(20, d)));
  return Object.is(r, -0) ? 0 : r;
};

/**
 * Round ticks covering `[min, max]` (about `count` intervals): `0, 20, 40 …`, `-50, 0, 50`. A flat range is widened
 * around its value; `zero` takes 0 into the range (bars and areas grow from it).
 */
export function niceTicks(min: number, max: number, count = 5, zero = false): Ticks {
  let a = Math.min(min, max);
  let b = Math.max(min, max);
  if (zero) {
    a = Math.min(a, 0);
    b = Math.max(b, 0);
  }
  if (a === b) {
    const pad = a === 0 ? 1 : Math.abs(a) * 0.1;
    if (zero && a >= 0) b = a + pad;
    else if (zero && a <= 0) a = a - pad;
    else {
      a -= pad;
      b += pad;
    }
  }
  const step = niceStep((b - a) / Math.max(1, count));
  const d = decimalsOf(step);
  const lo = round(Math.floor(a / step + 1e-9) * step, d);
  const hi = round(Math.ceil(b / step - 1e-9) * step, d);
  const ticks: number[] = [];
  for (let i = 0; lo + i * step <= hi + step * 1e-6 && i < 100; i++) ticks.push(round(lo + i * step, d));
  return { lo, hi, step, ticks };
}

/**
 * Ticks for a second axis with exactly as many intervals as the first (`intervals`), so both share the grid lines:
 * the smallest round step that covers `[min, max]` from a round start.
 */
export function alignedTicks(min: number, max: number, intervals: number, zero = false): Ticks {
  let a = Math.min(min, max);
  let b = Math.max(min, max);
  if (zero) {
    a = Math.min(a, 0);
    b = Math.max(b, 0);
  }
  if (a === b) b = a + (a === 0 ? 1 : Math.abs(a) * 0.1);
  let step = niceStep((b - a) / intervals);
  for (let k = 0; k < 40; k++) {
    const lo = Math.floor(a / step + 1e-9) * step;
    if (lo + intervals * step >= b - step * 1e-9) {
      const d = decimalsOf(step);
      const ticks = Array.from({ length: intervals + 1 }, (_, i) => round(lo + i * step, d));
      return { lo: ticks[0]!, hi: ticks.at(-1)!, step, ticks };
    }
    step = niceStep(step * 1.01);
  }
  return niceTicks(a, b, intervals, zero);
}

/** A unit that already names a magnitude (`만 원`, `억 달러`): its numbers are never compacted again ("1만만 원"). */
const scaledUnit = (unit: string | undefined) => !!unit && /^(?:천|만|백만|천만|억|조)/u.test(unit.trim());

/** A total or a headline number: compact (`3.5만`) unless the unit already carries a magnitude. */
export const formatShort = (v: number, unit?: string) =>
  scaledUnit(unit) ? formatNumber(v) : formatCompact(v);

/** One style per axis: compact (만·억) when the axis reaches 10,000 (and its unit names no magnitude), else in full. */
export function axisFormatter(ticks: readonly number[], unit?: string): (v: number) => string {
  const top = Math.max(...ticks.map(Math.abs));
  if (scaledUnit(unit) || top < 1e4) return formatNumber;
  // One divisor for the whole axis (`0.5만, 1만, 1.5만`, never `5,000, 1만`).
  const [n, u] = UNITS.find(([n]) => top >= n)!;
  const f = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 });
  return (v) => (v === 0 ? "0" : `${f.format(v / n)}${u}`);
}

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
