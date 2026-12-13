import { createContext, useCallback, useRef, useState } from "react";

/** px from the bottom that still counts as "at the bottom". */
export const NEAR = 80;
/**
 * A user's gesture lasts this long after its last input — or after the last movement it made (a wheel's animation, a
 * fling).
 */
export const GESTURE_MS = 300;

/** What the follower reads and moves: the thread (tests give a fake). */
export type ScrollBox = {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  scrollTo(o: { top: number }): void;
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

/** Where the thread was and how big it was, when last seen. */
export type Seen = { top: number; height: number; client: number };
const read = (b: ScrollBox): Seen => ({ top: b.scrollTop, height: b.scrollHeight, client: b.clientHeight });
const distance = (s: Seen) => s.height - s.top - s.client;

/**
 * Whether the thread moved by more than a change of its sizes explains (#279): the browser's anchoring and clamping
 * move the view by at most the height that changed, and a late scroll event of the follower's own move does not move
 * it at all — only something else (the user, during a gesture) moves it further.
 */
export function movedBeyondLayout(before: Seen, after: Seen): boolean {
  return (
    Math.abs(after.top - before.top) >
    Math.abs(after.height - before.height) + Math.abs(after.client - before.client) + 1
  );
}

/**
 * The thread's following (FR-3.1, #279). Only two things stop it: the user moving the thread — during a gesture (a
 * wheel, a scrolling key or Tab, a touch, a mouse press) it moved beyond what a change of sizes explains and ended
 * more than NEAR from the bottom — and the page moving it on purpose (`release`: a result link, a jump to a
 * paragraph). Only two things start it again: the user bringing the thread back within NEAR of the bottom, and
 * `toBottom` (a send, "↓ 맨 아래로", a newly bound thread). A scroll event nobody asked for — the browser's anchoring or
 * clamping as heights change, a late event of the follower's own move — changes nothing; it used to stop the following
 * right after a send (the thread 134–380 px above its end, the button shown).
 * While it follows, every change of size (the content's or the thread's own) brings the thread to its end — never
 * during a gesture (the user is not fought); once the gesture is over it catches up.
 */
export class Follower {
  private follows = true;
  private seen: Seen;
  /** The gesture lasts until then (clock time); a pressed mouse button holds it open meanwhile. */
  private until = Number.NEGATIVE_INFINITY;
  private pressed = false;
  private timer: unknown = null;
  /** The button as last reported (null: not yet). */
  private shown: boolean | null = null;

  constructor(
    private readonly box: ScrollBox,
    private readonly setAway: (away: boolean) => void,
    private readonly clock: Clock = browserClock,
  ) {
    this.seen = read(box);
  }

  get following() {
    return this.follows;
  }

  /** A send, "↓ 맨 아래로", a thread just bound: following again, at the end. A gesture in progress is over. */
  toBottom() {
    this.endGesture();
    this.follows = true;
    this.end();
    this.show();
  }

  /** The page moves the thread on purpose: not following until the user comes back down, or asks to. */
  release() {
    this.endGesture();
    this.follows = false;
    this.show();
  }

  /** A user input that may move the thread: a wheel turn, a scrolling key or Tab, a touch. */
  input() {
    this.extend();
  }

  /** A mouse button pressed on the thread (true); released anywhere, cancelled, or the window left (false). */
  press(down: boolean) {
    if (down) {
      this.pressed = true;
      this.cancelTimer();
    } else if (this.pressed) {
      this.pressed = false;
      this.extend();
    }
  }

  /** A scroll event. */
  scrolled() {
    const now = read(this.box);
    if (this.inGesture() && movedBeyondLayout(this.seen, now)) {
      this.follows = distance(now) <= NEAR;
      // A wheel's animation, a fling: the gesture goes on while it moves.
      this.extend();
    }
    this.seen = now;
    this.show();
  }

  /** The content or the thread itself changed size. */
  resized() {
    this.seen = read(this.box);
    if (this.follows && !this.inGesture()) this.end();
    this.show();
  }

  /** Let go (its thread unbound): no timer left behind. */
  dispose() {
    this.endGesture();
  }

  private inGesture() {
    return this.pressed || this.clock.now() < this.until;
  }

  private extend() {
    this.until = Math.max(this.until, this.clock.now() + GESTURE_MS);
    if (!this.pressed) this.arm();
  }

  private arm() {
    this.cancelTimer();
    this.timer = this.clock.later(() => this.settle(), Math.max(0, this.until - this.clock.now()));
  }

  /** The gesture's time is up: still following, the thread catches up with what came meanwhile. */
  private settle() {
    this.timer = null;
    if (this.pressed) return;
    if (this.clock.now() < this.until) return this.arm();
    if (this.follows) this.end();
    this.show();
  }

  private endGesture() {
    this.pressed = false;
    this.until = Number.NEGATIVE_INFINITY;
    this.cancelTimer();
  }

  private cancelTimer() {
    if (this.timer !== null) this.clock.cancel(this.timer);
    this.timer = null;
  }

  private end() {
    this.box.scrollTo({ top: this.box.scrollHeight });
    this.seen = read(this.box);
  }

  private show() {
    const away = !this.follows && distance(read(this.box)) > NEAR;
    if (away === this.shown) return;
    this.shown = away;
    this.setAway(away);
  }
}

/** A wheel turn that may move the thread — not a pinch (a zoom comes as a wheel with Ctrl). */
export const wheelMoves = (e: { deltaY: number; ctrlKey: boolean }) => e.deltaY !== 0 && !e.ctrlKey;

const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "]);
/**
 * A key that may move the thread: the scrolling keys — not while typing in a field (the composer's arrows and spaces
 * move its caret) — and Tab anywhere (moving the focus scrolls to it).
 */
export const keyMoves = (key: string, typing: boolean) => key === "Tab" || (SCROLL_KEYS.has(key) && !typing);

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
 * A follower for `el` (the scrolling thread) and `inner` (the content that grows in it): their sizes, the thread's scroll
 * events, the user's inputs on it — the mouse button's release, a cancel or the window losing focus wherever they
 * happen. Starts at the end; `unbind` lets all of it go (#279: a thread drawn again is bound again, the old one let go).
 */
export function bindFollower(
  el: HTMLElement,
  inner: Element,
  setAway: (away: boolean) => void,
  around: Surroundings = browserSurroundings(),
) {
  const f = new Follower(el, setAway, around.clock);
  const onScroll = () => f.scrolled();
  const onWheel = (e: Event) => {
    if (wheelMoves(e as WheelEvent)) f.input();
  };
  const onTouch = () => f.input();
  const onDown = (e: Event) => {
    // Touches are gestures of their own (above): a tap that moves nothing never stops the following anyway.
    if ((e as PointerEvent).pointerType !== "touch") f.press(true);
  };
  const onUp = () => f.press(false);
  const onKey = (e: Event) => {
    const k = e as KeyboardEvent;
    if (keyMoves(k.key, typingIn(k.target))) f.input();
  };
  const passive = { passive: true } as const;
  const stopObserving = around.observe([inner, el], () => f.resized());
  el.addEventListener("scroll", onScroll, passive);
  el.addEventListener("wheel", onWheel, passive);
  el.addEventListener("touchstart", onTouch, passive);
  el.addEventListener("touchmove", onTouch, passive);
  el.addEventListener("pointerdown", onDown, passive);
  for (const type of ["pointerup", "pointercancel", "blur"]) around.win.addEventListener(type, onUp);
  around.doc.addEventListener("keydown", onKey, { capture: true });
  f.toBottom();
  const unbind = () => {
    stopObserving();
    el.removeEventListener("scroll", onScroll);
    el.removeEventListener("wheel", onWheel);
    el.removeEventListener("touchstart", onTouch);
    el.removeEventListener("touchmove", onTouch);
    el.removeEventListener("pointerdown", onDown);
    for (const type of ["pointerup", "pointercancel", "blur"]) around.win.removeEventListener(type, onUp);
    around.doc.removeEventListener("keydown", onKey, { capture: true });
    f.dispose();
  };
  return { follower: f, unbind };
}

/**
 * The thread's `release` for what moves the thread on purpose from inside it (a jump to an uncited paragraph): the
 * following stops there instead of pulling the thread back down. Null outside a conversation's thread.
 */
export const ThreadFollow = createContext<(() => void) | null>(null);

/**
 * Follows new content while the user is at the bottom; stops when they move the thread away, and offers a button back
 * down (FR-3.1, #279 — see `Follower`). Attach `scroller` to the scrolling element and `content` to the element inside
 * it that grows: both are callback refs, so a thread drawn again (the conversation read again after its read failed)
 * is bound again and the old one let go. `toBottom` for a send or the button, `release` for the page's own moves of
 * the thread (a result link).
 */
export function useStickToBottom() {
  const [away, setAway] = useState(false);
  const bound = useRef<{
    el: HTMLElement | null;
    inner: HTMLElement | null;
    follower: Follower | null;
    unbind: (() => void) | null;
  }>({ el: null, inner: null, follower: null, unbind: null });
  const rebind = useCallback(() => {
    const b = bound.current;
    b.unbind?.();
    b.unbind = null;
    b.follower = null;
    if (!b.el || !b.inner) return;
    const { follower, unbind } = bindFollower(b.el, b.inner, setAway);
    b.follower = follower;
    b.unbind = unbind;
  }, []);
  const scroller = useCallback(
    (el: HTMLDivElement | null) => {
      bound.current.el = el;
      rebind();
    },
    [rebind],
  );
  const content = useCallback(
    (el: HTMLDivElement | null) => {
      bound.current.inner = el;
      rebind();
    },
    [rebind],
  );
  const toBottom = useCallback(() => bound.current.follower?.toBottom(), []);
  const release = useCallback(() => bound.current.follower?.release(), []);
  return { scroller, content, away, toBottom, release };
}
