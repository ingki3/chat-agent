import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { citationMarkers, citationUnits, shownPieces, type MessagePart } from "@agentlee/shared";
import Markdown from "../src/chat/Markdown.js";
import { citationNote, missingUnits } from "../../server/src/citations/checker.js";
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

describe("#370: a chat answer whose block begins with a raw U+FEFF, on the screen (C8)", () => {
  const BOM = "\uFEFF";
  /** The answer with a verified source [1], as the server notes it and the screen draws it: chips and marks. */
  const observed = (text: string) => {
    const parts = [
      { type: "tool_call", id: "t", name: "web_fetch", input: {} },
      { type: "text", text },
    ] as unknown as MessagePart[];
    const note = citationNote("r", parts, {
      forRun: () => [
        {
          id: "r1",
          n: 1,
          status: "verified",
          sourceId: "s1",
          snippet: "통계 보고서 수치",
          source: {
            id: "s1",
            title: "분기 통계",
            site: "통계",
            url: "https://example.org/report",
            publishedAt: null,
          },
        },
      ],
    } as never)!;
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text,
        visual: true,
        cite: {
          numbers: new Set(note.markers.map((m) => m.n)),
          markers: note.markers,
          missing: note.missing,
          markId: "r",
          render: () => createElement("sup", { "data-chip": "yes" }),
        },
      }),
    );
    return { chips: (html.match(/data-chip/g) ?? []).length, html };
  };

  it("①②③: a chip at every `[1]` (2, 1, 1), no `[1]` left as text, no paragraph marked, no U+FEFF shown", () => {
    const cases: [string, number][] = [
      [`앞이에요[1].\n\n${BOM}수입[1]`, 2],
      [`${BOM}수입[1]`, 1],
      [`${BOM}## 제목\n\n본문[1].`, 1],
    ];
    for (const [text, chips] of cases) {
      const r = observed(text);
      expect(r.chips, text).toBe(chips);
      expect(r.html, text).not.toContain("[1]");
      expect(r.html, text).not.toContain("cite-missing");
      expect(r.html, text).not.toContain(BOM);
    }
  });
});

describe("#438: citations beside ranges written with one `~`", () => {
  const chip = (n: number) => `<sup data-chip="${n}"></sup>`;
  it.each([
    ["a paragraph", "평일 7~18시[1], 토 11~19시[2].", `평일 7~18시${chip(1)}, 토 11~19시${chip(2)}.`],
    ["a list's item", "- 약 10~20개, 30~40명이에요[1].", `<li>약 10~20개, 30~40명이에요${chip(1)}.</li>`],
    ["a table's cell", "| 시간 |\n|---|\n| 7~9시, 11~19시[1] |", `<td>7~9시, 11~19시${chip(1)}</td>`],
    [
      "beside struck text",
      "7~18시[1] ~~지움[2]~~ 11~19시[3].",
      `7~18시${chip(1)} <del>지움${chip(2)}</del> 11~19시${chip(3)}.`,
    ],
  ])("%s: each chip where it is written, nothing struck through by a range", (_, text, html) => {
    expect(screen(text)).toContain(html);
    expect(screen(text)).not.toContain("cite-missing");
  });

  it("the citation check reads the ranges as text: one piece, the marker at its place", () => {
    const text = "평일 7~18시, 토 11~19시[1].";
    const units = citationUnits(text);
    expect(citationMarkers(text, units).map((m) => [m.start, m.n])).toEqual([[text.indexOf("[1]"), 1]]);
    expect(shownPieces(text).map((p) => p.value)).toEqual([text]);
  });
});
