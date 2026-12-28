import {
  isBreakTag,
  isVisualLang,
  parseVisualBlock,
  UNCLOSED_REASON,
  visualFailText,
} from "@agentlee/shared";
import { visualBlockHtml } from "../artifacts/visual.js";
import { inlineMathSource, MathCapped, MathMeter, mathTexts } from "./math-texts.js";
import { decodeMarkdownReferences } from "./references.js";

/**
 * The page of a Markdown version (#362 C11, rounds 4–5): what the server's renderer (`markdownHtml` — micromark with
 * GFM and math) makes of it, read without running it — its own cost grows faster than its input on some texts. This
 * reader follows its grammar in time linear in the text and hands out what its page has:
 * - `link(href)`: each link — a link's or a picture's destination, a reference's, an autolink's or a bare address's
 *   (GFM), as the renderer writes it (`normalizeUri`, unsafe protocols empty; the page makes a picture a link);
 * - `text(t, link)`: each text node of the page — split where the page has an element (emphasis, code, a link, a
 *   break…), its character references read — with the address of the link it is in;
 * - `html(h)`: a visual block's markup (#265: drawn as its page draws it).
 * Footnotes (GFM) are on the page when called — from anywhere, a definition no one sees included. Math is drawn as
 * the renderer draws it (`math-texts.ts`: its MathML's texts, its source among them).
 *
 * #362 review round 12: read in micromark's own stages, in its order, each one where micromark has it —
 * 1. `preprocess` (micromark's `preprocess`): the first byte order mark gone, U+0000 as U+FFFD, a tab as
 *    itself and the virtual spaces to the column it reaches (`VIRTUAL`, written back by `show`), lines and their line
 *    endings;
 * 2. `blocksOf`, containers (`initialize/document.js`): each open container goes on (`blockQuote`, `list` and the
 *    footnote definition's continuation), then new ones (`containerStarts`, under `interrupt`), a lazy line where a
 *    paragraph goes on without its containers (`parser.lazy`, `flowAt`);
 * 3. `blocksOf`, flow (`initialize/flow.js`): blank lines, indented code (`flowInitial`), then headings, breaks, setext
 *    underlines, HTML, fences, math and tables, else content — what starts on a line, one that goes
 *    on in a paragraph and a lazy one alike, is `flowAt`'s one judgment (round 13);
 * 4. `definitionsOf`, content (`initialize/content.js`): definitions, then the paragraph — the content's lines as
 *    micromark has them (its first line after its indent, the lines after it whole: `labelClose` counts their spaces);
 * 5. `inlines`, text (`initialize/text.js`): a task's check (GFM), the inline constructs, then the resolvers (labels, attention,
 *    strikethrough), and the footnotes in the order of their calls (`readMarkdown`).
 */
export type PageSink = {
  link: (href: string) => void;
  text: (t: string, link: string | undefined) => void;
  html: (h: string) => void;
};

const PUNCT_ASCII = /^[!-/:-@[-`{-~]$/;
const isBlank = (s: string) => /^[ \t\0]*$/.test(s);

/**
 * #362 review round 11: micromark's character classes (`micromark-util-character`) — every grammar here classifies a
 * character as the renderer does, on one UTF-16 code unit (`charCodeAt`; NaN past the end, micromark's `null`), never
 * with JavaScript's `\s` or `\S` (which hold U+00A0, U+3000, U+2028 and U+000C and leave U+007F out). Its line endings
 * are `\n` and `\r` here (each line's own is kept apart, a paragraph's text joins its lines with `\n`), its tabs a tab and
 * the virtual spaces after it (`VIRTUAL`). `unicodeWhitespace` and `unicodePunctuation` are micromark's own tests on the code unit.
 */
const markdownSpace = (c: number) => c === 32 || c === 9 || c === 0;
const markdownLineEnding = (c: number) => c === 10 || c === 13;
const markdownLineEndingOrSpace = (c: number) => markdownSpace(c) || markdownLineEnding(c);
const asciiControl = (c: number) => c < 32 || c === 127;
const unicodeWhitespace = (c: number) => c === c && /\s/.test(String.fromCharCode(c));
const unicodePunctuation = (c: number) => c === c && /\p{P}|\p{S}/u.test(String.fromCharCode(c));
/**
 * #362 review round 13: a tab is read as columns and written as a tab. A line keeps it (`preprocess`) as micromark does:
 * the tab, then a virtual space (U+0000 here, which no text holds after `preprocess`) for each further column up to its
 * stop — so a place in a line is its column, and what the page has is still known.
 */
const VIRTUAL = String.fromCharCode(0);
/**
 * A part of a line as the renderer writes it (micromark's `serializeChunks`): a tab with its virtual spaces is the tab;
 * the virtual spaces of a tab begun before the part (a container's mark took its first column) are spaces.
 */
const show = (t: string) => (t.includes(VIRTUAL) ? t.replace(/\t\0+/g, "\t").replaceAll(VIRTUAL, " ") : t);
/** `s` without the Markdown spaces at its start (`trimSpace`: at both ends) — micromark trims no other white space. */
const trimSpaceStart = (s: string) => {
  let a = 0;
  while (a < s.length && markdownSpace(s.charCodeAt(a))) a++;
  return s.slice(a);
};
const trimSpace = (s: string) => {
  let b = s.length;
  while (b > 0 && markdownSpace(s.charCodeAt(b - 1))) b--;
  return trimSpaceStart(s.slice(0, b));
};
/**
 * The spaces at `from`, counted up to `cap` — every reader asks only whether there are so many (an item's indent, a
 * code block's four, a fence's own): a long run is not read again for each container or mark it is tried for.
 */
const spacesAt = (s: string, from: number, cap: number) => {
  let i = from;
  const end = from + cap;
  while (i < end && markdownSpace(s.charCodeAt(i))) i++;
  return i - from;
};
const isAsciiAlpha = (c: string | undefined) => !!c && /^[A-Za-z]$/.test(c);
const isAsciiAlnum = (c: string | undefined) => !!c && /^[A-Za-z0-9]$/.test(c);
/** micromark's white space of a character's group (`classifyCharacter`): the end, a Markdown space or Unicode's. */
const isWhitespace = (c: string | undefined) =>
  c === undefined || markdownSpace(c.charCodeAt(0)) || unicodeWhitespace(c.charCodeAt(0));
const isPunctuation = (c: string | undefined) => !!c && unicodePunctuation(c.charCodeAt(0));

/** Whether a text holds a space or an ASCII control character (an autolink holds none: U+00A0 it may — micromark). */
const hasSpaceOrControl = (t: string) => {
  for (let k = 0; k < t.length; k++) {
    const code = t.charCodeAt(k);
    if (code === 32 || asciiControl(code)) return true;
  }
  return false;
};

/** A label as micromark matches labels: white space collapsed, case folded. */
const normalize = (label: string) =>
  label
    .replace(/[\t\n\r \0]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase();

/**
 * The labels a document defines, looked up as the renderer looks them up (#362 review round 7): micromark matches a
 * link's or a picture's text against the definitions whatever its length (only a full reference's own `[label]` holds
 * at most 999 characters). Each inline content is folded once as `normalize` folds a label (`folded`: white-space runs
 * one space, each character case-folded — per character is the same as per label: JavaScript's case mapping has one
 * context, the final sigma, which the upper case undoes) with where each of its places is in it and its prefix hashes.
 * A label is then looked up in constant time (its folded length and hash; the text compared only when they match a
 * definition's) — never folded again for each bracket around it, so nested brackets stay linear.
 */
const MOD = 2_147_483_647;
/** `a · b` modulo `MOD` (a < MOD, b < 2³¹) in exact double arithmetic. */
const mulMod = (a: number, b: number) => (((a * (b >>> 16)) % MOD) * 65_536 + a * (b & 0xffff)) % MOD;
/** The hash's base: chosen when the server starts (no text is made to collide with what it does not know). */
const BASE = 65_537 + Math.floor(Math.random() * 900_000);
const FOLD = new Map<number, string>();
const fold = (cp: number) => {
  let f = FOLD.get(cp);
  if (f === undefined) FOLD.set(cp, (f = String.fromCodePoint(cp).toLowerCase().toUpperCase()));
  return f;
};

class Labels {
  /** Definitions' labels (`normalize`d) by their length, then their hash. */
  private readonly keys = new Map<number, Map<number, string[]>>();
  private readonly pow: number[] = [1];
  constructor(readonly defs: ReadonlyMap<string, string>) {
    let longest = 0;
    for (const key of defs.keys()) {
      let h = 0;
      for (let k = 0; k < key.length; k++) h = (mulMod(h, BASE) + key.charCodeAt(k)) % MOD;
      let byHash = this.keys.get(key.length);
      if (!byHash) this.keys.set(key.length, (byHash = new Map()));
      const same = byHash.get(h);
      if (same) same.push(key);
      else byHash.set(h, [key]);
      longest = Math.max(longest, key.length);
    }
    for (let k = 1; k <= longest; k++) this.pow.push(mulMod(this.pow[k - 1]!, BASE));
  }

  /** An inline content `s` folded (above): a lookup of the label between two of its places. */
  in(s: string): (from: number, to: number) => string | undefined {
    if (!this.defs.size) return () => undefined;
    const n = s.length;
    const at = new Int32Array(n + 1);
    const pieces: string[] = [];
    let len = 0;
    for (let i = 0; i < n;) {
      at[i] = len;
      const c = s.charCodeAt(i);
      if (markdownLineEndingOrSpace(c)) {
        if (i === 0 || !markdownLineEndingOrSpace(s.charCodeAt(i - 1))) {
          pieces.push(" ");
          len++;
        }
        i++;
        continue;
      }
      const cp = s.codePointAt(i)!;
      const f = fold(cp);
      pieces.push(f);
      len += f.length;
      if (cp > 0xffff) at[i + 1] = len;
      i += cp > 0xffff ? 2 : 1;
    }
    at[n] = len;
    const text = pieces.join("");
    const hash = new Float64Array(len + 1);
    for (let k = 0; k < len; k++) hash[k + 1] = (mulMod(hash[k]!, BASE) + text.charCodeAt(k)) % MOD;
    // `from` follows a `[` and `to` is a `]`: a white-space run at either end is the label's, whole.
    return (from, to) => {
      let x = at[from]!;
      let y = at[to]!;
      if (x < y && text.charCodeAt(x) === 32) x++;
      if (x < y && text.charCodeAt(y - 1) === 32) y--;
      const byHash = this.keys.get(y - x);
      if (!byHash) return undefined;
      const h = (hash[y]! - mulMod(hash[x]!, this.pow[y - x]!) + MOD) % MOD;
      const same = byHash.get(h);
      if (!same) return undefined;
      const label = text.slice(x, y);
      return same.includes(label) ? this.defs.get(label) : undefined;
    };
  }
}

/**
 * Backslash escapes and character references read (a destination, a title, a label, text), from the left in one pass:
 * an escaped `&` is a character, never the start of a reference (#362 U7, row 11).
 */
const unescape = (s: string) =>
  s.replace(
    /\\([!-/:-@[-`{-~])|&(?:#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6}|[A-Za-z][A-Za-z0-9]{0,31});/g,
    (m, c?: string) => c ?? decodeMarkdownReferences(m),
  );

/** micromark's `normalizeUri`: what is not allowed in an address percent-encoded (a valid `%XX` kept). */
function normalizeUri(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 37 && isAsciiAlnum(value[i + 1]) && isAsciiAlnum(value[i + 2])) {
      out += value.slice(i, i + 3);
      i += 2;
    } else if (code < 128) {
      const ch = value[i]!;
      out += /[!#$&-;=?-Z_a-z~]/.test(ch) ? ch : encodeURIComponent(ch);
    } else if (code > 55_295 && code < 57_344) {
      const next = value.charCodeAt(i + 1);
      if (code < 56_320 && next > 56_319 && next < 57_344) {
        out += encodeURIComponent(value.slice(i, i + 2));
        i++;
      } else out += encodeURIComponent("\ufffd");
    } else out += encodeURIComponent(value[i]!);
  }
  return out;
}
const PROTOCOL_HREF = /^(https?|ircs?|mailto|xmpp)$/i;
const PROTOCOL_SOURCE = /^https?$/i;
/** micromark's `sanitizeUri`: normalized, and empty when its protocol is not one of `protocol`. */
function sanitizeUri(url: string, protocol?: RegExp): string {
  const value = normalizeUri(url);
  if (!protocol) return value;
  const colon = value.indexOf(":");
  const q = value.indexOf("?");
  const hash = value.indexOf("#");
  const slash = value.indexOf("/");
  if (
    colon < 0 ||
    (slash > -1 && colon > slash) ||
    (q > -1 && colon > q) ||
    (hash > -1 && colon > hash) ||
    protocol.test(value.slice(0, colon))
  )
    return value;
  return "";
}

// ---- blocks ----

/** A list (its items in a row with the same marker): loose when blank lines are between its items or blocks. */
type List = { marker: string; loose: boolean };
type Container =
  | { kind: "quote" }
  /** `text`: the last thing in it the page shows is a paragraph or an HTML block (`Item`'s `joins`). */
  | { kind: "item"; indent: number; list: List; empty: boolean; text?: boolean }
  | { kind: "note"; label: string; items: Item[] };
/**
 * #362 review round 8: each line's own line end (`\n`, `\r` or `\r\n`; the last line's none). The blocks are read with
 * every line end as one (micromark's), but the renderer hands a math's text to KaTeX with its line ends as written —
 * and KaTeX ends a `%` comment at `\n` only. A paragraph and a math block keep theirs (`ends`) for their math.
 */
