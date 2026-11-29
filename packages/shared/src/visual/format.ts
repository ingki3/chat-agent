/**
 * Numbers and text measures of the answer charts (#265): Korean number formatting (thousands separators; 만·억·조 only on
 * axes that reach 10,000), units, "nice" axis ticks, and a text width estimate for layout (the layout is pure — it
 * never measures with a DOM, so the app and the server place every label at the same spot).
 */

/*
 * How numbers are shown (#265 review — one rule set):
 * 1. A value the spec gave (table, tooltip, number card, direct label): its shortest round-trip form — what `String(v)`
 *    writes, nothing rounded — with thousands separators; an exponent form keeps every significant digit
 *    (`1.234567890123456×10⁻⁷`). `formatNumber`.
 * 2. A value computed from them (a stack's total, a donut's total): first to 12 significant digits, so float noise
 *    goes (`0.1 + 0.2` → `0.3`), then as 1. `formatComputed`. Shares are rounded to 0.1% (`percent`).
 * 3. Axis ticks: `niceTicks` (round multiples of a round step), one style per axis (`axisFormatter`); a spec whose ticks
 *    cannot be made — not finite, not strictly increasing, two labels alike — is refused with a reason
 *    (`ticksProblem`), never drawn wrong.
 */

const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const sup = (n: number) =>
  String(n)
    .replace("-", "⁻")
    .replace(/\d/g, (d) => SUP[Number(d)]!);
const intl = (digits: number) =>
  new Intl.NumberFormat("ko-KR", { maximumFractionDigits: Math.max(0, Math.min(20, digits)) });

/** `1234567` → `1,234,567` (digits only, no rounding). */
const group = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Digits after the point of `v`'s shortest form: `1.234` → 3, `1.5e-7` → 8, `120` → 0. */
export function fractionDigits(v: number): number {
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(Math.abs(v)));
  if (!m) return 0;
  return Math.max(0, (m[2]?.length ?? 0) - Number(m[3] ?? 0));
}

/**
 * A value as it was written (rule 1): `String(v)` with separators — `1.234`, `-1,234,567.891`, `0.000001`; where
 * `String` writes an exponent (below 0.000001, from 10²¹), `1.234567890123456×10⁻⁷` with every digit it has.
 */
export function formatNumber(v: number): string {
  if (Object.is(v, -0) || v === 0) return "0";
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(v));
  if (!m) return String(v);
  const [, sign, int, frac, exp] = m;
  const body = `${group(int!)}${frac ? `.${frac}` : ""}`;
  return exp ? `${sign}${body}×10${sup(Number(exp))}` : `${sign}${body}`;
}

/** A computed value (rule 2): to 12 significant digits, then as written. */
export const formatComputed = (v: number): string => formatNumber(Number(v.toPrecision(12)));

/** `v / 10^exponent` as a mantissa (12 significant digits) and that power of ten: one exponent for a whole axis. */
function scientific(v: number, exponent: number): string {
  return `${formatNumber(Number((v / 10 ** exponent).toPrecision(12)))}×10${sup(exponent)}`;
}

const UNITS: [number, string][] = [
  [1e12, "조"],
  [1e8, "억"],
  [1e4, "만"],
];

/** A value with 만·억·조 (`3.5만`, `-1.2억`, two decimals at most); under 10,000 as `formatNumber`. */
export function formatCompact(v: number): string {
  const a = Math.abs(v);
  for (const [n, u] of UNITS) if (a >= n) return `${intl(2).format(v / n)}${u}`;
  return formatNumber(v);
}

/** `12억 원`, `35%`, `1,200원`, `12 kg`: no space before `%` or a unit that starts with Hangul. */
export function withUnit(text: string, unit: string | undefined): string {
  if (!unit) return text;
  return /^[%‰°\p{Script=Hangul}]/u.test(unit) ? `${text}${unit}` : `${text} ${unit}`;
}

/** A value as a tooltip or the table shows it: as written, with its unit; a missing one says so. */
export const formatValue = (v: number | null | undefined, unit?: string): string =>
  v === null || v === undefined ? "값 없음" : withUnit(formatNumber(v), unit);

export type Ticks = { lo: number; hi: number; step: number; ticks: number[] };

function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return NaN;
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return Number((nf * p).toPrecision(12));
}

/** `v` on the grid of `step`, without float noise (`0.30000000000000004` → `0.3`, `1e-22` stays `1e-22`). */
const snap = (v: number, step: number) => {
  const r = Number((Math.round(v / step) * step).toPrecision(12));
  return Object.is(r, -0) ? 0 : r;
};

