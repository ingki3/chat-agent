import type { Nodes, Paragraph, Parents, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { mathFromMarkdown } from "mdast-util-math";
import { gfm } from "micromark-extension-gfm";
import { math } from "micromark-extension-math";
import { z } from "zod";
import { splitBlocks } from "./blocks.js";
import { FINANCE_DISCLAIMER } from "./finance.js";
import { FileLocator } from "./locators.js";
import {
  blockPieces,
  MARKER_GROUP,
  piecesMarkers,
  shownFootnotes,
  visibleIn,
  type Piece,
  type ShownMarker,
} from "./visible.js";
import { calloutMarkerLength, calloutType, type CalloutType } from "./visual/callout.js";
import { figureNumber } from "./web-images.js";
import {
  fenceClosed,
  isVisualLang,
  parseVisualBlock,
  visibleSentences,
  type VisualLang,
} from "./visual/spec.js";

/**
 * Web citations (#25, PRD FR-5.1–5.5, G2, 수용 기준 3·11). The model cites with the `cite` tool (`{ sourceId,
 * snippet }`); the server checks the snippet against the page text it stored (#50) and numbers the citation for
 * the answer (`[n]`). At the end of the run the server appends a `citation_note` part: every `[n]` the answer
 * uses with its status, and the paragraphs that state something without any marker. A runtime cannot write or
 * change that part.
 *
 * This file is the data contract between the server and the chat screen: the statuses, the exact words shown
 * for them, and the paragraph and marker rules both sides apply to the same answer text.
 */

/**
 * - `verified` — the snippet is in the stored page text (after normalising whitespace, quote styles, NFKC, case)
 * - `snippet_not_found` — the page was fetched, the snippet is not in it
 * - `fetch_failed` — the source has no stored page text (a search result, or a page that could not be read)
 * - `unknown_source` — not a source of this conversation (another conversation's, another user's, made up),
 *   or a marker in the answer that no `cite` produced
 */
export const CitationStatus = z.enum(["verified", "snippet_not_found", "fetch_failed", "unknown_source"]);
export type CitationStatus = z.infer<typeof CitationStatus>;

/**
 * What the screen says for each status (issue #25). Only `verified` reads as normal; every other has ⚠️.
 * `unknown_source` has words of its own (#383): a number no citation of this answer stands for — written without
 * `cite`, or citing another conversation's source or file, or one gone since — is not a page that failed to load.
 * One wording for every cause: a stored note cannot tell them apart.
 */
export const CITATION_STATUS_TEXT: Record<CitationStatus, string> = {
  verified: "원문 구절 확인",
  snippet_not_found: "⚠️ 출처에서 이 내용을 찾지 못했어요",
  fetch_failed: "⚠️ 출처를 가져오지 못했어요",
  unknown_source: "⚠️ 근거에 연결되지 않은 번호",
};

/**
 * The one line under an answer for its `unknown_source` numbers (#383), instead of a line per number: how many and
 * which, smallest first, each once (`1·3` as a chip writes numbers side by side).
 */
export const citationUnlinkedText = (numbers: readonly number[]) => {
  const ns = [...new Set(numbers)].sort((a, b) => a - b);
  return `⚠️ 근거에 연결되지 않은 번호 ${ns.length}개: ${ns.join("·")}`;
};

/**
 * Shown for an `unbacked` note: the answer has `[n]` markers that cite nothing. About the markers only — the same
 * box may list the answer's finance sources (review #190 2차).
 */
export const CITATION_UNBACKED_TEXT = "⚠️ 근거에 연결되지 않은 출처 표시가 있어요.";

/**
 * Shown under an answer with paragraphs that state something without a citation marker (#202): one line with the
 * count — the paragraphs themselves are marked where they are in the answer (never repeated in the note).
 */
export const citationMissingText = (n: number) => `⚠️ 출처 표시 없는 문단 ${n}개`;
/** The mark on each such paragraph in the answer (its label for screen readers and its tooltip). */
export const CITATION_MISSING_MARK = "출처 표시 없음";

/** The only status that may be shown like a normal citation. Anything else (including unknown values) is a failure. */
export const citationVerified = (status: unknown): boolean => status === "verified";

export const CITATION_LIMITS = {
  /** Citations one answer may register. */
  perRun: 50,
  /** Characters of a snippet the model may send (and of the quote kept). */
  snippet: 500,
  /** Normalised characters a snippet needs at least: shorter ones prove nothing. */
  minSnippet: 8,
  /** Paragraph ranges a note marks at most. */
  missing: 100,
  /** Marker positions a note lists at most. */
  markers: 300,
  title: 300,
  site: 120,
  url: 2048,
} as const;

/** At most `n` UTF-16 units (what the schema's `max` counts), never cutting a character in half. */
export function boundText(s: string, n: number): string {
  if (s.length <= n) return s;
  let out = "";
  for (const ch of s) {
    if (out.length + ch.length > n) break;
    out += ch;
  }
  return out;
}

/** One `[n]` of an answer as the server checked it. Titles, sites and quotes are page text: shown as text only. */
export const CitationEntry = z.object({
  n: z.number().int().positive(),
  status: CitationStatus,
  /** Null for `unknown_source` (nothing of another conversation is ever shown). */
  sourceId: z.string().nullable(),
  title: z.string().max(CITATION_LIMITS.title).nullable(),
  site: z.string().max(CITATION_LIMITS.site).nullable(),
  url: z.string().max(CITATION_LIMITS.url).nullable(),
  publishedAt: z.string().nullable(),
  /**
   * `verified`: the passage as it stands in the stored page text. Otherwise the snippet the model sent (what it
   * meant to quote) — or null for `unknown_source`.
   */
  quote: z.string().max(CITATION_LIMITS.snippet).nullable(),
  /**
   * A citation of an uploaded file (#48, `file_cite`): where the passage is. Then `title` is the file name, `site`
   * the place ("12쪽", `locatorLabel`), `url` null and `sourceId` null. Absent for web citations.
   */
  locator: FileLocator.optional(),
  /**
   * A citation of an uploaded file (#186): the file's id, whatever the status but `unknown_source` — what a later
   * answer that writes this number again carries over, checked again against the file's current text (the locator
   * has the id for verified passages only). Absent for web citations and on entries stored before #186.
   */
  fileId: z.string().min(1).max(64).optional(),
  /**
   * The server's citation row this entry stands for (#186 review 2차): an opaque id — what a later answer that writes
   * this number again is checked against (the row keeps the whole passage server-side; `quote` is for display and
   * may be cut). A carried entry names the row it was carried from. Absent on `unknown_source` and on entries stored
   * before (those are found by their answer's run and number, or not carried).
   */
  citationId: z.string().min(1).max(64).optional(),
});
export type CitationEntry = z.infer<typeof CitationEntry>;

/** A range of the answer text (text parts joined with ""), `[start, end)` in UTF-16 code units. */
export const TextRange = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});
export type TextRange = z.infer<typeof TextRange>;

/**
 * Added by the server at the end of an answer that used web or file source tools, cited sources, or carries numbers
 * of the answer before (#25, #150) — decided by those tool calls only, never by the text (#185). `citations`: every
 * marker the answer uses, by number. `missing`: body paragraphs without a marker (empty when every one has one).
 * The numbered part of the answer's source note: the screen shows it in one "출처" box with the `finance_note`, if
 * there is one.
 */
