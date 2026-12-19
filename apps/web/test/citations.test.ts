import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CITATION_STATUS_TEXT,
  citationMissingText,
  citationMarkers,
  citationUnlinkedText,
  type CitationEntry,
  type CitationNotePart,
} from "@agentlee/shared";
import { CitationSources, CitedText } from "../src/citations/CitationNote.js";
import { CitationPreview } from "../src/citations/CitationMarker.js";
import { citationView, safeHref, segments, sourceViews } from "../src/citations/segments.js";

/**
 * The chat screen's citation rendering (#25, 수용 기준 3): only a citation the server verified looks normal; every
 * failure — and anything the screen does not recognise — shows ⚠️, in the marker, the preview and the source list.
 */

const entry = (n: number, status: string, o: Partial<CitationEntry> = {}): CitationEntry =>
  ({
    n,
    status,
    sourceId: `s${n}`,
    title: `제목 ${n}`,
    site: "가나다 신문",
    url: `https://news.example/${n}`,
    publishedAt: "2026-11-10T09:00:00+09:00",
    quote: `구절 ${n}`,
    ...o,
  }) as CitationEntry;

const note = (
  citations: CitationEntry[],
  missing: CitationNotePart["missing"] = [],
  text = "",
): CitationNotePart => ({
  type: "citation_note",
  citations,
  missing,
  markers: citationMarkers(text),
});

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const OK = CITATION_STATUS_TEXT.verified;
/** Every way a citation can fail, including values a newer server or a broken part might carry. */
const FAILURES = [
  "snippet_not_found",
  "fetch_failed",
  "unknown_source",
  "pending",
  "",
  "VERIFIED",
  "verified ",
];

describe("citation views", () => {
  it("verified reads as normal, with the issue's words", () => {
    const v = citationView(1, entry(1, "verified"));
    expect(v).toMatchObject({
      ok: true,
      label: "원문 구절 확인",
      date: "2026-11-10",
      href: "https://news.example/1",
    });
  });

  it.each(FAILURES)("status %j is never shown as normal", (status) => {
    const v = citationView(2, entry(2, status));
    expect(v.ok).toBe(false);
    expect(v.label.startsWith("⚠️ ")).toBe(true);
    expect(v.label).not.toBe(OK);
  });

  it("the exact failure words", () => {
    expect(citationView(1, entry(1, "snippet_not_found")).label).toBe("⚠️ 출처에서 이 내용을 찾지 못했어요");
    expect(citationView(1, entry(1, "fetch_failed")).label).toBe("⚠️ 출처를 가져오지 못했어요");
    // #383: a number no citation stands for has words of its own — never "가져오지 못했어요".
    expect(citationView(1, entry(1, "unknown_source")).label).toBe("⚠️ 근거에 연결되지 않은 번호");
    // A marker the note does not list at all.
    expect(citationView(9, undefined)).toMatchObject({
      ok: false,
      status: "unknown_source",
      href: null,
      label: "⚠️ 근거에 연결되지 않은 번호",
    });
  });

  it("#383: the bundle line's words — how many and which, smallest first, each once", () => {
    expect(citationUnlinkedText([9, 4, 6])).toBe("⚠️ 근거에 연결되지 않은 번호 3개: 4·6·9");
    expect(citationUnlinkedText([1, 1, 2])).toBe("⚠️ 근거에 연결되지 않은 번호 2개: 1·2");
    expect(citationUnlinkedText(Array.from({ length: 11 }, (_, i) => i + 1))).toBe(
      "⚠️ 근거에 연결되지 않은 번호 11개: 1·2·3·4·5·6·7·8·9·10·11",
    );
  });

  it("only http(s) links become links", () => {
    for (const u of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "not a url", "", null])
      expect(safeHref(u), String(u)).toBeNull();
    expect(safeHref("http://a.example/x?y=1")).toBe("http://a.example/x?y=1");
  });
});

