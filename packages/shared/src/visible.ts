import type { Nodes } from "mdast";

/**
 * The text a reader sees, as the markdown parser makes it (#265 replan 2, review 11): what the citation check reads —
 * every unit's markers, a drawn chart or card's sentence before and line after — and what the screen turns into
 * citation chips: one rule for both. A *piece* is one text node of the parse (an inline code or math span, a raw HTML
 * run shown as text, an image's `🖼 alt` too) with its source span: no emphasis markers, no link address or reference
 * identifier, entities decoded. Blocks, list items and table rows begin a new line; table cells are apart. A citation
 * marker is a `[n]` written in a piece outside any link, image or definition — never in code.
 */

export type Piece = {
  /** Source span `[start, end)` (answer-text offsets). */
  start: number;
  end: number;
  /** What it shows. */
  value: string;
  /** Inside a link, an image or a reference: shown, but never a citation. */
  link: boolean;
  /** Code or math: shown as written, never a citation. */
  code: boolean;
  /** An address shown as the link's text (an autolink, `https://…`): its `.`, `?` end no sentence. */
  url?: true;
  /** Raw HTML shown as text: its entities are not decoded. */
  raw?: true;
  /** Not the source's own characters (a line between blocks, an image's `🖼`): all of it stands at `start`. */
  synthetic?: true;
  /**
   * The line (or cell) break between blocks, at the start of the block it comes before: what is shown of a range
   * never begins with one (#265 review 12 — a paragraph's own first line is its first text).
   */
  boundary?: true;
  /** A boundary between a table's rows: a table's first line is its header row, even an empty one (review 13). */
  row?: true;
};

const LINKISH = new Set(["link", "linkReference", "image", "imageReference"]);
/** What begins a new line on screen. */
const LINE = new Set(["paragraph", "heading", "listItem", "tableRow", "blockquote", "thematicBreak"]);

/**
 * `<br>`, `<br/>`, `<br />` (any case) and nothing else: the one HTML tag that is a line break in a table's cell, which
 * has no other way to write one (#598). One rule for the screen, the server's page and the reader of that page.
 */
export const isBreakTag = (html: string): boolean => /^<br(?: ?\/)?>$/i.test(html);

type FootnoteDef = Nodes & { type: "footnoteDefinition" };

/**
 * The footnote definitions the screen shows (#202 reviews 4–5, as mdast-util-to-hast does), each with its id, in the
 * order they are reached: the first definition of each id (nested ones too, in document order), and only those
 * reached from the body — directly, or from a footnote that is itself shown. One set for the units and the markers
 * (#265 review 12: an unreferenced or second definition's `[1]` is no chip, so no marker).
 */
export function shownFootnotes(tree: Nodes): Map<FootnoteDef, string> {
  const defs = new Map<string, FootnoteDef>();
  const index = (n: Nodes) => {
    if (n.type === "footnoteDefinition") {
      const id = n.identifier.toUpperCase();
      if (!defs.has(id)) defs.set(id, n);
    }
    if ("children" in n) for (const c of n.children) index(c as Nodes);
  };
  index(tree);
  // References of a node's own text (a definition inside it is its own: only its references when it is shown).
  const refsOf = (n: Nodes, into: string[]) => {
    if (n.type === "footnoteReference") into.push(n.identifier.toUpperCase());
    if ("children" in n)
      for (const c of n.children) if ((c as Nodes).type !== "footnoteDefinition") refsOf(c as Nodes, into);
  };
  const reached: string[] = [];
  refsOf(tree, reached);
  const shown = new Map<FootnoteDef, string>();
  for (let k = 0; k < reached.length; k++) {
    const id = reached[k]!;
    const def = defs.get(id);
    if (!def || shown.has(def)) continue;
    shown.set(def, id);
    for (const c of def.children) if (c.type !== "footnoteDefinition") refsOf(c as Nodes, reached);
  }
  return shown;
}

