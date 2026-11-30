import { describe, expect, it } from "vitest";
import {
  citationMarkers,
  citationUnits,
  plainTextRanges,
  sentenceEndMarkers,
  uncitedUnits,
} from "@agentlee/shared";
import { CHAT_CITATION_CORPUS } from "./fixtures/chat-citation-corpus.js";

/**
 * #233 review 3: the report's Markdown helpers live next to the chat's #202 check in `packages/shared`. The chat's
 * units, markers, sentence-end markers, missing ranges and plain-text ranges on a fixed corpus are kept as a
 * snapshot — checked equal to `origin/dev`'s code when it was written — so any change to the chat's results shows.
 * #265 review 11 (one marker set — the chips): an autolink's `<https://x.test/[2]>` is no marker any more.
 * #265 review 13 (sentence ends on the visible text, part by part): a marker that ends a table's last cell (`32%[1] |`)
 * ends its line as shown, so it is a sentence-end marker now.
 * #265 review 14: a row's cells past the header's count are not shown (`숨은[1]` in a 2-column table) — no marker.
 */
describe("chat citation check is unchanged by the report's Markdown (#233)", () => {
  it("gives the same units, markers and missing ranges on the corpus", () => {
    const out = CHAT_CITATION_CORPUS.map((t) => {
      const parts = [0, Math.floor(t.length / 2)];
      const units = citationUnits(t, parts);
      return {
        t,
        units,
        markers: citationMarkers(t, units),
        ends: sentenceEndMarkers(t, units),
        missing: uncitedUnits(t, units),
        plain: plainTextRanges(t),
      };
    });
    expect(out).toMatchSnapshot();
  });
});