type Leaf =
  /**
   * `task`: its text may begin with a GFM task's check (`Item`). `noHead`: its first line heads no table — it is the lazy
   * line right after a table, which micromark's GFM table tries as that table's next row only, and refuses as lazy.
   */
  | {
      kind: "paragraph";
      lines: string[];
      indents: number[];
      ends: string[];
      task: boolean;
      noHead: boolean;
    }
  | { kind: "table"; cells: number }
  | { kind: "fence"; open: Fence; lang: string; lines: string[] }
  | { kind: "math"; open: Fence; lines: string[]; ends: string[] }
  /** `html`: its kind (1–7, `htmlStart`) — kinds 1–5 end on a line (`htmlEnds`), 6 and 7 at a blank line. */
  | { kind: "html"; html: number; lines: string[] }
  | { kind: "code"; lines: string[] };

/**
 * What the page shows of one block: inline content, a text as it is, or a visual block's markup. `drop` (#362 review
 * round 12): its first line ending is not on the page — micromark's `slurpOneLineEnding`, which a footnote's end sets
 * to take the line ending after it, left for the next block when that one is not written (`Drop`). `passes`: where line
 * endings are slurped, the one after the block does not take it. `within`: the list of the item a paragraph or an HTML
 * block is directly in; `joins`: nothing the page shows is between it and the paragraph or HTML block before it there
 * (round 13: in a tight list's item neither is an element — one text on the page, `readMarkdown`). `cut`: read for its footnotes' calls only.
 */
type Item = { passes?: Slurp; within?: List; joins?: boolean; cut?: boolean } &
  /**
   * `ends`: where `text` has a `\n` that was another line end, that line end (`Leaf`). `task`: it is the paragraph a list
   * item begins with — a check at its start (`[x]`) is GFM's, no reference (#362 review round 13).
   */
  (
    | {
        kind: "inline";
        text: string;
        ends?: ReadonlyMap<number, string>;
        drop?: boolean;
        task?: boolean;
        cell?: boolean;
      }
    | { kind: "text"; text: string }
    /** `ends`: a math block's line ends as written (`Leaf`). */
    | { kind: "lines"; lines: string[]; slurp: Slurp; math?: boolean; ends?: string[]; drop?: boolean }
    | { kind: "html"; html: string }
  );
/**
 * Whether the next line ending written is dropped (micromark's `slurpOneLineEnding`), as the blocks and the footnotes'
 * ends between them (steps) change it in the document's order. #362 review round 13: worked out after the blocks are read
 * (`readMarkdown`) — a list is loose or not only when it has ended, and which line ending of an inline content is written
 * only when that content is read.
 */
type Drop = { on: boolean };
type Step = Item | ((drop: Drop) => void);
/**
 * Whether the renderer drops the line endings of a code, HTML or math block (micromark's `slurpAllLineEndings`, still
 * set from what came before it: definitions with no paragraph, a paragraph of a tight list's item) — a list's known
 * only when it ends: then from its looseness.
 */
type Slurp = boolean | List;
const slurps = (x: Slurp) => (typeof x === "boolean" ? x : !x.loose);

/** A table row's cells as GFM splits them: at a `|` not escaped (in code too), the outer pipes optional, trimmed. */
function cellsOf(row: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < row.length; i++) {
    const c = row[i]!;
    if (c === "\\" && (row[i + 1] === "|" || row[i + 1] === "\\")) {
      cur += c + row[i + 1];
      i++;
    } else if (c === "|") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  // Round 11: Markdown spaces only around a row and its cells (U+3000 before a pipe is a cell's).
  if (trimSpaceStart(row).startsWith("|")) out.shift();
  let e = row.length;
  while (e > 0 && markdownSpace(row.charCodeAt(e - 1))) e--;
  if (out.length > 1 && row[e - 1] === "|" && row[e - 2] !== "\\" && !trimSpace(out.at(-1)!)) out.pop();
  return out.map(trimSpace);
}

/**
 * A table's header row as micromark counts it (its `size`), or -1 when it cannot head a table. #362 review round 12:
 * from after the line's indent (micromark's `linePrefix`, before the table is tried) — an indent is no first cell.
 */
function headSize(line: string): number {
  let size = 0;
  let sizeB = 0;
  let seen = false;
  let i = 0;
  while (markdownSpace(line.charCodeAt(i))) i++;
  if (line[i] !== "|") {
    seen = true;
    sizeB = 1;
  }
  while (i < line.length) {
    const c = line[i]!;
    if (markdownSpace(line.charCodeAt(i))) {
      i++;
      continue;
    }
    sizeB++;
    if (seen) {
      seen = false;
      size++;
    }
    if (c === "|") {
      seen = true;
      i++;
      continue;
    }
    while (i < line.length && line[i] !== "|" && !markdownSpace(line.charCodeAt(i)))
      i += line[i] === "\\" && (line[i + 1] === "\\" || line[i + 1] === "|") ? 2 : 1;
  }
  return sizeB > 1 ? size : -1;
}

/** A delimiter row (micromark): its cell count when it is one for a header of `size` cells, else -1. */
function delimiterCells(line: string, size: number): number {
  let i = spacesAt(line, 0, 4);
  if (i > 3) return -1;
  let seen = false;
  let cells = 0;
  for (;;) {
    if (line[i] === "|") {
      seen = true;
      i++;
      while (markdownSpace(line.charCodeAt(i))) i++;
      if (i >= line.length) break;
    }
    if (line[i] !== ":" && line[i] !== "-") return -1;
    cells++;
    if (line[i] === ":") {
      seen = true;
      i++;
    }
    if (line[i] !== "-") return -1;
    while (line[i] === "-") i++;
    if (line[i] === ":") {
      seen = true;
      i++;
    }
    while (markdownSpace(line.charCodeAt(i))) i++;
    if (i >= line.length) break;
    if (line[i] !== "|") return -1;
  }
  return seen && cells === size ? cells : -1;
}

const ATX = /^[ \t\0]{0,3}#{1,6}(?:[ \t]|$)/;
/** An ATX heading's text (#362 review round 10): its closing `#`s found from the line's end — once, not at each space. */
function atxText(line: string): string {
  const open = /^[ \t\0]{0,3}#{1,6}/.exec(line)![0].length;
  let end = line.length;
  while (end > open && markdownSpace(line.charCodeAt(end - 1))) end--;
  let h = end;
  while (h > open && line[h - 1] === "#") h--;
  // A closing sequence: right after the opening one, or after a space or tab.
  if (h < end && (h === open || markdownSpace(line.charCodeAt(h - 1)))) end = h;
  return trimSpace(line.slice(open, end));
}
const BREAK_MARKS = "-*_";
/**
 * #362 review round 10: what each suffix of one line is, worked out once for the line — a line is read for each of its
 * containers and each list mark on it, and none of them reads the rest of the line again.
 * - `blankFrom(p)`: only Markdown spaces from `p`;
 * - `breakFrom(p)`: a thematic break from `p` (` {0,3}` then three or more of one of `-*_`, spaces between) — from
 *   where the line has only that mark and spaces, and where its last three of them begin (one pass, when first asked).
 */
class LineFacts {
  readonly last: number;
  private only?: Int32Array;
  private third?: Int32Array;
  constructor(readonly line: string) {
    let k = line.length - 1;
    while (k >= 0 && markdownSpace(line.charCodeAt(k))) k--;
    this.last = k;
  }
  blankFrom(p: number): boolean {
    return p > this.last;
  }
  breakFrom(p: number): boolean {
    const q = p + spacesAt(this.line, p, 4);
    const m = BREAK_MARKS.indexOf(this.line[q] ?? "x");
    if (q - p > 3 || m < 0) return false;
    if (!this.only || !this.third) {
      // Per mark: the last place holding something else (a break starts after it), and where its third from the end is.
      const only = (this.only = new Int32Array(3).fill(-1));
      const third = (this.third = new Int32Array(3).fill(-1));
      const seen = [0, 0, 0];
      for (let j = this.line.length - 1; j >= 0; j--) {
        const c = this.line[j]!;
        if (markdownSpace(this.line.charCodeAt(j))) continue;
        for (let k = 0; k < 3; k++) {
          if (c !== BREAK_MARKS[k]) {
            if (only[k] === -1) only[k] = j + 1;
          } else if (only[k] === -1 && ++seen[k]! === 3) third[k] = j;
        }
      }
      for (let k = 0; k < 3; k++) if (only[k] === -1) only[k] = 0;
    }
    return q >= this.only[m]! && q <= this.third[m]!;
  }
}
const SETEXT = /^[ \t\0]{0,3}(?:=+|-+)[ \t\0]*$/;
/**
 * An opening fence: up to 3 spaces, `least` or more of one of `marks`, the rest of the line (its info). #362 review
 * round 11: read once from the left — a pattern's `(.*)$` failed at U+2028 (no `.` for it) and gave the run back one
 * mark at a time, each time reading the rest again; micromark's info holds any character but its line end.
 */
type Fence = { indent: number; mark: string; size: number; rest: string };
function openingFence(line: string, marks: string, least: number): Fence | null {
  const indent = spacesAt(line, 0, 4);
  const mark = line[indent];
  if (indent > 3 || mark === undefined || !marks.includes(mark)) return null;
  let k = indent;
  while (line[k] === mark) k++;
  return k - indent < least ? null : { indent, mark, size: k - indent, rest: line.slice(k) };
}
/** A line that opens fenced code (a backtick fence's info has no backtick), and its fence. */
const fenceOf = (line: string) => {
  const f = openingFence(line, "`~", 3);
  return f && !(f.mark === "`" && f.rest.includes("`")) ? f : null;
};
/** A line that opens a math block (its meta has no `$`), and its fence. */
const mathOf = (line: string) => {
  const m = openingFence(line, "$", 2);
  return m && !m.rest.includes("$") ? m : null;
};
/** Whether `line` closes the fence `f`: up to 3 spaces, as many of its marks or more, then Markdown spaces only. */
function closesFence(line: string, f: Fence): boolean {
  const indent = spacesAt(line, 0, 4);
  if (indent > 3) return false;
  let k = indent;
  while (line[k] === f.mark) k++;
  if (k - indent < f.size) return false;
  while (k < line.length && markdownSpace(line.charCodeAt(k))) k++;
  return k === line.length;
}
const QUOTE = /^[ \t\0]{0,3}>/;
const LIST = /^([ \t\0]{0,3})([-+*]|\d{1,9}[.)])(?=[ \t]|$)/;
/**
 * A list item's start at `r` in a line (micromark's `list` start): its mark (`LIST`), not a thematic break; under
 * `interrupt` (micromark's `self.interrupt`, below) not empty, and ordered only as `1.` or `1)` (one digit: `01.` is
 * none). Its mark and whether what follows it is blank, or null.
 */
function listItemAt(
  line: string,
  r: number,
  facts: LineFacts,
  interrupt: boolean,
): { mark: RegExpExecArray; empty: boolean } | null {
  const mark = LIST.exec(line.slice(r, r + 14));
  if (!mark || facts.breakFrom(r)) return null;
  const empty = facts.blankFrom(r + mark[0].length);
  if (interrupt && (empty || (/^\d/.test(mark[2]!) && mark[2]!.slice(0, -1) !== "1"))) return null;
  return { mark, empty };
}
/**
 * Stage 2 — whether a container starts at `r` (micromark's `containerConstruct`: a block quote, a footnote definition,
 * a list item — `listItemAt` under `interrupt`).
 */
const containerStarts = (line: string, r: number, facts: LineFacts, interrupt: boolean) => {
  const rest = line.slice(r);
  return QUOTE.test(rest) || !!noteStart(rest) || !!listItemAt(line, r, facts, interrupt);
};
/** Content is anything but Markdown spaces and line ends (round 11: a line of U+00A0 is a paragraph's). */
const hasContent = (text: string) => /[^ \t\n\0]/.test(text);
type Paragraph = Extract<Leaf, { kind: "paragraph" }>;
/**
 * What starts on a line, or nothing: the line is text. `head`: a table's delimiter row under the paragraph's last line,
 * its cells — with `html`, that line alone is a complete tag.
 */
type FlowStart =
  | { kind: "blank" | "atx" | "setext" | "break" }
  | { kind: "fence" | "math"; fence: Fence }
  | { kind: "html"; html: number; at: number }
  | { kind: "table"; cells: number; html: boolean };
/**
 * Stage 3 — what starts on a line at `r` (`rest`: the line from there; micromark's flow constructs, in its order), one
 * judgment for every line (#362 review round 13: a lazy line had its own, and the two disagreed on what comes first):
 * - no `paragraph`: a blank line, a heading, a break, a fence of code or math, HTML of kinds 1–7;
 * - an open `paragraph` — micromark's content continuation (`effects.interrupt(flow)`): the same, but HTML of kind 7
 *   does not interrupt it, a setext underline ends it when it has something besides definitions, and a table does where
 *   the line is the delimiter row of its last line. micromark looks that far ahead at the table's head already: the
 *   paragraph ends before the head, and the head's line is read again as a line with no paragraph — a complete tag alone
 *   (kind 7) starts an HTML block there, before a table is tried;
 * - the paragraph on a `lazy` line: HTML of kind 7 interrupts it (round 12: `htmlFlow` refuses it only on a line that is
 *   not lazy); no setext underline and no delimiter row is read on one.
 */
function flowAt(
  rest: string,
  r: number,
  facts: LineFacts,
  paragraph: Paragraph | undefined,
  lazy: boolean,
): FlowStart | undefined {
  if (facts.blankFrom(r)) return { kind: "blank" };
  const fence = fenceOf(rest);
  if (fence) return { kind: "fence", fence };
  const math = mathOf(rest);
  if (math) return { kind: "math", fence: math };
  if (ATX.test(rest)) return { kind: "atx" };
  // Only when the paragraph has some besides its definitions (round 11's random documents: after definitions alone
  // `---` is a break, `===` the paragraph's text). At most twice for a paragraph: one with content closes here, `===`
  // gives one without content some.
  if (
    paragraph &&
    !lazy &&
    SETEXT.test(rest) &&
    hasContent(definitionsOf(paragraph.lines.join("\n"), new Map()))
  )
    return { kind: "setext" };
  if (facts.breakFrom(r)) return { kind: "break" };
  const html = htmlStart(rest);
  if (html.kind && (html.kind < 7 || !paragraph || lazy))
    return { kind: "html", html: html.kind, at: html.at };
  if (!paragraph || lazy) return undefined;
  const head = paragraph.lines.at(-1)!;
  const further = paragraph.lines.length > 1;
  if (!further && paragraph.noHead) return undefined;
  const size = further && paragraph.indents.at(-1)! >= 4 ? -1 : headSize(head);
  const cells = size > 0 ? delimiterCells(rest, size) : -1;
  return cells > 0 ? { kind: "table", cells, html: further && htmlStart(head).kind === 7 } : undefined;
}
/**
 * A footnote's label from `k` (after its `[^`) as micromark's GFM footnotes read one, a definition's and a call's alike:
 * up to its `]`, no `[`, no Markdown space or line end (#362 review round 11: U+00A0 and U+3000 are a label's own),
 * at most 999 code units, a backslash taking a bracket or a backslash after it. Where its `]` is, or -1.
 */
