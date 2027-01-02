// @module-tag browser
// Every test here carries the tag `browser` (#377): in CI they run in the tagged shard, which installs the Chrome
// Headless Shell (the other shards filter the tag out; loading this file needs no browser).
import zlib from "node:zlib";
import { DeckStyle } from "@agentlee/shared";
import { afterAll, describe, expect, it } from "vitest";
import { findBrowser, sandboxedLauncher, unsandboxedLauncher } from "../src/artifacts/browser.js";
import { deckHtml } from "../src/artifacts/deck.js";
import { maybeDeck } from "../src/artifacts/deck-fit.js";
import { exportDocument, RENDER_LIMITS, Renderer } from "../src/artifacts/export.js";
import { deckBefore } from "./helpers/deck-before.js";
import { readPdf, readPdfItems } from "./helpers/doc-parse.js";

/**
 * #478 C5: a deck's PDF and PNG as the product's renderer makes them — a 16:9 page to a slide, its overflow on the next
 * page; the slides one under the other in the picture, up to its height limit. Synthetic slides only.
 */
const BROWSER = findBrowser();
// Defined in every CI shard, so that the one with the browser runs it.
if (process.env.CI) it("CI has the headless shell", () => expect(BROWSER).toBeDefined());
/** Each render's charts as they are laid out when it is captured, CSS px: how high, and how high its smallest letters. */
const measured: { chart: number; letters: number }[] = [];
/** Each table of the last render, as wide as its paper: its letters and width, those of its code (the first's width), whether it was changed, its rows, and what of it is past the slide or cut inside a word. `least`: the narrowest cell with a cut word, of the slide's inside. `gaps`: how wide each of some spaces in a row is drawn, of its letters' size. A chart's own only when changed. */
const fitted: {
  px: number;
  width: number;
  code: number[];
  codeWidth: number;
  touched: boolean;
  rows: string[][];
  out: string[];
  broken: string[];
  least: number;
  gaps: number[];
}[] = [];
/** Each slide of the last render: where in it each element that shows stands, how large, and its letters' size. */
const placed: number[][] = [];
const PLACES = `JSON.stringify([...document.querySelectorAll("main > section")].map((s) => { const o = s.getBoundingClientRect(); return [...s.querySelectorAll("*")].flatMap((e) => { const r = e.getBoundingClientRect(); return !r.width && !r.height ? [0, 0, 0, 0, 0] : [r.left - o.left, r.top - o.top, r.width, r.height, parseFloat(getComputedStyle(e).fontSize)]; }); }))`;
const TABLES = `(() => { const main = document.querySelector("main") ?? document.body; if (matchMedia("print").matches) main.style.width = "1280px"; const g = document.createRange();
  const lines = () => [...g.getClientRects()], r = [...document.querySelectorAll("table")].filter((t) => !t.closest(".vz") || t.style.fontSize).map((t) => { const edge = t.closest("section").getBoundingClientRect().right, out = [], broken = [], gaps = [], i = t.closest(".in"), pad = i && getComputedStyle(i); let least = 1;
    for (const c of t.querySelectorAll("th,td")) { g.selectNodeContents(c); if (lines().some((x) => x.right > edge)) out.push(c.textContent);
      const w = document.createTreeWalker(c, 4); while (w.nextNode()) for (const m of w.currentNode.data.matchAll(/\\S+/g)) { g.setStart(w.currentNode, m.index); g.setEnd(w.currentNode, m.index + m[0].length); if (new Set(lines().map((x) => Math.round(x.top))).size > 1) { broken.push(m[0]); if (i) least = Math.min(least, c.offsetWidth / (i.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight))); } } }
    for (const c of t.querySelectorAll("td code")) { const w = document.createTreeWalker(c, 4); while (w.nextNode()) for (const m of w.currentNode.data.matchAll(/ {2,}/g)) { g.setStart(w.currentNode, m.index); g.setEnd(w.currentNode, m.index + m[0].length); gaps.push(g.getBoundingClientRect().width / m[0].length / parseFloat(getComputedStyle(c).fontSize)); } }
    const size = (e) => parseFloat(getComputedStyle(e).fontSize); return { px: Math.min(...[...t.querySelectorAll("td")].map(size)), width: t.offsetWidth, codeWidth: t.querySelector("td code")?.getBoundingClientRect().width ?? 0, code: [...t.querySelectorAll("td code")].map(size), touched: !!t.style.fontSize, rows: [...t.rows].map((x) => [...x.cells].map((c) => c.textContent)), out, broken, least, gaps }; });
  main.style.width = ""; return JSON.stringify(r); })()`;
const MEASURE = `JSON.stringify([...document.querySelectorAll(".vz-n svg")].map((s) => ({
  chart: Math.round(s.getBoundingClientRect().height),
  letters: Math.round(Math.min(...[...s.querySelectorAll("text")].map((t) => t.getBoundingClientRect().height))),
})))`;
const renderer = new Renderer({
  browser: BROWSER,
  launcher: process.platform === "darwin" ? sandboxedLauncher : unsandboxedLauncher,
  // The tests' own budget on a loaded machine (#207), not the product's.
  limits: { timeoutMs: 60_000, sampleTimeoutMs: 15_000 },
  test: {
    afterLoad: async (send) => {
      const r = (await send("Runtime.evaluate", { expression: MEASURE })) as { result: { value: string } };
      measured.splice(0, Infinity, ...(JSON.parse(r.result.value) as typeof measured));
      const t = (await send("Runtime.evaluate", { expression: TABLES })) as { result: { value: string } };
      fitted.splice(0, Infinity, ...(JSON.parse(t.result.value) as typeof fitted));
      const p = (await send("Runtime.evaluate", { expression: PLACES })) as { result: { value: string } };
      placed.splice(0, Infinity, ...(JSON.parse(p.result.value) as typeof placed));
    },
  },
});
afterAll(() => renderer.close());
const render = async (format: "png" | "pdf", slides: string[], style?: DeckStyle) => {
  const doc = exportDocument("html", "deck", deckHtml("deck", slides, style))!;
  const r = await renderer.render({ format, doc, scripts: true });
  if (!r.ok) throw new Error(`render failed: ${r.code}`);
  return r.body;
};

