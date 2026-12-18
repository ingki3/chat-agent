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
