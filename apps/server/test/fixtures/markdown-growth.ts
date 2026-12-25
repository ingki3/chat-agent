/**
 * #362 review round 10: Markdown texts for the growth tests, made rather than picked one by one — rounds 7–10 each found
 * one more construct that read the rest of its line, its paragraph or its open containers again at every place. Each
 * family is a body of `size / 2` bytes or so, then a blank line and `a`s up to `size` bytes (as the review measured).
 *
 * - The review's six inputs as it wrote them (`REVIEW_ROUND_10`).
 * - Every mark of a block (a list's, a quote's, a heading's, a fence's, a table's, an HTML block's, a definition's, a
 *   break's) and of an inline construct (emphasis, a link, a picture, a footnote call, code, math, HTML, a reference, an
 *   escape, a bare address) in each shape below (`markdownGrowthFamilies`): repeated on one line (nested where it
 *   nests), followed by many blank lines, followed by a deeply indented line, one per line, one per paragraph, with a
 *   long run of spaces inside a line (and that line's paragraph going on), with a trailing space before each line end;
 *   and an inline mark one per line and with long spaces inside each container (an item, a quote, a table cell, a
 *   footnote). About 800 families: a minute or two (CI's tagged shard, T6).
 * - What the round 11 sweep of every loop found besides (`SWEEP_ROUND_11`): a bare `www.` address tried again from each
 *   `_` of a long domain.
 * - Round 11's review (`REVIEW_ROUND_11`): a definition with no destination before long spaces, a long fence of `~` or
 *   `$` before a line separator (U+2028) — one regular expression's own backtracking, not the number of its calls.
 *   Round 12 (the generator's own review): each block mark is written where its construct forms (a table's head and
 *   delimiter rows first, a heading or a definition at the line's start, a break or an underline on its own line) and
 *   `BLOCK_SIGNS` says what the renderer makes of it — checked on small texts (`public-links-location.test.ts`); each
 *   mark also before long spaces and repeated before a character JavaScript's classes and micromark's disagree on
 *   (`ODD`).
 */

export type Family = (size: number) => string;

/** `body`, then a blank line and `a`s up to `size` bytes (UTF-8). */
export const padded = (body: string, size: number) => {
  const b = Buffer.byteLength(body);
  return b + 2 >= size ? body : `${body}\n\n${"a".repeat(size - b - 2)}`;
};

/** The review's six inputs (round 10), each padded to `size` bytes. */
export const REVIEW_ROUND_10: Record<string, Family> = {
  nestedDashItems: (n) => padded(`${"- ".repeat(n / 32)}ok`, n),
  nestedPlusItemsThenBlankLines: (n) => padded(`${"+ ".repeat(n / 64)}ok${"\n".repeat(n / 32)}`, n),
  nestedPlusItemsThenIndentedLine: (n) => padded(`${"+ ".repeat(n / 32)}ok\n${" ".repeat(n / 16)}x`, n),
  headingWithLongSpaces: (n) => padded(`# A${" ".repeat(n / 4)}B`, n),
  shortLines: (n) => padded("a\n".repeat(n / 4), n),
  longSpacesThenLineEnd: (n) => padded(`a${" ".repeat(n / 8)}b\nc`, n),
};

/** The round 11 sweep's own (above), padded as the review's. */
export const SWEEP_ROUND_11: Record<string, Family> = {
  wwwAfterUnderscores: (n) => padded("www._".repeat(n / 40), n),
};

/** U+2028 LINE SEPARATOR: written as its code (no such character in the source). */
const LS = String.fromCharCode(0x2028);
/** Round 11's review: its three inputs (`[a]:` and `n / 8` spaces; `n / 8` of `~` or `$`, then U+2028), padded. */
export const REVIEW_ROUND_11: Record<string, Family> = {
  definitionThenSpaces: (n) => padded(`[a]:${" ".repeat(n / 8)}`, n),
  tildesThenLineSeparator: (n) => padded(`${"~".repeat(n / 8)}${LS}`, n),
  dollarsThenLineSeparator: (n) => padded(`${"$".repeat(n / 8)}${LS}`, n),
};

/**
 * Round 12: what this round reads anew, each where it could be read again for every line or every container — a
 * footnote right inside a footnote goes on with the indent they share (a chain of them on every short line, with blank
 * lines between: the loose item looked for above them), a label over many continuation lines with their spaces (a
 * definition's and a full reference's), an HTML block of kind 7 on a lazy line, ordered items after indented code, inline
 * HTML over continuation lines, U+0000 and a byte order mark.
 */