/**
 * Round ticks covering `[min, max]` (about `count` intervals): `0, 20, 40 …`, `-50, 0, 50`. A flat range is widened
 * around its value; `zero` takes 0 into the range (bars and areas grow from it). Any magnitude: the grid is the
 * step's own (`1e-22` stays `1e-22`). Always `hi > lo`.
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
  // A hair of tolerance for float noise (`0.3 / 0.1`), but the ends always cover the values.
  let lo = snap(Math.floor(a / step + 1e-9) * step, step);
  if (lo > a) lo = snap(lo - step, step);
  let hi = snap(Math.ceil(b / step - 1e-9) * step, step);
  if (hi < b) hi = snap(hi + step, step);
  if (!(hi > lo)) hi = snap(lo + step, step);
  const ticks: number[] = [];
  for (let i = 0; lo + i * step <= hi + step * 1e-6 && i < 100; i++) ticks.push(snap(lo + i * step, step));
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
    let lo = snap(Math.floor(a / step + 1e-9) * step, step);
    if (lo > a) lo = snap(lo - step, step);
    if (snap(lo + intervals * step, step) >= b) {
      const ticks = Array.from({ length: intervals + 1 }, (_, i) => snap(lo + i * step, step));
      return { lo: ticks[0]!, hi: ticks.at(-1)!, step, ticks };
    }
    step = niceStep(step * 1.01);
  }
  return niceTicks(a, b, intervals, zero);
}

/** A unit that already names a magnitude (`만 원`, `억 달러`): its numbers are never compacted again ("1만만 원"). */
const scaledUnit = (unit: string | undefined) => !!unit && /^(?:천|만|백만|천만|억|조)/u.test(unit.trim());

/** A total or a headline number: compact (`3.5만`) unless the unit already carries a magnitude. */
export const formatShort = (v: number, unit?: string) => {
  const r = Number(v.toPrecision(12));
  return scaledUnit(unit) ? formatNumber(r) : formatCompact(r);
};

/**
 * One style per axis (rule 3), the first of these whose labels are all different:
 * - tiny values (under 0.0001): one power of ten for the axis (`1×10⁻²²`, `1.5×10⁻²²`);
 * - an axis reaching 10,000 whose unit names no magnitude: one of 만·억·조 for the whole axis (`0.5만, 1만, 1.5만`);
 * - each tick as written (`10,000.2`, `0.25`).
 */
export function axisFormatter(ticks: readonly number[], unit?: string): (v: number) => string {
  const finite = ticks.filter(Number.isFinite);
  const top = finite.length ? Math.max(...finite.map(Math.abs)) : 0;
  const distinct = (f: (v: number) => string) => new Set(ticks.map(f)).size === ticks.length;
  if (top > 0 && top < 1e-4) {
    const e = Math.floor(Math.log10(top));
    const f = (v: number) => (v === 0 ? "0" : scientific(v, e));
    if (distinct(f)) return f;
  } else if (!scaledUnit(unit) && top >= 1e4) {
    const [n, u] = UNITS.find(([n]) => top >= n)!;
    const two = intl(2);
    const f = (v: number) => (v === 0 ? "0" : `${two.format(v / n)}${u}`);
    if (distinct(f)) return f;
  }
  return formatNumber;
}

/**
 * Why an axis over `[min, max]` cannot be drawn, or null (rule 3): its ticks — for every tick count a layout may ask
 * for — must be finite, strictly increasing, cover the values (`hi > lo`) and read differently. Subnormal values
 * (`5e-324`) or a spread below what a double can step through fail here, and only those.
 */
export function ticksProblem(
  min: number,
  max: number,
  zero: boolean,
  unit?: string,
  /** A second axis that shares the first one's grid (`alignedTicks`): checked for every interval count too. */
  aligned = false,
): string | null {
  const lo = zero ? Math.min(min, max, 0) : Math.min(min, max);
  const hi = zero ? Math.max(min, max, 0) : Math.max(min, max);
  const valid = (t: Ticks) =>
    t.ticks.length >= 2 &&
    t.ticks.every(Number.isFinite) &&
    t.hi > t.lo &&
    t.lo <= lo &&
    t.hi >= hi &&
    t.ticks.every((v, i) => i === 0 || v > t.ticks[i - 1]!) &&
    new Set(t.ticks.map(axisFormatter(t.ticks, unit))).size === t.ticks.length;
  for (let n = aligned ? 1 : 2; n <= (aligned ? 8 : 6); n++)
    if (!valid(aligned ? alignedTicks(min, max, n, zero) : niceTicks(min, max, n, zero)))
      return "값이 너무 작거나 값끼리의 차이가 너무 작아 축 눈금을 만들 수 없어요";
  return null;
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
