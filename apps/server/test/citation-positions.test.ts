import { describe, expect, it } from "vitest";
import {
  RESEARCH_LIMITS,
  type MessagePart,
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
import { citationNote, missingUnits, textPartStarts } from "../src/citations/checker.js";
import { summaryOf } from "../src/research/engine.js";
import { cleanReport, previewOf, type ReportCitation } from "../src/research/report.js";
import { carry, checked, expectSameWithBom, noSources } from "./fixtures/bom-contrast.js";
import { CHAT_CITATION_CORPUS } from "./fixtures/chat-citation-corpus.js";
import { REPORT_SUMMARY_CASES } from "./fixtures/report-summary-corpus.js";

/**
 * #370: positions when a block begins with a U+FEFF the parser takes for a byte order mark. The answers here — the
 * chat corpus and the #242 summaries read as chat answers — begin no block with a raw U+FEFF (a U+FEFF inside a line or
 * at its end, T-1·2·4·6, stays as written). Their results were kept as snapshots from the code before #370's change
 * (`726d6ef`) and must stay the same, byte for byte (C5, C7) — but for the report and the preview of the six #242
 * summaries with a U+FEFF (T-1…T-6), which hold none since #370's spec v5: only those rows' U+FEFF are gone, and T-5,
 * 1,500 characters without it, is whole.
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
const report = (summary: string, c: ReadonlyMap<number, ReportCitation> = cites) => {
  const r = cleanReport(`## 요약\n\n${summary}\n\n## 다음\n\n본문[1].`, c);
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

/**
 * The note of an answer with no source of its own (#185): its sentence-end markers carry the earlier answer's numbers
 * (#150), or, without them, stand as unverified (`unbacked`, review #190).
 */
const notes = (t: string) => ({
  carried: citationNote("run-1", [{ type: "text", text: t }], noSources, carry) ?? null,
  unbacked: citationNote("run-1", [{ type: "text", text: t }], noSources) ?? null,
});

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
    ...notes(t),
  };
};

/**
 * Before a result is moved back (#370 review 10): what of it starts on the U+FEFF put in at `at` — nothing may (it is
 * in no range, and a start one early, on it, would read as the right start once moved back) — and every marker that is
 * not where its `[n]` is written. A block's start is the U+FEFF's own place, not a range.
 */
