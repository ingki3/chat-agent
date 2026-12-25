import { describe, expect, it } from "vitest";
import { markdownHtml } from "../src/artifacts/markdown.js";
import { checkVersion, countMapLinks } from "../src/public-links/check.js";
import { LINE_MARKS, LINE_TEXTS, LINES, TAILS, twoLineDocuments } from "./fixtures/markdown-combinations.js";

/**
 * #362 review round 12 (C11): Markdown documents of grammars joined (`fixtures/markdown-combinations.ts`) — every line
 * of a grammar after a container's mark followed by every other — counted as the renderer's page of each counts them.
 * A file of its own (CI's shards take files): each part a few seconds (T6: under 20 s). The documents drawn at random
 * are in `public-links-location-pieces.test.ts` (round 13: together they were too long for one shard, T5).
 */
const TWO_PARTS = 16;

const differences = (documents: string[]) => {
  const differ: { content: string; check: number; page: number }[] = [];
  for (const content of documents) {
    const check = checkVersion({ version: 1, title: "t", kind: "markdown", content }).mapLinks ?? 0;
    const page = countMapLinks(markdownHtml(content), "html");
    if (check !== page) differ.push({ content, check, page });
  }
  return differ;
};

describe("round 12 (#362): grammars joined — the renderer's count of each document", () => {
  it("the generator: its lines and documents, as many as it says", () => {
    expect([LINE_TEXTS.length, LINE_MARKS.length, LINES.length, TAILS.length]).toEqual([68, 7, 476, 4]);
    const two = Array.from({ length: TWO_PARTS }, (_, k) => twoLineDocuments(k, TWO_PARTS)).flat();
    // Not 476 × 476: a mark before an empty line or spaces before a line meet another mark now and then, and the document
    // they make is there once.
    expect(two.length).toBe(219_952);
    expect(new Set(two).size).toBe(two.length);
  });

  it.each(Array.from({ length: TWO_PARTS }, (_, k) => k))(
    "every line followed by every line — part %i of 16",
    { timeout: 60_000 },
    (part) => {
      const differ = differences(twoLineDocuments(part, TWO_PARTS));
      expect(differ.length, JSON.stringify(differ.slice(0, 8))).toBe(0);
    },
  );
});
