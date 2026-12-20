import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CITATION_UNBACKED_TEXT,
  FINANCE_DISCLAIMER,
  financeLabel,
  type CitationNotePart,
  type FinanceMeta,
  type FinanceNotePart,
  type PublicPart,
} from "@agentlee/shared";
import { markedRanges, Parts } from "../src/chat/Parts.js";
import { MissingToggle } from "../src/citations/CitationNote.js";
import { markEffect, marksReady, subscribeMarks } from "../src/citations/marks.js";
import { markerNumbers } from "../src/citations/markdown.js";
import { citationView } from "../src/citations/segments.js";
import { dataSourceViews, sourceNoteOf } from "../src/citations/source-note.js";

/**
 * The answer's one source note (#185): numbered citations (web, files) and recorded data sources (finance) shown in
 * one "출처" box, the disclaimer only with a finance source, and every stored note — old ones too — still drawn.
 */

const meta = (source: string, asOf: string, timeZone: string, delayed = false): FinanceMeta => ({
  source,
  asOf,
  timeZone,
  delayed,
  kind: delayed ? "intraday" : "close",
});
const yahoo = meta("Yahoo Finance", "2026-11-13T16:00:00-05:00", "America/New_York");
const naverLive = meta("네이버 증권", "2026-11-13T10:12:00+09:00", "Asia/Seoul", true);
const finance = (missing: FinanceNotePart["missing"] = []): FinanceNotePart => ({
  type: "finance_note",
  sources: [yahoo, naverLive].map((m) => ({ ...m, label: financeLabel(m) })),
  missing,
  disclaimer: FINANCE_DISCLAIMER,
});
const TEXT = "수출이 늘었어요[1].";
const citation: CitationNotePart = {
  type: "citation_note",
  citations: [
    {
      n: 1,
      status: "verified",
      sourceId: "s1",
      title: "수출 동향",
      site: "가나다 신문",
      url: "https://news.example/1",
      publishedAt: "2026-11-10T09:00:00+09:00",
      quote: "수출이 늘었다",
    },
  ],
  missing: [],
  markers: [{ n: 1, start: 7, end: 10 }],
};
const render = (parts: PublicPart[]) => renderToStaticMarkup(createElement(Parts, { parts }));
const count = (html: string, id: string) => html.split(`data-testid="${id}"`).length - 1;

