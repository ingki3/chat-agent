/**
 * Numbers and text measures of the answer charts (#265): Korean number formatting (thousands separators; 만·억·조 only on
 * axes that reach 10,000), units, "nice" axis ticks, and a text width estimate for layout (the layout is pure — it
 * never measures with a DOM, so the app and the server place every label at the same spot).
 */

const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const sup = (n: number) =>
  String(n)
    .replace("-", "⁻")
    .replace(/\d/g, (d) => SUP[Number(d)]!);
const intl = (digits: number) =>
  new Intl.NumberFormat("ko-KR", { maximumFractionDigits: Math.max(0, Math.min(20, digits)) });

/** Digits after the point that write `v` as given (its shortest form): `1.234` → 3, `1.5e-7` → 8, `120` → 0. */
export function fractionDigits(v: number): number {
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(Math.abs(v)));
  if (!m) return 0;
  return Math.max(0, (m[2]?.length ?? 0) - Number(m[3] ?? 0));
}

/** `1.5×10⁻⁷`: a mantissa (up to 12 significant digits, as given) and a power of ten. */
function scientific(v: number, exponent = Math.floor(Math.log10(Math.abs(v)))): string {
  const m = Number((v / 10 ** exponent).toPrecision(12));
  return `${intl(fractionDigits(m)).format(m)}×10${sup(exponent)}`;
}

/**
 * A value as it was written (#265 review: never rounded on the way to the reader): thousands separators and every
 * decimal it has (`1.234`, `-1,234,567.891`, `0.0005`); below 0.000001 as `1.5×10⁻⁷`. Tables, tooltips and number cards
 * show this; only axis ticks and a donut's total are shortened.
 */
export function formatNumber(v: number): string {
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a < 1e-6 || a >= 1e21) return scientific(v);
  return intl(fractionDigits(v)).format(v);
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
 * Whether values spread over `[min, max]` are too close together to draw apart (a range under one part in 10⁸ of
 * their size — the twelve significant digits of a tick could not tell them apart). A flat range is fine: it is
 * widened.
 */
export function rangeTooNarrow(min: number, max: number): boolean {
  const spread = max - min;
  const size = Math.max(Math.abs(min), Math.abs(max));
  return spread > 0 && spread / size < 1e-8;
}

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
  const lo = snap(Math.floor(a / step + 1e-9) * step, step);
  let hi = snap(Math.ceil(b / step - 1e-9) * step, step);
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
    const lo = Math.floor(a / step + 1e-9) * step;
    if (lo + intervals * step >= b - step * 1e-9) {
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
export const formatShort = (v: number, unit?: string) =>
  scaledUnit(unit) ? formatNumber(v) : formatCompact(v);

/**
 * One style per axis, every tick told apart from its neighbours (#265 review):
 * - tiny values (under 0.0001): one power of ten for the axis (`1×10⁻²²`, `1.5×10⁻²²`);
 * - an axis reaching 10,000 (its unit naming no magnitude): one of 만·억·조 for the whole axis (`0.5만, 1만, 1.5만`) —
 *   unless two ticks would read the same (`10,000` and `10,000.2` are not both "1만"): then in full;
 * - otherwise in full, with as many decimals as the step has.
 */
export function axisFormatter(ticks: readonly number[], unit?: string): (v: number) => string {
  const top = Math.max(...ticks.map(Math.abs));
  const distinct = (f: (v: number) => string) => new Set(ticks.map(f)).size === new Set(ticks).size;
  if (top > 0 && top < 1e-4) {
    const e = Math.floor(Math.log10(top));
    return (v) => (v === 0 ? "0" : scientific(v, e));
  }
  const plain = intl(Math.max(0, ...ticks.map(fractionDigits)));
  const full = (v: number) => plain.format(v);
  if (scaledUnit(unit) || top < 1e4) return full;
  const [n, u] = UNITS.find(([n]) => top >= n)!;
  const two = intl(2);
  const compact = (v: number) => (v === 0 ? "0" : `${two.format(v / n)}${u}`);
  return distinct(compact) ? compact : full;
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
