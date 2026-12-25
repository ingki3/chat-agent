import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { splitBlocks } from "../src/chat/blocks.js";
import Markdown, { MarkdownBlock, safeUrl } from "../src/chat/Markdown.js";
import { citationUnits, uncitedUnits } from "@agentlee/shared";
import { TILDE_CASES } from "../../server/test/fixtures/tilde-ranges.js";

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

const blocksOf = splitBlocks;

describe("splitBlocks", () => {
  it("splits before a line that follows blank lines; the blank lines stay with the block before", () => {
    expect(blocksOf("a\nb\n\nc\n\n\nd")).toEqual(["a\nb\n\n", "c\n\n\n", "d"]);
  });
  it("keeps fenced code and $$ math whole, even with blank lines inside", () => {
    const code = "```py\nx = 1\n\ny = 2\n```";
    const math = "$$\na\n\nb\n$$";
    expect(blocksOf(`intro\n\n${code}\n\n${math}\n\nend`)).toEqual([
      "intro\n\n",
      `${code}\n\n`,
      `${math}\n\n`,
      "end",
    ]);
  });
  it("keeps an unfinished fence (still streaming) in the last block", () => {
    expect(blocksOf("p\n\n```js\nlet a\n\nlet b")).toEqual(["p\n\n", "```js\nlet a\n\nlet b"]);
  });
  it("keeps indented continuations and further items with their list", () => {
    expect(blocksOf("1. item\n\n   more\n\nnext")).toEqual(["1. item\n\n   more\n\n", "next"]);
    expect(blocksOf("1. 첫째\n\n1. 둘째\n\n끝")).toEqual(["1. 첫째\n\n1. 둘째\n\n", "끝"]);
  });
  it("keeps every blank line inside indented code (review #78)", () => {
    const code = '    s = """a\n\n\n    b"""';
    expect(blocksOf(`문단\n\n${code}\n\n끝`)).toEqual([`문단\n\n${code}\n\n`, "끝"]);
  });
  it("one-line $$…$$ does not swallow the rest", () => {
    expect(blocksOf("$$x$$\n\nafter")).toEqual(["$$x$$\n\n", "after"]);
  });
  it("does not split a reply that may hold reference or footnote definitions", () => {
    for (const t of ["a\n\n[ref]: https://x\n\nb", "a\n\n## h\n[ref]:\n  https://x", "a[^1]\n\n[^1]: n"])
      expect(blocksOf(t)).toEqual([t]);
  });
  it("joined, the blocks are the text byte for byte (any document, any prefix while streaming)", () => {
    const docs = [
      "",
      "\n\n앞의 빈 줄\n\n\n\n뒤\n\n",
      "a\n \n\t\nb   \n\n\n\nc",
      '문단\n\n    s = """a\n\n\n    b"""\n\n\n끝\n',
      "1. a\n\n\n2. b\n\n   - c\n\n\n\n     d\n\n끝",
      "```py\n\n\nx\n```\n\n\n~~~\n\n~~~\n\n$$\n\n\n$$\n$$y$$\n\n> q\n\n\n> r",
      "| a | b |\n|---|---|\n| 1 | 2 |\n\n\n## h\n\n- x\n\n\n\ntext\r\n\r\nwindows",
      "[a]: x\n\n\n본문",
    ];
    for (const doc of docs)
      for (let n = 0; n <= doc.length; n++) {
        const prefix = doc.slice(0, n);
        const blocks = blocksOf(prefix);
        expect(blocks.join("")).toBe(prefix);
        expect(blocks.every((b) => b.length > 0)).toBe(true);
      }
  });
});