function footnoteLabelEnd(s: string, k: number): number {
  const from = k;
  for (;;) {
    const c = s.charCodeAt(k);
    if (k - from > 999 || c !== c || c === 91 || markdownLineEndingOrSpace(c)) return -1;
    if (c === 93) return k === from ? -1 : k;
    k += c === 92 && (s[k + 1] === "[" || s[k + 1] === "\\" || s[k + 1] === "]") ? 2 : 1;
  }
}
/** A footnote definition's start (GFM): `[^label]:` and the spaces after it — its label and its length. */
function noteStart(line: string): { label: string; length: number } | null {
  const indent = spacesAt(line, 0, 4);
  if (indent > 3 || line[indent] !== "[" || line[indent + 1] !== "^") return null;
  const end = footnoteLabelEnd(line, indent + 2);
  if (end < 0 || line[end + 1] !== ":") return null;
  let k = end + 2;
  while (k < line.length && markdownSpace(line.charCodeAt(k))) k++;
  return { label: normalize(line.slice(indent + 2, end)), length: k };
}
const HTML_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|" +
  "fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|" +
  "main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|" +
  "title|tr|track|ul";
const HTML_BLOCK_NAMES = new Set(HTML_TAGS.split("|"));
const HTML_RAW_NAMES = ["pre", "script", "style", "textarea"];
const ATTRIBUTE_NAME = /^[A-Za-z0-9_.:-]$/;
/**
 * Where `line` starts an HTML block, its kind (1–7) and where its opening ends (`at`) — micromark's `htmlFlow` read from
 * the left once (#362 review round 11: its own states, no pattern over the attributes — a value ends at a space or a
 * tab, not at U+00A0; an unquoted value ends at `/`; a closing tag has no attribute; a block tag's `/` needs its `>`).
 */
function htmlStart(line: string): { kind: number; at: number } {
  const none = { kind: 0, at: 0 };
  let k = spacesAt(line, 0, 4);
  if (k > 3 || line[k] !== "<") return none;
  k++;
  if (line[k] === "!") {
    if (line[k + 1] === "-") return line[k + 2] === "-" ? { kind: 2, at: k + 3 } : none;
    if (line.startsWith("[CDATA[", k + 1)) return { kind: 5, at: k + 8 };
    return isAsciiAlpha(line[k + 1]) ? { kind: 4, at: k + 2 } : none;
  }
  if (line[k] === "?") return { kind: 3, at: k + 1 };
  const closing = line[k] === "/";
  if (closing) k++;
  if (!isAsciiAlpha(line[k])) return none;
  const from = k;
  while (isAsciiAlnum(line[k]) || line[k] === "-") k++;
  const c = line.charCodeAt(k);
  if (!(c !== c || c === 47 || c === 62 || markdownLineEndingOrSpace(c))) return none;
  const name = line.slice(from, k).toLowerCase();
  if (c !== 47 && !closing && HTML_RAW_NAMES.includes(name)) return { kind: 1, at: k };
  if (HTML_BLOCK_NAMES.has(name)) return c === 47 && line[k + 1] !== ">" ? none : { kind: 6, at: k };
  return completeTag(line, k, closing) ? { kind: 7, at: line.length } : none;
}
/** A complete tag's rest from `k` (after its name), alone on its line (an HTML block of kind 7) — micromark's states. */
function completeTag(line: string, k: number, closing: boolean): boolean {
  const n = line.length;
  const spaces = () => {
    while (k < n && markdownSpace(line.charCodeAt(k))) k++;
  };
  /** At the tag's end: `>`, then Markdown spaces to the line's end. */
  const end = () => {
    if (line[k] !== ">") return false;
    k++;
    spaces();
    return k === n;
  };
  if (closing) {
    spaces();
    return end();
  }
  for (;;) {
    // Before an attribute's name: spaces, then `/` (the end), a name, or the end.
    spaces();
    const c = line[k];
    if (c === "/") {
      k++;
      return end();
    }
    if (!(c === ":" || c === "_" || isAsciiAlpha(c))) return end();
    k++;
    while (k < n && ATTRIBUTE_NAME.test(line[k]!)) k++;
    // After its name: spaces, then its value after `=` — none, and it is the next name's place again.
    spaces();
    while (line[k] === "=") {
      k++;
      spaces();
      const q = line[k];
      if (q === undefined || "<=>`".includes(q)) return false;
      if (q === '"' || q === "'") {
        const close = line.indexOf(q, k + 1);
        if (close < 0) return false;
        k = close + 1;
        const after = line[k];
        if (!(after === "/" || after === ">" || (after !== undefined && markdownSpace(after.charCodeAt(0)))))
          return false;
        break;
      }
      // Unquoted: to a quote, `/`, `<`, `=`, `>`, a backtick or a space — then as after a name (another `=` too).
      while (k < n && !`"'/<=>\``.includes(line[k]!) && !markdownSpace(line.charCodeAt(k))) k++;
      spaces();
    }
  }
}
/**
 * Whether an HTML block of kind 1–5 ends on `line` from `k` — micromark's continuation states, one pass (`decl`: right
 * after a comment's, an instruction's or a declaration's opening, where a `>` ends it at once — `<!-->`, `<?>`). Kind 1
 * ends at the end tag of any of the raw names.
 */
function htmlEnds(line: string, kind: number, k: number, decl: boolean): boolean {
  const GO = 0;
  const DASH = 1;
  const DECL = 2;
  const LT = 3;
  const END_TAG = 4;
  const BRACKET = 5;
  let state = decl ? DECL : GO;
  let name = "";
  while (k < line.length) {
    const c = line[k]!;
    // Each state either takes `c` or hands it to GO (`continue` without a step): each character read at most twice.
    if (state === DECL) {
      if (c === ">") return true;
      if (c === "-" && kind === 2) {
        k++;
        continue;
      }
    } else if (state === DASH && c === "-") {
      state = DECL;
      k++;
      continue;
    } else if (state === LT && c === "/") {
      state = END_TAG;
      name = "";
      k++;
      continue;
    } else if (state === END_TAG) {
      if (c === ">" && HTML_RAW_NAMES.includes(name.toLowerCase())) return true;
      if (isAsciiAlpha(c) && name.length < 8) {
        name += c;
        k++;
        continue;
      }
    } else if (state === BRACKET && c === "]") {
      state = DECL;
      k++;
      continue;
    }
    if (state !== GO) {
      state = GO;
      continue;
    }
    k++;
    if (c === "-" && kind === 2) state = DASH;
    else if (c === "<" && kind === 1) state = LT;
    else if (c === ">" && kind === 4) return true;
    else if (c === "?" && kind === 3) state = DECL;
    else if (c === "]" && kind === 5) state = BRACKET;
  }
  return false;
}
/**
 * Where a link label's `]` is, from `k` (after its `[`) — micromark's `factoryLabel`, one reading for a definition's
 * label and a full reference's `[label]` alike (#362 review round 12: the reference counted its line endings, the
 * definition its continuation lines without their spaces): no unescaped `[`, a backslash taking a bracket or a backslash
 * after it, at most 999 characters besides its line endings — a continuation line's spaces among them (they are the
 * content's own: stage 4) — and something besides spaces and line endings. Its `]`, or -1. Each character read once:
 * a scan stops at the next bracket, so the labels tried in one text are read in parts that do not overlap.
 */
function labelClose(s: string, k: number): number {
  let size = 0;
  let seen = false;
  for (;;) {
    const c = s.charCodeAt(k);
    if (size > 999 || c !== c || c === 91) return -1;
    if (c === 93) return seen ? k : -1;
    if (markdownLineEnding(c)) {
      k++;
      continue;
    }
    if (!markdownSpace(c)) seen = true;
    const escaped = c === 92 && (s[k + 1] === "[" || s[k + 1] === "\\" || s[k + 1] === "]");
    k += escaped ? 2 : 1;
    size += escaped ? 2 : 1;
  }
}
/**
 * A reference definition at `from` in a content's text (its lines joined with `\n`: stage 4), read as micromark reads one
 * — from the left, each character once (#362 review round 11: a pattern's `[ \t]*\n?[ \t]*` split one run of spaces in
 * every way before a destination that was not there; its `\S*` let ASCII controls in and kept U+00A0 out). The spaces
 * before it (micromark's `linePrefix`: after a definition, any number — the first line's were the flow's); a label
 * (`labelClose`); `:`; spaces and line ends; a destination — `<…>` within its line, or raw: no space or ASCII control,
 * its parentheses balanced at any depth (the inline link's limit of 32 is that link's own); a title after spaces or a
 * line end, else none; Markdown spaces, then the line's end. Its label, its destination as written and where it ends
 * (after that line end), or undefined.
 */
function definitionAt(t: string, from: number): { label: string; dest: string; end: number } | undefined {
  const n = t.length;
  let k = from;
  while (markdownSpace(t.charCodeAt(k))) k++;
  if (t[k] !== "[") return undefined;
  const open = k + 1;
  k = labelClose(t, open);
  if (k < 0 || t[k + 1] !== ":") return undefined;
  const label = t.slice(open, k);
  k += 2;
  while (k < n && markdownLineEndingOrSpace(t.charCodeAt(k))) k++;
  let dest: string;
  if (t[k] === "<") {
    const start = k + 1;
    for (k = start; ; k++) {
      const c = t.charCodeAt(k);
      if (c !== c || c === 60 || markdownLineEnding(c)) return undefined;
      if (c === 62) break;
      if (c === 92 && (t[k + 1] === "<" || t[k + 1] === ">" || t[k + 1] === "\\")) k++;
    }
    dest = t.slice(start, k);
    k++;
  } else {
    const start = k;
    let balance = 0;
    for (;;) {
      const c = t.charCodeAt(k);
      if (!balance && (c !== c || c === 41 || markdownLineEndingOrSpace(c))) break;
      if (c === 40) balance++;
      else if (c === 41) balance--;
      else if (c !== c || c === 32 || asciiControl(c)) return undefined;
      else if (c === 92 && (t[k + 1] === "(" || t[k + 1] === ")" || t[k + 1] === "\\")) k++;
      k++;
    }
    if (k === start) return undefined;
    dest = t.slice(start, k);
  }
  /** Markdown spaces from `j`, then the line's end (or the text's): where the definition ends, or -1. */
  const lineEnd = (j: number) => {
    while (j < n && markdownSpace(t.charCodeAt(j))) j++;
    return j >= n ? n : markdownLineEnding(t.charCodeAt(j)) ? j + 1 : -1;
  };
  // A title: after spaces or a line end — and only then the line's end. One that fails is none (the definition ends
  // after its destination, the title's line is the paragraph's): definitions after it are not read, so no title is
  // read twice.
  let j = k;
  while (j < n && markdownLineEndingOrSpace(t.charCodeAt(j))) j++;
  const close = j > k ? ({ '"': '"', "'": "'", "(": ")" } as Record<string, string>)[t[j]!] : undefined;
  if (close) {
    let m = j + 1;
    while (m < n && t[m] !== close) m += t[m] === "\\" && (t[m + 1] === close || t[m + 1] === "\\") ? 2 : 1;
    const end = m < n ? lineEnd(m + 1) : -1;
    if (end >= 0) return { label, dest, end };
  }
  const end = lineEnd(k);
  return end >= 0 ? { label, dest, end } : undefined;
}

/**
 * Stage 4 — a content's reference definitions taken into `defs` (the first of a label kept); what is left of it, the
 * paragraph: from after the spaces that begin its line (micromark's `linePrefix` after a definition).
 */
function definitionsOf(text: string, defs: Map<string, string>): string {
  let at = 0;
  for (let d = definitionAt(text, 0); d; d = definitionAt(text, at)) {
    const label = normalize(d.label);
    if (!defs.has(label)) defs.set(label, unescape(show(d.dest)));
    at = d.end;
  }
  while (markdownSpace(text.charCodeAt(at))) at++;
  return text.slice(at);
}

type Blocks = {
  /** The document's own blocks. */
  body: Item[];
  /** Each footnote's blocks (its first definition), by label. */
  notes: Map<string, Item[]>;
  /**
   * Every block in the document's order — the document's own and its footnotes' (each definition, where it is) — and,
   * once there is a footnote, what happens to a line ending to drop between them (`Drop`).
   */
  all: Step[];
  defs: Map<string, string>;
};

/**
 * Stage 1 — micromark's `preprocess` (#362 review round 12: the reader read the text as written, the renderer reads it
 * after this): a byte order mark at the text's start is dropped (only there), each U+0000 is U+FFFD, a tab is itself and
 * virtual spaces to the column it reaches (`VIRTUAL`; stops of four, counted in UTF-16 code units from the line's start,
 * each one a character of what micromark counts), and the lines are split at `\r\n`, `\r` and `\n`, each line's own
 * line ending kept apart (`Leaf`).
 */
