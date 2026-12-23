import { describe, expect, it } from "vitest";
import { markdownHtml } from "../src/artifacts/markdown.js";
import { checkVersion, countMapLinks } from "../src/public-links/check.js";
import {
  LINE_MARKS,
  LINE_TEXTS,
  LINES,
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
  TAILS,
  twoLineDocuments,
} from "./fixtures/markdown-combinations.js";

/**
 * #362 review round 12 (C11): Markdown documents of grammars joined (`fixtures/markdown-combinations.ts`) — every line
 * of a grammar after a container's mark followed by every other, and documents of three to six such lines drawn from
 * more of each — counted as the renderer's page of each counts them. A file of its own (CI's shards take files): each
 * part a few seconds (T6: under 20 s).
 */
const TWO_PARTS = 16;
const SPACED_PARTS = 3;
const MANY = [362, 363, 364, 365].map((seed) => [seed, 10_000] as const);
const PIECED = [362, 363, 364, 365].map((seed) => [seed, 30_000] as const);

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
    expect([MORE_TEXTS.length, MORE_MARKS.length, MORE_LINES.length, MORE_TAILS.length]).toEqual([
      164, 22, 3608, 8,
    ]);
    expect([SPACED_TEXTS.length, SPACED_MARKS.length, SPACED_LINES.length, SPACED_TAILS.length]).toEqual([
      26, 7, 182, 4,
    ]);
    expect(PIECES.length).toBe(79);
    const two = Array.from({ length: TWO_PARTS }, (_, k) => twoLineDocuments(k, TWO_PARTS)).flat();
    const spaced = Array.from({ length: SPACED_PARTS }, (_, k) => spacedDocuments(k, SPACED_PARTS)).flat();
    const many = MANY.flatMap(([seed, n]) => manyLineDocuments(n, seed));
    expect(two.length).toBe(476 * 476);
    expect(spaced.length).toBe(182 * 182);
    expect(many.length).toBe(40_000);
    // A mark before an empty line or spaces before a line meet another mark now and then: the same document twice.
    expect(new Set(two).size).toBe(219_952);
    expect(new Set(spaced).size).toBe(32_757);
    expect(new Set([...two, ...spaced, ...many]).size).toBe(292_616);
  });

  it.each(Array.from({ length: TWO_PARTS }, (_, k) => k))(
    "every line followed by every line — part %i of 16",
    { timeout: 60_000 },
    (part) => {
      const differ = differences(twoLineDocuments(part, TWO_PARTS));
      expect(differ.length, JSON.stringify(differ.slice(0, 8))).toBe(0);
    },
  );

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

  it.each(PIECED)(
    "round 13: short pieces one after another — seed %i, %i documents",
    { timeout: 60_000 },
    (seed, n) => {
      const differ = differences(piecedDocuments(n, seed));
      expect(differ.length, JSON.stringify(differ.slice(0, 8))).toBe(0);
    },
  );
});
