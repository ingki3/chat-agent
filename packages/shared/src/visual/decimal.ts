/**
 * Exact decimal arithmetic for chart numbers (#265 replan): a number is an integer count of `10^-SCALE` units (a
 * `bigint`), read from the number's shortest decimal form (`String(v)` — what the spec wrote), so ticks, totals and
 * labels never carry binary rounding (`0.1 + 0.2 - 0.3` is `0`, a tick of `10,250` is `10,250`). Supported inputs have
 * at most 9 decimals and lie within ±10¹⁵ (`spec.ts`); 12 decimals leave room for steps finer than the inputs.
 */

export const SCALE = 12;
const TEN = 10n;
const UNIT = TEN ** BigInt(SCALE);

/** `v` as units, exactly when it has at most `SCALE` decimals; otherwise rounded down (`floor`) or up (`ceil`). */
export function toUnits(v: number, round: "floor" | "ceil" = "floor"): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(v));
  if (!m) throw new RangeError(`not a finite number: ${v}`);
  const [, sign, int, frac = "", exp = "0"] = m;
  // v = digits × 10^shift
  const digits = BigInt(`${int}${frac}`);
  const shift = Number(exp) - frac.length + SCALE;
  let u: bigint;
  if (shift >= 0) u = digits * TEN ** BigInt(shift);
  else {
    const d = TEN ** BigInt(-shift);
    u = digits / d;
    const rest = digits % d !== 0n;
    // Toward the asked side (for the number's sign).
    if (rest && ((round === "ceil" && !sign) || (round === "floor" && sign))) u += 1n;
  }
  return sign ? -u : u;
}

/** Units as the exact decimal they are: `1025000000000000` → `"1025"`, `-300000000000` → `"-0.3"`. */
export function unitsText(u: bigint): string {
  const neg = u < 0n;
  const a = neg ? -u : u;
  const int = a / UNIT;
  const frac = (a % UNIT).toString().padStart(SCALE, "0").replace(/0+$/, "");
  const s = `${int}${frac ? `.${frac}` : ""}`;
  return neg && s !== "0" ? `-${s}` : s;
}

export const unitsNumber = (u: bigint) => Number(unitsText(u));

/** The exact sum of values (`null` skipped), or null when there was none to add. */
export function exactSum(values: readonly (number | null | undefined)[]): bigint | null {
  let sum = 0n;
  let any = false;
  for (const v of values)
    if (v !== null && v !== undefined) {
      sum += toUnits(v);
      any = true;
    }
  return any ? sum : null;
}

export const floorDiv = (a: bigint, b: bigint) => {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
};
export const ceilDiv = (a: bigint, b: bigint) => {
  const q = a / b;
  return a % b !== 0n && a < 0n === b < 0n ? q + 1n : q;
};
