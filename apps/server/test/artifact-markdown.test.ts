import { describe, expect, it } from "vitest";
import { MARKDOWN_STYLE, markdownHtml } from "../src/artifacts/markdown.js";
import { artifactCsp, serveVersion } from "../src/artifacts/serve.js";
import { exportDocument } from "../src/artifacts/export.js";
import { TILDE_CASES } from "./fixtures/tilde-ranges.js";

/** Markdown artifacts rendered by the server (#172): the served original and the PDF export. */
describe("markdown artifact pages", () => {
  it("renders headings, lists, tables, code and math", () => {
    const html = markdownHtml(
      [
        "# 제목",
        "",
        "- 하나",
        "- 둘",
        "",
        "1. 첫째",
        "",
        "| 이름 | 값 |",
        "|---|---:|",
        "| a | 1 |",
        "",
        "```python",
        'print("<b>")',
        "```",
        "",
        "인라인 $x^2$ 수식",
        "",
        "$$",
        "\\frac{1}{2}",
        "$$",
        "",
        "- [x] 완료",
        "",
        "~~지움~~",
      ].join("\n"),
    );
    expect(html).toContain("<h1>제목</h1>");
    expect(html).toContain("<li>하나</li>");
    expect(html).toContain("<ol>");
    expect(html).toContain("<th>이름</th>");
    expect(html).toContain('<td align="right">1</td>');
    expect(html).toContain('<code class="language-python">print(&quot;&lt;b&gt;&quot;)');
    expect(html).toMatch(/<math[^>]*><semantics><mrow><msup><mi>x<\/mi><mn>2<\/mn><\/msup>/);
    expect(html).toContain("<mfrac>");
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("<del>지움</del>");
  });

  it("raw HTML is text, unsafe links are dropped, images are links, math cannot link", () => {
    const html = markdownHtml(
      [
        "<script>alert(1)</script>",
        "",
        "<img src=x onerror=alert(1)>",
        "",
        "[나쁜 링크](javascript:alert(1)) [데이터](data:text/html,<b>x</b>) [좋은 링크](https://example.com/a?b=1)",
        "",
        '![그림 "설명"](https://example.com/i.png "제목") ![나쁜 그림](javascript:alert(1))',
        "",
        "$\\href{javascript:alert(1)}{x}$",
        "",
        '<a href="javascript:alert(1)">a</a>',
      ].join("\n"),
    );
    // No element that runs or loads anything, no event attribute on any tag, no unsafe link target.
    expect(html).not.toMatch(/<(script|img|iframe)\b/i);
    expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
    expect(html).not.toMatch(/(href|src)="(javascript|data):/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain('<a href="">나쁜 링크</a>');
    expect(html).toContain('<a href="https://example.com/a?b=1">좋은 링크</a>');
    expect(html).toContain('<a href="https://example.com/i.png" class="imglink">🖼 그림 &quot;설명&quot;</a>');
    expect(html).toContain('<span class="badlink">🖼 나쁜 그림</span>');
    // KaTeX with trust off: \href is shown as an error/text, never a link.
    expect(html).not.toMatch(/<a [^>]*href="javascript/);
  });

  it("the served page and the export carry no script (the app's frame gets only the Escape bridge)", () => {
    const md = "# 제목\n\n<script>x()</script>";
    const page = serveVersion("markdown", "글 <b>", md)!;
    expect(page.type).toBe("text/html; charset=utf-8");
    expect(page.csp).toEqual([artifactCsp([])]);
    expect(page.body).not.toContain("<script");
    expect(page.body).toContain("<title>글 &lt;b&gt;</title>");
    expect(page.body).toContain('<article class="md"><h1>제목</h1>');
    const doc = exportDocument("markdown", "글", md)!;
    expect(doc.body).toBe(serveVersion("markdown", "글", md)!.body);
    expect(doc.body).not.toContain("<script");
    // Code: escaped in a <pre>, under its title.
    const code = exportDocument("code", "코드 <i>", "if (a < b) {}")!;
    expect(code.type).toBe("text/html; charset=utf-8");
    expect(code.body).toContain("<h1>코드 &lt;i&gt;</h1><pre>if (a &lt; b) {}</pre>");
    expect(code.body).not.toContain("<script");
  });

  it("on screen, Korean keeps its words and a table cell folds at words only; print keeps its layout (#261)", () => {
    const screen = /@media screen\{(.*)\}$/.exec(MARKDOWN_STYLE)?.[1] ?? "";
    expect(screen).toContain(".md{word-break:keep-all}");
    expect(screen).toContain(".md :is(th,td){overflow-wrap:break-word;word-break:keep-all}");
    expect(screen).toContain(".md :is(th,td) code{overflow-wrap:break-word}");
    expect(screen).toContain("@supports (baseline-source:last){.md .math-inline{display:inline-block;");
    // Outside the screen block (print, the PDF export): as before.
    const rest = MARKDOWN_STYLE.replace(/@media screen\{.*\}$/, "");
    expect(rest).not.toContain("keep-all");
    expect(rest).not.toContain("break-word;");
    expect(rest).toContain("overflow-wrap:anywhere}");
  });
});

describe("one `~` is a range, two strike through (#438)", () => {
  it.each(TILDE_CASES)("%s", (_, md, html, struck) => {
    const page = markdownHtml(md);
    expect(page).toContain(html);
    expect(page.match(/<del>/g) ?? []).toHaveLength(struck);
  });
});

describe("mermaid blocks (#183): marked for the PDF export only", () => {
  const F = "```";
  const flow = 'flowchart LR\n  A["<가>"] --> B\n\n  B --> C';
  const doc = [
    `${F}mermaid\n${flow}\n${F}`,
    `- 하나\n- 둘\n  ${F}mermaid title\n${flow.replace(/^(?=.)/gm, "  ")}\n  ${F}`,
    `> ${F}mermaid\n${flow.replace(/^/gm, "> ")}\n> ${F}`,
    `~~~mermaid\n~~~`,
    `${F}Mermaid\n${flow}\n${F}`,
    `${F}js\n${flow}\n${F}`,
    `${F}mermaid\n${flow}`,
  ].join("\n\n");

  it("each closed block, its code as the source has it — in a list or a quote too; not one still open, no other language", () => {
    const html = exportDocument("markdown", "글", doc)!;
    const marked = [
      ...html.body.matchAll(/<pre data-diagram><code class="language-mermaid">([^<]*)<\/code><\/pre>/g),
    ];
    const code = "flowchart LR\n  A[&quot;&lt;가&gt;&quot;] --&gt; B\n\n  B --&gt; C\n";
    expect(marked.map((m) => m[1])).toEqual([code, code, code, "\n"]);
    expect(html.diagrams).toBe(true);
  });

  // Made before #183: the served original (also the HTML download) of a page with diagrams stays as it was.
  it("the served original is as it was", () => {
    const page = serveVersion("markdown", "글", doc)!;
    expect(page.diagrams).toBeUndefined();
    expect(/<article.*<\/article>/s.exec(page.body)![0]).toMatchSnapshot();
  });

  it.each([
    ["no block", "markdown", "# 제목\n\n글 `<pre data-diagram>`", false],
    ["only a block still open", "markdown", `앞\n\n${F}mermaid\n${flow}`, false],
    ["a report", "markdown", "# `제목`\n\n> 줄\n\n본문\n\n## 출처\n\n1. 가\n\n## 한계\n\n- 나", true],
    ["code", "code", `${F}mermaid\n${flow}\n${F}`, false],
    ["html", "html", `<pre data-diagram><code class="language-mermaid">x\n</code></pre>`, false],
    ["table", "table", JSON.stringify({ columns: ["가"], rows: [["<pre data-diagram>"]] }), false],
  ] as const)("the export is the served original: %s", (_, kind, content, report) => {
    const exported = exportDocument(kind, "글", content, report)!;
    expect(exported).toEqual(serveVersion(kind, "글", content, { report })!);
    expect(exported.body.replace(/<style>.*?<\/style>/gs, "")).toMatchSnapshot();
  });
});