export const SWEEP_ROUND_12: Record<string, Family> = {
  noteChainThenIndentedLines: (n) => padded(`${"[^a]: ".repeat(n / 32)}x\n${"    y\n".repeat(n / 16)}`, n),
  noteChainThenBlankAndLines: (n) =>
    padded(`- ${"[^a]: ".repeat(n / 24)}x\n${"\n      y\n".repeat(n / 32)}`, n),
  labelOverContinuations: (n) => padded(`[x${"\n   a".repeat(n / 16)}]: ${"a".repeat(8)}`, n),
  definitionsOverContinuations: (n) => padded(`${"[a\n   b]: x\n".repeat(n / 24)}[a\n b]`, n),
  fullReferencesOverContinuations: (n) => padded(`${"[x][a\n   b] ".repeat(n / 32)}\n\n[a b]: x`, n),
  lazyHtmlInQuote: (n) => padded(`${"> a\n<x>\n".repeat(n / 16)}`, n),
  orderedAfterCode: (n) => padded(`${"    a\n2. b\n".repeat(n / 24)}`, n),
  inlineHtmlOverContinuations: (n) => padded(`x ${'<a b="\n   c" '.repeat(n / 32)}>`, n),
  nulsAfterMark: (n) =>
    padded(`${String.fromCharCode(0xfeff)}${`a${String.fromCharCode(0)}`.repeat(n / 8)}`, n),
};

/**
 * Round 13: what this round keeps or reads anew — tabs with their virtual spaces (in one line, in a text's spaces, after
 * marks), a tag alone as a table's head, footnotes whose dropped line ending is worked out after the blocks, the
 * padding of code spans over line endings, tasks' checks, empty items that blank lines end, links inside a link's text,
 * emphasis beside `~`, blank lines in deep items.
 */
export const SWEEP_ROUND_13: Record<string, Family> = {
  deepItemsThenLongIndent: (n) => padded(`${"+ ".repeat(n / 16)}ok\n${" ".repeat(n / 4)}x`, n),
  tabsInALine: (n) => padded(`a${"\t".repeat(n / 8)}b`, n),
  tabbedWords: (n) => padded("a\t".repeat(n / 8), n),
  tabsAfterMarks: (n) => padded("-\ta\n\t\tb\n".repeat(n / 24), n),
  tabsInHtml: (n) => padded(`x <a b="${"\n\t\tc".repeat(n / 16)}">`, n),
  tagsThatAreTableHeads: (n) => padded("a\n<x>\n|-|\n".repeat(n / 24), n),
  tagsOnLazyLines: (n) => padded("> a\n<x>\n|-|\n".repeat(n / 24), n),
  notesThatDrop: (n) => padded(`${"[^a]: ~~~\n".repeat(n / 24)}x`, n),
  notesThenSlurped: (n) => padded(`${"- [^a]: b\n- [r]: x\n".repeat(n / 40)}\n[^a]`, n),
  paddedCodeSpans: (n) => padded("`\na\n` ".repeat(n / 16), n),
  paddedMath: (n) => padded("$\na\n$ ".repeat(n / 512), n),
  tasks: (n) => padded("- [x] a\n".repeat(n / 16), n),
  nestedTask: (n) => padded(`${"- ".repeat(n / 32)}[x] a`, n),
  emptyItemsThenCode: (n) => padded("-\n\n    a\n".repeat(n / 20), n),
  nestedEmptyQuotes: (n) => padded(`${"> ".repeat(n / 64)}-\n${`${">".repeat(16)}\n`.repeat(n / 64)}`, n),
  linksInALink: (n) => padded(`[${"![b](y) ~~a ".repeat(n / 24)}](x)`, n),
  linksInLinks: (n) => padded("[![b](y) a](x) b ".repeat(n / 40), n),
  emphasisBesideTildes: (n) => padded("*~a".repeat(n / 8), n),
  blankLinesInDeepItems: (n) => padded(`${"- ".repeat(64)}a\n${`${" ".repeat(130)}\n`.repeat(n / 512)}`, n),
  codeWithBlankLines: (n) => padded(`- a\n\n${`      b\n${" ".repeat(12)}\n`.repeat(n / 48)}`, n),
  textsInAnItem: (n) => padded(`- a\n${"  <!A>b\n  c\n".repeat(n / 16)}`, n),
  notesInAnItem: (n) => padded(`- a\n${"  b\n  [^m]: # x\n".repeat(n / 24)}`, n),
  runsWithMarksLeft: (n) => padded("***a*b**c* ".repeat(n / 16), n),
  oneLongRunLeft: (n) => padded(`${"*".repeat(n / 4)}a${"b* c** ".repeat(n / 16)}`, n),
};

