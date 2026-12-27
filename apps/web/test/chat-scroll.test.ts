import { describe, expect, it } from "vitest";
import {
  CLICK_MS,
  Follower,
  GESTURE_MS,
  LOOSE_MS,
  NEAR,
  REAL,
  SLIP,
  ThreadBinding,
  bindFollower,
  keyWay,
  threadBox,
  wheelWay,
  type Clock,
  type Mark,
  type ScrollBox,
  type Surroundings,
  type Way,
} from "../src/chat/scroll.js";

/**
 * The thread's following (#279, spec v2) as one model (scroll.ts `Follower`): movement is counted only where the scroll
 * position and the content on screen agree (never a change of height; never a clamp at the end); movement with no
 * input is loose until an input takes it; a gesture's rise over SLIP (ending more than SLIP from the bottom) stops the
 * following, its way down — over SLIP ending within NEAR, or any ending within SLIP — starts it again (#485);
 * following, every change of size brings the thread to its end at once unless the user's real move up is under way. Each review finding is a case below; the seeded walks at the
 * end put them together in every combination.
 */

/** Something events are added to and taken off (counted, to see that a let-go thread keeps none). */
class Listeners {
  private readonly on = new Map<string, Set<(e: unknown) => void>>();
  addEventListener(type: string, fn: (e: unknown) => void) {
    if (!this.on.has(type)) this.on.set(type, new Set());
    this.on.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.on.get(type)?.delete(fn);
  }
  emit(type: string, e: object = {}) {
    for (const fn of [...(this.on.get(type) ?? [])]) fn(e);
  }
  count() {
    return [...this.on.values()].reduce((n, s) => n + s.size, 0);
  }
}

/**
 * A thread: its content's height, its own height, where it is scrolled to (clamped as a browser does), and the piece
 * the follower watches — the one at its top edge when it last looked, placed in the content, so its place on screen is
 * that minus the scroll. What can change: the user's scroll (`move`); content below the piece (`grow`: a shrink at the
 * end clamps the scroll); content above the browser's anchor (`growAbove`: anchoring moves the scroll with it); content
 * between the anchor and the piece (`shift`: the piece moves, the scroll does not); the thread's own height
 * (`stretch`); the piece replaced (`replace`: found again by its key, maybe a few px off; `drop`: nothing in its place).
 */
class Box extends Listeners implements ScrollBox {
  private top = 0;
  private piece = 0;
  private gone = false;
  /** The follower's own moves to the end. */
  pulls = 0;
  constructor(
    public height: number,
    public client: number,
  ) {
    super();
  }
  get scrollTop() {
    return this.top;
  }
  set scrollTop(v: number) {
    this.top = Math.max(0, Math.min(v, this.height - this.client));
  }
  get scrollHeight() {
    return this.height;
  }
  get clientHeight() {
    return this.client;
  }
  scrollTo(o: { top: number }) {
    this.pulls++;
    this.scrollTop = o.top;
  }
  mark(): Mark {
    this.piece = this.top;
    this.gone = false;
    return () => (this.gone ? null : this.piece - this.top);
  }
  /** px from its end. */
  get gap() {
    return this.height - this.top - this.client;
  }
  /** The user moves the view by `dy` (negative: up); how far it went. */
  move(dy: number) {
    const t = this.top;
    this.scrollTop = t + dy;
    return this.top - t;
  }
  grow(dy: number) {
    this.height += dy;
    this.scrollTop = this.top;
  }
  growAbove(dy: number) {
    this.height += dy;
    this.piece += dy;
    this.scrollTop = this.top + dy;
  }
  shift(dy: number) {
    this.height += dy;
    this.piece += dy;
    this.scrollTop = this.top;
  }
  stretch(dy: number) {
    this.client += dy;
    this.scrollTop = this.top;
  }
  replace(dy = 0) {
    this.piece += dy;
  }
  drop() {
    this.gone = true;
  }
}

/** Time the test moves by hand, with its timers. */
class FakeClock implements Clock {
  t = 0;
  private readonly jobs = new Map<number, { at: number; run: () => void }>();
  private last = 0;
  now() {
    return this.t;
  }
  later(run: () => void, ms: number) {
    this.jobs.set(++this.last, { at: this.t + ms, run });
    return this.last;
  }
  cancel(handle: unknown) {
    this.jobs.delete(handle as number);
  }
  /** On by `ms`, running what falls due in order. */
  tick(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = [...this.jobs.entries()]
        .filter(([, j]) => j.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.jobs.delete(due[0]);
      this.t = due[1].at;
      due[1].run();
    }
    this.t = end;
  }
  get pending() {
    return this.jobs.size;
  }
}

function following(height = 3000, client = 600) {
  const box = new Box(height, client);
  const clock = new FakeClock();
  const reported: boolean[] = [];
  let told = 0;
  const f = new Follower(
    box,
    (away) => reported.push(away),
    clock,
    () => told++,
  );
  f.toBottom();
  return { box, clock, f, away: () => reported.at(-1) ?? false, told: () => told };
}

/** The user scrolls by `dy` in `steps` scroll events (negative: up). */
function scroll(box: Box, f: Follower, dy: number, steps = 1) {
  for (let i = 0; i < steps; i++) {
    box.move(dy / steps);
    f.scrolled();
  }
}

describe("no input: nothing stops it (spec C1·C2)", () => {
  it("the recorded case, each change seen by the observer: the buttons go (clamped), the new turn comes, anchoring's late event", () => {
    const { box, f, away } = following();
    box.grow(-12); // the previous answer's buttons go while at the end: clamped
    f.resized();
    box.grow(146); // the new turn
    f.resized();
    f.scrolled(); // anchoring's event — read as the user leaving, before #279
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
    expect(box.gap).toBe(0);
  });

  it("…the new turn come before the observer saw the clamp (a layout forced between): a loose 12 px — followed at once", () => {
    const { box, clock, f, away } = following();
    box.grow(-12);
    box.grow(146);
    f.scrolled();
    f.resized();
    expect(box.gap).toBe(0); // a loose move up of SLIP or less never holds the thread
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
    clock.tick(LOOSE_MS);
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
  });

  it("a scroll no input made, with nothing changing size, is never undone — the next change of size brings the thread down", () => {
    const { box, clock, f, away } = following();
    box.move(-300); // the browser's find, a screen reader
    f.scrolled();
    clock.tick(GESTURE_MS * 3);
    expect(box.gap).toBe(300);
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
    box.grow(20);
    f.resized();
    expect(box.gap).toBe(0);
  });

  it("a loose move up past NEAR is held for an input up to LOOSE_MS; none comes: at the end, still following", () => {
    const { box, clock, f, away } = following();
    box.move(-300); // a scroll with no input (the browser's find, a screen reader)
    f.scrolled();
    box.grow(50);
    f.resized();
    expect(box.gap).toBe(350); // kept a moment: an input would make it the user's
    expect(f.following).toBe(true);
    clock.tick(LOOSE_MS);
    expect(box.gap).toBe(0);
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
  });

  it("late scroll events of its own move, read after more content came (134 / 380 / 1000 px), change nothing", () => {
    const { box, f, away } = following();
    for (const dy of [134, 380, 1000]) {
      box.grow(dy);
      f.scrolled();
      expect(f.following).toBe(true);
      expect(away()).toBe(false);
      f.resized();
      expect(box.gap).toBe(0);
    }
  });

  it("the thread's own height changing at the end (a banner, the composer): clamped or followed, never the user's", () => {
    const { box, f, away } = following();
    box.stretch(50);
    f.resized();
    box.stretch(-90);
    f.resized();
    expect(box.gap).toBe(0);
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
  });
});

