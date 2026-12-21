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

/** The marks a block starts with (container, leaf, its closing too). */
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
  "| ",
  "|-",
  ":-|",
  "<div>",
  "<!-- ",
  "<?",
  "<![CDATA[",
  "<x a=1> ",
  "[^a]: ",
  "[a]: ",
  "---",
  "***",
  "_ _ _",
  "===",
  "- > ",
  "> - ",
  "1. > ",
  "[^a]: - ",
];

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

/** The containers an inline mark is tried in (each line's own). */
const CONTEXTS = ["- ", "> ", "| ", "[^a]: "];

/** Each mark's families (above), named `shape: mark`. */
export function markdownGrowthFamilies(): Record<string, Family> {
  const out: Record<string, Family> = {};
  const per = (unit: string, bytes: number) =>
    Math.max(1, Math.floor(bytes / Math.max(1, Buffer.byteLength(unit))));
  const add = (name: string, f: Family) => {
    out[name] = (n) => padded(f(n), n);
  };
  for (const x of [...BLOCK_MARKS, ...INLINE_MARKS]) {
    const m = JSON.stringify(x);
    add(`repeated ${m}`, (n) => `${x.repeat(per(x, n / 2))}ok`);
    add(`repeated, then blank lines ${m}`, (n) => `${x.repeat(per(x, n / 8))}ok${"\n".repeat(n / 4)}`);
    add(`repeated, then an indented line ${m}`, (n) => `${x.repeat(per(x, n / 8))}ok\n${" ".repeat(n / 4)}x`);
    add(`one per line ${m}`, (n) => `${x}a\n`.repeat(per(`${x}a\n`, n / 2)));
    add(`one per paragraph ${m}`, (n) => `${x}a\n\n`.repeat(per(`${x}a\n\n`, n / 2)));
    add(`trailing spaces ${m}`, (n) => `${x}a \n`.repeat(per(`${x}a \n`, n / 2)));
    add(`long spaces ${m}`, (n) => `a${x}${" ".repeat(n / 4)}${x}b\n${x}c`);
  }
  for (const ctx of CONTEXTS)
    for (const x of INLINE_MARKS) {
      const m = JSON.stringify(ctx + x);
      add(`in a container, one per line ${m}`, (n) => `${ctx}${x}a\n`.repeat(per(`${ctx}${x}a\n`, n / 2)));
      add(`in a container, long spaces ${m}`, (n) => `${ctx}a${x}${" ".repeat(n / 4)}${x}b\n${ctx}c`);
    }
  return out;
}
