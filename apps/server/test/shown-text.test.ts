import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { markdownHtml } from "../src/artifacts/markdown.js";
import { showsKnown } from "../src/artifacts/shown.js";
import { checkVersion, countMapLinks } from "../src/public-links/check.js";
import { readMarkdown } from "../src/public-links/markdown-links.js";
import { knownSecrets, scrubKnown } from "../src/secrets/known.js";
import { inCell, rng, shown, textsOf } from "./helpers/cell-breaks.js";

/**
 * #602: a document's text is read as its page shows it, and the check for registered values answers by that text. Every
 * value here is made up for the test.
 */
afterEach(() => knownSecrets.clear());

function read(md: string): string[] {
  const texts: string[] = [];
  readMarkdown(md, { link: () => {}, html: () => {}, text: (t) => void texts.push(t) });
  return shown(texts);
}
const holds = (texts: string[], value: string) => texts.some((t) => t.includes(value));
const knowOnly = (value: string) => {
  knownSecrets.clear();
  knownSecrets.add(value);
};
const bare = (text: string) => text.replace(/^🖼 /, "");
/** Made-up values close to the page's texts: two neighbours joined, one character taken out, or one put in. */
function near(page: string[], next: (n: number) => number): string[] {
  return page.map((text, k) => {
    const c = [...bare(text)];
    const how = next(3);
    if (how === 0) return c.join("") + bare(page[k + 1] ?? "");
    c.splice(next(c.length), how === 1 ? 1 : 0, ...(how === 1 ? [] : ["7"]));
    return c.join("");
  });
}
/**
 * The document's texts and the values near them that the page does not hold — those the scrub of the source does not
 * see — judged each by itself: the wrong answers, and how many were judged. What the page holds is asked of its HTML.
 */
function misjudged(md: string, page: string[], got: string[], next: (n: number) => number) {
  const wrong: string[] = [];
  let values = 0;
  let there = 0;
  let absent = 0;
  const judge = (value: string): boolean | undefined => {
    if (value.length < 8 || md.includes(value)) return undefined;
    knowOnly(value);
    if (scrubKnown(md) !== md) return undefined;
    const want = holds(page, value);
    const shows = showsKnown("markdown", md);
    if (shows !== want || !knownSecrets.wholes().includes(value))
      wrong.push(`${want ? "missed" : "over"} ${JSON.stringify({ md, value })}`);
    return shows;
  };
  for (const value of new Set([...page, ...got].map(bare))) {
    const shows = judge(value);
    if (shows !== undefined) values++;
    if (shows) there++;
  }
  for (const value of new Set(near(page, next))) if (!holds(page, value) && judge(value) === false) absent++;
  return { wrong, values, there, absent };
}

const A = "Synth|Made_9|up-77";
const a = A.replaceAll("|", "\\|");
const B = "Synth Made 9 up-77";
const b = B.replace(" 9", "\n9");
const every = (md: string, first: string, more: string) => first + md.replaceAll("\n", `\n${more}`);
const inA = inCell(`\`${a}\``);
const inB = `키 \`${b}\` 끝`;