describe("the user moves it up: it stops (spec C3)", () => {
  it("a wheel up stops it: the button shows, new content never moves the view; toBottom follows again", () => {
    const { box, clock, f, away } = following();
    f.input("up");
    scroll(box, f, -300, 6);
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
    const top = box.scrollTop;
    box.grow(500);
    f.resized();
    clock.tick(GESTURE_MS);
    box.grow(500);
    f.resized();
    expect(box.scrollTop).toBe(top);
    f.toBottom();
    expect(f.following).toBe(true);
    expect(box.gap).toBe(0);
    expect(away()).toBe(false);
  });

  const ORDERS: Record<string, (b: Box, f: Follower) => void> = {
    "its input, then its scroll": (b, f) => {
      f.input("up", true);
      b.move(-300);
      f.scrolled();
    },
    "scrolled before its input is handled (the browser first)": (b, f) => {
      b.move(-300);
      f.input("up", true);
      f.scrolled();
    },
    "its scroll event before its input": (b, f) => {
      b.move(-300);
      f.scrolled();
      f.input("up", true);
    },
    "the observer between its scroll and its input": (b, f) => {
      b.move(-300);
      f.resized();
      f.input("up", true);
      f.scrolled();
    },
    "the observer, with the answer grown, between its scroll and its input": (b, f) => {
      b.move(-300);
      b.grow(24);
      f.resized();
      f.input("up", true);
      f.scrolled();
    },
  };
  for (const [name, turn] of Object.entries(ORDERS))
    it(`one wheel turn of 300 px — ${name} (review r2): stopped, never pulled back`, () => {
      const { box, clock, f, away } = following();
      const pulls = box.pulls;
      turn(box, f);
      expect(f.following).toBe(false);
      expect(away()).toBe(true);
      clock.tick(GESTURE_MS * 2);
      expect(box.gap).toBeGreaterThanOrEqual(300);
      expect(box.pulls).toBe(pulls);
    });

  for (const sizeFirst of [false, true])
    for (const grows of [400, 24])
      it(`300 px up while the content below grows ${grows} px — ${sizeFirst ? "the size change" : "the scroll event"} first (review r1 #1)`, () => {
        const { box, clock, f, away } = following();
        f.input("up");
        box.move(-300);
        if (sizeFirst) {
          box.grow(grows);
          f.resized();
          f.scrolled();
        } else {
          f.scrolled();
          box.grow(grows);
          f.resized();
        }
        expect(f.following).toBe(false);
        expect(away()).toBe(true);
        clock.tick(GESTURE_MS * 2);
        expect(box.gap).toBeGreaterThan(300);
      });

  it("back at the end, then up again at once — same gesture, another device, the answer grown between: stopped again (review r2 #a)", () => {
    const { box, clock, f, away } = following();
    f.input("up");
    scroll(box, f, -300, 3);
    expect(f.following).toBe(false);
    f.input("down");
    scroll(box, f, 300, 3);
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
    clock.tick(50);
    f.input("up");
    scroll(box, f, -300, 3);
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
    // Down again, the answer grows (followed), and the scrollbar takes it up.
    f.input("down");
    scroll(box, f, 300, 2);
    expect(f.following).toBe(true);
    box.grow(100);
    f.resized();
    expect(box.gap).toBe(0);
    f.press(true);
    scroll(box, f, -300, 12);
    f.press(false);
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
  });

  for (const second of ["the scrollbar", "a finger"] as const)
    it(`an input saying "down", then within 300 ms ${second} moves it up: stopped (review r2 #b)`, () => {
      const { box, clock, f, away } = following();
      f.input("down"); // a wheel's turn down, PageDown: nothing to move at the end
      clock.tick(100);
      if (second === "the scrollbar") f.press(true);
      else f.touch(true);
      for (let i = 0; i < 10; i++) {
        if (second === "a finger") f.input(null, true); // touchmove
        box.move(-30);
        f.scrolled();
      }
      if (second === "the scrollbar") f.press(false);
      else f.touch(false);
      expect(f.following).toBe(false);
      expect(away()).toBe(true);
    });

  for (const how of ["nothing in its place", "found again by its key, 6 px lower"] as const)
    it(`the piece watched replaced at the last move up — ${how}: still the user's (review r2 #c)`, () => {
      const { box, clock, f, away } = following();
      f.input("up");
      scroll(box, f, -50);
      box.move(-250);
      // The long request's bubble replaced by its message while it moves; nothing moves after it.
      if (how === "nothing in its place") box.drop();
      else box.replace(6);
      f.scrolled();
      expect(f.following).toBe(false);
      expect(away()).toBe(true);
      clock.tick(GESTURE_MS * 2);
      expect(box.gap).toBe(300);
    });

  it("fractions add up, no event dropped (review r2 #d): 0.4 px and 0.375 px steps stop it past SLIP (#485; NEAR before)", () => {
    const a = following();
    a.f.input("up");
    let steps = 0;
    while (a.f.following && steps < 750) {
      a.box.move(-0.4);
      a.f.scrolled();
      steps++;
    }
    expect(a.f.following).toBe(false);
    expect(steps).toBeGreaterThanOrEqual(40);
    expect(steps).toBeLessThanOrEqual(42);
    expect(a.away()).toBe(false); // the button: only past NEAR
    scroll(a.box, a.f, -80, 200);
    expect(a.away()).toBe(true);
    const b = following();
    b.f.input("up");
    steps = 0;
    while (b.f.following && steps < 750) {
      b.box.move(-0.375);
      b.f.scrolled();
      steps++;
    }
    expect(steps).toBe(43); // 16.125 px: the first step past SLIP
  });

  it("…and back down by a 0.375 px step from 80.375 to 80 px in a new gesture: still stopped (#485; followed again before), the button gone — back once the answer grows", () => {
    const { box, clock, f, away } = following();
    f.input("up");
    scroll(box, f, -300, 3);
    f.input("down");
    scroll(box, f, 300 - (NEAR + 0.375));
    expect(box.gap).toBe(NEAR + 0.375);
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
    clock.tick(GESTURE_MS * 2);
    f.input("down");
    scroll(box, f, 0.375);
    expect(box.gap).toBe(NEAR);
    expect(f.following).toBe(false);
    expect(away()).toBe(false);
    clock.tick(GESTURE_MS * 2);
    box.grow(100);
    f.resized();
    expect(box.gap).toBe(NEAR + 100); // the place kept
    expect(away()).toBe(true);
  });

  it("following again where it was not at its lowest (the content shrank below it): the next move up counts from there", () => {
    const { box, f } = following();
    f.input("up");
    scroll(box, f, -200);
    expect(f.following).toBe(false);
    f.input("down");
    scroll(box, f, 110); // 90 px from the end: still up there
    scroll(box, f, -5); // a little back up: 95 px
    box.grow(-20); // the content below shrinks: 75 px, within NEAR after the user's way down
    f.resized();
    expect(f.following).toBe(true);
    f.input("up");
    scroll(box, f, -SLIP, 4); // SLIP from where it followed again, 5 more from its lowest: still following
    expect(f.following).toBe(true);
    scroll(box, f, -1);
    expect(f.following).toBe(false);
  });

  it("300 px up in 1 px steps stops it; coming back from 81 to 80 px starts it again, the button gone with it (review r1 #3)", () => {
    const { box, f, away } = following();
    f.input("up");
    scroll(box, f, -300, 300);
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
    f.input("down");
    scroll(box, f, 300 - (NEAR + 1), 300 - (NEAR + 1));
    expect(box.gap).toBe(NEAR + 1);
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
    scroll(box, f, 1);
    expect(box.gap).toBe(NEAR);
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
  });

  it("SLIP or less up keeps following (#485; less than NEAR before): held while that move goes on, at the end once it is over", () => {
    const { box, clock, f, away } = following();
    f.input("up");
    scroll(box, f, -10, 5);
    expect(f.following).toBe(true);
    box.grow(100);
    f.resized();
    expect(box.gap).toBe(110); // the user is not fought
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0);
    expect(away()).toBe(false);
  });

  it("a touch drag that moves it stops it; the fling after the finger lifts keeps the gesture going", () => {
    const { box, clock, f } = following();
    f.touch(true);
    f.input(null, true); // touchmove
    scroll(box, f, -10);
    expect(f.following).toBe(true);
    scroll(box, f, -30); // 40 px in all (#485; past NEAR before)
    expect(f.following).toBe(false);
    f.touch(false);
    clock.tick(200); // the finger lifted; the fling goes on
    scroll(box, f, -50);
    clock.tick(GESTURE_MS - 1);
    box.grow(200);
    f.resized();
    expect(f.following).toBe(false);
    const top = box.scrollTop;
    clock.tick(GESTURE_MS);
    expect(box.scrollTop).toBe(top);
  });

  it("back within NEAR of the end by the user: following again", () => {
    const { box, f, away } = following();
    f.input("up");
    scroll(box, f, -500, 5);
    expect(f.following).toBe(false);
    f.input("down");
    scroll(box, f, 450, 5);
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
  });

  it("scrolling keys count outside fields only, with their way; Tab anywhere, no way; a wheel needs a vertical turn", () => {
    for (const [k, way] of [
      ["PageUp", "up"],
      ["Home", "up"],
      ["ArrowUp", "up"],
      ["PageDown", "down"],
      ["End", "down"],
      ["ArrowDown", "down"],
    ] as const) {
      expect(keyWay(k, false, false)).toBe(way);
      expect(keyWay(k, false, true)).toBe(false); // the composer's caret
    }
    expect(keyWay(" ", false, false)).toBe("down");
    expect(keyWay(" ", true, false)).toBe("up");
    expect(keyWay(" ", false, true)).toBe(false);
    expect(keyWay("Tab", false, true)).toBe(null);
    expect(keyWay("Enter", false, false)).toBe(false);
    expect(wheelWay({ deltaY: -100, ctrlKey: false })).toBe("up");
    expect(wheelWay({ deltaY: 100, ctrlKey: false })).toBe("down");
    expect(wheelWay({ deltaY: -100, ctrlKey: true })).toBe(false); // a pinch: zoom
    expect(wheelWay({ deltaY: 0, ctrlKey: false })).toBe(false); // sideways
  });
});

