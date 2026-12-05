import { expect, it } from "vitest";
import { followsAfterScroll } from "../src/chat/scroll.js";

/**
 * The thread follows new content until the reader scrolls away (FR-3.1). #273 PR #278 review r1: a scroll the layout
 * made — the browser clamping and anchoring the view while a reply's buttons went and the new turn came in the same
 * frame — was read as the reader leaving (the e2e's 358–380 px from the bottom).
 */
it("a scroll stops the following only when the content's height did not change; at the bottom it always follows", () => {
  // The recorded case: 801 px of content when last seen, 943 px at the scroll (the new turn), 134 px from the end.
  expect(followsAfterScroll({ follows: true, distance: 134, height: 943, lastHeight: 801 })).toBe(true);
  // The reader scrolls up: same content, away from the end.
  expect(followsAfterScroll({ follows: true, distance: 300, height: 943, lastHeight: 943 })).toBe(false);
  // Scrolled away before: a layout change never turns the following back on by itself.
  expect(followsAfterScroll({ follows: false, distance: 200, height: 990, lastHeight: 943 })).toBe(false);
  // Back at the bottom (within 80 px): following again.
  expect(followsAfterScroll({ follows: false, distance: 40, height: 990, lastHeight: 990 })).toBe(true);
});
