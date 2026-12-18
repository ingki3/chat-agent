import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { citationMarkers, citationUnits } from "@agentlee/shared";
import Markdown from "../src/chat/Markdown.js";
import { missingUnits } from "../../server/src/citations/checker.js";
import { CHAT_CITATION_CORPUS } from "../../server/test/fixtures/chat-citation-corpus.js";
import { REPORT_SUMMARY_CASES } from "../../server/test/fixtures/report-summary-corpus.js";

/**
 * #370: the screen with the server's citation markers and missing-citation ranges, for answers that begin no block
 * with a raw U+FEFF — kept from the code before #370's change (`726d6ef`) and the same, byte for byte, after it (C7).
 */
const ANSWERS: readonly string[] = [
  ...CHAT_CITATION_CORPUS,
  ...REPORT_SUMMARY_CASES.map(([, summary]) => summary),
];

/** As the server test writes it: runs of one character as `⟦c×n⟧`, characters that do not show as `⟨U+XXXX⟩`. */
const compact = (html: string) =>
  html
    .replace(/(.)\1{19,}/gsu, (run, c: string) => `⟦${c}×${Array.from(run).length}⟧`)
    .replace(/[\p{Cf}\p{Cc}\p{Zs}\p{Zl}\p{Zp}]/gu, (c) =>
      c === "\n" || c === " " ? c : `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`,
    );

/** An answer on screen: its chips (`data-chip`) and marked paragraphs where the server puts them. */
const screen = (text: string) => {
  const markers = citationMarkers(text, citationUnits(text)).map(({ start, n }) => ({ start, n }));
  return renderToStaticMarkup(
    createElement(Markdown, {
      text,
      visual: true,
      cite: {
        numbers: new Set(markers.map((m) => m.n)),
        markers,
        missing: missingUnits(text, [{ type: "text", text }]),
        markId: "m",
        render: (ns: number[]) => createElement("sup", { "data-chip": ns.join(",") }),
      },
    }),
  );
};

describe("the screen kept from before #370's change: the same, byte for byte (C7)", () => {
  it("chips and marked paragraphs of the chat corpus and the #242 summaries", () => {
    expect(ANSWERS.map((t) => compact(screen(t)))).toMatchSnapshot();
  });
});
