import {
  citationMarkers,
  citationUnits,
  emphasisRuns,
  inlineLeaves,
  plainTextRanges,
  splitBlocks,
  sentenceSpans,
  shownPieces,
  shownTokens,
  type CitationMarker,
} from "@agentlee/shared";
import { markdownHtml } from "../artifacts/markdown.js";
import { urlKey } from "../references/collect.js";

/**
 * 깊이 조사's report (#211 decision 4): the writer's text is kept only where a server-checked citation backs it. The
 * text is cut exactly as the answers' missing-citation check (#202) cuts it — `citationUnits` (the screen's markdown
 * blocks), `citationMarkers` (not a `[1](link)`, not inside code) and `sentenceSpans` (`결론이다.사실이다[1].` is two
 * sentences). Every sentence needs at least one `verified` marker of the writer's own step (`cite` / `file_cite`); a
 * sentence without one — uncited, or citing only what did not verify — is removed and counted. A heading that states
 * something (a sentence, a number) is a sentence too; only a short topic label is kept without a marker. Markers that did
 * not verify are taken out of the sentences that stay, a heading left without content goes, and the markers are
 * numbered again in the order they appear. Tables and code blocks are not kept (the writer is told not to write
 * them): each of their content rows counts as removed. The server then adds the source list and "한계" itself.
 *
 * #233: markers are numbered by source (`key`: the page or file), not by passage — two passages of one page are one
 * number, a run of markers that becomes one number is written once, and the source list shows each source once with
 * its passages under it (`groupSources`, `renderReport`). The citations' own storage is unchanged.
 */

/** One citation of the writer's step as the report uses it. */
export type ReportCitation = {
  n: number;
  verified: boolean;
  kind: "web" | "file";
  title: string;
  /** Web: the page's address (http/https only is linked). */
  url?: string | undefined;
  site?: string | undefined;
  /** File: its name and the place of the passage ("3쪽"). */
  place?: string | undefined;
  /** The passage as found in the source. */
  quote: string;
  /** The source the passage is of (`reportSourceKey`): the report numbers by source (#233). */
  key?: string | undefined;
};

export type CleanResult = {
  /** The body, markers numbered 1… in order of appearance. */
  body: string;
  /** Sentences (and table / code rows) removed. */
  removed: number;
  /** Old number → new number (one per source: several old numbers may share one), in the new order. */
  numbering: { from: number; to: number }[];
};

/** A line's list or quote marker and an item's leading bold label (`- **배경:** …`): kept with the line. */
const LINE_PREFIX =
  /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(?:(?:\*\*|__)[^*_\n]{1,20}?[:：](?:\*\*|__)[ \t]*)?/u;

/**
 * A block's first line that is a list item to the parser: its marker after one U+FEFF at most — the byte order
 * mark the parser takes at a block's start (#370); after a second U+FEFF, a character, the marker is words. Without
 * U+FEFF, the rule the joins have always used.
 */
