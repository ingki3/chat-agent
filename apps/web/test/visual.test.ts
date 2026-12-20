import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { citationUnits, parseVisualBlock, uncitedUnits, type CitationNotePart } from "@agentlee/shared";
import Markdown from "../src/chat/Markdown.js";
import { markedRanges } from "../src/chat/Parts.js";

/**
 * Charts, cards and callouts in the chat view (#265): where they are drawn (R7), streaming (R5), failures, callouts,
 * and the missing-citation mark on a drawing (R2). The browser tests (e2e/visual.spec.ts) cover hover, the table view,
 * downloads and a reply cut by a tool call while it streams.
 */

const render = (text: string, o: { visual?: boolean; live?: boolean } = {}) =>
  renderToStaticMarkup(createElement(Markdown, { text, visual: o.visual ?? true, live: o.live ?? false }));
const fence = (lang: string, spec: unknown) => `\`\`\`${lang}\n${JSON.stringify(spec)}\n\`\`\``;
const BAR = {
  type: "bar",
  title: "월별 매출",
  labels: ["1월", "2월"],
  series: [{ name: "매출", values: [120, -20] }],
  unit: "억 원",
};

describe("visual blocks in the chat view (#265)", () => {
  it("draws a chart as SVG with its tools, and the four cards", () => {
    const html = render(fence("chart", BAR));
    expect(html).toContain('data-visual-state="drawn"');
    expect(html).toContain('data-chart="bar"');
    expect(html).toContain('data-testid="chart-svg"');
    // One series: its name too, even where the title says it among other words (#265 review 12).
    expect(html).toContain("월별 매출, 매출 — 세로 막대 차트");
    for (const t of ["표로 보기", "SVG 저장", "PNG 저장", "CSV 저장"]) expect(html).toContain(t);
    expect(html).not.toContain("<pre>");
    expect(
      render(
        fence("stats", {
          items: [{ label: "매출", value: 1720, unit: "억 원", delta: "+3%", trend: "up", tone: "good" }],
        }),
      ),
    ).toMatch(/vz-stats[\s\S]*1,720[\s\S]*억 원[\s\S]*tone-good/);
    expect(
      render(fence("steps", { steps: [{ title: "설치", detail: "앱 받기" }, { title: "로그인" }] })),
    ).toMatch(/vz-steps[\s\S]*설치[\s\S]*앱 받기[\s\S]*로그인/);
    expect(
      render(
        fence("compare", {
          columns: [
            { title: "A", pros: ["싸다"] },
            { title: "B", cons: ["비싸다"] },
          ],
        }),
      ),
    ).toMatch(/vz-compare-grid n2[\s\S]*장점[\s\S]*싸다[\s\S]*단점[\s\S]*비싸다/);
    expect(render(fence("timeline", { events: [{ date: "2026-03", title: "출시" }] }))).toMatch(
      /vz-timeline[\s\S]*2026-03[\s\S]*출시/,
    );
  });

  it("text from the spec is text: markup in a label is never an element", () => {
    const html = render(
      fence("stats", { items: [{ label: "<img src=x onerror=alert(1)>", value: "<b>1</b>" }] }),
    );
    expect(html).not.toMatch(/<img|<b>/);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("a block that is not valid stays code with the reason the shared parser gives", () => {
    const bad = { type: "pie", labels: ["a", "b"], series: [{ name: "x", values: [1, -1] }] };
    const r = parseVisualBlock("chart", JSON.stringify(bad));
    expect(r.ok).toBe(false);
    const html = render(fence("chart", bad));
    expect(html).toContain('data-visual-state="error"');
    expect(html).toContain("<pre>");
    expect(html).toContain(`차트를 그리지 못했어요: ${r.ok ? "" : r.reason}`);
    expect(render("```timeline\n{oops\n```")).toContain("타임라인을 그리지 못했어요: JSON 문법 오류예요");
  });

  it("streaming (R5): an unfinished block at the growing end is a placeholder; a finished one is drawn at once", () => {
    const open = '앞 문단\n\n```chart\n{"type":"bar",';
    const live = render(open, { live: true });
    expect(live).toContain('data-state="pending"');
    expect(live).toContain("차트 준비 중…");
    expect(live).not.toContain("<pre>");
    // The same text once the reply ended without the closing fence (stopped, an old answer): code and the reason.
    const ended = render(open, { live: false });
    expect(ended).toContain("<pre>");
    expect(ended).toContain("블록이 닫히지 않았어요");
    // Closed while still streaming: drawn.
    expect(render(`앞 문단\n\n${fence("chart", BAR)}`, { live: true })).toContain('data-testid="chart-svg"');
  });

  it("closure by the closing fence: an empty closed block says it is empty, live or not; a fence left open in a quote that a heading already closed is not 'being written'", () => {
    for (const live of [true, false]) {
      const html = render("```stats\n\n```", { live });
      expect(html, String(live)).toContain("숫자 카드를 그리지 못했어요: 내용이 비어 있어요");
      expect(html).not.toContain('data-state="pending"');
    }
    const nested = render('> ```chart\n> {"type":\n\n# 다음 제목', { live: true });
    expect(nested).not.toContain('data-state="pending"');
    expect(nested).toContain("블록이 닫히지 않았어요");
    // The same fence at the very end is still being written.
    expect(render('> ```chart\n> {"type":', { live: true })).toContain('data-state="pending"');
  });

  it("R7: off for a user's message and code — the same source stays a code block", () => {
    const html = render(fence("chart", BAR), { visual: false });
    expect(html).toContain("<pre>");
    expect(html).not.toContain("chart-svg");
    expect(render("> [!NOTE]\n> 참고", { visual: false })).toContain("<blockquote>");
  });

  it("callouts: the five markers become boxes without their marker line; anything else stays a quote", () => {
    const titles = { NOTE: "참고", TIP: "팁", IMPORTANT: "중요", WARNING: "주의", CAUTION: "경고" };
    for (const [m, title] of Object.entries(titles)) {
      const html = render(`> [!${m}]\n> 내용 **굵게**`);
      expect(html, m).toContain(`callout callout-${m.toLowerCase()}`);
      expect(html).toContain(`>${title}</div>`);
      expect(html).toContain("<strong>굵게</strong>");
      expect(html).not.toContain(`[!${m}]`);
    }
    // The marker alone, then a blank quote line: no empty paragraph.
    expect(render("> [!TIP]\n>\n> 다음 문단")).toMatch(/callout-tip[\s\S]*<p>다음 문단<\/p>/);
    expect(render("> [!TIP]\n>\n> 다음 문단")).not.toContain("<p></p>");
    for (const quote of ["> 그냥 인용 [!NOTE]", "> [!NOTE] 같은 줄", "> [!DANGER]\n> x"]) {
      const html = render(quote);
      expect(html, quote).toContain("<blockquote>");
      expect(html).not.toContain("callout");
    }
  });
});

describe("missing citations on a drawing (#265 R2, R6)", () => {
  const cite = (text: string) => {
    const missing = uncitedUnits(text, citationUnits(text));
    return renderToStaticMarkup(
      createElement(Markdown, {
        text,
        visual: true,
        cite: {
          numbers: new Set([1]),
          render: (ns: number[]): ReactNode => `[${ns.join(",")}]`,
          missing,
          markId: "m1",
        },
      }),
    );
  };

  it("the drawing's outer wrapper is the target — one badge, one target per range, never inside the code", () => {
    const text = `문단이에요.\n\n${fence("chart", BAR)}\n\n${fence("stats", { items: [{ label: "a", value: 1 }] })}`;
    const html = cite(text);
    expect(html.match(/data-cite-missing="m1"/g)).toHaveLength(3);
    expect(html.match(/cite-missing-badge/g)).toHaveLength(3);
    expect(html).toMatch(/<div class="vz vz-chart cite-missing-block" data-cite-missing="m1"/);
    expect(html).toMatch(/<div class="vz vz-stats cite-missing-block" data-cite-missing="m1"/);
  });

  it("#391 C3: a box's unit that is flagged is marked in the box, its ⚠️ at its end; a note box's guide is not", () => {
    const text = "> [!NOTE]\n> 보고서는 3쪽이에요.\n\n> [!TIP]\n> 보고서는 목록에서도 열 수 있어요.";
    const html = cite(text);
    expect(html.match(/data-cite-missing="m1"/g)).toHaveLength(1);
    expect(html.match(/cite-missing-badge/g)).toHaveLength(1);
    // In the note box, after its title: the paragraph itself is the target, the ⚠️ at the end of its words.
    expect(html).toMatch(
      /callout-note[\s\S]*?<p class="cite-missing-block" data-cite-missing="m1"[^>]*>보고서는 3쪽이에요\.<span class="cite-missing-badge"[^>]*>⚠️<\/span><\/p>/,
    );
    expect(html).not.toMatch(/callout-title[^>]*cite-missing-block/);
    expect(html).toMatch(/callout-tip[\s\S]*<p>보고서는 목록에서도 열 수 있어요\.<\/p>/);
  });

  it("a cited drawing is not marked", () => {
    const html = cite(`매출은 이래요[1].\n\n${fence("chart", BAR)}`);
    expect(html).not.toContain("data-cite-missing");
  });

  it("an older note (v2) that flagged a callout's marker paragraph: still one badge and one target per range", () => {
    // The ranges origin/dev (c72ee7d, `units: 2`) stored for these answers — the marker paragraph was a unit then.
    const cases = [
      {
        text: "> [!NOTE]\n>\n> 본문이에요.",
        missing: [
          { start: 2, end: 9 },
          { start: 14, end: 20 },
        ],
      },
      {
        text: "앞 문단이에요.\n\n> [!WARNING]\n>\n> 마감은 금요일이에요.",
        missing: [
          { start: 0, end: 8 },
          { start: 12, end: 22 },
          { start: 27, end: 38 },
        ],
      },
    ];
    for (const { text, missing } of cases) {
      const html = renderToStaticMarkup(
        createElement(Markdown, {
          text,
          visual: true,
          cite: { numbers: new Set<number>(), render: (): ReactNode => null, missing, markId: "v2" },
        }),
      );
      expect(html.match(/data-cite-missing="v2"/g), text).toHaveLength(missing.length);
      expect(html.match(/cite-missing-badge/g), text).toHaveLength(missing.length);
      // The marker's range is on the box's title, which is focusable.
      expect(html).toMatch(
        /<div class="callout-title cite-missing-block" data-callout-title="(note|warning)" data-cite-missing="v2"[^>]*tabindex="-1">/,
      );
    }
  });

  it("notes: v2 and v3 are marked in place, an older note only counted", () => {
    const base: CitationNotePart = {
      type: "citation_note",
      citations: [],
      missing: [{ start: 0, end: 4 }],
      markers: [],
    };
    expect(markedRanges(base)).toBeUndefined();
    expect(markedRanges({ ...base, units: 2 })).toEqual(base.missing);
    expect(markedRanges({ ...base, units: 3 })).toEqual(base.missing);
    expect(markedRanges({ ...base, units: 3, unbacked: true })).toBeUndefined();
  });
});
