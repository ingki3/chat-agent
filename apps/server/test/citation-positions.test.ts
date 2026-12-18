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

  it("(가) at the first paragraph's start: the U+FEFF exactly there in the body; the same count, plain text and preview", () => {
    expect(paragraphFirst).toHaveLength(30);
    for (const [name, summary] of paragraphFirst) {
      const plain = report(summary);
      const r = report(`${BOM}${summary}`);
      expect(r.body, name).toBe(plain.body.replace("## 요약\n\n", `## 요약\n\n${BOM}`));
      expect(r.removed, name).toBe(plain.removed);
      expect(r.numbering, name).toEqual(plain.numbering);
      // At its block's start it is the parser's byte order mark: in no preview, never counted.
      expect(r.plain, name).toBe(plain.plain);
      expect(r.preview, name).toEqual(plain.preview);
    }
  });

  it("(나) at a two-line paragraph's second line: the U+FEFF exactly there in the body and the preview, counted", () => {
    // The first line in bold: a link GFM finds in decoded text later in the paragraph (M) leaves a plain first line's
    // marker no place, and the line goes (with or without the U+FEFF) — in bold it stays, so every case has two lines.
    const FIRST = "**앞이에요[1].**";
    for (const [name, summary] of paragraphFirst) {
      const plain = report(`${FIRST}\n${summary}`);
      const r = report(`${FIRST}\n${BOM}${summary}`);
      expect(plain.body.startsWith(`## 요약\n\n${FIRST}\n`), name).toBe(true);
      expect(r.body, name).toBe(plain.body.replace(`## 요약\n\n${FIRST}\n`, `## 요약\n\n${FIRST}\n${BOM}`));
      expect(r.removed, name).toBe(plain.removed);
      expect(r.numbering, name).toEqual(plain.numbering);
      expect(plain.plain.startsWith("앞이에요.\n"), name).toBe(true);
      const expected = plain.plain.replace("앞이에요.\n", `앞이에요.\n${BOM}`);
      expect(r.plain, name).toBe(expected);
      // The preview counts it: whole when it fits, else the whole sentences that fit — the same text, U+FEFF and all.
      expect(r.preview, name).toEqual(previewOf(expected, RESEARCH_LIMITS.summaryChars));
      if (r.preview.cut) expect(expected.startsWith(r.preview.text), name).toBe(true);
      else expect(r.preview.text, name).toBe(expected);
    }
  });

  it("C9 · a list after a blank line begun with U+FEFF stays its own block: the same preview, at 1,500 characters too", () => {
    const cases = [
      ["- 가[1].", "- 나[1]."],
      ["1. 가[1].", "2. 나[1]."],
      ["- 가[1].", `- ${"나".repeat(1496)}[1].`],
    ] as const;
    for (const [first, second] of cases) {
      const plain = report(`${first}\n\n${second}`);
      const r = report(`${first}\n\n${BOM}${second}`);
      // Without it the items join as before (one line apart); with it the blank line stays, so it begins its block.
      expect(plain.body, second).toContain(`${first}\n${second}`);
      expect(r.body, second).toContain(`${first}\n\n${BOM}${second}`);
      expect(r.removed, second).toBe(plain.removed);
      expect(r.plain, second).toBe(plain.plain);
      expect(r.preview, second).toEqual(plain.preview);
    }
    // Exactly 1,500 characters: whole on both sides (the U+FEFF is no character of the preview).
    expect(report(`- 가[1].\n\n${BOM}- ${"나".repeat(1496)}[1].`).preview).toEqual({
      text: `가.\n${"나".repeat(1496)}.`,
      cut: false,
    });
  });

  /**
   * [where, the summary with a run `b` of U+FEFF put in, its cleaned body, its count of removed sentences, its preview
   * for `k` of them], each read for 0–3 U+FEFF: the body is the body without them, with them in place; the count and
   * the numbers are the same (C3). The preview is what the screen shows: one U+FEFF at a block's start is the parser's
   * byte order mark; any other is a character, kept and counted, and a marker after it is words.
   */
  type Placed = [string, (b: string) => string, (b: string) => string, number, (k: number) => string];
  const compare = (cases: readonly Placed[], c: ReadonlyMap<number, ReportCitation> = cites) => {
    for (const [where, summary, body, removed, shows] of cases) {
      const plain = report(summary(""), c);
      for (const k of [0, 1, 2, 3]) {
        const name = `${where} · ${k}`;
        const r = report(summary(BOM.repeat(k)), c);
        expect(r.body, name).toBe(`## 요약\n\n${body(BOM.repeat(k))}\n\n## 다음\n\n본문[1].`);
        expect(r.removed, name).toBe(removed);
        expect(r.numbering, name).toEqual(plain.numbering);
        expect(r.preview, name).toEqual({ text: shows(k), cut: false });
      }
    }
  };

  it("C3·C9 · 0–3 U+FEFF before, among or after a line's markers: the body as without, them in place", () => {
    // The markers are read as without the run — no number is a sentence of its own (#370 review 2: two U+FEFF
    // before `1.` lost the number and counted it).
    compare([
      [
        "before a number",
        (b) => `${b}1. 첫째예요[1].`,
        (b) => `${b}1. 첫째예요[1].`,
        0,
        (k) => (k <= 1 ? "첫째예요." : `${BOM.repeat(k - 1)}1. 첫째예요.`),
      ],
      [
        "before a number, a sentence without a marker first",
        (b) => `${b}1. 첫째예요. 둘째예요[1].`,
        (b) => `${b}1. 둘째예요[1].`,
        1,
        (k) => (k <= 1 ? "둘째예요." : `${BOM.repeat(k - 1)}1. 둘째예요.`),
      ],
      [
        "before a bullet",
        (b) => `${b}- 항목이에요[1].`,
        (b) => `${b}- 항목이에요[1].`,
        0,
        (k) => (k <= 1 ? "항목이에요." : `${BOM.repeat(k - 1)}- 항목이에요.`),
      ],
      [
        "before a bullet, a sentence without a marker first",
        (b) => `${b}- 첫째예요. 둘째예요[1].`,
        (b) => `${b}- 둘째예요[1].`,
        1,
        (k) => (k <= 1 ? "둘째예요." : `${BOM.repeat(k - 1)}- 둘째예요.`),
      ],
      [
        "a list's second line",
        (b) => `1. 첫째예요[1].\n${b}2. 둘째예요[1].`,
        (b) => `1. 첫째예요[1].\n${b}2. 둘째예요[1].`,
        0,
        (k) => (k === 0 ? "첫째예요.\n둘째예요." : `첫째예요.\n${BOM.repeat(k)}2. 둘째예요.`),
      ],
      [
        "a paragraph's second line",
        (b) => `**앞이에요[1].**\n${b}2. 둘째예요. 셋째예요[1].`,
        (b) => `**앞이에요[1].**\n${b}2. 셋째예요[1].`,
        1,
        (k) => `앞이에요.\n${BOM.repeat(k)}2. 셋째예요.`,
      ],
      [
        "after spaces",
        (b) => `  ${b}1. 첫째예요[1].`,
        (b) => `  ${b}1. 첫째예요[1].`,
        0,
        (k) => (k === 0 ? "첫째예요." : `${BOM.repeat(k)}1. 첫째예요.`),
      ],
      [
        "after a quote's marker, a number",
        (b) => `> ${b}1. 첫째예요. 둘째예요[1].`,
        (b) => `> ${b}1. 둘째예요[1].`,
        1,
        (k) => (k === 0 ? "둘째예요." : `${BOM.repeat(k)}1. 둘째예요.`),
      ],
      [
        "after a quote's marker, a bullet",
        (b) => `> ${b}- 첫째예요. 둘째예요[1].`,
        (b) => `> ${b}- 둘째예요[1].`,
        1,
        (k) => (k === 0 ? "둘째예요." : `${BOM.repeat(k)}- 둘째예요.`),
      ],
      [
        "between a number and its space",
        (b) => `1.${b} 첫째예요. 둘째예요[1].`,
        (b) => `1.${b} 둘째예요[1].`,
        1,
        (k) => (k === 0 ? "둘째예요." : `1.${BOM.repeat(k)} 둘째예요.`),
      ],
      [
        "between a bullet and its space",
        (b) => `-${b} 첫째예요. 둘째예요[1].`,
        (b) => `-${b} 둘째예요[1].`,
        1,
        (k) => (k === 0 ? "둘째예요." : `-${BOM.repeat(k)} 둘째예요.`),
      ],
      [
        "after a bullet's space",
        (b) => `- ${b}첫째예요. 둘째예요[1].`,
        (b) => `- ${b}둘째예요[1].`,
        1,
        (k) => `${BOM.repeat(k)}둘째예요.`,
      ],
    ]);
  });

  it("C3 · 0–3 U+FEFF between sentences and beside a removed one: the spaces tidied as without them", () => {
    // A U+FEFF is no character to the tidying a removal leaves (#370 review 2): it is stepped over and kept in place.
    compare([
      [
        "between two sentences",
        (b) => `앞이에요[1]. ${b}둘째예요[1].`,
        (b) => `앞이에요[1]. ${b}둘째예요[1].`,
        0,
        (k) => `앞이에요. ${BOM.repeat(k)}둘째예요.`,
      ],
      [
        "before a removed sentence",
        (b) => `앞이에요[1]. ${b}첫째예요. 둘째예요[1].`,
        (b) => `앞이에요[1]. ${b}둘째예요[1].`,
        1,
        (k) => `앞이에요. ${BOM.repeat(k)}둘째예요.`,
      ],
      [
        "after a removed sentence",
        (b) => `앞이에요[1]. 첫째예요.${b} 둘째예요[1].`,
        (b) => `앞이에요[1]. ${b}둘째예요[1].`,
        1,
        (k) => `앞이에요. ${BOM.repeat(k)}둘째예요.`,
      ],
      [
        "on both sides of a removed sentence",
        (b) => `앞이에요[1]. ${b}첫째예요.${b} 둘째예요[1].`,
        (b) => `앞이에요[1]. ${b}${b}둘째예요[1].`,
        1,
        (k) => `앞이에요. ${BOM.repeat(2 * k)}둘째예요.`,
      ],
      [
        "before a removed sentence at the line's end",
        (b) => `앞이에요[1]. ${b}첫째예요.`,
        (b) => `앞이에요[1].${b}`,
        1,
        (k) => `앞이에요.${BOM.repeat(k)}`,
      ],
      [
        "after a removed sentence at the line's end",
        (b) => `앞이에요[1]. 첫째예요.${b}`,
        (b) => `앞이에요[1].${b}`,
        1,
        (k) => `앞이에요.${BOM.repeat(k)}`,
      ],
      // Against an emphasis mark the removal brings it to, the U+FEFF goes to the mark's outer side: to the parser it
      // is a space, and the mark would no longer close or open. What the screen shows is the same as with it in place.
      [
        "before a removed sentence and a closing mark",
        (b) => `**앞이에요[1]. ${b}첫째예요.** 둘째예요[1].`,
        (b) => `**앞이에요[1].**${b} 둘째예요[1].`,
        1,
        (k) => `앞이에요.${BOM.repeat(k)} 둘째예요.`,
      ],
      [
        "after an opening mark and a removed sentence",
        (b) => `앞이에요[1]. **첫째예요. ${b}둘째예요[1].**`,
        (b) => `앞이에요[1]. ${b}**둘째예요[1].**`,
        1,
        (k) => `앞이에요. ${BOM.repeat(k)}둘째예요.`,
      ],
    ]);
  });

  it("C3 · 0–3 U+FEFF where a removal meets an emphasis mark run: outside the run, as the parser reads it", () => {
    // Whether a run opens or closes is the parser's emphasis, the whole run (#370 review 3: an opening `**` before `(`
    // was taken for a closing one, and `***` was split): the U+FEFF goes before an opening run, after a closing one.
    compare([
      [
        "a removed sentence, then an opening mark",
        (b) => `앞이에요[1]. 근거 없음.${b} **수출이에요[1].**`,
        (b) => `앞이에요[1].${b}**수출이에요[1].**`,
        1,
        (k) => `앞이에요.${BOM.repeat(k)}수출이에요.`,
      ],
      [
        "a removed sentence, then an opening mark and a bracket",
        (b) => `근거 없음.${b} **(수출)[1].**`,
        (b) => `${b}**(수출)[1].**`,
        1,
        (k) => (k <= 1 ? "(수출)." : `${BOM.repeat(k - 1)}(수출).`),
      ],
      [
        "a removed sentence, then an opening mark and a quote",
        (b) => `앞이에요[1]. 근거 없음.${b} **“수출”[1].**`,
        (b) => `앞이에요[1].${b}**“수출”[1].**`,
        1,
        (k) => `앞이에요.${BOM.repeat(k)}“수출”.`,
      ],
      [
        "before a removed sentence, then a nested opening run",
        (b) => `가[1]. ${b}누락. ***다[1].***`,
        (b) => `가[1].${b}***다[1].***`,
        1,
        (k) => `가.${BOM.repeat(k)}다.`,
      ],
      [
        "before a removed sentence that ends a nested run",
        (b) => `***다예요[1]. ${b}누락이에요.*** 뒤예요[1].`,
        (b) => `***다예요[1].***${b} 뒤예요[1].`,
        1,
        (k) => `다예요.${BOM.repeat(k)} 뒤예요.`,
      ],
    ]);
  });

  it("C3 · 0–3 U+FEFF the review 4 found: among citation markers, at the body's start, by emphasis", () => {
    // Cleaned without the U+FEFF and put back (#370 review 4): a run of markers stays one run, the U+FEFF before it and
    // the spaces before it (review 6);
    // against an emphasis mark run at any depth, on its outer side; spaces trimmed as without it.
    compare([
      [
        "between markers, the first unverified",
        (b) => `수입. [2] ${b} [1]`,
        (b) => `수입.${b} [1]`,
        0,
        (k) => `수입.${BOM.repeat(k)}`,
      ],
      [
        "in a nested strong at a strikethrough's end",
        (b) => `~~나[1]. **다[1]. ${b}누락.** 라[1].~~`,
        (b) => `~~나[1]. **다[1].**${b} 라[1].~~`,
        1,
        (k) => `나. 다.${BOM.repeat(k)} 라.`,
      ],
      [
        "where a strong closes and a strikethrough opens",
        (b) => `가[1]. **다[1]. ${b}누락.**~~끝[1].~~`,
        (b) => `가[1]. **다[1].**${b}~~끝[1].~~`,
        1,
        (k) => `가. 다.${BOM.repeat(k)}끝.`,
      ],
      [
        "after two removed sentences at a strong's start",
        (b) => `앞[1]. **누락. 둘. ${b}확인[1].**`,
        (b) => `앞[1]. ${b}**확인[1].**`,
        2,
        (k) => `앞. ${BOM.repeat(k)}확인.`,
      ],
    ]);
    const both = new Map<number, ReportCitation>([
      [1, cites.get(1)!],
      [
        2,
        {
          n: 2,
          verified: true,
          kind: "web",
          title: "출처 2",
          url: "https://example.test/2",
          quote: "구절 2",
        },
      ],
    ]);
    compare(
      [
        [
          "between markers, both verified, a sentence without one after",
          (b) => `수입. [1] ${b} [2] 수출.`,
          (b) => `수입.${b} [1][2]`,
          1,
          (k) => `수입.${BOM.repeat(k)}`,
        ],
        [
          "between markers, both verified, before the period",
          (b) => `수입[1] ${b} [2].`,
          (b) => `수입${b}[1][2].`,
          0,
          (k) => `수입${BOM.repeat(k)}.`,
        ],
      ],
      both,
    );
    // At the body's start, before a space: the space goes as without the U+FEFF, the U+FEFF stays.
    for (const k of [0, 1, 2, 3]) {
      const r = cleanReport(`${BOM.repeat(k)} 앞[1].\n\n## 요약\n\n요약이에요[1].`, cites);
      expect(r.body, `${k}`).toBe(`${BOM.repeat(k)}앞[1].\n\n## 요약\n\n요약이에요[1].`);
      expect(r.removed, `${k}`).toBe(0);
    }
  });

  it("C3 · 0–3 U+FEFF the review 5 found: by a heading's markers, after other spaces, in deep emphasis", () => {
    const both = new Map<number, ReportCitation>([
      [1, cites.get(1)!],
      [
        2,
        {
          n: 2,
          verified: true,
          kind: "web",
          title: "출처 2",
          url: "https://example.test/2",
          quote: "구절 2",
        },
      ],
    ]);
    for (const k of [0, 1, 2, 3]) {
      const b = BOM.repeat(k);
      // The summary's heading keeps its markers, the U+FEFF after them: the section is still found (#370 review 5).
      expect(
        summaryOf(cleanReport(`## 요${b}약 [1]\n\n앞[1].\n\n## 다음\n\n본문[1].`, cites).body),
        `${k}`,
      ).toBe("앞.");
      expect(
        summaryOf(cleanReport(`## 요약 ${b}[1]\n\n앞[1].\n\n## 다음\n\n본문[1].`, cites).body),
        `${k}`,
      ).toBe("앞.");
      expect(
        summaryOf(cleanReport(`## 요약 [1] ${b} [2]\n\n앞[1].\n\n## 다음\n\n본문[1].`, both).body),
        `${k}`,
      ).toBe("앞.");
    }
    // Before a marker, any of #242's spaces goes with it, the U+FEFF before those spaces: 1,500 characters, whole.
    for (const sp of [0x20, 0x85, 0xa0, 0x3000].map((c) => String.fromCharCode(c))) {
      const r = report(`${"가".repeat(1498)}${sp}${BOM}[1].`);
      expect(r.body, `${sp.charCodeAt(0)}`).toContain(`${"가".repeat(1498)}${BOM}${sp}[1].`);
      expect(r.preview, `${sp.charCodeAt(0)}`).toEqual({ text: `${"가".repeat(1498)}${BOM}.`, cut: false });
    }
    // Strong nested 8, 9 and 12 deep: the U+FEFF after the whole closing run, however many marks it has.
    const deep = (levels: number): Placed => {
      const m = "**".repeat(levels);
      return [
        `strong ${levels} deep`,
        (b) => `앞[1]. ${m}다[1]. ${b}누락.${m} 뒤[1].`,
        (b) => `앞[1]. ${m}다[1].${m}${b} 뒤[1].`,
        1,
        (k) => `앞. 다.${BOM.repeat(k)} 뒤.`,
      ];
    };
    compare([deep(8), deep(9), deep(12)]);
  });

  it("C3 · 0–3 U+FEFF the review 6 found: by a citation marker before a link or a closing mark", () => {
    const both = new Map<number, ReportCitation>([
      [1, cites.get(1)!],
      [
        2,
        {
          n: 2,
          verified: true,
          kind: "web",
          title: "출처 2",
          url: "https://example.test/2",
          quote: "구절 2",
        },
      ],
    ]);
    // Before the spaces before a marker, never after it (#370 review 6): right after a marker, a U+FEFF (a space to the
    // parser) makes `www.` a link and the pieces of that text lose their places (the marker shows), or a mark after it
    // close another emphasis.
    for (const sp of [0x20, 0x85, 0xa0, 0x3000].map((c) => String.fromCharCode(c))) {
      const name = `U+${sp.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
      compare([
        [
          `${name} before a marker and a www. link`,
          (b) => `가${sp}${b}[1]www.example.org`,
          (b) => `가${b}${sp}[1]www.example.org`,
          0,
          (k) => `가${BOM.repeat(k)}www.example.org`,
        ],
      ]);
      compare(
        [
          [
            `${name} before a marker and a closing mark`,
            (b) => `가 *나 **다${sp}${b}[1]*[2].*`,
            (b) => `가 *나 **다${b}${sp}[1]*[2].*`,
            0,
            (k) => `가 나 **다${BOM.repeat(k)}.*`,
          ],
        ],
        both,
      );
      // At 1,500 characters, the link after the marker: whole (it was cut, the marker showing).
      expect(report(`${"가".repeat(1484)}${sp}${BOM}[1]www.example.org`).preview, name).toEqual({
        text: `${"가".repeat(1484)}${BOM}www.example.org`,
        cut: false,
      });
    }
  });

  it(
    "C3 · U+FEFF at the inner side of deep emphasis: each place's outer side found once",
    { timeout: 30000 },
    () => {
      // Depth and count grown together: the U+FEFF all at a closing run 400 and 800 deep, against the same text with them
      // before the opening run (nothing to move). At most 1.5 times that, plus 50 ms (#370 review 6: the walk was repeated
      // for every U+FEFF).
      const best = (t: string) => {
        let ms = Infinity;
        let body = "";
        for (let i = 0; i < 3; i++) {
          const t0 = performance.now();
          body = cleanReport(t, cites).body;
          ms = Math.min(ms, performance.now() - t0);
        }
        return { ms, body };
      };
      for (const [depth, count] of [
        [400, 40000],
        [800, 160000],
      ] as const) {
        const m = "**".repeat(depth);
        const run = BOM.repeat(count);
        const moved = best(`앞[1]. ${m}다[1]. ${run}누락.${m} 뒤[1].`);
        const still = best(`앞[1]. ${run}${m}다[1]. 누락.${m} 뒤[1].`);
        expect(moved.body, `${depth}`).toBe(`앞[1]. ${m}다[1].${m}${run} 뒤[1].`);
        expect(moved.ms, `${depth}`).toBeLessThan(1.5 * still.ms + 50);
      }
    },
  );

  it("C5 · one line as long as the writer's output allows: cleaned as before, with or without U+FEFF", () => {
    // 130,009 characters on one line (#370 review 5: the positions overflowed an argument list).
    const line = `${"a".repeat(130000)} test[1].`;
    expect(cleanReport(line, cites)).toEqual({ body: line, removed: 0, numbering: [{ from: 1, to: 1 }] });
    const r = cleanReport(`${"a".repeat(65000)}${BOM}${"a".repeat(65000)} ${BOM}test[1].`, cites);
    expect(r.body.split(BOM).join("")).toBe(line);
    expect(r.removed).toBe(0);
  });

  it("C3 · many U+FEFF on one long line: put back in time linear in the text", { timeout: 30000 }, () => {
    // 48,000 U+FEFF on a line of 144,000 characters: at most three times the time without them (#370 review 5; a
    // search or a rewrite per U+FEFF took 4.5 and 6 times). Six runs take about 2 s here, about 5 s on a CI runner
    // (over the 5 s default).
    const best = (t: string) => {
      let ms = Infinity;
      let body = "";
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        body = cleanReport(t, cites).body;
        ms = Math.min(ms, performance.now() - t0);
      }
      return { ms, body };
    };
    const without = best(`${"x ".repeat(48000)}끝[1].`);
    const marked = best(`${`x ${BOM}`.repeat(48000)}끝[1].`);
    expect(marked.body.split(BOM).join("")).toBe(without.body);
    expect(marked.ms).toBeLessThan(3 * without.ms + 50);
  });

  it("C3·C9 · 0–3 U+FEFF in nested list markers on one line: read from the innermost, as without them", () => {
    // Without the U+FEFF the line is a nested list, read from its innermost item as #242 reads one (`- 1. …` keeps
    // `1. …`); the U+FEFF stays where the line now begins (#370 review 2: the number was taken for a sentence).
    const number = (k: number, words: string) => (k <= 1 ? `${words}.` : `${BOM.repeat(k - 1)}1. ${words}.`);
    compare([
      [
        "between the markers",
        (b) => `- ${b}1. 첫째예요[1].`,
        (b) => `${b}1. 첫째예요[1].`,
        0,
        (k) => number(k, "첫째예요"),
      ],
      [
        "between the markers, a sentence without a marker first",
        (b) => `- ${b}1. 첫째예요. 둘째예요[1].`,
        (b) => `${b}1. 둘째예요[1].`,
        1,
        (k) => number(k, "둘째예요"),
      ],
      [
        "between two bullets",
        (b) => `- ${b}- 항목이에요[1].`,
        (b) => `${b}- 항목이에요[1].`,
        0,
        (k) => (k <= 1 ? "항목이에요." : `${BOM.repeat(k - 1)}- 항목이에요.`),
      ],
      [
        "before the outer marker",
        (b) => `${b}- 1. 첫째예요[1].`,
        (b) => `${b}1. 첫째예요[1].`,
        0,
        (k) => number(k, "첫째예요"),
      ],
      [
        "between the markers, in a quote",
        (b) => `> - ${b}1. 첫째예요[1].`,
        (b) => `${b}1. 첫째예요[1].`,
        0,
        (k) => number(k, "첫째예요"),
      ],
      [
        "between the inner number and its space",
        (b) => `- 1.${b} 첫째예요[1].`,
        (b) => `1.${b} 첫째예요[1].`,
        0,
        (k) => (k === 0 ? "첫째예요." : `1.${BOM.repeat(k)} 첫째예요.`),
      ],
    ]);
  });

  it("C9 · after a blank line an item joins the line before only if it is an item to the parser (one U+FEFF)", () => {
    for (const k of [0, 1, 2, 3]) {
      const b = BOM.repeat(k);
      // One U+FEFF is the parser's byte order mark: the items join (one line apart), as without it. After a second
      // the line is a paragraph — joined to it, an item numbered 2 would be its words; the blank line stays, and the
      // item stays an item.
      const join = k <= 1 ? "\n" : "\n\n";
      let r = report(`${b}1. 첫째예요[1].\n\n2. 둘째예요[1].`);
      expect(r.body, `${k}`).toBe(
        `## 요약\n\n${b}1. 첫째예요[1].${join}2. 둘째예요[1].\n\n## 다음\n\n본문[1].`,
      );
      expect(r.removed, `${k}`).toBe(0);
      expect(r.preview, `${k}`).toEqual({
        text: k <= 1 ? "첫째예요.\n둘째예요." : `${BOM.repeat(k - 1)}1. 첫째예요.\n둘째예요.`,
        cut: false,
      });
      r = report(`${b}- 가[1].\n\n- 나[1].`);
      expect(r.body, `${k}`).toBe(`## 요약\n\n${b}- 가[1].${join}- 나[1].\n\n## 다음\n\n본문[1].`);
      expect(r.removed, `${k}`).toBe(0);
      expect(r.preview, `${k}`).toEqual({
        text: k <= 1 ? "가.\n나." : `${BOM.repeat(k - 1)}- 가.\n나.`,
        cut: false,
      });
    }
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