describe("rendering", () => {
  it("markers: verified plain, each failure with ⚠️ in the marker", () => {
    const TEXT = "가[1]. 나[2]. 다[3]. 라[4]. 마[5].";
    const n = note(
      [
        entry(1, "verified"),
        entry(2, "snippet_not_found"),
        entry(3, "fetch_failed"),
        entry(4, "unknown_source"),
      ],
      [],
      TEXT,
    );
    const out = html(createElement(CitedText, { text: TEXT, note: n }));
    const markers = [...out.matchAll(/data-status="([^"]+)"[^>]*>([^<]*)<\/button>/g)].map((m) => [
      m[1],
      m[2],
    ]);
    expect(markers).toEqual([
      ["verified", "1"],
      ["snippet_not_found", "2⚠️"],
      ["fetch_failed", "3⚠️"],
      ["unknown_source", "4⚠️"],
      ["unknown_source", "5⚠️"],
    ]);
    expect(out.match(/class="cite-marker warn"/g)).toHaveLength(4);
    // Each marker is a chip of its own here (text between them).
    expect(out.match(/data-testid="citation-chip"/g)).toHaveLength(5);
  });

  it("markers side by side are one chip, 1·3 — each number its own button and label (#150)", () => {
    const TEXT = "가는 늘었다[1][3]. 나는 줄었다[2] [4]. 다는 그대로다[5],[6].";
    const n = note(
      [entry(1, "verified"), entry(2, "verified"), entry(3, "verified"), entry(4, "fetch_failed")],
      [],
      TEXT,
    );
    const segs = segments(TEXT, n);
    expect(segs.flatMap((s) => (s.kind === "markers" ? [s.views.map((v) => v.n)] : []))).toEqual([
      [1, 3],
      [2, 4],
      [5],
      [6],
    ]);
    const out = html(createElement(CitedText, { text: TEXT, note: n }));
    const chips = out.split('data-testid="citation-chip"').slice(1);
    expect(chips).toHaveLength(4);
    expect(out).toContain('role="group" aria-label="출처 1, 3"');
    expect(chips[0]).toContain('aria-label="출처 1: 원문 구절 확인"');
    expect(chips[0]).toContain('aria-label="출처 3: 원문 구절 확인"');
    expect(chips[0]).toMatch(/>1<\/button>.*·.*>3<\/button>/);
    // A chip with a failure is a warning chip; the failed number carries ⚠️.
    expect(out).toContain('class="cite-group warn"');
    expect(chips[1]).toContain(">4⚠️</button>");
  });

  it("source list (#150): folded behind a summary; unfolded rows show title (link), site and date — no URL text, no OK label", () => {
    const all = note(Array.from({ length: 30 }, (_, i) => entry(i + 1, "verified")));
    const folded = html(createElement(CitationSources, { note: all }));
    expect(folded).toContain('data-testid="citation-summary">출처 30개 · 모두 확인됨<');
    expect(folded).toContain('aria-expanded="false"');
    expect(folded).toContain("▸");
    expect(folded).not.toContain('data-testid="citation-source"');
    const open = html(createElement(CitationSources, { note: all, defaultExpanded: true }));
    expect(open).toContain('aria-expanded="true"');
    const rows = open.split("<li").slice(1);
    expect(rows).toHaveLength(30);
    expect(rows[0]).toMatch(
      /<a class="cite-title" href="https:\/\/news.example\/1" target="_blank" rel="noopener noreferrer nofollow"[^>]*>제목 1<\/a>/,
    );
    expect(rows[0]).toContain("가나다 신문 · 2026-11-10");
    // The URL is the link's target only, never shown as text; no "원문 구절 확인" in the list.
    expect(rows[0]).not.toContain(">https://news.example/1<");
    expect(open).not.toContain(OK);
    expect(open).not.toContain('data-testid="citation-status"');
  });

  it("failures are never folded away: the summary counts them and their rows stay listed (FR-5.2, 수용 기준 3)", () => {
    const n = note([entry(1, "verified"), ...FAILURES.map((s, i) => entry(i + 2, s)), entry(30, "verified")]);
    // #383: only failures with a source are rows (2 snippet_not_found, 3 fetch_failed); unknown_source — and any
    // status the screen does not recognise, read as unknown_source (4…8) — is a number with no source: one line, not
    // counted as a source.
    const folded = html(createElement(CitationSources, { note: n }));
    expect(folded).toContain('data-testid="citation-summary">출처 4개 · ⚠️ 확인 안 된 출처 2개<');
    expect(folded).toContain('class="cite-summary warn"');
    expect(folded).toContain('data-testid="citation-unlinked">⚠️ 근거에 연결되지 않은 번호 5개: 4·5·6·7·8<');
    const rows = folded.split("<li").slice(1);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toContain("⚠️");
      expect(row).not.toContain(OK);
      expect(row).toContain('class="warn"');
      expect(row).toContain('data-testid="citation-status"');
    }
    expect(folded).not.toContain("제목 1<");
    // Unfolded: every row with a source, in order; the unlinked numbers stay in their one line.
    const open = html(createElement(CitationSources, { note: n, defaultExpanded: true }));
    expect(open.split("<li").slice(1)).toHaveLength(4);
    expect(open.split('data-testid="citation-unlinked"')).toHaveLength(2);
    // Every source failed: nothing to fold, no toggle, the one with a source listed, the other in the line.
    const bad = html(
      createElement(CitationSources, { note: note([entry(1, "fetch_failed"), entry(2, "unknown_source")]) }),
    );
    expect(bad).not.toContain("citation-toggle");
    expect(bad).toContain("출처 1개 · ⚠️ 확인 안 된 출처 1개");
    expect(bad.split("<li").slice(1)).toHaveLength(1);
    expect(bad).toContain('data-testid="citation-unlinked">⚠️ 근거에 연결되지 않은 번호 1개: 2<');
    // An unknown source shows nothing of a source (no title, no link): its line only, no summary row, no list.
    const unknown = html(createElement(CitationSources, { note: note([entry(1, "unknown_source")]) }));
    expect(unknown).not.toContain("제목 1");
    expect(unknown).not.toContain("href");
    expect(unknown).not.toContain('data-testid="citation-summary"');
    expect(unknown).not.toContain("<li");
    expect(unknown).toContain(`data-testid="citation-unlinked">⚠️ 근거에 연결되지 않은 번호 1개: 1<`);
  });

  describe("#383: numbers no citation stands for — one line, never a row each", () => {
    const unknown = (n: number) =>
      entry(n, "unknown_source", {
        sourceId: null,
        title: null,
        site: null,
        url: null,
        publishedAt: null,
        quote: null,
      });
    const rowsOf = (h: string) => h.split("<li").slice(1);
    const lineOf = (h: string) => /data-testid="citation-unlinked">([^<]*)</.exec(h)?.[1];

    it("C2: eleven numbers, no citation — one line, no row, no summary row, never '가져오지 못했어요'", () => {
      const h = html(
        createElement(CitationSources, { note: note(Array.from({ length: 11 }, (_, i) => unknown(i + 1))) }),
      );
      expect(lineOf(h)).toBe("⚠️ 근거에 연결되지 않은 번호 11개: 1·2·3·4·5·6·7·8·9·10·11");
      expect(rowsOf(h)).toHaveLength(0);
      expect(h).not.toContain('data-testid="citation-summary"');
      expect(h).not.toContain("가져오지 못했어요");
      expect(h.split('data-testid="citation-unlinked"')).toHaveLength(2);
    });

    it("C3 (a): a mixed answer — rows for what has a source, the line for the rest, two different words", () => {
      const n = note([
        entry(1, "verified"),
        entry(2, "verified"),
        entry(3, "snippet_not_found"),
        unknown(4),
        entry(5, "fetch_failed"),
        unknown(6),
        unknown(9),
      ]);
      const folded = html(createElement(CitationSources, { note: n }));
      expect(folded).toContain('data-testid="citation-summary">출처 4개 · ⚠️ 확인 안 된 출처 2개<');
      expect(rowsOf(folded)).toHaveLength(2);
      expect(folded).toContain(">⚠️ 출처에서 이 내용을 찾지 못했어요<");
      expect(folded).toContain(">⚠️ 출처를 가져오지 못했어요<");
      expect(lineOf(folded)).toBe("⚠️ 근거에 연결되지 않은 번호 3개: 4·6·9");
      const open = html(createElement(CitationSources, { note: n, defaultExpanded: true }));
      expect(rowsOf(open)).toHaveLength(4);
      expect(lineOf(open)).toBe(lineOf(folded));
      // No unlinked number: no line, the box as before.
      const none = html(
        createElement(CitationSources, { note: note([entry(1, "verified"), entry(3, "fetch_failed")]) }),
      );
      expect(none).not.toContain("citation-unlinked");
    });

    it("C4 (c): notes stored before this change draw the same — with or without `units`", () => {
      for (const extra of [{}, { units: 3 as const }]) {
        const h = html(
          createElement(CitationSources, { note: { ...note([unknown(1), unknown(2)]), ...extra } }),
        );
        expect(lineOf(h)).toBe("⚠️ 근거에 연결되지 않은 번호 2개: 1·2");
        expect(rowsOf(h)).toHaveLength(0);
      }
      // Their chips read the new words (the chip is drawn from the same view). Drawn whole through `Parts` — the
      // `uncited` answer's twelve chips with both kinds of note — in parts.test.ts.
      expect(citationView(1, unknown(1)).label).toBe("⚠️ 근거에 연결되지 않은 번호");
    });

    it("C6 (a)·C7: carried numbers verified, one left — the summary counts sources only; two cut short — one line", () => {
      const recap = html(
        createElement(CitationSources, {
          note: note([entry(1, "verified"), entry(2, "verified"), entry(3, "verified"), unknown(9)]),
        }),
      );
      expect(recap).toContain('data-testid="citation-summary">출처 3개 · 모두 확인됨<');
      expect(recap).toContain('data-testid="citation-toggle"');
      expect(rowsOf(recap)).toHaveLength(0);
      expect(lineOf(recap)).toBe("⚠️ 근거에 연결되지 않은 번호 1개: 9");
      const cut = html(createElement(CitationSources, { note: note([unknown(1), unknown(2)]) }));
      expect(lineOf(cut)).toBe("⚠️ 근거에 연결되지 않은 번호 2개: 1·2");
    });
  });

  it("a row without a title reads as its site or host, never the URL", () => {
    const n = note([
      entry(1, "verified", { title: null }),
      entry(2, "verified", { title: null, site: null, url: "https://www.example.org/a/b?c=1" }),
    ]);
    const open = html(createElement(CitationSources, { note: n, defaultExpanded: true }));
    expect(open).toContain(">가나다 신문</a>");
    expect(open).toContain(">www.example.org</a>");
    expect(open).not.toContain(">https://");
  });

  it("preview: the quote and 원문 열기; a failure is labelled as what it meant to quote", () => {
    const ok = html(createElement(CitationPreview, { view: citationView(1, entry(1, "verified")) }));
    expect(ok).toContain("원문 구절 확인");
    expect(ok).toContain("인용 구절");
    expect(ok).toContain("<q>구절 1</q>");
    expect(ok).toMatch(
      /<a class="cite-open" href="https:\/\/news.example\/1" target="_blank" rel="noopener noreferrer nofollow">원문 열기/,
    );
    for (const s of FAILURES) {
      const bad = html(createElement(CitationPreview, { view: citationView(2, entry(2, s)) }));
      expect(bad, s).toContain("⚠️");
      expect(bad, s).not.toContain(OK);
      expect(bad, s).not.toContain(">인용 구절<");
    }
  });

  it("page text is text: tags in titles and quotes are escaped, never markup", () => {
    const evil = entry(1, "verified", {
      title: '<img src=x onerror="alert(1)">',
      quote: "<script>alert(1)</script>",
      site: "<b>site</b>",
    });
    const out =
      html(createElement(CitationSources, { note: note([evil]) })) +
      html(createElement(CitationPreview, { view: citationView(1, evil) }));
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<script");
    expect(out).not.toContain("<b>");
    expect(out).toContain("&lt;img");
  });

  it("missing paragraphs are marked and the warning is shown", () => {
    const text = "가[1].\n\n나는 출처가 없어요.";
    const start = text.indexOf("나");
    const n = note([entry(1, "verified")], [{ start, end: text.length }], text);
    expect(segments(text, n).map((s) => s.kind)).toEqual(["text", "markers", "text", "missing"]);
    const body = html(createElement(CitedText, { text, note: n }));
    expect(body).toMatch(
      /<span class="cite-missing" data-testid="citation-missing">나는 출처가 없어요\.<span[^>]*>⚠️<\/span><\/span>/,
    );
    // The note counts them in one line (#202) — it never repeats the paragraphs.
    const list = html(createElement(CitationSources, { note: n, text }));
    expect(list).toContain(citationMissingText(1));
    expect(citationMissingText(3)).toBe("⚠️ 출처 표시 없는 문단 3개");
    expect(list).not.toContain("나는 출처가 없어요");
    // No missing ranges: no warning. A range that does not fit the text is ignored.
    expect(html(createElement(CitationSources, { note: note([entry(1, "verified")]) }))).not.toContain(
      "출처 표시 없는",
    );
    expect(
      html(
        createElement(CitationSources, { note: note([entry(1, "verified")], [{ start: 0, end: 99 }]), text }),
      ),
    ).not.toContain("출처 표시 없는");
    expect(segments("짧다", note([], [{ start: 0, end: 99 }])).map((s) => s.kind)).toEqual(["text"]);
  });

  it("only the server's marker positions become citations: other [n] stay text, a wrong position is ignored", () => {
    const text = "a[1] 은 배열이고, 수출은 늘었다[1].";
    const at = text.lastIndexOf("[1]");
    const n: CitationNotePart = {
      ...note([entry(1, "unknown_source")]),
      markers: [
        { n: 1, start: at, end: at + 3 },
        { n: 2, start: 0, end: 3 }, // not "[2]" there
        { n: 1, start: 90, end: 93 }, // outside the text
      ],
    };
    expect(segments(text, n).map((s) => s.kind)).toEqual(["text", "markers", "text"]);
    expect(segments(text, n)[0]).toEqual({ kind: "text", text: "a[1] 은 배열이고, 수출은 늘었다" });
  });

  it("the source list is sorted by number", () => {
    expect(sourceViews(note([entry(2, "verified"), entry(1, "fetch_failed")])).map((v) => v.n)).toEqual([
      1, 2,
    ]);
  });
});
