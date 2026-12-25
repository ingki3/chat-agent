import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";
import { describe, expect, it } from "vitest";
import { markdownHtml } from "../src/artifacts/markdown.js";
import { checkVersion, countMapLinks } from "../src/public-links/check.js";
import { readMarkdown } from "../src/public-links/markdown-links.js";
import {
  BLOCK_LINES,
  blockLineDocuments,
  type BlockLines,
  manyLineDocuments,
  MORE_LINES,
  MORE_MARKS,
  MORE_TAILS,
  MORE_TEXTS,
  piecedDocuments,
  PIECES,
  SPACED_LINES,
  SPACED_MARKS,
  SPACED_TAILS,
  SPACED_TEXTS,
  spacedDocuments,
} from "./fixtures/markdown-combinations.js";
import { TILDE_CASES } from "./fixtures/tilde-ranges.js";

/**
 * #362 review rounds 12 to 14 (C11): documents drawn at random — lines of a larger grammar, lines where a space
 * decides, short pieces joined — counted as the renderer's page of each counts them, and, for those of pieces, the text
 * the reader hands out compared with the page's own: a difference in the text shows long before it changes a count.
 * A file of its own (CI's shards take files, T5): each test under 20 s (T6) — the text's comparison, the slower, in halves
 * (whole, 19.5 s on CI's runners).
 */
const SPACED_PARTS = 3;
const MANY = [362, 363, 364, 365].map((seed) => [seed, 10_000] as const);
const PIECED = [362, 363, 364, 365].map((seed) => [seed, 20_000] as const);

/** A half of what `documents` are drawn, 0 or 1. */
const half = (documents: string[], k: number) =>
  documents.slice(k * (documents.length / 2), (k + 1) * (documents.length / 2));
const halves = <T extends readonly unknown[]>(rows: readonly T[]) =>
  rows.flatMap((row) => [0, 1].map((k) => [...row, k] as [...T, number]));

const BLOCKED = [
  ["listed", 362, 20_000],
  ["tabled", 363, 20_000],
  ["loosened", 362, 20_000],
  ["requoted", 362, 20_000],
] as const satisfies [BlockLines, number, number][];

const counts = (content: string) => {
  const html = markdownHtml(content);
  return {
    html,
    check: checkVersion({ version: 1, title: "t", kind: "markdown", content }).mapLinks ?? 0,
    page: countMapLinks(html, "html"),
  };
};
const differences = (documents: string[]) => {
  const differ: { content: string; check: number; page: number }[] = [];
  for (const content of documents) {
    const { check, page } = counts(content);
    if (check !== page) differ.push({ content, check, page });
  }
  return differ;
};

const BLOCKS = new Set(
  "p li ul ol blockquote pre div h1 h2 h3 h4 h5 h6 table thead tbody tr td th hr section".split(" "),
);
/** The page's text, block by block, trimmed; without what the reader hands out as links alone (a footnote's marks). */
const pageText = (html: string): string[] => {
  const out: string[] = [];
  let text = "";
  let afterBreak = false;
  const flush = () => {
    if (text.trim()) out.push(text.trim());
    text = "";
  };
  const walk = (node: DefaultTreeAdapterTypes.ParentNode) => {
    for (const c of node.childNodes) {
      if (c.nodeName === "#text") {
        const { value } = c as DefaultTreeAdapterTypes.TextNode;
        // A hard break is written `<br>` and a line ending.
        text += afterBreak && value.startsWith("\n") ? value.slice(1) : value;
        afterBreak = false;
        continue;
      }
      if (!("tagName" in c)) continue;
      afterBreak = c.nodeName === "br";
      const has = (e: DefaultTreeAdapterTypes.ChildNode | undefined, name: string) =>
        !!e && "attrs" in e && e.attrs.some((a) => a.name === name);
      if (has(c, "data-footnote-backref") || c.attrs.some((a) => a.value === "footnote-label")) continue;
      if (c.nodeName === "sup" && has(c.childNodes[0], "data-footnote-ref")) continue;
      if (BLOCKS.has(c.nodeName)) flush();
      walk(c);
      if (BLOCKS.has(c.nodeName)) flush();
    }
  };
  walk(parseFragment(html));
  flush();
  return out;
};
const readText = (content: string): string => {
  let text = "";
  readMarkdown(content, { link: () => {}, html: () => {}, text: (t) => (text += t) });
  return text;
};
/**
 * Whether the reader's text is the page's: its blocks one after another, only white space between them. How many line
 * endings follow each other, and white space before a `<`, are not compared — no address goes on over either (the HTML
 * parser makes a lone `\r` a line ending, `rehype-raw` writes some between blocks).
 */
