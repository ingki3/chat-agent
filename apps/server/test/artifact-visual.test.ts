import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";
import { math, mathHtml } from "micromark-extension-math";
import { describe, expect, it } from "vitest";
import { GFM_OPTIONS, parseVisualBlock, type MessagePart } from "@agentlee/shared";
import { missingUnits } from "../src/citations/checker.js";
import { markdownHtml } from "../src/artifacts/markdown.js";
import { deckHtml } from "../src/artifacts/deck.js";
import { exportDocument } from "../src/artifacts/export.js";
import { serveVersion } from "../src/artifacts/serve.js";
import { STAT_ROWS_STYLE, VISUAL_STYLE } from "../src/artifacts/visual.js";

/**
 * Charts, cards and callouts in the server's markdown pages (#265, R3, R8): drawn from micromark's tokens, every text
 * escaped where it is written, a block that is not drawn kept as code with its reason, and everything else exactly
 * as before.
 */

const fence = (lang: string, spec: unknown) => `\`\`\`${lang}\n${JSON.stringify(spec, null, 2)}\n\`\`\``;
const BAR = {
  type: "bar",
  title: "월별 매출",
  labels: ["1월", "2월"],
  series: [{ name: "매출", values: [120, -20] }],
  unit: "억 원",
};
/** micromark as before #265 (no visual extension): the reference for everything that is not a visual block. */
const plain = (md: string) =>
  micromark(md, {
    allowDangerousHtml: false,
    allowDangerousProtocol: false,
    extensions: [gfm(GFM_OPTIONS), math()],
    htmlExtensions: [
      gfmHtml(),
      mathHtml({ output: "mathml", throwOnError: false, trust: false, strict: "ignore" }),
    ],
  });

/**
 * A strict tokenizer of the server's HTML: each start tag's name and attributes (name and decoded value — double- or
 * single-quoted, unquoted, or none), comments skipped. Text between tags is never read as a tag.
 */
