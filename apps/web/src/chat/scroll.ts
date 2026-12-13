import { createContext, useState } from "react";

/** px from the bottom that still counts as "at the bottom". */
export const NEAR = 80;
/**
 * A user's gesture lasts this long after its last input — or after the last movement it made (a wheel's animation, a
 * fling).
 */
export const GESTURE_MS = 300;

/** Where a piece of the shown content is: its top and bottom, px from the thread's top edge. */
export type Spot = { top: number; bottom: number };
/** A piece of the shown content, watched: where it is now — null once it is not on the page any more. */
export type Mark = () => Spot | null;

/** What the follower reads and moves: the thread (tests give a fake). */
export type ScrollBox = {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  scrollTo(o: { top: number }): void;
  /** A piece of the content shown in the thread's middle now, to see how far the content moves on screen. */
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

/**
 * The thread's following (FR-3.1, #279).
 *
 * The user's movement is how far the shown content moved on screen during their gesture (a wheel, a scrolling key or
 * Tab, a touch, a mouse press on the thread — and the scrolling they set off, up to `GESTURE_MS` after it stops): a
 * piece of the content in the thread's middle is watched, its place kept up to date at every scroll event and change
 * of size outside gestures — so a gesture counts from where it was before the input (a wheel's scroll is applied by
 * the browser before its event comes) — and never re-based during one. The browser's own corrections never move it —
 * anchoring keeps the shown content in place while heights change above it, and growth below moves nothing — so
 * neither the size changes nor the order in which a scroll event and a size change arrive count as the user's.
 *
 * Only two things stop the following: the user moving the content down on screen (the view up) by more than NEAR in
 * one gesture, ending more than NEAR from the bottom — never with an input that says "down" — and the page moving the
 * thread on purpose (`release`: a result link, a jump to a paragraph). Only two things start it again: a step of the
 * user's down ending within NEAR of the bottom, and `toBottom` (a send, "↓ 맨 아래로", a thread just bound). Scroll
 * events with no gesture change nothing.
 *
 * While it follows, every change of size (the content's or the thread's own) brings the thread to its end — never
 * during a gesture (the user is not fought); once the gesture is over it catches up.
 */
export class Follower {
  private follows = true;
  /** The gesture lasts until then (clock time); a pressed mouse button holds it open meanwhile. */
  private until = Number.NEGATIVE_INFINITY;
  private pressed = false;
  private timer: unknown = null;
  /** The button as last reported (null: not yet). */
  private shown: boolean | null = null;
  /** The gesture's way (its last input that said one), the content it watches, where that was last seen, how far it moved. */
  private way: Way = null;
  private mark: Mark | null = null;
  private at: number | null = null;
  private moved = 0;

  constructor(
    private readonly box: ScrollBox,
    private readonly setAway: (away: boolean) => void,
    private readonly clock: Clock = browserClock,
    /** Told whenever the user moves the thread (the page's move on purpose no longer stands). */
    private readonly userMoved: () => void = () => {},
  ) {}

  get following() {
    return this.follows;
  }

  /** A send, "↓ 맨 아래로", a thread just bound: following again, at the end. A gesture in progress is over. */
  toBottom() {
    this.endGesture();
    this.follows = true;
    this.end();
    this.see();
    this.show();
  }

  /** The page moves the thread on purpose: not following until the user comes back down, or asks to. */
  release() {
    this.endGesture();
    this.follows = false;
    this.show();
  }

  /** A user input that may move the thread — `way` when it says which (a wheel's turn, a key). */
  input(way: Way = null) {
    this.begin();
    if (way) this.way = way;
    this.extend();
  }

  /** A mouse button pressed on the thread (true); released anywhere, cancelled, or the window left (false). */
  press(down: boolean) {
    if (down) {
      this.begin();
      this.pressed = true;
      this.cancelTimer();
    } else if (this.pressed) {
      this.pressed = false;
      this.extend();
    }
  }

  /** A scroll event. */
  scrolled() {
    if (this.inGesture()) this.track();
    else this.see();
    this.show();
  }

  /** The content or the thread itself changed size. */
  resized() {
    if (!this.inGesture()) {
      if (this.follows) this.end();
      this.see();
    }
    this.show();
  }

  /** Let go (its thread unbound): no timer left behind. */
  dispose() {
    this.endGesture();
  }

  private inGesture() {
    return this.pressed || this.clock.now() < this.until;
  }

  /** A gesture starts (none in progress): from where the watched content was last seen, before this input. */
  private begin() {
    if (this.inGesture()) return;
    this.way = null;
    this.moved = 0;
    if (!this.mark || this.at === null) this.see();
  }

  /** Outside a gesture: where the watched content is now — another piece once it is gone or off the thread's middle. */
  private see() {
    const spot = this.mark?.() ?? null;
    const middle = this.box.clientHeight / 2;
    if (spot && spot.top <= middle && spot.bottom >= middle) this.at = spot.top;
    else this.watch();
  }

  private watch() {
    this.mark = this.box.mark();
    this.at = this.mark?.()?.top ?? null;
  }

  /** How far the user moved the content on screen since last seen — and what that decides. */
  private track() {
    const now = this.mark?.()?.top ?? null;
    if (now === null || this.at === null) {
      // What it watched is gone (a bubble replaced by its message): watch something else from here.
      this.watch();
      return;
    }
    const step = now - this.at;
    this.at = now;
    if (Math.abs(step) < 0.5) return;
    this.moved += step;
    this.userMoved();
    // A wheel's animation, a fling: the gesture goes on while it moves.
    this.extend();
    const d = distance(this.box);
    if (this.follows) {
      if (this.way !== "down" && this.moved > NEAR && d > NEAR) this.follows = false;
    } else if (step < 0 && d <= NEAR) this.follows = true;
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
    this.see();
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
 * The thread as the follower sees it: its scroll, and a piece of its content — the block of `inner` that crosses the
 * thread's middle (a message, kept by React from frame to frame), placed against the thread's top edge.
 */
const threadBox = (el: HTMLElement, inner: Element): ScrollBox => ({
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
    const box = el.getBoundingClientRect();
    const middle = box.top + box.height / 2;
    let node: Element | null = null;
    for (const child of inner.children)
      if (child.getBoundingClientRect().bottom > middle) {
        node = child;
        break;
      }
    node ??= inner.lastElementChild;
    if (!node) return null;
    const watched = node;
    return () => {
      if (!watched.isConnected) return null;
      const top = el.getBoundingClientRect().top;
      const r = watched.getBoundingClientRect();
      return { top: r.top - top, bottom: r.bottom - top };
    };
  },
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
  userMoved?: () => void,
  box: ScrollBox = threadBox(el, inner),
) {
  const f = new Follower(box, setAway, around.clock, userMoved);
  const onScroll = () => f.scrolled();
  const onWheel = (e: Event) => {
    const way = wheelWay(e as WheelEvent);
    if (way !== false) f.input(way);
  };
  const onTouch = () => f.input();
  const onDown = (e: Event) => {
    // Touches are gestures of their own (above): a tap that moves nothing never stops the following anyway.
    if ((e as PointerEvent).pointerType !== "touch") f.press(true);
  };
  const onUp = () => f.press(false);
  const onKey = (e: Event) => {
    const k = e as KeyboardEvent;
    const way = keyWay(k.key, k.shiftKey, typingIn(k.target));
    if (way !== false) f.input(way);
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

/** The page's own move of the thread, made again on a thread drawn again: true when it could be (its target is there). */
export type Again = () => boolean;

/**
 * A conversation's thread as React hands it over (callback refs `scroller` and `content`): bound whenever both are there,
 * bound again — the old one let go — when it is drawn again (its conversation read again after the read failed). The
 * page's last move on purpose (`release(again)`) is made again on such a thread, so a result link's place survives it;
 * it no longer stands once the user moves the thread themselves or sends (`toBottom`).
 */
export class ThreadBinding {
  private el: HTMLElement | null = null;
  private inner: HTMLElement | null = null;
  private follower: Follower | null = null;
  private unbind: (() => void) | null = null;
  private again: Again | null = null;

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
    this.again = null;
    this.follower?.toBottom();
  };

  readonly release = (again?: Again) => {
    this.again = again ?? null;
    this.follower?.release();
  };

  private rebind() {
    this.unbind?.();
    this.unbind = null;
    this.follower = null;
    if (!this.el || !this.inner) return;
    const b = bindFollower(
      this.el,
      this.inner,
      this.setAway,
      this.around?.(),
      () => (this.again = null),
      this.boxOf(this.el, this.inner),
    );
    this.follower = b.follower;
    this.unbind = b.unbind;
    if (!this.again) return;
    // Drawn again while the page's move stood: there again, not following.
    b.follower.release();
    if (!this.again()) this.toBottom();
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
