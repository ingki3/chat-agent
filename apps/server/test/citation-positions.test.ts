import { describe, expect, it } from "vitest";
import {
  RESEARCH_LIMITS,
  citationMarkers,
  citationUnits,
  inlineLeaves,
  plainTextRanges,
  sentenceEndMarkers,
  shownMarkers,
  shownPieces,
  splitBlocks,
  uncitedUnits,
} from "@agentlee/shared";
import { missingUnits } from "../src/citations/checker.js";
import { summaryOf } from "../src/research/engine.js";
import { cleanReport, previewOf, type ReportCitation } from "../src/research/report.js";
import { CHAT_CITATION_CORPUS } from "./fixtures/chat-citation-corpus.js";
import { REPORT_SUMMARY_CASES } from "./fixtures/report-summary-corpus.js";

/**
 * #370: positions when a block begins with a U+FEFF the parser takes for a byte order mark. The answers here — the
 * chat corpus and the #242 summaries read as chat answers — begin no block with a raw U+FEFF (a U+FEFF inside a line or
 * at its end, T-1·2·4·6, stays as written). Their results were kept as snapshots from the code before #370's change
 * (`726d6ef`) and must stay the same, byte for byte (C5, C7).
 */
const ANSWERS: readonly string[] = [
  ...CHAT_CITATION_CORPUS,
  ...REPORT_SUMMARY_CASES.map(([, summary]) => summary),
];

/**
 * Lossless and small: a run of 20 or more of one character as `⟦c×n⟧`, and a character that does not show (a format
 * character, a control but LF, a space but U+0020) as `⟨U+XXXX⟩` — neither form is in the inputs.
 */
const compact = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (_key, x: unknown) =>
    typeof x === "string"
      ? x
          .replace(/(.)\1{19,}/gsu, (run, c: string) => `⟦${c}×${Array.from(run).length}⟧`)
          .replace(/[\p{Cf}\p{Cc}\p{Zs}\p{Zl}\p{Zp}]/gu, (c) =>
            c === "\n" || c === " "
              ? c
              : `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`,
          )
      : x,
  );

/** What the chat's citation check and the screen read of an answer (one text part). */
const chat = (t: string) => {
  const units = citationUnits(t);
  return {
    blocks: splitBlocks(t).map((b) => b.length),
    units,
    markers: citationMarkers(t, units),
    ends: sentenceEndMarkers(t, units),
    uncited: uncitedUnits(t, units),
    plain: plainTextRanges(t),
    shown: shownMarkers(t),
    pieces: shownPieces(t),
    missing: missingUnits(t, [{ type: "text", text: t }]),
  };
};

const cites = new Map<number, ReportCitation>([
  [1, { n: 1, verified: true, kind: "web", title: "출처 1", url: "https://example.test/1", quote: "구절 1" }],
]);
/** A summary as the report cleans it, and its preview. */
const report = (summary: string) => {
  const r = cleanReport(`## 요약\n\n${summary}\n\n## 다음\n\n본문[1].`, cites);
  const plain = summaryOf(r.body);
  return { ...r, plain, preview: previewOf(plain, RESEARCH_LIMITS.summaryChars) };
};

describe("results kept from before #370's change: the same, byte for byte (C5, C7)", () => {
  it("the chat's citation check and what the screen reads: blocks, units, markers, missing, pieces", () => {
    expect(compact(ANSWERS.map((t) => ({ t, ...chat(t) })))).toMatchSnapshot();
  });

  it("every line's inline leaves (the report cleanup reads each line so)", () => {
    expect(
      compact(ANSWERS.map((t) => ({ t, leaves: t.split("\n").map((l) => inlineLeaves(l) ?? null) }))),
    ).toMatchSnapshot();
  });

  it("the report cleanup and the card's preview of the #242 summaries", () => {
    expect(
      compact(REPORT_SUMMARY_CASES.map(([name, summary]) => ({ name, ...report(summary) }))),
    ).toMatchSnapshot();
  });
});

const BOM = "\uFEFF";

/** What the citation check reads of an answer, its blocks as where they start — the positions C8 compares. */
const positions = (t: string) => {
  const units = citationUnits(t);
  const starts: { start: number }[] = [];
  for (let at = 0, i = 0, blocks = splitBlocks(t); i < blocks.length; at += blocks[i]!.length, i++)
    starts.push({ start: at });
  return {
    blocks: starts,
    units,
    markers: citationMarkers(t, units),
    ends: sentenceEndMarkers(t, units),
    uncited: uncitedUnits(t, units),
    plain: plainTextRanges(t),
    shown: shownMarkers(t),
    pieces: shownPieces(t),
    missing: missingUnits(t, [{ type: "text", text: t }]),
  };
};

/** Every position after `at` one earlier: a result with one character put in at `at`, read as without it. */
const without = (value: unknown, at: number): unknown =>
  JSON.parse(JSON.stringify(value), (key, x: unknown) =>
    (key === "start" || key === "end") && typeof x === "number" && x > at ? x - 1 : x,
  );

