import { expect } from "vitest";

/**
 * Linear time, as the stored-secret checks test it (packages/shared/test/redact.test.ts `expectLinear`, the same two
 * stages): 8× the input in under 20× the time (best of three, a 10 ms floor); only when over that, the growth exponent
 * fitted over four sizes from `large / 4` to `2 × large` (least squares on log time vs log size, each size the best of
 * three runs taken interleaved) must be under 1.6 — linear code measures 0.95–1.38 there even on a loaded machine, a
 * quadratic one 2. Then `capMs` on the large input's best time (retried up to three more times when over it).
 */
export function expectLinear(
  make: (size: number) => string,
  run: (input: string) => void,
  small: number,
  large: number,
  what: string,
  capMs: number,
): void {
  const time = (input: string, enough = 0) => {
    let best = Infinity;
    for (let k = 0; k < 3 && best >= enough; k++) {
      const t0 = performance.now();
      run(input);
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };
  time(make(small / 2), Infinity); // warm up: once
  const a = time(make(small));
  const b = time(make(large), Math.min(20 * Math.max(a, 10), capMs));
  if (b / Math.max(a, 10) >= 20) {
    const sizes = [large / 4, large / 2, large, 2 * large];
    const inputs = sizes.map(make);
    const best = sizes.map(() => Infinity);
    for (let r = 0; r < 3; r++)
      inputs.forEach((x, i) => {
        const t0 = performance.now();
        run(x);
        best[i] = Math.min(best[i]!, performance.now() - t0);
      });
    const xs = sizes.map(Math.log);
    const ys = best.map((t) => Math.log(Math.max(t, 1)));
    const mx = xs.reduce((p, q) => p + q, 0) / xs.length;
    const my = ys.reduce((p, q) => p + q, 0) / ys.length;
    const slope =
      xs.reduce((p, x, i) => p + (x - mx) * (ys[i]! - my), 0) / xs.reduce((p, x) => p + (x - mx) ** 2, 0);
    expect(
      slope,
      `${what}: ${Math.round(a)} ms → ${Math.round(b)} ms (${(b / Math.max(a, 10)).toFixed(1)}×), then ` +
        `${best.map((t) => Math.round(t)).join(" / ")} ms for ×¼ ×½ ×1 ×2: exponent ${slope.toFixed(2)}`,
    ).toBeLessThan(1.6);
  }
  let best = b;
  for (let k = 0; k < 3 && best >= capMs; k++) best = Math.min(best, time(make(large), capMs));
  expect(best, `${what}: ${Math.round(best)} ms`).toBeLessThan(capMs);
}
