import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DiscussionTurn } from "@agentlee/shared";
import { serveVersion } from "../../server/src/artifacts/serve.js";
import { planWith, renderDiscussion } from "../../server/src/research/discussion-text.js";
import Markdown from "../src/chat/Markdown.js";

/**
 * 토론 기록 (#665 C14): what a reader of the document sees is what was written — drawn by the app and in the downloaded
 * HTML, which read the same markdown with two renderers.
 */
const drawn: Record<string, (md: string) => string> = {
  "the app": (md) => renderToStaticMarkup(createElement(Markdown, { text: md, visual: true })),
  "the downloaded HTML": (md) => serveVersion("markdown", "제목", md)!.body,
};

const ENTITY: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', "#x27": "'", "#39": "'" };
const words = (t: string) =>
  t.replace(/<[^>]*>/g, "").replace(/&(lt|gt|amp|quot|#x27|#39);/g, (_, e: string) => ENTITY[e]!);
/** The text of every element `tag` (one not inside another of it), character by character. */
const shownIn = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}(?: [^>]*)?>([^]*?)</${tag}>`, "g"))].map((m) => words(m[1]!));

const PLAN = planWith("작은 부엌", "analyze", [
  { name: "가람", care: "값", against: false },
  { name: "나루", care: "시간", against: false },
  { name: "다온", care: "자리", against: true },
])!;
const turn = (person: string, round: 1 | 2 | 3, over: Partial<DiscussionTurn>): DiscussionTurn => ({
  person,
  round,
  status: "done",
  line: "줄임",
  body: "글",
  changed: "",
  objection: "",
  ...over,
});

/** Every mark of CommonMark, GFM, the formulas and the callouts, block and inline, in a text that does not mean it. */
const TEXTS: [string, string][] = [
  ["a callout's marker first", "[!WARNING]\n불을 켜 둔다."],
  ["… in a list, in a quote", "- [!NOTE]\n> [!TIP]\n> 둘째 줄"],
  ["a link's definition", "[이름]: https://example.org/a\n이 줄은 남는다."],
  ["… in a list", "- [이름]: https://example.org/a\n1. [둘]: 뜻"],
  ["a word the closing defines, and its footnote", "[정리]와 [글][정리], [정리][], 각주[^1]"],
  ["a footnote's", "[^1]: 각주의 글\n본문[^1]"],
  ["a code fence", "```js\nconst a = 1;\n```\n뒤의 글"],
  ["a fence left open", "~~~\n열어 둔 글\n````mermaid\ngraph TD"],
  ["code in a line, and a mark left open", "`a  b` 그리고 `` ` `` 뒤\n`열고 닫지 않음\n다음 줄"],
  ["a heading and a rule", "# 제목처럼 #\n글\n===\n둘\n---\n끝\n***\n* * *\n___\n######"],
  ["lists", "- 하나\n  - 둘\n+ 셋\n* 넷\n3. 다섯\n1) 여섯\n-\n2."],
  ["check boxes", "- [ ] 남은 일\n- [x] 끝난 일\n1. [X] 셋"],
  ["a quote", "> 남의 말\n>> 더 안쪽\n이어서"],
  [
    "a link, a picture",
    '이 [글](https://example.org/b "이름")을, ![그림 설명](https://example.org/c.png)을 보라',
  ],
  [
    "addresses",
    "https://example.org/a_b_c?x=1&copy=2*3*4 www.example.org/*a* me@example.org <https://example.org/d> <me@example.org>",
  ],
  ["an address in marks", "**https://example.org/*a*** [https://example.org/[b]] https://example.org/!*<b>*"],
  [
    "raw HTML left open",
    "<div>\n<!-- 남는 말 -->\n<b>굵게\n\n<script>\n글\n\n<br>줄<br/>과 <? 지시 ?> <![CDATA[ 글 ]]> </p>",
  ],
  ["a tag over two lines", '앞 <a\nhref="x">글</a\n> 뒤 <!-- 남는\n말 -->'],
  ["character references", "&amp; &copy; &#35; &#x41; &nbsp;끝 &lt;b&gt; AT&T &없음;"],
  ["backslashes", "\\* \\\\ \\[a\\] C:\\새\\n \\$5$ 줄 끝\\\n다음 줄 \\"],
  [
    "emphasis in words and numbers",
    "5*3*2, 가로*세로*높이, 2**3**4, **굵게**, _기울임_, __init__, ***셋***, a_b_c, * 혼자",
  ],
  ["struck out", "~~지운 말~~ 7~18시 ~하나~ ~~~셋"],
  ["money, a formula", "하나는 $5이고 다른 하나는 $10이다. $$x^2$$\n$$\ny\n$$"],
  ["a table, a row longer than its head", "| 가 | 나 |\n|---|:-:|\n| 1 | 2 | 남는 말 |\n| 3 |\n이어진 글"],
  ["… without the outer bars", "가|나\n-|-\n1|2|남는 말"],
  [
    "… of one column, in a list, in a quote",
    "가\n:-\n남는|말\n- 가|나\n  -|-\n  1|2|남는 말\n> |가\n> |-\n> |1|남는 말\n1. |-|",
  ],
  ["an indented line", "앞\n\n    들여 쓴 글\n\t[탭]: 뒤\n-     목록 속"],
  ["two spaces at a line's end, blank lines", "첫 줄  \n둘째 줄\n\n\n셋째 줄\r\n넷째 줄"],
];

describe.each(Object.entries(drawn))("토론 기록 as %s shows it", (_, draw) => {
  /** Every text in a box of its own, each character of it — and nothing of it drawn as something else. */
  const asWritten = (written: string) => {
    const html = draw(
      renderDiscussion({
        question: written,
        clarify: { question: written, answer: written },
        plan: PLAN,
        date: "2027-01-01",
        turns: [
          turn("p1", 1, { body: written }),
          turn("p2", 1, { body: "다음 사람의 글" }),
          turn("p1", 3, { body: written, changed: written, objection: written }),
          turn("p2", 3, {}),
        ],
        asks: [{ person: "p1", status: "done", parts: [{ to: ["p2"], text: written }] }],
        answers: [{ person: "p2", status: "done", parts: [{ q: "p1-1", text: written }] }],
        closing: "맺음\n\n[정리]: https://example.org/z\n[이름]: https://example.org/y\n\n[^1]: 정리의 각주",
      }),
    );
    // A box ends its last line. In the card's order: the topic, the first opinions, the question, it again with its
    // answer, the revised ones, and of each the first line, the one now, what changed and what stays.
    const first = [written, written, written, written, "다음 사람의 글"];
    const talked = [written, written, written];
    const last = [written, "글", "줄임", "줄임", written, written, "줄임", "줄임"];
    expect(shownIn(html, "pre")).toEqual([...first, ...talked, ...last].map((t) => `${t}\n`));
    expect(html.match(/<code class="(?:hljs )?language-글">/g)).toHaveLength(16);
    expect(shownIn(html, "h1")).toEqual(["작은 부엌"]);
    expect(shownIn(html, "h3")).toEqual("가람 나루 가람 나루 가람 나루 가람 나루".split(" "));
    expect(shownIn(html, "li")).toEqual(["가람: 값", "나루: 시간", "다온: 자리 — 반대를 맡음"]);
    expect(shownIn(html, "p").filter((p) => p === "적지 않았어요")).toHaveLength(2);
    for (const tag of ["aside", "table", "blockquote", "math", "del", "em", "hr"])
      expect(shownIn(html, tag), tag).toEqual([]);
  };

  it.each(TEXTS)("%s", (_, written) => asWritten(written));

  it("any marks side by side", () => {
    const pieces =
      "* ** _ __ ` `` ``` ```` ```글 ```chart ~~ ~~~ $ $$ [ ] ( ) ]( ![ [^1] [! < > </b> <b> & &amp; &#35; \\ | |-|-| :- - + # 1. 1) = === --- : ! . @ https:// www. a.b 가 나 a 1".split(
        " ",
      );
    const between = ["", "", "", " ", "\n", "\n\n", "\t", "\n    "];
    let seed = 665;
    const pick = (from: readonly string[]) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return from[(seed >>> 8) % from.length]!;
    };
    for (let n = 0; n < 150; n++) {
      const text = Array.from({ length: 14 }, () => pick(pieces) + pick(between)).join("");
      if (text.trim()) asWritten(text);
    }
  });
});

it("the app folds a box's long lines, in the page's own letters, with no head of a code block over it", () => {
  const css = fs
    .readFileSync(new URL("../src/styles.css", import.meta.url), "utf8")
    .replace(/\/\*[^]*?\*\/|\s+/g, " ")
    .replace(/ +/g, " ");
  const rule = (selector: string) => css.split(`} ${selector} { `)[1]?.split(" }")[0];
  expect(rule(".codeblk:has(> pre > code.language-글) .ch")).toBe("display: none;");
  const text = rule(".codeblk pre:has(> code.language-글), .codeblk pre > code.language-글");
  for (const said of ["white-space: pre-wrap;", "overflow-wrap: anywhere;", "font: inherit;"])
    expect(text).toContain(said);
});