/** Rendering split into blocks must mean the same as rendering the whole document at once. */
describe("block rendering = whole-document rendering", () => {
  const whole = (text: string) =>
    renderToStaticMarkup(createElement("div", { className: "md" }, createElement(MarkdownBlock, { text })));
  const norm = (html: string) => html.replace(/>\s+</g, "><").trim();
  const DOCS = {
    "reference links defined in another block":
      "[출처][ref]와 [다른 곳][b]\n\n본문\n\n[ref]: https://example.com\n[b]: https://b.example",
    "ordered list split by blank lines": "1. 첫째\n\n1. 둘째\n\n1. 셋째\n\n다음 문단",
    "numbered on from 3": "3. 셋\n\n4. 넷",
    "loose bullet list with nested items": "- a\n\n  - a.1\n\n  - a.2\n\n- b\n\n문단",
    "list item with a second paragraph and code":
      "1. 설명\n\n   이어서\n\n   ```js\n   let x\n   ```\n\n2. 다음",
    "paragraph, then list, then paragraph": "문단\n\n- x\n- y\n\n끝",
    blockquotes: "> 인용 1\n\n> 인용 2\n\n본문",
    "code with blank lines and math": "```py\na = 1\n\nb = 2\n```\n\n$$\nx^2\n\n$$\n\n$y$ 끝",
    "table and heading": "## 제목\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n텍스트",
    "multi-line reference definition": "[출처][ref] 참고\n\n본문\n\n[ref]:\n  https://example.com",
    "reference definition with a title on the next line":
      '[출처][ref]\n\n[ref]: https://example.com\n  "예시 제목"\n\n끝',
    "reference definition, destination and title on separate lines":
      "앞 [a][] 뒤\n\n[a]:\n  <https://a.example/x y>\n  'a 제목'\n\n다음 문단",
    "reference label over two lines": "[출처][long label]\n\n본문\n\n[long\nlabel]: https://example.com",
    "reference label with an escaped bracket": "[출처][a\\]b]\n\n본문\n\n[a\\]b]: https://example.com",
    "reference definition right after a heading": "[출처][ref]\n\n## 출처\n[ref]:\n  https://example.com",
    "reference definition after a heading, then more text":
      "앞 [a] 뒤\n\n## 참고\n[a]: https://a.example\n\n다음 문단\n\n- 목록 [a]",
    "long multi-line reference title":
      '[출처][ref]\n\n[ref]: https://example.com\n  "첫째 줄 제목\n  둘째 줄\n  셋째 줄\n  넷째 줄"\n\n끝',
    "blank lines inside indented code": '문단\n\n    s = """a\n\n\n    b"""\n\n끝',
    "unfinished reference definition (no destination yet)": "[출처][ref]\n\n[ref]:",
    "reference-looking line inside a paragraph": "문단 시작\n[ref]: https://example.com\n\n[x][ref]",
    footnotes: "본문[^1]\n\n다음\n\n[^1]: 각주",
    "indented code after a paragraph": "문단\n\n    code line\n\n끝",
  };
  it.each(Object.entries(DOCS))("%s", (_name, text) => {
    expect(norm(render(text))).toBe(norm(whole(text)));
  });
});

describe("safeUrl", () => {
  it.each([
    ["https://example.com/a?b#c", "https://example.com/a?b#c"],
    ["http://x.y", "http://x.y"],
    ["mailto:a@b.c", "mailto:a@b.c"],
    ["#section", "#section"],
    ["/relative/path", "/relative/path"],
    ["javascript:alert(1)", ""],
    ["JaVaScRiPt:alert(1)", ""],
    [" java\tscript:alert(1)", ""],
    ["data:text/html,<script>alert(1)</script>", ""],
    ["vbscript:msgbox", ""],
  ])("%s → %s", (input, out) => expect(safeUrl(input)).toBe(out));
});

