import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  cellText,
  chartLayout,
  chartTable,
  niceTicks,
  parseVisualBlock,
  svgMarkup,
  type InlineChart,
} from "@agentlee/shared";
import Markdown from "../src/chat/Markdown.js";
import { markdownHtml } from "../../server/src/artifacts/markdown.js";

/**
 * The same stored markdown in the app (react-markdown) and on the server's pages (micromark) — #265 review 2차: the
 * reviewer's regression cases, kept. Each one rendered both ways where both draw it.
 */
const app = (text: string, live = false) =>
  renderToStaticMarkup(createElement(Markdown, { text, visual: true, live }));
const chart = (type: string, values: (number | null)[]) =>
  ({ type, labels: ["1분기", "2분기"], series: [{ name: "실적", values }] }) as unknown as InlineChart;
const fence = (lang: string, body: string, nl = "\n") => [`\`\`\`${lang}`, body, "```"].join(nl);
const STAT = '{"items":[{"label":"값","value":1}]}';

describe("numbers (one rule set)", () => {
  it("two different inputs never read the same in the table", () => {
    const c = chart("bar", [1.234567890123456e-7, 1.234567890123457e-7]);
    expect(parseVisualBlock("chart", JSON.stringify(c)).ok).toBe(true);
    const [a, b] = chartTable(c).rows.map((r) => cellText(r[1]!));
    expect(a).toBe("1.234567890123456×10⁻⁷");
    expect(b).toBe("1.234567890123457×10⁻⁷");
  });

  it("subnormal values are refused with a reason, never drawn as NaN", () => {
    const r = parseVisualBlock("chart", JSON.stringify(chart("line", [5e-324, 1e-323])));
    expect(r).toMatchObject({ ok: false });
    expect(r.ok ? "" : r.reason).toMatch(/축 눈금을 만들 수 없어요$/);
  });

  it("an integer range a double can step through is drawn (1,800,000,000–1,800,000,010)", () => {
    const vals = [1800000000, 1800000010];
    expect(niceTicks(vals[0]!, vals[1]!, 4).ticks.length).toBeGreaterThan(1);
    const r = parseVisualBlock("chart", JSON.stringify(chart("line", vals)));
    expect(r.ok).toBe(true);
    const svg = svgMarkup(chartLayout(chart("line", vals), 360), () => "#000");
    expect(svg).not.toMatch(/NaN|Infinity/);
  });

  it("a stack's total: computed without float noise; nothing to add up is no total", () => {
    const stack = {
      type: "stacked",
      labels: ["1분기", "2분기"],
      series: [
        { name: "A", values: [0.1, null] },
        { name: "B", values: [0.2, null] },
      ],
    } as unknown as InlineChart;
    const l = chartLayout(stack, 360);
    expect(l.hits[0]!.tip.rows.at(-1)!.value).toBe("0.3");
    expect(l.hits[1]!.tip.rows.at(-1)!.value).toBe("값 없음");
  });
});

describe("the same body, the same verdict in the app and on the server", () => {
  it("CRLF: line breaks counted as one character on both sides", () => {
    // 20,000 characters once CRLF is LF: drawn on both sides; one more character: refused on both.
    for (const [extra, drawn] of [
      [0, true],
      [1, false],
    ] as const) {
      const body = `${" ".repeat(20_000 - STAT.length - 1 + extra)}\r\n${STAT}`;
      const doc = fence("stats", body, "\r\n");
      const web = app(doc);
      const server = markdownHtml(doc);
      expect(web.includes('data-visual-state="drawn"'), `app ${extra}`).toBe(drawn);
      expect(server.includes('class="vz vz-stats"'), `server ${extra}`).toBe(drawn);
      if (!drawn) {
        expect(web).toContain("20,001자");
        expect(server).toContain("20,001자");
      }
    }
  });

  it("CR-only line breaks: a closed card is drawn on both sides", () => {
    const doc = fence("stats", STAT, "\r");
    expect(markdownHtml(doc)).toContain('class="vz vz-stats"');
    expect(app(doc)).toContain('data-visual-state="drawn"');
  });

  it("a marker line that makes a heading (`> [!WARNING]` / `> ---`) is no callout, and nothing of the quote is lost", () => {
    const doc = "> [!WARNING]\n> ---\n> 복구 전에는 전원을 끄지 마세요.";
    const server = markdownHtml(doc);
    const web = app(doc);
    for (const html of [server, web]) {
      expect(html).toContain("복구 전에는 전원을 끄지 마세요.");
      expect(html).toContain("<blockquote>");
      expect(html).not.toContain("callout");
    }
  });

  it("a fence left open in a quote, the quote ended by blank lines: not 'being written' any more", () => {
    const doc = `> \`\`\`stats\n> ${STAT}\n\n`;
    expect(app(`${doc}> \`\`\``)).not.toContain('data-visual-state="drawn"');
    expect(app(doc, true)).toContain("블록이 닫히지 않았어요");
  });

  it("an encoded language is the language (`st&#97;ts`), on both sides", () => {
    const doc = fence("st&#97;ts", STAT);
    expect(markdownHtml(doc)).toContain('class="vz vz-stats"');
    expect(app(doc)).toContain('data-visual-state="drawn"');
  });
});