/**
 * Characters JavaScript's classes and micromark's tell apart (round 11): U+2028 (no `.`, a `\s`, a `$` with `m`), U+00A0
 * (a `\s`, not micromark's space), U+000C (a `\s` and an ASCII control), U+007F (an ASCII control, no `\s`).
 */
export const ODD = [0x2028, 0xa0, 0x0c, 0x7f].map((c) => String.fromCharCode(c));

/**
 * The marks a block starts with (container, leaf, its closing too), each written where its construct forms when `a`
 * follows it on its line (round 12: a table's head and delimiter rows first, a break or an underline on its own line,
 * an HTML block of kind 7 alone on its line).
 */
export const BLOCK_MARKS = [
  "- ",
  "+ ",
  "* ",
  "1. ",
  "2) ",
  "> ",
  ">",
  "# ",
  "###### ",
  "    ",
  "\t",
  "```",
  "~~~",
  "$$",
  "| h |\n| - |\n| ",
  "a\n|-\n",
  "a|\n:-|\n",
  "<div>",
  "<!-- ",
  "<?",
  "<![CDATA[",
  "<x a=1>\n",
  "[^a]: ",
  "[a]: ",
  "---\n",
  "***\n",
  "_ _ _\n",
  "a\n===\n",
  "- > ",
  "> - ",
  "1. > ",
  "[^a]: - ",
];

/**
 * What the renderer makes of each block mark followed by `a` (round 12): a test of the generator itself, on small texts
 * — a family's mark is the construct it is named for. A definition and a footnote no one calls are on no page: their
 * text is not either.
 */
