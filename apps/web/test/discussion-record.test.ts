import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DiscussionTurn } from "@agentlee/shared";
import { serveVersion } from "../../server/src/artifacts/serve.js";
import { planWith, quoted, renderDiscussion } from "../../server/src/research/discussion-text.js";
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
const words = (t: string) => t.replace(/&(lt|gt|amp|quot|#x27|#39);/g, (_, e: string) => ENTITY[e]!);
/** The text shown inside each outermost `tag` of a page. */
function shownIn(html: string, tag: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let text = "";
  for (const [token, close, name] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)[^>]*>|[^<]+/g)) {
    if (name === tag) {
      if (close) {
        if (--depth === 0) out.push(text);
      } else if (depth++ === 0) text = "";
    } else if (name === "br") text += "\n";
    else if (!name) text += words(token);
  }
  return out;
}

const PLAN = planWith("작은 부엌", "analyze", [
  { name: "가람", care: "값", against: false },
  { name: "나루", care: "시간", against: false },
  { name: "다온", care: "자리", against: true },
]);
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

const TEXTS: [string, string][] = [
  ["a callout's marker first", "[!WARNING]\n불을 켜 둔다."],
  ["… in a list, in a quote", "- [!NOTE]\n> [!TIP]\n> 둘째 줄"],
  ["a link's definition", "[이름]: https://example.org/a\n이 줄은 남는다."],
  ["… in a list", "- [이름]: https://example.org/a\n1. [둘]: 뜻"],
  ["a footnote's", "[^1]: 각주의 글\n본문[^1]"],
  ["a code fence", "```js\nconst a = 1;\n```\n뒤의 글"],
  ["a fence left open", "~~~\n열어 둔 글\n````mermaid\ngraph TD"],
  ["a code mark left open", "`열고 닫지 않음\n다음 줄"],
  ["a heading and a rule", "# 제목처럼\n글\n===\n끝"],
  ["a link's address", "이 [글](https://example.org/b)을 보라"],
  ["raw HTML left open", "<div>\n<!-- 남는 말 -->\n<b>굵게"],
  ["money, twice", "하나는 $5이고 다른 하나는 $10이다."],
  ["an indented line", "앞\n\n    들여 쓴 글\n\t[탭]: 뒤"],
];

describe.each(Object.entries(drawn))("토론 기록 as %s shows it", (_, draw) => {
  it.each(TEXTS)("%s: every word, and the next person's text whole", (_, written) => {
    const html = draw(
      renderDiscussion({
        question: written,
        clarify: null,
        plan: PLAN,
        date: "2027-01-01",
        turns: [
          turn("p1", 1, { body: written }),
          turn("p2", 1, { body: "다음 사람의 글" }),
          turn("p1", 3, { changed: written, objection: written }),
        ],
        closing: "## 모인 곳",
      }),
    );
    // Without the marks a renderer draws as shapes (a heading's, a rule's, a list's, a quote's, a code span's).
    // The app's bar over a code block is its own, not the writer's.
    const plain = (t: string) =>
      t
        .replace("code⧉ 복사", "")
        .replace(/^\s*\d+\. /gm, "")
        .replace(/[#=>`\-\s]/g, "");
    expect(shownIn(html, "blockquote").map(plain)).toEqual(
      [written, written, "다음 사람의 글", "글", written, written].map(plain),
    );
    expect(shownIn(html, "h3")).toEqual(["가람", "나루", "가람"]);
    expect(shownIn(html, "aside")).toEqual([]);
  });

  it("lines stay lines", () => {
    const [q] = shownIn(draw(quoted("첫 줄\n둘째 줄\n\n셋째 줄")), "blockquote");
    const lines = q!.split("\n").map((l) => l.trim());
    expect(lines.filter(Boolean)).toEqual(["첫 줄", "둘째 줄", "셋째 줄"]);
  });
});
