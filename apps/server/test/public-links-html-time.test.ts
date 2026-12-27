import { parse } from "parse5";
import { expect, it } from "vitest";
import { readHtml } from "../src/public-links/html-links.js";
import { WORST_HTML } from "./fixtures/map-link-inputs.js";
import { measured, ratio } from "./helpers/linear.js";

/**
 * Row 43's rule (#362, design v5 3.2): the worst families within 1,500 ms at the meter's limit — 1 µs a unit of work.
 * The limit was set by that time and stays; a dearer unit is seen here indirectly: the reader's time for the whole page
 * against parse5's own for the same page in the same run, not the clock (#571 — a slow machine alone passed 1,500 ms).
 * The reference is the parser under this reader with parse5's own tree: none of the reader's tree, meter or loop. A
 * slower parse5 lowers the ratio and can hide a slower reader (its version is pinned; docs/decisions/isolation.md).
 * Where reading stops at 512 KiB:
 * `row 43` in public-links-location.test.ts. A file of its own: no test before it changes the times (ops.md 57.4).
 */
const sink = { attribute: () => {}, text: () => {} };

// Smaller pages of the same four, under the limit: both read all of them (parse5 has no limit — the third at 512 KiB
// would make it 625 million elements).
it.for([
  ["a long attribute", WORST_HTML.title(7_000), 2.2, 21],
  ["64 attributes", WORST_HTML.attributes(7_000), 2.2, 21],
  ["5,000 formatting elements opened again in each of 6 paragraphs", WORST_HTML.distinct(5_000, 6), 2.2, 21],
  ["four formatting elements a paragraph", WORST_HTML.four(8_000), 3, 7],
] as const)(
  "row 43: %s — read in a few times parse5's own time",
  async ([what, page, limit, pairs], { annotate }) => {
    const whole = readHtml(page, sink);
    expect(whole.capped).toBe(false);
    expect(whole.work).toBeGreaterThan(50_000);
    const times = ratio(
      () => parse(page),
      () => readHtml(page, sink),
      pairs,
    );
    await annotate(...measured(`row 43, ${what}`, times, limit));
    expect(times).toBeLessThan(limit);
  },
);
