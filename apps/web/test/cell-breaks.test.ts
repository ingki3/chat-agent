import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { citationMarkers, isBreakTag } from "@agentlee/shared";
import Markdown from "../src/chat/Markdown.js";
import { markdownHtml } from "../../server/src/artifacts/markdown.js";
import { inCell, rng } from "../../server/test/helpers/cell-breaks.js";

/**
 * `<br>` in a table cell is a line break (#598), in the app (react-markdown) and on the server's pages (micromark) at
 * the same places and with the same text around it.
 */
const app = (text: string, props: object = {}) =>
  renderToStaticMarkup(createElement(Markdown, { text, ...props }));
const server = (text: string) => markdownHtml(text, false, true);
/** The last cell of each body row, with what the two renderers only write differently made the same. */
const lastCells = (html: string) =>
  [...html.matchAll(/<td>([^]*?)<\/td>\s*<\/tr>/g)].map((m) =>
    m[1]!
      .replace(/^[^]*<td>/, "")
      .replace(/<br ?\/?>/gi, "<br>")
      .replace(/ (target|rel|class)="[^"]*"/g, "")
      .replace(/&#x27;/g, "'"),
  );
const td = (html: string) => lastCells(html).at(-1)!;

/** [what is written in the cell, what the cell holds]. */
const BREAKS: [string, string][] = [
  ["가<br>나", "가<br>나"],
  ["가<br/>나", "가<br>나"],
  ["가<br />나", "가<br>나"],
  ["가<BR>나", "가<br>나"],
  ["가<Br />나", "가<br>나"],
  ["a<br><br>b", "a<br><br>b"],
  ["• 하나<br>• 둘", "• 하나<br>• 둘"],
  ["가 <br/>  나", "가 <br>  나"],
  ["**a<br>b**", "<strong>a<br>b</strong>"],
  ["[a<br>b](https://e.com)", '<a href="https://e.com">a<br>b</a>'],
  // The code after a break keeps its spaces.
  ["예<br>`  명령`", "예<br><code>  명령</code>"],
  ["예<br>`\t명령 `", "예<br><code>\t명령 </code>"],
  ["예<br> **x** `  y`", "예<br> <strong>x</strong> <code>  y</code>"],
];
const TEXT: [string, string][] = [
  ["`<br>`", "<code>&lt;br&gt;</code>"],
  ["가\\<br>나", "가&lt;br&gt;나"],
  ["가&lt;br&gt;나", "가&lt;br&gt;나"],
  ["![a<br>b](https://e.com/i.png)", '<a href="https://e.com/i.png">🖼 a&lt;br&gt;b</a>'],
  ['가<br class="x">나', "가&lt;br class=&quot;x&quot;&gt;나"],
  ["가<br onclick=alert(1)>나", "가&lt;br onclick=alert(1)&gt;나"],
  ["가<br >나", "가&lt;br &gt;나"],
  ["가<br\t/>나", "가&lt;br\t/&gt;나"],
  ["가</br>나", "가&lt;/br&gt;나"],
  ["가<br", "가&lt;br"],
  ["가<hr>나", "가&lt;hr&gt;나"],
  ["<b>x</b>", "&lt;b&gt;x&lt;/b&gt;"],
  ["<script>x</script>", "&lt;script&gt;x&lt;/script&gt;"],
  ["가<!--<br>-->나", "가&lt;!--&lt;br&gt;--&gt;나"],
  ['<a title="<br>">', "&lt;a title=&quot;&lt;br&gt;&quot;&gt;"],
];

describe("a table cell's <br> (#598)", () => {
  it.each(BREAKS)("C1: %j is a line break, in the app and on the server's page", (written, held) => {
    expect(td(app(inCell(written)))).toBe(held);
    expect(td(server(inCell(written)))).toBe(held);
  });
  it.each(TEXT)("C3, C4: %j stays text", (written, held) => {
    expect(td(app(inCell(written)))).toBe(held);
    expect(td(server(inCell(written)))).toBe(held);
  });
  it("C1: in a head cell too", () => {
    const md = "| 가<br>나 | b |\n|---|---|\n| x | y |";
    expect(app(md)).toContain("<th>가<br/>나</th>");
    expect(server(md)).toContain("<th>가<br>나</th>");
  });
  it("outside a table it stays text: a paragraph, a list, a quote, a heading, a code block", () => {
    for (const md of ["문단<br>둘", "<br>", "- 가<br>나", "> 가<br>나", "## 가<br>나", "```\n가<br>나\n```"])
      for (const html of [app(md), server(md)]) {
        expect(html, md).not.toMatch(/<br/i);
        expect(html, md).toContain("&lt;br&gt;");
      }
  });
  it("one rule: the three forms in any case, nothing before or after", () => {
    for (const tag of ["<br>", "<br/>", "<br />", "<BR>", "<bR />"]) expect(isBreakTag(tag), tag).toBe(true);
    for (const tag of ["<br >", "<br  />", "<br>\n", " <br>", "<br><br>", "</br>", "<br x>", "<b>", ""])
      expect(isBreakTag(tag), JSON.stringify(tag)).toBe(false);
  });
  it("C6: the numbers around a break are chips where they are written", () => {
    const text = inCell("늘었다[1]<br>  줄었다[2]<br>[1]");
    const html = app(text, {
      cite: {
        numbers: new Set([1, 2]),
        render: (n: number[]) => `{${n.join()}}`,
        markers: citationMarkers(text),
      },
    });
    expect(td(html)).toBe("늘었다{1}<br>  줄었다{2}<br>{1}");
  });
  it.each([5981, 5982, 5983, 5984, 5985])("C2: 1,000 random cells are the same in both (seed %i)", (seed) => {
    const next = rng(seed);
    const pieces = ["<br>", "<br/>", "<BR />", "<br >", "`", "`", " ", "  ", "\t", "가", "**", "["];
    pieces.push("](https://e.com/a)", "![", "<b>", "&lt;br&gt;");
    let broken = 0;
    // 50 rows to a table: most of the time goes to setting up a render, not to a cell (#325).
    for (let k = 0; k < 1000; k += 50) {
      const cells = Array.from({ length: 50 }, () => {
        let cell = "x";
        for (let j = 2 + next(8); j; j--) cell += pieces[next(pieces.length)];
        return `${cell}y`;
      });
      const table = inCell(cells.join(" |\n| x | "));
      const [inApp, onPage] = [lastCells(app(table)), lastCells(server(table))];
      expect([inApp.length, onPage.length]).toEqual([50, 50]);
      for (const [i, cell] of cells.entries()) {
        expect(inApp[i], JSON.stringify(cell)).toBe(onPage[i]);
        if (onPage[i]!.includes("<br>")) broken++;
      }
    }
    expect(broken).toBeGreaterThan(300);
  });
});
