import { describe, expect, it } from "vitest";
import {
  Follower,
  GESTURE_MS,
  NEAR,
  bindFollower,
  keyMoves,
  movedBeyondLayout,
  wheelMoves,
  type Clock,
  type ScrollBox,
  type Surroundings,
} from "../src/chat/scroll.js";

/**
 * The thread's following (#279, spec v2): only the user moving the thread (during a gesture, beyond what a change of
 * sizes explains) or the page moving it on purpose (`release`) stops it; only the user coming back down or `toBottom`
 * starts it again. The browser's anchoring and clamping, and late scroll events of the follower's own moves, never
 * count — they stopped the following right after a send (134–380 px from the end, "↓ 맨 아래로" shown).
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

/** A thread: its content's height, its own height, and where it is scrolled to — clamped as a browser does. */
class Box extends Listeners implements ScrollBox {
  private top = 0;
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
    this.scrollTop = o.top;
  }
  /** px from its end. */
  get gap() {
    return this.height - this.top - this.client;
  }
  /** Content below the view grows (or shrinks) by `dy`: a shrink at the end clamps the view, with no event. */
  grow(dy: number) {
    this.height += dy;
    this.scrollTop = this.top;
  }
  /** Content above the view changes by `dy`: the browser's anchoring keeps what is shown, moving by as much. */
  growAbove(dy: number) {
    this.height += dy;
    this.scrollTop = this.top + dy;
  }
  /** The user (or the page) moves the view by `dy` (negative: up). */
  move(dy: number) {
    this.scrollTop = this.top + dy;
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
  const f = new Follower(box, (away) => reported.push(away), clock);
  f.toBottom();
  return { box, clock, f, away: () => reported.at(-1) ?? false };
}

describe("no input, no stopping (spec C1·C2)", () => {
  it("the recorded case: buttons go (clamped, no event), the new turn comes, anchoring's event far from the end", () => {
    const { box, f, away } = following();
    box.grow(-12); // the previous answer's buttons go while at the end: clamped, no scroll event
    box.grow(146); // the new turn, in the same frame
    box.growAbove(0);
    expect(box.gap).toBeGreaterThan(NEAR);
    f.scrolled(); // the event the browser sends then — read as the user leaving, before #279
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
    f.resized(); // the size change it came with
    expect(box.gap).toBe(0);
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

  it("a wheel turned down at the end (nothing moves) with a late event meanwhile: still following", () => {
    const { box, clock, f } = following();
    f.input(); // the wheel: a gesture
    box.grow(134);
    f.scrolled();
    expect(f.following).toBe(true);
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0); // caught up once the gesture was over
  });

  it("only moves beyond what sizes explain count: anchoring and clamping never do", () => {
    const at = (top: number, height: number, client = 600) => ({ top, height, client });
    expect(movedBeyondLayout(at(2400, 3000), at(2388, 2988))).toBe(false); // anchored by the 12 px that went above
    expect(movedBeyondLayout(at(2400, 3000), at(2400, 3134))).toBe(false); // grew below: not moved at all
    expect(movedBeyondLayout(at(2400, 3000), at(2388, 3134))).toBe(false); // both at once
    expect(movedBeyondLayout(at(2400, 3000), at(2400, 3000, 640))).toBe(false); // the thread's own height
    expect(movedBeyondLayout(at(2400, 3000), at(2100, 3000))).toBe(true); // 300 px by the user
    expect(movedBeyondLayout(at(2400, 3000), at(2280, 3024))).toBe(true); // 120 px while a line wrapped (24 px)
  });
});

describe("the user moves the thread (spec C3)", () => {
  it("a wheel up stops it: the button shows, new content never moves the view; toBottom follows again", () => {
    const { box, clock, f, away } = following();
    f.input();
    box.move(-300);
    f.scrolled();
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

  it("less than NEAR up keeps following: not pulled during the gesture, back at the end once it is over", () => {
    const { box, clock, f, away } = following();
    f.input();
    box.move(-50);
    f.scrolled();
    expect(f.following).toBe(true);
    box.grow(100);
    f.resized();
    expect(box.gap).toBe(150); // the user is not fought
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0);
    expect(away()).toBe(false);
  });

  it("a touch drag that moves it stops it; the fling after the finger lifts keeps the gesture going", () => {
    const { box, clock, f } = following();
    f.input(); // touchstart
    f.input(); // touchmove
    box.move(-40);
    f.scrolled();
    expect(f.following).toBe(true);
    box.move(-60);
    f.scrolled();
    expect(f.following).toBe(false);
    clock.tick(200); // the finger lifted; the fling goes on
    box.move(-50);
    f.scrolled();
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
    f.input();
    box.move(-500);
    f.scrolled();
    expect(f.following).toBe(false);
    f.input();
    box.move(450);
    f.scrolled();
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
  });

  it("inputs that move nothing — Tab, a press on the margin, a tap — never stop it, sizes changing meanwhile", () => {
    const { box, clock, f } = following();
    f.input(); // Tab: the focus went on in the composer
    box.growAbove(-12);
    f.scrolled();
    box.grow(200);
    f.scrolled();
    f.resized();
    expect(f.following).toBe(true);
    expect(box.gap).toBe(200); // not pulled during the gesture…
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0); // …caught up after it
    f.press(true); // a press on the thread's margin, held while the answer grows
    box.grow(300);
    f.scrolled();
    f.resized();
    expect(f.following).toBe(true);
    f.press(false);
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0);
    f.input(); // a tap
    box.grow(120);
    f.scrolled();
    expect(f.following).toBe(true);
  });

  it("scrolling keys count outside fields only; Tab anywhere; a wheel needs a vertical turn without Ctrl", () => {
    for (const k of ["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "]) {
      expect(keyMoves(k, false)).toBe(true);
      expect(keyMoves(k, true)).toBe(false); // the composer's caret
    }
    expect(keyMoves("Tab", true)).toBe(true);
    expect(keyMoves("Enter", false)).toBe(false);
    expect(keyMoves("a", false)).toBe(false);
    expect(wheelMoves({ deltaY: -100, ctrlKey: false })).toBe(true);
    expect(wheelMoves({ deltaY: 100, ctrlKey: false })).toBe(true);
    expect(wheelMoves({ deltaY: -100, ctrlKey: true })).toBe(false); // a pinch: zoom
    expect(wheelMoves({ deltaY: 0, ctrlKey: false })).toBe(false); // sideways
  });
});