describe("Markdown", () => {
  it("renders GFM tables with alignment", () => {
    const html = render("| a | b |\n|---|--:|\n| 1 | 2 |");
    expect(html).toContain("<table>");
    expect(html).toContain('<td style="text-align:right">2</td>');
  });
  it("renders a 깊이 조사 source list as written: page text as code, no math, no autolink (#233)", () => {
    // As the server writes it (`renderReport` — its test has the same entries).
    const html = render(
      [
        "1. `https://example.org/p?q=a\\b` — `www.example.org` — `https://example.org/p?q=a\\b`",
        "   - `가격은 US$10, 단위 $20 www.x.org a@b.org https://y.test`",
        "2. [`US$10 보고서`](<https://x.test/?unit=$20>) — `www.example.org`",
        "   - `AT&amp;T`",
        "   - `+ 실적` — `매출`",
        "3. `` US$10 `x` `` — `a@b.org` — `https://[::1]/?unit=$20`",
      ].join("\n"),
    );
    expect(html).not.toMatch(/katex|<math/);
    expect([...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => m[1])).toEqual([
      "https://x.test/?unit=$20",
    ]);
    for (const t of [
      "https://example.org/p?q=a\\b",
      "www.example.org",
      "가격은 US$10, 단위 $20 www.x.org a@b.org https://y.test",
      "AT&amp;amp;T",
      "+ 실적",
      "US$10 `x`",
      "a@b.org",
      "https://[::1]/?unit=$20",
      "US$10 보고서",
    ])
      expect(html).toContain(`<code>${t}</code>`);
  });
  it("renders code blocks with a language label, highlighting and a copy button", () => {
    const html = render("```python\nimport math\nprint(1)\n```");
    expect(html).toContain('class="codeblk"');
    expect(html).toContain("<span>python</span>");
    expect(html).toContain("hljs-keyword");
    expect(html).toContain('aria-label="코드 복사"');
  });
  it("renders inline and block math with KaTeX", () => {
    const html = render("inline $a^2$\n\n$$\n\\frac{1}{2}\n$$");
    expect(html).toContain('class="katex"');
    expect(html).toContain("katex-display");
  });
  it("opens links in a new tab without opener or referrer", () => {
    const html = render("[x](https://example.com)");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  const XSS = [
    '<img src="x" onerror="alert(1)">',
    "<script>alert(1)</script>",
    '<a href="javascript:alert(1)">raw</a>',
    "[click](javascript:alert(1))",
    "[click](JAVASCRIPT:alert(1))",
    "![img](javascript:alert(1))",
    '<iframe src="javascript:alert(1)"></iframe>',
    "<svg onload=alert(1)>",
    "$\\href{javascript:alert(1)}{x}$",
    "$\\url{javascript:alert(1)}$",
    '<div style="background:url(javascript:alert(1))">x</div>',
    "[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
  ];
  it.each(XSS)("never turns %s into live markup", (payload) => {
    const html = render(`before\n\n${payload}\n\nafter`);
    expect(html).not.toMatch(/<(script|iframe|svg|img|div style)\b/i);
    expect(html).not.toMatch(/<[a-z][^>]*\son\w+=/i);
    expect(html).not.toMatch(/(href|src)="\s*(javascript|data):/i);
    expect(html).toContain("after");
  });
  it("shows raw HTML as text instead of dropping it", () => {
    expect(render("<b>굵게</b>")).toContain("&lt;b&gt;굵게&lt;/b&gt;");
  });
});

describe("citation markers in the markdown view (#25, #150)", () => {
  const cited = (text: string, numbers: number[]) =>
    renderToStaticMarkup(
      createElement(Markdown, {
        text,
        cite: { numbers: new Set(numbers), render: (ns) => createElement("b", { "data-ns": ns.join(",") }) },
      }),
    );
  it("markers side by side are one chip; others, unlisted numbers and code stay apart", () => {
    const out = cited("가는 늘었다[1][3]. 나는[2] [4]. 배열 `a[1]`, 목록[9][2].", [1, 2, 3, 4]);
    expect([...out.matchAll(/data-ns="([^"]+)"/g)].map((m) => m[1])).toEqual(["1,3", "2,4", "2"]);
    expect(out).toContain("<code>a[1]</code>");
    expect(out).toContain("목록[9]");
  });
});

describe("paragraphs without a citation, marked in the answer (#202)", () => {
  const ANSWER = [
    "## 요약",
    "",
    "메모리 가격 회복이 증가를 이끌었어요[1].",
    "",
    "미국 수출 비중이 가장 컸어요.",
    "",
    "- **배경:** 메모리 가격이에요[1]",
    "- **전망:** 증가를 예상해요",
    "  - 하위 항목도 있어요",
    "",
    "| 자료 | 증가율 |",
    "|---|---|",
    "| 가 | 32% |",
    "",
    "> 인용문이에요.",
  ].join("\n");
  const range = (full: string, s: string) => {
    const start = full.indexOf(s);
    return { start, end: start + s.length };
  };
  const marked = (text: string, missing: { start: number; end: number }[], offset = 0) =>
    renderToStaticMarkup(
      createElement(Markdown, {
        text,
        offset,
        cite: { numbers: new Set([1]), render: () => createElement("b", null, "1"), missing, markId: "m1" },
      }),
    );
  const marks = (html: string) =>
    [...html.matchAll(/<(\w+)[^>]*data-cite-missing="m1"[^>]*>/g)].map((m) => m[1]);

  it("each range marks its paragraph, list item, table or quote in place — with a ⚠️, the text not repeated", () => {
    const missing = [
      range(ANSWER, "미국 수출 비중이 가장 컸어요."),
      range(ANSWER, "- **전망:** 증가를 예상해요"),
      range(ANSWER, "  - 하위 항목도 있어요"),
      range(ANSWER, "| 자료 | 증가율 |\n|---|---|\n| 가 | 32% |"),
      range(ANSWER, "> 인용문이에요."),
    ];
    const out = marked(ANSWER, missing);
    expect(marks(out)).toEqual(["p", "li", "li", "div", "blockquote"]);
    // The ⚠️ at the end of the paragraph's own text; the nested item has its own.
    expect(out).toMatch(
      /미국 수출 비중이 가장 컸어요\.<span class="cite-missing-badge" role="img" aria-label="출처 표시 없음"[^>]*>⚠️<\/span><\/p>/,
    );
    expect(out).toMatch(/증가를 예상해요\n?<span class="cite-missing-badge"[^>]*>⚠️<\/span>\n?<ul>/);
    expect(out.split("⚠️")).toHaveLength(6);
    // Every paragraph once: nothing is repeated.
    expect(out.split("미국 수출 비중이 가장 컸어요.")).toHaveLength(2);
    // Cited ones, the heading and the first item are not marked.
    expect(out).toMatch(/<p>메모리 가격 회복이 증가를 이끌었어요<b>1<\/b>\.<\/p>/);
    expect(out).toMatch(/<h2>요약<\/h2>/);
  });

  it("ranges point into the answer text: a later text part and later blocks use their offset", () => {
    const first = "앞 부분이에요[1].\n\n";
    const second = "뒷 문단이에요.\n\n또 다른 문단이에요[1].";
    const all = first + second;
    const out = marked(second, [range(all, "뒷 문단이에요.")], first.length);
    expect(marks(out)).toEqual(["p"]);
    expect(out).toMatch(/뒷 문단이에요\.<span class="cite-missing-badge"/);
  });

  it("whole-block ranges mark their block: a paragraph, a table", () => {
    const text = "자료를 찾아 볼게요.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n원하시면 더 정리해 드릴게요.";
    const out = marked(text, [
      range(text, "자료를 찾아 볼게요."),
      range(text, "| a | b |\n|---|---|\n| 1 | 2 |"),
      range(text, "원하시면 더 정리해 드릴게요."),
    ]);
    expect(marks(out)).toEqual(["p", "div", "p"]);
  });

  it("no ranges, or no note: nothing is marked", () => {
    expect(marks(marked(ANSWER, []))).toEqual([]);
    expect(render(ANSWER)).not.toContain("data-cite-missing");
  });
});

/** The ranges the server stores for an answer of these text parts (each part parsed on its own, review 3차). */
const rangesOf = (parts: string[]) => {
  const all = parts.join("");
  const starts = parts.map((_, k) => parts.slice(0, k).join("").length);
  return uncitedUnits(all, citationUnits(all, starts));
};

describe("one focus target per range, whatever the shape (#202 review 1차)", () => {
  /** An answer as text parts (a tool call between them), its ranges as the server computes them. */
  const CORPUS: string[][] = [
    ["- 첫 항목이에요\n\n  같은 항목의 둘째 문단이에요.\n\n끝[1]."],
    ["- 위 항목[1]\n  - 아래 항목이에요\n    - 더 아래예요\n- 다음 항목이에요"],
    ["앞 문장이고 ", "뒤 문장이에요.\n\n끝[1]."],
    ["가[1].\n\n$$\nx = 1\n$$\n\n나예요."],
    ["가[1].\n\n    들여쓴 코드 줄\n\n나예요."],
    ["가[1].\n\n<div>원시 HTML</div>\n\n나예요."],
    ["노선 | 대수\n|---|---|\n간선 | 30\n\n| a | b |\n|---|---|\n| 1 | 2 |"],
    ["> 인용문이에요.\n>\n> 둘째 줄이에요.\n\n가[1]."],
    ["첫 파트 문단이에요.\n\n", "- 항목이에요\n- 또 항목이에요[1]\n\n", "| a |\n|---|\n| 1 |"],
    ["1. 하나예요\n\n2. 둘이에요\n\n   이어진 문단이에요.\n\n3. 셋[1]"],
  ];
  const renderParts = (parts: string[], missing: { start: number; end: number }[]) => {
    let at = 0;
    return parts
      .map((t) => {
        const html = renderToStaticMarkup(
          createElement(Markdown, {
            text: t,
            offset: at,
            cite: {
              numbers: new Set([1]),
              render: () => createElement("b", null, "1"),
              missing,
              markId: "m1",
            },
          }),
        );
        at += t.length;
        return html;
      })
      .join("");
  };
  it("the summary's count is the number of places it moves to", () => {
    for (const parts of CORPUS) {
      const ranges = rangesOf(parts);
      expect(ranges.length, parts.join("|")).toBeGreaterThan(0);
      const html = renderParts(parts, ranges);
      expect(html.split('data-cite-missing="m1"').length - 1, parts.join("|")).toBe(ranges.length);
      // Each target is its own range's text, in the ranges' order.
      const all = parts.join("");
      const words = (t: string) => t.replace(/[^가-힣a-z0-9]+/gi, "");
      targets(html).forEach((got, k) => {
        const want = words(
          all
            .slice(ranges[k]!.start, ranges[k]!.end)
            .replace(/\[\d+\]/g, "")
            .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""),
        );
        expect(want.startsWith(words(got).slice(0, 4)), `${parts.join("|")} #${k}: ${got}`).toBe(true);
      });
    }
  });
  /** Each target's text (tags dropped, the ⚠️ out), in document order. */
  const targets = (html: string) =>
    html
      .split('data-cite-missing="m1"')
      .slice(1)
      .map((rest) => {
        // A table's ⚠️ comes first (above it): its text is the table's.
        const badgeFirst = /^[^>]*>\s*<span class="cite-missing-badge"/.test(rest);
        const seg = badgeFirst
          ? rest.slice(rest.indexOf("⚠️") + 2, rest.indexOf("</table>"))
          : rest.slice(0, rest.indexOf("⚠️"));
        const ann = /<annotation[^>]*>([^<]*)<\/annotation>/.exec(seg);
        const t = ann
          ? ann[1]!
          : (badgeFirst ? seg : seg.replace(/^[^>]*>/, "")).replace(/<[^>]*$/, "").replace(/<[^>]+>/g, "");
        // A code block's header ("code", "⧉ 복사") is not its text.
        return t
          .replace(/^code⧉ 복사/, "")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .trim();
      });

  it("math and code are not ranges; raw HTML is — its top-level text wrapped as the target, in order", () => {
    // `[x]: …` keeps the answer one block, so both formulas go through KaTeX in the same tree.
    const text =
      "가[1].\n\n$$\na = b\n$$\n\n$$\nx = y\n$$\n\n    들여쓴 코드 줄\n\n<div>원시 HTML</div>\n\n나예요.\n\n[x]: https://e.example";
    const html = renderParts([text], rangesOf([text]));
    expect(targets(html)).toEqual(["<div>원시 HTML</div>", "나예요."]);
    expect(html).toContain('<span class="katex-display">');
  });

  it("[n] in KaTeX's output is never a citation; only the server's marker positions are (review 3차)", () => {
    const text = "기준이에요[1].\n\n$$\nf[1]=2\n$$";
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text,
        cite: {
          numbers: new Set([1]),
          render: () => createElement("b", { "data-chip": "1" }, "1"),
          markers: [{ start: text.indexOf("[1]"), n: 1 }],
        },
      }),
    );
    expect(html.split('data-chip="1"')).toHaveLength(2);
    expect(html).toContain("f[1]=2</annotation>");
    // A [1] the server did not list at that position stays text.
    const two = "가[1]. 나[1].";
    const only = renderToStaticMarkup(
      createElement(Markdown, {
        text: two,
        cite: {
          numbers: new Set([1]),
          render: () => createElement("b", { "data-chip": "1" }, "1"),
          markers: [{ start: 1, n: 1 }],
        },
      }),
    );
    expect(only.split('data-chip="1"')).toHaveLength(2);
    expect(only).toContain("나[1].");
  });

  it("two raw HTML blocks in one quote are two targets, each wrapped where it is (review 5차)", () => {
    const text = "> <div>첫 블록</div>\n>\n> <div>둘째 블록</div>\n\n가[1].";
    const html = renderParts([text], rangesOf([text]));
    expect(targets(html)).toEqual(["<div>첫 블록</div>", "<div>둘째 블록</div>"]);
  });

  it("chips only where the server's marker maps through the source; an entity elsewhere moves nothing (review 4차)", () => {
    const text = "결론이에요[1]. A &amp; B의 x = a[1].length";
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        text,
        cite: {
          numbers: new Set([1]),
          render: () => createElement("b", { "data-chip": "1" }, "1"),
          markers: [{ start: text.indexOf("[1]"), n: 1 }],
        },
      }),
    );
    expect(html.split('data-chip="1"')).toHaveLength(2);
    expect(html).toContain("a[1].length");
    // A later block's offset: the marker of the second block is found there, not in the first.
    const two = "가는 없어요.\n\n나는 있어요[1].";
    const b = renderToStaticMarkup(
      createElement(Markdown, {
        text: two,
        cite: {
          numbers: new Set([1]),
          render: () => createElement("b", { "data-chip": "1" }, "1"),
          markers: [{ start: two.indexOf("[1]"), n: 1 }],
        },
      }),
    );
    expect(b.split('data-chip="1"')).toHaveLength(2);
  });

  it("a paragraph cut by a tool call: one target where it starts, the bar on the rest", () => {
    const parts = CORPUS[2]!;
    const cut = renderParts(parts, rangesOf(parts));
    expect(targets(cut)).toEqual(["앞 문장이고"]);
    expect(cut).toMatch(/<p class="cite-missing-block">뒤 문장이에요\./);
  });
});

