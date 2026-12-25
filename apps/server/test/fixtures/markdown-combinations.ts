import { G } from "./map-link-inputs.js";

/**
 * #362 review round 12: Markdown documents made of grammars joined — the review's 28,151 documents of joined blocks,
 * containers left out, tables, inline HTML, footnotes and code found 140 the reader counted otherwise, where each
 * grammar's own boundary values (round 11) had found none. Here every line is a container's mark (or none) and a line of
 * one grammar, and documents are lines joined:
 * - `twoLineDocuments`: every line followed by every line (`LINES`: 7 marks × 68 lines = 476 lines, 226,576 documents),
 *   each with a start (a byte order mark on every seventh) and an ending that uses what was defined (`TAILS`, in turn);
 * - `manyLineDocuments`: three to six lines drawn from more of each (`MORE_LINES`: 22 marks × 164 lines), with the
 *   same starts and more endings — a fixed seed, so the same documents every run.
 * - `spacedDocuments` (review round 13): every line followed by every line again, of lines where a space, a tab or a line
 *   ending decides — an address in two parts (`SPACED_TEXTS`), GFM tasks, a tag alone before a delimiter row.
 * - `piecedDocuments` (round 13): three to sixteen short pieces (`PIECES`: marks, delimiters, halves of an address, spaces,
 *   line endings) one after another, wherever a line ends — lines made of what no list of lines has.
 * Each is small: the renderer reads them all (`public-links-location-combos.test.ts`).
 */

const ch = (c: number) => String.fromCharCode(c);
/** A label's 998 characters: with a line ending and one more, the longest label (999 besides its line endings). */
const A = "a".repeat(998);

/** Lines of each grammar, with a map link or a reference where one makes a difference. */
export const LINE_TEXTS = [
  "a",
  G,
  "[x][r]",
  "[r]",
  `[r]: ${G}`,
  "[r]:",
  `2. [r]: ${G}`,
  `1. ${G}`,
  `2. ${G}`,
  `- ${G}`,
  "-",
  "1.",
  "2.",
  `> ${G}`,
  ">",
  `[^n]: ${G}`,
  "[^n]: a",
  "[^n]",
  "| h |",
  " | h |",
  "h | i",
  "| - |",
  "-|-",
  "- | -",
  "|-|-|",
  `x|${G}`,
  `${ch(0x3000)}|x|${G}`,
  `| ${G} |`,
  `    ${G}`,
  "    a",
  "```",
  "~~~",
  "$$",
  "```js",
  "<div>",
  "<x>",
  `<x> ${G}`,
  "</x>",
  "<!-- a",
  "-->",
  "<pre>",
  "</pre>",
  '<a b="',
  `${G}">`,
  `# ${G}`,
  "===",
  "---",
  "***",
  `x <a b="c">${G}`,
  "`a",
  "b`",
  "",
  `a${ch(0)}b`,
  `${G}/a${ch(0)}b`,
  `[${A}`,
  ` b]: ${G}`,
  `b]: ${G}`,
  `[x][${A}`,
  "b](z)",
  " b](z)",
  `\t${G}`,
  `  ${G}`,
  `*${G}*`,
  "  - a",
  "     a",
  `a${ch(0xa0)}www.google.com/other/../maps`,
  "01. a",
  "[^m]",
];
/** A container's mark before a line (or none). */
export const LINE_MARKS = ["", "> ", "  ", "    ", "- ", "1. ", "[^n]: "];
export const LINES = LINE_MARKS.flatMap((m) => LINE_TEXTS.map((t) => m + t));
/** What a document ends with: nothing, a use of the reference `r`, a call of the footnote `n`. */
export const TAILS = ["", "\n\n[x][r]", "\n\n[^n]", "\n[x][r]"];
const BOM = ch(0xfeff);

/** The `part`-th of `parts` (in order) of the two-line documents. */
export function twoLineDocuments(part: number, parts: number): string[] {
  const n = LINES.length;
  const from = Math.floor((n * part) / parts);
  const to = Math.floor((n * (part + 1)) / parts);
  const out: string[] = [];
  for (let x = from; x < to; x++)
    for (let y = 0; y < n; y++) {
      const t = x * n + y;
      out.push(`${t % 7 === 0 ? BOM : ""}${LINES[x]}\n${LINES[y]}${TAILS[t % TAILS.length]}`);
    }
  return out;
}

/** mulberry32 (32-bit integer steps: exact, unlike a product past 2^53 in doubles): integers under `n`, from a seed. */
function draws(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return Math.floor((((z ^ (z >>> 14)) >>> 0) / 4_294_967_296) * n);
  };
}

