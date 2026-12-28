/** A table whose last body cell holds `text` (#598). */
export const inCell = (text: string) => `| a | b |\n|---|---|\n| x | ${text} |`;

/** Random whole numbers below `n`, the same ones for the same seed. */
export function rng(seed: number): (n: number) => number {
  return (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}
