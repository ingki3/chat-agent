import { expect } from "vitest";
import {
  type CitationEntry,
  type MessagePart,
  citationMarkers,
  citationUnits,
  sentenceEndMarkers,
} from "@agentlee/shared";
import {
  type CitationCarry,
  citationNote,
  missingUnits,
  shownBetweenParts,
  textPartStarts,
} from "../../src/citations/checker.js";

/**
 * #370 C8 across text parts (review 9): a raw U+FEFF at a text part's start — a block's start, the parser's byte
 * order mark — leaves every result of the citation check where it is, each position after it one later. Shared by
 * the contrast tests (`citation-positions.test.ts`) and the multi-part tests of `citations.test.ts`.
 */
const BOM = "\uFEFF";

/** An earlier answer's verified citation of the page `s1` (#150). */
export const earlier = (n: number): CitationEntry => ({
  n,
  status: "verified",
  sourceId: "s1",
  title: "출처 1",
  site: "example.test",
  url: "https://example.test/1",
  publishedAt: null,
  quote: "구절 1",
  citationId: `cit-${n}`,
});

/** A run with no citation of its own; the earlier answer's citations checked again as they stand (`rowFor`, `recheck`). */
export const noSources = {
  forRun: () => [],
  rowFor: (_scope: unknown, id: string) => ({
    id,
    status: "verified",
    sourceId: "s1",
    snippet: "구절 1",
    fileId: null,
    locator: null,
    unitHash: null,
  }),
  recheck: () => ({
    status: "verified",
    quote: "구절 1",
    source: {
      id: "s1",
      title: "출처 1",
      site: "example.test",
      url: "https://example.test/1",
      finalUrl: null,
      publishedAt: null,
    },
  }),
} as unknown as Parameters<typeof citationNote>[2];

export const carry: CitationCarry = {
  conversationId: "c1",
  userId: "u1",
  previous: () => [1, 2, 3].map(earlier),
};

/** The same parts, each tool call one that brings no source and owns no number: the earlier numbers can be carried. */
const sourceless = (parts: readonly MessagePart[]): MessagePart[] =>
  parts.map((p) => (p.type === "tool_call" ? { ...p, name: "noop" } : p));

/**
 * What the citation check reads of an answer's parts: its units, markers and sentence-end markers, the paragraphs it
 * flags (⚠️), and the notes of a run that used no source — the earlier answer's numbers carried, and without them
 * (`unbacked`).
 */
export function checked(parts: readonly MessagePart[]) {
  const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
  const starts = textPartStarts(parts);
  const units = citationUnits(text, starts, shownBetweenParts(parts));
  const markers = citationMarkers(text, units, starts);
  const plain = sourceless(parts);
  return {
    units,
    markers,
    ends: sentenceEndMarkers(text, units, starts),
    missing: missingUnits(text, parts, units, markers),
    carried: citationNote("run-1", plain, noSources, carry) ?? null,
    unbacked: citationNote("run-1", plain, noSources) ?? null,
  };
}

/** A raw U+FEFF at each text part's start, one part at a time and then every part at once: the results of `checked`. */
export function expectSameWithBom(parts: readonly MessagePart[]): void {
  const want = checked(parts);
  const texts = parts.flatMap((p, i) => (p.type === "text" && p.text ? [i] : []));
  for (const places of [...texts.map((i) => [i]), ...(texts.length > 1 ? [texts] : [])]) {
    const at: number[] = [];
    let pos = 0;
    const withBom = parts.map((p, i) => {
      if (p.type !== "text") return p;
      const q = places.includes(i) ? { ...p, text: `${BOM}${p.text}` } : p;
      if (places.includes(i)) at.push(pos);
      pos += q.text.length;
      return q;
    });
    const name = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(" / ");
    const label = `${JSON.stringify(name.slice(0, 80))} @ parts ${places.join(",")}`;
    const raw = checked(withBom);
    // Before any position is moved back (#370 review 10): no unit, marker or flagged range starts on a U+FEFF put in —
    // the U+FEFF is in none, and a start one early, on it, would read as the start right after it once moved back —
    // and each marker is where its `[n]` is written.
    const notes = [raw.carried, raw.unbacked].filter((n) => n !== null);
    const markers = [...raw.markers, ...raw.ends, ...notes.flatMap((n) => n.markers)];
    const ranges = [...raw.units, ...raw.missing, ...notes.flatMap((n) => n.missing), ...markers];
    expect(
      ranges.filter((r) => at.includes(r.start)),
      label,
    ).toEqual([]);
    const all = withBom.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
    for (const m of markers) expect(all.slice(m.start, m.end), label).toMatch(new RegExp(`^\\[0*${m.n}\\]$`));
    // Every position after a U+FEFF one earlier: the answer read as without them.
    const got: unknown = JSON.parse(JSON.stringify(raw), (key, x: unknown) =>
      (key === "start" || key === "end") && typeof x === "number" ? x - at.filter((s) => s < x).length : x,
    );
    expect(got, label).toEqual(want);
  }
}