const sameText = (text: string, blocks: string[]): boolean => {
  const plain = (s: string) => s.replace(/\n+/g, "\n").replace(/[ \t\n]+</g, "<");
  const read = plain(text);
  let at = 0;
  const skip = () => {
    while (at < read.length && !read[at]!.trim()) at++;
  };
  for (const block of blocks.map(plain)) {
    skip();
    if (!read.startsWith(block, at)) return false;
    at += block.length;
  }
  skip();
  return at === read.length;
};
/** Not compared: math (drawn, `math-texts.ts`), and a footnote's call in a link (the page's parser moves its number). */
const comparable = (content: string, html: string) =>
  !content.includes("$") && !/<a href="[^"]*"(?: title="[^"]*")?>(?:(?!<\/a>)[^])*<sup/.test(html);

const textDifferences = (documents: string[]) => {
  const differ: object[] = [];
  let compared = 0;
  for (const content of documents) {
    const { html, check, page } = counts(content);
    if (check !== page) differ.push({ content, check, page });
    else if (comparable(content, html)) {
      compared++;
      const read = readText(content);
      const shown = pageText(html);
      if (!sameText(read, shown)) differ.push({ content, read, shown });
    }
  }
  return { differ, compared };
};

describe("rounds 12 to 14 (#362): documents drawn at random — the renderer's count and text of each", () => {
  it("the generators: their lines and documents, as many as they say", () => {
    expect([MORE_TEXTS.length, MORE_MARKS.length, MORE_LINES.length, MORE_TAILS.length]).toEqual([
      164, 22, 3608, 8,
    ]);
    expect([SPACED_TEXTS.length, SPACED_MARKS.length, SPACED_LINES.length, SPACED_TAILS.length]).toEqual([
      26, 7, 182, 4,
    ]);
    expect(PIECES.length).toBe(79);
    expect(Object.values(BLOCK_LINES).map((l) => [l.texts.length, l.marks.length])).toEqual([
      [31, 23],
      [29, 18],
      [22, 23],
      [25, 35],
    ]);
    const spaced = Array.from({ length: SPACED_PARTS }, (_, k) => spacedDocuments(k, SPACED_PARTS)).flat();
    // Fewer than 182 × 182: each document once.
    expect(spaced.length).toBe(32_757);
    expect(new Set(spaced).size).toBe(spaced.length);
    const many = MANY.flatMap(([seed, n]) => manyLineDocuments(n, seed));
    expect(new Set(many).size).toBe(40_000);
    for (const [seed, n] of PIECED) expect(new Set(piecedDocuments(n, seed)).size).toBe(n);
    for (const [of, seed, n] of BLOCKED) expect(new Set(blockLineDocuments(of, n, seed)).size).toBe(n);
  });

  it.each(Array.from({ length: SPACED_PARTS }, (_, k) => k))(
    "round 13: every line where a space decides followed by every one — part %i of 3",
    { timeout: 60_000 },
    (part) => {
      const differ = differences(spacedDocuments(part, SPACED_PARTS));
      expect(differ.length, JSON.stringify(differ.slice(0, 8))).toBe(0);
    },
  );

  it.each(MANY)(
    "three to six lines drawn from more of each — seed %i, %i documents",
    { timeout: 60_000 },
    (seed, n) => {
      const differ = differences(manyLineDocuments(n, seed));
      expect(differ.length, JSON.stringify(differ.slice(0, 8))).toBe(0);
    },
  );

  it.each(halves(PIECED))(
    "round 13: short pieces one after another, their text too — seed %i, %i documents, half %i",
    { timeout: 60_000 },
    (seed, n, k) => {
      const { differ, compared } = textDifferences(half(piecedDocuments(n, seed), k));
      expect(differ.length, JSON.stringify(differ.slice(0, 8))).toBe(0);
      expect(compared).toBeGreaterThan(n / 4);
    },
  );

  it.each(halves(BLOCKED))(
    "rounds 13 and 14: two to eight short lines of blocks (%s), their text too — seed %i, %i documents, half %i",
    { timeout: 60_000 },
    (of, seed, n, k) => {
      const { differ, compared } = textDifferences(half(blockLineDocuments(of, n, seed), k));
      expect(differ.length, JSON.stringify(differ.slice(0, 8))).toBe(0);
      expect(compared).toBeGreaterThan(n / 4);
    },
  );
});

describe("one `~` is text, two are a delimiter (#438): the reader as the renderer", () => {
  const G = "https://www.google.com/maps";

  it("the page's text of every case, a map link beside it", () => {
    const { differ, compared } = textDifferences(
      TILDE_CASES.flatMap(([, md]) => [md, `${md}\n\n7~8 ${G} 9~10`]),
    );
    expect(differ).toEqual([]);
    expect(compared).toBe(TILDE_CASES.length * 2);
  });

  it("every four marks and characters in a row between single `~`s", { timeout: 60_000 }, () => {
    const parts = ["~", "~~", "*", "**", "_", "a", " ", ".", "\\"];
    let rows = [""];
    for (let k = 0; k < 4; k++) rows = rows.flatMap((r) => parts.map((p) => r + p));
    const documents = rows.flatMap((r) => [`x${r}~a~b`, `x[~${r}~](y)`]);
    const { differ, compared } = textDifferences(documents);
    expect(differ.length, JSON.stringify(differ.slice(0, 8))).toBe(0);
    expect(compared).toBe(documents.length);
  });
});