describe("inputs that move nothing never hold it (review r2 #e)", () => {
  it("an input saying down every 250 ms while the answer grows 100 px each time: at the end after every growth", () => {
    const { box, clock, f, away } = following();
    for (let i = 0; i < 5; i++) {
      f.input("down");
      box.grow(100);
      f.resized();
      expect(box.gap).toBe(0);
      clock.tick(250);
    }
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
  });

  for (const how of ["a mouse button", "a finger"] as const)
    it(`${how} held on the thread's margin while it grows: still for a click's time (GESTURE_MS), then at the end after every growth`, () => {
      const { box, clock, f } = following();
      const down = (d: boolean) => (how === "a mouse button" ? f.press(d) : f.touch(d));
      down(true);
      box.grow(100);
      f.resized();
      expect(box.gap).toBe(100); // a click lands where it was pressed
      clock.tick(GESTURE_MS);
      expect(box.gap).toBe(0); // its time is over: caught up, though still held
      for (let i = 0; i < 4; i++) {
        box.grow(100);
        f.resized();
        expect(box.gap).toBe(0);
        clock.tick(250);
      }
      down(false);
      expect(f.following).toBe(true);
    });

  it("a click or a tap: held while down and CLICK_MS after it is let go (its click comes then), then at the end", () => {
    const { box, clock, f } = following();
    f.press(true);
    box.grow(80);
    f.resized();
    expect(box.gap).toBe(80);
    f.press(false);
    expect(box.gap).toBe(80);
    clock.tick(CLICK_MS);
    expect(box.gap).toBe(0);
    f.touch(true); // a tap
    box.grow(80);
    f.resized();
    f.touch(false);
    expect(box.gap).toBe(80);
    clock.tick(CLICK_MS);
    expect(box.gap).toBe(0);
    expect(f.following).toBe(true);
  });

  it("a finger held a while, then lifted as its gesture ends: the click's stillness outlasts the gesture", () => {
    const { box, clock, f } = following();
    f.touch(true);
    clock.tick(250);
    f.touch(false); // its stillness: until 350
    box.grow(80);
    f.resized();
    clock.tick(60); // the gesture is over at 300
    expect(box.gap).toBe(80);
    clock.tick(40); // 350: the click's time is over
    expect(box.gap).toBe(0);
    expect(f.following).toBe(true);
  });

  it("a tap right after a scroll no input made (a scroll into view): the thread does not move when the finger lifts", () => {
    const { box, clock, f } = following();
    box.move(-50);
    f.scrolled();
    const top = box.scrollTop;
    f.touch(true);
    f.touch(false); // the browser places the tap's click now, where the finger was
    expect(box.scrollTop).toBe(top);
    clock.tick(CLICK_MS);
    expect(box.scrollTop).toBe(top); // nothing changed size: nothing to follow
    box.grow(10);
    f.resized();
    expect(box.gap).toBe(0); // not the user's move: followed at the next change
    expect(f.following).toBe(true);
  });

  it("Tab, a tap, a touch that does not move — with heights changing above and below (review r1 #7): at the end at once", () => {
    const { box, clock, f, away } = following();
    f.input(); // Tab: the focus went on in the composer
    box.growAbove(-100); // above: 100 px less (anchored); below: 120 px more — 20 px more in all
    f.scrolled();
    box.grow(120);
    f.scrolled();
    f.resized();
    expect(f.following).toBe(true);
    expect(box.gap).toBe(0);
    f.touch(true); // a tap: still for its click, CLICK_MS after the finger lifts
    f.touch(false);
    clock.tick(CLICK_MS);
    box.grow(120);
    f.resized();
    expect(box.gap).toBe(0);
    expect(away()).toBe(false);
  });

  it("an input saying up holds it only until it moves, at most GESTURE_MS — dropped at once by any later input", () => {
    const { box, clock, f } = following();
    f.input("up");
    box.grow(100);
    f.resized();
    expect(box.gap).toBe(100); // its scroll starts a frame later: not pulled from under it
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0);
    f.input("up");
    box.grow(100);
    f.resized();
    expect(box.gap).toBe(100);
    f.input("down");
    box.grow(50);
    f.resized();
    expect(box.gap).toBe(0);
    f.input("up");
    f.press(true); // a click: another device, its own way — the "up" is dropped
    f.press(false);
    clock.tick(CLICK_MS); // the click's own stillness
    box.grow(50);
    f.resized();
    expect(box.gap).toBe(0);
    expect(f.following).toBe(true);
  });
});

describe("changes of size an input saying up kept back: caught up with at the next input saying down (#356 C4)", () => {
  /** Following, `px` of growth kept back by an input saying up that moved nothing (a key with the focus elsewhere). */
  const kept = (px = 140) => {
    const t = following();
    t.f.input("up");
    t.box.grow(px);
    t.f.resized();
    expect(t.box.gap).toBe(px);
    return t;
  };

  for (const [how, early] of [
    ["a key", false],
    ["a wheel's turn", true],
  ] as const)
    it(`${how} down every 250 ms, nothing growing any more: at the end at the first one, moved once`, () => {
      const { box, clock, f, away } = kept();
      const pulls = box.pulls;
      for (let i = 0; i < 6; i++) {
        f.input("down", early);
        expect(box.gap, `down ${i + 1}`).toBe(0);
        clock.tick(250);
      }
      expect(box.pulls).toBe(pulls + 1);
      expect(f.following).toBe(true);
      expect(away()).toBe(false);
    });

  for (const how of ["a mouse button", "a finger"] as const) {
    const press = (f: Follower, d: boolean) => (how === "a mouse button" ? f.press(d) : f.touch(d));
    it(`${how} down: held for its click all the same, GESTURE_MS at most`, () => {
      const { box, clock, f } = kept();
      press(f, true);
      f.input("down");
      expect(box.gap).toBe(140);
      clock.tick(GESTURE_MS - 1);
      f.input("down");
      expect(box.gap).toBe(140);
      clock.tick(1);
      expect(box.gap).toBe(0);
      press(f, false);
    });

    it(`${how} just let go: held CLICK_MS after, then at the end`, () => {
      const { box, clock, f } = kept();
      press(f, true);
      clock.tick(50);
      press(f, false);
      f.input("down");
      expect(box.gap).toBe(140);
      clock.tick(CLICK_MS - 1);
      f.input("down");
      expect(box.gap).toBe(140);
      clock.tick(1);
      expect(box.gap).toBe(0);
    });
  }

  it("a fling on its way up (SLIP or less so far — #485; less than NEAR before): never pulled from under it; at the end once it is over", () => {
    const { box, clock, f } = following();
    f.touch(true);
    f.input(null, true);
    scroll(box, f, -6);
    f.touch(false);
    clock.tick(CLICK_MS); // the tap's stillness is over: only the way up holds it now
    scroll(box, f, -6);
    box.grow(30);
    f.resized();
    expect(box.gap).toBe(42);
    f.input("down");
    expect(box.gap).toBe(42);
    scroll(box, f, -3);
    f.input("down");
    expect(box.gap).toBe(45);
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0);
    expect(f.following).toBe(true);
  });

  it("stopped with a change still kept back: inputs saying down never move it", () => {
    const { box, clock, f, away } = kept();
    scroll(box, f, -300);
    expect(f.following).toBe(false);
    const { pulls } = box;
    const top = box.scrollTop;
    for (let i = 0; i < 4; i++) {
      f.input("down");
      expect(box.scrollTop, `down ${i + 1}`).toBe(top);
      clock.tick(250);
    }
    expect(box.pulls).toBe(pulls);
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
  });

  it("nothing kept back: an input saying down moves nothing — at the end, or up from it by a scroll no input made", () => {
    const { box, clock, f } = following();
    const { pulls } = box;
    f.input("up");
    f.input("down");
    clock.tick(GESTURE_MS);
    box.move(-50); // the browser's find
    f.scrolled();
    clock.tick(LOOSE_MS);
    f.input("down");
    expect(box.gap).toBe(50);
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(50);
    expect(box.pulls).toBe(pulls);
    expect(f.following).toBe(true);
  });

  it("kept back by a move up no input made (over NEAR): a key down ends that move and catches up; a wheel's turn down makes it the user's, stopped", () => {
    for (const early of [false, true]) {
      const { box, clock, f } = following();
      box.move(-120);
      f.scrolled();
      box.grow(77);
      f.resized();
      expect(box.gap).toBe(197);
      clock.tick(10);
      f.input("down", early);
      expect(box.gap).toBe(early ? 197 : 0);
      expect(f.following).toBe(!early);
    }
  });

  it("only an input saying down: any other one drops the up, and leaves the catching up to the end of its gesture", () => {
    const { box, clock, f } = kept();
    f.input(); // Tab
    expect(box.gap).toBe(140);
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0);
  });
});

describe("the browser's changes of layout are never the user's (review r2 P2)", () => {
  for (const eventFirst of [false, true])
    it(`under an input the content shrinks at the end (clamped), then grows again${eventFirst ? " — the clamp's event first" : ""}: following, at the end`, () => {
      const { box, f, away } = following();
      f.input();
      box.grow(-100);
      if (eventFirst) f.scrolled();
      f.resized();
      box.grow(120);
      f.resized();
      f.scrolled();
      expect(f.following).toBe(true);
      expect(away()).toBe(false);
      expect(box.gap).toBe(0);
    });

  it("a change between the anchor and the piece, and anchoring, while the user moves SLIP or less (#485; less than NEAR before): only their move counts", () => {
    const { box, clock, f } = following();
    f.input("up");
    scroll(box, f, -10);
    box.shift(60); // a picture in view above the piece loads
    f.resized();
    box.growAbove(200); // older messages come in at the top
    f.resized();
    expect(f.following).toBe(true);
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0);
  });

  it("the user's move and anchoring in one frame: counted by the smaller of the two measures", () => {
    const { box, f } = following();
    f.input("up");
    box.move(-150);
    box.growAbove(50);
    f.scrolled();
    expect(f.following).toBe(false); // 100 px: the scroll position's
  });
});

describe("a mouse press (review: released outside, cancelled, the window left)", () => {
  it("holds the gesture open with no timer of its own (the click's stillness ends by itself); its release starts one, run once; disposing leaves none", () => {
    const { box, clock, f } = following();
    f.press(true);
    expect(clock.pending).toBe(1); // the click's stillness
    clock.tick(5000);
    expect(clock.pending).toBe(0);
    box.grow(400);
    f.resized();
    expect(box.gap).toBe(0); // held long, nothing moved: followed
    f.press(false);
    expect(clock.pending).toBe(2); // the gesture's end, and its click's stillness
    clock.tick(GESTURE_MS);
    expect(clock.pending).toBe(0);
    f.press(false); // a second release (pointerup, then blur): nothing more
    expect(clock.pending).toBe(0);
    f.input();
    expect(clock.pending).toBe(1);
    f.dispose();
    expect(clock.pending).toBe(0);
  });
});

