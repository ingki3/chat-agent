import { useCallback, useEffect, useRef, useState } from "react";

const NEAR = 80; // px from the bottom that still counts as "at the bottom"
const distance = (el: ScrollBox) => el.scrollHeight - el.scrollTop - el.clientHeight;
const scrollToEnd = (el: ScrollBox) => el.scrollTo({ top: el.scrollHeight });

/**
 * Whether the view still follows after a scroll event (#273 PR #278 review r1): at the bottom it follows; away from it,
 * it stops only when the view went **up** from where it was last seen (a scroll, or a resize the follower handled) —
 * the reader scrolling up, or the page moving to an earlier message. A view that did not go up was moved by the layout
 * (the browser clamping and anchoring it while a reply's buttons go and a new turn comes in the same frame): read as
 * the reader leaving, it lost the following under a question just sent.
 */
export function followsAfterScroll(o: {
  follows: boolean;
  distance: number;
  top: number;
  lastTop: number;
}): boolean {
  if (o.distance <= NEAR) return true;
  return o.follows && o.top >= o.lastTop;
}

/** What the follower needs of the scrolling element (tests give a fake). */
export type ScrollBox = {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  scrollTo(o: { top: number }): void;
};

/**
 * The follower of one scrolling element: at the end while it follows; `lastTop` is where the view was last seen — set
 * by every scroll event, every resize it handled, and right after each of its own moves to the end (the first one at
 * mount too — PR #278 review r2: a result link's jump in the same frame as the mount went up from there, not from 0).
 */
export class Follower {
  follows = true;
  private lastTop: number;

  constructor(
    private readonly el: ScrollBox,
    private readonly setAway: (away: boolean) => void,
  ) {
    this.lastTop = el.scrollTop;
  }

  private end(): void {
    scrollToEnd(this.el);
    this.lastTop = this.el.scrollTop;
  }

  /** Mounted: to the end. */
  start(): void {
    this.end();
  }

  /** "↓ 맨 아래로": following again, at the end. */
  toBottom(): void {
    this.follows = true;
    this.setAway(false);
    this.end();
  }

  /** A scroll event. */
  scrolled(): void {
    const top = this.el.scrollTop;
    this.follows = followsAfterScroll({
      follows: this.follows,
      distance: distance(this.el),
      top,
      lastTop: this.lastTop,
    });
    this.lastTop = top;
    // Still following but not at the end (the layout moved the view): back to the end.
    if (this.follows && distance(this.el) > NEAR) this.end();
    this.setAway(!this.follows);
  }

  /** The content changed height. */
  resized(): void {
    if (this.follows) return this.end();
    this.setAway(distance(this.el) > NEAR);
    this.lastTop = this.el.scrollTop;
  }
}

/**
 * Follows new content while the user is at the bottom; stops as soon as they scroll up, and offers a button
 * back down (FR-3.1). Growth is watched with a ResizeObserver, so streaming text, math and code blocks that
 * change height are all followed without an effect per token. Attach `scroller` to the scrolling element and
 * `content` to the element inside it that grows.
 */
export function useStickToBottom() {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follower = useRef<Follower | null>(null);
  const [away, setAway] = useState(false);

  const toBottom = useCallback(() => {
    if (follower.current) follower.current.toBottom();
    else {
      setAway(false);
      if (scroller.current) scrollToEnd(scroller.current);
    }
  }, []);

  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner) return;
    const f = new Follower(el, setAway);
    follower.current = f;
    const onScroll = () => f.scrolled();
    const ro = new ResizeObserver(() => f.resized());
    ro.observe(inner);
    el.addEventListener("scroll", onScroll, { passive: true });
    f.start();
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
      if (follower.current === f) follower.current = null;
    };
  }, []);

  return { scroller, content, away, toBottom };
}