function htmlTags(html: string): { name: string; attrs: { name: string; value: string }[] }[] {
  const decode = (v: string) =>
    v.replace(/&(#\d+|#x[0-9a-f]+|lt|gt|quot|amp|#39);/gi, (_, e: string) =>
      e[0] === "#"
        ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
        : ({ lt: "<", gt: ">", quot: '"', amp: "&" } as Record<string, string>)[e.toLowerCase()]!,
    );
  const out: { name: string; attrs: { name: string; value: string }[] }[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      i = html.indexOf("-->", lt) + 3;
      continue;
    }
    const tag = /^<([A-Za-z][\w:-]*)/.exec(html.slice(lt));
    if (!tag) {
      i = lt + 1;
      continue;
    }
    i = lt + tag[0].length;
    const attrs: { name: string; value: string }[] = [];
    for (;;) {
      while (/\s/.test(html[i] ?? "")) i++;
      if (html[i] === ">" || html.startsWith("/>", i) || i >= html.length) break;
      const name = /^[^\s"'>/=]+/.exec(html.slice(i))?.[0];
      if (!name) throw new Error(`bad attribute at ${i}`);
      i += name.length;
      let value = "";
      while (/\s/.test(html[i] ?? "")) i++;
      if (html[i] === "=") {
        i++;
        while (/\s/.test(html[i] ?? "")) i++;
        const q = html[i];
        if (q === '"' || q === "'") {
          const end = html.indexOf(q, i + 1);
          value = html.slice(i + 1, end);
          i = end + 1;
        } else {
          const m = /^[^\s>]*/.exec(html.slice(i))![0];
          value = m;
          i += m.length;
        }
      }
      attrs.push({ name: name.toLowerCase(), value: decode(value) });
    }
    out.push({ name: tag[1]!.toLowerCase(), attrs });
  }
  return out;
}

describe("visual blocks in the server's markdown pages (#265)", () => {
  it("the attribute tokenizer finds an event attribute, even an empty one beside quotes in text", () => {
    const names = (h: string) => htmlTags(h).flatMap((t) => t.attrs.map((a) => a.name));
    expect(names('<p title="a onload=x">"x"</p><b onfocus="">"y"</b>')).toEqual(["title", "onfocus"]);
    expect(names("<i onclick=go data-x='1'>")).toEqual(["onclick", "data-x"]);
  });

  it("draws every kind: a chart as two SVGs (wide, narrow) with its values table, the four cards", () => {
    const html = markdownHtml(
      [
        fence("chart", BAR),
        fence("stats", {
          items: [{ label: "매출", value: 1720, unit: "억 원", delta: "+3%", trend: "up", tone: "good" }],
        }),
        fence("steps", { steps: [{ title: "설치" }] }),
        fence("compare", {
          columns: [
            { title: "A", pros: ["싸다"] },
            { title: "B", cons: ["비싸다"] },
          ],
        }),
        fence("timeline", { events: [{ date: "2026-03", title: "출시" }] }),
      ].join("\n\n"),
    );
    expect(html).toContain('<figure class="vz vz-chart" data-kind="chart" data-chart="bar">');
    expect(html.match(/<svg /g)).toHaveLength(2);
    expect(html).toContain('<div class="vz-w"><svg');
    expect(html).toContain('<div class="vz-n"><svg');
    expect(html).toContain("<summary>표로 보기</summary>");
    expect(html).toContain('<td class="n">-20</td>');
    // Hover is the browser's own tooltip: the value with its unit.
    expect(html).toContain("<title>1월\n매출: 120억 원</title>");
    // Colours are the page's variables (light and dark, `VISUAL_STYLE`).
    expect(html).toContain("fill:var(--vz-s0)");
    expect(html).toContain('<div class="vz vz-stats" data-kind="stats">');
    expect(html).toContain('1,720<span class="vz-stat-unit">억 원</span>');
    expect(html).toContain('<div class="vz vz-steps" data-kind="steps">');
    expect(html).toContain('<div class="vz vz-compare" data-kind="compare">');
    expect(html).toContain('<div class="vz vz-timeline" data-kind="timeline">');
    expect(html).not.toContain("<pre>");
  });

  it("escapes every text from the spec: no element, no event attribute; a literal entity stays literal", () => {
    const hostile = {
      type: "bar",
      title: "<script>alert(1)</script> \"q\" 'a'",
      labels: ["<img src=x onerror=alert(1)>", "A &amp; B"],
      series: [{ name: "<svg onload=alert(1)>", values: [1, 2] }],
      source: "</figure><script>x</script>",
    };
    const html = markdownHtml(
      [
        fence("chart", hostile),
        fence("stats", {
          title: "&lt;b&gt;",
          items: [{ label: "<b>x</b>", value: "<i>1</i>", note: 'a"b' }],
        }),
      ].join("\n\n"),
    );
    expect(html).not.toMatch(/<script|<img|<b>|<i>|<svg onload/i);
    // No event attribute, by the tags' own attributes (#265 review 12) — an attribute's escaped value may say
    // `onload=` (the series' name in the accessible name), and that value keeps the name as written.
    const tags = htmlTags(html);
    expect(tags.flatMap((t) => t.attrs.map((a) => a.name)).filter((n) => /^on/i.test(n))).toEqual([]);
    const labels = tags.flatMap((t) => t.attrs.filter((a) => a.name === "aria-label").map((a) => a.value));
    expect(labels.length).toBeGreaterThan(0);
    for (const l of labels) expect(l).toContain("<svg onload=alert(1)>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &quot;q&quot; &#39;a&#39;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    // `&amp;` written in the JSON is shown as the five characters "&amp;", never decoded into "&".
    expect(html).toContain("A &amp;amp; B");
    expect(html).toContain("&amp;lt;b&amp;gt;");
    expect(html).toContain("출처: &lt;/figure&gt;&lt;script&gt;x&lt;/script&gt;");
  });

  it("a block that is not drawn keeps its code and says why — the same reason the app shows", () => {
    const bad = { type: "pie", labels: ["a", "b"], series: [{ name: "x", values: [1, -1] }] };
    const r = parseVisualBlock("chart", JSON.stringify(bad, null, 2));
    expect(r.ok).toBe(false);
    const html = markdownHtml(fence("chart", bad));
    expect(html).toContain('<div class="vz-failed"><pre><code class="language-chart">');
    expect(html).toContain(`<p class="vz-reason">차트를 그리지 못했어요: ${r.ok ? "" : r.reason}</p>`);
    expect(markdownHtml('```chart\n{"type":"bar"')).toContain("블록이 닫히지 않았어요");
    expect(markdownHtml("```steps\n{oops\n```")).toContain("단계를 그리지 못했어요: JSON 문법 오류예요");
    // The code shown is the source, escaped.
    expect(markdownHtml('```stats\n{"items": "<b>"}\n```')).toContain(
      "{&quot;items&quot;: &quot;&lt;b&gt;&quot;}",
    );
  });

  it("the code between the fences is the app's, blank lines included: the same error line, the same length limit (#265 review)", () => {
    const web = (src: string) => {
      const r = parseVisualBlock("chart", src);
      return r.ok ? "ok" : r.reason;
    };
    // Two blank lines before a broken JSON: line 4 in the app (mdast's code value) and on the page.
    const body = '\n\n{"type": "bar"\n "labels": []}';
    expect(web(body)).toMatch(/\(4번째 줄\)$/);
    expect(markdownHtml(`\`\`\`chart\n${body}\n\`\`\``)).toContain(`차트를 그리지 못했어요: ${web(body)}`);
    // A valid spec after 20,000 blank lines: over the source limit for both.
    const long = `${"\n".repeat(20_000)}${JSON.stringify(BAR)}`;
    expect(web(long)).toMatch(/^너무 길어요/);
    const html = markdownHtml(`\`\`\`chart\n${long}\n\`\`\``);
    expect(html).toContain("차트를 그리지 못했어요: 너무 길어요");
    expect(html).not.toContain("<figure");
    // An empty block that is closed: empty, not unclosed — as in the app.
    expect(markdownHtml("```stats\n\n```")).toContain("숫자 카드를 그리지 못했어요: 내용이 비어 있어요");
    expect(markdownHtml("```stats\n```")).toContain("숫자 카드를 그리지 못했어요: 내용이 비어 있어요");
  });

  it("number cards stack in one column on a narrow screen", () => {
    const r = serveVersion("markdown", "문서", "x")!;
    expect(r.body).toMatch(
      /@media screen and \(max-width:560px\)\{[^}]*\.vz-stat-grid\{grid-template-columns:minmax\(0,1fr\)\}/,
    );
  });

  it("number cards are thin rows in a document — page, download and PDF, on paper too — and not in a deck (#663)", () => {
    for (const served of [
      serveVersion("markdown", "문서", "x")!,
      serveVersion("markdown", "문서", "x", { file: true, report: true })!,
      exportDocument("markdown", "문서", "x")!,
    ]) {
      expect(served.body).toContain(VISUAL_STYLE + STAT_ROWS_STYLE);
    }
    expect(STAT_ROWS_STYLE).not.toContain("@media");
    const deck = deckHtml("발표", [fence("stats", { items: [{ label: "매출", value: 1 }] })]);
    expect(deck).toContain(VISUAL_STYLE);
    expect(deck).not.toContain(STAT_ROWS_STYLE);
    expect(serveVersion("html", "발표", deck)!.body).not.toContain(STAT_ROWS_STYLE);
  });

  it("everything else is exactly as before: ordinary code, quotes, lists, tables, math", () => {
    const doc = [
      "# 제목",
      "",
      "```js",
      "const a = '<b>' && x[1];",
      "```",
      "",
      "```json",
      JSON.stringify(BAR),
      "```",
      "",
      "> 그냥 인용 [!NOTE]",
      "",
      "> [!NOTE] 같은 줄",
      "",
      "- 항목\n  ```chart",
      "  not json",
      "  ```",
      "",
      "| a | b |\n|---|---|\n| 1 | 2 |",
      "",
      "$$\nx^2\n$$",
      "",
      "    indented chart code",
      "",
      "~~~py\nprint(1)\n~~~",
    ].join("\n");
    const ours = markdownHtml(doc);
    // The one difference: the list's ```chart block (not JSON) gets its reason under the code.
    expect(ours).toContain('<p class="vz-reason">차트를 그리지 못했어요: JSON 문법 오류예요</p></div>');
    const without = ours.replace(/<div class="vz-failed">|<p class="vz-reason">[^<]*<\/p><\/div>/g, "");
    expect(without.replace(/\n/g, "")).toBe(plain(doc).replace(/\n/g, ""));
  });

  it("callouts: the five markers from the quote's own first line, the marker line not shown", () => {
    const titles = { NOTE: "참고", TIP: "팁", IMPORTANT: "중요", WARNING: "주의", CAUTION: "경고" };
    for (const [m, title] of Object.entries(titles)) {
      const html = markdownHtml(
        `> [!${m}]\n> 내용 **굵게** [링크](javascript:alert(1)) ![그림](https://x.test/a.png)`,
      );
      expect(html, m).toContain(
        `<aside class="callout callout-${m.toLowerCase()}" role="note" aria-label="${title}">`,
      );
      expect(html).toContain(`</svg>${title}</div>`);
      expect(html).toContain("<p>내용 <strong>굵게</strong>");
      expect(html).not.toContain(`[!${m}]`);
      // The link and image policies are the page's as before.
      expect(html).toContain('<a href="">링크</a>');
      expect(html).toContain('class="imglink">🖼 그림</a>');
      expect(html).toContain("</aside>");
    }
    // The marker alone and a blank line: no empty paragraph; a nested callout; a second paragraph.
    expect(markdownHtml("> [!TIP]\n>\n> 다음")).toMatch(
      /callout-tip[\s\S]*<\/div>\s*<p>다음<\/p>\s*<\/aside>/,
    );
    expect(markdownHtml("> [!TIP]")).not.toContain("<p>");
    expect(markdownHtml("> 바깥\n>\n> > [!WARNING]\n> > 안쪽")).toMatch(
      /<blockquote>[\s\S]*callout-warning[\s\S]*<p>안쪽<\/p>[\s\S]*<\/blockquote>/,
    );
    expect(markdownHtml("- > [!NOTE]\n  > 목록 안")).toContain("<p>목록 안</p>");
  });

  it("the page: visual styles with light and dark colours, light only in print; no script", () => {
    const r = serveVersion("markdown", "문서", fence("chart", BAR))!;
    expect(r.body).toContain("--vz-s0:#2f6db5");
    expect(r.body).toContain("@media screen and (prefers-color-scheme:dark){.md{--vz-fg:#ecebe7");
    expect(r.body).not.toMatch(/<script/i);
    expect(r.csp.join(" ")).toContain("script-src 'none'");
  });
});

describe("the citation check with visual blocks (#265 R1)", () => {
  const text = [
    "매출이 늘었어요[1].",
    "",
    fence("chart", BAR),
    "",
    "수익성은 이래요.",
    "",
    fence("stats", { items: [{ label: "이익률", value: 11.3, unit: "%" }] }),
    "",
    "출처: 가나다 신문[1]",
    "",
    "그 밖의 수치예요.",
    "",
    fence("chart", { ...BAR, title: "인용 없는 차트 [1]" }),
  ].join("\n");
  it("a chart cited by the sentence before, a card by the 출처 line after; the third one is flagged as a whole", () => {
    const parts: MessagePart[] = [{ type: "text", text }];
    const ranges = missingUnits(text, parts);
    expect(ranges.map((r) => text.slice(r.start, r.end))).toEqual([
      "수익성은 이래요.",
      "그 밖의 수치예요.",
      fence("chart", { ...BAR, title: "인용 없는 차트 [1]" }),
    ]);
  });
});
