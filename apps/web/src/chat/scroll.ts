import { createContext, useState } from "react";

/** px from the bottom that still counts as "at the bottom". */
export const NEAR = 80;
/**
 * One gesture's move of up to this many px is a slip, not meant (#485) — and this near the bottom is the very end. Chosen,
 * not measured: over the 12 px a send's buttons take with them, under an arrow key's 40 px.
 */
export const SLIP = 16;
/**
 * A user's gesture lasts this long after its last input, or after the last scroll it made (a wheel's animation, a fling) was
 * first seen.
 */
export const GESTURE_MS = 300;
/**
 * A scroll seen before any input is kept this long for the input it may belong to (the browser can apply a wheel's or a
 * finger's scroll before it hands their event to the page); with no input by then it was not the user's.
 */
export const LOOSE_MS = 100;
/** Real movement: this many px in all. The fractions of every event add up — no event is ever dropped on its own. */
export const REAL = 1;
/**
 * A press's click comes after it is let go — a tap's is placed by the browser only once the finger lifts: the thread
 * stays still this long after.
 */
export const CLICK_MS = 100;

/**
 * A piece of the shown content, watched: its top now, px from the thread's top edge — null once it is gone with nothing
 * in its place.
 */
export type Mark = () => number | null;

/** What the follower reads and moves: the thread (tests give a fake). */
export type ScrollBox = {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  scrollTo(o: { top: number }): void;
  /** The piece of content to watch from here (`threadBox`: the first at or below the thread's top edge). */
  mark(): Mark | null;
};

