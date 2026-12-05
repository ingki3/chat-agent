import { expect, it } from "vitest";
import { Follower, followsAfterScroll } from "../src/chat/scroll.js";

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

/** A scrolling element as the browser keeps it: the view clamped to the content, moves by code or by the layout. */
class Box {
  scrollTop = 0;
  constructor(
    public scrollHeight: number,
    public clientHeight = 500,
  ) {}
  scrollTo(o: { top: number }) {
    this.scrollTop = Math.max(0, Math.min(o.top, this.scrollHeight - this.clientHeight));
  }
}

it("review r2: a cached conversation opened at a result link — the jump made in the mount's frame stays", () => {
  const el = new Box(5500);
  const away: boolean[] = [];
  const f = new Follower(el, (a) => away.push(a));
  // Mounted with the messages already there: to the end (5000)…
  f.start();
  expect(el.scrollTop).toBe(5000);
  // …and, in the same frame, the result link's `scrollIntoView` up to its message; then the one scroll event.
  el.scrollTop = 120;
  f.scrolled();
  expect([el.scrollTop, f.follows, away.at(-1)]).toEqual([120, false, true]);
  // An older page or the reply's growth afterwards never takes the reader away from it.
  el.scrollHeight = 5800;
  f.resized();
  expect(el.scrollTop).toBe(120);
});

it("the reader scrolled up while tokens come: the place is kept; at the end it follows again", () => {
  const el = new Box(3000);
  const f = new Follower(el, () => {});
  f.start();
  el.scrollTop = 1000;
  f.scrolled();
  for (let i = 0; i < 5; i++) {
    el.scrollHeight += 40;
    f.resized();
  }
  expect([el.scrollTop, f.follows]).toEqual([1000, false]);
  f.toBottom();
  el.scrollHeight += 40;
  f.resized();
  expect([el.scrollTop, f.follows]).toEqual([el.scrollHeight - el.clientHeight, true]);
});

it("review r1: a reply's buttons go (clamped, no event) and the new turn comes with an anchoring scroll — still following", () => {
  const el = new Box(813, 499);
  const f = new Follower(el, () => {});
  f.start();
  expect(el.scrollTop).toBe(314);
  // 12 px less content: the browser clamps the view (no scroll event); the resize is seen.
  el.scrollHeight = 801;
  el.scrollTop = 302;
  f.resized();
  // The new turn (+142 px) and the browser's anchoring move to 310 in one frame; its scroll event comes first.
  el.scrollHeight = 943;
  el.scrollTop = 310;
  f.scrolled();
  expect([f.follows, el.scrollTop]).toEqual([true, 943 - 499]);
});