describe("a move on purpose: release (spec C4)", () => {
  it("never resumed by itself — not early in the move, not with sizes changing at its start or midway", () => {
    const { box, clock, f, away } = following();
    // The jump button clicked: a mouse press and its release, then the page's own smooth move.
    f.press(true);
    f.press(false);
    f.release();
    expect(f.following).toBe(false);
    scroll(box, f, -30); // early: still within NEAR of the end
    box.grow(50);
    f.resized();
    f.scrolled();
    expect(f.following).toBe(false);
    scroll(box, f, -800); // midway
    box.grow(120);
    f.resized();
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
    clock.tick(1000);
    const top = box.scrollTop;
    box.grow(300);
    f.resized();
    expect(box.scrollTop).toBe(top);
    expect(f.following).toBe(false);
  });

  it("resumed by the user coming back down, or by toBottom", () => {
    const { box, f } = following();
    f.release();
    scroll(box, f, -1000);
    f.input("down");
    scroll(box, f, 990, 3);
    expect(f.following).toBe(true);
    f.release();
    scroll(box, f, -1000);
    f.toBottom();
    expect(f.following).toBe(true);
    expect(box.gap).toBe(0);
  });

  it("the page's move is never the user's — not that of the click that asked for it, not taken by an input during it", () => {
    const { box, f, told } = following();
    f.input(); // a tap on the jump button
    f.release();
    scroll(box, f, -20); // the smooth move's first steps, within NEAR
    expect(f.following).toBe(false);
    scroll(box, f, 25); // and back within NEAR: still the page's, not resumed
    expect(f.following).toBe(false);
    f.release();
    scroll(box, f, -500);
    f.input(); // a tap while it moves
    expect(told()).toBe(0);
    expect(f.following).toBe(false);
    f.release();
    box.move(990); // an instant jump down near the end, its event not handled yet…
    f.input(); // …when a tap comes: the jump stays the page's
    f.scrolled();
    expect(told()).toBe(0);
    expect(f.following).toBe(false);
    f.release();
    scroll(box, f, -500); // a smooth jump under way…
    f.input("up", true); // …when the wheel turns: only the wheel's own scroll is the user's
    expect(told()).toBe(0);
    box.move(-30);
    f.scrolled();
    expect(told()).toBe(1);
  });

  it("…nor when its scroll event came only after it was over: the next input starts from where the page left it", () => {
    const { box, clock, f, told } = following();
    f.release();
    box.move(-1000); // an instant jump; its event not handled within LOOSE_MS
    clock.tick(LOOSE_MS);
    f.scrolled();
    f.input(null, true); // a finger's move right after
    expect(told()).toBe(0);
    expect(f.following).toBe(false);
    box.move(-30); // the user's own move from there
    f.scrolled();
    expect(told()).toBe(1);
  });
});

describe("only a wheel's turn or a finger's move takes the scroll before it (review r2: e2e card click)", () => {
  for (const how of ["a mouse press", "a key saying up", "a finger touching down", "Tab"] as const)
    it(`a scroll no input made (the page focusing a card, a scroll into view), then ${how}: never theirs — following, no button`, () => {
      const { box, clock, f, away, told } = following();
      box.move(-300);
      f.scrolled();
      if (how === "a mouse press") f.press(true);
      else if (how === "a key saying up") f.input("up");
      else if (how === "a finger touching down") f.touch(true);
      else f.input();
      expect(f.following).toBe(true);
      expect(away()).toBe(false);
      expect(told()).toBe(0);
      if (how === "a mouse press") f.press(false);
      if (how === "a finger touching down") f.touch(false);
      clock.tick(GESTURE_MS * 2);
      box.grow(10);
      f.resized();
      expect(box.gap).toBe(0); // not the user's: followed at the next change
    });

  it("…while a wheel's turn or a finger's move right after it takes it: stopped", () => {
    for (const early of ["wheel", "finger"] as const) {
      const { box, f, away } = following();
      box.move(-300);
      f.scrolled();
      f.input(early === "wheel" ? "up" : null, true);
      expect(f.following).toBe(false);
      expect(away()).toBe(true);
    }
  });
});

/** A window, a document and a ResizeObserver of the test's own. */
function surroundings(clock: Clock) {
  const win = new Listeners();
  const doc = new Listeners();
  const watched = new Map<object, () => void>();
  const around: Surroundings = {
    win,
    doc,
    clock,
    observe: (els, onResize) => {
      for (const el of els) watched.set(el, onResize);
      return () => {
        for (const el of els) watched.delete(el);
      };
    },
  };
  return { around, win, doc, watched, resize: (el: object) => watched.get(el)?.() };
}

const asEl = (b: Box) => b as unknown as HTMLElement;

describe("binding (spec C5): a thread drawn again is bound again, the old one let go", () => {
  it("watches its thread and content, and lets every listener, observer and timer go when unbound", () => {
    const clock = new FakeClock();
    const s = surroundings(clock);
    const a = new Box(3000, 600);
    const aInner = {};
    const away: boolean[] = [];
    const first = bindFollower(asEl(a), aInner as Element, (v) => away.push(v), s.around, {}, a);
    expect(a.gap).toBe(0); // starts at the end
    a.grow(200);
    s.resize(aInner);
    expect(a.gap).toBe(0); // followed
    a.emit("wheel", { deltaY: -120, ctrlKey: false });
    expect(clock.pending).toBe(2); // its gesture, and the grace of its way up
    first.unbind();
    expect(a.count()).toBe(0);
    expect(s.win.count()).toBe(0);
    expect(s.doc.count()).toBe(0);
    expect(s.watched.size).toBe(0);
    expect(clock.pending).toBe(0);
    a.grow(500);
    a.emit("scroll");
    expect(a.gap).toBe(500); // the old thread: nothing follows it any more

    const b = new Box(4000, 600);
    const bInner = {};
    bindFollower(asEl(b), bInner as Element, (v) => away.push(v), s.around, {}, b);
    expect(b.gap).toBe(0);
    b.grow(300);
    s.resize(bInner);
    expect(b.gap).toBe(0);
    // The user's wheel on the new thread stops it.
    b.emit("wheel", { deltaY: -400, ctrlKey: false });
    b.move(-400);
    b.emit("scroll");
    expect(away.at(-1)).toBe(true);
  });

  it("a wheel's way reaches the follower: up holds the thread until it moves (at most GESTURE_MS), down never does", () => {
    const clock = new FakeClock();
    const s = surroundings(clock);
    const el = new Box(3000, 600);
    const inner = {};
    bindFollower(asEl(el), inner as Element, () => {}, s.around, {}, el);
    el.emit("wheel", { deltaY: -120, ctrlKey: false });
    el.grow(200);
    s.resize(inner);
    expect(el.gap).toBe(200);
    clock.tick(GESTURE_MS);
    expect(el.gap).toBe(0);
    el.emit("wheel", { deltaY: 120, ctrlKey: false });
    el.grow(200);
    s.resize(inner);
    expect(el.gap).toBe(0);
  });

  it("a mouse press holds its gesture until released anywhere, cancelled or the window loses focus; touches never press", () => {
    for (const end of ["pointerup", "pointercancel", "blur"]) {
      const clock = new FakeClock();
      const s = surroundings(clock);
      const el = new Box(3000, 600);
      const away: boolean[] = [];
      bindFollower(asEl(el), {} as Element, (v) => away.push(v), s.around, {}, el);
      el.emit("pointerdown", { pointerType: "mouse" });
      expect(clock.pending).toBe(1); // held open: no timer but the click's stillness
      el.move(-300); // the scrollbar dragged
      el.emit("scroll");
      expect(away.at(-1)).toBe(true);
      s.win.emit(end);
      expect(clock.pending).toBe(2); // the gesture's end, and its click's stillness
      clock.tick(GESTURE_MS);
      expect(clock.pending).toBe(0);
    }
    const clock = new FakeClock();
    const s = surroundings(clock);
    const el = new Box(3000, 600);
    bindFollower(asEl(el), {} as Element, () => {}, s.around, {}, el);
    el.emit("pointerdown", { pointerType: "touch" });
    expect(clock.pending).toBe(0); // a touch's gesture comes from its touch events
  });

  it("a finger: touching down holds the thread still for its tap until lifted; a finger's move takes the scroll just before it", () => {
    const clock = new FakeClock();
    const s = surroundings(clock);
    const el = new Box(3000, 600);
    const inner = {};
    const away: boolean[] = [];
    bindFollower(asEl(el), inner as Element, (v) => away.push(v), s.around, {}, el);
    el.emit("touchstart");
    el.grow(100);
    s.resize(inner);
    expect(el.gap).toBe(100);
    el.emit("touchend");
    expect(el.gap).toBe(100); // its tap's click comes now
    clock.tick(CLICK_MS);
    expect(el.gap).toBe(0);
    clock.tick(GESTURE_MS);
    el.move(-300); // the finger's scroll, its touchmove handled after it
    el.emit("scroll");
    expect(away.at(-1)).toBe(false);
    el.emit("touchmove");
    expect(away.at(-1)).toBe(true);
    el.emit("touchcancel");
  });

  it("keys: a scrolling key outside a field opens a gesture, inside one it does not; Tab does", () => {
    const clock = new FakeClock();
    const s = surroundings(clock);
    const el = new Box(3000, 600);
    bindFollower(asEl(el), {} as Element, () => {}, s.around, {}, el);
    const field = { matches: (sel: string) => sel.includes("textarea") };
    s.doc.emit("keydown", { key: "ArrowUp", shiftKey: false, target: field });
    expect(clock.pending).toBe(0);
    s.doc.emit("keydown", { key: "PageUp", shiftKey: false, target: { matches: () => false } });
    expect(clock.pending).toBe(2); // its gesture, and the grace of its way up
    clock.tick(GESTURE_MS);
    s.doc.emit("keydown", { key: "Tab", shiftKey: false, target: field });
    expect(clock.pending).toBe(1);
  });
});

