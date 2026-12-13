import { describe, expect, it } from "vitest";
import {
  Follower,
  GESTURE_MS,
  NEAR,
  ThreadBinding,
  bindFollower,
  keyWay,
  wheelWay,
  type Clock,
  type Mark,
  type ScrollBox,
  type Surroundings,
} from "../src/chat/scroll.js";

/**
 * The thread's following (#279, spec v2). The user's movement is how far the shown content moved on screen during
 * their gesture; only that (up by more than NEAR, ending more than NEAR from the bottom, never with an input saying
 * "down") or the page's move on purpose (`release`) stops it; only a step of the user's down ending within NEAR of the
 * bottom, or `toBottom`, starts it again. The browser's anchoring and clamping, growth below, and late scroll events
 * never count — they stopped the following right after a send (134–380 px from the end, "↓ 맨 아래로" shown).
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
 * A thread: its content's height, its own height, where it is scrolled to (clamped as a browser does), and the piece of
 * content shown in its middle when a gesture starts — placed in the content, so its place on screen is that minus the
 * scroll.
 */
class Box extends Listeners implements ScrollBox {
  private top = 0;
  private piece = 0;
  private gone = false;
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
  mark(): Mark {
    this.piece = this.top + this.client / 2;
    this.gone = false;
    return () => (this.gone ? null : { top: this.piece - this.top, bottom: this.piece - this.top + 40 });
  }
  /** px from its end. */
  get gap() {
    return this.height - this.top - this.client;
  }
  /** Content below the shown piece grows (or shrinks) by `dy`: a shrink at the end clamps the view, with no event. */
  grow(dy: number) {
    this.height += dy;
    this.scrollTop = this.top;
  }
  /** Content above the shown piece changes by `dy`: the browser's anchoring keeps what is shown, moving by as much. */
  growAbove(dy: number) {
    this.height += dy;
    this.piece += dy;
    this.scrollTop = this.top + dy;
  }
  /** The user moves the view by `dy` (negative: up). */
  move(dy: number) {
    this.scrollTop = this.top + dy;
  }
  /** The watched piece is replaced (a bubble by its message). */
  replace() {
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
  const f = new Follower(box, (away) => reported.push(away), clock);
  f.toBottom();
  return { box, clock, f, away: () => reported.at(-1) ?? false };
}

/** The user scrolls by `dy` in `steps` scroll events (negative: up). */
function scroll(box: Box, f: Follower, dy: number, steps = 1) {
  for (let i = 0; i < steps; i++) {
    box.move(dy / steps);
    f.scrolled();
  }
}

describe("no input, no stopping (spec C1·C2)", () => {
  it("the recorded case: buttons go (clamped, no event), the new turn comes, anchoring's event far from the end", () => {
    const { box, f, away } = following();
    box.grow(-12); // the previous answer's buttons go while at the end: clamped, no scroll event
    box.grow(146); // the new turn, in the same frame
    expect(box.gap).toBeGreaterThan(NEAR);
    f.scrolled(); // the event the browser sends then — read as the user leaving, before #279
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
    f.resized();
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
});

describe("the user moves the thread (spec C3)", () => {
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

  it("a wheel's scroll applied before its event comes (the browser scrolls first): still the user's", () => {
    const { box, f, away } = following();
    box.move(-300); // the compositor moved the view…
    f.input("up"); // …then the wheel's event, in the next frame
    f.scrolled();
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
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
        expect(box.gap).toBeGreaterThan(300); // never pulled back to the end
      });

  it("a wheel down at the end never stops it — the answer grows 200 px meanwhile, the view goes 60 px down (review r1 #2)", () => {
    const { box, clock, f, away } = following();
    f.input("down");
    box.grow(200); // not pulled during the gesture
    f.resized();
    scroll(box, f, 60, 3);
    expect(box.gap).toBe(140);
    expect(f.following).toBe(true);
    expect(away()).toBe(false);
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0); // caught up once the gesture was over
  });

  it("…and a touch (no way said) going down while the answer grows: the content moves up on screen, still following", () => {
    const { box, clock, f } = following();
    f.input();
    box.grow(200);
    f.resized();
    scroll(box, f, 60, 3);
    expect(f.following).toBe(true);
    clock.tick(GESTURE_MS);
    expect(box.gap).toBe(0);
  });

  it("300 px up in 1 px steps stops it; coming back from 81 to 80 px starts it again, the button gone with it (review r1 #3)", () => {
    const { box, f, away } = following();
    f.input("up");
    scroll(box, f, -300, 300);
    expect(f.following).toBe(false);
    expect(away()).toBe(true);
    // Down to 81 px from the end, then the last pixel: within NEAR, by the user.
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

  it("less than NEAR up keeps following: not pulled during the gesture, back at the end once it is over", () => {
    const { box, clock, f, away } = following();
    f.input("up");
    scroll(box, f, -50, 5);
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
    scroll(box, f, -40);
    expect(f.following).toBe(true);
    scroll(box, f, -60);
    expect(f.following).toBe(false);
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

  it("a watched piece replaced mid-gesture (a bubble by its message): the movement goes on being measured", () => {
    const { box, f } = following();
    f.input("up");
    scroll(box, f, -50);
    box.replace();
    scroll(box, f, -10); // something else watched from here
    scroll(box, f, -100, 2);
    expect(f.following).toBe(false);
  });

  it("inputs that move nothing — Tab, a press on the margin, a tap — never stop it, heights changing meanwhile (review r1 #7)", () => {
    const { box, clock, f } = following();
    f.input(); // Tab: the focus went on in the composer
    box.growAbove(-100); // above: 100 px less (anchored); below: 120 px more — 20 px more in all
    f.scrolled();
    box.grow(120);
    f.scrolled();
    f.resized();
    expect(f.following).toBe(true);
    expect(box.gap).toBe(120); // not pulled during the gesture…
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

  it("at the end, content shrinking under a gesture clamps the view down on screen: not the user leaving", () => {
    const { box, f } = following();
    f.input();
    box.grow(-300); // e.g. a long answer replaced by a short one: the view clamped
    f.scrolled();
    expect(f.following).toBe(true);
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

  it("a release ends the gesture of the click that asked for it: the move is never taken for the user's", () => {
    const { box, f } = following();
    f.input(); // a tap on the jump button
    f.release();
    scroll(box, f, -20); // the smooth move's first steps, within NEAR
    expect(f.following).toBe(false);
    scroll(box, f, 25); // and back within NEAR: still the page's, not resumed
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

const asEl = (b: Box) => b as unknown as HTMLElement;

describe("binding (spec C5): a thread drawn again is bound again, the old one let go", () => {
  it("watches its thread and content, and lets every listener, observer and timer go when unbound", () => {
    const clock = new FakeClock();
    const s = surroundings(clock);
    const a = new Box(3000, 600);
    const aInner = {};
    const away: boolean[] = [];
    const first = bindFollower(asEl(a), aInner as Element, (v) => away.push(v), s.around, undefined, a);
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
    bindFollower(asEl(b), bInner as Element, (v) => away.push(v), s.around, undefined, b);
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
      bindFollower(asEl(el), inner as Element, () => {}, s.around, undefined, el);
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
    bindFollower(asEl(el), {} as Element, () => {}, s.around, undefined, el);
    el.emit("pointerdown", { pointerType: "touch" });
    expect(clock.pending).toBe(0); // a touch's gesture comes from its touch events
  });

  it("keys: a scrolling key outside a field opens a gesture, inside one it does not; Tab does", () => {
    const clock = new FakeClock();
    const s = surroundings(clock);
    const el = new Box(3000, 600);
    bindFollower(asEl(el), {} as Element, () => {}, s.around, undefined, el);
    const field = { matches: (sel: string) => sel.includes("textarea") };
    s.doc.emit("keydown", { key: "ArrowUp", shiftKey: false, target: field });
    expect(clock.pending).toBe(0);
    s.doc.emit("keydown", { key: "PageUp", shiftKey: false, target: { matches: () => false } });
    expect(clock.pending).toBe(1);
    clock.tick(GESTURE_MS);
    s.doc.emit("keydown", { key: "Tab", shiftKey: false, target: field });
    expect(clock.pending).toBe(1);
  });
});

describe("a move on purpose survives a thread drawn again (review r1 #8)", () => {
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
    binding.content({} as HTMLElement);
    binding.scroller(asEl(thread));
    return {
      binding,
      away,
      thread: () => thread,
      redraw: () => {
        binding.scroller(null);
        binding.content(null);
        thread = new Box(3000, 600);
        binding.content({} as HTMLElement);
        binding.scroller(asEl(thread));
      },
    };
  }
  /** A result link's move: there (500 px from the top), made again on whatever thread is shown. */
  const linkTo = (b: ReturnType<typeof bound>) => {
    let made = 0;
    const again = () => {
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
    b.thread().emit("scroll");
    expect(b.thread().scrollTop).toBe(500); // not pulled down
    expect(b.away.at(-1)).toBe(true);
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

  it("its target gone from the thread drawn again: at the end, following", () => {
    const b = bound();
    b.binding.release(() => false);
    b.redraw();
    expect(b.thread().gap).toBe(0);
    expect(b.away.at(-1)).toBe(false);
  });
});