/**
 * The pieces of one parsed block whose source starts at `base` in the answer text. `unplaced` (#242 — what a reader
 * sees, for a 깊이 조사 card's summary): the nodes a parse leaves without a source position — the links GFM finds in
 * decoded text (`www&#46;example.org`) and the text around them — are pieces too, zero-width where the walk has got
 * to (no source of their own: never a citation). Off, as every citation rule reads text, they are not.
 */
export function blockPieces(tree: Nodes, base: number, opts: { unplaced?: boolean } = {}): Piece[] {
  const out: Piece[] = [];
  const footnotes = shownFootnotes(tree);
  const mark = (at: number, value: string, boundary: false | "block" | "row" = false) =>
    out.push({
      start: at,
      end: at,
      value,
      link: true,
      code: true,
      synthetic: true,
      ...(boundary ? { boundary: true as const } : {}),
      ...(boundary === "row" ? { row: true as const } : {}),
    });
  const rowIndex = new Map<Nodes, number>();
  const rowCells = new Map<Nodes, number>();
  // Where the walk has got to in the source (`unplaced`): the start of the node it is in, or the end of the last one.
  let reached = base;
  const walk = (n: Nodes, link: boolean, url: string | undefined) => {
    step(n, link, url);
    const e = n.position?.end.offset;
    if (e !== undefined) reached = Math.max(reached, base + e);
  };
  const step = (n: Nodes, link: boolean, url: string | undefined) => {
    if (n.type === "table") {
      n.children.forEach((r, k) => rowIndex.set(r, k));
      // A row's cells past the header's count are not drawn (as the renderer does): never shown (review 14).
      const cols = n.children[0]?.children.length ?? 0;
      for (const r of n.children) rowCells.set(r, cols);
    }
    let s = n.position?.start.offset;
    let e = n.position?.end.offset;
    if (s !== undefined && e !== undefined) reached = Math.max(reached, base + s);
    else if (opts.unplaced) s = e = reached - base;
    if (
      n.type === "definition" ||
      n.type === "footnoteDefinition" ||
      n.type === "code" ||
      n.type === "math"
    ) {
      // Not shown in place (a definition), or a block of its own (code, math — and drawn charts).
      // A footnote the screen shows (not one never referenced, nor an id's second definition).
      if (n.type === "footnoteDefinition" && footnotes.has(n))
        for (const c of n.children) walk(c as Nodes, link, url);
      return;
    }
    if (s === undefined || e === undefined) return;
    // A table's rows after its header always begin a line, even after an empty header (review 13); its header,
    // like any block, after what came before.
    const row = n.type === "tableRow" ? rowIndex.get(n) : undefined;
    if (row !== undefined && row > 0) mark(base + s, "\n", "row");
    else if (out.length && LINE.has(n.type)) mark(base + s, "\n", "block");
    if (n.type === "tableCell" && out.length && out.at(-1)!.value !== "\n") mark(base + s, " ", "block");
    if (n.type === "break") {
      // A hard line break shows a new line.
      out.push({ start: base + s, end: base + e, value: "\n", link, code: true });
      return;
    }
    if (n.type === "image" || n.type === "imageReference") {
      // As the app shows it: `🖼 alt` (or `🖼 그림`).
      mark(base + s, `🖼 ${n.alt || "그림"}`);
      return;
    }
    if (n.type === "text" || n.type === "html") {
      const piece: Piece = { start: base + s, end: base + e, value: n.value, link, code: false };
      if (n.type === "html") piece.raw = true;
      if (url !== undefined && n.value.length > 3 && url.endsWith(n.value)) piece.url = true;
      out.push(piece);
      return;
    }
    if (n.type === "inlineCode" || n.type === "inlineMath") {
      out.push({ start: base + s, end: base + e, value: n.value, link, code: true });
      return;
    }
    if ("children" in n) {
      const kids = n.type === "tableRow" ? n.children.slice(0, rowCells.get(n)) : n.children;
      for (const c of kids) walk(c as Nodes, link || LINKISH.has(n.type), n.type === "link" ? n.url : url);
    }
  };
  walk(tree, false, undefined);
  return out.sort((a, b) => a.start - b.start);
}