const misplaced = (t: string, value: Record<string, unknown>, at: number): unknown[] => {
  const out: unknown[] = [];
  for (const [key, v] of Object.entries(value)) {
    if (key === "blocks") continue;
    JSON.parse(JSON.stringify(v ?? null), (k, x: unknown) => {
      if (k === "start" && x === at) out.push(key);
      if (x && typeof x === "object" && "n" in x && "start" in x && "end" in x) {
        const m = x as { n: number; start: number; end: number };
        if (!new RegExp(`^\\[0*${m.n}\\]$`).test(t.slice(m.start, m.end))) out.push([key, m]);
      }
      return x;
    });
  }
  return out;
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
        const got = positions(t2);
        expect(misplaced(t2, got, at), `${JSON.stringify(t.slice(0, 30))} @ ${at}`).toEqual([]);
        expect(without(got, at), `${JSON.stringify(t.slice(0, 30))} @ ${at}`).toEqual(before);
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

  it("C8 · a marker that begins a block after a sentence: the same sentence-end markers, carried numbers and unbacked note", () => {
    // #370 review 8: the line between blocks stood at the U+FEFF, and the block's first character one later, so `[1]`
    // there was read after that line, not after the sentence before it — no sentence-end marker: the carried number
    // and the `unbacked` note were lost. The line stands where the block's first character is read, as without it.
    const t = `앞.\n\n${BOM}[1]끝.`;
    expect(sentenceEndMarkers(t, citationUnits(t))).toEqual([{ start: 5, end: 8, n: 1 }]);
    expect(notes(t).carried).toMatchObject({
      citations: [{ n: 1, status: "verified", citationId: "cit-1" }],
      markers: [{ n: 1, start: 5, end: 8 }],
    });
    expect(notes(t).unbacked).toMatchObject({ unbacked: true, markers: [{ n: 1, start: 5, end: 8 }] });
    // A later block, list, heading and quote blocks, CRLF: one U+FEFF at a block's start, then one at every block's
    // start — every position read as without them.
    const cases = [
      "앞.\n\n[1]끝.",
      "앞.\n\n[1]끝.\n\n뒤예요.\n\n[2]끝.",
      "앞?\n\n[1]끝.",
      "“앞.”\n\n[1]끝.",
      "**앞.**\n\n[1]끝.",
      "앞이에요.\n\n[1][2] 다음이에요.",
      "앞.\n\n- 항목이에요[1]\n\n[2]끝.",
      "앞.\n\n- [1]항목이에요.",
      "앞.\n\n## 제목[1]\n\n[2]끝.",
      "앞.\n\n> 인용이에요[1]\n\n[2]끝.",
      "앞.\n\n> 인용.\n\n[1]끝.",
      "앞.\r\n\r\n[1]끝.",
      "앞.\r\n\r\n[1]\r\n\r\n뒤.\r\n\r\n[2]끝.",
    ];
    const read = (x: string) => ({ ends: sentenceEndMarkers(x, citationUnits(x)), ...notes(x) });
    let found = 0;
    for (const base of cases) {
      const want = read(base);
      found += want.ends.length;
      const starts: number[] = [];
      for (let at = 0, i = 0, blocks = splitBlocks(base); i < blocks.length; at += blocks[i]!.length, i++)
        starts.push(at);
      for (const places of [...starts.map((s) => [s]), starts]) {
        let t2 = base;
        for (const s of [...places].reverse()) t2 = `${t2.slice(0, s)}${BOM}${t2.slice(s)}`;
        // Where each U+FEFF stands in `t2`; every position after one, one earlier.
        const at = places.map((s, k) => s + k);
        const back = JSON.parse(JSON.stringify(read(t2)), (key, x: unknown) =>
          (key === "start" || key === "end") && typeof x === "number"
            ? x - at.filter((p) => p < x).length
            : x,
        ) as unknown;
        expect(back, `${JSON.stringify(base)} @ ${places.join(",")}`).toEqual(want);
      }
    }
    expect(found).toBeGreaterThanOrEqual(15);
  });

  it("C8 · across text parts: what comes before a part begun with U+FEFF is read as the parser reads it", () => {
    // #370 review 9: the U+FEFF the parser skips at a part's start was read as a character where a judgement looks
    // across the part's start — an array index after an assignment became a citation (a carried number, an
    // `unbacked` note), a number or a time cut by a tool call two paragraphs, a blank line between parts none.
    const call = (id: string): MessagePart[] => [
      { type: "tool_call", id, name: "mcp__agentlee__file_read", input: { fileId: "f1" } },
      { type: "tool_result", callId: id, output: {}, isError: false },
    ];
    const of = (...texts: string[]): MessagePart[] =>
      texts.flatMap((text, k) => [...(k ? call(`c${k}`) : []), { type: "text" as const, text }]);
    // An expression cut by a tool call (other operators and brackets): `[1]` is no citation, as without the U+FEFF.
    for (const texts of [
      ["x = ", "a[1]"],
      ["x += ", "a[1]"],
      ["y == ", "b[2]"],
      ["f(", "a[1]"],
      ["m[0]", "[1]"],
      ["x = ", "a", "[1]"],
    ]) {
      const parts = of(...texts);
      const r = checked(parts);
      expect([r.ends, r.carried, r.unbacked], texts.join(" / ")).toEqual([[], null, null]);
      expectSameWithBom(parts);
    }
    // A paragraph cut by a tool call in a number, a time or a name — across three parts too: one paragraph, cited.
    for (const texts of [
      ["금리는 3.", "5%예요[1]."],
      ["회의는 09:", "30에 시작해요[1]."],
      ["회의는 ０９：", "３０에 시작해요[1]."],
      ["버전은 Node.", "js 기준이에요[1]."],
      ["금리는 3.", "5", "%예요[1]."],
      ["회의는 0", "9:", "30에 시작해요[1]."],
    ]) {
      const parts = of(...texts);
      const r = checked(parts);
      expect(
        r.units.filter((u) => !u.inline),
        texts.join(" / "),
      ).toHaveLength(1);
      expect([r.missing, r.carried?.missing], texts.join(" / ")).toEqual([[], []]);
      expectSameWithBom(parts);
    }
    // A blank line between parts (LF, CRLF, spaces, a blank part between): two paragraphs, the first flagged.
    for (const texts of [
      ["값은 1개\n", "\n다음[1]."],
      ["값은 1개\r\n", "\r\n다음[1]."],
      ["값은 1개\n", " \n다음[1]."],
      ["값은 1개\n", "\n", "다음[1]."],
    ]) {
      const parts = of(...texts);
      const t = texts.join("");
      expect(
        checked(parts).missing.map((u) => t.slice(u.start, u.end)),
        texts.join(" / "),
      ).toEqual(["값은 1개"]);
      expectSameWithBom(parts);
    }
  });

  it("C8 · uncitedUnits and sentenceEndMarkers by default read the units and markers part by part", () => {
    // #370 review 10: by default `수치[1]` / `(추가)` were read as one text — `[1](추가)` a link, the paragraph flagged
    // — and with a U+FEFF at the second part's start not: the same parts for the defaults as for the words.
    const t = "수치[1](추가)";
    const starts = [0, 5];
    const units = citationUnits(t, starts);
    const given = uncitedUnits(t, units, citationMarkers(t, units, starts), starts);
    expect(given).toEqual([]);
    expect(uncitedUnits(t, undefined, undefined, starts)).toEqual(given);
    expect(uncitedUnits(`수치[1]${BOM}(추가)`, undefined, undefined, starts)).toEqual([]);
    expect(sentenceEndMarkers(t, undefined, starts)).toEqual(sentenceEndMarkers(t, units, starts));
    // The default units alone (#370 review 11): a fence the first part opens is that part's — read as one text, it
    // would take in the second part, its paragraphs and its `[1]`. The second part's `사실.` is flagged, its `[1]` ends
    // a sentence; with a U+FEFF at the second part's start, each one later.
    for (const [b, k] of [
      ["", 0],
      [BOM, 1],
    ] as const) {
      const fenced = `~~~\n${b}사실.\n\n추가[1].`;
      expect(uncitedUnits(fenced, undefined, undefined, [0, 4]), `${k}`).toEqual([
        { start: 4 + k, end: 7 + k },
      ]);
      expect(sentenceEndMarkers(fenced, undefined, [0, 4]), `${k}`).toEqual([
        { start: 11 + k, end: 14 + k, n: 1 },
      ]);
    }
  });

  it(
    "C8 · many blocks begun with U+FEFF: the check reads them in time linear in them",
    { timeout: 60000 },
    () => {
      // #370 review 10: each position was taken to the text the parser reads by counting every U+FEFF before it — the
      // check of 6,000 such paragraphs took 311 ms where it took 4 without them. Now about the same as without.
      const n = 6000;
      const best = (t: string) => {
        const parts: MessagePart[] = [
          { type: "tool_call", id: "w", name: "mcp__agentlee__web_fetch", input: {} },
          { type: "tool_result", callId: "w", output: {}, isError: false },
          { type: "text", text: t },
        ];
        const starts = textPartStarts(parts);
        const units = citationUnits(t, starts);
        const markers = citationMarkers(t, units, starts);
        let ms = Infinity;
        let flagged = 0;
        for (let i = 0; i < 3; i++) {
          const t0 = performance.now();
          flagged = missingUnits(t, parts, units, markers).length;
          ms = Math.min(ms, performance.now() - t0);
        }
        return { ms, flagged };
      };
      const plain = best("가.\n\n".repeat(n));
      const marked = best(`${BOM}가.\n\n`.repeat(n));
      expect([plain.flagged, marked.flagged]).toEqual([n, n]);
      expect(marked.ms).toBeLessThan(4 * plain.ms + 100);
    },
  );
});