const REPLACEMENT = String.fromCharCode(0xfffd);
function preprocess(md: string): { lines: string[]; ends: string[] } {
  const value = (md.charCodeAt(0) === 0xfeff ? md.slice(1) : md).replaceAll(VIRTUAL, REPLACEMENT);
  const split = value.split(/(\r\n|\r|\n)/);
  const ends = split.filter((_, k) => k % 2 === 1);
  ends.push("");
  const lines = split
    .filter((_, k) => k % 2 === 0)
    .map((line) => {
      if (!line.includes("\t")) return line;
      let out = "";
      for (const c of line) out += c === "\t" ? c + VIRTUAL.repeat(3 - (out.length % 4)) : c;
      return out;
    });
  return { lines, ends };
}

/** A Markdown text's blocks (stages 2 and 3), one pass over its lines. */
function blocksOf(md: string): Blocks {
  const { lines, ends } = preprocess(md);
  const body: Item[] = [];
  const notes = new Map<string, Item[]>();
  const all: Step[] = [];
  const defs = new Map<string, string>();
  const stack: Container[] = [];
  /** The indents of the items among the first k containers together: what a blank line's spaces are theirs of. */
  const indentBefore: number[] = [0];
  /**
   * #362 review round 10: where in `stack` its quotes, its items begun empty and its footnotes are (ascending) — what a
   * blank line goes on in and where a block belongs are looked up, not walked for each line or block.
   */
  const quotes: number[] = [];
  const empties: number[] = [];
  const noteAt: number[] = [];
  /** Round 12: where its quotes and items are, together (what ends a run of footnotes). */
  const notNotes: number[] = [];
  /** A table's row: the cells past its head's are not on the page, a footnote they call is (`Item`'s `cut`). */
  const cells = (row: string, count: number) => {
    for (const [k, text] of cellsOf(row).entries())
      emit({ kind: "inline", text, cell: true, ...(k < count ? {} : { cut: true }) });
  };
  /** What follows in the innermost container is an element on the page: no text goes on over it (`Item`'s `joins`). */
  const apart = () => {
    const c = stack.at(-1);
    if (c?.kind === "item") c.text = false;
  };
  /** A paragraph's or an HTML block's place in the item it is directly in (`Item`'s `within`, `joins`). */
  const placed = (): Pick<Item, "within" | "joins"> => {
    const c = stack[leafDepth - 1];
    if (c?.kind !== "item") return {};
    const joins = c.text === true;
    c.text = true;
    return { within: c.list, joins };
  };
  const push = (c: Container) => {
    // A footnote is not on the page where it is defined.
    if (c.kind !== "note") apart();
    const k = stack.length;
    stack.push(c);
    indentBefore[k + 1] = indentBefore[k]! + (c.kind === "item" ? c.indent : 0);
    if (c.kind === "note") noteAt.push(k);
    else {
      notNotes.push(k);
      if (c.kind === "quote") quotes.push(k);
      else if (c.empty) empties.push(k);
    }
  };
  /** The first of `at` (ascending) from `k` on, or `stack.length`. */
  const firstFrom = (at: number[], k: number) => {
    let lo = 0;
    let hi = at.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at[mid]! < k) lo = mid + 1;
      else hi = mid;
    }
    return lo < at.length ? at[lo]! : stack.length;
  };
  /** The last of `at` (ascending) below `k`, or -1. */
  const lastBelow = (at: number[], k: number) => {
    let lo = 0;
    let hi = at.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at[mid]! < k) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 ? at[lo - 1]! : -1;
  };
  let leaf: Leaf | undefined;
  let leafDepth = 0;
  let slurp: Slurp = false;
  /** The list each depth's last item was in, while that list may go on (a new item there with its marker). */
  const lastList: (List | undefined)[] = [];
  /** Blank lines since the last line with content. */
  let blank = false;
  /** Where the outermost of those blank lines is: the deepest quote it goes on in (its place in `stack`, or -1). */
  let blankIn = -1;
  /** A blank line: one that goes on in a quote is not between the blocks of the items around that quote (round 13). */
  const blankLine = (): void => {
    const quote = lastBelow(quotes, stack.length);
    blankIn = blank ? Math.min(blankIn, quote) : quote;
    blank = true;
  };
  /**
   * Whether those blank lines make the list of the item at `k` in `stack` loose, `open` containers having been open:
   * not when they are in a quote inside it, nor when they have the mark of a quote around it and a container in the item
   * ends after them (micromark ends that one before the lines, but not over such a mark — `subtokenize`).
   */
  const loosens = (k: number, open: number): boolean =>
    blank && k > blankIn && (blankIn < 0 || open <= k + 1);
  const target = (): Item[] =>
    noteAt.length ? (stack[noteAt.at(-1)!] as Extract<Container, { kind: "note" }>).items : body;
  /**
   * #362 review round 12: a line ending to drop (`Item`'s `drop`, micromark's `slurpOneLineEnding`) — set where a
   * footnote ends, and taken by the first line ending after it that the renderer writes at all (`slurp` lets none
   * through: those pass it on). The one right after the footnote takes it, unless line endings are slurped there (a
   * footnote ending in definitions alone) or its last block took that line ending (an unclosed fence, math block or HTML
   * block of kinds 1–5, when the next line starts a container). A block takes it with its first line ending, or with the
   * one after it (unless `passes`). Round 13: written down here, worked out when every list has ended (`Drop`).
   */
  let noted = false;
  const step = (f: (drop: Drop) => void) => {
    if (noted) all.push(f);
  };
  const take = (drop: Drop) => {
    drop.on = false;
  };
  /** A line ending written here, unless line endings are slurped (`by`), takes it. */
  const takeUnless = (by: Slurp) =>
    step((drop) => {
      if (!slurps(by)) drop.on = false;
    });
  const emit = (item: Item) => {
    target().push(item);
    all.push(item);
  };
  const open = (l: Leaf) => {
    leaf = l;
    leafDepth = stack.length;
  };
  const emitFence = (f: Extract<Leaf, { kind: "fence" }>, closed: boolean) => {
    // The line ending after its opening fence is taken by the fence's own `slurpOneLineEnding`.
    step(take);
    if (!isVisualLang(f.lang)) {
      emit({ kind: "lines", lines: f.lines, slurp });
      return;
    }
    if (closed) {
      const r = parseVisualBlock(f.lang, f.lines.join("\n"));
      if (r.ok) {
        emit({ kind: "html", html: visualBlockHtml(r.block) });
        return;
      }
      emit({ kind: "lines", lines: f.lines, slurp });
      emit({ kind: "text", text: visualFailText(f.lang, r.reason) });
      return;
    }
    emit({ kind: "lines", lines: f.lines, slurp });
    emit({ kind: "text", text: visualFailText(f.lang, UNCLOSED_REASON) });
  };
  const closeLeaf = (setext = false) => {
    const l = leaf;
    leaf = undefined;
    if (!l) return;
    if (l.kind === "paragraph") {
      const text = l.lines.join("\n");
      const rest = definitionsOf(text, defs);
      if (hasContent(rest)) {
        // Where a line end of `rest` was not `\n` (its definitions taken from the start).
        const from = text.length - rest.length;
        const other = new Map<number, string>();
        for (let k = 0, at = 0; k < l.lines.length - 1; k++) {
          at += l.lines[k]!.length;
          if (l.ends[k] !== "\n" && at >= from) other.set(at - from, l.ends[k]!);
          at++;
        }
        // After a paragraph: a tight list item's keeps dropping line endings (as its list turns out); else none.
        const top = stack[leafDepth - 1];
        slurp = !setext && top?.kind === "item" && leafDepth === stack.length ? top.list : false;
        emit({
          kind: "inline",
          text: rest,
          passes: slurp,
          ...(setext ? {} : placed()),
          ...(other.size ? { ends: other } : {}),
          ...(l.task && !setext ? { task: true } : {}),
        });
      } else slurp = !setext;
      return;
    }
    if (l.kind === "table") {
      slurp = false;
      return;
    }
    if (l.kind === "fence") return emitFence(l, false);
    const block = l.kind === "code" ? trimBlankEnd(l.lines) : l.lines;
    if (l.kind === "math") {
      // Its opening fence's own `slurpOneLineEnding` takes a line ending to drop, as a code fence's does.
      step(take);
      emit({ kind: "lines", lines: block, slurp, math: true, ends: l.ends });
    } else if (block.length)
      // Indented code's end leaves no line ending to drop (micromark's `onexitflowcode`), slurped there or not.
      emit({
        kind: "lines",
        lines: block,
        slurp,
        ...(l.kind === "html" ? { passes: slurp, ...placed() } : {}),
      });
  };
  /** Containers from `depth` on are closed: a quote's or an item's end lets line endings through again. */
  const closeTo = (depth: number, took = false) => {
    let note = false;
    for (let k = stack.length - 1; k >= depth; k--) {
      const c = stack[k]!;
      if (c.kind === "quote" || c.kind === "item") slurp = false;
      if (c.kind === "item") lastList[k] = c.list;
      if (c.kind === "note") {
        // A footnote defined again: its calls are read (`all`), it is never on the page.
        if (!notes.has(c.label)) notes.set(c.label, c.items);
        note = true;
      }
    }
    // A footnote's end sets a line ending to drop: the one right after it takes it, if there is one and line endings go
    // through there.
    const by = slurp;
    if (note)
      step((drop) => {
        drop.on = took || slurps(by);
      });
    stack.length = depth;
    for (const at of [quotes, empties, noteAt, notNotes]) while (at.length && at.at(-1)! >= depth) at.pop();
  };
  /** Whether the last line had nothing after its containers' marks (its line ending is a blank line's). */
  let lastBlank = false;
  /** The last line an item's mark ended: what is on the next one is the first content after that mark. */
  let bare = -2;
  /**
   * Whether an item begun empty ended with the blank lines before: micromark keeps it open until the next line, which
   * then does not go on in it — a lazy line, where indented code is one line (below).
   */
  let lapsed = false;
  /** How many containers were open then: that item (and what it is in) counts as open over the blank lines. */
  let lapsedOpen = 0;
  /** The list the blank lines after indented code make loose, unless the code goes on. */
  let codeKeeps: List | undefined;
  /** Such an item's end: when the next line is the list's next item no line ending is written there, as below. */
  let lapse: { list: List; goesOn: boolean } | undefined;
  for (let ln = 0; ln < lines.length; ln++) {
    const prevBlank = lastBlank;
    const line = lines[ln]!;
    const end = ends[ln]!;
    const facts = new LineFacts(line);
    // The open containers this line goes on in (micromark's `start`: each container's `continuation`, in order).
    const wereOpen = Math.max(stack.length, lapsedOpen);
    let p = 0;
    let matched = 0;
    /**
     * #362 review round 12: micromark's footnote continuation (`tokenizeIndent`) takes 4 spaces, or none when the last
     * thing read is a footnote's 4 — so a footnote right inside a footnote goes on with the one indent they share.
     */
    let noteIndent = false;
    while (matched < stack.length) {
      if (facts.blankFrom(p)) {
        // The rest blank: every container goes on up to the first quote or item begun empty (an item begins with at most
        // one blank line) — looked up (round 10: a blank line after deep containers walked them all).
        const to = Math.min(firstFrom(quotes, matched), firstFrom(empties, matched));
        // Its spaces: each item's own indent first (a footnote takes none of a blank line), the rest the block's.
        p = Math.min(line.length, p + indentBefore[to]! - indentBefore[matched]!);
        matched = to;
        break;
      }
      const c = stack[matched]!;
      if (c.kind === "quote") {
        const m = QUOTE.exec(line.slice(p));
        if (!m) break;
        p += m[0].length;
        if (markdownSpace(line.charCodeAt(p))) p++;
        noteIndent = false;
      } else if (c.kind === "item") {
        if (spacesAt(line, p, c.indent) < c.indent) break;
        p += c.indent;
        noteIndent = false;
        // Something on the line: the item is not empty any more, whatever it is (a quote's mark alone too) — the first
        // of `empties`, those before it went the same way.
        if (c.empty) {
          c.empty = false;
          empties.shift();
        }
      } else {
        const own = spacesAt(line, p, 4);
        if (own === 4) {
          p += 4;
          noteIndent = true;
        } else if (own === 0 && noteIndent) {
          // Every footnote from here to the next other container goes on so, with none of its own: in one step (a
          // short line does not walk a long chain of them).
          matched = firstFrom(notNotes, matched);
          continue;
        } else break;
      }
      matched++;
    }
    /** Where `rest` starts in `line` (`rest` is always the line from there). */
    let r = p;
    let rest = line.slice(r);
    lastBlank = facts.blankFrom(r);
    // A lazy line (micromark's `parser.lazy`): a paragraph's text going on without its containers' markers — unless
    // a container starts there (not under `interrupt`: micromark sets it only when every container went on) or something
    // interrupts the paragraph on a lazy line (`flowAt`). Its text whole (stage 4: a continuation line keeps its spaces).
    if (matched < stack.length && leaf?.kind === "paragraph" && !containerStarts(line, r, facts, false)) {
      const flow = flowAt(rest, r, facts, leaf, true);
      if (!flow) {
        leaf.indents.push(spacesAt(rest, 0, 4));
        leaf.lines.push(rest);
        leaf.ends.push(end);
        blank = false;
        continue;
      }
      // #362 review round 12: an HTML block of kind 7 that interrupts on a lazy line is the one construct whose
      // interruption is decided on the next line (micromark's `htmlFlow` waits there for a blank or lazy line), so the
      // containers are still open when it starts: it is theirs, and it ends where the next line does not go on in them.
      // On the text's last line (no line ending after it) it is decided at once, after the containers, as any other.
      if (flow.kind === "html" && flow.html === 7 && end !== "") {
        closeLeaf();
        open({ kind: "html", html: 7, lines: [show(rest)] });
        blank = false;
        continue;
      }
    }
    /** Whether the line did not go on in every open container (with no new one, micromark's `parser.lazy[line]`). */
    const unmatched = matched < stack.length;
    const lazy = unmatched || lapsed;
    let noHead = false;
    const starts = lazy && containerStarts(line, r, facts, false);
    // The list here whose item does not go on, and whether it goes on itself, with a new item.
    const next = stack[matched];
    const ending = next?.kind === "item" ? next.list : !next && lapsed ? lapse?.list : undefined;
    const mark = ending && starts ? LIST.exec(line.slice(r, r + 14)) : null;
    const sibling = !!mark && (/^\d/.test(mark[2]!) ? mark[2]!.slice(-1) : mark[2]!) === ending!.marker;
    const inQuote = (quotes[0] ?? matched) < matched;
    const inPrefixed = inQuote || (noteAt[0] ?? matched) < matched;
    // The mark of a quote going on is one the containers inside do not end before: the blank lines over it are the
    // innermost one's and make its list loose (indented code's, if it goes on). So is a footnote's indent, and then
    // another container starts (a line with none is read before they end).
    // Review round 14: a blank line in fewer quotes is a lazy one: micromark ends what it leaves after the line before,
    // so before its marks (`document.js`) — unless it is the text's last with nothing after them: no line is read there,
    // and the containers end after those marks, at the text's end.
    const marksInside = inQuote && (stack[matched]?.kind !== "quote" || (end === "" && r === line.length));
    if (blank && (facts.blankFrom(r) ? marksInside : starts && inPrefixed && !sibling)) {
      const top = stack.at(-1);
      const list =
        lapsed && lapse
          ? lapse.list
          : top?.kind === "item" && stack.length - 1 > blankIn
            ? top.list
            : undefined;
      if (lapsed && lapse && starts) lapse.goesOn = true;
      if (list && leaf?.kind === "code" && !starts) codeKeeps = list;
      else if (list) list.loose = true;
    }
    if (!facts.blankFrom(r)) {
      lapsed = false;
      lapsedOpen = 0;
    } else if (unmatched) {
      lapsed = stack[matched]!.kind === "item";
      lapsedOpen = lapsed ? stack.length : 0;
    }
    if (unmatched) {
      const l = leafDepth > matched ? leaf : undefined;
      const took = l?.kind === "fence" || l?.kind === "math" || (l?.kind === "html" && l.html <= 5);
      const afterTable = leaf?.kind === "table";
      if (leafDepth > matched || afterTable) closeLeaf();
      noHead = afterTable && !starts;
      // Or the list goes on with a new item (micromark's list container goes on): the line ending before it is a
      // blank line's when that line had nothing and no container in that item ends there (`subtokenize` makes the line
      // ending after a container's end a written one) — no line ending written, none taken.
      // When a container starts on the line (not a lazy one), the line ending after a footnote's last line is not
      // after the footnote's end (`Drop`): its last block took it, or a block quote or a footnote goes on around it
      // (micromark ends the containers after that one's prefix on the new line; an item's indent it passes over).
      // A new item of the list there closes the item after the line ending (the footnotes in it before, such a one
      // around the list or not): slurped there as the item's last block left it.
      const taken = starts && (took || (inPrefixed && !sibling));
      const unwrittenEnd = sibling && prevBlank && stack.length === matched + 1;
      if (sibling) closeTo(matched + 1, taken);
      const inItem = slurp;
      closeTo(matched, taken);
      // Otherwise that line ending comes after the containers' ends (a quote's or an item's lets line endings through
      // again) and takes a line ending to drop — unless they are slurped there.
      const by = slurp;
      const over = lapsed && next?.kind === "item" ? { list: next.list, goesOn: false } : undefined;
      if (over) lapse = over;
      if (!taken && !unwrittenEnd)
        step((drop) => {
          if (!over?.goesOn && !(sibling && slurps(inItem)) && !slurps(by)) drop.on = false;
        });
    }
    // Lists deeper than this line goes are over.
    if (lastList.length > matched + 1) lastList.length = matched + 1;
    if (facts.blankFrom(r) && leaf?.kind !== "fence" && leaf?.kind !== "math" && leaf?.kind !== "html") {
      // Its spaces after the code's four are the code's (round 13).
      if (leaf?.kind === "code") leaf.lines.push(show(rest.slice(4)));
      else closeLeaf();
      // …and with four the line goes on with the code, so it and the blank lines before are not between blocks.
      if (leaf?.kind === "code" && spacesAt(rest, 0, 4) >= 4) {
        blank = false;
        codeKeeps = undefined;
      } else blankLine();
      continue;
    }
    let nextItem = false;
    let started = false;
    // micromark's `self.interrupt` (`checkNewContainers`): every container went on (a leaf open now is in the deepest)
    // and the flow has a construct open that is not concrete — content (a paragraph, definitions) or indented code,
    // which waits for the next line to know whether it goes on (#362 review round 12: after code too, and after its
    // blank lines). The containers this line starts are read under it (`listItemAt`).
    const interrupting = leaf?.kind === "paragraph" || leaf?.kind === "code";
    // New containers where the line begins (not inside fenced code, math or an HTML block).
    if (leaf?.kind !== "fence" && leaf?.kind !== "math" && leaf?.kind !== "html") {
      for (;;) {
        const q = QUOTE.exec(rest);
        if (q) {
          closeLeaf();
          push({ kind: "quote" });
          if (lastList.length >= stack.length) lastList.length = stack.length - 1;
          started = true;
          r += q[0].length;
          if (markdownSpace(line.charCodeAt(r))) r++;
          rest = line.slice(r);
          lastBlank = facts.blankFrom(r);
          continue;
        }
        const n = noteStart(rest);
        if (n) {
          closeLeaf();
          // Its blocks are the footnote's if it is the first definition of its label to end (an inner one first).
          push({ kind: "note", label: n.label, items: [] });
          if (lastList.length >= stack.length) lastList.length = stack.length - 1;
          noted = true;
          started = true;
          r += n.length;
          rest = line.slice(r);
          lastBlank = facts.blankFrom(r);
          continue;
        }
        // Round 10: whether the rest is a break, and whether what follows the mark is blank, from the line's facts.
        const item = listItemAt(line, r, facts, interrupting);
        if (item) {
          const { mark: l, empty } = item;
          const after = r + l[0].length;
          const gap = spacesAt(line, after, 5);
          const width = l[0].length + (empty || gap >= 5 ? 1 : gap);
          closeLeaf();
          const marker = /^\d/.test(l[2]!) ? l[2]!.slice(-1) : l[2]!;
          const depth = stack.length;
          const prev = lastList[depth];
          // A new item of the list there: blank lines between items make it loose.
          const list = prev && prev.marker === marker ? prev : { marker, loose: false };
          if (list === prev && loosens(depth, wereOpen)) list.loose = true;
          lastList.length = depth;
          push({ kind: "item", indent: width, list, empty });
          nextItem ||= list === prev;
          if (lapse && lapse.list === list) lapse.goesOn = true;
          started = true;
          if (after === line.length) bare = ln;
          r = empty ? line.length : r + (gap >= 5 ? l[0].length + 1 : width);
          rest = line.slice(r);
          lastBlank = facts.blankFrom(r);
          continue;
        }
        break;
      }
    }
    // Something on the line that is no next item of the list there ends it (round 13): an item after is another list's.
    if (lastList.length > stack.length) lastList.length = stack.length;
    // Indented code going on: the blank lines before are the code's, not between blocks (round 13).
    const codeOn =
      leaf?.kind === "code" && !started && leafDepth === stack.length && spacesAt(rest, 0, 4) >= 4;
    if (codeKeeps && !codeOn) codeKeeps.loose = true;
    codeKeeps = undefined;
    if (!nextItem && !codeOn) {
      // Content going on after blank lines, a new list too: loose is the list of the item it is right in — the deepest
      // container it goes on in (blank lines in a block quote, a footnote or an inner item there are that one's).
      const deep = Math.min(matched, stack.length) - 1;
      const item = stack[deep];
      if (item?.kind === "item" && loosens(deep, wereOpen)) item.list.loose = true;
    }
    blank = false;
    const depth = stack.length;
    if (leaf && leaf.kind !== "fence" && leaf.kind !== "math" && leafDepth !== depth) closeLeaf();
    if (leaf?.kind === "fence") {
      const f = leaf;
      if (closesFence(rest, f.open)) {
        leaf = undefined;
        emitFence(f, true);
      } else f.lines.push(show(rest.slice(spacesAt(rest, 0, f.open.indent))));
      continue;
    }
    if (leaf?.kind === "math") {
      const m = leaf;
      if (closesFence(rest, m.open)) {
        leaf = undefined;
        step(take);
        emit({ kind: "lines", lines: m.lines, slurp, math: true, ends: m.ends });
      } else {
        m.lines.push(show(rest.slice(spacesAt(rest, 0, m.open.indent))));
        m.ends.push(end);
      }
      continue;
    }
    if (leaf?.kind === "html") {
      const h = leaf;
      if (h.html >= 6 && facts.blankFrom(r)) {
        closeLeaf();
        // Not the block's: a blank line of the item it is in, as any other (round 13: the list is loose).
        blankLine();
      } else {
        h.lines.push(show(rest));
        if (h.html <= 5 && htmlEnds(rest, h.html, 0, false)) closeLeaf();
      }
      continue;
    }
    if (facts.blankFrom(r)) {
      closeLeaf();
      continue;
    }
    if (spacesAt(rest, 0, 4) >= 4 && leaf?.kind !== "paragraph") {
      if (leaf?.kind !== "code") {
        closeLeaf();
        apart();
        open({ kind: "code", lines: [] });
      }
      (leaf as Extract<Leaf, { kind: "code" }>).lines.push(show(rest.slice(4)));
      // #362 review round 12: begun on a lazy line (it went on in not every container and started none), it ends with
      // that line — micromark's `furtherStart` looks first at the line it is on, and refuses a lazy one — so it is not
      // open for the next line's `interrupt` either.
      if (lazy && !started) closeLeaf();
      continue;
    }
    if (leaf?.kind === "code") closeLeaf();
    const flow = flowAt(rest, r, facts, leaf?.kind === "paragraph" ? leaf : undefined, false);
    if (flow?.kind === "table" && leaf?.kind === "paragraph") {
      const head = leaf.lines.pop()!;
      leaf.ends.pop();
      closeLeaf();
      if (flow.html) open({ kind: "html", html: 7, lines: [show(head), show(rest)] });
      else {
        apart();
        cells(head, flow.cells);
        open({ kind: "table", cells: flow.cells });
      }
      continue;
    }
    if (flow) {
      closeLeaf(flow.kind === "setext");
      if (flow.kind !== "html") apart();
      if (flow.kind === "fence") {
        // Its info: up to a Markdown space, then read (micromark's order: split, then its escapes and references).
        const info = unescape(trimSpace(flow.fence.rest).split(/[ \t]/)[0] ?? "");
        open({ kind: "fence", open: flow.fence, lang: info, lines: [] });
      } else if (flow.kind === "math") open({ kind: "math", open: flow.fence, lines: [], ends: [] });
      else if (flow.kind === "atx") emit({ kind: "inline", text: atxText(rest), passes: slurp });
      else if (flow.kind === "break") takeUnless(slurp);
      else if (flow.kind === "html") {
        const { html, at } = flow;
        open({ kind: "html", html, lines: [show(rest)] });
        // A block of kinds 1–5 may end on its first line (after its opening: `<!-->` and `<?>` end at once).
        if (html <= 5 && htmlEnds(rest, html, at, html >= 2 && html <= 4)) closeLeaf();
      }
      continue;
    }
    if (leaf?.kind === "table") {
      cells(rest, leaf.cells);
      continue;
    }
    const indent = spacesAt(rest, 0, 4);
    if (leaf?.kind === "paragraph") {
      leaf.indents.push(indent);
      leaf.lines.push(rest);
      leaf.ends.push(end);
      continue;
    }
    closeLeaf();
    // GFM's task (micromark's `_gfmTasklistFirstContentOfListItem`): the content right after an item's mark — on its
    // line, or on the next one when the mark ended its line (even where that line is not the item's any more: with no new
    // container micromark reads it in the same flow) — with no space of its own before it.
    const task = indent === 0 && (started ? stack.at(-1)!.kind === "item" : bare === ln - 1);
    // Stage 4's lines: the first after its indent (the flow's `linePrefix`), the lines after it whole (above).
    open({ kind: "paragraph", lines: [trimSpaceStart(rest)], indents: [indent], ends: [end], task, noHead });
  }
  if (codeKeeps) codeKeeps.loose = true;
  closeLeaf();
  closeTo(0);
  return { body, notes, all, defs };
}