const ENTITY = /^&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/;
const ESCAPABLE = /[!-/:-@[-`{-~]/;

/**
 * Where each character of a text node's `value` stands in its `source` (the node's source span): `map[j]` is the
 * source index of `value[j]`, `map[value.length]` the end. A backslash escape (`\[`) stands at its backslash — so an
 * escaped bracket is never the source's own `[`; a character reference (`&#91;`, `&amp;`) at its `&`; what the
 * parser drops between lines (container prefixes `> `, indentation, a CR before LF, trailing spaces) is stepped over.
 * Where a reference may decode to one character or two, or stay as written (`&amp;amp;` shows `&amp;`), each way is
 * tried in turn (review 11). `raw` (HTML shown as text): references are as written. Null when no way walks the two
 * together (then no position is guessed).
 */
export function alignSource(source: string, value: string, raw = false): number[] | null {
  const map: number[] = [];
  // Choice points: where a reference could be read another way — [source index, value index, the next way to try].
  const stack: [number, number, number][] = [];
  let i = 0;
  let j = 0;
  let from = 0; // the way to try first at the reference at `i`
  let steps = 0;
  const back = (): boolean => {
    const top = stack.pop();
    if (!top) return false;
    [i, j, from] = top;
    return true;
  };
  while (j < value.length) {
    if (++steps > 20000) return null;
    const c = source[i];
    if (c === undefined) {
      if (back()) continue;
      return null;
    }
    if (c === "&" && !raw) {
      const ent = ENTITY.exec(source.slice(i, i + 40));
      if (ent) {
        const len = ent[0].length;
        // The ways a reference shows: decoded to one character, to two (an astral one or a few named ones), or as
        // written (a name the parser does not know).
        let numeric: string | undefined;
        if (ent[0][1] === "#") {
          const x = ent[0][2] === "x" || ent[0][2] === "X";
          const code = parseInt(ent[0].slice(x ? 3 : 2), x ? 16 : 10);
          numeric =
            code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
              ? String.fromCodePoint(code)
              : "\uFFFD";
        }
        const ways = numeric !== undefined ? [numeric.length] : [1, 2, 0];
        let took = false;
        for (let w = from; w < ways.length; w++) {
          const k = ways[w]!;
          if (k === 0) {
            if (!value.startsWith(ent[0], j)) continue;
          } else if (j + k > value.length) continue;
          else if (numeric !== undefined && value.slice(j, j + k) !== numeric) continue;
          if (w + 1 < ways.length) stack.push([i, j, w + 1]);
          if (k === 0) for (let q = 0; q < len; q++) map[j + q] = i + q;
          else for (let q = 0; q < k; q++) map[j + q] = i;
          j += k === 0 ? len : k;
          i += len;
          took = true;
          break;
        }
        from = 0;
        if (took) continue;
        if (back()) continue;
        return null;
      }
    }
    from = 0;
    if (c === "\\" && ESCAPABLE.test(source[i + 1] ?? "") && source[i + 1] === value[j]) {
      map[j++] = i;
      i += 2;
      continue;
    }
    if (c === value[j]) {
      map[j++] = i++;
      continue;
    }
    if (c === " " || c === "\t" || c === ">" || c === "\r") {
      i++;
      continue;
    }
    if (back()) continue;
    return null;
  }
  map[value.length] = i;
  return map;
}

/**
 * What may stand between markers drawn as one chip (#150 — the screen's `ADJACENT`, `segments.ts`): nothing, or
 * only spaces and tabs. A sentence's marker group is read with the same rule (`sentenceSpans`, #265 review 13).
 */
export const ADJACENT_MARKERS = /^[ \t]*$/;
/** A group of markers drawn as one chip, at the start of a string: `[1]`, `[1] [2]`, ` [1]` (a gap the same as theirs). */
export const MARKER_GROUP = /^(?:[ \t]*\[\d{1,3}\])+/;

/** `[n]` as a citation marker is written: one to three digits in brackets, not a link's `[n](…)`. */
export const MARKER_TOKEN = /\[(\d{1,3})\](?!\()/g;

export type ShownMarker = { start: number; end: number; n: number };

/**
 * The `[n]` a text node shows that are written as such in its source — the one rule for the citation check and the
 * screen's chips (#265 replan 2): `index` in the shown `value`, `start` in `source`. An escaped `\[1\]` or an
 * `&#91;1&#93;` shows `[1]` but is not one; a real `[1]` beside them still is. When the two cannot be walked together,
 * the k-th `[n]` of each is paired only if both have the same `[n]` in the same order.
 */
export function shownTokens(
  source: string,
  value: string,
  raw = false,
): { index: number; start: number; end: number; n: number }[] {
  const src = [...source.matchAll(MARKER_TOKEN)].filter((m) => Number(m[1]) >= 1);
  const map = alignSource(source, value, raw);
  if (!map) {
    const shown = [...value.matchAll(MARKER_TOKEN)];
    if (src.length !== shown.length || src.some((m, k) => m[0] !== shown[k]![0])) return [];
    return src.map((m, k) => ({
      index: shown[k]!.index,
      start: m.index,
      end: m.index + m[0].length,
      n: Number(m[1]),
    }));
  }
  const out: { index: number; start: number; end: number; n: number }[] = [];
  for (const m of src) {
    const j = map.indexOf(m.index);
    const w = m[0].length;
    // Every character of the `[n]` is the value's own, in order, from the source's own `[n]`.
    if (j < 0 || value.slice(j, j + w) !== m[0]) continue;
    if (map[j + w - 1] !== m.index + w - 1) continue;
    out.push({ index: j, start: m.index, end: m.index + w, n: Number(m[1]) });
  }
  return out;
}

/** The citation markers of pieces a reader sees as citations: outside links, images, references and code. */
export function piecesMarkers(text: string, pieces: readonly Piece[]): ShownMarker[] {
  return pieces.flatMap((p) =>
    p.link || p.code
      ? []
      : shownTokens(text.slice(p.start, p.end), p.value, p.raw).map((t) => ({
          start: p.start + t.start,
          end: p.start + t.end,
          n: t.n,
        })),
  );
}

/**
 * The visible text of the pieces within `[start, end)` and, for each of its characters, the source offset it stands
 * at — so a range found in what is shown (a sentence, a line) maps back to the source. An address shown as a link's
 * text and a code span keep their sentence marks (`.`, `?`, `!`) from ending a sentence (shown as `_` here: `…/a?b=1`,
 * `Node.js`); a link's own words keep theirs (review 11: `[확정입니다.](…)` ends its sentence).
 */
export function visibleIn(
  text: string,
  pieces: readonly Piece[],
  range: { start: number; end: number },
): { shown: string; at: number[] } {
  let shown = "";
  const at: number[] = [];
  for (const p of pieces) {
    if (
      p.synthetic
        ? p.start < range.start || p.start >= range.end
        : p.end <= range.start || p.start >= range.end
    )
      continue;
    // A break before the range's first block is the boundary with what comes before it — but not a table's own
    // break after its header row (an empty header is still its first line, review 13).
    if (p.boundary && !shown && (p.start === range.start || !p.row)) continue;
    const map = p.synthetic ? null : alignSource(text.slice(p.start, p.end), p.value, p.raw);
    const keep = p.url || (p.code && !p.synthetic);
    for (let k = 0; k < p.value.length; k++) {
      const ch = p.value[k]!;
      shown += keep && /[.!?。！？]/u.test(ch) ? "_" : ch;
      at.push(p.synthetic ? p.start : p.start + (map ? map[k]! : Math.min(k, p.end - p.start - 1)));
    }
  }
  return { shown, at };
}