describe("numbered lists' marker width (#261)", () => {
  it("gives each ol the digits of the largest number it shows, nothing else changed", () => {
    const html = render("2025. 지난해\n2026. 올해\n\n문단\n\n3. 재개\n\n문단\n\n1. 하나\n2. 둘\n\n- 글머리");
    expect(html).toContain(
      '<ol start="2025" style="--marker-digits:4">\n<li>지난해</li>\n<li>올해</li>\n</ol>',
    );
    expect(html).toContain('<ol start="3" style="--marker-digits:1">\n<li>재개</li>\n</ol>');
    expect(html).toContain('<ol style="--marker-digits:1">\n<li>하나</li>');
    expect(html).toContain("<ul>\n<li>글머리</li>\n</ul>");
  });
  it("counts from the start to the last item", async () => {
    const { markerDigits } = await import("../src/chat/list-markers.js");
    expect(markerDigits(undefined, 9)).toBe(1);
    expect(markerDigits(undefined, 10)).toBe(2);
    expect(markerDigits(95, 6)).toBe(3);
    expect(markerDigits(100, 2)).toBe(3);
    expect(markerDigits(2025, 2)).toBe(4);
    expect(markerDigits(3, 1)).toBe(1);
  });
});

describe("one `~` is a range, two strike through (#438)", () => {
  it.each(TILDE_CASES)("%s", (_, md, html, struck) => {
    const page = render(md);
    expect(page).toContain(html);
    expect(page.match(/<del>/g) ?? []).toHaveLength(struck);
  });
});