/** An address without its protocol: with `/maps` after it, one — a tab or a line ending between them, not a space. */
const H = "//www.google.com";
/** Review round 13: lines whose spaces, tabs and line endings decide what the page has. */
export const SPACED_TEXTS = [
  "a",
  "",
  "\t",
  H,
  "/maps",
  "\t/maps",
  "    /maps",
  `${H}\t/maps`,
  `<a b="${H}`,
  '/maps">',
  '    /maps">',
  '\t/maps">',
  "[x] a",
  "[x]\ta",
  "[x]",
  "[ ] [x]",
  "~~~",
  "[r]: x",
  "<x>",
  "|-|",
  `x|${G}`,
  `\`${H}`,
  "/maps`",
  `\` ${H}`,
  "===",
  "h | i",
];
export const SPACED_MARKS = ["", "> ", "- ", "-\t", "  ", "\t", "[^n]: "];
export const SPACED_LINES = SPACED_MARKS.flatMap((m) => SPACED_TEXTS.map((t) => m + t));
export const SPACED_TAILS = ["", `\n\n[x]: ${G}`, "\n/maps", "\n  /maps\n\n[^n]"];

/** The `part`-th of `parts` (in order) of the two-line documents of `SPACED_LINES`. */
export function spacedDocuments(part: number, parts: number): string[] {
  const n = SPACED_LINES.length;
  const from = Math.floor((n * part) / parts);
  const to = Math.floor((n * (part + 1)) / parts);
  const out: string[] = [];
  for (let x = from; x < to; x++)
    for (let y = 0; y < n; y++)
      out.push(
        `${SPACED_LINES[x]}\n${SPACED_LINES[y]}${SPACED_TAILS[(x * n + y + x) % SPACED_TAILS.length]}`,
      );
  return out;
}

/** More lines of each grammar: inline constructs over two lines, more HTML, fences, tables, breaks and definitions. */
export const MORE_TEXTS = [
  ...LINE_TEXTS,
  "[^m]: a",
  `[^m]: ${G}`,
  "| a | b |",
  "|:-|-:|",
  "| [x][r] |",
  "      a",
  "````",
  "  ```",
  "~~~ a",
  "</div>",
  '<x y="z">',
  "<!-- a -->",
  "<?a?>",
  "<!A>",
  "<![CDATA[",
  "]]>",
  "<script>",
  "</script>",
  "<style>",
  "<textarea>",
  `<a href="${G}">`,
  "## a [x][r]",
  "- - -",
  "___",
  "* * *",
  "$a",
  "b$",
  "*a",
  "b*",
  "_a",
  "b_",
  "~~a",
  "b~~",
  "[a",
  `b](${G})`,
  `](${G})`,
  `<${G}>`,
  `![i](${G})`,
  "![i][r]",
  "&amp;",
  "\\",
  `[r]: ${G} "t"`,
  `[r]: <${G}>`,
  `[r]:\t${G}`,
  '"t"',
  "www.google.com/maps",
  `[a]: ${G}`,
  "[a]",
  "a  ",
  "a\\",
  `[^n]: <x> ${G}`,
  "- <x>",
  "> <x>",
  `- [r]: ${G}`,
  "1) a",
  "+ a",
  " <x>",
  `<x>${G}`,
  "[x][a b]",
  "[a\\]b]",
  `[a\\]b]: ${G}`,
  "` a `",
  "$$ a",
  "<div",
  "<x/>",
  "</x y>",
  "<x y=z/>",
  `[b](<${G}>)`,
  `[b](${G} "t")`,
  ...SPACED_TEXTS.slice(2),
  `[x]: ${G}`,
  `$${H}`,
  "/maps$",
];
export const MORE_MARKS = [
  ...LINE_MARKS,
  "> > ",
  "- - ",
  "      ",
  "[^n]: [^m]: ",
  "> - ",
  "- > ",
  "\t",
  ">",
  "-   ",
  " > ",
  "[^n]: > ",
  "> [^n]: ",
  "   ",
  "-\t",
  ">\t",
];
export const MORE_LINES = MORE_MARKS.flatMap((m) => MORE_TEXTS.map((t) => m + t));
export const MORE_TAILS = [...TAILS, "\n\n[^n] [^m]", `\n\n[r]: ${G}`, "\n", "\n\n[^m]\n\n[a]"];

/** `count` documents of three to six lines drawn from `MORE_LINES` (seeded: the same every run). */
export function manyLineDocuments(count: number, seed: number): string[] {
  const next = draws(seed);
  const out: string[] = [];
  for (let k = 0; k < count; k++) {
    const lines: string[] = [];
    for (let j = 3 + next(4); j > 0; j--) lines.push(MORE_LINES[next(MORE_LINES.length)]!);
    out.push(`${next(7) === 0 ? BOM : ""}${lines.join("\n")}${MORE_TAILS[next(MORE_TAILS.length)]}`);
  }
  return out;
}