describe("the answer's source note (#185)", () => {
  it("finance sources: each name with its as-of time next to it (delayed said), and the disclaimer", () => {
    expect(dataSourceViews(finance())).toEqual([
      expect.objectContaining({ name: "Yahoo Finance", asOf: "2026-11-13 16:00 ET 종가", delayed: false }),
      expect.objectContaining({
        name: "네이버 증권",
        asOf: "2026-11-13 10:12 KST 장중 (지연)",
        delayed: true,
      }),
    ]);
    const html = render([{ type: "text", text: "AAPL 349.8달러" }, finance()]);
    expect(count(html, "source-note")).toBe(1);
    expect(count(html, "source-data")).toBe(2);
    expect(html).toContain('data-testid="source-as-of">2026-11-13 10:12 KST 장중 (지연)<');
    expect(html).toContain('data-testid="citation-summary">출처 2개<');
    expect(html).toContain(FINANCE_DISCLAIMER);
    expect(html).not.toContain('data-testid="finance-missing"');
    // What the answer left out is a warning in the same box.
    expect(render([{ type: "text", text: "x" }, finance(["source", "as_of"])])).toContain(
      "출처·기준 시각이 빠진 부분이 있어",
    );
    expect(render([{ type: "text", text: "x" }, finance(["tool_meta"])])).toContain(
      "일부 숫자는 출처·기준 시각을 확인하지 못했어요",
    );
  });

  it("web citations alone: the same box, no disclaimer, no data rows", () => {
    const html = render([{ type: "text", text: TEXT }, citation]);
    expect(count(html, "source-note")).toBe(1);
    expect(html).toContain('data-testid="citation-summary">출처 1개 · 모두 확인됨<');
    expect(count(html, "source-data")).toBe(0);
    expect(html).not.toContain(FINANCE_DISCLAIMER);
  });

  it("both kinds in one answer (and old messages that stored both): one box, all sources counted", () => {
    const parts: PublicPart[] = [{ type: "text", text: TEXT }, finance(), citation];
    expect(sourceNoteOf(parts)).toMatchObject({ at: 1, citation, finance: finance() });
    const html = render(parts);
    expect(count(html, "source-note")).toBe(1);
    expect(html).toContain('data-testid="citation-summary">출처 3개 · 모두 확인됨<');
    // Folded: the verified citation is behind the summary, the time-sensitive data sources stay listed.
    expect(count(html, "citation-source")).toBe(0);
    expect(count(html, "source-data")).toBe(2);
    expect(html).toContain(FINANCE_DISCLAIMER);
  });

  it("an old finance note under an answer without tools (pre-#185 carry-over) still renders as stored", () => {
    const html = render([{ type: "text", text: "최대 2시간이에요." }, finance(["source", "as_of"])]);
    expect(count(html, "source-note")).toBe(1);
    expect(html).toContain("Yahoo Finance");
    expect(html).toContain(FINANCE_DISCLAIMER);
  });

  it('#256: a note with the disclaimer "" (the exchange rate alone) — data rows and the warning, no disclaimer', () => {
    const fx: FinanceNotePart = { ...finance(["source", "as_of"]), disclaimer: "" };
    const alone = render([{ type: "text", text: "GPU 서버 한 달 비용 1,000달러는 약 146만 원이에요." }, fx]);
    expect(count(alone, "source-note")).toBe(1);
    expect(count(alone, "source-data")).toBe(2);
    expect(count(alone, "source-as-of")).toBe(2);
    expect(count(alone, "finance-missing")).toBe(1);
    expect(count(alone, "source-disclaimer")).toBe(0);
    expect(alone).not.toContain(FINANCE_DISCLAIMER);
    // A numbered citation in the same box changes nothing about it.
    const both = render([{ type: "text", text: TEXT }, fx, citation]);
    expect(count(both, "source-note")).toBe(1);
    expect(count(both, "source-data")).toBe(2);
    expect(count(both, "source-disclaimer")).toBe(0);
    // No source, no warning and no disclaimer (a failed exchange-rate call, an answer without figures): no box.
    const none = render([
      { type: "text", text: "환율을 가져오지 못했어요." },
      { ...fx, sources: [], missing: [] },
    ]);
    expect(count(none, "source-note")).toBe(0);
  });

  it("an answer whose [n] cite nothing (unbacked): the marker flagged in the text, a notice, no source box", () => {
    const text = "최신 수출은 32% 증가했다[1].";
    const unbacked: CitationNotePart = {
      type: "citation_note",
      citations: [
        {
          n: 1,
          status: "unknown_source",
          sourceId: null,
          title: null,
          site: null,
          url: null,
          publishedAt: null,
          quote: null,
        },
      ],
      missing: [],
      markers: [{ n: 1, start: 15, end: 18 }],
      unbacked: true,
    };
    const html = render([{ type: "text", text }, unbacked]);
    expect(count(html, "source-note")).toBe(0);
    expect(count(html, "citation-summary")).toBe(0);
    expect(html).toContain(`data-testid="citation-unbacked">${CITATION_UNBACKED_TEXT}<`);
    // The marker is still a citation marker of the answer (drawn as a button once the markdown chunk is there —
    // e2e), and it reads as a failure: ⚠️, never "원문 구절 확인".
    expect([...markerNumbers(unbacked)]).toEqual([1]);
    expect(citationView(1, unbacked.citations[0])).toMatchObject({ ok: false, status: "unknown_source" });
    // With a finance part (a finance tool, made-up [n]): the finance box, with the notice in it, no citation rows.
    const both = render([{ type: "text", text }, finance(), unbacked]);
    expect(count(both, "source-note")).toBe(1);
    expect(count(both, "citation-unbacked")).toBe(1);
    expect(count(both, "citation-source")).toBe(0);
    expect(both).toContain('data-testid="citation-summary">출처 2개<');
  });

  it("#383 C5: an unbacked answer with two numbers — its one notice as before, no line for unlinked numbers", () => {
    const text = "최신 수출은 32% 증가했다[1]. 수입도 늘었다[2].";
    const unknown = (n: number) => ({
      n,
      status: "unknown_source" as const,
      sourceId: null,
      title: null,
      site: null,
      url: null,
      publishedAt: null,
      quote: null,
    });
    const unbacked: CitationNotePart = {
      type: "citation_note",
      citations: [unknown(1), unknown(2)],
      missing: [],
      markers: [
        { n: 1, start: 15, end: 18 },
        { n: 2, start: 27, end: 30 },
      ],
      unbacked: true,
    };
    const html = render([{ type: "text", text }, unbacked]);
    expect(count(html, "citation-unbacked")).toBe(1);
    expect(html).toContain(`data-testid="citation-unbacked">${CITATION_UNBACKED_TEXT}<`);
    expect(count(html, "citation-unlinked")).toBe(0);
    expect(count(html, "source-note")).toBe(0);
    // Its chips (drawn from these views once the markdown chunk is there) read the new words. The eleven-number
    // follow-up (C6 (b)) is drawn whole through `Parts` in parts.test.ts.
    for (const c of unbacked.citations)
      expect(citationView(c.n, c)).toMatchObject({ ok: false, label: "⚠️ 근거에 연결되지 않은 번호" });
  });

  it("#256 review 1: a finance note with nothing to show and an unbacked [1] — the notice once, no disclaimer", () => {
    const text = "환율을 가져오지 못했어요[1].";
    const unbacked: CitationNotePart = {
      type: "citation_note",
      citations: [
        {
          n: 1,
          status: "unknown_source",
          sourceId: null,
          title: null,
          site: null,
          url: null,
          publishedAt: null,
          quote: null,
        },
      ],
      missing: [],
      markers: [{ n: 1, start: 13, end: 16 }],
      unbacked: true,
    };
    // A refused exchange-rate call under an answer without figures: no source, no warning, no disclaimer.
    const empty: FinanceNotePart = { type: "finance_note", sources: [], missing: [], disclaimer: "" };
    const orders: PublicPart[][] = [
      [{ type: "text", text }, empty, unbacked],
      [{ type: "text", text }, unbacked, empty],
    ];
    for (const parts of orders) {
      const html = render(parts);
      expect(count(html, "citation-unbacked")).toBe(1);
      expect(count(html, "source-disclaimer")).toBe(0);
      // Nothing for a box: the notice alone, as for an answer without a finance part.
      expect(count(html, "source-note")).toBe(0);
    }
    // With the rate's source and as-of: the box, the notice in it, still no disclaimer.
    const withRate = render([{ type: "text", text }, { ...finance(), disclaimer: "" }, unbacked]);
    expect(count(withRate, "source-note")).toBe(1);
    expect(count(withRate, "citation-unbacked")).toBe(1);
    expect(count(withRate, "source-disclaimer")).toBe(0);
  });

  it("no note part: no box", () => {
    expect(sourceNoteOf([{ type: "text", text: "349.8달러 [1]" }])).toBeUndefined();
    expect(render([{ type: "text", text: "349.8달러" }])).not.toContain("source-note");
  });
});