/** A picture's size and, a row at a time, how many of its pixels are dark, or are `ink` by the sum of their three colours (8-bit RGB or RGBA, as Chrome writes it). */
function darkRows(png: Buffer, ink = (sum: number) => sum < 300): { width: number; rows: number[] } {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const n = png[25] === 6 ? 4 : 3;
  expect([png[24], png[28]]).toEqual([8, 0]);
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at))
    if (png.toString("latin1", at + 4, at + 8) === "IDAT")
      data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = width * n;
  let above = Buffer.alloc(stride);
  const rows: number[] = [];
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x < n ? 0 : line[x - n]!;
      const b = above[x]!;
      const c = x < n ? 0 : above[x - n]!;
      const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      line[x] = line[x]! + [0, a, b, (a + b) >> 1, paeth][filter]!;
    }
    let dark = 0;
    for (let x = 0; x < stride; x += n) if (ink(line[x]! + line[x + 1]! + line[x + 2]!)) dark++;
    rows.push(dark);
    above = line;
  }
  return { width, rows };
}

describe.skipIf(!BROWSER)("a deck's files (real headless shell)", { timeout: 120_000 }, () => {
  it("PDF: every slide starts a 16:9 page, a long one goes on to its last line; no page is empty", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `- row${i + 1}end of the long slide`);
    const pdf = await render("pdf", ["# first", "## second", `## long\n\n${lines.join("\n")}`, "## last"]);
    // 13.333 × 7.5 in, in points.
    expect(new Set(pdf.toString("latin1").match(/\/MediaBox \[[^\]]+\]/g))).toEqual(
      new Set(["/MediaBox [0 0 960 540]"]),
    );
    const { pages } = await readPdf(pdf);
    expect(pages.map((p) => p.trim()).filter((p) => /^(first|second|long|last)/.test(p))).toHaveLength(4);
    expect(pages.slice(0, 2).map((p) => p.trim())).toEqual(["first", "second"]);
    expect(pages[2]!.trim()).toMatch(/^long/);
    expect(pages.at(-1)!.trim()).toBe("last");
    expect(pages.length).toBeGreaterThan(4);
    const long = pages.slice(2, -1).join(" ");
    for (let i = 1; i <= 40; i++) expect(long.split(`row${i}end`).length, `row ${i}`).toBe(2);
    for (const p of pages) {
      expect(p.trim()).not.toBe("");
      expect(p).not.toContain("‹"); // the paging buttons are for the screen
    }
  });

  it("the report style's: a page to a slide, a long one goes on; the slides one under the other (#591 C5)", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => `| row${i + 1}end | ✓ yes |`).join("\n");
    const slides = [
      "topic\n\n## first\n\n### left\n\nA\n\n### right\n\n- ✕ B",
      `## long\n\n| a | b |\n|---|---|\n${rows}`,
      "## last",
    ];
    const { pages } = await readPdf(await render("pdf", slides, "conclusion"));
    const text = pages.map((p) => p.replace(/\s+/g, ""));
    expect(text[0]).toBe("1topicfirstleftAright✕B");
    expect(text[1]).toMatch(/^2long/);
    expect(text.at(-1)).toBe("3last");
    expect(text.length).toBeGreaterThan(3);
    const long = text.slice(1, -1).join();
    for (let i = 1; i <= 30; i++) expect(long.split(`row${i}end`).length, `row ${i}`).toBe(2);
    const { rows: ink } = darkRows(await render("png", [slides[0]!, slides[2]!], "conclusion"));
    expect(ink).toHaveLength(2 * 900);
    for (const n of [0, 1])
      expect(ink.slice(n * 900 + 20, (n + 1) * 900 - 4).some((dark) => dark > 0)).toBe(true);
  });

  it("PDF: the report style's first block goes on to the next page when it has no room under the heading; no page has the number alone (#621)", async () => {
    const fence = (lang: string, spec: unknown) => `\`\`\`${lang}\n${JSON.stringify(spec)}\n\`\`\``;
    const more = "the visitors of both days are counted and the hours of the month after are set";
    const timeline = (n: number, detail: boolean) =>
      fence("timeline", {
        title: "plan",
        events: Array.from({ length: n }, (_, i) => ({
          date: `d${i + 1}z`,
          title: `t${i + 1}z`,
          ...(detail ? { detail: `${more} m${i + 1}z` } : {}),
        })),
      });
    const note = `> [!NOTE]\n${Array.from({ length: 20 }, (_, i) => `> d${i + 1}z t${i + 1}z\n>`).join("\n")}`;
    const chart = fence("chart", {
      type: "bar",
      source: "whence",
      labels: ["left", "right"],
      series: [{ name: "n", values: [1, 2] }],
    });
    // Items of several lines, the first and the last marked, under a heading that leaves them less room than they need.
    const box = (...paragraphs: string[][]) =>
      `> [!NOTE]\n${paragraphs.map((lines) => lines.map((l) => `> ${l}`).join("\n")).join("\n>\n")}`;
    const lines = (k: number, n: number) =>
      Array.from({ length: n }, (_, i) => (i === 0 ? `d${k}z\\` : i < n - 1 ? "line\\" : `t${k}z`));
    const long = (k: number, n: number) => `d${k}z ${"word ".repeat(n)}t${k}z`;
    const low = (words: number, block: string) => `## head ${"word ".repeat(words)}\n\n${block}`;
    const cards = [1, 2, 3, 4, 5, 6].map((k) => ({
      label: `d${k}z`,
      value: "12",
      delta: "3",
      note: `${"word ".repeat(28)}t${k}z`,
    }));
    const foot = {
      title: "t",
      source: `d7z ${"가나다 ".repeat(46)}t7z`,
      note: `d8z ${"가나다 ".repeat(72)}t8z`,
    };
    const columns = [1, 2].map((k) => ({
      title: `c${k}`,
      summary: long(k, 56),
      pros: ["word ".repeat(28), "word ".repeat(28)],
      note: "n",
    }));
    const names = [1, 2, 3].map((k) => ({ title: `d${k}z ${"가나다 ".repeat(22)}t${k}z`, pros: ["p"] }));
    // Each slide, and on how many pages it is. What fits under the heading is on one, as before.
    const slides: [markdown: string, pages: number, items: number][] = [
      [`## head\n\n${timeline(4, true)}`, 1, 4],
      [`## head\n\n${timeline(8, true)}`, 2, 8],
      [`## head\n\n${timeline(6, false)}`, 1, 6],
      [`## head\n\n${timeline(10, false)}`, 2, 10],
      [`topic\n\n## head\n\n${timeline(8, true)}`, 2, 8],
      [timeline(10, true), 2, 10],
      [`## head\n\n${note}`, 2, 20],
      // Not right under the heading: it begins on the next page, as before.
      [`## head\n\nunder\n\n${timeline(10, true)}`, 3, 10],
      [`## head\n\n${box(lines(1, 10), lines(2, 10))}`, 2, 2],
      [
        `## head\n\n${box(lines(1, 9), ["```", "d2z", ...Array<string>(8).fill("line"), "t2z", "```"])}`,
        2,
        2,
      ],
      [`## head\n\n${box(lines(1, 14), [`### ${long(2, 50)}`])}`, 2, 2],
      [low(60, fence("stats", { title: "t", items: cards, source: long(7, 36), note: long(8, 56) })), 2, 8],
      [
        low(85, fence("stats", { items: cards.map(({ label, value }) => ({ label, value })), ...foot })),
        2,
        8,
      ],
      [low(96, fence("compare", { columns })), 2, 2],
      [low(122, fence("compare", { columns: names })), 2, 3],
    ];
    const pdf = await render(
      "pdf",
      slides.map(([markdown]) => markdown),
      "conclusion",
    );
    const all = (await readPdf(pdf)).pages.map((p) => p.replace(/\s+/g, ""));
    for (const p of all) expect(p).not.toMatch(/^\d*(topic)?$/);
    // A slide's first page begins with its number.
    const starts = slides.map((_, i) =>
      all.findIndex((p) => new RegExp(`^${i + 1}(topic)?(head|plan)`).test(p)),
    );
    for (const [i, [markdown, count, items]] of slides.entries()) {
      expect(starts[i], `slide ${i}`).toBeGreaterThanOrEqual(0);
      const pages = all.slice(starts[i], starts[i + 1]);
      expect(pages, `slide ${i}`).toHaveLength(count);
      // Everything once and in its order, as it was written; every item whole on its page.
      const marks = (text: string) => text.match(/[dtm]\d+z/g) ?? [];
      expect(pages.flatMap(marks), `slide ${i}`).toEqual(marks(markdown));
      const where = Array.from({ length: items }, (_, k) =>
        pages.flatMap((p, n) => (marks(p).some((m) => m.slice(1) === `${k + 1}z`) ? [n] : [])),
      );
      expect(
        where.filter((on) => on.length !== 1),
        `slide ${i}`,
      ).toEqual([]);
      if (markdown.includes("under")) expect(where[0]).toEqual([1]);
    }
    // Only an item longer than a page is cut, between its lines: none is lost, and the number is not alone.
    const tall = Array.from({ length: 40 }, (_, i) => `d${i + 1}z${i < 39 ? "\\" : ""}`);
    const cut = (await readPdf(await render("pdf", [`## head\n\n${box(tall)}`], "conclusion"))).pages;
    expect(cut.flatMap((p) => p.match(/d\d+z/g) ?? [])).toEqual(tall.map((l) => l.replace("\\", "")));
    for (const p of cut) expect(p).not.toMatch(/^\s*\d*\s*$/);
    // No letter over the edge of its page.
    for (const { str, y } of (await readPdfItems(pdf)).filter((t) => t.str.trim()))
      expect(y > 5 && y < 530, str).toBe(true);
    // A chart is never cut from its source: under a heading of any length the two are on one page, the heading on the first.
    const charts = Array.from({ length: 10 }, (_, k) => `## head ${"word ".repeat(1 + k * 9)}\n\n${chart}`);
    const drawn = (await readPdf(await render("pdf", charts, "conclusion"))).pages.map((p) =>
      p.replace(/\s+/g, ""),
    );
    for (const p of drawn) {
      expect(p).not.toMatch(/^\d*$/);
      expect(p.includes("left")).toBe(p.includes("whence"));
    }
    expect(drawn.filter((p) => p.includes("whence"))).toHaveLength(10);
    expect(drawn.length).toBeGreaterThan(10);
    // The other styles leave no such page, and are as they were.
    const other = await readPdf(await render("pdf", [`## head\n\n${note}`], "evidence"));
    expect(other.pages[0]!.trim()).toBe("head");
    // Of every height around a page's: none leaves a page empty, before it or, by the space under it, after it.
    const heights = [6, 7, 8].flatMap((n) =>
      Array.from({ length: n + 1 }, (_, k) => {
        const events = Array.from({ length: n }, (_, i) => ({
          date: "2026",
          title: `t${i + 1}z`,
          ...(i < k ? { detail: "counted" } : {}),
        }));
        return `## head\n\n${fence("timeline", { events })}`;
      }),
    );
    const { pages } = await readPdf(await render("pdf", heights, "conclusion"));
    expect(pages.filter((p) => /^\s*\d*\s*$/.test(p))).toEqual([]);
  });

  it.each(["evidence", "bigword"] as const)(
    "%s: everything of a slide is in the PDF once, however much; no page is empty; the first slide fills its part of the picture (#591 C9)",
    async (style) => {
      const words = (name: string, n: number) => Array.from({ length: n }, (_, i) => `${name}${i + 1}z`);
      const fence = (lang: string, spec: unknown) => `\`\`\`${lang}\n${JSON.stringify(spec)}\n\`\`\``;
      const slides = [
        "## first\n\nunder",
        `topicstart ${"word ".repeat(700)}topicend\n\n## headtopic\n\n${"text ".repeat(300)}bodyend`,
        `## headtime\n\n${fence("timeline", { events: words("event", 20).map((title) => ({ date: "2026", title })) })}`,
        `## headsteps\n\n${fence("steps", { steps: words("step", 10).map((title) => ({ title })) })}`,
        `## headmany\n\n| a | b |\n|---|---|\n${words("row", 30)
          .map((r) => `| ${r} | ok |`)
          .join("\n")}\n\n${words("item", 30)
          .map((r) => `- ${r}`)
          .join("\n")}\n\nmanyend`,
        `## ${"long ".repeat(400)}headend`,
        "## last",
      ];
      const { pages } = await readPdf(await render("pdf", slides, style));
      for (const p of pages) expect(p.trim()).not.toBe("");
      const text = pages.join(" ");
      const once = [
        "first",
        "under",
        "topicstart",
        "topicend",
        "headtopic",
        "bodyend",
        "headtime",
        "headsteps",
        "headmany",
        "manyend",
        "headend",
        "last",
        ...words("event", 20),
        ...words("step", 10),
        ...words("row", 30),
        ...words("item", 30),
      ];
      for (const w of once) expect(text.split(w).length - 1, w).toBe(1);
      // Not many more pages than the text takes: a slide begins a page, and nothing is pushed off to another. How many it
      // takes is the device's font's too: 19 and 34 on a Mac, 21 and 39 on Linux.
      expect(pages.length).toBeLessThanOrEqual(style === "evidence" ? 24 : 44);
      const { rows } = darkRows(await render("png", [slides[0]!, slides[6]!], style));
      expect(rows).toHaveLength(2 * 900);
    },
  );

  it.each(["evidence", "bigword"] as const)(
    "%s: a table's long verdict, many columns and ten steps in a column are whole on their page, and shrink no other (#591 C9)",
    async (style) => {
      let n = 0;
      const word = () => `w${++n}z`;
      const words = (k: number) => Array.from({ length: k }, word).join(" ");
      let heads = 0;
      const headWord = () => `h${++heads}z`;
      const table = (columns: number, cell: (i: number) => string, head: (i: number) => string = headWord) =>
        [head, () => "---", cell]
          .map((c) => `| ${Array.from({ length: columns }, (_, i) => c(i)).join(" | ")} |`)
          .join("\n");
      const spec = { steps: Array.from({ length: 10 }, () => ({ title: word(), detail: word() })) };
      const steps = `\`\`\`steps\n${JSON.stringify(spec)}\n\`\`\``;
      const first20 = n + 1;
      const twenty = table(20, word);
      const wide = [
        table(3, (i) => (i < 2 ? word() : `✓ ${words(60)}`)),
        table(2, (i) => (i ? `✕ ${"가나다라마바사".repeat(20)} ${word()}` : word())),
        table(9, () => `△ ${words(3)}`),
        twenty,
        table(3, word, (i) => (i ? headWord() : `\`${"abcdefghij".repeat(40)}${headWord()}\``)),
        steps,
      ];
      const slides = wide.flatMap((w) => [
        `## one\n\n${w}`,
        // Words of its own: one layout's, there again on a next page, must not stand for the other's.
        `## two\n\n### left\n\n- a\n\n### right\n\n${w.replace(/h(\d+)z/g, "g$1z").replace(/w(\d+)z/g, "v$1z")}`,
      ]);
      const pdf = await render("pdf", ["## first", ...slides], style);
      const text = (await readPdf(pdf)).pages.join("").replace(/\s+/g, "");
      // Each is written once; what is over the page's edge is not in the file at all.
      const bodies = Array.from({ length: n }, (_, i) => [`w${i + 1}z`, `v${i + 1}z`]).flat();
      const again = [`w${first20}z`, `v${first20}z`];
      expect(bodies.filter((w) => !again.includes(w) && text.split(w).length !== 2)).toEqual([]);
      // The first of twenty columns goes with each table they are parted into, where the device's font is wide (#621).
      for (const w of again) {
        // By any of its twenty: one that lacks its first cell is one of them too.
        const own = Array.from({ length: 20 }, (_, i) => `${w[0]}${first20 + i}z`);
        const parts = fitted.filter((t) => t.rows[1]!.some((c) => own.includes(c))).length;
        expect(parts, w).toBeGreaterThan(0);
        expect(text.split(w).length - 1, w).toBe(parts);
      }
      // A heading may be there more often: again on each page its table goes on to.
      const headings = Array.from({ length: heads }, (_, i) => [`h${i + 1}z`, `g${i + 1}z`]).flat();
      expect(headings.filter((w) => !text.includes(w))).toEqual([]);
      // Chrome makes every page smaller when one is too wide: the first slide stands as in a deck without the others.
      const first = async (file: Buffer) =>
        // By its pieces, as the device's font parts them.
        (await readPdfItems(file))
          .filter((i) => i.page === 1)
          .map((i) => [i.str, Math.round(i.x), Math.round(i.y)]);
      expect(await first(pdf)).toEqual(await first(await render("pdf", ["## first"], style)));
    },
  );

  it.each(["evidence", "bigword"] as const)(
    "%s: PNG: twenty columns, and a long code in a heading or a body cell, leave the last column whole (#591 C9)",
    async (style) => {
      // Solid blocks in the heading and in the body of one column: as much ink in the last as in the second.
      const table = (columns: number, code: string, solid: number) => {
        const row = (cell: (i: number) => string) =>
          `| ${Array.from({ length: columns }, (_, i) => cell(i)).join(" | ")} |`;
        const mark = (i: number, other: string) => (i === solid ? "██████" : other);
        const cells = row((i) => mark(i, (i === 2 && code) || "1"));
        return [cells, row(() => "---"), cells].join("\n");
      };
      // Each table in one column and in two, in one picture.
      const code = `\`${"abcdefghij".repeat(40)}\``;
      const ink = async (solid: "none" | "second" | "last") => {
        const slides = [table(20, "", { none: -1, second: 1, last: 19 }[solid])]
          .concat(table(4, code, { none: -1, second: 1, last: 3 }[solid]))
          .flatMap((t) => [`## one\n\n${t}`, `## two\n\n### left\n\n- a\n\n### right\n\n${t}`]);
        const png = await render("png", slides, style);
        const { width, rows } = darkRows(png, (sum) => (style === "bigword" ? sum > 600 : sum < 400));
        // The picture is as wide as what is in it, up to twice the slide: there it is cut (`width` in `export.ts`).
        expect(width).toBeLessThan(3200);
        return rows.reduce((a, b) => a + b, 0);
      };
      const none = await ink("none");
      const second = (await ink("second")) - none;
      expect(second).toBeGreaterThan(8000);
      expect(((await ink("last")) - none) / second).toBeCloseTo(1, 1);
    },
  );

  it("PDF: six steps or more in one of the report style's two columns are all there, beside a table too; no page is without a text of the slide (#661)", async () => {
    const more = "the visitors of both days are counted and the hours of the month after are set";
    const steps = (n: number) =>
      `\`\`\`steps\n${JSON.stringify({ steps: Array.from({ length: n }, (_, i) => ({ title: `s${i + 1}z`, detail: `${more} e${i + 1}z` })) })}\n\`\`\``;
    const beside = ["- o1z", "| a | b |\n|---|---|\n| o1z | o2z |"];
    const cases = [7, 10].flatMap((n) =>
      beside.flatMap((o) => [
        [steps(n), o],
        [o, steps(n)],
      ]),
    );
    const slides = cases.map(([a, b]) => `## head\n\n### left\n\n${a}\n\n### right\n\n${b}`);
    const all = (await readPdf(await render("pdf", slides, "conclusion"))).pages.map((p) =>
      p.replace(/\s+/g, ""),
    );
    const marks = (text: string) => (text.match(/[soe]\d+z/g) ?? []).sort();
    for (const p of all) expect(marks(p)).not.toEqual([]);
    const starts = slides.map((_, i) => all.findIndex((p) => p.startsWith(`${i + 1}head`)));
    for (const [i, slide] of slides.entries()) {
      expect(starts[i], `slide ${i}`).toBeGreaterThanOrEqual(0);
      const pages = all.slice(starts[i], starts[i + 1]);
      expect(pages.length, `slide ${i}`).toBeLessThan(3);
      expect(marks(pages.join("")), `slide ${i}`).toEqual(marks(slide));
    }
  });

  it("PNG: a wide table is whole in the report style, in one of two columns too (#591 C3)", async () => {
    // The last cell is solid blocks, by far the darkest rows of the picture: as many of them as in a table that fits.
    const table = (columns: number, end = "██████") => {
      const row = (cell: (i: number) => string, last: string) =>
        `| ${[...Array.from({ length: columns }, (_, i) => cell(i)), last].join(" | ")} |`;
      return [row((i) => `columnname${i}`, "end"), row(() => "---", "---"), row(() => "1", end)].join("\n");
    };
    const two = (columns: number) => `## two\n\n### left\n\n${table(columns)}\n\n### right\n\n- B`;
    const solid = async (slide: string) => {
      const { width, rows } = darkRows(await render("png", [slide], "conclusion"));
      return { width, blocks: rows.filter((dark) => dark > 90).length };
    };
    // The first style's too (#621), where the last column was cut: its headings are as dark, so against no blocks.
    const dark = async (end: string) => {
      const { width, rows } = darkRows(await render("png", [`## one\n\n${table(14, end)}`], "basic"));
      expect(width).toBe(1600);
      return rows.filter((n) => n > 90).length;
    };
    expect((await dark("██████")) - (await dark("1"))).toBeGreaterThan(12);
    const fits = await solid(two(1));
    expect(fits.width).toBe(1600);
    expect(fits.blocks).toBeGreaterThan(15);
    expect(await solid(two(5))).toEqual(fits);
    // Wider than the slide itself: smaller letters or a second table, never a wider picture (#621).
    const wider = await solid(`## one\n\n${table(9)}`);
    expect(wider.width).toBe(1600);
    expect(wider.blocks).toBeGreaterThan(12);
  });

  /** A table's Markdown, and its cells as the page must have them: the first of each row, then the others in their order. */
  const table = (rows: string[][]) =>
    [rows[0]!, rows[0]!.map(() => "---"), ...rows.slice(1)].map((r) => `| ${r.join(" | ")} |`).join("\n");
  const joined = (rows: string[][]) =>
    rows.map((r, i) => [
      r[0],
      ...fitted.flatMap((t) => (expect(t.rows[i]![0]).toBe(r[0]), t.rows[i]!.slice(1))),
    ]);
  const wide = (columns: number, rows = 2, word = "") =>
    ["h", ...Array.from({ length: rows }, (_, i) => `v${i + 1}`)].map((r) => [
      `${r}row`,
      ...Array.from({ length: columns - 1 }, (_, i) => `${r}x${i + 1}${word}`),
    ]);

  // Over 20 s: a real render for each style, format and width.
  const slow = { tags: ["slow"], timeout: 120_000 };
  it(
    "every cell of a wide table is in the picture and on paper, whole and large enough to read (#621)",
    slow,
    async () => {
      for (const style of DeckStyle.options)
        for (const format of ["png", "pdf"] as const)
          for (const columns of [5, 11, 40]) {
            const at = `${style} ${format} ${columns}`;
            // A row in code, too: on paper its own rule lets it break anywhere.
            const rows = wide(columns).map((r, i) => (i === 2 ? r.map((c) => `\`${c}\``) : r));
            const file = await render(format, ["## first", `## wide\n\n${table(rows)}`], style);
            expect(joined(wide(columns)), at).toEqual(wide(columns));
            for (const t of fitted) {
              expect([t.out, t.broken], at).toEqual([[], []]);
              expect(t.px, at).toBeGreaterThanOrEqual(format === "pdf" ? 14 : 12);
              // Code is as much smaller as everywhere in a deck.
              expect(t.code.length, at).toBeGreaterThan(0);
              for (const px of t.code) expect(px / t.px, at).toBeCloseTo(0.85, 2);
            }
            // Eleven fit the paper, not the picture: measured as wide as each is.
            if (columns === 5 || (columns === 11 && format === "pdf"))
              expect(fitted, at).toMatchObject([{ touched: false }]);
            if (columns === 40) expect(fitted.length, at).toBeGreaterThan(1);
            if (format === "png") expect(file.readUInt32BE(16), at).toBe(1600);
            else expect((await readPdf(file)).pages.join(" "), at).toContain(`v2x${columns - 1}`);
          }
      // Narrow columns among wide ones, in parts of few: a style's least width of a cell there does not count.
      const mixed = wide(14).map((r) => r.map((c, i) => (i % 2 ? "1" : `${c}${"w".repeat(14)}`)));
      // Twenty columns, a long verdict in the last (#661).
      const verdict = wide(20).map((r, i) =>
        i ? [...r.slice(0, -1), `✓ ${"so it is ".repeat(20)}v${i}end`] : r,
      );
      for (const style of DeckStyle.options)
        for (const rows of [mixed, verdict]) {
          const at = `${style} ${rows[0]!.length}`;
          const png = await render("png", [`## wide\n\n${table(rows)}`], style);
          expect(joined(rows), at).toEqual(rows);
          expect(
            fitted.flatMap((t) => [...t.out, ...t.broken]),
            at,
          ).toEqual([]);
          expect(png.readUInt32BE(16), at).toBe(1600);
        }
    },
  );

  it(
    "a word longer than the slide: only such words are cut, in a table of one column, two or more; a chart's own table is left (#621)",
    slow,
    async () => {
      const long = ["W".repeat(110), "M".repeat(90), "W".repeat(100)];
      const tables = [
        [["name"], ["W".repeat(200)], ["short words"]],
        [
          ["name", "a"],
          [long[0]!, long[1]!],
          ["`code_name`", "short words"],
        ],
        [
          ["name", "a", "b", "c"],
          [long[0]!, long[1]!, "short words here", long[2]!],
          ["`code_name`", "one", "two", "three"],
        ],
      ];
      // Its table is wider than the slide, and closed.
      const series = Array.from({ length: 6 }, (_, i) => ({
        name: `averylongseriesname${i}`,
        values: [1, 2],
      }));
      const chart = `\`\`\`chart\n${JSON.stringify({ type: "bar", title: "c", labels: ["a", "b"], series })}\n\`\`\``;
      for (const style of ["basic", "conclusion"] as const)
        for (const format of ["png", "pdf"] as const)
          for (const rows of tables) {
            await render(format, [`## wide\n\n${table(rows)}`, `## chart\n\n${chart}`], style);
            const plain = rows.map((r) => r.map((c) => c.replaceAll("`", "")));
            expect(joined(plain)).toEqual(plain);
            expect(fitted.flatMap((t) => t.out)).toEqual([]);
            expect(new Set(fitted.flatMap((t) => t.broken))).toEqual(
              new Set(rows.flat().filter((c) => c.length > 80)),
            );
            // All of the slide for one column, half of it for each of two: less the lines around the cells.
            for (const t of fitted)
              expect(t.least, `${style} ${format}`).toBeGreaterThan(rows[0]!.length > 1 ? 0.48 : 0.97);
          }
    },
  );

  it(
    "one column too wide in its own letters, not in smaller ones: smaller letters, no word cut, nor beside one that must be (#621)",
    slow,
    async () => {
      for (const style of ["basic", "conclusion"] as const)
        for (const format of ["png", "pdf"] as const) {
          const [at, least] = [`${style} ${format}`, format === "pdf" ? 14 : 12];
          const rows = (letters: number, tick = "") => [
            ["name"],
            [`${tick}${"a".repeat(letters)}${tick}`],
            ["short words"],
          ];
          // In code, whose letters are all as wide: as many as are just too many with the device's font.
          await render(format, [`## fits\n\n${table(rows(40, "`"))}`], style);
          expect(fitted, at).toMatchObject([{ touched: false }]);
          const own = fitted[0]!.px;
          const letters = Math.ceil((40 * fitted[0]!.width) / fitted[0]!.codeWidth);
          // The same word with one that no letters make fit: in its cell and another, and in one of more columns. What is
          // in code keeps its spaces.
          const [code, long, gap] = [`\`${"a".repeat(letters)}\``, "W".repeat(250), "`a    b`"];
          const beside = [["name"], [`${long} ${code}`], [code], [gap]];
          // Not in code, where the sizes of the letters leave room for what another font's widths are.
          const text = style === "basic" ? "a".repeat(letters) : code;
          const column = [
            ["n", "x", "y"],
            ["a", long, "b"],
            ["c", text, gap],
          ];
          // Two words with a full-width space between them are two.
          const apart = [["name"], [`${long}\u3000${text}`]];
          const slides = [rows(letters, "`"), beside, apart, column].map((t) => `## wide\n\n${table(t)}`);
          await render(format, slides, style);
          const plain = (cells: string[][]) => cells.map((r) => r.map((c) => c.replaceAll("`", "")));
          const [alone, one, two, ...parts] = fitted.splice(0);
          expect([alone], at).toMatchObject([{ touched: true, rows: rows(letters), out: [], broken: [] }]);
          expect([one], at).toMatchObject([{ rows: plain(beside), out: [], broken: [long] }]);
          expect([two], at).toMatchObject([{ rows: plain(apart), out: [], broken: [long] }]);
          fitted.push(...parts);
          expect(joined(plain(column)), at).toEqual(plain(column));
          expect([parts.flatMap((t) => t.out), parts.flatMap((t) => t.broken)], at).toEqual([[], [long]]);
          const gaps = [one!, ...parts].flatMap((t) => t.gaps);
          expect(gaps, at).toHaveLength(2);
          for (const g of gaps) expect(g, at).toBeGreaterThan(0.5);
          // As large as fits, not the smallest; but from 14.4px, whose letters may be as wide a pixel smaller (Linux rounds it).
          if (own > least + 3) expect(alone!.px, at).toBeGreaterThan(least);
          for (const t of [alone!, one!, two!, ...parts]) expect(t.px, at).toBeGreaterThanOrEqual(least);
        }
    },
  );

  it("PNG: the slides before and after a wide table are as beside one that fits (#621)", slow, async () => {
    const chart = `\`\`\`chart\n${JSON.stringify({ type: "bar", title: "c", labels: ["a", "b"], series: [{ name: "s", values: [1, 2] }] })}\n\`\`\``;
    for (const style of DeckStyle.options) {
      const deck = async (columns: number) => {
        const slides = [
          "## first",
          `## t\n\n${table(wide(columns, 6))}`,
          `## c\n\n${chart}`,
          "## last\n\n- one",
        ];
        return { ink: darkRows(await render("png", slides, style)).rows, places: placed.slice() };
      };
      const [fits, split] = [await deck(4), await deck(40)];
      expect(fitted.filter((t) => t.touched).length, style).toBeGreaterThan(1);
      expect(split.ink.slice(0, 890), style).toEqual(fits.ink.slice(0, 890));
      // Further down by a part of a pixel, so by their places in the slide and not by the pixels.
      for (const n of [0, 2, 3]) {
        expect(split.places[n]!.length, style).toBe(fits.places[n]!.length);
        const off = split.places[n]!.map((v, k) => Math.abs(v - fits.places[n]![k]!));
        expect(Math.max(...off), `${style} ${n}`).toBeLessThan(0.1);
      }
      expect(
        split.ink.slice(-880, -4).some((dark) => dark > 0),
        style,
      ).toBe(true);
    }
  });

  it("a slide the tables push out of the picture, or a page that cannot be measured: no file (#621)", async () => {
    const export_ = (format: "png" | "pdf", html: string) =>
      renderer.render({ format, doc: exportDocument("html", "deck", html)!, scripts: true });
    const slides = (tables: string[][][]) =>
      deckHtml(
        "deck",
        Array.from({ length: 13 }, (_, i) => `## ${i}\n\n${tables[i] ? table(tables[i]) : ""}`),
      );
    // Thirteen slides are 5,863px of the 6,000, twelve leave 588 to the one with the table: as many rows as are just too
    // many for it in the letters it gets alone, with the device's font. The smallest letters keep the last slide in.
    const alone = async (rows: number) =>
      (await render("png", [`## big\n\n${table(wide(20, rows))}`])).readUInt32BE(20) / 2;
    const [six, eight] = [await alone(6), await alone(8)];
    expect(fitted[0]!.px).toBeGreaterThan(12);
    const big = wide(20, 6 - Math.floor((six - 600) / ((eight - six) / 2)));
    expect(await export_("png", slides([big]))).toMatchObject({ ok: true });
    expect(new Set(fitted.map((t) => t.px))).toEqual(new Set([12]));
    // Three tables or more, however small the letters.
    const tall = slides([wide(40, 8)]);
    expect(await export_("png", tall)).toEqual({ ok: false, code: "export_limit" });
    expect(await export_("pdf", tall)).toMatchObject({ ok: true });
    // A slide already cut in the picture, the last: the rows that were in it would go.
    const rows = deckHtml("deck", [
      ...Array.from({ length: 12 }, (_, i) => `## ${i}`),
      `## last\n\n${table(wide(14, 20, " longerword"))}`,
    ]);
    expect(await export_("png", rows)).toEqual({ ok: false, code: "export_limit" });
    // Only the step uses it, not this file's own measuring.
    const broken = deckHtml("deck", [`## a\n\n${table(wide(5))}`]).replace(
      "</body>",
      "<script>Object.assign = null</script></body>",
    );
    expect(broken).toContain("Object.assign");
    expect(await export_("png", broken)).toEqual({ ok: false, code: "export_failed" });
  });

  it("a deck is told by how the server lays it out, now or before the styles; a page that only shows how is not one (#621)", async () => {
    for (const html of [
      deckHtml("a", ["# a"]),
      deckHtml("a", ["# a", "b"], "conclusion"),
      deckBefore(["# a"]),
    ])
      expect(maybeDeck(html)).toBe(true);
    for (const html of [
      '<main data-style="basic"><section class="md"><table></table></section></main>',
      '<main tabindex="0"><section><table></table></section></main>',
      '<main tabindex="0" class="mine"><section class="md" aria-label="1 / 2"></section></main>',
    ])
      expect(maybeDeck(html)).toBe(false);
    // The start of a deck as an example: in a comment (no `main` at all), in a script, in a template.
    const start = '<main tabindex="0"><section class="md" aria-label="1 / 2">';
    const cells = Array.from({ length: 30 }, (_, i) => `<td>value${i}</td>`).join("");
    const own = `<section class="md"><div class="in"><table><tr>${cells}</tr></table></div></section>`;
    const picture = async (html: string) => {
      const doc = exportDocument("html", "page", `<!doctype html><title>t</title>${html}`)!;
      const r = await renderer.render({ format: "png", doc, scripts: true });
      return r.ok ? r.body : r.code;
    };
    for (const page of [
      `<!-- ${start} -->${own}`,
      `<main>${own}</main><script>const example = '${start}';</script>`,
      `<template>${start}</section></main></template><main tabindex="0">${own}</main>`,
    ]) {
      expect(maybeDeck(page)).toBe(true);
      const now = await picture(page);
      expect(fitted).toMatchObject([{ touched: false }]);
      // The same page without that text, for which nothing is run.
      expect(now).toEqual(await picture(page.replace(start, start.replace("><section", "> <section"))));
    }
  });

  it("PNG: the slides one under the other in their order, up to the height limit", async () => {
    // Slide n has a word of n wide letters: the darker its part of the picture, the later the slide.
    const word = (n: number) => `${n === 1 ? "#" : "##"} ${"M".repeat(n)}`;
    const band = 900; // 450 CSS px at scale 2
    const bands = (rows: number[]) =>
      Array.from({ length: Math.ceil(rows.length / band) }, (_, i) =>
        // Without the line under each slide.
        rows.slice(i * band, (i + 1) * band - 4).reduce((a, b) => a + b, 0),
      );
    const few = darkRows(await render("png", [2, 3, 4].map(word)));
    expect([few.width, few.rows.length]).toEqual([1600, 3 * band]);

    const many = darkRows(
      await render(
        "png",
        Array.from({ length: 20 }, (_, i) => word(i + 2)),
      ),
    );
    expect([many.width, many.rows.length]).toEqual([1600, RENDER_LIMITS.maxHeight * 2]);
    // 13 whole slides, and the top of the 14th with its word.
    const ink = bands(many.rows);
    expect(ink).toHaveLength(14);
    expect(ink[0]).toBeGreaterThan(0);
    expect(ink).toEqual([...ink].sort((a, b) => a - b));
    expect(new Set(ink).size).toBe(14);
  });

  it("PNG: thirteen short slides are all in the picture; of fourteen it says that it is cut (#706)", async () => {
    // A slide is 450 CSS px and the picture twice that; the limit, 6,000, ends in the 14th.
    for (const [count, height, cut] of [
      [13, 11_700, false],
      [14, 12_000, true],
    ] as const) {
      const slides = Array.from({ length: count }, (_, i) => `## ${i + 1}\n\nshort`);
      const doc = exportDocument("html", "deck", deckHtml("deck", slides))!;
      const r = await renderer.render({ format: "png", doc, scripts: true });
      if (!r.ok) throw new Error(`${count} slides: ${r.code}`);
      expect({ height: r.body.readUInt32BE(20), cut: r.cut }, String(count)).toEqual({ height, cut });
    }
  });

  it("a chart can be read in the picture, its letters as large as on a phone; its slide is no taller for it", async () => {
    const values = [310, 295, 330, 342, 351, 340];
    const labels = values.map((_, i) => `${i + 1}`);
    const spec = {
      type: "bar",
      title: "chart",
      labels,
      series: [{ name: "v", values }],
      source: "synthetic",
    };
    const slides = ["# first", `## chart\n\n${"```"}chart\n${JSON.stringify(spec)}\n${"```"}`, "## last"];
    const { rows } = darkRows(await render("png", slides));
    expect(rows).toHaveLength(3 * 900);
    expect(measured).toHaveLength(1);
    expect(measured[0]!.chart).toBeGreaterThanOrEqual(290);
    expect(measured[0]!.letters).toBeGreaterThanOrEqual(12);
    // On paper as before: up to 4.6 in.
    await render("pdf", slides);
    expect(measured.map((m) => m.chart)).toEqual([442]);
  });

  it("a tall chart is as high as its letters need, up to a limit that keeps the slides after it", async () => {
    const bars = (rows: number, series: number) =>
      `## bars\n\n${"```"}chart\n${JSON.stringify({
        type: "hbar",
        labels: Array.from({ length: rows }, (_, i) => `row ${i + 1}`),
        series: Array.from({ length: series }, (_, k) => ({
          name: `s${k + 1}`,
          values: Array.from({ length: rows }, (_, i) => 100 + i + k),
        })),
      })}\n${"```"}`;
    const { rows } = darkRows(await render("png", [bars(12, 3), bars(60, 1), bars(60, 8), "## last"]));
    const [some, long, huge] = measured;
    expect(some!.letters).toBeGreaterThanOrEqual(10);
    expect(long!.letters).toBeGreaterThanOrEqual(10);
    // The largest a chart can be: its letters give way, the slide after it does not.
    expect(huge!.chart).toBe(1800);
    expect(rows.length).toBeLessThan(RENDER_LIMITS.maxHeight * 2);
    expect(rows.slice(-900, -4).some((dark) => dark > 0)).toBe(true);
  });

  it("a waterfall of the most items is as high as its letters need too (#412 C3)", async () => {
    // Long values, so each row has two lines.
    const waterfall = `## waterfall\n\n${"```"}chart\n${JSON.stringify({
      type: "waterfall",
      labels: Array.from({ length: 20 }, (_, i) => `item ${i + 1} with a longer name`),
      series: [
        { name: "v", values: Array.from({ length: 20 }, (_, i) => 123_456_789.012345 * (i % 3 ? 1 : -1)) },
      ],
    })}\n${"```"}`;
    await render("png", [waterfall, "## last"]);
    expect(measured[0]!.letters).toBeGreaterThanOrEqual(10);
    expect(measured[0]!.chart).toBeGreaterThan(21 * 40);
  });

  it("a heatmap of the most rows is as high as its letters need too (#412), and a 100% stacked bar (#765)", async () => {
    const heatmap = `## heatmap\n\n${"```"}chart\n${JSON.stringify({
      type: "heatmap",
      labels: Array.from({ length: 31 }, (_, c) => `${c + 1}`),
      series: Array.from({ length: 24 }, (_, r) => ({
        name: `${r}h`,
        values: Array.from({ length: 31 }, (_, c) => r * c),
      })),
    })}\n${"```"}`;
    const stacked100 = `## stacked100\n\n${"```"}chart\n${JSON.stringify({
      type: "stacked100",
      labels: Array.from({ length: 30 }, (_, i) => `item ${i + 1}`),
      series: Array.from({ length: 8 }, (_, k) => ({
        name: `s${k + 1}`,
        values: Array.from({ length: 30 }, (_, i) => 100 + i * k),
      })),
    })}\n${"```"}`;
    await render("png", [heatmap, stacked100, "## last"]);
    for (const [k, least] of [24 * 26, 30 * 28].entries()) {
      expect(measured[k]!.letters).toBeGreaterThanOrEqual(10);
      expect(measured[k]!.chart).toBeGreaterThan(least);
    }
  });

  it("a dumbbell of 60 items is as high as the picture lets it be, the slide after it is there (#412)", async () => {
    const of = (n: number) =>
      `## dumbbell\n\n${"```"}chart\n${JSON.stringify({
        type: "dumbbell",
        labels: Array.from({ length: n }, (_, i) => `item ${i + 1}`),
        series: ["before", "after"].map((name, k) => ({
          name,
          values: Array.from({ length: n }, (_, i) => 100 + i * (k + 1)),
        })),
      })}\n${"```"}`;
    const { rows } = darkRows(await render("png", [of(30), of(60), "## last"]));
    const [some, most] = measured;
    expect(some!.letters).toBeGreaterThanOrEqual(10);
    expect(some!.chart).toBeGreaterThan(30 * 28);
    // As a horizontal bar chart of the most items: every letter still over 10px.
    expect(most!.letters).toBeGreaterThanOrEqual(10);
    expect(most!.chart).toBeGreaterThan(60 * 28);
    expect(rows.slice(-900, -4).some((dark) => dark > 0)).toBe(true);
  });
});
