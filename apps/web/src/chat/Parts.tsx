import {
  Fragment,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import {
  catalogued,
  type Catalogued,
  exactNumber,
  figureMarkers,
  fileKindOf,
  redactForDisplay,
  type CitationNotePart,
  type PublicPart,
  type ResearchKind,
} from "@agentlee/shared";
import { Link } from "react-router";
import { files } from "../api.js";
import { FileViewContext, useFileViewHref } from "../files/context.js";
import { kindName, useBigUploads } from "./big-upload.js";
import { PlainText, RichText } from "./RichText.js";
import type { MarkdownCite } from "./Markdown.js";
import { CitationMarkers } from "../citations/CitationMarker.js";
import { SourceNote } from "../citations/CitationNote.js";
import { sourceNoteOf, type SourceNoteParts } from "../citations/source-note.js";
import { markerNumbers } from "../citations/markdown.js";
import { citationNoteOf, citationView } from "../citations/segments.js";
import { ArtifactCard } from "../artifacts/ArtifactCard.js";
import { MotionMaking } from "../artifacts/MotionCard.js";
import { makesMotion } from "./motion-play.js";
import { FinanceTable } from "./FinanceChart.js";
import { DiscussionCard } from "./DiscussionCard.js";
import { ResearchCard } from "./ResearchCard.js";
import { ScheduleCard } from "../schedules/ScheduleCard.js";
import { proposalIds } from "../schedules/format.js";
import { MemoryCard } from "../instructions/MemoryCard.js";
import { memoryProposalIds } from "../instructions/memory-card.js";
import { VideoCard } from "./VideoCard.js";
import { PlaceList } from "./places/PlaceList.js";
import { videoJobIds } from "./video-card.js";
import { ComposeCard } from "./ComposeCard.js";
import { composeJobIds } from "./compose-card.js";
import { AnswerFigures, WebFigure, type FigureRef } from "./WebFigure.js";

type ToolCall = Extract<PublicPart, { type: "tool_call" }>;
type ToolResult = Extract<PublicPart, { type: "tool_result" }>;
type TablePart = Extract<PublicPart, { type: "table" }>;
type DividerPart = Extract<PublicPart, { type: "divider" }>;

export const RUNTIME_LABEL: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };
const runtimeClass = (r: string | null | undefined) =>
  r === "codex" ? "codex" : r === "claude-code" ? "claude" : "none";

/** Short, single-line, secret-free JSON for the tool details (FR-3.4). */
export function summarize(value: unknown, max = 240): string {
  if (value === null || value === undefined) return "—";
  let s: string;
  try {
    s = typeof value === "string" ? value : JSON.stringify(redactForDisplay(value));
  } catch {
    s = String(value);
  }
  if (typeof value === "string") s = String(redactForDisplay(s));
  s = s.replace(/\s+/g, " ");
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : s;
}

type Segment =
  | { kind: "part"; part: PublicPart; index: number }
  | { kind: "tools"; calls: ToolCall[]; results: Map<string, ToolResult>; index: number };

/**
 * Display order: consecutive tool calls share one status line; everything else stays in order. Results are
 * linked to their call by `callId` across the whole reply (text may come between a call and its result), and
 * take no place of their own.
 */
export function segments(parts: readonly PublicPart[]): Segment[] {
  const results = new Map<string, ToolResult>();
  for (const p of parts) if (p.type === "tool_result") results.set(p.callId, p);
  const out: Segment[] = [];
  parts.forEach((part, index) => {
    if (part.type === "tool_result") return;
    if (part.type === "tool_call") {
      const last = out.at(-1);
      if (last?.kind === "tools") last.calls.push(part);
      else out.push({ kind: "tools", calls: [part], results, index });
    } else out.push({ kind: "part", part, index });
  });
  return out;
}

