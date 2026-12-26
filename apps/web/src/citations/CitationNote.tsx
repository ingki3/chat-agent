import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react";
import { Link } from "react-router";
import {
  CITATION_MISSING_MARK,
  CITATION_UNBACKED_TEXT,
  citationMissingText,
  citationUnlinkedText,
  type CitationNotePart,
  type FinanceNotePart,
} from "@agentlee/shared";
import { ThreadFollow } from "../chat/scroll.js";
import { useFileViewHref } from "../files/context.js";
import { CitationMarkers } from "./CitationMarker.js";
import { segments, sourceLinkText, sourceSummary, sourceViews, type CitationView } from "./segments.js";
import { dataSourceViews, financeWarning, type DataSourceView } from "./source-note.js";
import { marksReady, missingMarks, subscribeMarks } from "./marks.js";
import "./citations.css";

/**
 * The answer text of a message with a citation note (#25): `[n]` markers become citation buttons with their
 * preview (side by side ones one chip, #150), paragraphs the server found without a citation are marked ⚠️.
 * Everything is text — page titles and quotes are never read as HTML.
 */
export function CitedText({ text, note }: { text: string; note: CitationNotePart }) {
  return (
    <>
      {segments(text, note).map((s, i) =>
        s.kind === "text" ? (
          <span key={i}>{s.text}</span>
        ) : s.kind === "markers" ? (
          <CitationMarkers key={i} views={s.views} />
        ) : (
          <span key={i} className="cite-missing" data-testid="citation-missing">
            {s.text}
            <span
              className="cite-missing-badge"
              role="img"
              title={CITATION_MISSING_MARK}
              aria-label={CITATION_MISSING_MARK}
            >
              ⚠️
            </span>
          </span>
        ),
      )}
    </>
  );
}

/** One source row: number, title (the link to the original, or the file viewer at the place), site · date. */
function SourceRow({ v }: { v: CitationView }) {
  const fileHref = useFileViewHref();
  const open = v.locator ? fileHref(v.locator.fileId, v.locator, v.citationId) : null;
  const name = sourceLinkText(v);
  return (
    <li className={v.ok ? "" : "warn"} data-testid="citation-source" data-status={v.status}>
      <span className="cite-n">{v.n}</span>
      <span className="cite-body">
        {open ? (
          // A file citation (#24): the file name and place open the viewer there.
          <Link className="cite-title" to={open} data-testid="citation-file-link">
            {v.title}
            {v.site ? ` · ${v.site}` : ""}
          </Link>
        ) : (
          name &&
          (v.href ? (
            <a
              className="cite-title"
              href={v.href}
              target="_blank"
              rel="noopener noreferrer nofollow"
              data-testid="citation-link"
            >
              {name}
            </a>
          ) : (
            <span className="cite-title">{name}</span>
          ))
        )}
        {!open && (v.title ? v.site || v.date : v.date) && (
          <span className="cite-meta">{[v.title ? v.site : null, v.date].filter(Boolean).join(" · ")}</span>
        )}
        {/* Only a failure says what it is: a verified row needs no label (#150). */}
        {!v.ok && (
          <span className="cite-status warn" data-testid="citation-status">
            {v.label}
          </span>
        )}
      </span>
    </li>
  );
}

/**
 * A recorded data source (#185): its name and, under it, the as-of time (time-sensitive data). A merged line (#400)
 * reads on as one text, "Yahoo Finance · 2026-12-03 ~ … (12개)"; where it wraps, the "·" stays with the name.
 */
function DataSourceRow({ d }: { d: DataSourceView }) {
  return (
    <li data-testid="source-data" data-kind={d.kind}>
      <span className="cite-n" aria-hidden="true">
        ·
      </span>
      <span className={d.merged ? "cite-body merged" : "cite-body"}>
        <span className="cite-title">{d.name}</span>
        {d.merged && "\u00a0· "}
        <span className="cite-meta" data-testid="source-as-of">
          {d.asOf}
        </span>
      </span>
    </li>
  );
}