export const CitationNotePart = z.object({
  type: z.literal("citation_note"),
  citations: z.array(CitationEntry).max(CITATION_LIMITS.perRun * 2),
  missing: z.array(TextRange).max(CITATION_LIMITS.missing),
  /**
   * Where the citation markers are in the answer text (each `[n]` the screen turns into a citation). Only these:
   * an `[n]` elsewhere (array indexing, code) stays text.
   */
  markers: z.array(TextRange.extend({ n: z.number().int().positive() })).max(CITATION_LIMITS.markers),
  /**
   * The answer used no source and carried no number (#185, review #190 1차): its sentence-end `[n]` cite nothing.
   * Every citation is `unknown_source`; the screen flags the markers in the text and shows a short notice, never a
   * source box. Not an earlier answer's note for carrying numbers over. Absent on every other note.
   */
  unbacked: z.literal(true).optional(),
  /**
   * How `missing` was computed (#202 review 4차): `2` — from the blocks the screen renders (`citationUnits`), so the
   * screen marks each range in the answer and moves to it; `3` (#265) — the same, with charts and cards drawn from
   * visual blocks as units of their own (a range may be a whole ```chart … ``` block: the screen marks the drawing)
   * and a callout's marker line left out. Absent on notes stored before #202: their ranges came from the old
   * line-based split and are only counted ("출처 표시 없는 문단 N개" as text), never marked. A stored note keeps the
   * version it was computed with — old answers are never re-checked.
   */
  units: z.union([z.literal(2), z.literal(3)]).optional(),
});
export type CitationNotePart = z.infer<typeof CitationNotePart>;

/** What the `cite` tool answers (also what `CitationStore.cite` returns). */
export type CiteResult = {
  n: number;
  marker: string;
  status: CitationStatus;
  sourceId: string | null;
};

// ---- the answer text: paragraphs and markers (same rules on the server and in the browser) ------------------

export type CitationUnitKind = "body" | "heading" | "lead_in" | "disclaimer" | "code" | "rule";
/** `table`: a GFM table, one unit whatever its rows look like (#202). */
/**
 * `table`: a GFM table, one unit whatever its rows look like, with what it is shown next to in its own text part
 * and footnote (`before`: the last sentence of the block right before it; `after`: the block right after it);
 * `footnote`: in a footnote the screen shows; `inline`: inline code or math — never a marker, never a block (only
 * `citationMarkers` reads it) (#202).
 */
export type CitationUnit = TextRange & {
  kind: CitationUnitKind;
  table?: true;
  /**
   * A visual block the screen draws (#265 R1): a closed ```chart|stats|steps|compare|timeline block whose spec is
   * valid. Still `code` for markers (an `[1]` in its JSON is never a citation), but checked like a table — cited by
   * the sentence right before it or a `출처: …` line right after it. A block that is not drawn is ordinary code.
   */
  visual?: VisualLang;
  /** A drawn ```steps block's shown words (R6): what the opinion rule reads, never its JSON. */
  shown?: string;
  /** A callout's first paragraph (R6): the characters of its marker line (`[!NOTE]`), not shown, at its start. */
  lead?: number;
  /**
   * A paragraph whose only shown content is one link (#391 ②, a link line): its address as the parser reads it — for a
   * link by reference (`[열기][doc]`), its definition's, the one the screen follows. Never on a list item, a callout's
   * first paragraph or a paragraph a tool call cut and joined to another.
   */
  link?: string;
  /**
   * A paragraph or list item in a `[!NOTE]` or `[!TIP]` box (#391 ③): the innermost box's type, only while every quote
   * around it is one of these two callouts — a plain quote or any other kind around it, and it is not in a box here.
   * Never on a table, raw HTML or a drawn chart or card.
   */
  callout?: "note" | "tip";
  /**
   * A list item of such a box (with `callout`, #391 review 1): the characters before its words — its own marker (`-`,
   * `2.`, a task box `[ ]`) to where the parser starts its first paragraph, a line break too when the marker stands
   * alone on its first line. Not its words: the box's rule does not count them.
   */
  bullet?: number;
  footnote?: true;
  inline?: true;
  before?: TextRange;
  after?: TextRange;
};

/** A paragraph that is only bold text (a heading written as `**제목**`). */
const BOLD_LINE = /^\s*(\*\*|__)[^\n]{1,80}?\1\s*[:：]?\s*$/;
const LEAD_IN = /[:：]\s*$/;

const SENTENCES = /(?<=[.!?。！？])\s+/u;
/**
 * The pure notices a disclaimer may be made of — a small closed set, each a whole sentence (only its ending may
 * vary). Anything else, however it starts, is something stated and is checked (review #97 round 2: no prefixes).
 */
const NOTICES: readonly RegExp[] = [
  /^(?:출처|자료|근거)(?:가|는)\s*(?:충분하지\s*않아요|충분하지\s*않습니다|충분하지\s*않다|부족해요|부족합니다|부족하다)$/u,
  /^(?:공식\s*발표를|원문을)\s*확인해\s*(?:보세요|주세요)$/u,
  /^(?:최신\s*정보는|자세한\s*내용은)\s*원문을\s*확인해\s*(?:보세요|주세요)$/u,
  /^(?:이\s*답변은\s*)?공개\s*(?:보도|자료)를\s*바탕으로\s*(?:했어요|했습니다|했다|작성했어요|작성했습니다)$/u,
  /^(?:이\s*답변은\s*)?참고용(?:이에요|입니다|이다)$/u,
  /^(?:이\s*답변은\s*)?정확하지\s*않을\s*수\s*(?:있어요|있습니다|있다)$/u,
];
const isNotice = (sentence: string) => {
  const s = sentence
    .replace(/^[※\s]+/u, "")
    .replace(/[.!。\s]+$/u, "")
    .replace(/\s+/gu, " ");
  return NOTICES.some((re) => re.test(s));
};

/**
 * A pure disclaimer: the finance disclaimer and the notices above, nothing else — every sentence must be one of
 * them, whole. `※ 반도체 수출은 32% 증가했다.`, `출처가 부족하지만 양산은 확정됐다.`, `출처가 부족합니다만 …` and
 * `※ 최신 정보는 양산이 확정됐다는 소식입니다.` are claims.
 */
function isDisclaimer(t: string): boolean {
  if (t.length > 240) return false;
  const rest = t
    .split(FINANCE_DISCLAIMER)
    .join(" ")
    .replace(/^[\s※*]+|[\s*]+$/gu, "");
  if (!rest) return true;
  return rest.split(SENTENCES).filter(Boolean).every(isNotice);
}

/**
 * GFM options of every markdown parse (#438): the chat screen, the citation check, the server's pages and the link
 * reader's grammar (`markdown-links.ts`). Only `~~two~~` strike text through; one `~` is a range (`7~18시`), as written.
 */
export const GFM_OPTIONS = { singleTilde: false } as const;

/**
 * One markdown block as the chat screen's renderer parses it (#202, review 2차): the same parser family as
 * react-markdown with remark-gfm and remark-math (mdast-util-from-markdown + the GFM and math extensions, the same
 * locked versions) — so tables, lists, quotes, code, math and raw HTML are the blocks the user sees, with their
 * source positions (UTF-16 offsets of the block, CRLF included) — as the block is written, a leading U+FEFF too
 * (`keepSourcePositions`).
 */