/** Review round 13: short pieces — an address's halves the most, so that what joins them decides. */
export const PIECES = [
  ...[H, H, H, "/maps", "/maps", "/maps", G, "a", "b"],
  ...["\t", "\t", " ", " ", "  ", "    ", "\n", "\n", "\n", "\n", "\n", "\n\n", "\r", "\r\n"],
  ...["> ", ">", "- ", "-", "-\t", "1. ", "[^n]: ", "[^n]: ", "[^n]: ~~~\n", "[^n]: a\n", "[^n]"],
  ...[
    "[x]",
    "[x] ",
    "[ ]",
    "[r]: x\n",
    "[",
    "[",
    "](x)",
    "](x)",
    `](${G})`,
    "![",
    "![b](y)",
    "![](javascript:x)",
  ],
  ...["`", "`", "$", "$", "$$\n", "~~~\n", "*", "**", "_", "~", "~~", "~~", "\\", "&#32;", "&#9;"],
  ...['<a b="', '">', "<x>", "<!-- ", "-->", "<div>", "<style>", "</style>", "<http://a>", "<http://a> "],
  ...["|", "|-|\n", "-|-\n", "# ", "===\n", "---\n", "***\n", "[a](x\n't')"],
];
export const PIECES_TAILS = ["", "", `\n\n[x]: ${G}`, "\n\n[^n]"];

export function piecedDocuments(count: number, seed: number): string[] {
  const next = draws(seed);
  const out: string[] = [];
  for (let k = 0; k < count; k++) {
    let s = "";
    for (let j = 3 + next(14); j > 0; j--) s += PIECES[next(PIECES.length)]!;
    out.push(s + PIECES_TAILS[next(PIECES_TAILS.length)]);
  }
  return out;
}

/** An item's HTML over two lines: a link in a loose list only (a tight one joins the lines), and in a tight one only. */
const SPLIT = [
  [`${H}/maps`, "y"],
  [`${H}/`, "maps"],
] as const;

/**
 * #362 review round 13: up to eight short lines of blocks — lists, items' ends and HTML blocks (`listed`), tables and
 * the lines after them (`tabled`). Few words, so the same containers go on and end next to each other often.
 */
