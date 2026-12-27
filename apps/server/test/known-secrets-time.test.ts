import { describe, expect, it } from "vitest";
import { across, decided } from "./fixtures/across-table.js";
import { measured, ratio } from "./helpers/linear.js";

/**
 * Times compared in one run, never with the clock (#571). A file of its own: a test that counts work (`meterWork`)
 * replaces the engine's built-ins, and the code timed after it in the same process stays slower.
 */
describe("scrubContent: a table with matches across JSON syntax, timed", () => {
  it("stays linear, timed: a 0.5 MB table with 50,000 matches across syntax takes under 20× the time of one an 8th its size", async ({
    annotate,
  }) => {
    // What the count does not see (plain loops). The better of two of each, taken in turn: linear is 8×, quadratic 64×.
    const [small, big] = [across(250), across(2000)];
    expect(Buffer.byteLength(big)).toBeGreaterThan(400_000);
    const best = [Infinity, Infinity];
    for (let k = 0; k < 2; k++)
      for (const [i, table] of [small, big].entries()) {
        const t0 = performance.now();
        decided(table);
        best[i] = Math.min(best[i]!, performance.now() - t0);
      }
    const times = best[1]! / best[0]!;
    await annotate(...measured("known-secrets, 8x the table", times, 20));
    expect(times, `${best.map(Math.round).join(" → ")} ms`).toBeLessThan(20);
  });

  it("stays quick: the matches across syntax take a few times what reading the text 12 times over does", async ({
    annotate,
  }) => {
    // Slower by the same factor at every size: seen neither by the test above nor by the count in
    // known-secrets.test.ts. 2.5–4× measured, fast core or slow.
    const table = across(500);
    let seen = 0;
    const reads = () => {
      for (let r = 0; r < 12; r++) {
        const at = new Int32Array(table.length);
        const first = new Map([[97, 1]]);
        let copy = "";
        for (let i = 0; i < table.length; i++) {
          const c = table.charCodeAt(i);
          at[i] = c;
          if (first.get(c)) seen++;
          if (c === 44) copy += table.slice(i, i + 3);
        }
        seen += copy.length;
      }
    };
    const times = ratio(reads, () => decided(table), 5);
    await annotate(...measured("known-secrets, 12 plain reads", times, 8));
    expect(times).toBeLessThan(8);
    expect(seen).toBeGreaterThan(0);
  });
});
