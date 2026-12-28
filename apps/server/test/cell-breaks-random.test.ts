import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";
import { afterAll, describe, expect, it } from "vitest";
import { markdownHtml } from "../src/artifacts/markdown.js";
import { checkVersion, countMapLinks } from "../src/public-links/check.js";
import { readMarkdown } from "../src/public-links/markdown-links.js";
import { inCell, rng } from "./helpers/cell-breaks.js";

/**
 * #598, C7: the check before a public link reads a table with `<br>` as the page draws it — the same texts, the same
 * map links — in 20,000 random tables. What `markdownHtml` and `readMarkdown` give without the new option holds the
 * tag as text, and nothing else is different.
 */
const MAPS = "https://www.google.com/maps";
const PIECES = [
  ...["<br>", "<br>", "<br/>", "<br />", "<BR>", "<br >", "<br x>", "</br>", "&lt;", "&#60;br>", "<b>"],
  ...["`", "`", "**", "~~", "_", "|", "|", " ", " ", "\t", ".", "a", "<", ">"],
  ...["https://www.google.com", "/maps", MAPS, "[", "](x)", `](${MAPS})`, "![", "![", "[^n]", "[r]"],
];

/** The page's texts, without what the page adds of its own: the footnotes' heading, numbers and links back. */
function textsOf(html: string): string[] {
  const out: string[] = [];
  const own = (node: DefaultTreeAdapterTypes.ChildNode | undefined) =>
    !!node && "attrs" in node && node.attrs.some((a) => a.name === "data-footnote-backref");
  const walk = (parent: DefaultTreeAdapterTypes.ParentNode) => {
    for (const [k, node] of parent.childNodes.entries()) {
      if ("value" in node)
        out.push(own(parent.childNodes[k + 1]) ? node.value.replace(/ $/, "") : node.value);
      else if ("tagName" in node) {
        const label = node.attrs.some((a) => a.value === "footnote-label");
        if (!own(node) && !label && node.tagName !== "sup") walk(node);
      }
    }
  };
  walk(parseFragment(html));
  return shown(out);
}
const shown = (texts: string[]) => texts.map((s) => s.replace(/^\n|\n$/g, "")).filter((s) => s.trim());
function read(md: string, cellBreaks?: boolean) {
  const texts: string[] = [];
  const links: string[] = [];
  const sink = { link: (h: string) => links.push(h), text: (t: string) => texts.push(t), html: () => {} };
  readMarkdown(md, sink, undefined, cellBreaks);
  return { texts: shown(texts), links };
}
const TAG = /<br ?\/?>/gi;
const asText = (tag: string) => tag.replace("<", "&lt;").replace(">", "&gt;");

const BATCHES = 40;
const EACH = 500;
describe("random tables (#598)", () => {
  let compared = 0;
  let broken = 0;
  let ran = 0;
  // Fewer tables compared, or fewer of them with a break, would let the comparison pass without checking anything.
  afterAll(() => {
    if (ran < BATCHES) return; // one batch run by itself
    expect(compared).toBeGreaterThanOrEqual(19_000);
    expect(broken).toBeGreaterThanOrEqual(9_000);
  });
  it.each(Array.from({ length: BATCHES }, (_, k) => 598 + k))("batch %i", (seed) => {
    const next = rng(seed);
    for (let k = 0; k < EACH; k++) {
      let cell = "";
      for (let j = 2 + next(9); j; j--) cell += PIECES[next(PIECES.length)];
      const md = `${k % 4 ? "" : `${cell}\n\n`}${inCell(cell)}${k % 3 ? "" : "\n\n[^n]: z\n[r]: x"}`;
      const page = markdownHtml(md, false, true);
      compared++;
      if (page.search(TAG) >= 0) broken++;
      const now = read(md, true);
      expect(now.texts, md).toEqual(textsOf(page));
      const { mapLinks = 0 } = checkVersion({ version: 1, title: "t", kind: "markdown", content: md });
      expect(mapLinks, md).toBe(countMapLinks(page, "html"));
      // Without the option the tag is text on the page, and is read as such; all else is the same.
      const plain = markdownHtml(md);
      expect(plain, md).toBe(page.replace(TAG, asText));
      expect(read(md), md).toEqual({ texts: textsOf(plain), links: now.links });
    }
    ran++;
  });
});