/**
 * `s` from `from` to `to` with each `\n` that `ends` has put back as that line end (`Leaf`). `nextNl`: where the next
 * `\n` is from each position (`inlines`; the one at `skip` is left out) — only the span's own line ends are visited (#362 review round 9: a search
 * from the span on could read the rest of the text for every math), so linear in the span.
 */
function asWritten(
  s: string,
  from: number,
  to: number,
  ends: ReadonlyMap<number, string> | undefined,
  nextNl: Int32Array,
  skip: number,
): string {
  let out = "";
  let k = from;
  for (let nl = nextNl[k]!; nl < to; nl = nextNl[k]!) {
    out += s.slice(k, nl) + (nl === skip ? "" : (ends?.get(nl) ?? "\n"));
    k = nl + 1;
  }
  return out + s.slice(k, to);
}

const trimBlankEnd = (ls: string[]) => {
  let n = ls.length;
  while (n && isBlank(ls[n - 1]!)) n--;
  return ls.slice(0, n);
};

// ---- inlines ----

/** For each position of `s`: the first position from there where `pred` holds (`s.length` when none). One pass. */
function nextWhere(s: string, pred: (i: number) => boolean): Int32Array {
  const out = new Int32Array(s.length + 1);
  out[s.length] = s.length;
  for (let i = s.length - 1; i >= 0; i--) out[i] = pred(i) ? i : out[i + 1]!;
  return out;
}

/**
 * Runs of one character (backticks, dollars): for each place an opening run may start (its first character not
 * escaped), the next run of the same length — any run (inside code and math a backslash is a backslash). One pass.
 */
