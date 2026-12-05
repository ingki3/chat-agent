import { expect, it } from "vitest";
import { followsAfterScroll } from "../src/chat/scroll.js";

/**
 * The thread follows new content until the reader scrolls away (FR-3.1). #273 PR #278 review r1: a scroll the layout
 * made — the browser clamping (no scroll event) then anchoring the view while a reply's buttons went and the new turn
 * came in the same frame — was read as the reader leaving (the e2e's 358–380 px from the bottom).
 */
it("only a view gone up stops the following; at the bottom it always follows", () => {
  // The recorded case: last seen at 302 (the follower's own resize), the anchoring scroll at 310, 134 px from the end.
  expect(followsAfterScroll({ follows: true, distance: 134, top: 310, lastTop: 302 })).toBe(true);
  // The reader scrolls up.
  expect(followsAfterScroll({ follows: true, distance: 300, top: 600, lastTop: 900 })).toBe(false);
  // The page moves to an earlier message (a result link): up, so the following stops.
  expect(followsAfterScroll({ follows: true, distance: 4000, top: 120, lastTop: 5000 })).toBe(false);
  // Scrolled away before: going down without reaching the end does not follow again.
  expect(followsAfterScroll({ follows: false, distance: 200, top: 700, lastTop: 600 })).toBe(false);
  // Back at the bottom (within 80 px): following again.
  expect(followsAfterScroll({ follows: false, distance: 40, top: 980, lastTop: 700 })).toBe(true);
});