describe("#370: a raw U+FEFF at a block's start — the parser's byte order mark — leaves every result where it is", () => {
  it("C8 · each block of every answer begun with U+FEFF: the same results, the positions after it one later", () => {
    // Lists with blank lines between their items too: one block, as without the U+FEFF.
    const lists = ["- 가[1]\n\n- 나[1]", "1. 첫째예요[1]\n\n2. 둘째예요[1]\n\n본문이에요[1]."];
    let tried = 0;
    for (const t of [...ANSWERS, ...lists]) {
      const before = positions(t);
      let at = 0;
      for (const block of splitBlocks(t)) {
        const t2 = `${t.slice(0, at)}${BOM}${t.slice(at)}`;
        expect(without(positions(t2), at), `${JSON.stringify(t.slice(0, 30))} @ ${at}`).toEqual(before);
        at += block.length;
        tried++;
      }
    }
    expect(tried).toBeGreaterThanOrEqual(60);
  });

  it("C8 · chat answers ①②③: the markers where `[1]` is written, no paragraph marked, the units as without it", () => {
    const cases: [string, number][] = [
      [`앞이에요[1].\n\n${BOM}수입[1]`, 2],
      [`${BOM}수입[1]`, 1],
      [`${BOM}## 제목\n\n본문[1].`, 1],
    ];
    for (const [t, n] of cases) {
      const units = citationUnits(t);
      const markers = citationMarkers(t, units);
      expect(
        markers.map((m) => m.start),
        t,
      ).toEqual([...t.matchAll(/\[1\]/g)].map((m) => m.index));
      expect(markers, t).toHaveLength(n);
      expect(missingUnits(t, [{ type: "text", text: t }]), t).toEqual([]);
      // The unit of the block begun with U+FEFF ends where it ends without it, one later (the U+FEFF is in no unit).
      const at = t.indexOf(BOM);
      expect(without(units, at), t).toEqual(citationUnits(t.replace(BOM, "")));
    }
  });
});

describe("#370: the report cleanup keeps a sentence a raw U+FEFF begins, and the U+FEFF (C3)", () => {
  /** A paragraph first: the summaries that begin with neither a heading, a list, a quote, a table nor code. */
  const paragraphFirst = REPORT_SUMMARY_CASES.filter(
    ([, s]) => !/^(?:#|[-*+] |\d{1,9}[.)] |>|\||```| {4})/.test(s),
  );

  it("(가) at the first paragraph's start: the same body with the U+FEFF where it was, the same count and preview", () => {
    let kept = 0;
    for (const [name, summary] of paragraphFirst) {
      const plain = report(summary);
      const r = report(`${BOM}${summary}`);
      expect(r.body.replace(BOM, ""), name).toBe(plain.body);
      expect(r.removed, name).toBe(plain.removed);
      expect(r.numbering, name).toEqual(plain.numbering);
      expect(r.preview, name).toEqual(plain.preview);
      if (r.body.includes(BOM)) {
        expect(r.body.startsWith(`## 요약\n\n${BOM}`), name).toBe(true);
        kept++;
      }
    }
    expect(kept).toBeGreaterThanOrEqual(paragraphFirst.length - 2);
  });

  it("(나) at a two-line paragraph's second line: the same body with the U+FEFF where it was; the preview keeps it", () => {
    let kept = 0;
    for (const [name, summary] of paragraphFirst) {
      const two = `앞이에요[1].\n${summary}`;
      const plain = report(two);
      const r = report(`앞이에요[1].\n${BOM}${summary}`);
      expect(r.body.replace(BOM, ""), name).toBe(plain.body);
      expect(r.removed, name).toBe(plain.removed);
      expect(r.numbering, name).toEqual(plain.numbering);
      expect(r.plain.replace(BOM, ""), name).toBe(plain.plain);
      // Where the summary's first line begins (its line before may go, as without the U+FEFF: M's first line).
      // In the preview it shows at that line's start — unless that line now begins its block (a byte order mark there).
      if (r.body.includes(BOM)) {
        expect(r.body, name).toMatch(/\n\uFEFF/);
        if (r.body.includes(`\n\n${BOM}`)) expect(r.plain, name).not.toContain(BOM);
        else expect(r.plain, name).toMatch(/(?:^|\n)\uFEFF/);
        kept++;
      }
    }
    expect(kept).toBeGreaterThanOrEqual(paragraphFirst.length - 2);
  });

  it("the body's first paragraph, before any heading, keeps its U+FEFF (the body is trimmed of spaces only)", () => {
    const r = cleanReport(
      `${BOM}앞 문단이에요[1].\n\n## 요약\n\n요약이에요[1].\n\n## 다음\n\n본문[1].`,
      cites,
    );
    expect(r.body).toBe(`${BOM}앞 문단이에요[1].\n\n## 요약\n\n요약이에요[1].\n\n## 다음\n\n본문[1].`);
    expect(r.removed).toBe(0);
  });
});