function closersOf(s: string, ch: string, esc: Uint8Array): Map<number, number> {
  const runs: [number, number][] = [];
  for (let i = 0; i < s.length;) {
    if (s[i] === ch) {
      let j = i;
      while (s[j] === ch) j++;
      runs.push([i, j - i]);
      i = j;
    } else i++;
  }
  const out = new Map<number, number>();
  const next = new Map<number, number>();
  for (let k = runs.length - 1; k >= 0; k--) {
    const [at, length] = runs[k]!;
    const from = esc[at] ? at + 1 : at;
    const len = length - (from - at);
    if (len > 0) {
      const other = next.get(len);
      if (other !== undefined) out.set(from, other);
    }
    next.set(length, at);
  }
  return out;
}

type Delim = {
  t: "delim";
  c: string;
  /** Characters left (not used by emphasis). */
  n: number;
  open: boolean;
  close: boolean;
  /** Used to close / to open an element (its boundary is before / after what is left). */
  closed?: boolean;
  opened?: boolean;
};
type Tok =
  /**
   * `sp`: the spaces and tabs that end the text, kept apart from `s` (#362 review round 10: a line end looks at them, not
   * at the whole text before it, and drops them without cutting that text). A break: whether a footnote's call, or a hard
   * break whose line ending is written (after its element: only a picture's description has it with no element).
   */
  | { t: "text"; s: string; opener?: boolean; sp?: string }
  | Delim
  | { t: "atom"; href?: string; s: string; math?: boolean }
  | { t: "break"; call?: boolean; nl?: boolean; tag?: string }
  | { t: "openLink"; href: string; image: boolean }
  | { t: "closeLink" };

/**
 * An open `[` or `![`. `made`: how many links were made before it was opened — a `[` opened before the last link is
 * inactive (no link inside a link), one opened after it is active (#362 review round 8: the bound, not a flag set again
 * on every opener at every link); a picture's `![` always is.
 */
type Opener = { tok: number; at: number; image: boolean; made: number; delims: number };

const TRAIL = "!\"')*,.:;?_~";

/**
 * One inline content as the renderer tokenizes it — from the left, each construct where micromark tries it first (a
 * bare address takes the characters after it, a `[` among them; none while a `[` is open), every look ahead made in
 * advance (where a destination, a title, a code span, a comment or a bare address ends) — its links made where their
 * `]` is, emphasis and strikethrough resolved by their own algorithms (linear), and handed out as the page's links and
 * text nodes. `notes`: the footnotes defined (a call to one is recorded in `called`). `drop`, `task`: `Item`'s. Whether a
 * line ending to drop was taken by one of its own (`took`). `before`: the text of the page it goes on from; `rest`: its
 * own last text, not handed out — what follows may go on from it (`Item`'s `joins`).
 */