function Tools({
  calls,
  results,
  streaming,
}: {
  calls: ToolCall[];
  results: Map<string, ToolResult>;
  streaming: boolean;
}) {
  const running = calls.filter((c) => !results.has(c.id));
  const failed = calls.filter((c) => results.get(c.id)?.isError).length;
  const names = [...new Set(calls.map((c) => c.name))].join(", ");
  const summary =
    streaming && running.length > 0
      ? `⏳ ${[...new Set(running.map((c) => c.name))].join(", ")} 실행 중…`
      : `도구 사용 ${calls.length}개 · ${names}${failed ? ` · 실패 ${failed}개` : ""}`;
  return (
    <details className="tools" data-testid="tools">
      <summary aria-live={streaming ? "polite" : undefined}>{summary}</summary>
      {calls.map((c) => {
        const r = results.get(c.id);
        return (
          <div key={c.id} className="t">
            <b>{c.name}</b>
            <span className="tin">{summarize(c.input)}</span>
            <span className="tout">
              {r ? (
                <>
                  → {r.isError && <span className="badge err">오류</span>} {summarize(r.output)}
                </>
              ) : streaming ? (
                " → 실행 중…"
              ) : (
                " → 결과 없음"
              )}
            </span>
          </div>
        );
      })}
    </details>
  );
}

type Cell = string | number | null | undefined;
/** Column order: numbers by value, text by Korean collation; empty cells last either way. */
export function compareCells(a: Cell, b: Cell, dir: 1 | -1): number {
  const ea = a === null || a === undefined || a === "";
  const eb = b === null || b === undefined || b === "";
  if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
  if (typeof a === "number" && typeof b === "number") return (a - b) * dir;
  return String(a).localeCompare(String(b), "ko", { numeric: true }) * dir;
}

/**
 * Structured table part (finance, #31): numbers right-aligned and exact (every digit, #306), sortable by any column (click the header again to
 * reverse; the original order comes back on the third click). A finance table carries a source and an as-of column
 * on every row and is the same data as its `table` artifact (CSV download there).
 */