export const BLOCK_LINES = {
  listed: {
    texts: [
      ...["", "", "a", "a  ", "\ta", "    a", H, "/maps", `<!A>${H}`, `--> ${H}`],
      ...[
        "<div>",
        "<div>\t",
        "</div>a",
        "<x>",
        "<!A>",
        "<!-- a",
        "-->",
        "<pre>",
        "</pre>",
        "<?a",
        "?>",
        "a <b>",
      ],
      ...["# h", "***", "===", "~~~", "[r]: x", "[^n]", "a|b", "|-|", "-|-"],
    ],
    marks: [
      ...["", "", "- ", "- ", "  ", "  ", "  ", "    ", "- - ", "  - ", "> ", "> - ", ">   "],
      ...["[^n]: ", "- [^m]: ", "      ", "1. ", "   ", "-", "+ ", "- > ", "  > ", "  >"],
    ],
  },
  tabled: {
    texts: [
      ...["", "a", "b|c", "|-|", "-|-", "|-|-|", "- | -", ":-", "|", "||", `${H}/maps|a`, `${H}/maps|a|b`],
      ...[`[r]: ${G}`, "[x][r]|x", "|[n^", "x|[^n]", "x|y|[^n]", "<x>", "<x>|a", `<!-- ${H}|`, "x|-->"],
      ...["# h", "***", "~~~", "    a", "a|`b", "c`|d", "a\\|b", "---"],
    ],
    marks: [
      ...["", "", "", "> ", "> ", "- ", "  ", "  ", "1. ", "[^n]: ", "    ", "> - ", ">   ", "- > "],
      ...["  > ", "   ", ">", "\t"],
    ],
  },
  /** Blank lines in and between the blocks of items, then an item whose text tells whether its list is loose. */
  loosened: {
    texts: [
      ...[
        "",
        "",
        "",
        "",
        "",
        "",
        "a",
        "a",
        "    a",
        "    a",
        "      a",
        "# h",
        "***",
        "~~~",
        "[r]: x",
        "[^n]",
      ],
      ...["<div>", "<!-- a", "-->", `<!A>${H}`, "a|b", "|-|"],
    ],
    marks: [
      ...["", "", "- ", "- ", "- ", "  ", "  ", "  ", "    ", "      ", "- - ", "  - ", "> ", "> - ", ">   "],
      ...["[^n]: ", "- [^m]: ", "1. ", "-", "- > ", "  > ", "  >", "> - - "],
    ],
    tails: [
      ...["- ", "  - ", "    - ", "> - ", ">   - ", "  > - "].map((mark) => {
        const next = mark.replace("-", " ");
        return `\n${mark}b\n${next}<!A>${H}/maps\n${next}y`;
      }),
      `\n  b\n  <!A>${H}/maps\n  y\n\n[^n][^m]`,
    ],
    // …or before them, ended by them (every other document; its own end then the mark of a quote, or none).
    heads: ["- ", "> - ", "> - - ", "> > - ", "- > - ", "> - a\n>   - ", "[^n]: - ", "> [^n]: - "].map(
      (mark) => {
        const next = mark
          .slice(mark.lastIndexOf("\n") + 1)
          .replace("[^n]:", "    ")
          .replaceAll("-", " ");
        return `[^m]: [r]: x\n${mark}b\n${next}<!A>${H}/maps\n${next}y\n`;
      },
    ),
  },
  /**
   * Review round 14: quotes in quotes, more and fewer of them from line to line — blank lines the most, with lists and
   * HTML blocks inside — after a list whose text tells whether it is loose, or before one; the text's end with a line
   * ending, without one, and with spaces left after the marks.
   */
  requoted: {
    texts: [
      ...["", "", "", "", "", "", "", "", "", "a", "    a", "      a", "# h", "***", "~~~", "- c", "1. c"],
      ...["<div>", "<!-- a", "-->", `<!A>${H}`, "/maps", "[^n]", "  ", "     "],
    ],
    marks: [
      ...[">", ">", ">", "> >", "> >", "> >", "> > >", "> ", "> > ", "> > > ", ">   ", "> >   ", "> > >   "],
      ...["", "", "  ", "    ", "- ", "> - ", "> > - ", "> - > ", "- > ", ">   >", ">   > ", ">   >   "],
      ...[
        "  >",
        "  > >",
        "  > > ",
        "  > >   ",
        "    >",
        "    > >",
        "[^n]: > ",
        "> [^n]: ",
        "> > -",
        "> > - - ",
      ],
    ],
    tails: ["> > - ", "> - > - ", "> - ", ">   > - ", "  > > - ", "- ", "> > > - "].flatMap((mark) => {
      const next = mark.replaceAll("-", " ");
      return SPLIT.flatMap(([a, b]) => {
        const list = `\n${mark}b\n${next}<!A>${a}\n${next}${b}`;
        return [list, `${list}\n`];
      });
    }),
    heads: [
      ...[
        "> > - ",
        "> > - ",
        "> - > - ",
        "> > > - ",
        "> > - > - ",
        "- > > - ",
        "> > - - ",
        "> > - a\n> >   - ",
      ],
      ...["> - > > - ", "[^n]: > > - ", "> [^n]: > - ", "> > [^n]: - ", "> > - a\n> > # h\n> > - "],
    ].flatMap((mark) => {
      const next = mark
        .slice(mark.lastIndexOf("\n") + 1)
        .replace("[^n]:", "    ")
        .replaceAll("-", " ");
      return SPLIT.map(([a, b]) => `[^m]: [r]: x\n${mark}b\n${next}<!A>${a}\n${next}${b}\n`);
    }),
    ends: ["", "\n", "\n>", "\n>\n", "\n> >", "\n> >\n", "\n>   ", "\n> >   ", "\n>\nc", "\n\n[^n][^m]"],
  },
} satisfies Record<
  string,
  { texts: string[]; marks: string[]; tails?: string[]; heads?: string[]; ends?: string[] }
>;
export type BlockLines = keyof typeof BLOCK_LINES;

export function blockLineDocuments(of: BlockLines, count: number, seed: number): string[] {
  const next = draws(seed);
  const lines: {
    texts: string[];
    marks: string[];
    tails?: readonly string[];
    heads?: readonly string[];
    ends?: readonly string[];
  } = BLOCK_LINES[of];
  const { texts, marks, tails = MORE_TAILS, heads, ends = ["", "\n>", "\n>\n>"] } = lines;
  const out: string[] = [];
  for (let k = 0; k < count; k++) {
    const drawn = Array.from(
      { length: 2 + next(7) },
      () => marks[next(marks.length)]! + texts[next(texts.length)]!,
    );
    const text = drawn.join("\n");
    if (heads && k % 2)
      out.push(heads[next(heads.length)]! + (next(2) ? ">\n" : "") + text + ends[next(ends.length)]!);
    else out.push(text + tails[next(tails.length)]!);
  }
  return out;
}
