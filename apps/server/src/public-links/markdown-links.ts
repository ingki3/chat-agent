import { decodeReferences } from "./references.js";

/**
 * The addresses of a Markdown version as its page has them (#362 C11, round 4): the server's renderer
 * (`markdownHtml`: micromark with GFM) read without running it — its own cost grows faster than its input on some texts
 * (nested brackets, unclosed comments, runs of emphasis). This reader follows its grammar where the grammar decides an
 * address — the blocks (block quotes and list items, fenced and indented code, headings, breaks, HTML blocks, GFM
 * tables, reference definitions, paragraphs) and the inlines (code spans, autolinks, raw HTML, links and pictures with
 * their destinations or references) — in time linear in the text, and hands out:
 * - `link(href)`: each link the page has — an inline link's or a picture's destination, a used reference's, an
 *   autolink's (the server's page makes a picture a link too);
 * - `text(t)`: text the page shows as it is written — code, raw HTML;
 * - `plain(t)`: the rest of the text, where a bare address is a link (GFM autolink literal) — a link's text that is
 *   its own address is the link, not handed out again.
 * An unused reference definition is not on the page.
 */
export type MarkdownSinks = {
  link: (href: string) => void;
  text: (t: string) => void;
  plain: (t: string) => void;
};

const PUNCT = /^[!-/:-@[-`{-~]$/;
const isBlank = (s: string) => /^[ \t]*$/.test(s);
const spacesAt = (s: string, from = 0) => {
  let i = from;
  while (s[i] === " ") i++;
  return i - from;
};

/** A destination or label as the renderer reads it: backslash escapes and character references. */
const unescape = (s: string) => decodeReferences(s.replace(/\\([!-/:-@[-`{-~])/g, "$1"), true);

/** A reference label as the renderer matches it: case folded, white space collapsed. */
const normalize = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase().toUpperCase();

// ---- blocks ----

type Container = { kind: "quote" } | { kind: "item"; indent: number };
type Leaf =
  | { kind: "paragraph"; lines: string[] }
  | { kind: "table"; cells: number }
  | { kind: "fence"; char: string; length: number; indent: number }
  | { kind: "html"; end: RegExp | undefined }
  | { kind: "code" };

/** A table row's cells (GFM): split at a `|` not escaped, the outer pipes optional; `\|` is a `|` of the cell. */
function cellsOf(row: string): string[] {
  const t = row.trim();
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === "\\" && t[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (c === "|") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  if (t.startsWith("|")) out.shift();
  if (t.endsWith("|") && !t.endsWith("\\|") && out.length) out.pop();
  return out;
}
const DELIMITER_CELL = /^[ \t]*:?-+:?[ \t]*$/;
/** A table's delimiter row: cells of `-` (with optional `:`), and a `|`. */
const isDelimiterRow = (line: string) =>
  line.includes("|") && cellsOf(line).length > 0 && cellsOf(line).every((c) => DELIMITER_CELL.test(c));

const ATX = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const QUOTE = /^ {0,3}>/;
const LIST = /^( {0,3})([-+*]|\d{1,9}[.)])(?=[ \t]|$)/;
const HTML_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|" +
  "fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|" +
  "main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|" +
  "title|tr|track|ul";
/** Where an HTML block of kinds 1–5 ends: the line holding its closing text (kinds 6 and 7: a blank line). */
function htmlBlockEnd(line: string): RegExp | undefined {
  const t = line.trimStart().toLowerCase();
  const raw = /^<(script|pre|style|textarea)(?:[ \t>]|$)/.exec(t);
  if (raw) return new RegExp(`</${raw[1]}>`, "i");
  if (t.startsWith("<!--")) return /-->/;
  if (t.startsWith("<?")) return /\?>/;
  if (t.startsWith("<![cdata[")) return /\]\]>/;
  if (/^<![a-z]/.test(t)) return />/;
  return undefined;
}

/** An HTML block's start that may interrupt a paragraph (kinds 1–6) — and kind 7, which may not. */
const HTML_START = new RegExp(
  `^ {0,3}(?:<(?:script|pre|style|textarea)(?:[ \\t>]|$)|<!--|<\\?|<![A-Za-z]|<!\\[CDATA\\[|</?(?:${HTML_TAGS})(?:[ \\t/>]|$))`,
  "i",
);
const HTML_START_7 =
  /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>[ \t]*$/;
