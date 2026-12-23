import { describe, it } from "vitest";
import { checkVersion } from "../src/public-links/check.js";
import { markdownGrowthHalf } from "./fixtures/markdown-growth.js";
import { expectLinear } from "./helpers/linear.js";

/**
 * #362 C11 (round 12): the second half of the generated Markdown families (`fixtures/markdown-growth.ts`) — the first is
 * in `public-links-location.test.ts`. A file of its own so CI's tagged shard runs the two halves in two workers at once
 * (T5: the shard within 7:00). Over 20 s (T6): tagged `slow`.
 */
describe("in time linear in the version's size: the generated Markdown families (#362 round 10)", () => {
  const KB = 1024;
  it(
    "markdown: every generated family (block and inline marks, repeated, nested, spaced, broken) grows in proportion to the size — second half",
    { tags: ["slow"], timeout: 900_000 },
    () => {
      for (const [name, make] of markdownGrowthHalf(1))
        expectLinear(
          make,
          (content) => checkVersion({ version: 1, title: "t", kind: "markdown", content }),
          32 * KB,
          256 * KB,
          `markdown ${name}`,
          1500,
        );
    },
  );
});
