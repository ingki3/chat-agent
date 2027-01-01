import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  citationMarkers,
  publicParts,
  REDACTED,
  type CitationNotePart,
  type MessagePart,
  type PublicPart,
  type StreamEvent,
} from "@agentlee/shared";
import { citationNote } from "../../server/src/citations/checker.js";
import { CITATION_SCENARIOS } from "../../server/src/runtime/fake-citations.js";
import { guideAnswer } from "../../server/src/runtime/fake-guides.js";
import { FileRef, Parts, segments, summarize, textOf } from "../src/chat/Parts.js";
import { loadRenderer } from "../src/chat/RichText.js";
import { applyEvent, emptyLive } from "../src/chat/stream.js";
import { sourceNoteOf } from "../src/citations/source-note.js";

const render = (parts: PublicPart[], streaming = false) =>
  renderToStaticMarkup(createElement(Parts, { parts, streaming }));

describe("#702 C3 — an uploaded recording on screen: an .aac as an .m4a", () => {
  for (const name of ["회의.m4a", "회의.aac"])
    it(`${name}: a download chip in the chat's own message, a player with it where a shared conversation is read`, () => {
      const part = { type: "file_ref" as const, fileId: "f1", name };
      // The chat draws a user's files without `preview`; the shared view draws every message with `Parts`.
      const chat = renderToStaticMarkup(createElement(FileRef, { part }));
      expect(chat).toContain('href="/api/files/f1/content"');
      expect(chat).not.toContain("<audio");
      const shared = render([part]);
      expect(shared).toContain('href="/api/files/f1/content"');
      expect(shared).toMatch(/<audio[^>]* src="\/api\/files\/f1\/content\?inline=1"/);
    });
});

describe("applyEvent", () => {
  const ev = (e: Omit<StreamEvent & { messageId?: string }, "messageId">) =>
    ({ messageId: "m", ...e }) as StreamEvent;
  it("rebuilds the parts the same way the server stores them", () => {
    let l = emptyLive("r", "m");
    l = applyEvent(l, ev({ type: "delta", partIndex: 0, text: "도구를 " } as StreamEvent));
    l = applyEvent(l, ev({ type: "delta", partIndex: 0, text: "쓸게요." } as StreamEvent));
    l = applyEvent(
      l,
      ev({ type: "tool_start", callId: "c1", name: "web_search", input: { q: 1 } } as StreamEvent),
    );
    l = applyEvent(l, ev({ type: "tool_end", callId: "c1", output: { n: 3 } } as StreamEvent));
    l = applyEvent(l, ev({ type: "delta", partIndex: 3, text: "끝" } as StreamEvent));
    expect(l.parts).toEqual([
      { type: "text", text: "도구를 쓸게요." },
      { type: "tool_call", id: "c1", name: "web_search", input: { q: 1 } },
      { type: "tool_result", callId: "c1", output: { n: 3 } },
      { type: "text", text: "끝" },
    ]);
  });
  it("keeps unchanged parts by identity (memoised rendering skips them)", () => {
    let l = emptyLive("r", "m");
    l = applyEvent(l, { type: "delta", messageId: "m", partIndex: 0, text: "a" });
    l = applyEvent(l, { type: "tool_start", messageId: "m", callId: "c", name: "t" });
    const first = l.parts[0];
    l = applyEvent(l, { type: "tool_end", messageId: "m", callId: "c" });
    expect(l.parts[0]).toBe(first);
  });
  it("records notices, errors and the final status", () => {
    let l = emptyLive("r", "m");
    l = applyEvent(l, { type: "notice", level: "warn", code: "usage_limit", message: "한도" });
    l = applyEvent(l, { type: "error", code: "usage_limit", message: "사용 한도에 도달했어요." });
    l = applyEvent(l, { type: "done", messageId: "m", status: "error" });
    expect(l.notices).toEqual([{ level: "warn", code: "usage_limit", message: "한도" }]);
    expect(l.error?.code).toBe("usage_limit");
    expect(l.status).toBe("error");
  });
});

