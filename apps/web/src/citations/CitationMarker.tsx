import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import type { CitationView } from "./segments.js";
import { useFileViewHref } from "../files/context.js";
import "./citations.css";

/**
 * Markers side by side (`[1][3]`) as one small superscript chip, `1·3` (#150) — each number its own button with
 * its own preview, a failed one with ⚠️. A single marker is a chip of one.
 */
export function CitationMarkers({ views }: { views: readonly CitationView[] }) {
  return (
    <span
      className={`cite-group${views.every((v) => v.ok) ? "" : " warn"}`}
      role="group"
      aria-label={`출처 ${views.map((v) => v.n).join(", ")}`}
      data-testid="citation-chip"
    >
      {views.map((v, i) => (
        <Fragment key={`${v.n}-${i}`}>
          {i > 0 && (
            <span className="cite-sep" aria-hidden="true">
              ·
            </span>
          )}
          <CitationMarker view={v} />
        </Fragment>
      ))}
    </span>
  );
}

/**
 * One `[n]` at the end of a sentence (#25, PRD FR-5.1·5.3), drawn as its number inside the chip. Desktop: hovering shows the preview; a click pins
 * it. Mobile: a tap opens it, another tap (or a tap elsewhere, or Esc) closes it. The preview shows the quoted
 * passage and "원문 열기". A citation that is not verified carries ⚠️ in the marker itself and in the preview.
 *
 * Titles, sites and quotes are page text: rendered as text, never as HTML.
 */
export function CitationMarker({ view }: { view: CitationView }) {
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const id = useId();
  const open = hover || pinned;
  useEffect(() => {
    if (!pinned) return;
    const away = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setPinned(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPinned(false);
        setHover(false);
      }
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [pinned]);
  return (
    <span
      ref={ref}
      className="cite-anchor"
      onPointerEnter={(e) => e.pointerType === "mouse" && setHover(true)}
      onPointerLeave={(e) => e.pointerType === "mouse" && setHover(false)}
    >
      <button
        type="button"
        className={`cite-marker${view.ok ? "" : " warn"}`}
        data-testid="citation-marker"
        data-status={view.status}
        aria-expanded={open}
        aria-controls={id}
        aria-label={`출처 ${view.n}: ${view.label}`}
        onClick={() => setPinned((p) => !p)}
      >
        {view.n}
        {view.ok ? "" : "⚠️"}
      </button>
      {open && <CitationPreview id={id} view={view} />}
    </span>
  );
}

/** Space kept between a preview and the edge of the area it is shown in (px). */
const PREVIEW_GAP = 8;

/**
 * What can be seen of the area `el` is shown in: every scroll container around it (a table's wrapper, the
 * conversation `.thread`, the family share `.page`) cut to what each shows, and to the window.
 */
function visibleArea(el: HTMLElement): { left: number; right: number } {
  let left = 0;
  let right = document.documentElement.clientWidth;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (getComputedStyle(p).overflowX === "visible") continue;
    const r = p.getBoundingClientRect();
    left = Math.max(left, r.left + p.clientLeft);
    right = Math.min(right, r.left + p.clientLeft + p.clientWidth);
  }
  return { left, right };
}

/**
 * Keeps an open preview inside what can be seen (#261 3차 재계획): it opens at its marker, as always; where its right
 * edge would pass the visible area's (a marker near the end of a line on a phone, a list indented for four-digit
 * numbers), it moves left by that much, never past the area's left edge, and is narrowed to the area when wider.
 * Placed again when the window is resized and when anything around it scrolls (a wide table scrolled sideways under
 * an open preview — 4차 리뷰), so both of its edges, and its "원문 열기", stay in view. Nothing moves when it fits
 * (the desktop's placement is unchanged).
 */
function useKeptInside(ref: { current: HTMLElement | null }) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      el.style.left = "";
      el.style.maxWidth = "";
      const area = visibleArea(el);
      const room = area.right - area.left - 2 * PREVIEW_GAP;
      if (el.getBoundingClientRect().width > room) el.style.maxWidth = `${Math.max(room, 0)}px`;
      const r = el.getBoundingClientRect();
      let shift = 0;
      if (r.right > area.right - PREVIEW_GAP) shift = area.right - PREVIEW_GAP - r.right;
      if (r.left + shift < area.left + PREVIEW_GAP) shift = area.left + PREVIEW_GAP - r.left;
      if (shift) el.style.left = `${parseFloat(getComputedStyle(el).left) + shift}px`;
    };
    let frame = 0;
    const later = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          place();
        });
    };
    place();
    window.addEventListener("resize", later);
    // Scroll events do not bubble: caught on the way down, from whichever container scrolls.
    document.addEventListener("scroll", later, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", later);
      document.removeEventListener("scroll", later, { capture: true });
    };
  }, [ref]);
}

export function CitationPreview({ id, view }: { id?: string; view: CitationView }) {
  const fileHref = useFileViewHref();
  const open = view.locator ? fileHref(view.locator.fileId, view.locator, view.citationId) : null;
  const ref = useRef<HTMLSpanElement>(null);
  useKeptInside(ref);
  return (
    <span
      ref={ref}
      id={id}
      role="tooltip"
      className={`cite-preview${view.ok ? "" : " warn"}`}
      data-testid="citation-preview"
      data-status={view.status}
    >
      <span className={`cite-status${view.ok ? " ok" : " warn"}`}>{view.label}</span>
      {view.title && <span className="cite-title">{view.title}</span>}
      {(view.site || view.date) && (
        <span className="cite-meta">{[view.site, view.date].filter(Boolean).join(" · ")}</span>
      )}
      {view.quote && (
        <span className="cite-quote">
          <span className="cite-quote-label">{view.ok ? "인용 구절" : "인용하려던 구절"}</span>
          <q>{view.quote}</q>
        </span>
      )}
      {/* A file citation (#24): opens the viewer at the passage — a link, so a tap works (no hover needed). */}
      {open && (
        <Link className="cite-open" to={open} data-testid="citation-open-file">
          파일에서 보기 →
        </Link>
      )}
      {view.href && (
        <a className="cite-open" href={view.href} target="_blank" rel="noopener noreferrer nofollow">
          원문 열기 ↗
        </a>
      )}
    </span>
  );
}
