import type { Nodes } from "mdast";

/**
 * The text a reader sees, as the markdown parser makes it (#265 replan 2): what the citation check of a drawn chart or
 * card reads, and what the screen turns into citation chips — one rule for both. A *piece* is one text node of the
 * parse (an inline code or math span, a raw HTML run shown as text too) with its source span: no emphasis markers, no
 * link address or reference identifier, entities decoded. A citation marker is a `[n]` written in a piece outside any
 * link, image or definition — never in code.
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
};

const LINKISH = new Set(["link", "linkReference", "image", "imageReference"]);

/** The pieces of one parsed block whose source starts at `base` in the answer text. */
export function blockPieces(tree: Nodes, base: number): Piece[] {
  const out: Piece[] = [];
  const walk = (n: Nodes, link: boolean) => {
    const s = n.position?.start.offset;
    const e = n.position?.end.offset;
    if (
      n.type === "definition" ||
      n.type === "footnoteDefinition" ||
      n.type === "code" ||
      n.type === "math"
    ) {
      // Not shown in place (a definition), or a block of its own (code, math — and drawn charts).
      if (n.type === "footnoteDefinition") for (const c of n.children) walk(c as Nodes, link);
      return;
    }
    if (n.type === "break" && s !== undefined && e !== undefined) {
      // A hard line break shows a new line.
      out.push({ start: base + s, end: base + e, value: "\n", link, code: true });
      return;
    }
    if ((n.type === "text" || n.type === "html") && s !== undefined && e !== undefined) {
      out.push({ start: base + s, end: base + e, value: n.value, link, code: false });
      return;
    }
    if ((n.type === "inlineCode" || n.type === "inlineMath") && s !== undefined && e !== undefined) {
      out.push({ start: base + s, end: base + e, value: n.value, link, code: true });
      return;
    }
    if ("children" in n) for (const c of n.children) walk(c as Nodes, link || LINKISH.has(n.type));
  };
  walk(tree, false);
  return out.sort((a, b) => a.start - b.start);
}

const ENTITY = /^&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/;
const ESCAPABLE = /[!-/:-@[-`{-~]/;

/**
 * Where each character of a text node's `value` stands in its `source` (the node's source span): `map[j]` is the
 * source index of `value[j]`, `map[value.length]` the end. Escapes (`\[`), character references (`&#91;`, `&amp;`) and
 * what the parser drops between lines (container prefixes `> `, indentation, a CR before LF, trailing spaces) are
 * stepped over. Null when the two cannot be walked together (then no position is guessed).
 */
export function alignSource(source: string, value: string): number[] | null {
  const map: number[] = [];
  let i = 0;
  let j = 0;
  while (j < value.length) {
    if (i >= source.length) return null;
    const c = source[i]!;
    if (c === "&") {
      const ent = ENTITY.exec(source.slice(i));
      if (ent && !value.startsWith(ent[0], j)) {
        // A decoded reference: one character (two for an astral one or a few named ones) — up to the next source
        // character the value goes on with.
        let k: number;
        if (ent[0][1] === "#") {
          const code =
            ent[0][2] === "x" || ent[0][2] === "X"
              ? parseInt(ent[0].slice(3), 16)
              : parseInt(ent[0].slice(2), 10);
          k = code > 0xffff && code <= 0x10ffff ? 2 : 1;
        } else {
          const after = source[i + ent[0].length];
          k = after !== undefined && value[j + 1] !== after && value[j + 2] === after ? 2 : 1;
        }
        for (let q = 0; q < k && j < value.length; q++) map[j++] = i;
        i += ent[0].length;
        continue;
      }
    }
    if (c === value[j]) {
      map[j++] = i++;
      continue;
    }
    if (c === "\\" && ESCAPABLE.test(source[i + 1] ?? "") && source[i + 1] === value[j]) {
      map[j++] = i + 1;
      i += 2;
      continue;
    }
    if (c === " " || c === "\t" || c === ">" || c === "\r") {
      i++;
      continue;
    }
    return null;
  }
  map[value.length] = i;
  return map;
}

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
): { index: number; start: number; end: number; n: number }[] {
  const src = [...source.matchAll(MARKER_TOKEN)].filter((m) => Number(m[1]) >= 1);
  const map = alignSource(source, value);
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
      : shownTokens(text.slice(p.start, p.end), p.value).map((t) => ({
          start: p.start + t.start,
          end: p.start + t.end,
          n: t.n,
        })),
  );
}

/**
 * The visible text of the pieces within `[start, end)` and, for each of its characters, the source offset it stands
 * at — so a range found in what is shown (a sentence, a line) maps back to the source. A link's or code span's
 * sentence marks (`.`, `?`, `!`) are shown as `_` here: an address (`…/a?b=1`) or `Node.js` inside a sentence ends
 * nothing (#265 review 10).
 */
export function visibleIn(
  text: string,
  pieces: readonly Piece[],
  range: { start: number; end: number },
): { shown: string; at: number[] } {
  let shown = "";
  const at: number[] = [];
  for (const p of pieces) {
    if (p.end <= range.start || p.start >= range.end) continue;
    const map = alignSource(text.slice(p.start, p.end), p.value);
    const whole = p.link || p.code;
    for (let k = 0; k < p.value.length; k++) {
      const ch = p.value[k]!;
      shown += whole && /[.!?。！？]/u.test(ch) ? "_" : ch;
      at.push(p.start + (map ? map[k]! : Math.min(k, p.end - p.start - 1)));
    }
  }
  return { shown, at };
}