const parseBlock = (text: string) => {
  const tree = fromMarkdown(text, {
    extensions: [gfm(GFM_OPTIONS), math()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  });
  keepSourcePositions(tree, text);
  return tree;
};

/**
 * #370: the parser (micromark) takes a U+FEFF that begins the text it parses for a byte order mark and skips it, so
 * every position it gives is one short of the text's own. Moved back here — only when the parse shows it (the text
 * begins with U+FEFF and the tree ends one short of the text), never assumed — so a block that begins with one is
 * placed as written. The U+FEFF itself stays in no node, as on the screen (which parses the same way and calls this
 * too). One rule for every parse of a block: the citation check, the report cleanup, the preview and the screen.
 */
export function keepSourcePositions(tree: Nodes, text: string): void {
  if (text.charCodeAt(0) !== 0xfeff || tree.position?.end.offset !== text.length - 1) return;
  const moved = new Set<object>();
  const move = (p: { line: number; column: number; offset?: number | undefined } | undefined) => {
    // A point object a parse shares between two nodes is moved once.
    if (!p || moved.has(p)) return;
    moved.add(p);
    if (p.offset !== undefined) p.offset += 1;
    if (p.line === 1) p.column += 1;
  };
  const walk = (n: Nodes) => {
    move(n.position?.start);
    move(n.position?.end);
    if ("children" in n) for (const c of n.children) walk(c as Nodes);
  };
  walk(tree);
}

/**
 * The answer text as the parser reads it (#370 review 9): without each U+FEFF it skips as a byte order mark — a
 * block's first character, each text part (`partStarts`) cut into blocks on its own, as every parse here does. A
 * judgement on the words around a block's or a part's start — an expression before a marker, a part that ends a
 * sentence or stops, a blank line between parts, a paragraph's words — reads this, so it reads what it would without
 * that U+FEFF; `index` takes a position of the answer text to it. Positions it judges stay the answer text's.
 */
export type ReadText = { text: string; index: (at: number) => number };

export function readText(text: string, partStarts: readonly number[] = [0]): ReadText {
  const starts = [...new Set([0, ...partStarts.filter((n) => n > 0 && n < text.length)])].sort(
    (a, b) => a - b,
  );
  const skipped: number[] = [];
  starts.forEach((start, k) => {
    let at = start;
    for (const block of splitBlocks(text.slice(start, starts[k + 1] ?? text.length))) {
      if (block.charCodeAt(0) === 0xfeff) skipped.push(at);
      at += block.length;
    }
  });
  if (!skipped.length) return { text, index: (at) => at };
  let read = "";
  let from = 0;
  for (const at of skipped) {
    read += text.slice(from, at);
    from = at + 1;
  }
  // How many of them stand before `at`: a binary search of `skipped`, which is in order (#370 review 10 — counted one
  // by one for each position, a check of many such blocks took time quadratic in them).
  const before = (at: number) => {
    let lo = 0;
    for (let hi = skipped.length; lo < hi;) {
      const mid = (lo + hi) >> 1;
      if (skipped[mid]! < at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return { text: read + text.slice(from), index: (at) => at - before(at) };
}

const startOf = (n: Nodes) => n.position?.start.offset;
const endOf = (n: Nodes) => n.position?.end.offset;

/**
 * Internal: a plain paragraph (may join the paragraph a tool call cut), a rendered footnote's unit, a list item, and
 * a paragraph that is a lead-in if a list or table comes next (decided once the next unit is known — the screen's
 * blocks split a lead-in from its list at the blank line).
 */
type Unit = CitationUnit & { para?: true; item?: true; leadIn?: true; note?: string; prev?: TextRange };

/**
 * The quotes around a unit (#391 ③): `note` or `tip` while every one is a callout of these two (the innermost's type),
 * `null` once any is not (a plain quote, another kind), undefined outside every quote.
 */
type Box = "note" | "tip" | null | undefined;
const inBox = (box: Box, type: CalloutType | null): Box =>
  box !== null && (type === "note" || type === "tip") ? type : null;

/**
 * The address of each link definition of a parse, by its label as the screen looks it up (mdast-util-to-hast): the
 * first definition of a label wherever it is written, labels compared as the parser normalised them.
 */
function linkDefinitions(tree: Nodes): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (n: Nodes) => {
    if (n.type === "definition") {
      const id = n.identifier.toUpperCase();
      if (!out.has(id)) out.set(id, n.url);
    }
    if ("children" in n) for (const c of n.children) walk(c as Nodes);
  };
  walk(tree);
  return out;
}

/**
 * The address of a paragraph whose only shown content is one link — whitespace aside (#391 ②): an inline link's, or
 * a link by reference's (`[열기][doc]`, `[doc][]`, `[doc]`) definition's — the same link on the screen (review 1). A
 * reference the parse made a link has a definition; none found, no address.
 */
function onlyLink(p: Paragraph, definition: (label: string) => string | undefined): string | undefined {
  const shown = p.children.filter((c) => !(c.type === "text" && !c.value.trim()));
  const one = shown[0];
  if (shown.length !== 1 || !one) return undefined;
  if (one.type === "link") return one.url;
  return one.type === "linkReference" ? definition(one.identifier.toUpperCase()) : undefined;
}

/** A fenced block the screen draws as a chart or card (#265): closed, a visual language, a valid spec. */
function drawnVisual(block: string, n: Nodes & { type: "code" }): { lang: VisualLang; shown: string } | null {
  const s = startOf(n);
  const e = endOf(n);
  if (s === undefined || e === undefined || !isVisualLang(n.lang)) return null;
  if (!fenceClosed(block.slice(s, e), n.value)) return null;
  const r = parseVisualBlock(n.lang, n.value);
  return r.ok ? { lang: n.lang, shown: visibleSentences(r.block).join("\n") } : null;
}

/** The units of one block, at `base` in the answer text. */
function blockUnits(block: string, base: number, visual = true, pieces?: Piece[]): Unit[] {
  const out: Unit[] = [];
  const tree = parseBlock(block);
  // Where a link by reference goes (#391 review 1): read only for a paragraph that is one such link.
  let definitions: Map<string, string> | undefined;
  const linkOf = (p: Paragraph) => onlyLink(p, (label) => (definitions ??= linkDefinitions(tree)).get(label));
  // What the block shows (#265 replan 2): a drawn chart or card is judged on it.
  if (pieces) pieces.push(...blockPieces(tree, base));
  // Footnotes the screen shows (review 4차·5차, `shownFootnotes` — the markers' pieces read the same set).
  const shown = [...shownFootnotes(tree)].map(([def, id]) => ({ id, def }));
  // Inline code and math (`a[1]`, `$a[1]$`): never markers (review 4차).
  const inline = (n: Nodes) => {
    if (
      (n.type === "inlineCode" || n.type === "inlineMath") &&
      startOf(n) !== undefined &&
      endOf(n) !== undefined
    )
      out.push({ start: base + startOf(n)!, end: base + endOf(n)!, kind: "code", inline: true });
    if ("children" in n) for (const c of n.children) inline(c as Nodes);
  };
  inline(tree);
  const add = (
    kind: CitationUnitKind,
    start: number | undefined,
    end: number | undefined,
    o: {
      table?: boolean;
      para?: boolean;
      note?: string | undefined;
      item?: boolean;
      leadIn?: boolean;
      visual?: { lang: VisualLang; shown: string };
      lead?: number;
      link?: string | undefined;
      callout?: "note" | "tip" | undefined;
      bullet?: number | undefined;
    } = {},
  ) => {
    if (start === undefined || end === undefined || end <= start) return;
    out.push({
      start: base + start,
      end: base + end,
      kind,
      ...(o.table ? { table: true as const } : {}),
      ...(o.para ? { para: true as const } : {}),
      ...(o.note !== undefined ? { footnote: true as const, note: o.note } : {}),
      ...(o.item ? { item: true as const } : {}),
      ...(o.leadIn ? { leadIn: true as const } : {}),
      ...(o.visual ? { visual: o.visual.lang, ...(o.visual.shown ? { shown: o.visual.shown } : {}) } : {}),
      ...(o.lead ? { lead: o.lead } : {}),
      ...(o.link !== undefined ? { link: o.link } : {}),
      ...(o.callout ? { callout: o.callout } : {}),
      ...(o.bullet ? { bullet: o.bullet } : {}),
    });
  };
  const paragraph = (
    start: number | undefined,
    end: number | undefined,
    o: {
      para?: boolean;
      note?: string | undefined;
      item?: boolean;
      lead?: number;
      link?: string | undefined;
      box?: Box;
      bullet?: number | undefined;
    },
  ) => {
    if (start === undefined || end === undefined) return;
    // A link line's address, a box's type and a boxed item's marker go on body units only (#391).
    const { link, box, bullet, ...rest } = o;
    const t = block.slice(start + (o.lead ?? 0), end).trim();
    if (!/[\r\n]/.test(t) && BOLD_LINE.test(t)) return add("heading", start, end, rest);
    if (isDisclaimer(t)) return add("disclaimer", start, end, rest);
    const leadIn = LEAD_IN.test(t) && !/[\r\n]/.test(t) && t.length <= 120;
    add("body", start, end, {
      ...rest,
      leadIn,
      link,
      callout: box ?? undefined,
      bullet: box ? bullet : undefined,
    });
  };
  const blocks = (parent: Parents, note: string | undefined, box: Box) => {
    const kids = parent.children as RootContent[];
    kids.forEach((n) => {
      const o = { note };
      switch (n.type) {
        case "paragraph":
          return paragraph(startOf(n), endOf(n), {
            ...o,
            para: parent.type === "root",
            link: linkOf(n),
            box,
          });
        case "heading":
          return add("heading", startOf(n), endOf(n), o);
        case "thematicBreak":
          return add("rule", startOf(n), endOf(n), o);
        case "code": {
          const drawn = visual ? drawnVisual(block, n) : null;
          return add("code", startOf(n), endOf(n), drawn ? { ...o, visual: drawn } : o);
        }
        case "math":
          return add("code", startOf(n), endOf(n), o);
        case "html":
          return add("body", startOf(n), endOf(n), o);
        case "table":
          return add("body", startOf(n), endOf(n), { ...o, table: true });
        case "list":
          for (const item of n.children) {
            const [first, ...rest] = item.children;
            if (first?.type === "paragraph") {
              // The item's own text: from its marker, so the screen's list item starts inside it. Its words begin
              // where the parser starts its first paragraph (#391 review 1: `2.` alone on its first line is its
              // marker, a number on the first line of a box's paragraph is a word).
              const s = startOf(item);
              const words = startOf(first);
              paragraph(s, endOf(first), {
                ...o,
                item: true,
                box,
                bullet: s !== undefined && words !== undefined ? words - s : undefined,
              });
              blocks({ ...item, children: rest } as Parents, note, box);
            } else blocks(item, note, box);
          }
          return;
        case "blockquote": {
          // A callout (#265, R6): its marker line is not shown — a first paragraph that is only the marker is no
          // unit of text, and one that goes on is read without it (its range still starts at the marker).
          const at = startOf(n);
          const first = n.children[0];
          // The marker must be text: with a `[!NOTE]: …` definition it is a link, and no callout (#265 review).
          const type = visual && at !== undefined ? calloutType(block.slice(at)) : null;
          if (type && first?.type === "paragraph" && first.children[0]?.type === "text") {
            const markEnd = at! + calloutMarkerLength(block.slice(at));
            const ps = startOf(first);
            const pe = endOf(first);
            // What is inside: in a note or tip box while every quote around is one (#391 ③).
            const inner = inBox(box, type);
            if (ps !== undefined && pe !== undefined) {
              if (pe <= markEnd || !block.slice(markEnd, pe).trim()) add("heading", ps, pe, o);
              else paragraph(ps, pe, { ...o, para: false, lead: markEnd - ps, box: inner });
              return blocks({ ...n, children: n.children.slice(1) } as Parents, note, inner);
            }
          }
          // A plain quote (or a callout drawn as one): nothing in it is in a box.
          return blocks(n, note, null);
        }
        case "footnoteDefinition":
          return; // checked below, once, if the screen shows it — never where it is written

        default:
          return; // link definitions and anything else that is not shown as a block of text
      }
    });
  };
  blocks(tree, undefined, undefined);
  // The footnotes the screen shows (at the end of the answer, each one apart from the rest).
  for (const { id, def } of shown) blocks(def, id, undefined);
  return out;
}

/**
 * 답변 안 출처 이미지 (#307): the figure numbers of a text's paragraphs that are only a figure marker (`[그림 N]`) —
 * top-level paragraphs of its blocks, as the chat screen places a picture (never one inside a list, a quote, a table
 * or code). In order of appearance.
 */
export function figureMarkers(text: string): number[] {
  const out: number[] = [];
  for (const block of splitBlocks(text)) {
    // Read as the screen reads it (`rehypeFigureMarks`): a paragraph whose only content is one text — escapes
    // resolved (`\[그림 1\]` is the same text), a link or emphasis is not one.
    for (const n of parseBlock(block).children) {
      if (n.type !== "paragraph" || n.children.length !== 1) continue;
      const t = n.children[0]!;
      if (t.type !== "text") continue;
      const k = figureNumber(t.value);
      if (k !== undefined) out.push(k);
    }
  }
  return out;
}

/**
 * The answer split into units the missing-citation check looks at — exactly as the chat screen renders it
 * (review 3차): each text part (`partStarts`: where each starts in the answer text; a tool call comes between two)
 * on its own, cut into the same blocks (`splitBlocks`), each block parsed by `parseBlock`; the units are then moved
 * to answer-text offsets. So a closed math block or table at the end of one part never takes in the next part.
 * - a paragraph is `body` — or `lead_in` (one short line ending with a colon right before a list or table), a
 *   `disclaimer`, or a `heading` when it is only bold text; a paragraph a tool call cut in the middle (the two
 *   halves with no blank line between them) stays one unit, as before;
 * - a list item is `body` from its marker to the end of its first paragraph; its other paragraphs are units of
 *   their own, its nested lists are items of their own;
 * - a table is one `body` unit (`table: true`), whatever its rows look like;
 * - raw HTML (shown as text) is `body`; headings are `heading`, rules `rule`, code blocks (fenced or indented) and
 *   math blocks `code`; quotes are looked into; footnotes only when referred to (`footnote: true`); link
 *   definitions are nothing;
 * - #391: a paragraph whose only shown content is one link carries its address (`link`), a paragraph or list item of
 *   a `[!NOTE]` or `[!TIP]` box its type (`callout`) and such an item where its words begin (`bullet`) — what the
 *   checks read, never the units themselves.
 */
export function citationUnits(
  text: string,
  partStarts: readonly number[] = [0],
  /** Part starts with something shown before them (a card, a table, a divider): never joined to the part before. */
  shownBetween: ReadonlySet<number> = new Set(),
  /**
   * `visual: false` — the rules before #265: no drawn charts or cards, no callouts (a 깊이 조사 report's cleanup keeps
   * them, R4: the report is not drawn with them, and its text must come out as before).
   */
  options: { visual?: boolean } = {},
): CitationUnit[] {
  const starts = [...new Set([0, ...partStarts.filter((n) => n > 0 && n < text.length)])].sort(
    (a, b) => a - b,
  );
  const out: Unit[] = [];
  // The joins below read the words as the parser does: a U+FEFF it skips at a part's start is no word (`readText`).
  const read = readText(text, starts);
  starts.forEach((start, k) => {
    const part = text.slice(start, starts[k + 1] ?? text.length);
    let at = start;
    const units: Unit[] = [];
    const pieces: Piece[] = [];
    for (const block of splitBlocks(part)) {
      units.push(...blockUnits(block, at, options.visual ?? true, pieces));
      at += block.length;
    }
    units.sort((a, b) => a.start - b.start);
    neighbours(text, units);
    shownNeighbours(text, units, pieces);
    // A paragraph a tool call cut mid-sentence: the last one before it and the first one after it, no blank line
    // between, and the part does not end a sentence nor stop at `…`, `:`, `：` (`endsPart` — such a part is its own
    // paragraph, as the screen shows it: a progress note, #202).
    const prev = out.filter((u) => !u.footnote && !u.inline).at(-1);
    const first = units.find((u) => !u.footnote && !u.inline);
    if (
      !shownBetween.has(start) &&
      prev?.para &&
      first?.para &&
      (prev.kind === "body" || prev.kind === "lead_in") &&
      (first.kind === "body" || first.kind === "lead_in") &&
      !endsPart(read.text, read.index(prev.start), read.index(prev.end)) &&
      !/\r?\n[ \t]*\r?\n/.test(read.text.slice(read.index(prev.end), read.index(first.start)))
    ) {
      // The joined paragraph is a lead-in when its second half was one (a list or table follows it in its part)
      // and the whole still reads as one (one short line ending with a colon) — review 7차.
      const joined = read.text.slice(read.index(prev.start), read.index(first.end)).trim();
      const lead = first.kind === "lead_in" && !/[\r\n]/.test(joined) && joined.length <= 120;
      prev.end = first.end;
      prev.kind = lead ? "lead_in" : "body";
      // Joined to the words of another part, a link line is no longer only its link (#391 C2 (f)).
      delete prev.link;
      units.splice(units.indexOf(first), 1);
    }
    out.push(...units);
  });
  out.sort((a, b) => a.start - b.start);
  return out.map((u) => ({
    start: u.start,
    end: u.end,
    kind: u.kind,
    ...(u.table ? { table: true as const } : {}),
    ...(u.footnote ? { footnote: true as const } : {}),
    ...(u.inline ? { inline: true as const } : {}),
    ...(u.before ? { before: u.before } : {}),
    ...(u.after ? { after: u.after } : {}),
    ...(u.visual ? { visual: u.visual } : {}),
    ...(u.shown ? { shown: u.shown } : {}),
    ...(u.lead ? { lead: u.lead } : {}),
    ...(u.link !== undefined ? { link: u.link } : {}),
    ...(u.callout ? { callout: u.callout } : {}),
    ...(u.bullet ? { bullet: u.bullet } : {}),
  }));
}

/**
 * What a block is shown next to, decided on one text part's own blocks before any paragraph is joined across a
 * tool call (review 6차) — the same part, the same footnote (each footnote is shown apart; a definition nested in
 * it is not its text): a lead-in is a short line ending with a colon right before a list item or a table; a table
 * records the last sentence of the block right before it (`before` — not another table, code or a rule) and the
 * block right after it (`after`, a caption if it reads like one).
 */
function neighbours(text: string, units: Unit[]): void {
  const groups = new Map<string, Unit[]>();
  for (const u of units) {
    if (u.inline) continue;
    const key = u.note ?? "";
    const g = groups.get(key);
    if (g) g.push(u);
    else groups.set(key, [u]);
  }
  for (const g of groups.values())
    g.forEach((u, i) => {
      const prev = g[i - 1];
      const next = g[i + 1];
      if (u.leadIn && u.kind === "body" && !u.item && (next?.item || next?.table || next?.visual))
        u.kind = "lead_in";
      if (!u.table && !u.visual) return;
      if (prev && prev.kind !== "code" && prev.kind !== "rule" && !prev.table) {
        u.before = lastSentence(text, prev);
        if (u.visual) u.prev = { start: prev.start, end: prev.end };
      }
      if (next && next.kind !== "code" && next.kind !== "rule")
        u.after = { start: next.start, end: next.end };
    });
}

/**
 * A drawn chart or card's neighbours as the reader sees them (#265 replan 2): `before` — the last sentence of the unit
 * before it, cut on its visible text (a `?` in a link's address ends nothing); `after` — the first visible line of
 * the unit under it, kept only when it reads `출처: …` (`**출처**: …` too). Both mapped back to source offsets.
 */
function shownNeighbours(text: string, units: Unit[], pieces: readonly Piece[]): void {
  for (const u of units) {
    if (!u.visual) continue;
    if (u.prev) {
      const { shown, at } = visibleIn(text, pieces, u.prev);
      const last = sentenceSpans(shown, true).at(-1);
      if (last) u.before = { start: at[last.start]!, end: at[last.end - 1]! + 1 };
      else delete u.before;
      delete u.prev;
    }
    if (u.after) {
      const { shown, at } = visibleIn(text, pieces, u.after);
      const line = /^[^\r\n]*/.exec(shown)![0];
      const lead = line.length - line.trimStart().length;
      const end = line.trimEnd().length;
      if (end > lead && SOURCE_LINE.test(line)) u.after = { start: at[lead]!, end: at[end - 1]! + 1 };
      else delete u.after;
    }
  }
}

/**
 * The citation markers a reader sees as citations (#265 replan 2) — the chips: each `[n]` in the parser's visible text
 * outside links, images, references and code, part by part as the screen renders it. The citation check of drawn
 * charts and cards counts only these; the screen draws chips only at these (and the server's) positions.
 */
export function shownMarkers(text: string, partStarts: readonly number[] = [0]): ShownMarker[] {
  return textParts(text, partStarts).flatMap((p) => piecesMarkers(text, p.pieces));
}

/**
 * What a reader sees of `text` (one text part), piece by piece, as the screen parses it (#242: a summary as plain
 * text) — the links GFM finds in decoded text included (`unplaced`).
 */
export function shownPieces(text: string): Piece[] {
  return textParts(text, [0], { unplaced: true })[0]!.pieces;
}

/** The answer's text parts (`partStarts`) and each one's pieces — each part parsed on its own, as the screen does. */
function textParts(
  text: string,
  partStarts: readonly number[],
  opts: { unplaced?: boolean } = {},
): { start: number; end: number; pieces: Piece[] }[] {
  const starts = [...new Set([0, ...partStarts.filter((n) => n > 0 && n < text.length)])].sort(
    (a, b) => a - b,
  );
  return starts.map((start, k) => {
    const end = starts[k + 1] ?? text.length;
    const pieces: Piece[] = [];
    let at = start;
    for (const block of splitBlocks(text.slice(start, end))) {
      const tree = parseBlock(block);
      // Blocks begin a new line (what follows a marker at a block's end is that line's end), where the block's first
      // character is read: after a U+FEFF the parser skipped as a byte order mark, one in — the root's start, which
      // `keepSourcePositions` moved with the rest — so the line and that character stand together, as without the
      // U+FEFF (#370 review 8: a marker that begins the block was read after the line, not the sentence before it).
      if (pieces.length) {
        const first = at + (block.charCodeAt(0) === 0xfeff ? (tree.position?.start.offset ?? 0) : 0);
        pieces.push({
          start: first,
          end: first,
          value: "\n",
          link: true,
          code: true,
          synthetic: true,
          boundary: true,
        });
      }
      pieces.push(...blockPieces(tree, at, opts));
      at += block.length;
    }
    return { start, end, pieces };
  });
}

export type CitationMarker = TextRange & { n: number };

/**
 * One line of inline markdown (a report's sentence line or heading words, #211) as the parser reads it: its shown
 * pieces in order — each text node (and each inline code or math span, whole; an image's description) with its source
 * range, and the top-level inline node it belongs to (a text of its own, or a link, emphasis, strong, strikethrough,
 * image …). A link's address is never a shown piece. Undefined when the line is not one paragraph (it reads as a list, a quote …).
 */
export type InlineLeaf = {
  start: number;
  end: number;
  top: number;
  topType: string;
  topStart: number;
  topEnd: number;
};
export function inlineLeaves(text: string): InlineLeaf[] | undefined {
  const root = parseBlock(text);
  if (root.children.length !== 1 || root.children[0]!.type !== "paragraph") return undefined;
  const out: InlineLeaf[] = [];
  const tops = (root.children[0] as Parents).children as Nodes[];
  for (const [i, top] of tops.entries()) {
    const ts = startOf(top);
    const te = endOf(top);
    if (ts === undefined || te === undefined) return undefined;
    const walk = (n: Nodes) => {
      // An image shows its description (`🖼 alt` on the report page): the alt text, where it is written.
      if (n.type === "image" || n.type === "imageReference") {
        const s0 = startOf(n);
        const at = s0 === undefined ? -1 : text.indexOf(n.alt ?? "", s0 + 2);
        if (s0 !== undefined && n.alt && at === s0 + 2)
          out.push({
            start: at,
            end: at + n.alt.length,
            top: i,
            topType: top.type,
            topStart: ts,
            topEnd: te,
          });
        return;
      }
      if (n.type === "text" || n.type === "inlineCode" || n.type === "inlineMath") {
        const s0 = startOf(n);
        const e0 = endOf(n);
        if (s0 !== undefined && e0 !== undefined)
          out.push({ start: s0, end: e0, top: i, topType: top.type, topStart: ts, topEnd: te });
        return;
      }
      if ("children" in n) for (const c of n.children) walk(c as Nodes);
    };
    walk(top);
  }
  return out;
}

/**
 * Where the shown text is plain text (#211 review 3): the ranges of the parser's `text` nodes (per screen block, as
 * `citationUnits` parses them), outside every link, link reference, image and definition — so a `[n]` there is
 * written text, not a link's label or address, an autolink (`<https://…/[1]>`) or code.
 */
export function plainTextRanges(text: string, partStarts: readonly number[] = [0]): TextRange[] {
  const out: TextRange[] = [];
  // Each text part on its own, as the screen renders it (#265 review 9: a tool call between two parts is a boundary —
  // joined, a card's fence would read as text after the first part's last line).
  const starts = [...new Set([0, ...partStarts.filter((n) => n > 0 && n < text.length)])].sort(
    (a, b) => a - b,
  );
  starts.forEach((start, k) => {
    const part = text.slice(start, starts[k + 1] ?? text.length);
    let at = start;
    for (const block of splitBlocks(part)) {
      const base = at;
      at += block.length;
      const walk = (n: Nodes) => {
        if (
          n.type === "link" ||
          n.type === "linkReference" ||
          n.type === "image" ||
          n.type === "imageReference" ||
          n.type === "definition" ||
          n.type === "inlineCode" ||
          n.type === "code"
        )
          return;
        if (n.type === "text" && startOf(n) !== undefined && endOf(n) !== undefined)
          out.push({ start: base + startOf(n)!, end: base + endOf(n)! });
        if ("children" in n) for (const c of n.children) walk(c as Nodes);
      };
      walk(parseBlock(block));
    }
  });
  return out;
}

/**
 * `[n]` markers of the answer (#265 review 11 — one set everywhere): the markers a reader sees as citations, the
 * chips (`shownMarkers`) — each text part parsed on its own as the screen renders it, in its visible text, outside
 * links (a link's words, an autolink's address), images, references and code; an escaped `\[1]` or `&#91;1&#93;` is
 * none. Not `[n](link)` and not `[^n]`. Every unit — a paragraph, a table, a drawn chart or card — is cited only by
 * these. `units`' code blocks (fenced code, drawn charts) are never markers either.
 */
export function citationMarkers(
  text: string,
  units: readonly CitationUnit[] = [],
  partStarts: readonly number[] = [0],
): CitationMarker[] {
  const code = units.filter((u) => u.kind === "code");
  return shownMarkers(text, partStarts).filter(
    (m) => m.n >= 1 && !code.some((c) => m.start >= c.start && m.start < c.end),
  );
}

const END = /[.!?。！？]/u;

/**
 * Whether a marker at `start` is array indexing: right after `]` (`m[0][1]`), or right after an identifier that is
 * itself directly preceded by `[` or `]`, or by `=` (also `+=`, `==`) or `(` with spaces allowed — `x = a[1]`,
 * `f(a[1]`. Nothing else counts (review #97 rounds 4–5): `Windows, Linux[1]`, `GPT-4o[1]`, `S&P500[1]`,
 * `Node.js[1]`, `Python 3.12[1]`, `example.com[1]` are citation markers — and so is `obj.items[1]` at a prose line
 * end (a rare over-warning). Code blocks and inline code are never markers anyway.
 */
function inExpression(text: string, start: number): boolean {
  const prev = text[start - 1] ?? "";
  if (prev === "]") return true; // m[0][1]
  if (!/[A-Za-z0-9_]/.test(prev)) return false;
  let k = start - 1;
  while (k >= 0 && /[A-Za-z0-9_]/.test(text[k]!)) k--;
  if (k >= 0 && /[[\]]/.test(text[k]!)) return true;
  while (k >= 0 && (text[k] === " " || text[k] === "\t")) k--;
  return k >= 0 && /[=(]/.test(text[k]!);
}
/**
 * Markers that stand where a citation stands — at the end of a sentence: right before sentence punctuation (not
 * `a[1].length`), right after it (`늘었다.[1]`), or at the end of a line (trailing spaces allowed) unless it is
 * array indexing in an expression (`늘었다[1]`, `this year[1]`; not `x = a[1]`). Chained markers (`[1][2]`) count together. For answers that used no web tool:
 * a marker there pretends to cite, so it is checked; `a[1]` in prose is not.
 */
export function sentenceEndMarkers(
  text: string,
  /** By default the answer's units part by part (`citationUnits(text, partStarts)`). */
  units?: readonly CitationUnit[],
  partStarts: readonly number[] = [0],
): CitationMarker[] {
  const all = citationMarkers(text, units ?? citationUnits(text, partStarts), partStarts);
  // Each text part as the screen shows it (#265 reviews 12–13): its visible text — emphasis marks are not what
  // follows a marker (`**출처: 보고서 [1]**`) — and its end is a line end; markers side by side never join across
  // parts, and the next part's first characters are not what follows a marker.
  const parts = textParts(text, partStarts).map((p) => ({ ...p, ...visibleIn(text, p.pieces, p) }));
  const partOf = (at: number) => parts.find((p) => at >= p.start && at < p.end) ?? parts.at(-1)!;
  // What comes before a marker (`inExpression`) is read as the parser reads it (`readText`).
  const read = readText(text, partStarts);
  const out: CitationMarker[] = [];
  for (let i = 0; i < all.length;) {
    const part = partOf(all[i]!.start);
    let j = i;
    while (j + 1 < all.length && all[j + 1]!.start === all[j]!.end && all[j + 1]!.start < part.end) j++;
    const si = part.at.indexOf(all[i]!.start);
    const ej = part.at.indexOf(all[j]!.end - 1);
    const shown = part.shown;
    const before = si > 0 ? shown[si - 1]! : "";
    const after = ej >= 0 ? (shown[ej + 1] ?? "") : "";
    const afterNext = ej >= 0 ? (shown[ej + 2] ?? "") : "";
    // The line end may come after trailing spaces.
    const lineRest = ej >= 0 ? /^[ \t]*(\r?\n|$)/.exec(shown.slice(ej + 1, ej + 201)) : null;
    const atEnd =
      si >= 0 &&
      ((END.test(after) && !/[A-Za-z0-9_(]/.test(afterNext)) ||
        /[.!?。！？"”)]/u.test(before) ||
        (lineRest !== null && before !== "" && !inExpression(read.text, read.index(all[i]!.start))));
    if (atEnd) out.push(...all.slice(i, j + 1));
    i = j + 1;
  }
  return out;
}

/**
 * A line right after a table that says where it is from: `출처: …`, `(자료: …)`, `※ …`, `표 1. …`, `표 1 노선별 요금`.
 */
const CAPTION = /^[\s*_(（[]*(?:(?:출처|자료|근거|source|표)\s*[:：.)\]]|표\s*\d+(?=[\s:：.)\]]))|^\s*※/iu;
/** The visible line under a drawn chart or card that cites it: `출처: …` (or `(출처: …)`) only. */
const SOURCE_LINE = /^[\s(（[]*출처\s*[:：]/u;

/**
 * Opinion framing (#202, `common@11`): a sentence that says itself it is the assistant's own judgement — it starts
 * with "제 판단으로는", "제 생각에는", "제 의견으로는", "제 추정으로는", "개인적으로는" … or ends with "…제 추정이에요",
 * "…제 판단입니다" …. Only these explicit words: a sentence is never taken for an opinion from what it says.
 */
const OPINION_WORD = "(?:제|저의|내)\\s*(?:판단|생각|의견|추정|추측|견해|소견)";
const OPINION_LEAD = new RegExp(
  `^(?:${OPINION_WORD}(?:으로는|으론|에는|엔|에|으로|은|는|이지만|이긴\\s*하지만)?|개인적으로(?:는)?)(?:[,\\s]|$)`,
  "u",
);
const OPINION_TAIL = new RegExp(
  `${OPINION_WORD}(?:이에요|이예요|예요|입니다|이다|일\\s*뿐이에요|일\\s*뿐입니다|일\\s*뿐이다)$`,
  "u",
);

const LIST_MARKER = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/u;
/** A list item's leading label: bold text ending in a colon (`**추천:**`, `**추천**:`) — only that, never a sentence. */
const ITEM_LABEL = /^(\*\*|__)[^*_\n]{1,20}?[:：]\1\s*|^(\*\*|__)[^*_\n]{1,20}?\2\s*[:：]\s*/u;

const TERMINAL = /[.!?。！？．]/u;
/** What may close a sentence after its punctuation: brackets, quotes, emphasis (`…같아요[1].**`). */
const CLOSER = /[)\]"'”’」』*_~]/u;
const WORD = /[A-Za-z0-9]/;

/**
 * The one sentence boundary of the missing-citation rules (#202, review 2차) — the opinion check, the closing-offer
 * and progress-note checks and "the sentence right before a table" all use it. A sentence ends at `.`, `!`, `?`
 * (and their full-width forms `。！？．`), taking along more of them, closing brackets, quotes and emphasis marks and the
 * citation markers right after (`…했어요.[1]`, `…같아요[1].**`) — whatever follows, a space or not
 * (`유리해요.2027년 …`, `유리해요!30명 …` are two sentences). Not a boundary: a `.` between two ASCII letters or digits
 * (`3.5`, `Node.js`, `example.com`). A line break is a boundary. Ranges of `t`, trimmed, never empty.
 */
export function sentenceSpans(
  t: string,
  /**
   * Markers drawn as one chip with the sentence's end belong to it (#265 review 13 — `MARKER_GROUP`, the screen's
   * rule): `입니다. [1]`, `입니다.[1] [2]`. Off for the reports and paragraph checks, which keep their cut.
   */
  groups = false,
): TextRange[] {
  const out: TextRange[] = [];
  let start = 0;
  const push = (end: number) => {
    const s = t.slice(start, end);
    const lead = s.length - s.trimStart().length;
    const body = s.trim();
    if (body) out.push({ start: start + lead, end: start + lead + body.length });
    start = end;
  };
  for (let i = 0; i < t.length;) {
    const ch = t[i]!;
    // A line break of any kind (LF, CRLF, CR — #265 review 6) ends a sentence; offsets stay the text's own.
    if (ch === "\n" || ch === "\r") {
      push(i);
      i += ch === "\r" && t[i + 1] === "\n" ? 2 : 1;
      start = i;
      continue;
    }
    if (TERMINAL.test(ch) && !(ch === "." && WORD.test(t[i - 1] ?? "") && WORD.test(t[i + 1] ?? ""))) {
      let j = i + 1;
      for (;;) {
        if (j < t.length && (TERMINAL.test(t[j]!) || CLOSER.test(t[j]!))) j++;
        else {
          const m = (groups ? MARKER_GROUP : /^\[\d{1,3}\]/).exec(t.slice(j));
          if (!m) break;
          j += m[0].length;
        }
      }
      push(j);
      i = j;
      continue;
    }
    i++;
  }
  push(t.length);
  return out;
}

/** The last visible character of `text[start, end)` past closing brackets, quotes, emphasis and markers, and its index. */
function lastMark(text: string, start: number, end: number): number {
  let k = end;
  while (k > start && /\s/u.test(text[k - 1]!)) k--;
  for (;;) {
    const m = /\[\d{1,3}\]$/.exec(text.slice(Math.max(start, k - 5), k));
    if (m) k -= m[0].length;
    else if (k > start && CLOSER.test(text[k - 1]!)) k--;
    else break;
  }
  return k - 1;
}

/**
 * Whether `text[start, end)` ends a sentence where it stops (review 6차 — `sentenceSpans`' rule at a text part's
 * end): its last visible character, past closing brackets, quotes, emphasis and markers, is sentence punctuation —
 * not a `.` between two ASCII letters or digits, looking across the end at the character right after it (`3.` then
 * `5%` in the next part is a number).
 */
export function endsSentence(text: string, start: number, end: number): boolean {
  const k = lastMark(text, start, end);
  const ch = k >= start ? text[k] : undefined;
  if (!ch || !TERMINAL.test(ch)) return false;
  return !(ch === "." && WORD.test(text[k - 1] ?? "") && WORD.test(text[k + 1] ?? ""));
}

/** A text part that stops where it ends: a sentence, or `…`, `:`, `：` (review 7차 — as before #202's last rounds). */
function endsPart(text: string, start: number, end: number): boolean {
  if (endsSentence(text, start, end)) return true;
  const k = lastMark(text, start, end);
  if (k < start || !/[…:：]/u.test(text[k]!)) return false;
  // `09:` then `30` in the next part is a time (review 8·9·10차) — only the strict H:MM / HH:MM form: one or two
  // digits, the colon, exactly two digits, then no digit. `변경안 2:` then `2027년…` is a stop.
  // Any decimal digits (`０９：３０` too) and either colon (review 10차); the hour is read within this paragraph only.
  if (text[k] === "…") return true;
  const time =
    /(?:^|\P{Nd})\p{Nd}{1,2}$/u.test(text.slice(start, k)) &&
    /^\p{Nd}{2}(?:\P{Nd}|$)/u.test(text.slice(k + 1, k + 9));
  return !time;
}

/**
 * The sentences of a unit (#202): line by line — a list item's marker and its leading label (`- **추천:** …`) and a
 * quote's `>` are not part of it — cut by `sentenceSpans`. Emphasis marks are dropped, the words kept.
 */
export function unitSentences(t: string): string[] {
  return t
    .split(/\r\n|\r|\n/u)
    .flatMap((raw) => {
      const quoted = raw.replace(/^[\s>]+/u, "");
      const item = LIST_MARKER.exec(quoted);
      const line = item ? quoted.slice(item[0].length).replace(ITEM_LABEL, "") : quoted;
      return sentenceSpans(line).map((r) => line.slice(r.start, r.end));
    })
    .map((s) => s.replace(/\*\*|__/gu, "").trim())
    .filter(Boolean);
}

const sentenceBody = (s: string) => s.replace(/[\s.!?。！？．…~]+$/gu, "");

/**
 * A paragraph of the assistant's own opinion, said so (#202): **every** sentence carries the explicit framing above.
 * One sentence without it (a fact next to the opinion) and the paragraph is checked like any other.
 */
export function isFramedOpinion(unit: string): boolean {
  const sentences = unitSentences(unit).map(sentenceBody);
  // An empty piece (a lone mark) is not framed either: every piece must say it is an opinion.
  return sentences.length > 0 && sentences.every((s) => OPINION_LEAD.test(s) || OPINION_TAIL.test(s));
}

/** The last sentence of a unit (`sentenceSpans`), as a range of the answer text. */
function lastSentence(text: string, u: TextRange): TextRange {
  const last = sentenceSpans(text.slice(u.start, u.end)).at(-1);
  return last ? { start: u.start + last.start, end: u.start + last.end } : { start: u.end, end: u.end };
}

/**
 * A unit of a `[!NOTE]` or `[!TIP]` box that guides rather than states (#391 ③, spec 정정 ②·④): at most 160 characters
 * of its sentences — code points, so a character outside the BMP (`📄`) is one (review 1) — not counting the quote
 * marks (`>`) and each line's leading and trailing spaces, and no decimal digit of any script (`\p{Nd}`, full-width
 * too). `t` is the unit's words: the box's marker and a list item's own marker are cut where the parser says
 * (`lead`, `bullet`) — a number on a line of its own words, the first too, is a figure. Accepted residual risk
 * (Q2 (a)): a short fact with no figure written in such a box is not flagged either — the kind of a progress note's.
 */
export function isBoxGuide(t: string): boolean {
  const chars = t
    .split(/\r\n|\r|\n/u)
    .map((line) => line.replace(/^[\s>]+/u, "").trim())
    .join("");
  return [...chars].length <= 160 && !/\p{Nd}/u.test(chars);
}

/**
 * Body units that contain no marker: what the note marks as missing a citation. Not flagged (#202):
 * - a table — one unit — with a marker in it, in its caption (a short `출처: …` line right after it) or in the
 *   sentence right before it (the lead-in, a heading, the last sentence of the paragraph before);
 * - a paragraph of the assistant's opinion that says so in every sentence (`isFramedOpinion`);
 * - a paragraph or list item of a `[!NOTE]` or `[!TIP]` box, short and with no figure (`isBoxGuide`, #391 ③) — a
 *   table, a drawn chart or card in such a box keeps its own rule first.
 */
export function uncitedUnits(
  text: string,
  /** By default the answer's units part by part (`citationUnits(text, partStarts)`). */
  units?: readonly CitationUnit[],
  /** The answer's markers — by default `citationMarkers(text, units, partStarts)`: the chips, part by part. */
  markers?: readonly CitationMarker[],
  /** Where each text part starts: the default units and markers are read part by part, the words as parsed. */
  partStarts: readonly number[] = [0],
): TextRange[] {
  // One set of parts for all of it (#370 review 10: the default markers were the whole text's — a part's last `[1]`
  // before the next part's `(` read as a link).
  const all = units ?? citationUnits(text, partStarts);
  const chips = markers ?? citationMarkers(text, all, partStarts);
  const cited = (r: TextRange) => chips.some((m) => m.start >= r.start && m.end <= r.end);
  const read = readText(text, partStarts);
  const words = (r: TextRange) => read.text.slice(read.index(r.start), read.index(r.end));
  const blocks = all.filter((u) => !u.inline);
  const tableCited = (u: CitationUnit) => {
    // A drawn chart or card (#265 replan 2): its sentence before and its `출처:` line after, both found on the
    // visible text (`shownNeighbours`).
    if (u.visual) return (!!u.before && cited(u.before)) || (!!u.after && cited(u.after));
    if (u.before && cited(u.before)) return true;
    if (!u.after) return false;
    // Only the first line right under it (#265 review: a sentence that follows without a blank line is the same
    // paragraph, but not the caption).
    const line = /^[^\r\n]*/.exec(text.slice(u.after.start, u.after.end))![0];
    const range = { start: u.after.start, end: u.after.start + line.length };
    const t = words(range).trim();
    // A table's caption keeps its 160-character limit.
    return t.length <= 160 && CAPTION.test(t) && cited(range);
  };
  return blocks
    .filter((u) => {
      // A drawn chart or card (#265 R1): one unit, cited like a table; a steps block of opinion only, as a paragraph.
      if (u.visual) return !tableCited(u) && !(u.shown && isFramedOpinion(u.shown));
      if (u.kind !== "body" || cited(u)) return false;
      const t = words({ start: u.start + (u.lead ?? 0), end: u.end });
      if (u.table) return !tableCited(u);
      // A boxed list item from where the parser starts its words (review 1), past its own marker.
      if (u.callout && isBoxGuide(u.bullet ? words({ start: u.start + u.bullet, end: u.end }) : t))
        return false;
      return !isFramedOpinion(t);
    })
    .map(({ start, end }) => ({ start, end }));
}