describe("a mouse press (review: released outside, cancelled, the window left)", () => {
  it("holds the gesture with no timer; its release anywhere starts one, run once; disposing leaves none", () => {
    const { box, clock, f } = following();
    f.press(true);
    clock.tick(5000);
    expect(clock.pending).toBe(0);
    box.grow(400);
    f.resized();
    expect(box.gap).toBe(400); // not pulled while pressed
    f.press(false);
    expect(clock.pending).toBe(1);
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0);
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
    box.move(-30); // early: still within NEAR of the end
    f.scrolled();
    box.grow(50);
    f.resized();
    f.scrolled();
    expect(f.following).toBe(false);
    box.move(-800); // midway
    f.scrolled();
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
    box.move(-1000);
    f.scrolled();
    f.input();
    box.move(990);
    f.scrolled();
    expect(f.following).toBe(true);
    f.release();
    box.move(-1000);
    f.scrolled();
    f.toBottom();
    expect(f.following).toBe(true);
    expect(box.gap).toBe(0);
  });

  it("a release ends the gesture of the click that asked for it: the move is never taken for the user's", () => {
    const { box, f } = following();
    f.input(); // a tap on the jump button
    f.release();
    box.move(-20); // the smooth move's first steps, within NEAR
    f.scrolled();
    expect(f.following).toBe(false);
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

describe("binding (spec C5): a thread drawn again is bound again, the old one let go", () => {
  it("watches its thread and content, and lets every listener, observer and timer go when unbound", () => {
    const clock = new FakeClock();
    const s = surroundings(clock);
    const a = new Box(3000, 600);
    const aInner = {};
    const away: boolean[] = [];
    const first = bindFollower(a as unknown as HTMLElement, aInner as Element, (v) => away.push(v), s.around);
    expect(a.gap).toBe(0); // starts at the end
    a.grow(200);
    s.resize(aInner);
    expect(a.gap).toBe(0); // followed
    a.emit("wheel", { deltaY: -120, ctrlKey: false });
    expect(clock.pending).toBe(1);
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
    bindFollower(b as unknown as HTMLElement, bInner as Element, (v) => away.push(v), s.around);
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

  it("a mouse press ends on release anywhere, on cancel and when the window loses focus; touches never press", () => {
    for (const end of ["pointerup", "pointercancel", "blur"]) {
      const clock = new FakeClock();
      const s = surroundings(clock);
      const el = new Box(3000, 600);
      const inner = {};
      bindFollower(el as unknown as HTMLElement, inner as Element, () => {}, s.around);
      el.emit("pointerdown", { pointerType: "mouse" });
      el.grow(300);
      s.resize(inner);
      expect(el.gap).toBe(300); // pressed: not pulled
      s.win.emit(end);
      clock.tick(GESTURE_MS);
      expect(el.gap).toBe(0);
      expect(clock.pending).toBe(0);
    }
    const clock = new FakeClock();
    const s = surroundings(clock);
    const el = new Box(3000, 600);
    const inner = {};
    bindFollower(el as unknown as HTMLElement, inner as Element, () => {}, s.around);
    el.emit("pointerdown", { pointerType: "touch" });
    expect(clock.pending).toBe(0); // a touch's gesture comes from its touch events
  });

  it("keys: a scrolling key outside a field opens a gesture, inside one it does not; Tab does", () => {
    const clock = new FakeClock();
    const s = surroundings(clock);
    const el = new Box(3000, 600);
    bindFollower(el as unknown as HTMLElement, {} as Element, () => {}, s.around);
    const field = { matches: (sel: string) => sel.includes("textarea") };
    s.doc.emit("keydown", { key: "ArrowUp", target: field });
    expect(clock.pending).toBe(0);
    s.doc.emit("keydown", { key: "PageUp", target: { matches: () => false } });
    expect(clock.pending).toBe(1);
    clock.tick(GESTURE_MS);
    s.doc.emit("keydown", { key: "Tab", target: field });
    expect(clock.pending).toBe(1);
  });
});