describe("a move on purpose survives a thread drawn again (review r1 #8, r2 P2)", () => {
  /** A binding whose thread is drawn again on demand (the conversation read again after its read failed). */
  function bound() {
    const clock = new FakeClock();
    const s = surroundings(clock);
    const away: boolean[] = [];
    const binding = new ThreadBinding(
      (v) => away.push(v),
      () => s.around,
      (el) => el as unknown as Box,
    );
    let thread = new Box(3000, 600);
    let inner = {};
    binding.content(inner as HTMLElement);
    binding.scroller(asEl(thread));
    return {
      binding,
      away,
      clock,
      thread: () => thread,
      /** The thread's content changed size (the observer). */
      resize: () => s.resize(inner),
      redraw: () => {
        binding.scroller(null);
        binding.content(null);
        thread = new Box(3000, 600);
        inner = {};
        binding.content(inner as HTMLElement);
        binding.scroller(asEl(thread));
      },
    };
  }
  /** A result link's move: there (500 px from the top), made again on whatever thread is shown — once it is there. */
  const linkTo = (b: ReturnType<typeof bound>, there = () => true) => {
    let made = 0;
    const again = () => {
      if (!there()) return false;
      b.thread().scrollTop = 500;
      made++;
      return true;
    };
    b.binding.release(again);
    again();
    return () => made;
  };

  it("drawn again while the link's move stands: there again, not following, the button shown", () => {
    const b = bound();
    const made = linkTo(b);
    b.redraw();
    expect(made()).toBe(2);
    expect(b.thread().scrollTop).toBe(500);
    b.thread().grow(400);
    b.resize();
    b.thread().emit("scroll");
    expect(b.thread().scrollTop).toBe(500); // not pulled down
    expect(b.away.at(-1)).toBe(true);
  });

  it("its target there only later (drawn after the thread): at the end following meanwhile, then there", () => {
    const b = bound();
    let ready = true;
    const made = linkTo(b, () => ready);
    ready = false;
    b.redraw();
    expect(b.thread().gap).toBe(0);
    expect(b.away.at(-1)).toBe(false);
    b.thread().grow(200);
    b.resize();
    expect(b.thread().gap).toBe(0); // still not there: followed
    ready = true;
    b.thread().grow(200); // its messages drawn
    b.resize();
    expect(made()).toBe(2);
    expect(b.thread().scrollTop).toBe(500);
    expect(b.away.at(-1)).toBe(true);
    b.thread().grow(300);
    b.resize();
    expect(b.thread().scrollTop).toBe(500);
  });

  it("the user moved meanwhile, or sent: drawn again at the end, following", () => {
    const moved = bound();
    linkTo(moved);
    moved.thread().emit("wheel", { deltaY: 120, ctrlKey: false });
    moved.thread().move(100);
    moved.thread().emit("scroll");
    moved.redraw();
    expect(moved.thread().gap).toBe(0);

    const sent = bound();
    linkTo(sent);
    sent.binding.toBottom();
    sent.redraw();
    expect(sent.thread().gap).toBe(0);
  });

  it("the user's move just before the thread went — its scroll event never came, or the piece watched replaced: at the end", () => {
    for (const how of ["no event", "piece replaced"] as const) {
      const b = bound();
      const made = linkTo(b);
      b.clock.tick(LOOSE_MS); // the link's move is over
      b.thread().emit("wheel", { deltaY: -120, ctrlKey: false });
      b.thread().move(-200);
      if (how === "piece replaced") {
        b.thread().drop();
        b.thread().emit("scroll");
      }
      b.redraw();
      expect(made()).toBe(1);
      expect(b.thread().gap).toBe(0);
      expect(b.away.at(-1)).toBe(false);
    }
  });

  it("restored once, then moved by the user: a later redraw goes to the end", () => {
    const b = bound();
    linkTo(b);
    b.redraw();
    expect(b.thread().scrollTop).toBe(500);
    b.clock.tick(LOOSE_MS);
    b.thread().emit("wheel", { deltaY: -120, ctrlKey: false });
    b.thread().move(-100);
    b.thread().emit("scroll");
    b.redraw();
    expect(b.thread().gap).toBe(0);
  });

  it("its target gone from the thread drawn again: at the end, following", () => {
    const b = bound();
    b.binding.release(() => false);
    b.redraw();
    expect(b.thread().gap).toBe(0);
    expect(b.away.at(-1)).toBe(false);
  });
});

describe("threadBox: the piece watched — below the browser's anchor — found again when React replaces it", () => {
  /** Elements enough for `threadBox`: pieces stacked in a column, placed by the thread's scroll. */
  function column(sizes: { h: number; key?: string; hidden?: boolean }[], edge = 100) {
    let scroll = 0;
    const list: Piece[] = [];
    class Piece {
      connected = true;
      constructor(
        public y: number,
        public h: number,
        public key: string | undefined,
        public hidden = false,
      ) {}
      get isConnected() {
        return this.connected;
      }
      getAttribute(name: string) {
        return name === "data-key" ? (this.key ?? null) : null;
      }
      getBoundingClientRect() {
        if (this.hidden) return { top: 0, bottom: 0, width: 0, height: 0 };
        const top = edge + this.y - scroll;
        return { top, bottom: top + this.h, width: 300, height: this.h };
      }
      get previousElementSibling(): Piece | null {
        return list[list.indexOf(this) - 1] ?? null;
      }
    }
    let y = 0;
    for (const s of sizes) {
      list.push(new Piece(y, s.h, s.key, s.hidden));
      if (!s.hidden) y += s.h;
    }
    const inner = {
      get lastElementChild() {
        return list.at(-1) ?? null;
      },
      get children() {
        return list;
      },
    };
    const el = {
      getBoundingClientRect: () => ({ top: edge }),
      get scrollTop() {
        return scroll;
      },
      set scrollTop(v: number) {
        scroll = v;
      },
      scrollHeight: y,
      clientHeight: 600,
      scrollTo: () => {},
    };
    const box = threadBox(el as unknown as HTMLElement, inner as unknown as Element);
    return {
      box,
      list,
      scrollTo: (v: number) => (scroll = v),
      /** The `i`th piece replaced by a new element at its place, known by `key`. */
      replace: (i: number, key?: string) => {
        const old = list[i]!;
        old.connected = false;
        list[i] = new Piece(old.y, old.h, key);
      },
    };
  }

  it("watches the first piece at or below the thread's top edge (one reaching over it is the anchor's); hidden ones are skipped", () => {
    const c = column([{ h: 500 }, { h: 300 }, { h: 0, hidden: true }, { h: 300 }, { h: 400 }]);
    c.scrollTo(650);
    expect(c.box.mark()!()).toBe(150); // the one after the piece reaching over the edge (800–1100): 800 − 650
    c.scrollTo(800);
    expect(c.box.mark()!()).toBe(0);
    c.scrollTo(1200); // the last piece (1100–1500) reaches over the edge, none below it: that one
    expect(c.box.mark()!()).toBe(-100);
  });

  it("a bubble replaced by its message (a key shared), then by the list's message: its place still measured; no key shared: gone", () => {
    const c = column([
      { h: 500, key: "a1" },
      { h: 900, key: "tag-1" },
    ]);
    c.scrollTo(450);
    const mark = c.box.mark()!;
    expect(mark()).toBe(50);
    c.replace(1, "m2 tag-1"); // the server's answer: its message, and the send's tag
    c.scrollTo(150); // the user moved 300 px up meanwhile
    expect(mark()).toBe(350);
    c.replace(1, "m2"); // the list read again
    expect(mark()).toBe(350);
    c.replace(1, "other");
    expect(mark()).toBe(null);
  });
});

type Bound = ReturnType<typeof following>;
/** A pause after which the gesture is over. */
const REST = GESTURE_MS + 100;
/** One turn of the wheel (negative: up), its event first. */
const turn = ({ box, f }: Bound, dy: number) => {
  f.input(dy < 0 ? "up" : "down", true);
  box.move(dy);
  f.scrolled();
};
/** The answer grows (negative: gets shorter). */
const grows = ({ box, f }: Bound, dy: number) => {
  box.grow(dy);
  f.resized();
};

/**
 * One turn of the wheel by `dy` in every order its scroll, its event, the scroll event and the observer can come; the
 * answer grown by `g` before the observer.
 */
const TURNS: Record<string, (t: Bound, dy: number, g: number) => void> = {
  "input, scroll, event, observer": (t, dy, g) => {
    turn(t, dy);
    if (g) grows(t, g);
  },
  "scroll, input, event, observer": (t, dy, g) => {
    t.box.move(dy);
    t.f.input(dy < 0 ? "up" : "down", true);
    t.f.scrolled();
    if (g) grows(t, g);
  },
  "scroll, event, observer, input": (t, dy, g) => {
    t.box.move(dy);
    t.f.scrolled();
    if (g) grows(t, g);
    t.f.input(dy < 0 ? "up" : "down", true);
  },
  "scroll, observer, input, event": (t, dy, g) => {
    t.box.move(dy);
    grows(t, g);
    t.f.input(dy < 0 ? "up" : "down", true);
    t.f.scrolled();
  },
  "input, scroll, observer, event": (t, dy, g) => {
    t.f.input(dy < 0 ? "up" : "down", true);
    t.box.move(dy);
    grows(t, g);
    t.f.scrolled();
  },
};