const LIST_ITEM = /^\uFEFF?[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;

/**
 * A heading's sentence that only names something (a label: "증가 원인", "전력 시장(공급과 수요)", "2026년 통계"): it does
 * not end with sentence punctuation — looked for through closing quotes and brackets (`“수출이 줄었다.”` ends one).
 * Only a heading sentence that ends like a sentence states a fact and needs a verified marker. No guessing from word
 * endings (`수요`, `개요` are nouns).
 */
export function isTopicLabel(t: string): boolean {
  const s = t
    .replace(/\[\d{1,3}\]/g, "")
    .replace(/\*\*|__|[*_`]/g, "")
    .trim()
    .replace(/[\s)\]}"'”’」』〉》]+$/u, "");
  return s.length > 0 && !/[.!?。！？．]$/u.test(s);
}

type Block = { text: string; level: number; item: boolean };

/**
 * Where a heading unit's words are (offsets in `raw`) and how it is written: ATX (`## …`, closing `#`s dropped), setext
 * (a `===` / `---` line under it), a paragraph of bold text only (`**…**`, also with the colon after it — `**증가
 * 원인**:` — as the shared parser takes it), or anything else the parser calls a heading (kept as it is written).
 */
type HeadingForm = {
  start: number;
  end: number;
  level: number;
  form: "atx" | "bold" | "plain";
  colon: string;
};
function headingContent(raw: string): HeadingForm {
  const atx = /^[ \t]*(#{1,6})(?:[ \t]+|$)/.exec(raw);
  if (atx) {
    const close = /[ \t]+#+[ \t]*$|[ \t]*$/.exec(raw)!;
    return {
      start: atx[0].length,
      end: Math.max(atx[0].length, close.index),
      level: atx[1]!.length,
      form: "atx",
      colon: "",
    };
  }
  const setext = /\n[ \t]*(=+|-+)[ \t]*$/.exec(raw);
  if (setext)
    return { start: 0, end: setext.index, level: setext[1]![0] === "=" ? 1 : 2, form: "atx", colon: "" };
  const bold = /^[ \t]*(\*\*|__)([\s\S]*?)\1[ \t]*([:：]?)[ \t]*$/.exec(raw);
  if (bold) {
    const start = raw.indexOf(bold[1]!) + 2;
    return { start, end: start + bold[2]!.length, level: 7, form: "bold", colon: bold[3]! };
  }
  return { start: 0, end: raw.length, level: 7, form: "plain", colon: "" };
}

/**
 * The sentences of `t` (`sentenceSpans`), with the citation markers a sentence ends with kept on it also after a
 * space: `수출이 늘었다. [1] 수입도 늘었다.` — `[1]` cites the first sentence. Only real markers move (`isMarker`, at
 * their offset in `t`): a link label opening the next sentence (`[2](https://…)에서 …`) stays where it is.
 */
function lineSentences(
  t: string,
  isMarker: (start: number, end: number) => boolean,
): { start: number; end: number }[] {
  const spans = sentenceSpans(t).map((r) => ({ ...r }));
  for (let i = 1; i < spans.length; i++) {
    let k = spans[i]!.start;
    for (;;) {
      const m = /^[ \t]*(\[\d{1,3}\])/.exec(t.slice(k, spans[i]!.end));
      if (!m) break;
      const ms = k + m[0].length - m[1]!.length;
      if (!isMarker(ms, ms + m[1]!.length)) break;
      k += m[0].length;
    }
    if (k === spans[i]!.start) continue;
    spans[i - 1]!.end = k;
    const rest = t.slice(k, spans[i]!.end);
    spans[i]!.start = spans[i]!.end - rest.trimStart().length;
  }
  // `늘었다[1].[2](https://…)에서 …`: `sentenceSpans` takes `[2]` along with the period; a `[n]` there that is no real
  // marker (a link label) starts the next sentence instead (this path only — #202's own spans are unchanged).
  const out: { start: number; end: number }[] = [];
  for (let i = 0; i < spans.length; i++) {
    const r = spans[i]!;
    let cut: number | undefined;
    const re = /[.!?。！？．][)\]"'”’」』*_~]*((?:\[\d{1,3}\])+)/gu;
    for (const m of t.slice(r.start, r.end).matchAll(re)) {
      let k = r.start + m.index + m[0].length - m[1]!.length;
      for (const one of m[1]!.match(/\[\d{1,3}\]/g)!) {
        if (!isMarker(k, k + one.length)) {
          cut = k;
          break;
        }
        k += one.length;
      }
      if (cut !== undefined) break;
    }
    const next = spans[i + 1];
    if (cut === undefined || cut <= r.start) out.push(r);
    // The label and what follows it (the link's address, the rest of the sentence) are one sentence.
    else if (next && /^\S/.test(t.slice(r.end, next.start + 1))) {
      out.push({ start: r.start, end: cut });
      next.start = cut;
    } else out.push({ start: r.start, end: cut }, { start: cut, end: r.end });
  }
  return out.filter((r) => t.slice(r.start, r.end).trim());
}

/** A kept marker, held as its old number until the body is final (`\u0000n\u0000`). */
// eslint-disable-next-line no-control-regex -- a NUL can never be in the cleaned text (it is stripped first)
const HELD = /\u0000(\d{1,3})\u0000/g;

/**
 * A cleaned block of the body, and for each of its characters the place in the text the cleanup reads that it was
 * written from (-1: written by the cleanup itself — a heading's marks, a line break between lines).
 */
type Placed = Block & {
  at: number[];
  /** Where its first line begins, and where its unit ends, in the text the cleanup reads. */
  start: number;
  end: number;
  /** A heading's: where its words begin. */
  words?: number | undefined;
  /** A U+FEFF the parser took for a byte order mark begins it (#370). */
  bom?: boolean;
};

/** Characters the cleanup writes itself. */
const written = (t: string): number[] => new Array<number>(t.length).fill(-1);

export function cleanReport(text: string, cites: ReadonlyMap<number, ReportCitation>): CleanResult {
  // eslint-disable-next-line no-control-regex -- NUL marks the held markers below: never one of the writer's own
  const full = text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  // #370: the writer's U+FEFF are taken out and the text is cleaned without them — so each sentence's verdict, the
  // count and the numbers are the ones without them — and each is put back where it was (`placeFeffs`).
  const feffs = feffsOf(full);
  const src = feffs.length ? full.replace(/\uFEFF/g, "") : full;
  // The units as before #265 (R4): a report is not drawn with charts or callouts, its cleanup must not change.
  const units = citationUnits(src, [0], new Set(), { visual: false });
  // Written markers only: inside the parser's plain text — never a link's label or address, an autolink, or code.
  const plain = plainTextRanges(src);
  const markers = citationMarkers(src, units).filter((m) =>
    plain.some((r) => m.start >= r.start && m.end <= r.end),
  );
  const isMarker = (start: number, end: number) => markers.some((m) => m.start === start && m.end === end);
  const ok = (m: CitationMarker) => cites.get(m.n)?.verified === true;
  let removed = 0;
  /**
   * One line's sentences cleaned — the same for a body line and a heading's words (#211 review 7). The line is read as
   * the parser shows it (`inlineLeaves`: a link's or an emphasis' words are words, a link's address is not); its
   * sentences (`lineSentences` — a marker after the period, also after a space, is the sentence's) each keep only what
   * their own span holds: a sentence with a verified marker stays, its unverified markers and repeats go (each sentence
   * apart); one without goes and is counted — except, in a heading (`labels`), one that does not end like a sentence (a
   * label). A link, emphasis, strong or strikethrough left with nothing shown goes whole (no `[](…)`, no `****`). With
   * the line, where each of its characters was written from (#370).
   */
  const cleanLine = (
    from: number,
    to: number,
    labels: boolean,
  ): { text: string; at: number[] } | undefined => {
    const leaves = inlineLeaves(src.slice(from, to)) ?? [
      { start: 0, end: to - from, top: 0, topType: "text", topStart: 0, topEnd: to - from },
    ];
    let shown = "";
    const map = leaves.map((l) => {
      const m = { vs: shown.length, ss: from + l.start, se: from + l.end, leaf: l };
      shown += src.slice(m.ss, m.se);
      return m;
    });
    /** The source pieces of a range of the shown words. */
    const pieces = (a: number, b: number) =>
      map.flatMap((m) => {
        const s0 = Math.max(a, m.vs);
        const e0 = Math.min(b, m.vs + (m.se - m.ss));
        return s0 < e0 ? [{ start: m.ss + s0 - m.vs, end: m.ss + e0 - m.vs, m }] : [];
      });
    const markerAt = (a: number, b: number) => {
      const p = pieces(a, b);
      return p.length === 1 && isMarker(p[0]!.start, p[0]!.end);
    };
    const del: [number, number][] = [];
    const held = new Set<number>();
    /** The parts of each shown piece a removed sentence took. */
    const gone = new Map<(typeof map)[number], [number, number][]>();
    let any = false;
    for (const r of lineSentences(shown, markerAt)) {
      const own = pieces(r.start, r.end);
      const marks = markers.filter((m) => own.some((p) => m.start >= p.start && m.end <= p.end));
      if (marks.some(ok) || (labels && isTopicLabel(shown.slice(r.start, r.end)))) {
        any = true;
        const seen = new Set<number>();
        for (const m of marks)
          if (ok(m) && !seen.has(m.n)) {
            seen.add(m.n);
            held.add(m.start);
          } else del.push([m.start, m.end]);
        continue;
      }
      removed++;
      for (const p of own) {
        del.push([p.start, p.end]);
        gone.set(p.m, [...(gone.get(p.m) ?? []), [p.start, p.end]]);
      }
    }
    if (!any) return undefined;
    // An inline node (link, emphasis, image …) with nothing but spaces left to show goes whole: no `****`, no `[](…)`.
    const left = (m: (typeof map)[number]) => {
      let t = "";
      for (let k = m.ss; k < m.se; k++)
        if (!(gone.get(m) ?? []).some(([a, b]) => k >= a && k < b)) t += src[k];
      return t;
    };
    const tops = new Map<number, (typeof map)[number][]>();
    for (const m of map) tops.set(m.leaf.top, [...(tops.get(m.leaf.top) ?? []), m]);
    for (const ms of tops.values()) {
      const l = ms[0]!.leaf;
      if (l.topType !== "text" && ms.some((m) => gone.has(m)) && ms.every((m) => !left(m).trim()))
        del.push([from + l.topStart, from + l.topEnd]);
    }
    del.sort((x, y) => x[0] - y[0]);
    // Written as it is — code spans, spaces and all — except where something was removed: there, the spaces the
    // removal left are tidied (one space at most, none before punctuation or a closing mark, none after an opening one).
    let out = "";
    const outAt: number[] = [];
    let at = from;
    let cut = false;
    const CLOSE = /^(\*\*|__|~~|[*_\]).,!?。])/u;
    const OPEN = /(?:^|[\s([])(\*\*|__|~~|[*_[])$/u;
    const trimEnd = () => {
      const t = /[ \t]+$/.exec(out);
      if (t) {
        out = out.slice(0, t.index);
        outAt.length = t.index;
      }
    };
    const write = (end: number) => {
      let k = at;
      if (cut) {
        cut = false;
        if (/[ \t]$/.test(out) || !out || OPEN.test(out)) while (k < end && /[ \t]/.test(src[k]!)) k++;
        if (CLOSE.test(src.slice(k, end))) trimEnd();
      }
      for (; k < end;) {
        const m = held.has(k) ? markers.find((x) => x.start === k) : undefined;
        if (m) {
          const h = `\u0000${m.n}\u0000`;
          out += h;
          for (let i = 0; i < h.length; i++) outAt.push(m.start);
          k = m.end;
        } else {
          out += src[k];
          outAt.push(k++);
        }
      }
    };
    for (const [a, b] of del) {
      if (a > at) write(a);
      if (b > at) {
        at = Math.max(at, b);
        cut = true;
      }
    }
    if (at < to) write(to);
    if (cut) trimEnd();
    const text = out.trim();
    const lead = out.length - out.trimStart().length;
    return text ? { text, at: outAt.slice(lead, lead + text.length) } : undefined;
  };
  const blocks: Placed[] = [];
  for (const u of units) {
    if (u.inline || u.kind === "rule") continue;
    const raw = src.slice(u.start, u.end);
    if (u.kind === "code") {
      removed += raw.split("\n").filter((l) => l.trim() && !/^\s*(```|~~~)/.test(l)).length;
      continue;
    }
    if (u.table) {
      const rows = raw.split("\n").filter((l) => l.trim() && !/^\s*\|?[\s:|-]+\|?\s*$/.test(l));
      removed += Math.max(0, rows.length - 1);
      continue;
    }
    if (u.kind === "heading") {
      // The heading's own words, whatever its form — ATX (`## …`, closing `#`s dropped), setext (a `===` / `---` line
      // under it) or a paragraph of bold text only (`**…**`) — checked sentence by sentence (`## 수출이 늘었다. 증가
      // 원인`: the first states a fact, the second names a topic) and written again in one form.
      const h = headingContent(raw);
      const shown = cleanLine(u.start + h.start, u.start + h.end, true);
      if (!shown) continue;
      // The report's own title is the server's: a level-1 heading of the writer's becomes a section. A bold label keeps
      // its form (and its colon); never more than `######`.
      const level = h.form === "atx" ? Math.min(6, Math.max(2, h.level)) : 7;
      const [open, close] =
        h.form === "atx"
          ? [`${"#".repeat(level)} `, ""]
          : h.form === "bold"
            ? ["**", `**${h.colon}`]
            : ["", ""];
      blocks.push({
        text: open + shown.text + close,
        at: written(open).concat(shown.at, written(close)),
        level,
        item: false,
        start: src.lastIndexOf("\n", u.start - 1) + 1,
        end: u.end,
        words: u.start + h.start,
      });
      continue;
    }
    // Body, lead-ins, disclaimers, list items, quotes: sentence by sentence, line by line — from the start of the unit's
    // line, so a quote's `>` (before the unit) stays with it.
    const begin = src.lastIndexOf("\n", u.start - 1) + 1;
    const from = /^[ \t>]*$/.test(src.slice(begin, u.start)) ? begin : u.start;
    let lines = "";
    const at: number[] = [];
    let lineStart = from;
    for (const line of src.slice(from, u.end).split("\n")) {
      const prefix = LINE_PREFIX.exec(line)![0];
      const kept = cleanLine(lineStart + prefix.length, lineStart + line.length, false);
      if (kept) {
        if (lines) {
          lines += "\n";
          at.push(-1);
        }
        lines += prefix + kept.text;
        for (let i = 0; i < prefix.length; i++) at.push(lineStart + i);
        // One by one: a line may hold the writer's whole output (an argument list has a limit).
        for (const x of kept.at) at.push(x);
      }
      lineStart += line.length + 1;
    }
    if (lines)
      blocks.push({ text: lines, at, level: 0, item: LIST_ITEM.test(lines), start: begin, end: u.end });
  }
  // The body is final first (empty sections gone); only then are its markers numbered — no number of a dropped heading.
  const shown = dropEmptySections(blocks);
  if (feffs.length) placeFeffs(src, shown, feffs);
  const held = trimAsWithout(
    shown.map((b, i) => (i === 0 ? "" : joint(src, shown[i - 1]!, b)) + b.text).join(""),
  );
  // One number per source (#233), in the order the sources first appear; a run of markers is written once each.
  const bySource = new Map<string, number>();
  const map = new Map<number, number>();
  const numbering: CleanResult["numbering"] = [];
  const numberOf = (n: number) => {
    let k = map.get(n);
    if (k === undefined) {
      const key = cites.get(n)?.key ?? `n:${n}`;
      k = bySource.get(key) ?? bySource.size + 1;
      bySource.set(key, k);
      map.set(n, k);
      numbering.push({ from: n, to: k });
    }
    return k;
  };
  const body = held.replace(HELD_RUN, (run) => {
    const ks = [...run.matchAll(HELD)].map((m) => numberOf(Number(m[1])));
    return [...new Set(ks)].map((k) => `[${k}]`).join("");
  });
  return { body, removed, numbering };
}

/**
 * Between two blocks of the body: consecutive list items on consecutive lines, any other blocks a blank line apart —
 * as without U+FEFF, but where a U+FEFF put back would change what the parser reads (#370). A block a byte order mark
 * begins stays a block's start (on the next line the U+FEFF would be a character, and an item's marker words). An item
 * the writer set a blank line apart from one that is no item to the parser for its own U+FEFF (`LIST_ITEM`: two at its
 * start, …) keeps the blank line (joined to it, it would be that paragraph's words).
 */
function joint(src: string, before: Placed, block: Placed): string {
  if (block.bom || !(before.item && block.item)) return "\n\n";
  return !LIST_ITEM.test(before.text) && /\n[ \t]*\n/.test(src.slice(before.end, block.start))
    ? "\n\n"
    : "\n";
}

/**
 * A U+FEFF of the writer's text (#370): the character of the text without them it stood before, and whether the
 * parser took it for a byte order mark — a block's first character, where the parser of each block (`splitBlocks`,
 * as `citationUnits` reads the text) skips it.
 */
type Feff = { at: number; bom: boolean };

function feffsOf(full: string): Feff[] {
  if (!full.includes("\uFEFF")) return [];
  const starts = new Set<number>();
  let at = 0;
  for (const block of splitBlocks(full)) {
    starts.add(at);
    at += block.length;
  }
  const out: Feff[] = [];
  for (let x = 0; x < full.length; x++)
    if (full[x] === "\uFEFF") out.push({ at: x - out.length, bom: starts.has(x) });
  return out;
}

/** A space as #242 reads one (any Unicode `White_Space` but a line break) at a text's end. */
const SPACE = /[^\P{White_Space}\r\n]/u;

/**
 * Each U+FEFF put back into the cleaned blocks where it was (#370): before the next character kept of its line, or
 * after the last one kept before it; gone with its line when nothing of the line is kept, and not put before a heading's
 * words (the heading is written again, C9). Where the parser would read it against a mark run — inside or at the
 * inner side of an emphasis, strong or strikethrough mark run (the parser's nodes, at any depth) — it goes to the
 * run's outer side: before an opening run, after a closing one, through any number of runs side by side. Inside a run
 * of citation markers, right before one or among the spaces before it (#242's spaces: the preview takes a marker with
 * them), it goes before those spaces — never after the run, where it would change what follows (a `www.` link, a
 * closing mark: #370 review 6). Linear in the text and the U+FEFF: each line's start found once, each place's outer side
 * found once, each block written once.
 */
function placeFeffs(src: string, blocks: Placed[], feffs: readonly Feff[]): void {
  const lineStarts = [0];
  for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  /** The first index of `a` (ascending) whose value is `v` or more. */
  const first = (a: ArrayLike<number>, v: number) => {
    let lo = 0;
    for (let hi = a.length; lo < hi;) {
      const mid = (lo + hi) >> 1;
      if (a[mid]! < v) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // The kept characters, in the order of where they were written from — the cleanup writes in the text's order.
  let size = 0;
  for (const b of blocks) for (const x of b.at) if (x >= 0) size++;
  let from = new Int32Array(size);
  let blk = new Int32Array(size);
  let idx = new Int32Array(size);
  let n = 0;
  let sorted = true;
  blocks.forEach((b, bi) =>
    b.at.forEach((x, i) => {
      if (x < 0) return;
      if (n && x < from[n - 1]!) sorted = false;
      from[n] = x;
      blk[n] = bi;
      idx[n++] = i;
    }),
  );
  if (!sorted) {
    const order = Array.from({ length: size }, (_, i) => i).sort((x, y) => from[x]! - from[y]! || x - y);
    from = Int32Array.from(order, (i) => from[i]!);
    blk = Int32Array.from(order, (i) => blk[i]!);
    idx = Int32Array.from(order, (i) => idx[i]!);
  }
  const put = blocks.map(() => [] as { i: number; bom: boolean; n: number }[]);
  feffs.forEach((f, order) => {
    const line = first(lineStarts, f.at + 1) - 1;
    const lineStart = lineStarts[line]!;
    const lineEnd = line + 1 < lineStarts.length ? lineStarts[line + 1]! - 1 : src.length;
    const k = first(from, f.at);
    const to =
      k < size && from[k]! < lineEnd
        ? { b: blk[k]!, i: idx[k]! }
        : k > 0 && from[k - 1]! >= lineStart
          ? { b: blk[k - 1]!, i: idx[k - 1]! + 1 }
          : undefined;
    if (!to) return;
    const words = blocks[to.b]!.words;
    if (words !== undefined && f.at <= words) return;
    put[to.b]!.push({ i: to.i, bom: f.bom, n: order });
  });
  blocks.forEach((b, bi) => {
    const ps = put[bi]!;
    if (!ps.length) return;
    // Where a U+FEFF would stand against a run, the place on that run's outer side (-1: none).
    const move = new Int32Array(b.text.length + 1).fill(-1);
    // The runs as the final text has them: a held marker reads as `[n]` (the same length).
    for (const r of emphasisRuns(b.text.replace(HELD, (h) => `[${h.slice(1, -1)}]`))) {
      for (let p = r.open[0] + 1; p <= r.open[1]; p++) move[p] = r.open[0];
      for (let p = r.close[0]; p < r.close[1]; p++) move[p] = r.close[1];
    }
    for (const m of b.text.matchAll(HELD_RUN)) {
      let w = m.index;
      while (w > 0 && SPACE.test(b.text[w - 1]!)) w--;
      for (let p = w + 1, e = m.index + m[0].length; p < e; p++) move[p] = w;
    }
    // Each place's outer side found once and kept for every U+FEFF that comes to it (the path walked once).
    const outer = new Int32Array(b.text.length + 1).fill(-1);
    const outside = (start: number) => {
      const path: number[] = [];
      let p = start;
      while (move[p]! >= 0 && outer[p]! < 0 && path.length <= b.text.length) {
        path.push(p);
        p = move[p]!;
      }
      const end = outer[p]! >= 0 ? outer[p]! : p;
      for (const q of path) outer[q] = end;
      return end;
    };
    const placed = ps.map((p) => ({ ...p, i: outside(p.i) })).sort((x, y) => x.i - y.i || x.n - y.n);
    let t = "";
    let at = 0;
    for (const p of placed) {
      t += b.text.slice(at, p.i) + "\uFEFF";
      at = p.i;
    }
    b.text = t + b.text.slice(at);
    b.bom = placed.some((p) => p.i === 0 && p.bom);
  });
}

/** `t` trimmed as JavaScript trims it without its U+FEFF (#370): a U+FEFF at either end stays, the spaces by it go. */
function trimAsWithout(t: string): string {
  if (!t.includes("\uFEFF")) return t.trim();
  const bare = t.replace(/\uFEFF/g, "");
  let head = bare.length - bare.trimStart().length;
  let tail = bare.length - bare.trimEnd().length;
  let lead = "";
  let s = 0;
  for (; s < t.length && head > 0; s++)
    if (t[s] === "\uFEFF") lead += t[s];
    else head--;
  let trail = "";
  let e = t.length;
  for (; e > s && tail > 0; e--)
    if (t[e - 1] === "\uFEFF") trail = t[e - 1] + trail;
    else tail--;
  return lead + t.slice(s, e) + trail;
}

// Markers side by side, or apart by spaces only (`[1] [3]`), are one run — as the chat's chips read them.
// eslint-disable-next-line no-control-regex -- see HELD
const HELD_RUN = /\u0000\d{1,3}\u0000(?:[ \t]*\u0000\d{1,3}\u0000)*/g;

/**
 * One report source (#233), the same for the writer's report and the fallback: a file by its id; a page by its
 * address as the references de-duplicate it (`urlKey` — no fragment, the query kept), else by the source's id.
 */
export function reportSourceKey(s: {
  fileId?: string | null | undefined;
  url?: string | null | undefined;
  sourceId?: string | null | undefined;
}): string | undefined {
  if (s.fileId) return `file:${s.fileId}`;
  // The stored, verified address (#233 review 8): two pages the crawler fetched apart stay two sources.
  const u = s.url ? urlKey(s.url) : undefined;
  return u ?? (s.sourceId ? `source:${s.sourceId}` : undefined);
}

/** The `href` a link to this address gets on the report page (rendered as the page renders it), or none. */
export function linkedHref(url: string): string | undefined {
  const d = /^https?:\/\//i.test(url) ? destination(url) : undefined;
  if (!d) return undefined;
  const m = /<a href="([^"]*)"/.exec(markdownHtml(`[x](${d})`));
  return m?.[1]
    ?.replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Whether the stored address itself can be linked (#233 review 13): an http(s) address, written as the URL standard
 * writes it (`new URL(…).href` is the same string), that goes into a link verbatim and comes out as itself.
 */
function linkable(url: string): boolean {
  let href: string;
  try {
    href = new URL(url).href;
  } catch {
    return false;
  }
  return href === url && linkedHref(url) === url;
}

/** Headings with nothing under them (before the next heading of the same or a higher level) go. */
function dropEmptySections<T extends Block>(blocks: T[]): T[] {
  return blocks.filter((b, i) => {
    if (!b.level) return true;
    for (let j = i + 1; j < blocks.length; j++) {
      const n = blocks[j]!;
      if (n.level && n.level <= b.level) return false;
      if (!n.level) return true;
    }
    return false;
  });
}

/** One source of the report (#233): its number, and the passages of it the report cites (one line each). */
export type ReportSource = {
  k: number;
  kind: "web" | "file";
  title: string;
  url?: string | undefined;
  site?: string | undefined;
  passages: { quote: string; place?: string | undefined }[];
};

/** The citations the body keeps, by their new number, as sources: the passages of one number listed together. */
export function groupSources(cites: readonly (ReportCitation & { k: number })[]): ReportSource[] {
  const out = new Map<number, ReportSource>();
  for (const c of cites) {
    let s = out.get(c.k);
    if (!s) {
      s = { k: c.k, kind: c.kind, title: c.title, url: c.url, site: c.site, passages: [] };
      out.set(c.k, s);
    }
    if (!s.passages.some((p) => p.quote === c.quote && p.place === c.place))
      s.passages.push({ quote: c.quote, ...(c.place ? { place: c.place } : {}) });
  }
  return [...out.values()].sort((a, b) => a.k - b.k);
}

/**
 * A link destination for this address, written verbatim inside `<…>` (#233 review 12: the stored report holds every
 * address as it is, so a secret found in it later is masked whole) — or none, when Markdown would read the address
 * differently there (an entity-like `&…;`, `\\`, `<`, `>`, a line break or space) or the page's link would not be
 * exactly this address (`linkedHref`). Without one, the entry is shown as code, not linked.
 */
function destination(url: string): string | undefined {
  if (/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);|[\\<>\s]/i.test(url)) return undefined;
  return `<${url}>`;
}

/**
 * Page, file, user or model text as one line, otherwise verbatim (#233 review 13): each line break becomes a space —
 * nothing trimmed, cut or collapsed (every such text is already bounded where it is stored: a source title 300, a
 * site 120, a passage 500, a sub-question 300, the report title 120), so a secret found in it later is masked whole.
 */
export function oneLine(t: string): string {
  return t.replace(/\r\n|\r|\n/g, " ");
}

/** Text as an inline code span (a fence longer than any run of backticks in it), one line. */
export function codeSpan(t: string): string {
  const v = t.replace(/\r\n|\r|\n/g, " ");
  const fence = "`".repeat(Math.max(0, ...(v.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  // A renderer drops one space at each end when both ends have one, and a backtick at an end needs a space: one
  // padding space each side then, so what is shown is the text as it is.
  // (Spaces only: a renderer strips nothing then — no padding.)
  const pad = /[^ ]/.test(v) && /^[ `]|[ `]$/.test(v) ? " " : "";
  return `${fence}${pad}${v}${pad}${fence}`;
}

export type ReportInput = {
  title: string;
  /** "2026-11-19" (Asia/Seoul). */
  date: string;
  body: string;
  /** The sources the body cites, by their number. */
  sources: ReportSource[];
  removed: number;
  timedOut: boolean;
  fallback: boolean;
  /** Sub-questions that found nothing verified (or were never reached). */
  unanswered: string[];
  questions: number;
};

/** The whole report: title, the job's line, the body, the source list and "한계". */
export function renderReport(r: ReportInput): string {
  // One numbered item per source, its quoted passages under it (#233) — as deep as its number is wide (`10. ` takes
  // four), or the list would end there.
  const src = r.sources.map((c) => {
    const pad = " ".repeat(`${c.k}. `.length);
    // Page and file text as code (#233 review 10): both renderers show it as written — no autolink, no math, no list
    // marker (a sheet named `+ 실적`), nothing added to it (a secret found in it later is still masked whole).
    const passages = c.passages.map(
      (p) => `${pad}- ${p.place ? `${codeSpan(oneLine(p.place))} — ` : ""}${codeSpan(oneLine(p.quote))}`,
    );
    let head: string;
    if (c.kind === "file") head = `${c.k}. 📎 ${codeSpan(oneLine(c.title))}`;
    else {
      const url = c.url && /^https?:\/\//i.test(c.url) ? c.url : undefined;
      const name = codeSpan(oneLine(c.title || c.site || "웹 페이지"));
      const site = c.site ? ` — ${codeSpan(oneLine(c.site))}` : "";
      // Linked only when the stored address itself goes in verbatim and comes out as itself (#233 reviews 8, 12, 13);
      // otherwise the stored address is shown as code, whole — never a link to an altered address.
      if (!url) head = `${c.k}. ${name}${site}`;
      else if (linkable(url)) head = `${c.k}. [${name}](${destination(url)!})${site}`;
      else head = `${c.k}. ${name}${site} — ${codeSpan(oneLine(url))}`;
    }
    return [head, ...passages].join("\n");
  });
  const limits = [
    `- 서버가 원문과 대조해 확인하지 못한 문장 ${r.removed}개를 보고서에서 뺐어요.`,
    ...(r.timedOut ? ["- ⏱ 30분 시간 상한에 걸려 일부만 조사했어요."] : []),
    ...(r.fallback
      ? ["- 보고서 작성을 끝내지 못해, 확인된 원문 구절을 하위 질문별로 그대로 정리했어요."]
      : []),
    ...(r.unanswered.length
      ? [`- 확인된 근거를 찾지 못한 하위 질문: ${r.unanswered.map((q) => codeSpan(oneLine(q))).join(" / ")}`]
      : []),
    "- 이 보고서는 조사 중에 가져온 공개 웹 페이지와 첨부 파일에서 **원문 구절이 확인된** 내용만 담아요. 확인 시점 이후 바뀐 내용은 반영되지 않아요.",
  ];
  return [
    // Verbatim as code (#233 review 12): the stored report holds the title as written.
    `# ${codeSpan(oneLine(r.title))}`,
    `> 깊이 조사 보고서 · ${r.date} · 하위 질문 ${r.questions}개 · 보고서에 인용한 출처 ${r.sources.length}개${r.timedOut ? " · 시간 상한으로 일부만 조사" : ""}`,
    r.body || "_확인된 근거로 쓸 수 있는 내용이 없었어요._",
    `## 출처\n\n${src.length ? src.join("\n") : "- (없음)"}`,
    `## 한계\n\n${limits.join("\n")}`,
  ].join("\n\n");
}

/**
 * A space in the card's summary (#242): any Unicode `White_Space` but a line break (CR, LF) — U+0085 and U+00A0 too.
 * U+FEFF is not one (JavaScript's `\s` and `trim` take it): a character, kept and counted, like any other.
 */
const SPACES = /[^\P{White_Space}\r\n]+/gu;
const SPACES_AT_END = /[^\P{White_Space}\r\n]+$/u;
const SPACES_AT_ENDS = /^[^\P{White_Space}\r\n]+|[^\P{White_Space}\r\n]+$/gu;
/** A character that shows: neither Unicode `White_Space` nor a format character (Cf). */
const SHOWS = /[^\p{White_Space}\p{Cf}]/u;

/**
 * Markdown as the plain text a reader sees (#242, the card's summary): the words the screen shows, piece by piece
 * (`shownPieces` — a link's words, `🖼 …` for an image, a code span as it shows, a character reference as what it
 * stands for, a link GFM finds in decoded text), without the citation markers the screen draws as chips
 * (`shownTokens`, as `piecesMarkers` reads them — never in a link or code), each taken with the spaces (`SPACES`)
 * right before it. Line breaks of any kind made LF; one line per block, list item and heading; a line's spaces
 * trimmed at its ends and run together inside it; empty lines dropped. `from`–`to`: only what that part of `markdown`
 * shows — parsed whole, so a reference written elsewhere in it still reads as it does there.
 */
export function plainText(markdown: string, from = 0, to = markdown.length): string {
  let text = "";
  const gone: [number, number][] = [];
  for (const p of shownPieces(markdown)) {
    if (p.start < from || p.end > to) continue;
    if (!p.link && !p.code)
      for (const t of shownTokens(markdown.slice(p.start, p.end), p.value, p.raw))
        gone.push([text.length + t.index, text.length + t.index + t.end - t.start]);
    text += p.value;
  }
  let out = "";
  let at = 0;
  for (const [a, b] of gone) {
    out += text.slice(at, a).replace(SPACES_AT_END, "");
    at = b;
  }
  out += text.slice(at);
  return (
    out
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.replace(SPACES_AT_ENDS, "").replace(SPACES, " "))
      // A line with nothing that shows — spaces and format characters (Unicode Cf: U+FEFF, U+200B …) only — is left
      // out and not counted (#370), whether the preview is cut or not.
      .filter((l) => SHOWS.test(l))
      .join("\n")
  );
}

/**
 * The card message's preview of the report's "요약" (#242): its plain text's first whole sentences (`sentenceSpans`,
 * a line's end ending one too) within `limit` characters (code points) — `cut` when a sentence was left out (the message
 * then says where the rest is). The first sentence longer than `limit`: no preview, `cut`. `sentenceSpans` trims a
 * sentence as JavaScript does, U+FEFF too: the last sentence of a line ends at the line's end here (all that can stand
 * between them is what the plain text kept — U+FEFF, and spaces between such), so no character is dropped at the cut.
 */
export function previewOf(plain: string, limit: number): { text: string; cut: boolean } {
  if (Array.from(plain).length <= limit) return { text: plain, cut: false };
  let end = 0;
  for (const s of sentenceSpans(plain)) {
    const eol = plain.indexOf("\n", s.end);
    const lineEnd = eol < 0 ? plain.length : eol;
    const cut = plain.slice(s.end, lineEnd).trim() === "" ? lineEnd : s.end;
    if (Array.from(plain.slice(0, cut)).length > limit) break;
    end = cut;
  }
  return { text: plain.slice(0, end), cut: true };
}