/**
 * The summary line as a button (#391, Q4 (b)) — how it looks, apart from what it does (`MissingSummary`), so it can be
 * drawn on its own: closed, "⚠️ 출처 표시 없는 문단 N개 ▸" that shows the marks in the answer; open, "… ▾" that hides
 * them, and "다음 ↓" beside it that moves to the next marked paragraph. Each at least 24×24 CSS px (WCAG 2.2 2.5.8).
 */
export function MissingToggle({
  text,
  open,
  onToggle,
  onNext,
  toggleRef,
}: {
  text: string;
  open: boolean;
  onToggle?: () => void;
  onNext?: () => void;
  toggleRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <div className="notice warn cite-missing-summary">
      <button
        ref={toggleRef}
        type="button"
        className="cite-missing-jump"
        data-testid="citation-missing-warning"
        aria-expanded={open}
        aria-label={`${text} — ${open ? "눌러서 본문 표시 숨기기" : "눌러서 본문에 표시"}`}
        onClick={onToggle}
      >
        {text}
        <span className="cite-caret" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && (
        <button
          type="button"
          className="cite-missing-next"
          data-testid="citation-missing-next"
          aria-label="다음 출처 표시 없는 문단으로 이동"
          onClick={onNext}
        >
          다음
          <span className="cite-caret" aria-hidden="true">
            ↓
          </span>
        </button>
      )}
    </div>
  );
}

/**
 * "⚠️ 출처 표시 없는 문단 N개" (#202): one line under the answer. Its paragraphs are marked where they are in the answer
 * — shown only while this line is open (#391, Q4 (b): closed at first, each answer apart, never stored; `Parts` keeps
 * the state). Once the marks are drawn it is a button (`MissingToggle`): opening moves to the first marked paragraph
 * and focuses it — every time it opens — "다음 ↓" to the next (round again after the last), closing hides them and
 * keeps the focus here. Until the marks are drawn (the renderer still loading, or failed), and for an answer still
 * being written or a note stored before #202, it is the count as text.
 */