describe("reading up a little at a time (#485): one move over SLIP stops it", () => {
  for (const [order, go] of Object.entries(TURNS))
    for (const g of [0, 24, 400]) {
      it(`C1·C5 ${order}, grown ${g}: 60 px up, a rest, 40 more — stopped at the first, the place kept, the button there`, () => {
        const t = following();
        go(t, -60, g);
        expect(t.f.following).toBe(false);
        const top = t.box.scrollTop;
        t.clock.tick(REST);
        expect(t.box.scrollTop).toBe(top);
        go(t, -40, g);
        expect(t.away()).toBe(true); // 100 px from the end at least
        t.clock.tick(REST);
        grows(t, 500);
        expect(t.box.scrollTop).toBe(top - 40);
        expect(t.away()).toBe(true);
      });

      it(`C2·C5 ${order}, grown ${g}: 2 px up 20 times, a rest after each — following, at the end once each is over`, () => {
        const t = following();
        for (let i = 0; i < 20; i++) {
          go(t, -2, g);
          t.clock.tick(REST);
          expect(t.f.following).toBe(true);
          if (g) expect(t.box.gap).toBe(0);
          grows(t, 10);
          expect(t.box.gap).toBe(0);
        }
      });

      it(`C5 ${order}, grown ${g}: followed again at 80 px, 1 px up keeps following, 17 more stop it`, () => {
        const t = following();
        turn(t, -300);
        t.clock.tick(REST);
        turn(t, 220);
        expect([t.f.following, t.box.gap]).toEqual([true, NEAR]);
        t.clock.tick(REST);
        go(t, -1, g);
        expect(t.f.following).toBe(true);
        t.clock.tick(REST);
        go(t, -17, g);
        expect(t.f.following).toBe(false);
      });
    }

  it("C1: following 80 px from the end — 1 px up, a second's rest, 40 px up: stopped, the button at once", () => {
    const t = following();
    turn(t, -300);
    turn(t, 220);
    expect([t.f.following, t.box.gap, t.away()]).toEqual([true, 80, false]);
    t.clock.tick(REST);
    turn(t, -1);
    t.clock.tick(1000);
    expect([t.f.following, t.box.gap, t.away()]).toEqual([true, 81, false]);
    turn(t, -40);
    expect([t.f.following, t.box.gap, t.away()]).toEqual([false, 121, true]);
  });

  it("C1: stopped within 80 px, the button comes with the growth that takes the end further", () => {
    const t = following();
    turn(t, -40);
    expect([t.f.following, t.away()]).toEqual([false, false]);
    grows(t, 40);
    expect([t.box.gap, t.away()]).toEqual([80, false]);
    grows(t, 1);
    expect([t.box.gap, t.away()]).toEqual([81, true]);
  });

  it("C4: 16 px up keeps following, 16.375 px stops it", () => {
    const a = following();
    turn(a, -16);
    expect(a.f.following).toBe(true);
    const b = following();
    turn(b, -16.375);
    expect(b.f.following).toBe(false);
  });

  it("C2: 2 px every 100 ms is one gesture — stopped once past 16 px", () => {
    const t = following();
    let n = 0;
    while (t.f.following && n < 50) {
      turn(t, -2);
      t.clock.tick(100);
      n++;
    }
    expect(n).toBe(9);
  });

  for (const up of [40, 55])
    it(`C2: a finger ${up} px up, 2 px back as it lifts: still stopped, the place kept`, () => {
      const t = following();
      const { box, clock, f } = t;
      f.touch(true);
      for (const dy of [...Array<number>(5).fill(-up / 5), 2]) {
        f.input(null, true);
        box.move(dy);
        f.scrolled();
      }
      f.touch(false);
      clock.tick(REST);
      expect([f.following, box.gap]).toEqual([false, up - 2]);
      grows(t, 300);
      expect(box.gap).toBe(up - 2 + 300);
    });

  it("C3: stopped, 16 px down within 80 px of the end stays stopped, 17 px follows again — after the user's move or the page's", () => {
    for (const page of [false, true])
      for (const [down, on] of [
        [16, false],
        [17, true],
      ] as const) {
        const t = following();
        if (page) {
          t.f.release();
          t.box.move(-90);
          t.f.scrolled();
        } else turn(t, -90);
        t.clock.tick(REST);
        turn(t, down);
        expect(t.f.following, `${page ? "the page's" : "the user's"}, ${down} px down`).toBe(on);
      }
  });

  it("C3: 10 px down at a time: following again only within 16 px of the end, by any move down", () => {
    const t = following();
    turn(t, -60);
    const at: number[] = [];
    while (!t.f.following && at.length < 10) {
      t.clock.tick(REST);
      turn(t, 10);
      at.push(t.box.gap);
    }
    expect(at).toEqual([50, 40, 30, 20, 10]);
    const b = following(); // the very edge
    turn(b, -17);
    b.clock.tick(REST);
    turn(b, 0.5);
    expect([b.f.following, b.box.gap]).toEqual([false, 16.5]);
    b.clock.tick(REST);
    turn(b, 0.5);
    expect([b.f.following, b.box.gap]).toEqual([true, 16]);
  });

  it("C4: a loose 12 or 16 px up is followed at once, 17 px waits for its input, LOOSE_MS at most", () => {
    for (const up of [12, 16, 17]) {
      const t = following();
      t.box.move(-up);
      t.f.scrolled();
      grows(t, 24);
      expect(t.box.gap, `${up} px`).toBe(up > SLIP ? up + 24 : 0);
      t.clock.tick(LOOSE_MS);
      expect([t.f.following, t.box.gap]).toEqual([true, 0]);
    }
  });

  it("C4: a loose 40 px kept back — a key down catches up, a wheel's turn down makes it the user's: stopped", () => {
    for (const early of [false, true]) {
      const t = following();
      t.box.move(-40);
      t.f.scrolled();
      grows(t, 24);
      expect(t.box.gap).toBe(64);
      t.f.input("down", early);
      expect([t.f.following, t.box.gap]).toEqual(early ? [false, 64] : [true, 0]);
    }
  });

  it("C5: the first 10 of 40 px seen before their input, with growth: brought down by those, stopped by the other 30", () => {
    const t = following();
    t.box.move(-10);
    grows(t, 24);
    expect(t.box.gap).toBe(0);
    turn(t, -30);
    expect([t.f.following, t.box.gap]).toEqual([false, 30]);
  });

  it("clamped to the end while held (10 px up, the content 30 px shorter), 8 px more up: 8 px from the end, still following", () => {
    const t = following();
    turn(t, -10);
    grows(t, -30);
    expect(t.box.gap).toBe(0);
    t.box.move(-8);
    t.f.scrolled();
    expect([t.f.following, t.box.gap]).toEqual([true, 8]);
    t.clock.tick(REST);
    grows(t, 50);
    expect(t.box.gap).toBe(0);
  });

  it("a change kept back, then stopped, then followed again: at the end once the gesture is over", () => {
    const t = following();
    t.f.input("up");
    grows(t, 30);
    t.box.move(-20);
    t.f.scrolled();
    expect([t.f.following, t.box.gap]).toEqual([false, 50]);
    turn(t, 20);
    expect([t.f.following, t.box.gap]).toEqual([true, 30]);
    t.clock.tick(REST);
    expect(t.box.gap).toBe(0);
  });

  it("C2: 50 px up, 2 px back, and once that gesture is over the thread gets 40 px taller: still stopped, the place kept", () => {
    const t = following();
    turn(t, -50);
    turn(t, 2);
    t.clock.tick(REST);
    const top = t.box.scrollTop;
    t.box.stretch(40);
    t.f.resized();
    expect([t.f.following, t.box.scrollTop]).toEqual([false, top]);
  });

  describe("outside the promise (the user's decisions, 2026-12-26 and 12-27): the thread goes to its end", () => {
    it("40 px up, 2 px back, and in that gesture the content below gets 30 px shorter", () => {
      const t = following();
      turn(t, -40);
      turn(t, 2);
      expect([t.f.following, t.box.gap]).toEqual([false, 38]);
      grows(t, -30);
      expect([t.f.following, t.box.gap]).toEqual([true, 0]);
    });

    it("50 px up, 2 px back, and in that gesture the thread itself gets 40 px taller", () => {
      const t = following();
      turn(t, -50);
      turn(t, 2);
      expect([t.f.following, t.box.gap]).toEqual([false, 48]);
      t.box.stretch(40);
      t.f.resized();
      expect([t.f.following, t.box.gap]).toEqual([true, 0]);
    });

    it("a wait already running: 40 px up at its 90 ms seen by the observer, the input at 110 ms — brought down before it", () => {
      const start = () => {
        const t = following();
        t.box.move(-1);
        t.f.scrolled(); // the wait: until 100 ms
        t.clock.tick(90);
        t.box.move(-40);
        return t;
      };
      const t = start();
      grows(t, 24);
      expect(t.box.gap).toBe(65);
      t.clock.tick(20);
      expect(t.box.gap).toBe(0);
      t.f.input("up", true);
      expect(t.f.following).toBe(true);
      // Its scroll event seen first starts the wait again: the input at 110 ms is in time.
      const u = start();
      u.f.scrolled();
      grows(u, 24);
      u.clock.tick(20);
      u.f.input("up", true);
      expect([u.f.following, u.box.gap]).toEqual([false, 65]);
    });

    it("18 px up, 2 px back: within 16 px of the end, followed again", () => {
      const t = following();
      turn(t, -18);
      expect(t.f.following).toBe(false);
      turn(t, 2);
      expect([t.f.following, t.box.gap]).toEqual([true, 16]);
    });

    it("an input more than LOOSE_MS after its scroll (101 ms): not the user's, brought down — at 99 ms it is in time", () => {
      for (const [late, stopped] of [
        [LOOSE_MS - 1, true],
        [LOOSE_MS + 1, false],
      ] as const) {
        const t = following();
        t.box.move(-40);
        t.f.scrolled();
        grows(t, 24);
        t.clock.tick(late);
        expect(t.box.gap, `${late} ms`).toBe(stopped ? 64 : 0);
        t.f.input("up", true);
        expect(t.f.following, `${late} ms`).toBe(!stopped);
      }
    });

    it("an input at LOOSE_MS exactly: whichever of the wait's timer and the input runs first decides", () => {
      for (const timerFirst of [true, false]) {
        const t = following();
        t.box.move(-40);
        t.f.scrolled();
        grows(t, 24);
        if (timerFirst) t.clock.tick(LOOSE_MS);
        else t.clock.t += LOOSE_MS; // the time has come, its timer has not run yet
        t.f.input("up", true);
        expect([t.f.following, t.box.gap]).toEqual(timerFirst ? [true, 0] : [false, 64]);
      }
    });

    it("a gesture lasts GESTURE_MS after its move was first seen: two a bit further apart are one when seen late", () => {
      /** Moves a bit over GESTURE_MS apart, each seen `late` ms after it was made; then the answer grows. */
      const moves = (t: Bound, late: number, dy: number, times: number) => {
        for (let i = 0; i < times; i++) {
          t.f.input(dy < 0 ? "up" : "down", true);
          t.box.move(dy);
          t.clock.tick(late);
          t.f.resized();
          t.clock.tick(GESTURE_MS + 5 - late);
        }
        grows(t, 60);
        return [t.f.following, t.box.gap];
      };
      // Up 2 px nine times: slips, each on its own; one move of 18 px when seen 10 ms late.
      expect(moves(following(), 0, -2, 9)).toEqual([true, 0]);
      expect(moves(following(), 10, -2, 9)).toEqual([false, 78]);
      // Down 10 px twice, reading 90 px up: the same, the other way.
      for (const [late, after] of [
        [0, [false, 130]],
        [10, [true, 0]],
      ] as const) {
        const t = following();
        turn(t, -90);
        t.clock.tick(REST);
        expect(moves(t, late, 10, 2), `${late} ms`).toEqual(after);
      }
    });
  });
});