describe("Parts", () => {
  it("groups consecutive tool parts into one status line", () => {
    const s = segments([
      { type: "text", text: "a" },
      { type: "tool_call", id: "1", name: "x", input: null },
      { type: "tool_call", id: "2", name: "y", input: null },
      { type: "tool_result", callId: "1", output: null },
      { type: "text", text: "b" },
    ]);
    expect(s.map((x) => x.kind)).toEqual(["part", "tools", "part"]);
  });
  it("links a result to its call even with text in between, and gives the result no line of its own", () => {
    const parts: PublicPart[] = [
      { type: "tool_call", id: "1", name: "web_search", input: { q: "a" } },
      { type: "text", text: "찾는 중이에요" },
      { type: "tool_result", callId: "1", output: { n: 3 }, isError: true },
    ];
    expect(segments(parts).map((x) => x.kind)).toEqual(["tools", "part"]);
    const html = render(parts);
    expect(html).toContain("도구 사용 1개 · web_search · 실패 1개");
    expect(html).toContain("{&quot;n&quot;:3}");
    expect(html).not.toContain("결과 없음");
    expect(html).not.toContain("도구 사용 0개");
  });
  it("shows running tools while streaming and a summary afterwards", () => {
    const parts: PublicPart[] = [{ type: "tool_call", id: "1", name: "web_search", input: { q: "a" } }];
    expect(render(parts, true)).toContain("web_search 실행 중…");
    const done: PublicPart[] = [
      ...parts,
      { type: "tool_result", callId: "1", output: { n: 3 }, isError: true },
    ];
    const html = render(done);
    expect(html).toContain("도구 사용 1개 · web_search · 실패 1개");
    expect(html).toContain("{&quot;q&quot;:&quot;a&quot;}");
  });
  it("never shows secret fields of tool inputs or outputs", () => {
    const s = summarize({ query: "x", apiKey: "abc", nested: { password: "p" }, auth: "Bearer zzz", n: 5 });
    expect(s).not.toMatch(/abc|"p"|zzz/);
    expect(s).toContain(REDACTED);
    expect(s).toContain('"n":5');
    expect(summarize("sk-ant-abcdefghijklmnop")).toBe(REDACTED);
  });
  it("renders a structured table part with numbers aligned right, source and date", () => {
    const html = render([
      {
        type: "table",
        columns: [
          { key: "name", label: "종목" },
          { key: "price", label: "종가", unit: "원" },
        ],
        rows: [
          { name: "삼성전자", price: 71200 },
          { name: "<b>x</b>", price: null },
        ],
        source: "KRX",
        asOf: "2026-11-10",
      },
    ]);
    expect(html).toContain('<td class="num">71,200</td>');
    expect(html).toContain('<td class="num">—</td>');
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("출처: KRX · 기준: 2026-11-10");
  });
  it("renders runtime-switch and summary dividers", () => {
    const html = render([
      { type: "divider", kind: "runtime_switch", label: "", runtime: "codex", model: "gpt-6.1-sol" },
      { type: "divider", kind: "summary", label: "" },
    ]);
    expect(html).toContain("여기부터");
    expect(html).toContain("Codex · gpt-6.1-sol");
    expect(html).toContain("앞부분은 요약해서 넘겼어요");
  });
});

describe("a text part marked plain (#242 round 4 — a 깊이 조사 card's summary)", () => {
  const text = [
    "출처는 https://example.org 와 www.example.org, 연락처는 a@b.org 입니다.",
    "*별* _밑줄_ `코드` <b>굵게</b> [링크](https://example.org) &amp; $x$",
    "# 제목 같은 줄",
    "1. 목록 같은 줄",
  ].join("\n");
  /** As React writes text: `&`, `<`, `>`, `"`, `'` escaped, line breaks as they are. */
  const escaped = (t: string) =>
    t
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#x27;");

  it("is drawn as written — no link, mail link, emphasis, code, heading, list or HTML — its line breaks kept", async () => {
    // The markdown renderer is a lazy chunk: drawn once (its loading starts), loaded, then drawn for real.
    render([{ type: "text", text: "x" }]);
    await import("../src/chat/Markdown.js");
    await new Promise((r) => setTimeout(r, 0));
    // The same text unmarked is markdown (the renderer is really there): links, a mail link, emphasis, a heading.
    const md = render([{ type: "text", text }]);
    expect(md).toContain('href="https://example.org"');
    expect(md).toContain("mailto:a@b.org");
    expect(md).toContain("<em>별</em>");
    // Marked plain: one block of the text itself, in `.md.plain` (white-space: pre-wrap keeps its lines) — inside the
    // answer's one wrapper (#391: the class that shows or hides its citation marks).
    expect(render([{ type: "text", text, plain: true }])).toBe(
      `<div class="cite-marks cite-marks-closed"><div class="md plain">${escaped(text)}</div></div>`,
    );
  });

  it("is copied as written", () => {
    expect(
      textOf([
        { type: "text", text: "**깊이 조사 보고서**를 만들었어요." },
        { type: "text", text: "3.5% Node.js 1,234원 2026-01-01", plain: true },
      ]),
    ).toBe("**깊이 조사 보고서**를 만들었어요.\n\n3.5% Node.js 1,234원 2026-01-01");
  });
});