function inlines(
  s: string,
  labels: Labels,
  notes: ReadonlySet<string>,
  called: Set<string>,
  out: PageSink,
  hrefs: Map<string, string>,
  sources: Map<string, string>,
  meter: MathMeter | undefined,
  lineEnds?: ReadonlyMap<number, string>,
  drop?: boolean,
  task?: boolean,
  before = "",
  breaks = false,
  cell = false,
): { took: boolean; rest: string } {
  const n = s.length;
  const defined = labels.in(s);
  const esc = new Uint8Array(n);
  for (let i = 1, run = 0; i <= n; i++) {
    run = s[i - 1] === "\\" ? run + 1 : 0;
    if (i < n && run % 2 === 1 && PUNCT_ASCII.test(s[i]!)) esc[i] = 1;
  }
  const nextGt = nextWhere(s, (i) => s[i] === ">");
  const nextNl = nextWhere(s, (i) => s[i] === "\n");
  /**
   * The line ending not on the page (`Item`'s `drop`; -1: none, `n`: none left here): in text, code, math or inline HTML
   * it is left out. The renderer drops the first it would write: one that is a code span's or a math's padding, or in a
   * task's check, is never written, and the next takes its place (#362 review round 13).
   */
  let dropped = drop ? nextNl[0]! : -1;
  const unwritten = (at: number) => {
    if (dropped === at) dropped = nextNl[at + 1]!;
  };
  /** The content of a code span or a math between `from` and `to`: its padding (`inlineMathSource`) taken off. */
  const unpadded = (from: number, to: number): [number, number] => {
    if (inlineMathSource(s.slice(from, to)).length === to - from) return [from, to];
    unwritten(from);
    unwritten(to - 1);
    return [from + 1, to - 1];
  };
  const nextLt = nextWhere(s, (i) => s[i] === "<");
  const nextSpace = nextWhere(s, (i) => s.charCodeAt(i) <= 32 || s.charCodeAt(i) === 127);
  const nextClose = nextWhere(s, (i) => s[i] === "]" && !esc[i]);
  const nextOpen = nextWhere(s, (i) => s[i] === "[" && !esc[i]);
  const nextDq = nextWhere(s, (i) => s[i] === '"' && !esc[i]);
  const nextSq = nextWhere(s, (i) => s[i] === "'" && !esc[i]);
  const nextRp = nextWhere(s, (i) => s[i] === ")" && !esc[i]);
  const nextComment = nextWhere(s, (i) => s.startsWith("-->", i));
  const nextPi = nextWhere(s, (i) => s.startsWith("?>", i));
  const nextCdata = nextWhere(s, (i) => s.startsWith("]]>", i));
  const nextNotAlpha = nextWhere(s, (i) => !isAsciiAlpha(s[i]));
  // White space a destination's or a title's sides may hold: where it ends from each place, and how many line ends
  // are before each place (round 10: skipped in one step).
  const nextNotSpace = nextWhere(s, (i) => !markdownLineEndingOrSpace(s.charCodeAt(i)));
  const lineEndsBefore = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) lineEndsBefore[i + 1] = lineEndsBefore[i]! + (s[i] === "\n" ? 1 : 0);
  // A raw destination from k ends at white space or a control, at the first `)` that takes the parentheses below their
  // level at k (`belowAt`); it fails where they go more than 32 above it (`up`, the next place one higher).
  const level = new Int32Array(n + 1);
  for (let i = 0; i < n; i++)
    level[i + 1] = level[i]! + (esc[i] ? 0 : s[i] === "(" ? 1 : s[i] === ")" ? -1 : 0);
  const belowAt = new Int32Array(n + 1).fill(n);
  const up = new Int32Array(n + 2).fill(n + 1);
  {
    const below: number[] = [];
    const above: number[] = [];
    for (let t = n; t >= 0; t--) {
      while (below.length && level[below.at(-1)!]! >= level[t]!) below.pop();
      if (below.length) belowAt[t] = below.at(-1)! - 1;
      below.push(t);
      while (above.length && level[above.at(-1)!]! <= level[t]!) above.pop();
      if (above.length) up[t] = above.at(-1)!;
      above.push(t);
    }
  }
  // GFM's trail of a bare address: from each place, whether its punctuation runs to the address's end (micromark's
  // `trail`: `! " ' ) * , . : ; ? _ ~`, `&name;`, a `]` before an end, `(` or `[`; ended by white space, `<`, the end).
  const ends = new Uint8Array(n + 1);
  ends[n] = 1;
  for (let k = n - 1; k >= 0; k--) {
    const c = s[k]!;
    if (c === "<" || isWhitespace(c)) ends[k] = 1;
    else if (TRAIL.includes(c)) ends[k] = ends[k + 1]!;
    else if (c === "&") {
      const m = nextNotAlpha[k + 1]!;
      ends[k] = m > k + 1 && s[m] === ";" ? ends[m + 1]! : 0;
    } else if (c === "]") {
      const d = s[k + 1];
      ends[k] = d === undefined || d === "(" || d === "[" || isWhitespace(d) ? 1 : ends[k + 1]!;
    } else ends[k] = 0;
  }
  const codeCloser = closersOf(s, "`", esc);
  const mathCloser = closersOf(s, "$", esc);

  const toks: Tok[] = [];
  /** A text as written. `read`: a character reference's, whose spaces are no line's end's (round 13). */
  const text = (written: string, read = false) => {
    if (!written) return;
    const t = show(written);
    const last = toks.at(-1);
    let k = t.length;
    while (!read && k > 0 && markdownSpace(t.charCodeAt(k - 1))) k--;
    // An opener's `[` stays a token of its own (it becomes the link's start). The spaces that end it are its `sp`.
    if (last?.t === "text" && !last.opener) {
      if (k === 0) last.sp = (last.sp ?? "") + t;
      else {
        last.s += (last.sp ?? "") + t.slice(0, k);
        last.sp = t.slice(k);
      }
    } else toks.push({ t: "text", s: t.slice(0, k), sp: t.slice(k) });
  };
  const openers: Opener[] = [];
  /** Links made so far (not pictures): an opener from before the last one is inactive (`Opener`). */
  let made = 0;
  /** The delimiter runs (indices into `toks`) not inside a link made so far. */
  const delims: number[] = [];
  /** Which of emphasis (`*`) and strikethrough (`~`) was used first: resolved first at the top (micromark). */
  let first: "*" | "~" | undefined;

  /** `(dest "title")` from `i` (its `(`): the destination as read and where it ends; undefined when it is none. */
  const resource = (i: number): { dest: string; end: number } | undefined => {
    let k = i + 1;
    const skip = () => {
      const to = nextNotSpace[k]!;
      if (lineEndsBefore[to]! - lineEndsBefore[k]! > 1) return false;
      k = to;
      return true;
    };
    if (!skip()) return undefined;
    let dest = "";
    if (s[k] === "<") {
      let gt = k + 1;
      for (;;) {
        gt = Math.min(nextGt[gt]!, nextLt[gt]!, nextNl[gt]!);
        if (gt >= n || s[gt] === "\n") return undefined;
        if (!esc[gt]) break;
        gt++;
      }
      if (s[gt] === "<") return undefined;
      dest = s.slice(k + 1, gt);
      k = gt + 1;
    } else if (s[k] !== ")") {
      const end = Math.min(nextSpace[k]!, belowAt[k]!);
      // Ended by white space or the end, its parentheses must be balanced; more than 32 open: none.
      if (end === k || (end === nextSpace[k] && level[end] !== level[k])) return undefined;
      let deep = k;
      for (let d = 0; d < 33 && deep <= n; d++) deep = up[deep]!;
      if (deep <= end) return undefined;
      dest = s.slice(k, end);
      k = end;
    }
    const before = k;
    if (!skip()) return undefined;
    if (k > before && (s[k] === '"' || s[k] === "'" || s[k] === "(")) {
      let close: number;
      if (s[k] === "(") close = nextRp[k + 1]!;
      else close = s[k] === '"' ? nextDq[k + 1]! : nextSq[k + 1]!;
      if (close >= n) return undefined;
      k = close + 1;
      if (!skip()) return undefined;
    }
    return s[k] === ")" ? { dest: unescape(show(dest)), end: k + 1 } : undefined;
  };

  /**
   * A domain from `j` (micromark: up to white space or punctuation but `-`; `.`/`_` not trailing; something but them;
   * no `_` in the last two segments). #362 round 11's sweep: a domain may be tried from each `_` of a long one (`www.`
   * after `_`), so it is read from tables made once, when first asked — where it ends from each place, the `.`s and
   * `_`s before each place, the `.` before each place.
   */
  let domain: { end: Int32Array; marks: Int32Array; unders: Int32Array; dot: Int32Array } | undefined;
  const domainAt = (j: number): number => {
    if (!domain) {
      const end = new Int32Array(n + 1);
      end[n] = n;
      for (let k = n - 1; k >= 0; k--) {
        const c = s[k]!;
        const stop = c === "." || c === "_" ? !!ends[k] : isWhitespace(c) || (c !== "-" && isPunctuation(c));
        end[k] = stop ? k : end[k + 1]!;
      }
      const marks = new Int32Array(n + 1);
      const unders = new Int32Array(n + 1);
      const dot = new Int32Array(n + 1);
      dot[0] = -1;
      for (let k = 0; k < n; k++) {
        marks[k + 1] = marks[k]! + (s[k] === "." || s[k] === "_" ? 1 : 0);
        unders[k + 1] = unders[k]! + (s[k] === "_" ? 1 : 0);
        dot[k + 1] = s[k] === "." ? k : dot[k]!;
      }
      domain = { end, marks, unders, dot };
    }
    const { end, marks, unders, dot } = domain;
    const t = end[j]!;
    if (t - j === marks[t]! - marks[j]!) return -1;
    // Its last segment (after its last `.`, or from `j`) and the one before (between its last two `.`s, or from `j`).
    const last = dot[t]!;
    if (last < j) return unders[t]! - unders[j]! > 0 ? -1 : t;
    const before = Math.max(dot[last]! + 1, j);
    return unders[t]! - unders[last + 1]! > 0 || unders[last]! - unders[before]! > 0 ? -1 : t;
  };
  /** A path from `j`: to white space or its trail (`)` its own only while unbalanced). */
  const pathAt = (j: number): number => {
    let k = j;
    let open = 0;
    let close = 0;
    for (;;) {
      const c = s[k];
      if (c === undefined || isWhitespace(c)) return k;
      if (c === "(") {
        open++;
        k++;
        continue;
      }
      if (c === ")" && close < open) {
        close++;
        k++;
        continue;
      }
      if (TRAIL.includes(c) || c === "&" || c === "<" || c === "]") {
        if (ends[k]) return k;
        if (c === ")") close++;
        k++;
        continue;
      }
      k++;
    }
  };
  /** An e-mail address from `j` (GFM): its end, or -1. */
  const emailAt = (j: number): number => {
    let k = j;
    while (k < n && /[A-Za-z0-9+\-._]/.test(s[k]!)) k++;
    if (s[k] !== "@" || k === j) return -1;
    k++;
    let dot = false;
    let data = false;
    for (;;) {
      const c = s[k];
      if (c === ".") {
        if (!isAsciiAlnum(s[k + 1])) break;
        dot = true;
        k++;
        continue;
      }
      if (c === "-" || c === "_" || isAsciiAlnum(c)) {
        data = true;
        k++;
        continue;
      }
      break;
    }
    return data && dot && isAsciiAlpha(s[k - 1]) ? k : -1;
  };
  /** A bare address (GFM autolink literal) from `i`: none while a `[` is open; an e-mail first, then http(s), www. */
  const literalAt = (i: number, prev: string | undefined): { end: number; href: string } | undefined => {
    if (openers.length) return undefined;
    const c = s[i]!;
    if (/[A-Za-z0-9+\-._]/.test(c) && !(prev === "/" || /[A-Za-z0-9+\-._]/.test(prev ?? ""))) {
      const e = emailAt(i);
      if (e > 0) return { end: e, href: `mailto:${s.slice(i, e)}` };
    }
    if ((c === "h" || c === "H") && !isAsciiAlpha(prev)) {
      const m = /^https?:\/\//i.exec(s.slice(i, i + 8));
      const first = m ? s[i + m[0].length] : undefined;
      if (
        m &&
        first !== undefined &&
        !isWhitespace(first) &&
        !isPunctuation(first) &&
        !asciiControl(first.charCodeAt(0))
      ) {
        const d = domainAt(i + m[0].length);
        if (d > 0) {
          const end = pathAt(d);
          return { end, href: s.slice(i, end) };
        }
      }
    }
    if (
      (c === "w" || c === "W") &&
      // micromark's `previousWww`: the start, `(*_[]~`, a Markdown space or line end (not other white space).
      (prev === undefined || "(*_[]~".includes(prev) || markdownLineEndingOrSpace(prev.charCodeAt(0))) &&
      /^www\./i.test(s.slice(i, i + 4)) &&
      i + 4 < n
    ) {
      const d = domainAt(i);
      if (d > 0) {
        const end = pathAt(d);
        return { end, href: `http://${s.slice(i, end)}` };
      }
    }
    return undefined;
  };

  /** Inline HTML from `at` (its `<`): its end, or -1 (CommonMark's forms; comments, instructions, CDATA closed). */
  const inlineHtml = (at: number): number => {
    if (s.startsWith("<!--", at)) {
      if (s.startsWith("<!-->", at)) return at + 5;
      if (s.startsWith("<!--->", at)) return at + 6;
      const end = nextComment[at + 4]!;
      return end < n ? end + 3 : -1;
    }
    if (s.startsWith("<![CDATA[", at)) {
      const end = nextCdata[at + 9]!;
      return end < n ? end + 3 : -1;
    }
    if (s[at + 1] === "?") {
      const end = nextPi[at + 2]!;
      return end < n ? end + 2 : -1;
    }
    if (s[at + 1] === "!") {
      if (!isAsciiAlpha(s[at + 2])) return -1;
      const end = nextGt[at + 2]!;
      return end < n ? end + 1 : -1;
    }
    let k = at + 1;
    const closing = s[k] === "/";
    if (closing) k++;
    if (!isAsciiAlpha(s[k])) return -1;
    while (isAsciiAlnum(s[k]) || s[k] === "-") k++;
    const ws = () => {
      const from = k;
      while (markdownLineEndingOrSpace(s.charCodeAt(k))) k++;
      return k - from;
    };
    if (closing) {
      ws();
      return s[k] === ">" ? k + 1 : -1;
    }
    for (;;) {
      const gap = ws();
      if (s[k] === "/" && s[k + 1] === ">") return k + 2;
      if (s[k] === ">") return k + 1;
      if (!gap || !(isAsciiAlpha(s[k]) || s[k] === "_" || s[k] === ":")) return -1;
      k++;
      while (s[k] !== undefined && /[A-Za-z0-9_.:-]/.test(s[k]!)) k++;
      const save = k;
      ws();
      if (s[k] !== "=") {
        k = save;
        continue;
      }
      k++;
      ws();
      const q = s[k];
      if (q === '"' || q === "'") {
        const close = s.indexOf(q, k + 1);
        if (close === -1) return -1;
        k = close + 1;
      } else {
        // micromark's unquoted value: its first character any but the end and `<=>` and a backtick, then up to `/`, `>`,
        // a space or a line end (round 11: U+00A0 is a value's) — a quote, `<`, `=` or a backtick on the way is no tag.
        if (q === undefined || "<=>`".includes(q)) return -1;
        for (k++; ; k++) {
          const c = s[k];
          if (c === undefined || `"'<=\``.includes(c)) return -1;
          if (c === "/" || c === ">" || markdownLineEndingOrSpace(c.charCodeAt(0))) break;
        }
      }
    }
  };

  /**
   * #362 review round 10: a picture's description where no picture was made (micromark's potential footnote call): a
   * call when it is `^` and a footnote's label (normalized as a label) with no bracket inside — its label, or none. A
   * picture is decided first (its destination or reference), the call only then.
   */
  const pictureCall = (from: number, to: number): string | undefined => {
    if (nextOpen[from]! < to || nextClose[from]! < to) return undefined;
    const label = normalize(s.slice(from, to));
    return label[0] === "^" && notes.has(label.slice(1)) ? label.slice(1) : undefined;
  };

  /** A footnote call `[^label]` from `at` (its `[`), when the label is a footnote's (`footnoteLabelEnd`). */
  const noteCallAt = (at: number): { label: string; end: number } | undefined => {
    if (s[at + 1] !== "^") return undefined;
    const k = footnoteLabelEnd(s, at + 2);
    if (k < 0) return undefined;
    const label = normalize(s.slice(at + 2, k));
    return notes.has(label) ? { label, end: k + 1 } : undefined;
  };

  /**
   * Inline HTML from `from` to `to` as the renderer writes it: after each line ending, up to three spaces are not the
   * page's (micromark's `htmlText`: a `linePrefix` under the four of indented code — round 13: not all of them).
   */
  const htmlWritten = (from: number, to: number): string => {
    let html = "";
    let k = from;
    for (let nl = nextNl[k]!; nl < to; nl = nextNl[k]!) {
      html += show(s.slice(k, nl)) + (nl === dropped ? "" : "\n");
      k = nl + 1 + spacesAt(s, nl + 1, 3);
    }
    return html + show(s.slice(k, to));
  };

  let i = 0;
  // A GFM task's check: `[`, one of a space, a tab, a line end, `x` and `X`, `]` — then a line end, or spaces and more.
  if (task && /^\[[ \t\nxX]\](?:\n|[ \t\0]+[^ \t\0])/.test(s)) {
    unwritten(1);
    toks.push({ t: "break" });
    i = 3;
  }
  while (i < n) {
    const c = s[i]!;
    const prev = i > 0 ? s[i - 1] : undefined;
    if (c === "\\") {
      if (s[i + 1] === "\n") {
        toks.push({ t: "break", nl: i + 1 !== dropped });
        i += 2;
        while (markdownSpace(s.charCodeAt(i))) i++;
        continue;
      }
      if (esc[i + 1]) {
        text(s[i + 1]!);
        i += 2;
        continue;
      }
      text("\\");
      i++;
      continue;
    }
    if (c === "\n") {
      // A hard break: two or more spaces before the line ending, no tab; otherwise the spaces go (the text's `sp`).
      const t = toks.at(-1);
      if (t?.t === "text" && (t.sp ?? "").length >= 2 && !t.sp!.includes("\t")) {
        t.sp = "";
        toks.push({ t: "break", nl: i !== dropped });
      } else {
        if (t?.t === "text") t.sp = "";
        if (i !== dropped) text("\n");
      }
      i++;
      while (markdownSpace(s.charCodeAt(i))) i++;
      continue;
    }
    if (c === "`" && !(prev === "`" && !esc[i - 1])) {
      let j = i;
      while (s[j] === "`") j++;
      const other = codeCloser.get(i);
      if (other === undefined) {
        text(s.slice(i, j));
        i = j;
        continue;
      }
      const [from, to] = unpadded(j, other);
      const written = asWritten(s, from, to, undefined, nextNl, dropped);
      // As the page writes it.
      const body = cell ? written.replace(/\\([\\|])/g, (two, c) => (c === "|" ? c : two)) : written;
      toks.push({ t: "atom", s: show(body).replace(/\n/g, " ") });
      i = other;
      while (s[i] === "`") i++;
      continue;
    }
    if (c === "$" && !(prev === "$" && !esc[i - 1])) {
      let j = i;
      while (s[j] === "$") j++;
      const other = mathCloser.get(i);
      if (other === undefined) {
        text(s.slice(i, j));
        i = j;
        continue;
      }
      // Its line ends as written (`Leaf`), without the dropped one.
      const [from, to] = unpadded(j, other);
      toks.push({ t: "atom", s: show(asWritten(s, from, to, lineEnds, nextNl, dropped)), math: true });
      i = other;
      while (s[i] === "$") i++;
      continue;
    }
    if (c === "&") {
      const m = /^&(?:#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6}|[A-Za-z][A-Za-z0-9]{0,31});/.exec(s.slice(i, i + 40));
      const decoded = m ? decodeMarkdownReferences(m[0]) : undefined;
      if (m && decoded !== m[0]) {
        text(decoded!, true);
        i += m[0].length;
        continue;
      }
      text("&");
      i++;
      continue;
    }
    if (c === "<") {
      const gt = nextGt[i + 1]!;
      const inner = gt < n && nextLt[i + 1]! > gt ? s.slice(i + 1, gt) : undefined;
      // An autolink (a URI or an e-mail address), else inline HTML (shown as written), else a "<".
      if (inner !== undefined && /^[A-Za-z][A-Za-z0-9+.-]{1,31}:/.test(inner) && !hasSpaceOrControl(inner)) {
        toks.push({ t: "atom", href: sanitizeUri(inner, PROTOCOL_HREF), s: inner });
        i = gt + 1;
        continue;
      }
      if (
        inner !== undefined &&
        /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/.test(
          inner,
        )
      ) {
        toks.push({ t: "atom", href: sanitizeUri(`mailto:${inner}`, PROTOCOL_HREF), s: inner });
        i = gt + 1;
        continue;
      }
      const end = inlineHtml(i);
      if (end > 0) {
        const tag = s.slice(i, end);
        if (breaks && isBreakTag(tag)) toks.push({ t: "break", tag });
        else text(htmlWritten(i, end));
        i = end;
        continue;
      }
      text("<");
      i++;
      continue;
    }
    // A picture's `![` — before a footnote call (round 10: `![^x](x)` is a picture; `pictureCall` where none is made).
    if (c === "!" && s[i + 1] === "[" && !esc[i + 1]) {
      openers.push({ tok: toks.length, at: i, image: true, made, delims: delims.length });
      toks.push({ t: "text", s: "![", opener: true });
      i += 2;
      continue;
    }
    if (c === "[") {
      const call = noteCallAt(i);
      if (call) {
        called.add(call.label);
        toks.push({ t: "break", call: true });
        i = call.end;
        continue;
      }
      openers.push({ tok: toks.length, at: i, image: false, made, delims: delims.length });
      toks.push({ t: "text", s: "[", opener: true });
      i++;
      continue;
    }
    if (c === "]") {
      const o = openers.pop();
      let link: { href: string; end: number } | undefined;
      if (o && (o.image || o.made === made)) {
        // The text as a label, of any length (round 7: as the renderer looks it up), in constant time (`Labels`).
        const own = defined(o.at + (o.image ? 2 : 1), i);
        if (s[i + 1] === "(") {
          const r = resource(i + 1);
          if (r) link = { href: r.dest, end: r.end };
          else if (own !== undefined) link = { href: own, end: i + 1 };
        } else if (s[i + 1] === "[") {
          // A full reference's label, read as a definition's is (`labelClose`, #362 review round 12).
          const close = labelClose(s, i + 2);
          const ref = close > 0 ? defined(i + 2, close) : undefined;
          if (ref !== undefined) link = { href: ref, end: close + 1 };
          else if (own !== undefined && s[i + 2] === "]") link = { href: own, end: i + 3 };
        } else if (own !== undefined) link = { href: own, end: i + 1 };
      }
      const call = o?.image && !link ? pictureCall(o.at + 2, i) : undefined;
      if (o && call !== undefined) {
        // `!`, then the call: what the description held is the call's label (no bracket in it), not on the page.
        called.add(call);
        toks[o.tok] = { t: "text", s: "!" };
        toks.length = o.tok + 1;
        delims.length = o.delims;
        toks.push({ t: "break", call: true });
        i++;
        continue;
      }
      if (!o || !link) {
        text("]");
        i++;
        continue;
      }
      // A reference's address is one string, written once per protocol however often it is used (linear).
      const cache = o.image ? sources : hrefs;
      let href = cache.get(link.href);
      if (href === undefined)
        cache.set(link.href, (href = sanitizeUri(link.href, o.image ? PROTOCOL_SOURCE : PROTOCOL_HREF)));
      // The opener becomes the link's start; the delimiters inside are resolved now (strikethrough, then emphasis).
      toks[o.tok] = { t: "openLink", href, image: o.image };
      resolveGroup(toks, delims.slice(o.delims), "~");
      delims.length = o.delims;
      toks.push({ t: "closeLink" });
      // No link inside a link: every `[` open now is inactive (a picture's is not) — in constant time (`Opener`).
      if (!o.image) made++;
      i = link.end;
      continue;
    }
    if (c === "_") {
      // An e-mail address may start at `_` (GFM), before emphasis.
      const lit = literalAt(i, prev);
      if (lit) {
        toks.push({ t: "atom", href: sanitizeUri(lit.href), s: s.slice(i, lit.end) });
        i = lit.end;
        continue;
      }
    }
    if (c === "*" || c === "_" || c === "~") {
      let j = i;
      while (s[j] === c) j++;
      const len = j - i;
      // Only two `~` are a delimiter, as the renderer reads them (`GFM_OPTIONS`, #438).
      if (c === "~" && len !== 2) {
        text(s.slice(i, j));
        i = j;
        continue;
      }
      const before = prev === undefined || isWhitespace(prev) ? 1 : isPunctuation(prev) ? 2 : 0;
      const after = j >= n || isWhitespace(s[j]) ? 1 : isPunctuation(s[j]) ? 2 : 0;
      const left = !after || (after === 2 && !!before);
      const right = !before || (before === 2 && !!after);
      // Beside a `~` emphasis opens or closes whatever is on its other side (micromark's `attentionMarkers`).
      const opens = left || (c !== "~" && s[j] === "~");
      const closes = right || (c !== "~" && prev === "~");
      const open = c === "_" ? opens && (!!before || !closes) : opens;
      const close = c === "_" ? closes && (!!after || !opens) : closes;
      first ??= c === "~" ? "~" : "*";
      delims.push(toks.length);
      toks.push({ t: "delim", c, n: len, open, close });
      i = j;
      continue;
    }
    if (/[A-Za-z0-9+\-.]/.test(c)) {
      const lit = literalAt(i, prev);
      if (lit) {
        toks.push({ t: "atom", href: sanitizeUri(lit.href), s: s.slice(i, lit.end) });
        i = lit.end;
        continue;
      }
      // Where no bare address can start: a letter or digit after a letter or digit — but an `h` after a digit.
      let j = i + 1;
      while (
        j < n &&
        isAsciiAlnum(s[j]) &&
        isAsciiAlnum(s[j - 1]) &&
        !(/[hH]/.test(s[j]!) && /[0-9]/.test(s[j - 1]!))
      )
        j++;
      text(s.slice(i, j));
      i = j;
      continue;
    }
    // Plain characters up to the next one that may start something.
    let j = i + 1;
    while (j < n && !/[\\\n`$&<![\]*_~A-Za-z0-9+\-.]/.test(s[j]!)) j++;
    text(s.slice(i, j));
    i = j;
  }
  resolveGroup(toks, delims, first ?? "*");
  // The spaces that end the content are not on the page.
  const end = toks.at(-1);
  if (end?.t === "text") end.sp = "";

  // The page: links and text nodes (a picture: a link whose text is its description's text — `markdownHtml`).
  // Links do not nest in Markdown, but a picture, a `<…>` address and a footnote's call are links too: on the page an
  // `a` inside an `a` ends the outer one there, with the `del`s open in it (HTML's parser; emphasis goes on) — their own
  // ends then end nothing: what follows is no link's text, and one text with what comes after the outer link.
  let link: string | undefined;
  let dels = 0;
  let linkDels = 0;
  let node = before;
  const flush = () => {
    if (node) out.text(node, link);
    node = "";
  };
  const inner = () => {
    if (link !== undefined) dels = linkDels;
    link = undefined;
  };
  let image = 0;
  let alt = "";
  let source = "";
  for (const t of toks) {
    if (image) {
      if (t.t === "openLink") image++;
      else if (t.t === "closeLink") {
        if (--image === 0) {
          const shown = `🖼 ${alt || "그림"}`;
          if (source) {
            inner();
            out.link(source);
            out.text(shown, source);
          } else out.text(shown, link);
        }
      } else if (t.t === "text") alt += t.s + (t.sp ?? "");
      else if (t.t === "atom")
        alt += t.math ? "" : t.s; // math is markup, and a description has none
      else if (t.t === "delim") alt += t.c.repeat(t.n);
      else if (t.t === "break" && t.tag)
        alt += t.tag; // `<br>` in a cell (#598): in a description it is text
      else if (t.t === "break" && t.nl) alt += "\n"; // a hard break: its element is not in a description, its line ending is
      continue;
    }
    switch (t.t) {
      case "text":
        node += t.s + (t.sp ?? "");
        break;
      case "delim":
        // A `del` the outer link's end took closes one before it, if any is open.
        if (t.closed && (t.c !== "~" || dels > 0)) {
          flush();
          if (t.c === "~") dels--;
        }
        node += t.c.repeat(t.n);
        if (t.opened) {
          flush();
          if (t.c === "~") dels++;
        }
        break;
      case "break":
        flush();
        if (t.call) inner();
        break;
      case "atom":
        flush();
        if (t.math) {
          // Math is drawn here, in the page's order (a link before it in the paragraph is counted first): its text
          // nodes as the renderer's KaTeX makes them, metered (a document no one sees is not drawn).
          for (const m of meter ? mathTexts(t.s, false, meter) : [t.s]) out.text(m, link);
          break;
        }
        if (t.href !== undefined) {
          inner();
          out.link(t.href);
          if (t.s) out.text(t.s, t.href);
        } else if (t.s) out.text(t.s, link);
        break;
      case "openLink":
        flush();
        if (t.image) {
          image = 1;
          alt = "";
          source = t.href;
        } else {
          out.link(t.href);
          link = t.href;
          linkDels = dels;
        }
        break;
      case "closeLink":
        if (link !== undefined) flush();
        link = undefined;
        break;
    }
  }
  if (link !== undefined) flush();
  return { took: !!drop && dropped < n, rest: node };
}

/**
 * The delimiters of one span resolved as micromark resolves them: one kind first (`first`), then the other inside each
 * element that made and outside them. Emphasis (`*`, `_`): CommonMark's algorithm with its bottoms (each closer looks
 * back to the nearest opener, the rule of three; linear). Strikethrough (`~~`): a closer with the nearest opener left
 * (linear). A run used to close or to open is a boundary of the page's elements; what is left of it is text.
 */
function resolveGroup(toks: Tok[], group: readonly number[], first: "*" | "~"): void {
  if (!group.length) return;
  const isFirst = (k: number) => ((toks[k] as Delim).c === "~") === (first === "~");
  const pairs =
    first === "~" ? strikethrough(toks, group.filter(isFirst)) : emphasis(toks, group.filter(isFirst));
  const others = group.filter((k) => !isFirst(k));
  if (!others.length) return;
  // Each of the other kind belongs to the innermost element it is in (or to none): resolved there, inside first.
  const byPair = new Map<number, number[]>();
  const top: number[] = [];
  const spans = [...pairs].sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  const open: [number, number][] = [];
  let p = 0;
  for (const k of others) {
    while (p < spans.length && spans[p]![0] < k) {
      while (open.length && open.at(-1)![1] < spans[p]![0]) open.pop();
      open.push(spans[p]!);
      p++;
    }
    while (open.length && open.at(-1)![1] < k) open.pop();
    const inner = open.at(-1);
    if (inner)
      (
        byPair.get(inner[0] * 1e7 + inner[1]) ??
        byPair.set(inner[0] * 1e7 + inner[1], []).get(inner[0] * 1e7 + inner[1])!
      ).push(k);
    else top.push(k);
  }
  for (const ks of byPair.values()) resolveGroup(toks, ks, first === "~" ? "*" : "~");
  resolveGroup(toks, top, first === "~" ? "*" : "~");
}

/** GFM strikethrough over `list` (all `~~` runs of one span): the pairs made (opener, closer). */
function strikethrough(toks: Tok[], list: readonly number[]): [number, number][] {
  const pairs: [number, number][] = [];
  const openers: number[] = [];
  for (const k of list) {
    const d = toks[k] as Delim;
    const o = d.close ? openers.pop() : undefined;
    if (o !== undefined) {
      (toks[o] as Delim).n = 0;
      (toks[o] as Delim).opened = true;
      d.n = 0;
      d.closed = true;
      pairs.push([o, k]);
    } else if (d.open) openers.push(k);
  }
  return pairs;
}

/**
 * CommonMark's emphasis over `list` (the `*` and `_` runs of one span): the pairs made (opener, closer). Its rule of
 * three looks at the marks the two runs have left (micromark's; CommonMark's text: at the runs as written — round 13).
 */
function emphasis(toks: Tok[], list: readonly number[]): [number, number][] {
  const pairs: [number, number][] = [];
  const m = list.length;
  // The delimiter stack as a linked list (by place in `list`).
  const prev = new Int32Array(m);
  const next = new Int32Array(m);
  for (let x = 0; x < m; x++) {
    prev[x] = x - 1;
    next[x] = x + 1;
  }
  const unlink = (y: number) => {
    if (prev[y]! >= 0) next[prev[y]!] = next[y]!;
    if (next[y]! < m) prev[next[y]!] = prev[y]!;
  };
  /** Up to where no run opens for a closer like this one (its mark, whether it opens too, its marks left by three). */
  const bottoms = new Map<string, number>();
  for (let x = 0; x < m; x++) {
    const d = toks[list[x]!] as Delim;
    if (!d.close) continue;
    for (;;) {
      const key = `${d.c}${d.open ? 1 : 0}${d.n % 3}`;
      const low = bottoms.get(key) ?? -1;
      let y = prev[x]!;
      while (y > low) {
        const o = toks[list[y]!] as Delim;
        if (o.c === d.c && o.open && !((o.close || d.open) && d.n % 3 !== 0 && (o.n + d.n) % 3 === 0)) break;
        y = prev[y]!;
      }
      if (y <= low) {
        bottoms.set(key, prev[x]!);
        if (!d.open) unlink(x);
        break;
      }
      const o = toks[list[y]!] as Delim;
      const use = o.n >= 2 && d.n >= 2 ? 2 : 1;
      o.n -= use;
      d.n -= use;
      o.opened = true;
      d.closed = true;
      pairs.push([list[y]!, list[x]!]);
      // The delimiters between are gone; a run used up goes too.
      next[y] = x;
      prev[x] = y;
      if (o.n === 0) unlink(y);
      // With fewer marks left it may open for a closer it did not open for: looked at again, it alone.
      else for (const [k, low] of bottoms) if (low >= y) bottoms.set(k, y - 1);
      if (d.n === 0) {
        unlink(x);
        break;
      }
    }
  }
  return pairs;
}

/**
 * A Markdown text's page (above), handed to `sink`. Linear: the math on the page is drawn with the renderer's KaTeX
 * under a meter (`math-texts.ts`, `limit` — a test may set another); past it the reading stops where it is, in the
 * page's order, and `capped` is true (what was handed out is the page before that point).
 *
 * The page's order is the renderer's (#362 review round 7): the document, then each footnote called — in the order of
 * its first call, a call counted where it is in the document (in a footnote's definition too, where that definition
 * is: micromark numbers the calls as it writes the document). So every block is read once without a page for its
 * calls, in the document's order; then the page is read.
 *
 * `cellBreaks` (#598): a table cell's `<br>` parts the text, as on the page. Without it the tag is in the text as it is
 * written, which is what `showsKnown` reads.
 */
export function readMarkdown(
  md: string,
  sink: PageSink,
  limit?: number,
  cellBreaks = false,
): { capped: boolean } {
  const { body, notes, all, defs } = blocksOf(md);
  const ids = new Set(notes.keys());
  const labels = new Labels(defs);
  const called = new Set<string>();
  const meter = new MathMeter(limit);
  const quiet: PageSink = { link: () => {}, text: () => {}, html: () => {} };
  const hrefs = new Map<string, string>();
  const sources = new Map<string, string>();
  /**
   * The page's text not handed out yet: a paragraph's or an HTML block's last one, directly in a list's item, which the
   * next one there may go on (`Item`'s `joins`; round 13). A tight list's paragraph is no element, nor is an HTML block
   * (its tags are text): what they show side by side is one text. The renderer writes a line ending before an HTML
   * block always, and after one unless it is slurped or dropped; none after such a paragraph.
   */
  let held = "";
  /** Whether what was read last may be gone on from, and whether `held` ends with a line ending after its block. */
  let goesOn = false;
  let ended = false;
  const hand = (to: PageSink) => {
    if (held) to.text(held, undefined);
    held = "";
  };
  /** A block's page. Whether its inline content took a line ending to drop (`inlines`). */
  const read = (item: Item, to: PageSink): boolean => {
    if (item.cut && to !== quiet) return false;
    const drawn = to === quiet ? undefined : meter;
    // Directly in an item: an HTML block, or a paragraph that is no element.
    const bare = !!item.within && (item.kind === "lines" || slurps(item.within));
    if (!(bare && item.joins && goesOn)) hand(to);
    goesOn = bare;
    if (item.kind === "inline") {
      const before = held;
      held = "";
      const { took, rest } = inlines(
        item.text,
        labels,
        ids,
        called,
        to,
        hrefs,
        sources,
        drawn,
        item.ends,
        item.drop,
        item.task,
        before,
        cellBreaks && item.cell,
        item.cell,
      );
      held = rest;
      ended = false;
      if (!bare) hand(to);
      return took;
    }
    if (item.kind === "text") to.text(item.text, undefined);
    else if (item.kind === "lines") {
      // Its first line ending dropped (`drop`), the others as written or `\n` — or none (`slurp`).
      const text = slurps(item.slurp)
        ? item.lines.join("")
        : item.lines
            .map((l, k) =>
              k === item.lines.length - 1 ? l : l + (item.drop && k === 0 ? "" : (item.ends?.[k] ?? "\n")),
            )
            .join("");
      if (bare) {
        // The line ending after it takes the one to drop when it has none of its own.
        const after = !slurps(item.passes ?? false) && !(item.drop && item.lines.length === 1);
        held += (held && !ended ? "\n" : "") + text + (after ? "\n" : "");
        ended = after;
      } else
        for (const t of item.math && drawn ? mathTexts(text, true, drawn) : [text]) to.text(t, undefined);
    } else to.html(item.html);
    return false;
  };
  if (notes.size) {
    // The calls in the document's order, and with them the line endings to drop (`Drop`): every list has ended now.
    const drop: Drop = { on: false };
    for (const x of all) {
      if (typeof x === "function") {
        x(drop);
        continue;
      }
      if (drop.on && (x.kind === "inline" || x.kind === "lines")) x.drop = true;
      const took = read(x, quiet);
      if (took || !slurps(x.passes ?? false)) drop.on = false;
    }
    held = "";
    goesOn = false;
  }
  try {
    for (const item of body) read(item, sink);
    for (const label of called) for (const item of notes.get(label)!) read(item, sink);
    hand(sink);
  } catch (e) {
    if (!(e instanceof MathCapped)) throw e;
    return { capped: true };
  }
  return { capped: false };
}