/** Time and timers (tests give a fake). */
export type Clock = {
  now(): number;
  later(run: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
};

const browserClock: Clock = {
  now: () => performance.now(),
  later: (run, ms) => setTimeout(run, ms),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const distance = (b: ScrollBox) => b.scrollHeight - b.scrollTop - b.clientHeight;

/** Which way an input means to move the thread, when it says so (a wheel's turn, a key); null when it does not. */
export type Way = "up" | "down" | null;

/** Two measures of one move counted only as far as both go the same way. */
const agree = (a: number, b: number) =>
  a > 0 && b > 0 ? Math.min(a, b) : a < 0 && b < 0 ? Math.max(a, b) : 0;

/**
 * The phase the thread's movement is in: nothing moving (`idle`); moved with no input yet (`loose`: the user's if an
 * input comes within LOOSE_MS, else the browser's — or, after `release`, the page's own move, never the user's); a
 * user's gesture (`gesture`: from an input until GESTURE_MS after the last input or the last scroll it made, a pressed
 * mouse button holding it open).
 */
type Phase = "idle" | "loose" | "gesture";

/**
 * The thread's following (FR-3.1, #279).
 *
 * **Movement.** At every scroll event, change of size and input, and as a timer falls due, the follower sees how far the
 * thread moved since it last looked (+: the content down on screen, the view up). It counts a move only as far as two measures agree — the
 * scroll position, and the place on screen of a piece of the content (the first one at or below the thread's top
 * edge, below the browser's anchor; re-found by its message's key when React replaces it) — so a change of height,
 * which moves only one of them (anchoring moves the scroll position and keeps the content; a change between the anchor
 * and the piece moves the content alone), never counts. With the piece gone and nothing in its place, the scroll
 * position alone. A move up that ends at the very end while the thread got shorter (its content less, itself taller) is
 * the browser clamping it: never counted.
 *
 * **Phases.** Movement with no gesture is `loose`, kept for the input that may come: a wheel's turn or a finger's move
 * takes it as its gesture's own (the browser can apply their scroll before their event comes). Nothing else scrolls
 * before its event — a key, a mouse press, a finger touching down — so none of those ever takes it (the page focusing
 * a card, a scroll into view, then a click: never the user's move). In a gesture the movement adds up, fractions too:
 * how far it has risen (from its lowest point) and come down (from its highest) since its segment started — a gesture,
 * a stop or a resume starts one.
 *
 * **Decisions — the only ones.** Stop following: a gesture's rise over SLIP, ending more than SLIP from the bottom
 * (#485: at the first small move up, so none is ever added up over gestures), or the page's move on purpose (`release`: a
 * result link, a jump to a paragraph). Follow again: a gesture's way down over SLIP ending within NEAR of the bottom, or
 * any way down ending within SLIP of it (2 px back as a finger lifts, 40 px up, is neither), or `toBottom` (a send,
 * "↓ 맨 아래로", a thread just bound). Nothing else changes it
 * — no scroll event, change of size or input on its own.
 *
 * **Following.** At every change of size (the content's or the thread's own) the thread goes to its end, at once —
 * unless the user's real move up is under way (a gesture's rise of REAL px or more), a loose move up would stop the
 * following once an input claims it (a rise over SLIP, kept up to LOOSE_MS), or for a short while that never outlasts
 * GESTURE_MS: an input that says "up" has not moved anything yet (a key's or a wheel's scroll starts a frame later), or
 * a press is down (a mouse button, a finger on the thread — and CLICK_MS after it is let go: a click or a tap lands
 * where it was pressed). Inputs that move nothing — or move it down — never hold it longer, nor does a smaller loose
 * move (the browser's clamp when a send's buttons go). When the hold is over — at once when an input that says "down"
 * ends it (#356) — the thread catches up with the changes of size it kept back — only those: a scroll with nothing changing size is never undone (the browser's find, a screen
 * reader: back down at the next change).
 */
export class Follower {
  private follows = true;
  private phase: Phase = "idle";
  /** The loose movement is the page's own move (after `release`). */
  private page = false;
  private pressed = false;
  /** The phase lasts until then (clock time); a pressed mouse button holds a gesture open meanwhile. */
  private until = Number.NEGATIVE_INFINITY;
  /** An input that says "up" holds the thread until then, before anything has moved. */
  private wants = Number.NEGATIVE_INFINITY;
  /** A press (a mouse button, a finger) holds the thread still until then, or until let go. */
  private still = Number.NEGATIVE_INFINITY;
  private timer: unknown = null;
  /** Runs when `wants` and `still` are over: the thread catches up then. */
  private graceTimer: unknown = null;
  /** A change of size came while the thread was held: it goes to its end once the hold is over. */
  private owed = false;
  /** The button as last reported (null: not yet). */
  private shown: boolean | null = null;
  /** The piece watched, where it was, where the thread was scrolled to and how tall it all was when last seen. */
  private mark: Mark | null = null;
  private top: number | null = null;
  private at = 0;
  private height = 0;
  private client = 0;
  /** The phase's movement; its lowest and highest since the segment started; its least and most in all. */
  private moved = 0;
  private low = 0;
  private high = 0;
  private least = 0;
  private most = 0;
  /** `userMoved` already called for this phase. */
  private told = false;

  constructor(
    private readonly box: ScrollBox,
    private readonly setAway: (away: boolean) => void,
    private readonly clock: Clock = browserClock,
    /** Told once per gesture that the user moved the thread (REAL px or more): the page's move on purpose no longer stands. */
    private readonly userMoved: () => void = () => {},
  ) {}

  get following() {
    return this.follows;
  }

  /** A send, "↓ 맨 아래로", a thread just bound: following again, at the end. Any movement in progress is over. */
  toBottom() {
    this.stop();
    this.follows = true;
    this.end();
    this.show();
  }

  /**
   * The page moves the thread on purpose — call it just before the move: not following until the user comes back down
   * or asks to. Whatever moves the thread from here until it is still is the page's.
   */
  release() {
    this.stop();
    this.follows = false;
    this.begin("loose", true);
    this.hold(LOOSE_MS);
    this.show();
  }

  /**
   * A user input that may move the thread — `way` when it says which (a wheel's turn, a key); `early` when its scroll
   * can come before its event (a wheel's turn, a finger's move).
   */
  input(way: Way = null, early = false) {
    // An early input's scroll may have come first: the loose movement is its gesture's — never the page's own move.
    // Any other input scrolls only after it: what moved before (seen or not) is not its own, and is over.
    if (this.phase === "loose" && !this.page && early) this.phase = "gesture";
    else if (this.phase !== "gesture") {
      if (this.phase === "loose") this.take();
      this.begin("gesture", false);
    }
    // Only the last input says what the user means: an earlier "up" is dropped by any other one.
    this.wants = way === "up" ? this.clock.now() + GESTURE_MS : Number.NEGATIVE_INFINITY;
    this.hold(GESTURE_MS);
    this.look("input");
    this.graceEnds();
    // The "up" it dropped may have kept changes of size back: caught up with now, not once the downs are over (#356).
    if (way === "down") this.catchUp();
  }

  /**
   * A mouse button pressed on the thread (true) — the gesture lasts while it is down, the thread held still for its
   * click; released anywhere, cancelled, or the window left (false).
   */
  press(down: boolean) {
    if (down) {
      this.input();
      this.pressed = true;
      this.cancelTimer();
      this.keepStill();
    } else if (this.pressed) {
      this.pressed = false;
      this.hold(GESTURE_MS);
      this.letGo();
    }
  }

  /** A finger touching the thread (true: the thread held still for its tap), lifted or cancelled (false). */
  touch(down: boolean) {
    if (down) {
      this.input();
      this.keepStill();
    } else this.letGo();
  }

  /** A scroll event. */
  scrolled() {
    this.look("scroll");
  }

  /** The content or the thread itself changed size. */
  resized() {
    this.look("size");
  }

  /**
   * Let go (its thread unbound, still in the page): the gesture's movement it has not seen yet — a scroll whose event
   * did not come before the thread went — counts first; no timer left behind.
   */
  dispose() {
    if (this.phase === "gesture") {
      this.add(this.take());
      this.tell();
    }
    this.phase = "idle";
    this.pressed = false;
    this.until = this.wants = this.still = Number.NEGATIVE_INFINITY;
    this.cancelTimer();
    this.cancelGrace();
  }

  /**
   * Sees and judges what moved since last seen — before anything else moves the thread, so that it does not matter whether
   * its scroll event, the observer, an input or a timer (`time`) comes first.
   */
  private look(kind: "scroll" | "size" | "input" | "time") {
    const m = this.take();
    if (this.phase === "idle" && m !== 0) {
      this.begin("loose", false);
      this.hold(LOOSE_MS);
    }
    if (this.phase !== "idle") {
      this.add(m);
      // A wheel's animation, a fling: the gesture goes on while it moves, whoever saw it; a loose wait, by its event only.
      if (m !== 0 && this.phase === "gesture") this.hold(GESTURE_MS);
      else if (m !== 0 && kind === "scroll") this.hold(LOOSE_MS);
      if (this.phase === "gesture") this.decide();
    }
    if (kind === "size") this.follow();
    this.show();
  }

  /** How far the thread moved since last seen (+: the view went up), as counted (see the class); then from here. */
  private take() {
    const top = this.mark?.() ?? null;
    const b = this.box;
    const scrolled = this.at - b.scrollTop;
    let m = top === null || this.top === null ? scrolled : agree(top - this.top, scrolled);
    const shorter = b.scrollHeight < this.height || b.clientHeight > this.client;
    if (m > 0 && shorter && distance(b) < 1) m = 0;
    this.watch();
    return m;
  }

  /** From here: the piece to watch now, where it is, where the thread is scrolled to, how tall it all is. */
  private watch() {
    const b = this.box;
    this.mark = b.mark();
    this.top = this.mark?.() ?? null;
    this.at = b.scrollTop;
    this.height = b.scrollHeight;
    this.client = b.clientHeight;
  }

  private begin(phase: Phase, page: boolean) {
    this.phase = phase;
    this.page = page;
    this.moved = this.low = this.high = this.least = this.most = 0;
    this.told = false;
  }

  private add(m: number) {
    this.moved += m;
    this.low = Math.min(this.low, this.moved);
    this.high = Math.max(this.high, this.moved);
    this.least = Math.min(this.least, this.moved);
    this.most = Math.max(this.most, this.moved);
  }

  /** The gesture's movement decides — the only place that stops or resumes the following besides the page's calls. */
  private decide() {
    this.tell();
    const d = distance(this.box);
    if (this.follows) {
      if (this.moved - this.low > SLIP && d > SLIP) {
        this.follows = false;
        this.segment();
      }
    } else if (this.high - this.moved > (d <= SLIP ? 0 : SLIP) && d <= NEAR) {
      this.follows = true;
      this.segment();
    }
  }

  private segment() {
    this.low = this.high = this.moved;
  }

  private tell() {
    if (this.told || this.most - this.least < REAL) return;
    this.told = true;
    this.userMoved();
  }

  /** Whether the thread is held: the user's move up under way, may be (loose, over SLIP), about to be, or a click. */
  private held() {
    const rise = this.moved - this.low;
    const now = this.clock.now();
    return (
      // A press's click, whatever phase the movement is in (its gesture may be over before the click comes).
      now < this.still ||
      (this.phase === "gesture" && (rise >= REAL || now < this.wants)) ||
      (this.phase === "loose" && rise > SLIP)
    );
  }

  /** A change of size, following: to the end — held, once the hold is over. */
  private follow() {
    if (!this.follows) return;
    if (this.held()) this.owed = true;
    else this.end();
  }

  /** A hold is over: the changes of size it kept back are caught up with (nothing else moves the thread). */
  private catchUp() {
    if (this.owed && this.follows && !this.held()) this.end();
  }

  /** Held still for a click or a tap: until let go, never longer than GESTURE_MS. */
  private keepStill() {
    this.still = this.clock.now() + GESTURE_MS;
    this.graceEnds();
  }

  /** Let go: still a little longer — its click or tap is placed after — then caught up (`graceEnds`). */
  private letGo() {
    if (this.still === Number.NEGATIVE_INFINITY) return;
    this.still = this.clock.now() + CLICK_MS;
    this.graceEnds();
  }

  /** When the grace (an "up" not moved yet, a press held still) is over with nothing else coming: catch up then. */
  private graceEnds() {
    this.cancelGrace();
    const at = Math.max(this.wants, this.still);
    const now = this.clock.now();
    if (at <= now) return;
    this.graceTimer = this.clock.later(() => {
      this.graceTimer = null;
      this.look("time");
      this.catchUp();
      this.show();
    }, at - now);
  }

  private cancelGrace() {
    if (this.graceTimer !== null) this.clock.cancel(this.graceTimer);
    this.graceTimer = null;
  }

  private hold(ms: number) {
    this.until = Math.max(this.until, this.clock.now() + ms);
    if (!this.pressed) this.arm();
  }

  private arm() {
    this.cancelTimer();
    this.timer = this.clock.later(() => this.settle(), Math.max(0, this.until - this.clock.now()));
  }

  /**
   * The phase's time is up: the movement is over — unless its gesture moved the thread since last seen: it goes on, as with
   * its scroll event (the page's move whose event did not come in time stays the page's). Still following, the thread
   * catches up with what came meanwhile.
   */
  private settle() {
    this.timer = null;
    if (this.pressed) return;
    if (this.clock.now() < this.until) return this.arm();
    this.look("time");
    if (this.clock.now() < this.until) return;
    this.phase = "idle";
    this.page = false;
    this.wants = Number.NEGATIVE_INFINITY;
    // A press's click may still be coming: its stillness outlasts the gesture.
    this.graceEnds();
    this.catchUp();
    this.show();
  }

  /** Whatever was moving is over, and the thread is watched from where it is. */
  private stop() {
    this.phase = "idle";
    this.page = false;
    this.pressed = false;
    this.owed = false;
    this.until = this.wants = this.still = Number.NEGATIVE_INFINITY;
    this.cancelTimer();
    this.cancelGrace();
    this.watch();
  }

  private cancelTimer() {
    if (this.timer !== null) this.clock.cancel(this.timer);
    this.timer = null;
  }

  /** To the end (the follower's own move: never counted), with nothing risen from there and nothing owed. */
  private end() {
    this.box.scrollTo({ top: this.box.scrollHeight });
    this.watch();
    this.low = this.moved;
    this.owed = false;
  }

  private show() {
    const away = !this.follows && distance(this.box) > NEAR;
    if (away === this.shown) return;
    this.shown = away;
    this.setAway(away);
  }
}

/** A wheel's turn that may move the thread — not a pinch (a zoom comes as a wheel with Ctrl) — and its way. */
export const wheelWay = (e: { deltaY: number; ctrlKey: boolean }): Way | false =>
  e.ctrlKey || e.deltaY === 0 ? false : e.deltaY < 0 ? "up" : "down";

const KEY_WAYS: Record<string, Way> = {
  PageUp: "up",
  Home: "up",
  ArrowUp: "up",
  PageDown: "down",
  End: "down",
  ArrowDown: "down",
};
/**
 * A key that may move the thread, and its way: the scrolling keys — not while typing in a field (the composer's arrows
 * and spaces move its caret; Space goes down, with Shift up) — and Tab anywhere (moving the focus scrolls to it; no
 * way). False for any other key.
 */
export const keyWay = (key: string, shift: boolean, typing: boolean): Way | false => {
  if (key === "Tab") return null;
  if (typing) return false;
  if (key === " ") return shift ? "up" : "down";
  return key in KEY_WAYS ? KEY_WAYS[key]! : false;
};

/** Whether a key goes to a field being typed in. */
const typingIn = (target: EventTarget | null) => {
  const t = target as { isContentEditable?: boolean; matches?: (selector: string) => boolean } | null;
  return (
    !!t &&
    (t.isContentEditable === true ||
      (typeof t.matches === "function" && t.matches("input, textarea, select")))
  );
};

type Listening = Pick<EventTarget, "addEventListener" | "removeEventListener">;
/** What a bound follower listens to besides its thread (tests give fakes). */
export type Surroundings = {
  win: Listening;
  doc: Listening;
  /** Calls `onResize` whenever one of `els` changes size; returns the function that stops it. */
  observe: (els: readonly Element[], onResize: () => void) => () => void;
  clock: Clock;
};

const browserSurroundings = (): Surroundings => ({
  win: window,
  doc: document,
  observe: (els, onResize) => {
    const ro = new ResizeObserver(onResize);
    for (const el of els) ro.observe(el);
    return () => ro.disconnect();
  },
  clock: browserClock,
});

/**
 * What the thread's pieces are known by (`data-key`): a message's id; a bubble on its way and its message, the send's
 * tag (`sendTagOfKey`, a hash — never the send's key, which is a request header's value).
 */
const keysOf = (el: Element) => (el.getAttribute("data-key") ?? "").split(" ").filter(Boolean);

/**
 * The piece of `inner` to watch: the first laid-out one whose top is at or below `edge` (the thread's top edge, px in
 * the page) — so the browser's scroll anchor (the first piece that shows at the top) is never below it — or, when the
 * last one reaches over the edge, that one.
 */
const pieceAt = (inner: Element, edge: number): Element | null => {
  let pick: Element | null = null;
  for (let c = inner.lastElementChild; c; c = c.previousElementSibling) {
    const r = c.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue; // not laid out
    if (r.top < edge - 0.5) return pick ?? c;
    pick = c;
  }
  return pick;
};

/**
 * The thread as the follower sees it: its scroll, and a piece of its content (`pieceAt`) placed against the thread's
 * top edge. A piece React replaced (a bubble by its message: `data-key` shared) is found again by its keys.
 */
export const threadBox = (el: HTMLElement, inner: Element): ScrollBox => ({
  get scrollTop() {
    return el.scrollTop;
  },
  set scrollTop(v) {
    el.scrollTop = v;
  },
  get scrollHeight() {
    return el.scrollHeight;
  },
  get clientHeight() {
    return el.clientHeight;
  },
  scrollTo: (o) => el.scrollTo(o),
  mark: () => {
    let node = pieceAt(inner, el.getBoundingClientRect().top);
    if (!node) return null;
    let keys = keysOf(node);
    return () => {
      if (!node!.isConnected) {
        const next = keys.length
          ? [...inner.children].find((c) => keysOf(c).some((k) => keys.includes(k)))
          : undefined;
        if (!next) return null;
        node = next;
        keys = [...new Set([...keys, ...keysOf(next)])];
      }
      return node!.getBoundingClientRect().top - el.getBoundingClientRect().top;
    };
  },
});

/** Told by a bound follower: the user moved the thread; its content or the thread changed size (after it followed). */
export type FollowHooks = { userMoved?: () => void; resized?: () => void };

/**
 * A follower for `el` (the scrolling thread) and `inner` (the content that grows in it): their sizes, the thread's scroll
 * events, the user's inputs on it — the mouse button's release, a cancel or the window losing focus wherever they
 * happen. Starts at the end; `unbind` lets all of it go (#279: a thread drawn again is bound again, the old one let go).
 */
export function bindFollower(
  el: HTMLElement,
  inner: Element,
  setAway: (away: boolean) => void,
  around: Surroundings = browserSurroundings(),
  hooks: FollowHooks = {},
  box: ScrollBox = threadBox(el, inner),
) {
  const f = new Follower(box, setAway, around.clock, hooks.userMoved);
  const onScroll = () => f.scrolled();
  const onWheel = (e: Event) => {
    const way = wheelWay(e as WheelEvent);
    if (way !== false) f.input(way, true);
  };
  const onTouchStart = () => f.touch(true);
  const onTouchMove = () => f.input(null, true);
  const onTouchEnd = () => f.touch(false);
  const onDown = (e: Event) => {
    // A finger's press comes as touch events (above).
    if ((e as PointerEvent).pointerType !== "touch") f.press(true);
  };
  const onUp = () => f.press(false);
  const onKey = (e: Event) => {
    const k = e as KeyboardEvent;
    const way = keyWay(k.key, k.shiftKey, typingIn(k.target));
    if (way !== false) f.input(way);
  };
  const onResize = () => {
    f.resized();
    hooks.resized?.();
  };
  const passive = { passive: true } as const;
  const stopObserving = around.observe([inner, el], onResize);
  el.addEventListener("scroll", onScroll, passive);
  el.addEventListener("wheel", onWheel, passive);
  el.addEventListener("touchstart", onTouchStart, passive);
  el.addEventListener("touchmove", onTouchMove, passive);
  // A finger lifted off a piece no longer in the page is never told here: its hold ends by itself (GESTURE_MS).
  el.addEventListener("touchend", onTouchEnd, passive);
  el.addEventListener("touchcancel", onTouchEnd, passive);
  el.addEventListener("pointerdown", onDown, passive);
  for (const type of ["pointerup", "pointercancel", "blur"]) around.win.addEventListener(type, onUp);
  around.doc.addEventListener("keydown", onKey, { capture: true });
  f.toBottom();
  const unbind = () => {
    stopObserving();
    el.removeEventListener("scroll", onScroll);
    el.removeEventListener("wheel", onWheel);
    el.removeEventListener("touchstart", onTouchStart);
    el.removeEventListener("touchmove", onTouchMove);
    el.removeEventListener("touchend", onTouchEnd);
    el.removeEventListener("touchcancel", onTouchEnd);
    el.removeEventListener("pointerdown", onDown);
    for (const type of ["pointerup", "pointercancel", "blur"]) around.win.removeEventListener(type, onUp);
    around.doc.removeEventListener("keydown", onKey, { capture: true });
    f.dispose();
  };
  return { follower: f, unbind };
}

/**
 * The page's own move of the thread, made again on a thread drawn again: true when it could be (its target is there —
 * nothing is moved otherwise).
 */
export type Again = () => boolean;

/**
 * A conversation's thread as React hands it over (callback refs `scroller` and `content`): bound whenever both are there,
 * bound again — the old one let go — when it is drawn again (its conversation read again after the read failed). The
 * page's last move on purpose (`release(again)`) is made again on such a thread, as soon as its target is there — at
 * the end, following, until then; it no longer stands once the user moves the thread themselves (also just before the
 * old thread went) or sends (`toBottom`).
 */
export class ThreadBinding {
  private el: HTMLElement | null = null;
  private inner: HTMLElement | null = null;
  private follower: Follower | null = null;
  private unbind: (() => void) | null = null;
  private again: Again | null = null;
  /** The page's move is to be made again on this thread (its target not there yet). */
  private due = false;

  constructor(
    private readonly setAway: (away: boolean) => void,
    private readonly around?: () => Surroundings,
    private readonly boxOf: (el: HTMLElement, inner: HTMLElement) => ScrollBox = threadBox,
  ) {}

  readonly scroller = (el: HTMLElement | null) => {
    this.el = el;
    this.rebind();
  };

  readonly content = (el: HTMLElement | null) => {
    this.inner = el;
    this.rebind();
  };

  readonly toBottom = () => {
    this.forget();
    this.follower?.toBottom();
  };

  readonly release = (again?: Again) => {
    this.again = again ?? null;
    this.due = false;
    this.follower?.release();
  };

  private forget() {
    this.again = null;
    this.due = false;
  }

  private rebind() {
    // The old follower, let go, tells first whether the user moved it.
    this.unbind?.();
    this.unbind = null;
    this.follower = null;
    if (!this.el || !this.inner) return;
    const b = bindFollower(
      this.el,
      this.inner,
      this.setAway,
      this.around?.(),
      { userMoved: () => this.forget(), resized: () => this.restore() },
      this.boxOf(this.el, this.inner),
    );
    this.follower = b.follower;
    this.unbind = b.unbind;
    this.due = !!this.again;
    this.restore();
  }

  /** Drawn again while the page's move stood: made again once its target is there — there, not following. */
  private restore() {
    if (!this.due || !this.again || !this.follower) return;
    if (!this.again()) return;
    this.due = false;
    // After the move: it is the page's, where the thread now is.
    this.follower.release();
  }
}

/**
 * The thread's `release` for what moves the thread on purpose from inside it (a jump to an uncited paragraph): the
 * following stops there instead of pulling the thread back down. Null outside a conversation's thread.
 */
export const ThreadFollow = createContext<((again?: Again) => void) | null>(null);

/**
 * Follows new content while the user is at the bottom; stops when they move the thread away, and offers a button back
 * down (FR-3.1, #279 — see `Follower` and `ThreadBinding`). Attach `scroller` to the scrolling element and `content` to
 * the element inside it that grows. `toBottom` for a send or the button, `release` for the page's own moves of the
 * thread (a result link), with how to make that move again.
 */
export function useStickToBottom() {
  const [away, setAway] = useState(false);
  const [binding] = useState(() => new ThreadBinding(setAway));
  return {
    scroller: binding.scroller,
    content: binding.content,
    away,
    toBottom: binding.toBottom,
    release: binding.release,
  };
}