export const BLOCK_SIGNS: Record<string, (html: string) => boolean> = {
  "- ": (h) => h.includes("<ul>"),
  "+ ": (h) => h.includes("<ul>"),
  "* ": (h) => h.includes("<ul>"),
  "1. ": (h) => h.includes("<ol>"),
  "2) ": (h) => h.includes('<ol start="2">'),
  "> ": (h) => h.includes("<blockquote>"),
  ">": (h) => h.includes("<blockquote>"),
  "# ": (h) => h.includes("<h1>"),
  "###### ": (h) => h.includes("<h6>"),
  "    ": (h) => h.includes("<pre><code>"),
  "\t": (h) => h.includes("<pre><code>"),
  "```": (h) => h.includes("<pre><code"),
  "~~~": (h) => h.includes("<pre><code"),
  $$: (h) => h.includes("math-display"),
  "| h |\n| - |\n| ": (h) => h.includes("<td>"),
  "a\n|-\n": (h) => h.includes("<table>"),
  "a|\n:-|\n": (h) => h.includes("<table>"),
  "<div>": (h) => /(^|\n)&lt;div&gt;/.test(h),
  "<!-- ": (h) => /(^|\n)&lt;!--/.test(h),
  "<?": (h) => /(^|\n)&lt;\?/.test(h),
  "<![CDATA[": (h) => /(^|\n)&lt;!\[CDATA\[/.test(h),
  "<x a=1>\n": (h) => /(^|\n)&lt;x a=1&gt;/.test(h),
  "[^a]: ": (h) => !h.includes("[^a]:"),
  "[a]: ": (h) => !h.includes("[a]:"),
  "---\n": (h) => h.includes("<hr />"),
  "***\n": (h) => h.includes("<hr />"),
  "_ _ _\n": (h) => h.includes("<hr />"),
  "a\n===\n": (h) => h.includes("<h1>"),
  "- > ": (h) => h.includes("<li>\n<blockquote>"),
  "> - ": (h) => h.includes("<blockquote>\n<ul>"),
  "1. > ": (h) => h.includes("<li>\n<blockquote>"),
  "[^a]: - ": (h) => !h.includes("[^a]:"),
};

/** The marks of inline constructs (their openers, their closers, whole ones). */
export const INLINE_MARKS = [
  "*",
  "_",
  "**",
  "__",
  "~",
  "~~",
  "[",
  "]",
  "[a]",
  "](",
  "[a](",
  "[a](b)",
  "![",
  "![a](",
  "![^",
  "![^a](",
  "![^a]",
  "[^",
  "[^a]",
  "`",
  "``",
  "$",
  "$$",
  "<",
  "</",
  "<a ",
  "<!--",
  "&",
  "&#",
  "&amp;",
  "\\",
  "\\\n",
  "http://",
  "www.",
  "a@b",
  "(",
  ")",
];

/**
 * The containers an inline mark is tried in (each line's own), with what goes before them (round 12: a table's head and
 * delimiter rows, so its lines are its cells; a call, so the footnote is on the page) and what the renderer makes of it.
 */
export const CONTEXTS: { line: string; head: string; sign: (html: string) => boolean }[] = [
  { line: "- ", head: "", sign: (h) => h.includes("<li>") },
  { line: "> ", head: "", sign: (h) => h.includes("<blockquote>") },
  { line: "| ", head: "| h |\n| - |\n", sign: (h) => h.includes("<td>") },
  { line: "[^a]: ", head: "[^a]\n\n", sign: (h) => h.includes("data-footnotes") },
];

/** The shapes of a block mark's families checked against `BLOCK_SIGNS` (each line of them starts with the mark). */
export const SIGNED_SHAPES = ["one per line", "one per paragraph", "trailing spaces", "long spaces"];

/** Marks whose run is another mark's run (two of it, or the block's): their repeated shapes would be the same texts. */
const SAME_RUNS = new Set(["**", "__", "~~", "``", "$"]);
/** Families that are a named input above, byte for byte: measured there, by that name. */
const NAMED = new Set([
  'repeated, then an indented line "+ "', // deepItemsThenLongIndent
  'repeated, then odd character 0 "~"', // tildesThenLineSeparator
  'repeated, then odd character 0 "$$"', // dollarsThenLineSeparator
]);

/** Each mark's families (above), named `shape: mark` — no text twice, the named inputs' either (round 14: 38 were). */
export function markdownGrowthFamilies(): Record<string, Family> {
  const out: Record<string, Family> = {};
  const per = (unit: string, bytes: number) =>
    Math.max(1, Math.floor(bytes / Math.max(1, Buffer.byteLength(unit))));
  const add = (name: string, f: Family) => {
    if (!NAMED.has(name)) out[name] = (n) => padded(f(n), n);
  };
  const blocks = BLOCK_MARKS.length;
  for (const [k, x] of [...BLOCK_MARKS, ...INLINE_MARKS].entries()) {
    const m = JSON.stringify(x);
    if (k < blocks || !SAME_RUNS.has(x)) {
      add(`repeated ${m}`, (n) => `${x.repeat(per(x, n / 2))}ok`);
      add(`repeated, then blank lines ${m}`, (n) => `${x.repeat(per(x, n / 8))}ok${"\n".repeat(n / 4)}`);
      add(
        `repeated, then an indented line ${m}`,
        (n) => `${x.repeat(per(x, n / 8))}ok\n${" ".repeat(n / 4)}x`,
      );
      ODD.forEach((c, i) =>
        add(`repeated, then odd character ${i} ${m}`, (n) => `${x.repeat(per(x, n / 8))}${c}`),
      );
    }
    add(`one per line ${m}`, (n) => `${x}a\n`.repeat(per(`${x}a\n`, n / 2)));
    add(`one per paragraph ${m}`, (n) => `${x}a\n\n`.repeat(per(`${x}a\n\n`, n / 2)));
    add(`trailing spaces ${m}`, (n) => `${x}a \n`.repeat(per(`${x}a \n`, n / 2)));
    // Round 12: the mark first on its line (a heading, a definition, a table's row are what they are named).
    add(`long spaces ${m}`, (n) => `${x}a${" ".repeat(n / 4)}${x}b\n${x}c`);
    // Round 12: long spaces right after the mark (a definition with no destination yet, an empty item…).
    add(`spaces after the mark ${m}`, (n) => `${x}${" ".repeat(n / 4)}`);
  }
  for (const ctx of CONTEXTS)
    for (const x of INLINE_MARKS) {
      const m = JSON.stringify(ctx.line + x);
      add(
        `in a container, one per line ${m}`,
        (n) => ctx.head + `${ctx.line}${x}a\n`.repeat(per(`${ctx.line}${x}a\n`, n / 2)),
      );
      add(
        `in a container, long spaces ${m}`,
        (n) => `${ctx.head}${ctx.line}a${x}${" ".repeat(n / 4)}${x}b\n${ctx.line}c`,
      );
    }
  return out;
}

/**
 * Half of the families (every other one, `half` 0 or 1) — two test files share them, so CI's tagged shard runs them in
 * two workers at once (T5: the shard within 7:00; all of them in one test took 5:25 there).
 */
export const markdownGrowthHalf = (half: 0 | 1): [string, Family][] =>
  Object.entries(markdownGrowthFamilies()).filter((_, k) => k % 2 === half);