describe("#383: unlinked numbers on the screen — while the answer is written, and in a whole answer", () => {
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
  const TEXT = "수출이 늘었어요 [1]. 수입도 늘었어요[2].";
  // The note can come before `done` (it is pushed at the run's end, then `done` goes out). Its markers are where the
  // server finds them: the same shared function.
  const note: PublicPart = {
    type: "citation_note",
    citations: [unknown(1), unknown(2)],
    missing: [],
    markers: citationMarkers(TEXT),
  };
  const finance: PublicPart = {
    type: "finance_note",
    sources: [
      {
        source: "Yahoo Finance",
        asOf: "2026-11-13T16:00:00-05:00",
        timeZone: "America/New_York",
        delayed: false,
        kind: "close",
        label: "Yahoo Finance · 2026-11-13 16:00 ET 종가",
      },
    ],
    missing: [],
    disclaimer: "",
  };
  const text: PublicPart = { type: "text", text: TEXT };
  const count = (h: string, id: string) => h.split(`data-testid="${id}"`).length - 1;
  /** The chips drawn, each number as shown (`1⚠️`). */
  const chips = (h: string) =>
    [...h.matchAll(/data-testid="citation-marker"[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

  it("the note's markers are where the text has them", () => {
    expect(citationMarkers(TEXT).map((m) => [m.n, TEXT.slice(m.start, m.end)])).toEqual([
      [1, "[1]"],
      [2, "[2]"],
    ]);
  });

  it("no line while streaming — even with the note there — and one line once the answer is done", () => {
    expect(count(render([text, note], true), "citation-unlinked")).toBe(0);
    expect(count(render([text, note], false), "citation-unlinked")).toBe(1);
    // Without a note there is nothing to wait for.
    expect(count(render([text], true), "citation-unlinked")).toBe(0);
  });

  it("#400 C4 (e): while streaming the box is there, its data rows folded as when done", () => {
    const h = render([text, finance, note], true);
    expect(count(h, "citation-unlinked")).toBe(0);
    expect(count(h, "source-note")).toBe(1);
    expect(h).toMatch(/aria-expanded="false"[^>]*data-testid="citation-toggle"/);
    expect(h).toContain('aria-label="데이터 출처·기준 시각"');
    expect(count(h, "source-data")).toBe(0);
  });

  it("#400 C4 (h): the box stays at its part — while written, after done, as stored — so it stays open", () => {
    if (finance.type !== "finance_note") throw new Error("a finance note");
    // As the server keeps the parts: its reasoning part is not counted in the public index it streams.
    const stored: MessagePart[] = [
      { type: "reasoning", text: "…" },
      { type: "tool_call", id: "c1", name: "us_history", input: {} },
      { type: "tool_result", callId: "c1", output: {} },
      { type: "text", text: TEXT },
      finance,
    ];
    let live = emptyLive("r", "m");
    for (const [partIndex, part] of publicParts(stored).entries())
      live = applyEvent(live, { type: "part_update", messageId: "m", partIndex, part });
    const written = live.parts;
    live = applyEvent(live, { type: "done", messageId: "m", status: "complete" } as StreamEvent);
    expect(live.parts).toEqual(written);
    expect(sourceNoteOf(written)?.at).toBe(3);
    expect(sourceNoteOf(publicParts(stored))?.at).toBe(3);
  });

  it("with the renderer here: no chip and no line while it is written, two ⚠️ chips and the line once done", async () => {
    await loadRenderer();
    const writing = render([text, note], true);
    expect(chips(writing)).toEqual([]);
    expect(count(writing, "citation-unlinked")).toBe(0);
    expect(writing).toContain("[2]");
    const done = render([text, note], false);
    expect(chips(done)).toEqual(["1⚠️", "2⚠️"]);
    expect(count(done, "citation-unlinked")).toBe(1);
    expect(done).not.toContain("[2]");
  });

  describe("the `uncited` answer drawn whole, its note as the server makes it (C4 (c), C6 (b))", () => {
    const answer = CITATION_SCENARIOS.uncited.answer;
    // Pages read, nothing cited: the server's note for the answer (no citation rows), then a follow-up with no tool
    // that writes the same numbers again — nothing to carry (every earlier entry is unknown_source).
    const fetched = [0, 1, 2].map(
      (i) => ({ type: "tool_call", id: `f${i}`, name: "web_fetch", input: {} }) as const,
    );
    const store = { forRun: () => [] } as never;
    const stored = citationNote("r1", [...fetched, { type: "text", text: answer }], store)!;
    const older: CitationNotePart = { ...stored };
    delete older.units;
    /**
     * The follow-up's note as the server makes it, and how many times it read the earlier note. The store can look up
     * an earlier row (`rowFor` — without it the carry-over stops before reading anything), but must never be asked:
     * no earlier entry names a row (all unknown_source).
     */
    const followUpNote = () => {
      let previousCalls = 0;
      const withRows = {
        forRun: () => [],
        rowFor: () => {
          throw new Error("rowFor asked: no earlier entry has a row to carry");
        },
      } as never;
      const note = citationNote("r2", [{ type: "text", text: answer }], withRows, {
        conversationId: "c",
        userId: "u",
        previous: () => {
          previousCalls++;
          return stored.citations;
        },
      })!;
      return { note, previousCalls };
    };
    const TWELVE = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "1", "11"].map((n) => `${n}⚠️`);
    const draw = async (n: CitationNotePart) => {
      await loadRenderer();
      return render([{ type: "text", text: answer }, n]);
    };

    it("the server's notes: eleven numbers at twelve places; the follow-up's has no source", () => {
      expect(stored.units).toBe(3);
      expect(stored.unbacked).toBeUndefined();
      expect(stored.markers).toHaveLength(12);
      expect(stored.citations.map((c) => [c.n, c.status])).toEqual(
        Array.from({ length: 11 }, (_, i) => [i + 1, "unknown_source"]),
      );
      // C6 (b): the carry-over read the earlier note — once — and found nothing to carry.
      const followUp = followUpNote();
      expect(followUp.previousCalls).toBe(1);
      expect(followUp.note.unbacked).toBe(true);
      expect(followUp.note.markers).toEqual(stored.markers);
      expect(followUp.note.citations).toEqual(stored.citations);
    });

    it("stored now (`units: 3`) and before (`units` absent): twelve ⚠️ chips and the one line, no notice", async () => {
      for (const n of [stored, older]) {
        const h = await draw(n);
        expect(chips(h)).toEqual(TWELVE);
        expect(count(h, "citation-unlinked")).toBe(1);
        expect(h).toContain(
          'data-testid="citation-unlinked">⚠️ 근거에 연결되지 않은 번호 11개: 1·2·3·4·5·6·7·8·9·10·11<',
        );
        expect(count(h, "citation-unbacked")).toBe(0);
        expect(count(h, "citation-source")).toBe(0);
        expect(count(h, "citation-summary")).toBe(0);
        expect(h).not.toContain("가져오지 못했어요");
      }
    });

    it("the tool-less follow-up: the same twelve ⚠️ chips, its one notice, no line and no source box", async () => {
      const h = await draw(followUpNote().note);
      expect(chips(h)).toEqual(TWELVE);
      expect(count(h, "citation-unbacked")).toBe(1);
      expect(count(h, "citation-unlinked")).toBe(0);
      expect(count(h, "source-note")).toBe(0);
    });
  });
});

describe("#391 (Q4 (b)): the answer's marks are drawn, and one class on the answer hides them until opened", () => {
  // The case's answer (C1) with its report at `/a/report-1`, as the server checks it: five flagged.
  const text = guideAnswer("web").replace("{{$6.url}}", "/a/report-1");
  const read = { type: "tool_call", id: "r", name: "web_fetch", input: {} } as const;
  const own = (id: string) => id === "report-1";
  const note = citationNote(
    "r1",
    [read, { type: "text", text }],
    { forRun: () => [] } as never,
    undefined,
    own,
  )!;
  const count = (h: string, s: string) => h.split(s).length - 1;

  it("C1: the case's note flags five; drawn, the five are marked inside the closed answer", async () => {
    expect(note.units).toBe(3);
    expect(note.missing).toHaveLength(5);
    await loadRenderer();
    const h = render([{ type: "text", text }, note]);
    // One wrapper around everything the answer shows, closed: the marks are in it, drawn as ever (CSS hides them).
    expect(h.startsWith('<div class="cite-marks cite-marks-closed">')).toBe(true);
    expect(h.endsWith("</div>")).toBe(true);
    expect(count(h, 'class="cite-marks')).toBe(1);
    expect(count(h, 'data-testid="citation-missing"')).toBe(5);
    expect(count(h, 'class="cite-missing-badge"')).toBe(5);
    // Drawn without the browser (no marks found yet): the count as text, no button.
    expect(h).toContain('<span data-testid="citation-missing-warning">⚠️ 출처 표시 없는 문단 5개</span>');
  });

  it("C6: a note stored as `units` 2 or 3 is marked in the closed answer; one stored before is only counted", async () => {
    await loadRenderer();
    for (const units of [2, 3] as const) {
      const h = render([
        { type: "text", text },
        { ...note, units },
      ]);
      expect(h.startsWith('<div class="cite-marks cite-marks-closed">'), String(units)).toBe(true);
      expect(count(h, 'data-testid="citation-missing"'), String(units)).toBe(5);
    }
    const older: CitationNotePart = { ...note };
    delete older.units;
    const h = render([{ type: "text", text }, older]);
    expect(count(h, 'data-testid="citation-missing"')).toBe(0);
    expect(h).toContain("⚠️ 출처 표시 없는 문단 5개");
  });
});