describe("paragraphs without a citation (#202): one summary line, the paragraphs marked in the answer", () => {
  const parts = (missingOf: string[], texts: string[]): PublicPart[] => {
    const all = texts.join("");
    return [
      ...texts.map((t) => ({ type: "text" as const, text: t })),
      {
        ...citation,
        missing: missingOf.map((s) => ({ start: all.indexOf(s), end: all.indexOf(s) + s.length })),
        markers: [{ n: 1, start: all.indexOf("[1]"), end: all.indexOf("[1]") + 3 }],
      },
    ];
  };

  it("the note says how many — plain text until the marks are drawn (the button is e2e) — and never repeats their text", () => {
    const texts = [TEXT + "\n\n", "미국 수출 비중이 가장 컸어요.\n\n업계는 증가를 예상해요."];
    const html = render(parts(["미국 수출 비중이 가장 컸어요.", "업계는 증가를 예상해요."], texts));
    expect(count(html, "source-note")).toBe(1);
    // Server-rendered (no marks drawn yet — the renderer loads lazily): the count as text, no dead button.
    expect(html).toContain('<span data-testid="citation-missing-warning">⚠️ 출처 표시 없는 문단 2개</span>');
    expect(html).not.toContain("cite-missing-jump");
    // Each paragraph once (in the answer), not again in the note; no excerpt list.
    expect(html.split("미국 수출 비중이 가장 컸어요.")).toHaveLength(2);
    expect(html).not.toContain("cite-missing-list");
    expect(html).not.toContain("일부 내용에 출처 표시 없음");
  });

  it("an old note (ranges stored before #202, several text parts) renders: the count of the ranges that fit", () => {
    const texts = ["자료를 찾아 볼게요.\n\n", TEXT];
    const p = parts(["자료를 찾아 볼게요."], texts);
    (p.at(-1) as CitationNotePart).missing.push({ start: 0, end: 9999 });
    expect(render(p)).toContain("⚠️ 출처 표시 없는 문단 1개");
  });

  it("no ranges, or an unbacked note: no summary line", () => {
    expect(render(parts([], [TEXT]))).not.toContain("citation-missing-warning");
  });
});