describe("a text of the page is read as it is there (#602)", () => {
  it.each([
    ["A", 1, `| \`${a}\` | b |\n|---|---|\n| x | y |`, A],
    ["A", 2, inA, A],
    ["A", 3, every(inA, "> ", "> "), A],
    ["A", 4, every(inA, "- ", "  "), A],
    ["A", 5, `글[^n]\n\n[^n]: 가\n\n    ${inA.replaceAll("\n", "\n    ")}`, A],
    ["A", 6, inCell(`**\`${a}\`** 끝`), A],
    ["A", 7, inCell(`\`\` ${a} \`\``), A],
    ["A", 8, inCell(`![\`${a}\`](https://e.example/i.png)`), A],
    ["B", 1, inB, B],
    ["B", 2, inB.replace("\n", "\r\n"), B],
    ["B", 3, every(inB, "> ", "> "), B],
    ["B", 4, every(inB, "- ", "  "), B],
    ["B", 5, `${inB}\n===`, B],
    ["B", 6, "![Synth-**Made**-9-up77](https://e.example/i.png)", "Synth-Made-9-up77"],
    ["B", 7, "![Synth-`Made`-9-up77](https://e.example/i.png)", "Synth-Made-9-up77"],
    ["B", 8, "> ```\n> Synth-line-one\n> Synth-line-two\n> ```", "Synth-line-one\nSynth-line-two"],
  ])("%s, case %i", (_at, _n, md, value) => {
    const page = textsOf(markdownHtml(md));
    expect(read(md)).toEqual(page);
    expect(holds(page, value)).toBe(true);
    knowOnly(value);
    expect(scrubKnown(md)).toBe(md);
    expect(showsKnown("markdown", md)).toBe(true);
    knowOnly(`${value}7`);
    expect(showsKnown("markdown", md)).toBe(false);
  });

  it("another value is not taken for it", () => {
    const others: [md: string, values: string[]][] = [
      [
        inA,
        [
          A.replace("|", "\\|"),
          A.replaceAll("|", "\\\\|"),
          A.replaceAll("|", ""),
          A.replaceAll("|", "\\"),
          A.replace("|", "||"),
          A.replace("S", "s"),
        ],
      ],
      [
        inB,
        [
          B.replace(" 9", "  9"),
          B.replace(" 9", "\t9"),
          B.replace(" 9", "9"),
          B.replace(" 9", "\r\n9"),
          B.replace(" 9", "\u00a09"),
          B.replace("S", "s"),
        ],
      ],
    ];
    for (const [md, values] of others)
      for (const value of values) {
        knowOnly(value);
        expect(scrubKnown(md), value).toBe(md);
        expect(holds(textsOf(markdownHtml(md)), value), value).toBe(false);
        expect(showsKnown("markdown", md), value).toBe(false);
      }
  });

  it("one that stands in the source is the scrub's, as before", () => {
    for (const [md, value] of [
      [inA, a],
      [inB, b],
    ] as const) {
      knowOnly(value);
      expect(scrubKnown(md)).not.toContain("Synth");
      expect(showsKnown("markdown", scrubKnown(md))).toBe(false);
    }
  });

  it.each([
    [1, "![`Synth\\|Made_9`&amp;up-77](https://e.example/i.png)", "Synth\\|Made_9&up-77"],
    [2, "![Synth&amp;`Made\\|up-77`](https://e.example/i.png)", "Synth&Made\\|up-77"],
    [3, "![`Synth\\|Made`**up-77**](https://e.example/i.png)", "Synth\\|Madeup-77"],
  ])("a document whose page has no whole value is not refused, case %i", (_n, text, value) => {
    const md = inCell(text);
    knowOnly(value);
    expect(scrubKnown(md)).toBe(md);
    expect(holds(textsOf(markdownHtml(md)), value)).toBe(false);
    expect(showsKnown("markdown", md)).toBe(false);
  });
});

const BATCHES = 40;
const EACH = 500;
const batches = (seed: number) => Array.from({ length: BATCHES }, (_, k) => seed + k);

/** How many cells are looked at: each once. */
function cellsOf(html: string): number {
  let cells = 0;
  type Parent = DefaultTreeAdapterTypes.ParentNode;
  const marked = (parent: Parent, code: boolean): boolean =>
    parent.childNodes.some((node) =>
      "value" in node
        ? code && node.value.includes("|")
        : "tagName" in node && marked(node, code || node.tagName === "code"),
    );
  const walk = (parent: Parent) => {
    for (const node of parent.childNodes)
      if ("tagName" in node) {
        if (node.tagName !== "td" && node.tagName !== "th") walk(node);
        else if (marked(node, false)) cells++;
      }
  };
  walk(parseFragment(html));
  return cells;
}