/** A reference definition at the start of a paragraph's text (the destination may be on the next line). */
const DEFINITION =
  /^ {0,3}\[((?:[^\\[\]]|\\.){1,999})\]:[ \t]*\n?[ \t]*(?:<([^<>\n]*)>|([^\s<]\S*))(?:(?:[ \t]*\n[ \t]*|[ \t]+)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*(?:\n|$)/;

/** A paragraph's reference definitions taken into `defs` (the first of a label kept); what is left of it. */
function definitionsOf(text: string, defs: Map<string, string>): string {
  let rest = text;
  for (;;) {
    const m = DEFINITION.exec(rest);
    if (!m || !m[1]!.trim()) return rest;
    const label = normalize(m[1]!);
    if (!defs.has(label)) defs.set(label, unescape(m[2] ?? m[3]!));
    rest = rest.slice(m[0].length);
  }
}

type Segment = { inline: boolean; text: string };

/** A Markdown text's blocks (one pass over its lines): its inline contents and shown texts, its definitions. */
function blocksOf(md: string): { segments: Segment[]; defs: Map<string, string> } {
  const lines = md.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  const segments: Segment[] = [];
  const defs = new Map<string, string>();
  const stack: Container[] = [];
  let leaf: Leaf | undefined;
  let leafDepth = 0;
  const open = (l: Leaf) => {
    leaf = l;
    leafDepth = stack.length;
  };
  const closeLeaf = () => {
    if (leaf?.kind === "paragraph") {
      const rest = definitionsOf(leaf.lines.join("\n"), defs);
      if (rest.trim()) segments.push({ inline: true, text: rest });
    }
    leaf = undefined;
  };
  for (const line of lines) {
    // The open containers this line goes on in.
    let p = 0;
    let matched = 0;
    for (const c of stack) {
      if (c.kind === "quote") {
        const m = QUOTE.exec(line.slice(p));
        if (!m) break;
        p += m[0].length;
        if (line[p] === " ") p++;
      } else if (!isBlank(line.slice(p))) {
        if (spacesAt(line, p) < c.indent) break;
        p += c.indent;
      }
      matched++;
    }
    let rest = line.slice(p);
    // A lazy line: a paragraph's text going on without its containers' markers.
    if (
      matched < stack.length &&
      leaf?.kind === "paragraph" &&
      !isBlank(rest) &&
      ![QUOTE, LIST, ATX, BREAK, FENCE, HTML_START].some((re) => re.test(rest))
    ) {
      leaf.lines.push(rest);
      continue;
    }
    if (matched < stack.length) {
      stack.length = matched;
      if (leafDepth > matched || leaf?.kind === "table") closeLeaf();
    }
    // New containers where the line begins (not inside fenced code or an HTML block).
    if (leaf?.kind !== "fence" && leaf?.kind !== "html") {
      for (;;) {
        const q = QUOTE.exec(rest);
        if (q) {
          closeLeaf();
          stack.push({ kind: "quote" });
          rest = rest.slice(q[0].length);
          if (rest[0] === " ") rest = rest.slice(1);
          continue;
        }
        const l = LIST.exec(rest);
        if (l && !BREAK.test(rest)) {
          const after = rest.slice(l[0].length);
          // An empty item does not interrupt a paragraph.
          if (leaf?.kind === "paragraph" && leafDepth === stack.length && isBlank(after)) break;
          const gap = spacesAt(after);
          const width = l[0].length + (isBlank(after) || gap >= 5 ? 1 : gap);
          closeLeaf();
          stack.push({ kind: "item", indent: width });
          rest = isBlank(after) ? "" : rest.slice(gap >= 5 ? l[0].length + 1 : width);
          continue;
        }
        break;
      }
    }
    const depth = stack.length;
    if (leaf && leaf.kind !== "fence" && leafDepth !== depth) closeLeaf();
    if (leaf?.kind === "fence") {
      const f = leaf;
      if (new RegExp(`^ {0,3}${f.char === "`" ? "`" : "~"}{${f.length},}[ \\t]*$`).test(rest))
        leaf = undefined;
      else segments.push({ inline: false, text: rest.slice(Math.min(f.indent, spacesAt(rest))) });
      continue;
    }
    if (leaf?.kind === "html") {
      if (leaf.end ? false : isBlank(rest)) leaf = undefined;
      else {
        segments.push({ inline: false, text: rest });
        if (leaf.end?.test(rest)) leaf = undefined;
      }
      continue;
    }
    if (isBlank(rest)) {
      closeLeaf();
      continue;
    }
    if (spacesAt(rest) >= 4 && leaf?.kind !== "paragraph") {
      if (leaf?.kind !== "code") {
        closeLeaf();
        open({ kind: "code" });
      }
      segments.push({ inline: false, text: rest.slice(4) });
      continue;
    }
    const fence = FENCE.exec(rest);
    if (fence && !(fence[2]![0] === "`" && fence[3]!.includes("`"))) {
      closeLeaf();
      open({ kind: "fence", char: fence[2]![0]!, length: fence[2]!.length, indent: fence[1]!.length });
      continue;
    }
    if (ATX.test(rest)) {
      closeLeaf();
      segments.push({ inline: true, text: rest.replace(/^ {0,3}#{1,6}/, "").replace(/[ \t]+#+[ \t]*$/, "") });
      continue;
    }
    if (leaf?.kind === "paragraph" && SETEXT.test(rest)) {
      closeLeaf();
      continue;
    }
    if (BREAK.test(rest)) {
      closeLeaf();
      continue;
    }
    if (HTML_START.test(rest) || (leaf?.kind !== "paragraph" && HTML_START_7.test(rest))) {
      closeLeaf();
      const end = htmlBlockEnd(rest);
      segments.push({ inline: false, text: rest });
      // A block of kinds 1–5 may end on its first line.
      if (!end?.test(rest.replace(/^ *<!--/, "").replace(/^ *<\?/, ""))) open({ kind: "html", end });
      continue;
    }
    if (leaf?.kind === "table") {
      for (const c of cellsOf(rest).slice(0, leaf.cells)) segments.push({ inline: true, text: c });
      continue;
    }
    if (leaf?.kind === "paragraph") {
      const header = leaf.lines.at(-1)!;
      if (isDelimiterRow(rest) && cellsOf(header).length === cellsOf(rest).length) {
        leaf.lines.pop();
        const cells = cellsOf(rest).length;
        closeLeaf();
        for (const c of cellsOf(header)) segments.push({ inline: true, text: c });
        open({ kind: "table", cells });
        continue;
      }
      leaf.lines.push(rest);
      continue;
    }
    closeLeaf();
    open({ kind: "paragraph", lines: [rest] });
  }
  closeLeaf();
  return { segments, defs };
}

// ---- inlines ----

/** For each position of `s`: the first position from there where `pred` holds (`s.length` when none). One pass. */
function nextWhere(s: string, pred: (i: number) => boolean): Int32Array {
  const out = new Int32Array(s.length + 1);
  out[s.length] = s.length;
  for (let i = s.length - 1; i >= 0; i--) out[i] = pred(i) ? i : out[i + 1]!;
  return out;
}

/**
 * One inline content: its links, shown texts and plain text, in one pass — every look ahead it needs (where a
 * destination, a label, a title or a comment ends) made in advance, so that a failed attempt never reads again.
 */
function inlines(s: string, defs: ReadonlyMap<string, string>, out: MarkdownSinks): void {
  const n = s.length;
  const esc = new Uint8Array(n);
  for (let i = 1, run = 0; i <= n; i++) {
    run = s[i - 1] === "\\" ? run + 1 : 0;
    if (i < n && run % 2 === 1 && PUNCT.test(s[i]!)) esc[i] = 1;
  }
  const is = (c: string) => (i: number) => s[i] === c && !esc[i];
  const nextSpace = nextWhere(s, (i) => s[i] === " " || s[i] === "\n");
  const nextGt = nextWhere(s, (i) => s[i] === ">");
  const nextLt = nextWhere(s, (i) => s[i] === "<");
  const nextNl = nextWhere(s, (i) => s[i] === "\n");
  const nextClose = nextWhere(s, is("]"));
  const nextOpen = nextWhere(s, is("["));
  const nextDq = nextWhere(s, is('"'));
  const nextSq = nextWhere(s, is("'"));
  const nextRp = nextWhere(s, is(")"));
  const nextComment = nextWhere(s, (i) => s.startsWith("-->", i));
  // A raw destination from k ends at white space, or at the first `)` that takes the parentheses below their level at
  // k: the next smaller level (levels: unescaped "(" up, ")" down), found for every k in one pass with a stack.
  const level = new Int32Array(n + 1);
  for (let i = 0; i < n; i++)
    level[i + 1] = level[i]! + (esc[i] ? 0 : s[i] === "(" ? 1 : s[i] === ")" ? -1 : 0);
  const belowAt = new Int32Array(n + 1).fill(n);
  {
    const stack: number[] = [];
    for (let t = n; t >= 0; t--) {
      while (stack.length && level[stack.at(-1)!]! >= level[t]!) stack.pop();
      // The `)` just before position stack.top is where the level first drops below level[t].
      if (stack.length) belowAt[t] = stack.at(-1)! - 1;
      stack.push(t);
    }
  }
  // Code spans: each backtick run and the next run of the same length.
  const closer = new Map<number, number>();
  {
    const runs: [number, number][] = [];
    for (let i = 0; i < n;) {
      if (s[i] === "`" && !esc[i]) {
        let j = i;
        while (s[j] === "`") j++;
        runs.push([i, j - i]);
        i = j;
      } else i++;
    }
    const nextByLength = new Map<number, number>();
    for (let k = runs.length - 1; k >= 0; k--) {
      const [at, length] = runs[k]!;
      const other = nextByLength.get(length);
      if (other !== undefined) closer.set(at, other);
      nextByLength.set(length, at);
    }
  }
  /** `(dest "title")` from `i` (its `(`): the destination as read and where it ends; undefined when it is none. */
  const resource = (i: number): { href: string; end: number } | undefined => {
    let k = i + 1;
    const skip = () => {
      let lines = 0;
      while (s[k] === " " || s[k] === "\n") if (s[k++] === "\n" && ++lines > 1) return false;
      return true;
    };
    if (!skip()) return undefined;
    let href = "";
    if (s[k] === "<") {
      const gt = nextGt[k + 1]!;
      if (gt >= n || nextLt[k + 1]! < gt || nextNl[k + 1]! < gt || esc[gt]) return undefined;
      href = s.slice(k + 1, gt);
      k = gt + 1;
    } else if (s[k] !== ")") {
      const end = Math.min(nextSpace[k]!, belowAt[k]!);
      href = s.slice(k, end);
      k = end;
    }
    const before = k;
    if (!skip()) return undefined;
    if (k > before && (s[k] === '"' || s[k] === "'" || s[k] === "(")) {
      const close = s[k] === '"' ? nextDq[k + 1]! : s[k] === "'" ? nextSq[k + 1]! : nextRp[k + 1]!;
      if (close >= n) return undefined;
      k = close + 1;
      if (!skip()) return undefined;
    }
    return s[k] === ")" ? { href: unescape(href), end: k + 1 } : undefined;
  };
  type Opener = { at: number; from: number; image: boolean; active: boolean };
  const openers: Opener[] = [];
  let plainFrom = 0;
  const plain = (to: number) => {
    if (to > plainFrom) out.plain(s.slice(plainFrom, to));
    plainFrom = Math.max(plainFrom, to);
  };
  for (let i = 0; i < n;) {
    const c = s[i]!;
    if (esc[i]) {
      i++;
    } else if (c === "`") {
      let j = i;
      while (s[j] === "`") j++;
      const other = closer.get(i);
      if (other === undefined) i = j;
      else {
        plain(i);
        if (other > j) out.text(s.slice(j, other));
        i = other;
        while (s[i] === "`") i++;
        plainFrom = i;
      }
    } else if (c === "<") {
      // An autolink, else raw HTML (shown as written), else a "<".
      const gt = nextGt[i + 1]!;
      const inner = gt < n && nextLt[i + 1]! > gt ? s.slice(i + 1, gt) : undefined;
      if (inner !== undefined && /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/.test(inner)) {
        plain(i);
        out.link(inner);
        i = plainFrom = gt + 1;
      } else if (s.startsWith("<!--", i) && nextComment[i + 4]! < n) {
        const end = nextComment[i + 4]! + 3;
        plain(i);
        out.text(s.slice(i, end));
        i = plainFrom = end;
      } else if (inner !== undefined && /^\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?$/.test(inner)) {
        plain(i);
        out.text(s.slice(i, gt + 1));
        i = plainFrom = gt + 1;
      } else i++;
    } else if (c === "!" && s[i + 1] === "[" && !esc[i + 1]) {
      openers.push({ at: i, from: i + 2, image: true, active: true });
      i += 2;
    } else if (c === "[") {
      openers.push({ at: i, from: i + 1, image: false, active: true });
      i++;
    } else if (c === "]" && openers.length) {
      const o = openers.pop()!;
      let link: { href: string; end: number } | undefined;
      if (o.active) {
        link = s[i + 1] === "(" ? resource(i + 1) : undefined;
        if (!link) {
          // A full reference `[text][label]`, a collapsed `[text][]` or a shortcut `[text]`.
          const close = s[i + 1] === "[" ? nextClose[i + 2]! : n;
          const full = close < n && close - i - 2 <= 999 && nextOpen[i + 2]! >= close;
          const label = full && close > i + 2 ? s.slice(i + 2, close) : s.slice(o.from, i);
          const href = label.length <= 999 ? defs.get(normalize(label)) : undefined;
          if (href !== undefined) link = { href, end: full ? close + 1 : i + 1 };
        }
      }
      if (!link) {
        i++;
        continue;
      }
      // Its text: plain text (a bare address in it shown, not a link) — unless it is the link's own address.
      if (plainFrom <= o.at) plain(o.at);
      if (s.slice(o.from, i).trim() !== link.href.trim()) {
        const from = Math.max(plainFrom, o.from);
        if (i > from) out.text(s.slice(from, i));
      }
      out.link(link.href);
      // No link inside a link (a picture's text may hold one).
      if (!o.image) for (const other of openers) other.active = false;
      i = plainFrom = link.end;
    } else i++;
  }
  plain(n);
}

/** A Markdown text's addresses as its page has them (above), handed to `sinks`. Linear. */
export function readMarkdown(md: string, sinks: MarkdownSinks): void {
  const { segments, defs } = blocksOf(md);
  for (const seg of segments) {
    if (seg.inline) inlines(seg.text, defs, sinks);
    else sinks.text(seg.text);
  }
}