/**
 * Whoever sees a move first — its scroll event, the observer, a timer falling due before the event comes — the outcome is
 * the same (review of #548): every place that moves the thread sees and judges what moved before it does.
 */
describe("one outcome whoever sees a move first (#485)", () => {
  type First = "event" | "observer" | "timer";
  const FIRST: readonly First[] = ["event", "observer", "timer"];
  /** The thread moved by `dy`, 5 ms before a timer falls due; its scroll event comes 5 ms after that when not first. */
  const seen = (t: Bound, dy: number, first: First) => {
    t.box.move(dy);
    if (first === "event") t.f.scrolled();
    if (first === "observer") t.f.resized();
    t.clock.tick(10);
    if (first !== "event") t.f.scrolled();
  };
  const state = (t: Bound) => [t.f.following, t.box.gap, t.away()];

  for (const sizeFirst of [false, true])
    it(`review ①: a fling back down, 5 + 5 + 10 px, the answer growing 8 px at the second — ${sizeFirst ? "the observer" : "the event"} first: following again`, () => {
      const t = following();
      const { box, clock, f } = t;
      turn(t, -90);
      clock.tick(REST);
      f.touch(true);
      f.input(null, true);
      box.move(5);
      f.scrolled();
      f.touch(false);
      clock.tick(80);
      box.move(5);
      if (!sizeFirst) f.scrolled();
      grows(t, 8);
      if (sizeFirst) f.scrolled();
      clock.tick(240);
      box.move(10);
      f.scrolled();
      expect(f.following).toBe(true); // 78 px from the end, 20 px down in one gesture
      grows(t, 60);
      expect(state(t)).toEqual([true, 0, false]);
    });

  for (const first of FIRST) {
    for (const by of ["the mouse button", "a finger"] as const)
      it(`review ②: ${by} down, 60 px grown at 150 ms, 40 px up at 295 ms, the stillness over at 300 — the ${first} first: stopped, the place kept`, () => {
        const t = following();
        if (by === "the mouse button") t.f.press(true);
        else t.f.touch(true);
        t.clock.tick(150);
        if (by === "a finger") t.f.input(null, true); // moved too little to scroll: its gesture goes on
        grows(t, 60);
        t.clock.tick(145);
        seen(t, -40, first);
        expect(state(t)).toEqual([false, 100, true]);
        t.clock.tick(REST);
        expect(state(t)).toEqual([false, 100, true]);
      });

    it(`a click let go, 40 px up 5 ms before its stillness is over — the ${first} first: stopped, the place kept`, () => {
      const t = following();
      t.f.press(true);
      t.f.press(false);
      t.clock.tick(50);
      grows(t, 60);
      t.clock.tick(CLICK_MS - 55);
      seen(t, -40, first);
      expect(state(t)).toEqual([false, 100, true]);
    });

    it(`an "up" that moved 10 px and back, 40 px up 5 ms before its wait is over — the ${first} first: stopped, the place kept`, () => {
      const t = following();
      t.f.input("up", true);
      t.clock.tick(50);
      scroll(t.box, t.f, -10);
      scroll(t.box, t.f, 10);
      grows(t, 60);
      expect(t.box.gap).toBe(60); // kept back: the "up" may still move it
      t.clock.tick(GESTURE_MS - 55);
      seen(t, -40, first);
      expect(state(t)).toEqual([false, 100, true]);
    });

    it(`a tap's stillness outlasting its gesture, 40 px up 5 ms before it is over, the finger's event after — the ${first} first: stopped`, () => {
      const t = following();
      t.f.touch(true);
      t.clock.tick(250);
      t.f.touch(false);
      t.clock.tick(60); // the gesture is over (300 ms), the stillness not (350 ms)
      grows(t, 60);
      expect(t.box.gap).toBe(60);
      t.clock.tick(35);
      seen(t, -40, first);
      expect(t.f.following).toBe(true); // loose: no input yet
      t.clock.tick(45);
      t.f.input(null, true);
      expect(state(t)).toEqual([false, 100, true]);
    });

    it(`a fling's 10 px up 5 ms before its gesture's end, 10 more 240 ms later — the ${first} first: one gesture, stopped`, () => {
      const t = following();
      t.f.input(null, true);
      t.clock.tick(GESTURE_MS - 5);
      seen(t, -10, first);
      t.clock.tick(230);
      t.box.move(-10);
      t.f.scrolled();
      expect(state(t)).toEqual([false, 20, false]);
    });

    it(`the same way down, 10 + 10 px — the ${first} first: following again`, () => {
      const t = following();
      turn(t, -90);
      t.clock.tick(REST);
      t.f.input(null, true);
      t.clock.tick(GESTURE_MS - 5);
      seen(t, 10, first);
      t.clock.tick(230);
      t.box.move(10);
      t.f.scrolled();
      expect(t.f.following).toBe(true);
    });
  }

  it("changes of size the user did not move in never make a gesture longer", () => {
    const changes: Record<string, (b: Box) => void> = {
      "grown below": (b) => b.grow(8),
      "grown above, anchored": (b) => b.growAbove(8),
      "grown between": (b) => b.shift(8),
      "the thread shorter": (b) => b.stretch(-8),
      "a piece drawn again": (b) => b.replace(6),
    };
    for (const [name, change] of Object.entries(changes)) {
      const t = following();
      turn(t, -10);
      for (let i = 0; i < 3; i++) {
        t.clock.tick(90);
        change(t.box);
        t.f.resized();
        t.f.scrolled();
      }
      expect(t.box.gap, name).toBeGreaterThanOrEqual(10); // held: the move up is under way
      t.clock.tick(GESTURE_MS - 270);
      expect(t.box.gap, `${name}: over, caught up`).toBe(0);
      expect(t.clock.pending, name).toBe(0);
    }
  });

  /**
   * Walks whose moves and growths are fixed and whose events come in other orders. Left out, as the order does matter there
   * by decision: a move with no input yet (its wait is made longer by its scroll event only), content getting shorter
   * or the thread taller in a gesture that came back a little, and a time within a frame of a gesture's end.
   */
  it("300 walks, the same moves and growths, their events in every order: the same end", () => {
    type Step = { wait: number; input: boolean; dy: number; grow: number; press: boolean | null };
    const ARRIVALS: Record<string, (t: Bound) => void> = {
      "event, observer": ({ f, clock }) => (f.scrolled(), f.resized(), clock.tick(10)),
      "observer, event": ({ f, clock }) => (f.resized(), f.scrolled(), clock.tick(10)),
      "observer, timers, event": ({ f, clock }) => (f.resized(), clock.tick(10), f.scrolled()),
      "timers, event, observer": ({ f, clock }) => (clock.tick(10), f.scrolled(), f.resized()),
      "timers, observer, event": ({ f, clock }) => (clock.tick(10), f.resized(), f.scrolled()),
    };
    const ends = { following: 0, stopped: 0 };
    for (let seed = 1; seed <= 300; seed++) {
      const r = seeded(seed);
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
      const mouse = r() < 0.5;
      const steps: Step[] = [];
      let down = false;
      let quiet = 1000; // since what surely made the gesture last: an input, a move up (one down may move nothing)
      for (let i = 0; i < 12; i++) {
        // No sum of these is a gesture's end (300 ms) or in the 10 ms after it; a 295 has its end before a late event.
        const wait = pick([70, 140, 250, 295, 500]);
        quiet += wait;
        const press = r() < 0.3 ? (down = !down) : null;
        if (press || (press === false && mouse)) quiet = 0; // a finger lifting is no input
        const dy = r() < 0.7 ? pick([-40, -20, -10, -6, 6, 10, 20, 40]) : 0;
        const input = !(down && mouse) && dy !== 0 && (quiet >= 296 || r() < 0.3);
        if (dy < 0 || input) quiet = 0;
        steps.push({ wait, input, dy, grow: r() < 0.5 ? pick([8, 24, 60]) : 0, press });
      }
      const outcomes = Object.entries(ARRIVALS).map(([name, arrive]) => {
        const t = following();
        for (const s of steps) {
          t.clock.tick(s.wait - 10);
          if (s.press !== null) {
            if (mouse) t.f.press(s.press);
            else t.f.touch(s.press);
          }
          if (s.input) t.f.input(null, true);
          t.box.move(s.dy);
          t.box.grow(s.grow);
          arrive(t);
        }
        t.f.press(false);
        t.f.touch(false);
        t.clock.tick(REST);
        return [name, ...state(t)];
      });
      ends[outcomes[0]![1] ? "following" : "stopped"]++;
      for (const o of outcomes) expect(o.slice(1), `walk ${seed}: ${o[0]}`).toEqual(outcomes[0]!.slice(1));
    }
    expect(Math.min(ends.following, ends.stopped)).toBeGreaterThan(50); // both ends come up
  });
});

/** A seeded random source (mulberry32): the same walks on every run. */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Device = "wheel" | "key" | "touch" | "drag";
type Order = "input first" | "scrolled first" | "event first" | "observer first";

/**
 * A walk through one thread: the browser's changes of layout (each seen by the observer, as a ResizeObserver does before
 * the next frame's), inputs of every device, user moves in every event order, time. `check` asserts what holds after
 * every step: the button shows exactly when not following and more than NEAR from the end.
 */
