import { useCallback, useEffect, useRef, useState } from "react";

const NEAR = 80; // px from the bottom that still counts as "at the bottom"
const distance = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;
const scrollToEnd = (el: HTMLElement) => el.scrollTo({ top: el.scrollHeight });

/**
 * Whether the view still follows after a scroll event (#273 PR #278 review r1): at the bottom it follows; away from it,
 * it stops when the reader moved it — a scroll while the content's height is what it was. A scroll that comes with a
 * change of the content's height is the layout's own (the browser clamping or anchoring the view when a reply's
 * buttons go and a new turn comes in the same frame): read as the reader leaving, it lost the following under a
 * question just sent.
 */
export function followsAfterScroll(o: {
  follows: boolean;
  distance: number;
  height: number;
  lastHeight: number;
}): boolean {
  if (o.distance <= NEAR) return true;
  return o.follows && o.height !== o.lastHeight;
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
  const stick = useRef(true);
  const [away, setAway] = useState(false);

  const toBottom = useCallback(() => {
    stick.current = true;
    setAway(false);
    if (scroller.current) scrollToEnd(scroller.current);
  }, []);

  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner) return;
    // The content's height the last time it was seen (a resize, a scroll).
    let lastHeight = el.scrollHeight;
    const onScroll = () => {
      const height = el.scrollHeight;
      stick.current = followsAfterScroll({
        follows: stick.current,
        distance: distance(el),
        height,
        lastHeight,
      });
      lastHeight = height;
      // Still following but not at the bottom (the layout moved the view): back to the end.
      if (stick.current && distance(el) > NEAR) scrollToEnd(el);
      setAway(!stick.current);
    };
    const ro = new ResizeObserver(() => {
      lastHeight = el.scrollHeight;
      if (stick.current) scrollToEnd(el);
      else setAway(distance(el) > NEAR);
    });
    ro.observe(inner);
    el.addEventListener("scroll", onScroll, { passive: true });
    scrollToEnd(el);
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, []);

  return { scroller, content, away, toBottom };
}