export function TableView({ t }: { t: TablePart }) {
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const numeric = t.columns.map((c) => t.rows.some((r) => typeof r[c.key] === "number"));
  const rows = useMemo(() => {
    if (!sort) return t.rows;
    return [...t.rows].sort((a, b) => compareCells(a[sort.key], b[sort.key], sort.dir));
  }, [t.rows, sort]);
  const toggle = (key: string) =>
    setSort((s) => (s?.key !== key ? { key, dir: 1 } : s.dir === 1 ? { key, dir: -1 } : null));
  return (
    <div className={`tablewrap table-part${t.rows.length > 12 ? " tall" : ""}`} data-testid="table-part">
      <table>
        <thead>
          <tr>
            {t.columns.map((c, i) => {
              const on = sort?.key === c.key;
              return (
                <th
                  key={c.key}
                  className={numeric[i] ? "num" : undefined}
                  aria-sort={on ? (sort.dir === 1 ? "ascending" : "descending") : "none"}
                >
                  <button type="button" className="sort" onClick={() => toggle(c.key)}>
                    {c.label}
                    {c.unit ? <span className="muted"> ({c.unit})</span> : null}
                    <span aria-hidden="true" className="sort-mark">
                      {on ? (sort.dir === 1 ? " ▲" : " ▼") : ""}
                    </span>
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri}>
              {t.columns.map((c, i) => {
                const v = r[c.key];
                return (
                  <td key={c.key} className={numeric[i] ? "num" : undefined}>
                    {v === null || v === undefined ? "—" : typeof v === "number" ? exactNumber(v) : v}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {(t.source || t.asOf) && (
        <div className="small muted caption">
          {t.source && <>출처: {t.source}</>}
          {t.source && t.asOf && " · "}
          {t.asOf && <>기준: {t.asOf}</>}
        </div>
      )}
    </div>
  );
}

/** `── 여기부터 Codex · ○○ ──` and "앞부분은 요약해서 넘겼어요" (FR-3.5). */
export function DividerView({ d }: { d: DividerPart }) {
  return (
    <div className="divider" role="separator" data-testid="divider">
      {d.kind === "runtime_switch" && d.runtime ? (
        <>
          여기부터 <span className={`dot ${runtimeClass(d.runtime)}`} />
          {/* The server's label names the model as the chip does (#19); older dividers carry only the ids. */}
          {d.label.replace(/^여기부터\s*/, "") ||
            [RUNTIME_LABEL[d.runtime] ?? d.runtime, d.model].filter(Boolean).join(" · ")}
        </>
      ) : (
        d.label || (d.kind === "summary" ? "앞부분은 요약해서 넘겼어요" : "")
      )}
    </div>
  );
}

/** The card of a `research` part, by what its job is (#725): a new kind needs one here, by a name of the catalogue. */
const JOB_CARDS: Readonly<Record<ResearchKind, Catalogued<(jobId: string) => ReactElement>>> = {
  research: catalogued("card.research", (id) => <ResearchCard jobId={id} />),
  discussion: catalogued("card.discussion", (id) => <DiscussionCard jobId={id} />),
};

const PartView = memo(function PartView({
  part,
  cite,
  text,
  offset,
  sources,
  visual,
  live,
  streaming = false,
  placed = false,
  marksOpen,
  onMarksOpen,
}: {
  part: PublicPart;
  /** Charts, cards and callouts drawn (#265 R7: an assistant's answer). */
  visual: boolean;
  /** A web picture (#307) its answer's text places with its marker: drawn there, not here. */
  placed?: boolean;
  /** This text part is the growing end of a reply being written (#265 R5). */
  live: boolean;
  cite?: MarkdownCite | undefined;
  text: string;
  /** A text part: where it starts in the answer text (the note's ranges point into it, #202). */
  offset: number;
  /** The answer's source note parts (#185): drawn once, as one box, where the first of them is. */
  sources?: SourceNoteParts | undefined;
  /** The whole answer is still being written (#383: its note may come before `done` — the box waits with its lines). */
  streaming?: boolean;
  /** #391: the source note's part only — whether the answer shows its marks, and how its summary line sets it. */
  marksOpen?: boolean | undefined;
  onMarksOpen?: ((open: boolean) => void) | undefined;
}) {
  switch (part.type) {
    case "text":
      // A text part marked `plain` (#242 — a 깊이 조사 card's summary): as written, never read as markdown.
      return part.plain ? (
        <PlainText text={part.text} />
      ) : (
        <RichText text={part.text} cite={cite} offset={offset} visual={visual} live={live} />
      );
    // The source note (#185): a citation note and a finance note of the same answer are one "출처" box.
    case "citation_note":
    case "finance_note":
      return sources ? (
        <SourceNote
          citation={sources.citation}
          finance={sources.finance}
          text={text}
          markId={cite?.markId}
          marksOpen={marksOpen}
          onMarksOpen={onMarksOpen}
          streaming={streaming}
        />
      ) : null;
    // A place list (#362): the places by number with their links, and their pins on a map in its own frame.
    // A finance table with the chart made from the same numbers (#306): the chart above, the table one switch away.
    case "table":
      if (part.map) return <PlaceList part={{ ...part, map: part.map }} />;
      return part.chart ? (
        <FinanceTable part={part} chart={part.chart} renderTable={(t) => <TableView t={t} />} />
      ) : (
        <TableView t={part} />
      );
    case "divider":
      return <DividerView d={part} />;
    // An artifact the reply made or changed (#28): a card that opens the artifact page (#172).
    case "artifact_ref":
      return <ArtifactCard id={part.artifactId} version={part.version} />;
    // Citation refs and files (#22) get their real views later; until then a plain chip.
    case "citation_ref":
      return <span className="chip small">{part.label ?? "출처"}</span>;
    case "file_ref":
      // A web picture (#307): where its marker stands in the answer — or here, under it, when the text has none.
      if (part.figure)
        return placed ? null : <WebFigure fig={{ fileId: part.fileId, figure: part.figure }} />;
      return <FileRef part={part} preview />;
    // A 깊이 조사 job (#211), or a 토론 (#665): its plan, progress and end.
    case "research":
      return JOB_CARDS[part.kind ?? "research"].item(part.jobId);
    default:
      return null;
  }
});

type ToolCard = { ids: (parts: readonly PublicPart[]) => string[]; view: (id: string) => ReactElement };
/** The cards drawn from a tool's result, under the tool line in this order (#608): a new one goes in here. */
const TOOL_CARDS: readonly Catalogued<ToolCard>[] = [
  // `schedule_create` (#55): its proposal's confirmation card.
  catalogued("card.schedule", { ids: proposalIds, view: (id) => <ScheduleCard key={id} id={id} /> }),
  // `memory_propose` (#145): its bundle's card — the owner's only.
  catalogued("card.memory", { ids: memoryProposalIds, view: (id) => <MemoryCard key={id} id={id} /> }),
  // `video_generate` (#238 stage 3): its confirmation card, then its progress and the video.
  catalogued("card.video", { ids: videoJobIds, view: (id) => <VideoCard key={id} jobId={id} /> }),
  // `compose_video` (#238 stage 4, review R10): its job's card — linked by the call's id to its result.
  catalogued("card.compose", { ids: composeJobIds, view: (id) => <ComposeCard key={id} jobId={id} /> }),
];

/** No account (a shared page, a screen alone): nothing to hear of. */
const noLists = () => () => {};
const noVersion = () => 0;

/**
 * A file of the conversation (#22, #49): a download link to the original, and — where the conversation is known —
 * "보기", the viewer of its extracted text (#24; a link: click or tap, nothing needs hover).
 */
export function FileRef({
  part,
  preview = false,
}: {
  part: Extract<PublicPart, { type: "file_ref" }>;
  /**
   * A reply's file (#238): an image is shown in place, an audio file gets a player — both from the server's own
   * `?inline=1` (it serves only raster images and audio inline; anything else stays a download).
   */
  preview?: boolean;
}) {
  const view = useFileViewHref()(part.fileId);
  // Its name as the account names it now (#376 U3 reviews 4–6): the newest the server gave it — the message's or the
  // account's, by the one rule (`hearName`, by time alone) — the same name for the link, the image's text and every
  // label. The message's name (its time not known) is heard by the account too: not the account's settled name, nor one
  // settled against, by its kind here and everywhere, and the conversation's list is read again — its name settles it.
  const lists = useBigUploads()?.lists;
  const conversationId = useContext(FileViewContext) ?? undefined;
  useSyncExternalStore(lists?.subscribe ?? noLists, lists?.version ?? noVersion, lists?.version ?? noVersion);
  const given = part.name ?? undefined;
  useEffect(() => {
    lists?.heardIn(part.fileId, given, conversationId);
  }, [lists, part.fileId, given, conversationId]);
  const named = lists ? lists.nameWith(part.fileId, given) : given;
  const kind = fileKindOf(given ?? "");
  const name = named ?? (given === undefined ? undefined : kindName(kind));
  const shown = { ...part, name };
  if (!preview) return <FileChip part={shown} view={view} />;
  const media =
    kind === "png" || kind === "jpg" || kind === "webp"
      ? "image"
      : kind === "mp3" || kind === "m4a" || kind === "aac" || kind === "wav"
        ? "audio"
        : undefined;
  const chip = <FileChip part={shown} view={view} />;
  if (!media) return chip;
  return (
    <span className="fileref-media" data-testid="file-ref-media">
      {media === "image" ? (
        <a href={files.url(part.fileId, true)} target="_blank" rel="noopener noreferrer">
          <img
            className="fileref-image"
            src={files.url(part.fileId, true)}
            alt={name ?? "이미지"}
            loading="lazy"
            data-testid="file-ref-image"
          />
        </a>
      ) : (
        <audio
          className="fileref-audio"
          controls
          preload="metadata"
          src={files.url(part.fileId, true)}
          aria-label={`${name ?? "음성"} 재생`}
          data-testid="file-ref-audio"
        />
      )}
      {chip}
    </span>
  );
}

function FileChip({ part, view }: { part: Extract<PublicPart, { type: "file_ref" }>; view: string | null }) {
  return (
    <span className="fileref-group">
      <a className="chip small fileref" href={files.url(part.fileId)} download data-testid="file-ref">
        📎 {part.name ?? "파일"}
      </a>
      {view && (
        <Link
          className="chip small fileref-open"
          to={view}
          data-testid="file-ref-open"
          aria-label={`${part.name ?? "파일"} 보기`}
        >
          보기
        </Link>
      )}
    </span>
  );
}

/**
 * The ranges of a note the answer marks in place (#202): only a note whose ranges are the screen's own blocks
 * (`units: 2`, review 4차; `units: 3` with drawn charts and cards as units, #265). An older note's ranges came from a
 * line split the screen does not draw — they are only
 * counted ("출처 표시 없는 문단 N개" as text), never marked.
 */
export function markedRanges(note: CitationNotePart): CitationNotePart["missing"] | undefined {
  return (note.units === 2 || note.units === 3) && !note.unbacked && note.missing.length
    ? note.missing
    : undefined;
}

export function Parts({
  parts,
  streaming = false,
  visual = false,
}: {
  parts: readonly PublicPart[];
  streaming?: boolean;
  /** An assistant's answer: its charts, cards and callouts are drawn (#265 R7) — never a user's message. */
  visual?: boolean;
}) {
  // Citations (#25): once the answer is finished and carries the server's note, `[n]` become citation buttons.
  const note = streaming ? undefined : citationNoteOf(parts);
  // The answer's paragraphs without a citation are marked in its text with this id (#202): the note's summary
  // line moves to them.
  const markId = useId();
  // #391 (Q4 (b)): the marks show only while the summary line is open — this answer's own state, closed at first and
  // never stored (a new screen starts closed; the next answer streaming leaves it as it is).
  const [marksOpen, setMarksOpen] = useState(false);
  const cite = useMemo<MarkdownCite | undefined>(() => {
    if (!note) return undefined;
    const byN = new Map(note.citations.map((c) => [c.n, c]));
    return {
      numbers: markerNumbers(note),
      markers: note.markers,
      render: (ns) => <CitationMarkers views={ns.map((n) => citationView(n, byN.get(n)))} />,
      ...(markedRanges(note) ? { missing: markedRanges(note)!, markId } : {}),
    };
  }, [note, markId]);
  // The answer text as the server joined it (the note's ranges point into it), and where each text part starts.
  const answer = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
  const offsets = new Map<number, number>();
  parts.reduce((at, p, i) => {
    if (p.type !== "text") return at;
    offsets.set(i, at);
    return at + p.text.length;
  }, 0);
  const sources = useMemo(() => sourceNoteOf(parts), [parts]);
  // The answer's web pictures (#307): its own `file_ref` figures by number, and the numbers its text places.
  const figures = useMemo(() => {
    const m = new Map<number, FigureRef>();
    for (const p of parts)
      if (p.type === "file_ref" && p.figure && !m.has(p.figure.n))
        m.set(p.figure.n, { fileId: p.fileId, figure: p.figure });
    return m;
  }, [parts]);
  // The same parse the text's markdown makes (`figureMarkers`, no shortcut on the raw text: `&#91;그림 1&#93;` is the
  // same marker) — only for an answer that has figures.
  const placed = useMemo(
    () => new Set(figures.size ? parts.flatMap((p) => (p.type === "text" ? figureMarkers(p.text) : [])) : []),
    [parts, figures],
  );
  const figureCtx = useMemo(
    () => (visual && (figures.size > 0 || streaming) ? { figures, pending: streaming } : null),
    [visual, figures, streaming],
  );
  return (
    <AnswerFigures.Provider value={figureCtx}>
      {/* #391: one class shows or hides the answer's marks (CSS only — nothing is parsed or drawn again). */}
      <div className={marksOpen ? "cite-marks" : "cite-marks cite-marks-closed"}>
        {segments(parts).map((s) =>
          s.kind === "tools" ? (
            <Fragment key={`t${s.index}`}>
              <Tools calls={s.calls} results={s.results} streaming={streaming} />
              {TOOL_CARDS.map(({ item: card }) =>
                card
                  .ids([
                    ...s.calls,
                    ...s.calls.flatMap((c) => (s.results.has(c.id) ? [s.results.get(c.id)!] : [])),
                  ])
                  .map((id) => card.view(id)),
              )}
            </Fragment>
          ) : (
            <PartView
              key={s.index}
              part={s.part}
              cite={cite}
              text={answer}
              offset={offsets.get(s.index) ?? 0}
              sources={sources && s.index === sources.at ? sources : undefined}
              streaming={streaming}
              visual={visual}
              live={streaming && s.index === parts.length - 1 && s.part.type === "text"}
              placed={visual && s.part.type === "file_ref" && !!s.part.figure && placed.has(s.part.figure.n)}
              {...(sources && s.index === sources.at ? { marksOpen, onMarksOpen: setMarksOpen } : {})}
            />
          ),
        )}
        {streaming && makesMotion(parts) && <MotionMaking />}
      </div>
    </AnswerFigures.Provider>
  );
}

/** Plain text of a reply, for "⧉ 복사". */
export const textOf = (parts: readonly PublicPart[]) =>
  parts
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("\n\n")
    .trim();