const PIECES = [
  ...["`a\\|bc`", "`Synth\\|9-7`", "``x\\|\\|y``", "`", "`", "\\|", "\\", "\\\\", " ", "a", "bc", "**", "~~"],
  ...["&amp;", "&#124;", "<b>", "[", "](x)", "![", "https://www.google.com/maps", "[^n]", "<", ">", "$"],
];
describe("random documents, A (#602)", () => {
  const seen = { ran: 0, cells: 0, values: 0, absent: 0, letters: 0 };
  // Fewer than these would let the comparison pass without checking anything.
  afterAll(() => {
    if (seen.ran < BATCHES) return; // one batch run by itself
    expect(seen.cells).toBeGreaterThanOrEqual(5_000);
    expect(seen.values).toBeGreaterThanOrEqual(5_000);
    expect(seen.letters).toBeGreaterThanOrEqual(500);
    expect(seen.absent).toBeGreaterThanOrEqual(5_000);
  });
  it.each(batches(6020))("batch %i", (seed) => {
    const next = rng(seed);
    const other = rng(-seed);
    const wrong: unknown[] = [];
    for (let k = 0; k < EACH; k++) {
      let c = "";
      for (let j = 2 + next(8); j; j--) c += PIECES[next(PIECES.length)];
      const table = k % 5 ? inCell(c) : `| ${c} | b |\n|---|---|\n| x | ${c} |`;
      const md = `${table}${k % 3 ? "" : "\n\n[^n]: z"}`;
      const html = markdownHtml(md);
      seen.cells += cellsOf(html);
      const letters: string[] = [];
      const page = textsOf(html, letters);
      const got = read(md);
      // A formula's own one-letter texts may be handed out or not, none more often than the page has it; every other
      // text is the page's, in its order.
      let at = 0;
      const extra = got.filter((x) => x !== page[at] || (at++, false));
      const added = extra.filter((x) => {
        const from = letters.indexOf(x.trim());
        if (from >= 0) letters.splice(from, 1);
        return from < 0;
      });
      seen.letters += extra.length;
      if (at < page.length || added.length) wrong.push({ md, got, page, added });
      const { mapLinks = 0 } = checkVersion({ version: 1, title: "t", kind: "markdown", content: md });
      const links = countMapLinks(markdownHtml(md, false, true), "html");
      if (mapLinks !== links) wrong.push({ md, mapLinks, links });
      const judged = misjudged(md, page, got, other);
      wrong.push(...judged.wrong);
      seen.values += judged.values;
      seen.absent += judged.absent;
    }
    expect(wrong).toEqual([]);
    seen.ran++;
  });
});

const WORDS = ["`", "`", "``", "\n", "\n", " ", " ", "Synth", "9-7", "a", "bc", "**", "_", "가"];
const HEADS = [
  ["", ""],
  ["> ", "> "],
  ["- ", "  "],
  ["1. ", "   "],
  ["> - ", ">   "],
] as const;
describe("random documents, B (#602)", () => {
  const seen = { ran: 0, documents: 0, absent: 0 };
  afterAll(() => {
    if (seen.ran < BATCHES) return;
    expect(seen.documents).toBeGreaterThanOrEqual(4_000);
    expect(seen.absent).toBeGreaterThanOrEqual(5_000);
  });
  it.each(batches(6120))("batch %i", (seed) => {
    const next = rng(seed);
    const other = rng(-seed);
    const words = (n: number) => {
      let c = "가";
      for (let j = n; j; j--) c += WORDS[next(WORDS.length)];
      return c.replace(/\n[ \n]*/g, "\n가");
    };
    const wrong: unknown[] = [];
    for (let k = 0; k < EACH; k++) {
      const [first, more] = HEADS[k % HEADS.length]!;
      let c = words(4 + next(8));
      if (k % 3 === 0) c += `![${words(3 + next(4)).replace(/\n/g, " ")}](https://e.example/i.png)`;
      const md = every(c, first, more).trimEnd();
      const page = textsOf(markdownHtml(md));
      const got = read(md);
      if (JSON.stringify(got) !== JSON.stringify(page)) wrong.push({ md, got, page });
      const judged = misjudged(md, page, got, other);
      wrong.push(...judged.wrong);
      seen.absent += judged.absent;
      if (judged.there) seen.documents++;
    }
    expect(wrong).toEqual([]);
    seen.ran++;
  });
});