function MissingSummary({
  count,
  markId,
  open = false,
  onOpenChange,
}: {
  count: number;
  markId: string | undefined;
  open?: boolean;
  onOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const next = useRef(0);
  const toggleRef = useRef<HTMLButtonElement>(null);
  // Opened by a press: move once the answer is drawn open (its ⚠️ take room in the lines again).
  const moveOnOpen = useRef(false);
  // In a conversation's thread: the jump stops its following, so a reply still growing never pulls it back (#279).
  const release = useContext(ThreadFollow);
  const text = citationMissingText(count);
  const ready = useSyncExternalStore(
    subscribeMarks,
    useCallback(() => marksReady(markId), [markId]),
    () => false,
  );
  const jump = useCallback(() => {
    const marks = markId ? missingMarks(markId) : [];
    if (!marks.length) return;
    const el = marks[next.current % marks.length]!;
    next.current = (next.current + 1) % marks.length;
    // Made again on a thread drawn again (its conversation read again), until the user moves or sends: the answer by
    // its message's id and the paragraph by its place in it — the marks' own id is drawn anew with the answer (#279).
    const answer = el.closest<HTMLElement>('[data-testid="assistant"]');
    const answerId = answer?.id;
    const nth = answer ? [...answer.querySelectorAll("[data-cite-missing]")].indexOf(el) : -1;
    release?.(
      answerId && nth >= 0
        ? () => {
            const again = document
              .getElementById(answerId)
              ?.querySelectorAll<HTMLElement>("[data-cite-missing]")[nth];
            again?.scrollIntoView({ block: "center" });
            return !!again;
          }
        : undefined,
    );
    // At once in a thread that follows (#356): a press during a smooth move would make the rest of it the user's.
    el.scrollIntoView({ block: "center", behavior: release ? "auto" : "smooth" });
    el.focus({ preventScroll: true });
  }, [markId, release]);
  useEffect(() => {
    if (!open || !moveOnOpen.current) return;
    moveOnOpen.current = false;
    jump();
  }, [open, jump]);
  if (!markId || !ready || !onOpenChange)
    return (
      <div className="notice warn cite-missing-summary">
        <span data-testid="citation-missing-warning">{text}</span>
      </div>
    );
  const toggle = () => {
    if (open) {
      onOpenChange(false);
      // The focus stays on this line — also where a press does not focus a button (Safari).
      toggleRef.current?.focus();
      return;
    }
    // From the first marked paragraph again, every time it opens (spec 기본값 12).
    next.current = 0;
    moveOnOpen.current = true;
    onOpenChange(true);
  };
  return <MissingToggle text={text} open={open} onToggle={toggle} onNext={jump} toggleRef={toggleRef} />;
}

/**
 * The answer's one source note (#185, #150): every source the answer used, the same way for every kind — numbered
 * citations of web pages and files (`citation_note`) and recorded data sources such as finance results
 * (`finance_note`), what is missing, and the investment disclaimer when the server stored one (#256: an answer whose
 * only finance tool was the exchange rate has `""` — nothing to show).
 * - The warnings come first: paragraphs without a citation (#202: one line with the count — the paragraphs are
 *   marked in the answer, never repeated here), figures without their source and as-of time.
 * - The list is folded behind a summary row ("출처 N개 · 모두 확인됨 ▸"): the verified citations and the data
 *   sources (#400 — each with its as-of time, FR-7.6; the same source three times or more is one line). A citation
 *   that is not verified is never folded away ("⚠️ 확인 안 된 출처 N개", PRD FR-5.2, 수용 기준 3).
 * Nothing when there is nothing to show (no source, no warning, no disclaimer).
 *
 * A citation note without sources (`unbacked`, #185 — the answer used no source, its `[n]` cite nothing) is no
 * source: its markers are flagged ⚠️ in the text, and here it is one short notice, never a source box (unless the
 * answer has a finance part with something to show, whose box then carries the notice — #256: an exchange-rate note
 * may have nothing, and then the notice stands alone).
 *
 * Numbers no citation of the answer stands for (`unknown_source`, #383) have no source to list: one line with the
 * warnings, right after the paragraphs' line — "⚠️ 근거에 연결되지 않은 번호 N개: 1·2·…" — never folded, never a row
 * each, and not counted as sources in the summary row. Their chips in the text keep their ⚠️. While the answer is still
 * being written (its note can come before `done`) the line waits, as the chips do.
 */
export function SourceNote({
  citation,
  finance,
  text,
  markId,
  marksOpen = false,
  onMarksOpen,
  streaming = false,
  defaultExpanded = false,
}: {
  citation?: CitationNotePart | undefined;
  finance?: FinanceNotePart | undefined;
  text?: string | undefined;
  /** The answer's marked paragraphs (`data-cite-missing`): the summary line moves to them. */
  markId?: string | undefined;
  /** #391: whether the answer shows its marks, and how the summary line opens or closes them (`Parts`' state). */
  marksOpen?: boolean | undefined;
  onMarksOpen?: ((open: boolean) => void) | undefined;
  /** The answer is still being written (#383): no line for its unlinked numbers yet. */
  streaming?: boolean;
  /** Starts unfolded (tests; the chat screen starts folded). */
  defaultExpanded?: boolean;
}) {
  const unbacked = citation?.unbacked === true;
  // One pass over the note's entries (already by number, statuses already read as the screen reads them): the ones
  // with a source are listed and counted; the unlinked numbers go to their one line.
  const all = citation && !unbacked ? sourceViews(citation) : [];
  const views = all.filter((v) => v.status !== "unknown_source");
  const unlinked = all.filter((v) => v.status === "unknown_source").map((v) => v.n);
  const unlinkedLine = !streaming && unlinked.length > 0 && (
    <div className="notice warn" data-testid="citation-unlinked">
      {citationUnlinkedText(unlinked)}
    </div>
  );
  const data = dataSourceViews(finance);
  const unbackedNotice = unbacked && (
    <div className="notice warn" data-testid="citation-unbacked">
      {CITATION_UNBACKED_TEXT}
    </div>
  );
  const [expanded, setExpanded] = useState(defaultExpanded);
  const listId = useId();
  const dataListId = useId();
  if (unbacked && !finance) return unbackedNotice;
  // The paragraphs without a citation: the ranges that fit the text (old notes' ranges too — #202 keeps them).
  const missingCount = (unbacked ? [] : (citation?.missing ?? [])).filter(
    (m) => m.start < m.end && (text === undefined || m.end <= text.length),
  ).length;
  const financeMissing = financeWarning(finance);
  const disclaimer = finance?.disclaimer;
  // Nothing for a box (#256 review 1: an exchange-rate note can have no source, no warning and no disclaimer — a
  // refused call under an answer without figures): the unbacked notice alone, as without a finance part.
  if (!views.length && !data.length && !missingCount && !financeMissing && !disclaimer && !unlinkedLine)
    return unbacked ? unbackedNotice : null;
  const summary = sourceSummary(views);
  const total = views.length + data.length;
  const summaryText = views.length
    ? `출처 ${total}개 · ${summary.failed ? `⚠️ 확인 안 된 출처 ${summary.failed}개` : "모두 확인됨"}`
    : `출처 ${total}개`;
  // Folding hides verified citations and data sources: with neither there is nothing to fold.
  const foldable = summary.failed < summary.total || data.length > 0;
  const shown = expanded || !foldable ? views : views.filter((v) => !v.ok);
  // The lists the button opens — those that are drawn.
  const listIds = [views.length > 0 && listId, data.length > 0 && dataListId].filter(Boolean).join(" ");
  return (
    <div className="cite-note source-note" data-testid="source-note">
      {unbackedNotice}
      {missingCount > 0 && (
        <MissingSummary count={missingCount} markId={markId} open={marksOpen} onOpenChange={onMarksOpen} />
      )}
      {unlinkedLine}
      {financeMissing && (
        <div className="notice warn" data-testid="finance-missing">
          {financeMissing}
        </div>
      )}
      {total > 0 && (
        <div className={`cite-summary${summary.failed ? " warn" : ""}`}>
          {foldable ? (
            <button
              type="button"
              className="cite-toggle"
              aria-expanded={expanded}
              aria-controls={listIds}
              data-testid="citation-toggle"
              onClick={() => setExpanded((e) => !e)}
            >
              <span data-testid="citation-summary">{summaryText}</span>
              <span className="cite-caret" aria-hidden="true">
                {expanded ? "▾" : "▸"}
              </span>
            </button>
          ) : (
            <span data-testid="citation-summary">{summaryText}</span>
          )}
        </div>
      )}
      {views.length > 0 && (
        <ol id={listId} className="cite-sources" aria-label="출처" hidden={shown.length === 0}>
          {shown.map((v) => (
            <SourceRow key={v.n} v={v} />
          ))}
        </ol>
      )}
      {data.length > 0 && (
        <ul
          id={dataListId}
          className="cite-sources source-data"
          aria-label="데이터 출처·기준 시각"
          hidden={!expanded}
        >
          {expanded && data.map((d) => <DataSourceRow key={d.key} d={d} />)}
        </ul>
      )}
      {disclaimer && (
        <p className="source-disclaimer" data-testid="source-disclaimer">
          {disclaimer}
        </p>
      )}
    </div>
  );
}

/** A citation note alone (tests, and any caller without a finance part): the same source note. */
export function CitationSources({
  note,
  text,
  defaultExpanded = false,
}: {
  note: CitationNotePart;
  text?: string | undefined;
  defaultExpanded?: boolean;
}) {
  return <SourceNote citation={note} text={text} defaultExpanded={defaultExpanded} />;
}