describe("#370 (spec v5): the report's cleanup and its preview take every U+FEFF out — the result is the one without them", () => {
  /** A paragraph first: the summaries that begin with neither a heading, a list, a quote, a table nor code. */
  const paragraphFirst = REPORT_SUMMARY_CASES.filter(
    ([, s]) => !/^(?:#|[-*+] |\d{1,9}[.)] |>|\||```| {4})/.test(s),
  );
  const both = new Map<number, ReportCitation>([
    [1, cites.get(1)!],
    [
      2,
      { n: 2, verified: true, kind: "web", title: "출처 2", url: "https://example.test/2", quote: "구절 2" },
    ],
  ]);

  /**
   * A summary cleaned with its U+FEFF: the result of the same summary without them — the body, the count, the numbers,
   * the plain text and the preview (C2, C3) — and no U+FEFF in any of them (a reference `&#xFEFF;` stays in the body as
   * written, the preview takes out what it stands for).
   */
  const same = (summary: string, c: ReadonlyMap<number, ReportCitation> = cites, name = summary) => {
    const r = report(summary, c);
    expect(r, name).toEqual(report(summary.split(BOM).join(""), c));
    expect(`${r.body}${r.plain}${r.preview.text}`.includes(BOM), name).toBe(false);
    return r;
  };

  it("(가) at the first paragraph's start: the result without it", () => {
    expect(paragraphFirst).toHaveLength(30);
    for (const [name, summary] of paragraphFirst) same(`${BOM}${summary}`, cites, name);
  });

  it("(나) at a two-line paragraph's second line: the result without it", () => {
    // The first line in bold: a link GFM finds in decoded text later in the paragraph (M) leaves a plain first line's
    // marker no place, and the line goes (with or without the U+FEFF) — in bold it stays, so every case has two lines.
    const FIRST = "**앞이에요[1].**";
    for (const [name, summary] of paragraphFirst) {
      const r = same(`${FIRST}\n${BOM}${summary}`, cites, name);
      expect(r.body.startsWith(`## 요약\n\n${FIRST}\n`), name).toBe(true);
      expect(r.plain.startsWith("앞이에요.\n"), name).toBe(true);
    }
  });

  it("C9 · a list after a blank line begun with U+FEFF: its items joined as without it, at 1,500 characters too", () => {
    const cases = [
      ["- 가[1].", "- 나[1]."],
      ["1. 가[1].", "2. 나[1]."],
      ["- 가[1].", `- ${"나".repeat(1496)}[1].`],
    ] as const;
    for (const [first, second] of cases)
      expect(same(`${first}\n\n${BOM}${second}`, cites, second).body, second).toContain(
        `${first}\n${second}`,
      );
    // Exactly 1,500 characters: whole.
    expect(report(`- 가[1].\n\n${BOM}- ${"나".repeat(1496)}[1].`).preview).toEqual({
      text: `가.\n${"나".repeat(1496)}.`,
      cut: false,
    });
  });

  /**
   * [where, the summary with a run `b` of U+FEFF put in, its body cleaned without them, its count of removed sentences,
   * its preview], each read for 0–3 U+FEFF: the same body, count, numbers and preview as without them, none left (C3).
   */
  type Case = [string, (b: string) => string, string, number, string];
  const compare = (cases: readonly Case[], c: ReadonlyMap<number, ReportCitation> = cites) => {
    for (const [where, summary, body, removed, shows] of cases)
      for (const k of [0, 1, 2, 3]) {
        const name = `${where} · ${k}`;
        const r = same(summary(BOM.repeat(k)), c, name);
        expect(r.body, name).toBe(`## 요약\n\n${body}\n\n## 다음\n\n본문[1].`);
        expect(r.removed, name).toBe(removed);
        expect(r.preview, name).toEqual({ text: shows, cut: false });
      }
  };

  it("C3·C9 · 0–3 U+FEFF before, among or after a line's markers: the result without them", () => {
    // #370 review 2: two U+FEFF before `1.` lost the number and counted it.
    compare([
      ["before a number", (b) => `${b}1. 첫째예요[1].`, "1. 첫째예요[1].", 0, "첫째예요."],
      [
        "before a number, a sentence without a marker first",
        (b) => `${b}1. 첫째예요. 둘째예요[1].`,
        "1. 둘째예요[1].",
        1,
        "둘째예요.",
      ],
      ["before a bullet", (b) => `${b}- 항목이에요[1].`, "- 항목이에요[1].", 0, "항목이에요."],
      [
        "before a bullet, a sentence without a marker first",
        (b) => `${b}- 첫째예요. 둘째예요[1].`,
        "- 둘째예요[1].",
        1,
        "둘째예요.",
      ],
      [
        "a list's second line",
        (b) => `1. 첫째예요[1].\n${b}2. 둘째예요[1].`,
        "1. 첫째예요[1].\n2. 둘째예요[1].",
        0,
        "첫째예요.\n둘째예요.",
      ],
      [
        "a paragraph's second line",
        (b) => `**앞이에요[1].**\n${b}2. 둘째예요. 셋째예요[1].`,
        "**앞이에요[1].**\n2. 셋째예요[1].",
        1,
        "앞이에요.\n2. 셋째예요.",
      ],
      // Taken out before anything else is read: between a CR and its LF it leaves one line break, as without it.
      [
        "between a CR and its LF",
        (b) => `앞이에요[1].\r${b}\n둘째예요[1].`,
        "앞이에요[1].\n둘째예요[1].",
        0,
        "앞이에요.\n둘째예요.",
      ],
      ["after spaces", (b) => `  ${b}1. 첫째예요[1].`, "  1. 첫째예요[1].", 0, "첫째예요."],
      [
        "after a quote's marker, a number",
        (b) => `> ${b}1. 첫째예요. 둘째예요[1].`,
        "> 1. 둘째예요[1].",
        1,
        "둘째예요.",
      ],
      [
        "after a quote's marker, a bullet",
        (b) => `> ${b}- 첫째예요. 둘째예요[1].`,
        "> - 둘째예요[1].",
        1,
        "둘째예요.",
      ],
      [
        "between a number and its space",
        (b) => `1.${b} 첫째예요. 둘째예요[1].`,
        "1. 둘째예요[1].",
        1,
        "둘째예요.",
      ],
      [
        "between a bullet and its space",
        (b) => `-${b} 첫째예요. 둘째예요[1].`,
        "- 둘째예요[1].",
        1,
        "둘째예요.",
      ],
      ["after a bullet's space", (b) => `- ${b}첫째예요. 둘째예요[1].`, "- 둘째예요[1].", 1, "둘째예요."],
    ]);
  });

  it("C3 · 0–3 U+FEFF between sentences and beside a removed one: the spaces tidied as without them", () => {
    compare([
      [
        "between two sentences",
        (b) => `앞이에요[1]. ${b}둘째예요[1].`,
        "앞이에요[1]. 둘째예요[1].",
        0,
        "앞이에요. 둘째예요.",
      ],
      [
        "before a removed sentence",
        (b) => `앞이에요[1]. ${b}첫째예요. 둘째예요[1].`,
        "앞이에요[1]. 둘째예요[1].",
        1,
        "앞이에요. 둘째예요.",
      ],
      [
        "after a removed sentence",
        (b) => `앞이에요[1]. 첫째예요.${b} 둘째예요[1].`,
        "앞이에요[1]. 둘째예요[1].",
        1,
        "앞이에요. 둘째예요.",
      ],
      [
        "on both sides of a removed sentence",
        (b) => `앞이에요[1]. ${b}첫째예요.${b} 둘째예요[1].`,
        "앞이에요[1]. 둘째예요[1].",
        1,
        "앞이에요. 둘째예요.",
      ],
      [
        "before a removed sentence at the line's end",
        (b) => `앞이에요[1]. ${b}첫째예요.`,
        "앞이에요[1].",
        1,
        "앞이에요.",
      ],
      [
        "after a removed sentence at the line's end",
        (b) => `앞이에요[1]. 첫째예요.${b}`,
        "앞이에요[1].",
        1,
        "앞이에요.",
      ],
      [
        "before a removed sentence and a closing mark",
        (b) => `**앞이에요[1]. ${b}첫째예요.** 둘째예요[1].`,
        "**앞이에요[1].** 둘째예요[1].",
        1,
        "앞이에요. 둘째예요.",
      ],
      [
        "after an opening mark and a removed sentence",
        (b) => `앞이에요[1]. **첫째예요. ${b}둘째예요[1].**`,
        "앞이에요[1]. **둘째예요[1].**",
        1,
        "앞이에요. 둘째예요.",
      ],
    ]);
  });

  it("C3 · 0–3 U+FEFF where a removal meets an emphasis mark run: the result without them", () => {
    // #370 review 3: an opening `**` before `(` was taken for a closing one, and `***` was split.
    compare([
      [
        "a removed sentence, then an opening mark",
        (b) => `앞이에요[1]. 근거 없음.${b} **수출이에요[1].**`,
        "앞이에요[1].**수출이에요[1].**",
        1,
        "앞이에요.수출이에요.",
      ],
      [
        "a removed sentence, then an opening mark and a bracket",
        (b) => `근거 없음.${b} **(수출)[1].**`,
        "**(수출)[1].**",
        1,
        "(수출).",
      ],
      [
        "a removed sentence, then an opening mark and a quote",
        (b) => `앞이에요[1]. 근거 없음.${b} **“수출”[1].**`,
        "앞이에요[1].**“수출”[1].**",
        1,
        "앞이에요.“수출”.",
      ],
      [
        "before a removed sentence, then a nested opening run",
        (b) => `가[1]. ${b}누락. ***다[1].***`,
        "가[1].***다[1].***",
        1,
        "가.다.",
      ],
      [
        "before a removed sentence that ends a nested run",
        (b) => `***다예요[1]. ${b}누락이에요.*** 뒤예요[1].`,
        "***다예요[1].*** 뒤예요[1].",
        1,
        "다예요. 뒤예요.",
      ],
    ]);
  });

  it("C3 · 0–3 U+FEFF the review 4 found: among citation markers, at the body's start, by emphasis", () => {
    compare([
      ["between markers, the first unverified", (b) => `수입. [2] ${b} [1]`, "수입. [1]", 0, "수입."],
      [
        "in a nested strong at a strikethrough's end",
        (b) => `~~나[1]. **다[1]. ${b}누락.** 라[1].~~`,
        "~~나[1]. **다[1].** 라[1].~~",
        1,
        "나. 다. 라.",
      ],
      [
        "where a strong closes and a strikethrough opens",
        (b) => `가[1]. **다[1]. ${b}누락.**~~끝[1].~~`,
        "가[1]. **다[1].**~~끝[1].~~",
        1,
        "가. 다.끝.",
      ],
      [
        "after two removed sentences at a strong's start",
        (b) => `앞[1]. **누락. 둘. ${b}확인[1].**`,
        "앞[1]. **확인[1].**",
        2,
        "앞. 확인.",
      ],
    ]);
    compare(
      [
        [
          "between markers, both verified, a sentence without one after",
          (b) => `수입. [1] ${b} [2] 수출.`,
          "수입. [1][2]",
          1,
          "수입.",
        ],
        [
          "between markers, both verified, before the period",
          (b) => `수입[1] ${b} [2].`,
          "수입[1][2].",
          0,
          "수입.",
        ],
      ],
      both,
    );
    // At the body's start, before a space: the space goes as without the U+FEFF, and the U+FEFF too.
    for (const k of [0, 1, 2, 3]) {
      const r = cleanReport(`${BOM.repeat(k)} 앞[1].\n\n## 요약\n\n요약이에요[1].`, cites);
      expect(r, `${k}`).toEqual({
        body: "앞[1].\n\n## 요약\n\n요약이에요[1].",
        removed: 0,
        numbering: [{ from: 1, to: 1 }],
      });
    }
  });

  it("C3 · 0–3 U+FEFF the review 5 found: in the summary's heading, after other spaces, in deep emphasis", () => {
    for (const k of [0, 1, 2, 3]) {
      const b = BOM.repeat(k);
      // The summary's heading with its U+FEFF — in its word, before its markers, among them, after them (#370 review 7):
      // the heading of the text without them, so the section is found.
      for (const [head, c] of [
        [`## 요${b}약 [1]`, cites],
        [`## 요약 ${b}[1]`, cites],
        [`## 요약 [1] ${b} [2]`, both],
        [`## 요약 [1] ${b}`, cites],
      ] as const) {
        const text = `${head}\n\n앞[1].\n\n## 다음\n\n본문[1].`;
        const r = cleanReport(text, c);
        expect(r, `${head} · ${k}`).toEqual(cleanReport(text.split(BOM).join(""), c));
        expect(r.body.includes(BOM), `${head} · ${k}`).toBe(false);
        expect(summaryOf(r.body), `${head} · ${k}`).toBe("앞.");
      }
    }
    // Before a marker, any of #242's spaces goes with it: 1,500 characters, whole.
    for (const sp of [0x20, 0x85, 0xa0, 0x3000].map((c) => String.fromCharCode(c))) {
      const r = same(`${"가".repeat(1498)}${sp}${BOM}[1].`, cites, `${sp.charCodeAt(0)}`);
      expect(r.body, `${sp.charCodeAt(0)}`).toContain(`${"가".repeat(1498)}${sp}[1].`);
      expect(r.preview, `${sp.charCodeAt(0)}`).toEqual({ text: `${"가".repeat(1498)}.`, cut: false });
    }
    // Strong nested 8, 9 and 12 deep.
    const deep = (levels: number): Case => {
      const m = "**".repeat(levels);
      return [
        `strong ${levels} deep`,
        (b) => `앞[1]. ${m}다[1]. ${b}누락.${m} 뒤[1].`,
        `앞[1]. ${m}다[1].${m} 뒤[1].`,
        1,
        "앞. 다. 뒤.",
      ];
    };
    compare([deep(8), deep(9), deep(12)]);
  });

  it("C3 · 0–3 U+FEFF the review 6 found: by a citation marker before a link or a closing mark", () => {
    for (const sp of [0x20, 0x85, 0xa0, 0x3000].map((c) => String.fromCharCode(c))) {
      const name = `U+${sp.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
      compare([
        [
          `${name} before a marker and a www. link`,
          (b) => `가${sp}${b}[1]www.example.org`,
          `가${sp}[1]www.example.org`,
          0,
          "가www.example.org",
        ],
      ]);
      compare(
        [
          [
            `${name} before a marker and a closing mark`,
            (b) => `가 *나 **다${sp}${b}[1]*[2].*`,
            `가 *나 **다${sp}[1]*[2].*`,
            0,
            "가 나 **다.*",
          ],
        ],
        both,
      );
      // At 1,500 characters, the link after the marker: whole.
      expect(same(`${"가".repeat(1484)}${sp}${BOM}[1]www.example.org`, cites, name).preview, name).toEqual({
        text: `${"가".repeat(1484)}www.example.org`,
        cut: false,
      });
    }
  });

  it("C3·C9 · 0–3 U+FEFF the review 7 found: by a list's or a heading's first marker, among markers, by a reference", () => {
    // Put back, each of these changed what the parser read (a list became a paragraph, a heading words, a strong an
    // emphasis) or what the preview counted (#370 review 7) — taken out, each is the text without it.
    compare([
      [
        "before a bullet item's first marker",
        (b) => `- ${b}[1]수출 증가.`,
        "- [1]수출 증가.",
        0,
        "수출 증가.",
      ],
      [
        "before a numbered item's first marker",
        (b) => `1. ${b}[1]수출 증가.\n2. 수입[1].`,
        "1. [1]수출 증가.\n2. 수입[1].",
        0,
        "수출 증가.\n수입.",
      ],
      ["after a space written as a reference", (b) => `가&nbsp; ${b}[1].`, "가&nbsp; [1].", 0, "가."],
      [
        "after U+0085 by a strong's closing mark",
        (b) => `가 **나*\u0085${b}[1]**.`,
        "가 **나*\u0085[1]**.",
        0,
        "가 나*.",
      ],
    ]);
    compare(
      [
        [
          "between a line's first markers",
          (b) => `[1] ${b} [2]수출 증가.`,
          "[1][2]수출 증가.",
          0,
          "수출 증가.",
        ],
        [
          "between a heading's first markers",
          (b) => `### [1] ${b} [2]수출 증가.\n\n본문이에요[1].`,
          "### [1][2]수출 증가.\n\n본문이에요[1].",
          0,
          "수출 증가.\n본문이에요.",
        ],
        ["between markers in a strong", (b) => `가 **[1] ${b} [2]**.`, "가 **[1][2]**.", 0, "가."],
      ],
      both,
    );
    // At the preview's limit: the counts of the text without them (1,500 characters, whole — it was cut, or the other
    // way round).
    const g = (n: number) => "가".repeat(n);
    for (const [summary, c, shows] of [
      [`- ${BOM}[1]${g(1498)}.`, cites, `${g(1498)}.`],
      [`${g(1498)}&nbsp; ${BOM}[1].`, cites, `${g(1498)}.`],
      [`${g(1498)} **[1] ${BOM} [2]**.`, both, `${g(1498)}.`],
      [`[1] ${BOM} [2]${g(1499)}.`, both, `${g(1499)}.`],
    ] as const)
      expect(same(summary, c).preview, summary.slice(0, 12)).toEqual({ text: shows, cut: false });
  });

  it("C5 · one line as long as the writer's output allows: cleaned as before, its U+FEFF taken out", () => {
    // 130,009 characters on one line (#370 review 5: the positions overflowed an argument list).
    const line = `${"a".repeat(130000)} test[1].`;
    const result = { body: line, removed: 0, numbering: [{ from: 1, to: 1 }] };
    expect(cleanReport(line, cites)).toEqual(result);
    expect(cleanReport(`${"a".repeat(65000)}${BOM}${"a".repeat(65000)} ${BOM}test[1].`, cites)).toEqual(
      result,
    );
  });

  it("C3·C9 · 0–3 U+FEFF in nested list markers on one line: read from the innermost, as without them", () => {
    // Without the U+FEFF the line is a nested list, read from its innermost item as #242 reads one (`- 1. …` keeps
    // `1. …`; #370 review 2: the number was taken for a sentence).
    compare([
      ["between the markers", (b) => `- ${b}1. 첫째예요[1].`, "1. 첫째예요[1].", 0, "첫째예요."],
      [
        "between the markers, a sentence without a marker first",
        (b) => `- ${b}1. 첫째예요. 둘째예요[1].`,
        "1. 둘째예요[1].",
        1,
        "둘째예요.",
      ],
      ["between two bullets", (b) => `- ${b}- 항목이에요[1].`, "- 항목이에요[1].", 0, "항목이에요."],
      ["before the outer marker", (b) => `${b}- 1. 첫째예요[1].`, "1. 첫째예요[1].", 0, "첫째예요."],
      [
        "between the markers, in a quote",
        (b) => `> - ${b}1. 첫째예요[1].`,
        "1. 첫째예요[1].",
        0,
        "첫째예요.",
      ],
      [
        "between the inner number and its space",
        (b) => `- 1.${b} 첫째예요[1].`,
        "1. 첫째예요[1].",
        0,
        "첫째예요.",
      ],
    ]);
  });

  it("C9 · after a blank line, items begun with U+FEFF join the item before as without them", () => {
    for (const k of [0, 1, 2, 3]) {
      const b = BOM.repeat(k);
      let r = same(`${b}1. 첫째예요[1].\n\n2. 둘째예요[1].`);
      expect(r.body, `${k}`).toBe("## 요약\n\n1. 첫째예요[1].\n2. 둘째예요[1].\n\n## 다음\n\n본문[1].");
      expect(r.removed, `${k}`).toBe(0);
      expect(r.preview, `${k}`).toEqual({ text: "첫째예요.\n둘째예요.", cut: false });
      r = same(`${b}- 가[1].\n\n${b}- 나[1].`);
      expect(r.body, `${k}`).toBe("## 요약\n\n- 가[1].\n- 나[1].\n\n## 다음\n\n본문[1].");
      expect(r.removed, `${k}`).toBe(0);
      expect(r.preview, `${k}`).toEqual({ text: "가.\n나.", cut: false });
    }
  });

  it("the body's first paragraph, before any heading: its U+FEFF taken out too", () => {
    const text = "앞 문단이에요[1].\n\n## 요약\n\n요약이에요[1].\n\n## 다음\n\n본문[1].";
    expect(cleanReport(`${BOM}${text}`, cites)).toEqual({
      body: text,
      removed: 0,
      numbering: [{ from: 1, to: 1 }],
    });
  });
});