describe("#391 (Q4 (b)): the summary line shows or hides the marks — closed at first", () => {
  const toggle = (open: boolean) =>
    renderToStaticMarkup(createElement(MissingToggle, { text: "⚠️ 출처 표시 없는 문단 5개", open }));

  it("closed: a button that shows them — its state, its name, ▸ — and no 다음 button", () => {
    const h = toggle(false);
    expect(h).toContain('aria-expanded="false"');
    expect(h).toContain('aria-label="⚠️ 출처 표시 없는 문단 5개 — 눌러서 본문에 표시"');
    expect(h).toMatch(
      /data-testid="citation-missing-warning"[^>]*>⚠️ 출처 표시 없는 문단 5개<span[^>]*>▸<\/span><\/button>/,
    );
    expect(count(h, "citation-missing-next")).toBe(0);
  });

  it("open: the same button hides them — ▾ — and 다음 ↓ beside it", () => {
    const h = toggle(true);
    expect(h).toContain('aria-expanded="true"');
    expect(h).toContain('aria-label="⚠️ 출처 표시 없는 문단 5개 — 눌러서 본문 표시 숨기기"');
    expect(h).toMatch(/>⚠️ 출처 표시 없는 문단 5개<span[^>]*>▾<\/span><\/button>/);
    expect(count(h, "citation-missing-next")).toBe(1);
    expect(h).toMatch(
      /<button type="button" class="cite-missing-next" data-testid="citation-missing-next" aria-label="다음 출처 표시 없는 문단으로 이동">다음<span class="cite-caret" aria-hidden="true">↓<\/span><\/button>/,
    );
    // The two buttons in the one summary line, in that order.
    expect(h.indexOf("citation-missing-warning")).toBeLessThan(h.indexOf("citation-missing-next"));
  });

  it("in the box: the summary line, then #383's line, the finance warning, the summary row and the list", () => {
    const text = "수출이 늘었어요[1]. 수입도 늘었어요[2].\n\n미국 비중이 가장 컸어요.";
    const note: CitationNotePart = {
      ...citation,
      citations: [
        { ...citation.citations[0]!, n: 1 },
        { ...citation.citations[0]!, n: 2, status: "unknown_source", sourceId: null, title: null, url: null },
      ],
      missing: [{ start: text.indexOf("미국"), end: text.length }],
      markers: [
        { n: 1, start: text.indexOf("[1]"), end: text.indexOf("[1]") + 3 },
        { n: 2, start: text.indexOf("[2]"), end: text.indexOf("[2]") + 3 },
      ],
      units: 3,
    };
    const html = render([{ type: "text", text }, note, finance(["source"])]);
    const at = (id: string) => html.indexOf(`data-testid="${id}"`);
    const order = [
      "citation-missing-warning",
      "citation-unlinked",
      "finance-missing",
      "citation-summary",
      "source-data",
    ];
    for (const id of order) expect(at(id), id).toBeGreaterThan(-1);
    expect(order.map(at)).toEqual(order.map(at).sort((a, b) => a - b));
  });
});

describe("the summary line follows its marks (#202 review 2차)", () => {
  it("a block's marks drawn → notified; gone (cleanup) → notified again, and the snapshot is false with no target", () => {
    const targets: unknown[] = [];
    const doc = { querySelectorAll: (sel: string) => (sel.includes('"m9"') ? targets : []) };
    const g = globalThis as { document?: unknown };
    const before = g.document;
    g.document = doc;
    try {
      const seen: boolean[] = [];
      const off = subscribeMarks(() => seen.push(marksReady("m9")));
      targets.push({});
      const cleanup = markEffect(true);
      expect(seen).toEqual([true]);
      // The block unmounts (or falls back to plain text): its targets are gone, the cleanup says so.
      targets.length = 0;
      cleanup!();
      expect(seen).toEqual([true, false]);
      // A block without marks says nothing.
      expect(markEffect(false)).toBeUndefined();
      expect(seen).toHaveLength(2);
      off();
      expect(marksReady(undefined)).toBe(false);
    } finally {
      g.document = before;
    }
  });
});

describe("older notes are counted, not marked (#202 review 4차)", () => {
  it("only a note whose ranges are the screen's blocks (units: 2) is marked in place", () => {
    const missing = [{ start: 0, end: 3 }];
    const base = { ...citation, missing };
    expect(markedRanges({ ...base, units: 2 })).toEqual(missing);
    // Stored before: the old line split — counted ("출처 표시 없는 문단 N개" as text), never marked.
    expect(markedRanges(base)).toBeUndefined();
    expect(markedRanges({ ...base, units: 2, missing: [] })).toBeUndefined();
    expect(markedRanges({ ...base, units: 2, unbacked: true })).toBeUndefined();
    const html = render([{ type: "text", text: "가나다 라" }, base]);
    expect(html).toContain('<span data-testid="citation-missing-warning">⚠️ 출처 표시 없는 문단 1개</span>');
    expect(html).not.toContain("cite-missing-jump");
  });
});