class Walk {
  readonly box = new Box(20_000, 600);
  readonly clock = new FakeClock();
  readonly f: Follower;
  private readonly reported: boolean[] = [];
  constructor(
    private readonly r: () => number,
    readonly name: string,
  ) {
    this.f = new Follower(this.box, (a) => this.reported.push(a), this.clock);
    this.f.toBottom();
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.r() * xs.length)]!;
  }
  chance(p: number) {
    return this.r() < p;
  }
  get away() {
    return this.reported.at(-1) ?? false;
  }
  check(what: string) {
    expect(this.away, `${this.name}: ${what} — the button`).toBe(!this.f.following && this.box.gap > NEAR);
  }
  /** The browser changes the layout; `away` keeps it from bringing the end closer (shrinks below, a taller thread). */
  layout(away = false) {
    const b = this.box;
    const kinds = away
      ? (["grow", "above", "between", "replace", "shorter"] as const)
      : (["grow", "shrink", "above", "between", "replace", "shorter", "taller"] as const);
    switch (this.pick(kinds)) {
      case "grow":
        b.grow(this.pick([12, 24, 146, 400]));
        break;
      case "shrink":
        b.grow(-this.pick([12, 30, 100]));
        break;
      case "above":
        b.growAbove(this.pick([-100, -12, 30, 200]));
        break;
      case "between":
        b.shift(away ? this.pick([20, 120]) : this.pick([-60, -12, 20, 120]));
        break;
      case "replace":
        b.replace(this.pick([0, 6, -6]));
        break;
      case "shorter":
        if (b.client > 300) b.stretch(-40);
        else b.grow(24);
        break;
      case "taller":
        if (b.client < 900) b.stretch(40);
        else b.grow(24);
        break;
    }
    if (this.chance(0.3)) this.f.scrolled(); // anchoring's or clamping's event before the observer…
    this.f.resized();
    if (this.chance(0.3)) this.f.scrolled(); // …or after it
    this.check("layout");
  }
  /** A mouse button or a finger down, since when, and when the last one was let go (a click's stillness). */
  private down: "mouse" | "finger" | null = null;
  private downAt = 0;
  private upAt = Number.NEGATIVE_INFINITY;
  /** Whether a press may hold the thread still now: down GESTURE_MS at most, and CLICK_MS after it was let go. */
  get stillHeld() {
    const now = this.clock.now();
    return (this.down !== null && now - this.downAt < GESTURE_MS) || now - this.upAt < CLICK_MS;
  }
  private press(how: "mouse" | "finger" | null) {
    if (how === this.down) return;
    if (this.down !== null) this.upAt = this.clock.now();
    if (this.down === "mouse") this.f.press(false);
    if (this.down === "finger") this.f.touch(false);
    this.down = how;
    this.downAt = this.clock.now();
    if (how === "mouse") this.f.press(true);
    if (how === "finger") this.f.touch(true);
  }
  /** An input that moves nothing: a turn or key down at the end, Tab, a tap, a click, a mouse or finger held or let go. */
  idle() {
    switch (this.pick(["down", "none", "click", "tap", "hold", "lift"] as const)) {
      case "down":
        this.f.input("down", this.chance(0.5));
        this.box.move(this.pick([40, 120])); // at the end: nothing moves
        this.f.scrolled();
        break;
      case "none":
        this.f.input();
        break;
      case "click":
        this.press("mouse");
        this.press(null);
        break;
      case "tap":
        this.press("finger");
        this.press(null);
        break;
      case "hold":
        this.press(this.pick(["mouse", "finger"] as const));
        break;
      case "lift":
        this.press(null);
        break;
    }
    this.check("an input that moves nothing");
  }
  letGo() {
    this.press(null);
  }
  /**
   * One move of the user's by `dy` with `device`, its input and events in `order` — the orders each device can make: a
   * wheel's turn or a finger's move may scroll before its event is handled, a key scrolls after it, a mouse drag after
   * its press.
   */
  step(device: Device, dy: number, order: Order) {
    const way: Way = device === "wheel" || device === "key" ? (dy < 0 ? "up" : "down") : null;
    if (device === "drag") this.press("mouse");
    if (device === "touch") this.press("finger");
    const early = device === "wheel" || device === "touch";
    const input = () => {
      if (device !== "drag") this.f.input(way, early);
    };
    if (!early) {
      input();
      this.box.move(dy);
      if (order === "observer first") this.f.resized();
      this.f.scrolled();
    } else if (order === "input first") {
      input();
      this.box.move(dy);
      this.f.scrolled();
    } else if (order === "scrolled first") {
      this.box.move(dy);
      input();
      this.f.scrolled();
    } else if (order === "event first") {
      this.box.move(dy);
      this.f.scrolled();
      input();
    } else {
      this.box.move(dy);
      this.f.resized();
      input();
      this.f.scrolled();
    }
    this.check(`${device} ${dy} (${order})`);
  }
  /** The user goes `way` by at least `total` px — devices and orders changing, the layout changing, never a pause of a gesture. */
  go(way: "up" | "down", total: number, until?: () => boolean) {
    const sign = way === "up" ? -1 : 1;
    let device = this.pick(["wheel", "key", "touch", "drag"] as const);
    let moved = 0;
    for (let i = 0; i < 400 && moved < total && !until?.(); i++) {
      if (this.chance(0.2)) {
        this.letGo();
        device = this.pick(["wheel", "key", "touch", "drag"] as const);
      }
      const order = this.pick(["input first", "scrolled first", "event first", "observer first"] as const);
      // Now and then a step back (a finger's jitter): the rest of the way counts from there.
      const back = this.chance(0.1);
      const dy = sign * (back ? -0.3 : this.pick([0.4, 1, 7.5, 24, 60, 120]));
      const before = this.box.scrollTop;
      this.step(device, dy, order);
      moved += sign * (this.box.scrollTop - before);
      if (this.chance(0.3)) this.layout(true);
      this.clock.tick(this.pick([0, 16, 50, 120]));
    }
    this.letGo();
    return moved;
  }
}

describe("every combination, as seeded walks (review r2: one model)", () => {
  const WALKS = 150;

  it("no input — the browser's changes of layout, its events, time — never stops it; at the end after every change", () => {
    for (let seed = 1; seed <= WALKS; seed++) {
      const w = new Walk(seeded(seed), `walk ${seed}`);
      for (let i = 0; i < 60; i++) {
        if (w.chance(0.1)) {
          // The buttons go and the new turn comes before the observer (a layout forced between): held a moment.
          w.box.grow(-12);
          w.box.grow(146);
          w.f.scrolled();
          w.f.resized();
          w.check("clamp and new turn in one frame");
          w.clock.tick(LOOSE_MS);
        } else w.layout();
        expect(w.box.gap, `${w.name} step ${i}`).toBe(0);
        expect(w.f.following).toBe(true);
        expect(w.away).toBe(false);
        w.clock.tick(w.pick([0, 16, 50, 400]));
      }
    }
  });

  it("inputs that move nothing, any device, mixed in — never stop it, never hold it: at the end after every change", () => {
    for (let seed = 1; seed <= WALKS; seed++) {
      const w = new Walk(seeded(seed), `walk ${seed}`);
      for (let i = 0; i < 60; i++) {
        if (w.chance(0.5)) w.idle();
        w.layout();
        // At the end at once — but for a click's stillness while a press is down (GESTURE_MS at most).
        if (!w.stillHeld) expect(w.box.gap, `${w.name} step ${i}`).toBe(0);
        expect(w.f.following).toBe(true);
        expect(w.away).toBe(false);
        w.clock.tick(w.pick([0, 16, 50, 250, 400]));
        if (!w.stillHeld) expect(w.box.gap, `${w.name} step ${i}, after`).toBe(0);
      }
    }
  });

  it("the user's move up past NEAR stops it whatever came before; what comes then never moves the thread; back within NEAR follows; up again at once stops it again", () => {
    for (let seed = 1; seed <= WALKS; seed++) {
      const w = new Walk(seeded(seed), `walk ${seed}`);
      const prelude = Math.floor(seeded(seed * 7)() * 8);
      for (let i = 0; i < prelude; i++) {
        if (w.chance(0.5)) w.idle();
        w.layout();
        w.clock.tick(w.pick([16, 250, 400]));
      }
      w.letGo();
      expect(w.go("up", 300), w.name).toBeGreaterThanOrEqual(300 - REAL);
      expect(w.f.following, `${w.name}: stopped`).toBe(false);
      expect(w.away).toBe(true);
      // Up there: the answer grows, the layout changes, time passes — the thread never moved by the follower.
      const pulls = w.box.pulls;
      for (let i = 0; i < 10; i++) {
        w.layout(true);
        w.clock.tick(w.pick([16, 50, 400]));
      }
      expect(w.box.pulls, `${w.name}: never pulled while up`).toBe(pulls);
      expect(w.f.following).toBe(false);
      // Back down by the user: following again once a move of theirs ends within NEAR.
      w.go("down", Number.POSITIVE_INFINITY, () => w.box.gap <= NEAR);
      expect(w.box.gap, `${w.name}: came down`).toBeLessThanOrEqual(NEAR);
      expect(w.f.following, `${w.name}: following again`).toBe(true);
      expect(w.away).toBe(false);
      // …and up again at once (review r2 #a).
      w.go("up", 300);
      expect(w.f.following, `${w.name}: stopped again`).toBe(false);
      expect(w.away).toBe(true);
    }
  });

  it("a move on purpose (release): the page's moves, the layout and time never resume it; the user's way down within NEAR does", () => {
    for (let seed = 1; seed <= WALKS; seed++) {
      const w = new Walk(seeded(seed), `walk ${seed}`);
      w.f.release();
      for (let i = 0; i < 12; i++) {
        // The page's move, smooth or not, either way — and the layout changing meanwhile.
        w.box.move(w.pick([-500, -60, -20, 25, 60]));
        w.f.scrolled();
        w.check("the page's move");
        if (w.chance(0.4)) w.layout(true);
        w.clock.tick(w.pick([0, 16, 50]));
        expect(w.f.following, `${w.name}: not resumed by the page's move`).toBe(false);
      }
      // Its last step ends well away from the end; then it is over.
      w.box.move(-500);
      w.f.scrolled();
      w.clock.tick(LOOSE_MS);
      expect(w.f.following).toBe(false);
      w.go("down", Number.POSITIVE_INFINITY, () => w.box.gap <= NEAR);
      expect(w.f.following, `${w.name}: following again`).toBe(true);
    }
  });
});
