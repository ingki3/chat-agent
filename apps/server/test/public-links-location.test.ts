import { describe, expect, it, vi } from "vitest";
import { markdownHtml } from "../src/artifacts/markdown.js";
import {
  ADOPTED_LINKS,
  HTML_LINKS,
  METERED_AFTER,
  METERED_BEFORE,
  METERED_HEAVY,
  random,
  HTML_TEXT,
  isGoogleMap,
  MARKDOWN_LINKS,
  MARKDOWN_TEXT,
  markdownDocuments,
  G,
  SVG_ROWS,
} from "./fixtures/map-link-inputs.js";
import { expectLinear } from "./helpers/linear.js";
import {
  BLOCK_MARKS,
  BLOCK_SIGNS,
  CONTEXTS,
  INLINE_MARKS,
  markdownGrowthFamilies,
  markdownGrowthHalf,
  REVIEW_ROUND_10,
  REVIEW_ROUND_11,
  SIGNED_SHAPES,
  SWEEP_ROUND_11,
  SWEEP_ROUND_12,
  SWEEP_ROUND_13,
} from "./fixtures/markdown-growth.js";
import {
  checkVersion,
  countAddresses,
  countCoordinates,
  countMapLinks,
  MAP_LINK_HOSTS,
} from "../src/public-links/check.js";
import { EXPANSION } from "../src/public-links/svg-links.js";
import { HTML_WORK_LIMIT, readHtml } from "../src/public-links/html-links.js";
import { readMarkdown } from "../src/public-links/markdown-links.js";
import {
  MathCapped,
  MathMeter,
  MATH_WORK_LIMIT,
  mathTexts,
  substitutionCost,
} from "../src/public-links/math-texts.js";

/**
 * #362 Q4 B (C11): the public link's pre-check also warns about where something is — Korean addresses, coordinate pairs
 * and map links. Best effort, like the emails and phone numbers: the patterns below are the ones decided, and each
 * boundary is pinned here. Left out of the answer when none, so a version without them answers as before.
 */

describe("map links: each link on its own, by its host and path", () => {
  it("two links to the same map host are two; a Google address that is not a map is none", () => {
    const text = [
      "https://www.google.com/maps/search/?api=1&query=37.55%2C126.97",
      "https://www.google.com/maps/place/x",
      "https://www.google.com/search?q=지도",
      "https://goo.gl/maps/abc",
      "https://goo.gl/xyz",
      "https://maps.google.co.kr/?q=1",
      "https://maps.app.goo.gl/abc",
      "https://map.naver.com/p/search/서울역",
      "https://m.map.naver.com/x",
      "https://map.kakao.com/link/map/1",
      "https://www.openstreetmap.org/#map=16/37.5/127.0",
      "https://www.naver.com/maps",
      "https://example.com/maps",
    ].join(" ");
    // 2 Google /maps + goo.gl/maps + maps.google.co.kr + maps.app.goo.gl + 2 Naver + Kakao + OSM = 9.
    expect(countMapLinks(text)).toBe(9);
    expect(countMapLinks("https://map.naver.com/a https://map.naver.com/b")).toBe(2);
    expect(countMapLinks("지도 없이 글만") + countMapLinks("https://www.google.com/")).toBe(0);
    expect(MAP_LINK_HOSTS.has("map.naver.com")).toBe(true);
  });
});

describe("Google's /maps: wherever the address ends in its text (#362 round 1)", () => {
  it.each([
    ['<a href="https://www.google.com/maps">지도</a>', 1], // an attribute's quote
    ["<a href='https://www.google.com/maps'>지도</a>", 1],
    ["[지도](https://www.google.com/maps)", 1], // Markdown's closing bracket
    ["https://www.google.com/maps https://www.google.com/maps", 2], // two, joined by a space
    ["https://www.google.com/maps\nhttps://goo.gl/maps", 2],
    ["지도: https://www.google.com/maps. 다음 문장", 1], // a sentence's full stop
    ["https://www.google.com/maps?q=1", 1],
    ["https://www.google.com/maps#x", 1],
    ["https://www.google.com/maps/", 1],
    ["지도는 https://www.google.com/maps, 그리고 끝", 1],
    ["https://www.google.com/mapsx", 0], // another segment
    ["https://www.google.com/maps-old", 0],
    ["https://www.google.com/maps.json", 0],
    // Round 2: a segment that only begins with "maps" is another path — in markup too.
    ['<a href="https://www.google.com/maps+news">뉴스</a>', 0],
    ['<a href="https://www.google.com/maps한글">한글</a>', 0],
    ['<a href="https://www.google.com/maps=x">x</a>', 0],
    ["https://www.google.com/maps&x https://www.google.com/maps!x", 0],
  ] as const)("%s → %d", (text, n) => {
    expect(countMapLinks(text)).toBe(n);
  });
});

/**
 * #362 rounds 3–4: a map link is counted where its reader reads one. A Markdown version is pinned to the server's own
 * renderer (`markdownHtml`, its public page): its links as it makes them — the address in each `href` a Google map or
 * not. An HTML version is pinned to a browser's HTML parser (`public-links-location-browser.test.ts`, the same rows):
 * its URL attributes as the browser reads them. Text that is not a link is counted where its address ends at `/maps`.
 */
const renderedMaps = (markdown: string) =>
  [...markdownHtml(markdown).matchAll(/href="([^"]*)"/g)].filter((m) =>
    isGoogleMap(m[1]!.replaceAll("&amp;", "&")),
  ).length;

describe("a Markdown version: Google's /maps as the server's renderer links it (#362 rounds 3–4)", () => {
  it.each(MARKDOWN_LINKS)("%s → %d", (markdown, n) => {
    expect(renderedMaps(markdown), "as the renderer links it").toBe(n);
    // Each row as a version's text too: the renderer's links, and none counted twice.
    if (!MARKDOWN_TEXT.some(([m]) => m === markdown)) expect(countMapLinks(markdown, "markdown")).toBe(n);
  });

  it.each(MARKDOWN_TEXT)("shown as text, not a link: %s → %d", (markdown, n) => {
    expect(renderedMaps(markdown)).toBe(0);
    expect(countMapLinks(markdown, "markdown")).toBe(n);
  });

  it("the generated documents are as many different documents as asked for (round 5: the old generator repeated itself)", () => {
    // Two pieces joined are sometimes the same document again (birthdays): almost all of them differ.
    expect(new Set(markdownDocuments(1500, 362)).size).toBeGreaterThan(1485);
    expect(new Set(markdownDocuments(5000, 7)).size).toBeGreaterThan(4950);
  });

  it(
    "3,000 documents made of the pieces people write and of adversarial ones: the same count as the renderer's page of each",
    { timeout: 30_000 },
    () => {
      // The renderer's page read as a browser's parser reads it (`countMapLinks(…, "html")`, pinned by the HTML table
      // to a real browser): its links and the addresses its text shows.
      const differ = markdownDocuments(3000, 362)
        .map((md) => ({
          md,
          page: countMapLinks(markdownHtml(md), "html"),
          read: countMapLinks(md, "markdown"),
        }))
        .filter((d) => d.page !== d.read);
      expect(differ).toEqual([]);
    },
  );
});

describe("an HTML version: Google's /maps as a browser reads its markup (#362 rounds 3–4)", () => {
  it.each(HTML_LINKS)("%s → %d", (html, n) => {
    expect(countMapLinks(html, "html")).toBe(n);
  });

  it.each(HTML_TEXT)("text on the page: %s → %d", (html, n) => {
    expect(countMapLinks(html, "html")).toBe(n);
  });
});

describe("an SVG version: read as XML, as it is served (#362 round 5)", () => {
  it.each(SVG_ROWS)("%s → %d", (svg, n) => {
    expect(countMapLinks(svg, "svg")).toBe(n);
    expect(checkVersion({ version: 1, title: "t", kind: "svg", content: svg }).mapLinks ?? 0).toBe(n);
  });
});

describe("an SVG's DTD as Chromium's XML parser reads it (#362 U5)", () => {
  // Row 14: an invalid character reference in an SVG's DTD — counted, never an exception (the check answers 200).
  it("an SVG whose DTD holds an invalid character reference is read without an exception", () => {
    const svg = `<!DOCTYPE svg [<!ENTITY e "&#x110000;">]><svg xmlns="http://www.w3.org/2000/svg"><a href="${G}"/></svg>`;
    expect(() => checkVersion({ version: 1, title: "t", kind: "svg", content: svg })).not.toThrow();
    expect(countMapLinks(svg, "svg")).toBe(0);
  });

  it("the entities' characters are metered: past the meter the count is the one before it", () => {
    // One long entity used again and again: the browser expands it at each reference (no limit of its own there).
    const long = `${G}/${"x".repeat(60_000)}`;
    const svg = `<!DOCTYPE svg [<!ENTITY f "${long}">]><svg xmlns="http://www.w3.org/2000/svg">${'<a href="&f;"/>'.repeat(2_000)}</svg>`;
    const before = Math.floor(EXPANSION(svg.length) / long.length);
    expect(countMapLinks(svg, "svg")).toBe(before);
    expect(before).toBeLessThan(2_000);
  });
});

describe("the HTML meter: reading stops between two tokens (#362 U6, design rows 41, 43, 44)", () => {
  const read = (markup: string, limit?: number) => {
    let n = 0;
    const r = readHtml(markup, { attribute: (v) => (n += isGoogleMap(v) ? 1 : 0), text: () => {} }, limit);
    return { n, ...r };
  };

  it("row 44: at every limit the tree is the one the tokens before made — no link the adoption agency moves is lost", () => {
    const full = read(ADOPTED_LINKS, Infinity);
    expect([full.n, full.capped]).toEqual([2, false]);
    let last = 0;
    for (let limit = 0; limit <= full.work; limit++) {
      const r = read(ADOPTED_LINKS, limit);
      // Every `a` made is in the tree (none left half-way through a move), and the count only grows with the limit.
      expect(r.anchors.reached, `limit ${limit}`).toBe(r.anchors.made);
      expect(r.n, `limit ${limit}`).toBeGreaterThanOrEqual(last);
      last = r.n;
    }
    expect(read(ADOPTED_LINKS, full.work)).toMatchObject({ n: 2, capped: false });
  });

  it("row 41: at the work a page takes it is read whole; past the meter, the links before the point it stopped", () => {
    const page = `${METERED_BEFORE}${METERED_HEAVY(400)}${METERED_AFTER}`;
    const full = read(page, Infinity);
    expect([full.n, full.capped]).toEqual([3, false]);
    expect(read(page, full.work)).toMatchObject({ n: 3, capped: false });
    const cut = read(page, full.work / 2);
    expect([cut.n, cut.capped]).toEqual([2, true]);
    // Nothing before the point: none counted (the check answers its warning minimum then — U7b).
    expect(read(`${METERED_HEAVY(400)}${METERED_AFTER}`, full.work / 2)).toMatchObject({
      n: 0,
      capped: true,
    });
  });

  it("row 43: the meter's limit, and the worst markup measured at 512 KiB within it", () => {
    expect(HTML_WORK_LIMIT).toBe(1_500_000);
    const page = `${METERED_BEFORE}${METERED_HEAVY(25_000)}`;
    expect(Buffer.byteLength(page)).toBeGreaterThan(512 * 1024 * 0.9);
    const t = performance.now();
    const r = read(page);
    expect(r.capped).toBe(true);
    expect(r.n).toBe(2);
    // The work past the limit is one token's (a paragraph's reconstruction): at most the formatting elements open.
    expect(r.work - HTML_WORK_LIMIT).toBeLessThan(25_000 * 8);
    expect(performance.now() - t).toBeLessThan(1500);
  });
});

describe("the math meter: KaTeX's own work, counted before it happens (#362 U7, design rows 39, 42, 45)", () => {
  const read = (md: string, limit?: number) => {
    let n = 0;
    const r = readMarkdown(
      md,
      {
        link: (h) => (n += isGoogleMap(h) ? 1 : 0),
        text: (t) => (n += countMapLinks(t)),
        html: () => {},
      },
      limit,
    );
    return { n, ...r };
  };

  it("row 42: what pasting arguments costs is what KaTeX's splices move and put in, from the last token back", () => {
    // KaTeX's own pasting (`expandOnce`), counting each splice's moved and inserted elements.
    const reference = (tokens: { text: string }[], args: { text: string }[][]) => {
      const t = tokens.slice();
      let cost = t.length;
      for (let i = t.length - 1; i >= 0; --i) {
        if (t[i]!.text !== "#") continue;
        if (i === 0) break;
        const next = t[--i]!.text;
        if (next === "#") {
          cost += t.length - (i + 2);
          t.splice(i + 1, 1);
        } else if (/^[1-9]$/.test(next)) {
          const arg = args[+next - 1] ?? [];
          cost += t.length - (i + 2) + arg.length;
          t.splice(i, 2, ...arg);
        } else break;
      }
      return cost;
    };
    const next = random(362);
    const pick = () => ["#", "#", "1", "2", "9", "a", "b", "#"][Math.floor(next() * 8)]!;
    for (let k = 0; k < 2_000; k++) {
      const tokens = Array.from({ length: Math.floor(next() * 40) }, () => ({ text: pick() }));
      const args = Array.from({ length: 9 }, () =>
        Array.from({ length: Math.floor(next() * 6) }, () => ({ text: "x" })),
      );
      expect(substitutionCost(tokens, args)).toBe(reference(tokens, args));
    }
  });

  it("row 42: a body of `##` pasted again and again — the renderer's count under the meter, stopped before pasting past it", () => {
    // The pasted `#`s are KaTeX's error then: the page shows the source (its address before a space: 1).
    const md = `$\\def\\f#1{${"##".repeat(60)}\\text{#1}}\\f{${G} }$`;
    expect(countMapLinks(markdownHtml(md), "html")).toBe(1);
    expect(read(md)).toMatchObject({ n: 1, capped: false });
    expect(read(md, 100)).toMatchObject({ n: 0, capped: true });
    expect(MATH_WORK_LIMIT).toBe(1_200_000);
  });

  it("row 45: past the meter the links before the math in the page's order are counted — those after it are not", () => {
    const heavy = `$\\def\\m{${"x".repeat(200)}}\\text{${"\\m".repeat(50)}}$`;
    // Two links, then math past a small limit: 2; math first: none before it.
    expect(read(`[가](${G}) [나](${G}/b) ${heavy} [다](${G}/c)`, 5_000)).toMatchObject({
      n: 2,
      capped: true,
    });
    expect(read(`${heavy} [가](${G}) [나](${G}/b)`, 5_000)).toMatchObject({ n: 0, capped: true });
    // Under the limit: the whole page.
    expect(read(`[가](${G}) [나](${G}/b) ${heavy} [다](${G}/c)`)).toMatchObject({ n: 3, capped: false });
  });

  it("row 39: a function macro taking its own arguments and a macro inside a macro's argument are drawn as the renderer draws them", () => {
    for (const md of [
      `$\\text{\\@ifnextchar[{${G}}{x}[}$`,
      `$\\def\\g#1{#1}\\def\\f#1{\\text{\\g{#1}}}\\f{${G}}$`,
      `$\\def\\f#1#2#3#4#5#6#7#8#9{\\text{#9#8#7#6#5#4#3#2#1}}\\f{ps}{ma}{m/}{co}{e.}{gl}{oo}{.g}{www}$`,
    ])
      expect(read(md).n, md).toBe(countMapLinks(markdownHtml(md), "html"));
  });
});

describe("past a meter: the links before the point it stopped, and 1 when none (#362 Q1 (가), U7b — design rows 41, 44, 45)", () => {
  // One version of each kind past its meter (the default limits): with no map link before the point, and with two.
  const svgPast = (before: string) =>
    `<!DOCTYPE svg [<!ENTITY f "${"x".repeat(60_000)}">]><svg xmlns="http://www.w3.org/2000/svg">${before}${'<a href="&f;"/>'.repeat(2_000)}<a href="${G}/after"/></svg>`;
  const mathPast = `$\\def\\f#1{${"##".repeat(20_000)}}\\f{x}$`;
  const cases: [string, "html" | "svg" | "markdown", string, string][] = [
    [
      "html",
      "html",
      METERED_HEAVY(25_000) + METERED_AFTER,
      METERED_BEFORE + METERED_HEAVY(25_000) + METERED_AFTER,
    ],
    ["svg", "svg", svgPast(""), svgPast(`<a href="${G}"/><a href="${G}/b"/>`)],
    ["markdown", "markdown", `${mathPast} [다](${G}/c)`, `[가](${G}) [나](${G}/b) ${mathPast} [다](${G}/c)`],
  ];
  // Each version read to its meter four times (about a second each on a CI machine): a limit of their own.
  it.each(cases)(
    "%s: none before → 1 (the warning's minimum, not a lower bound); two before → 2",
    { timeout: 15_000 },
    (_n, kind, none, two) => {
      expect(checkVersion({ version: 1, title: "t", kind, content: none }).mapLinks).toBe(1);
      expect(checkVersion({ version: 1, title: "t", kind, content: two }).mapLinks).toBe(2);
      // The title's links are counted with the ones before the point.
      expect(checkVersion({ version: 1, title: `${G} 지도`, kind, content: none }).mapLinks).toBe(1);
      expect(checkVersion({ version: 1, title: `${G} 지도`, kind, content: two }).mapLinks).toBe(3);
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------
// #362 review round 7 (PR #395): the renderer's reference lookup, the math it hands KaTeX, its footnotes' order and
// the SVG meter's stop — the review's four inputs as they were, and the meters' units pinned on small inputs.

describe("round 7 (#362): what the renderer looks up, draws and orders, and where a meter stops", () => {
  const md = (content: string) => ({
    check: checkVersion({ version: 1, title: "t", kind: "markdown", content }).mapLinks ?? 0,
    page: countMapLinks(markdownHtml(content), "html"),
  });
  const heavyMath = `$\\text{${"-".repeat(6_300)}}$`;
  const two = `[one](${G}) [two](${G})`;

  it("the review's inputs: a long shortcut label, a comment in multi-line math, footnotes called out of order, an SVG text past its meter", () => {
    expect(md(`[a${" ".repeat(998)}b]\n\n[a b]: ${G}`)).toEqual({ check: 1, page: 1 });
    expect(md(`$x % comment\n\\text{${G}}$`)).toEqual({ check: 1, page: 1 });
    expect(
      checkVersion({
        version: 1,
        title: "t",
        kind: "markdown",
        content: `[^b] [^a]\n\n[^a]: ${heavyMath}\n\n[^b]: ${two}`,
      }).mapLinks,
    ).toBe(2);
    const svg = `<!DOCTYPE svg [<!ENTITY f "${"x".repeat(60_000)}">]><svg xmlns="http://www.w3.org/2000/svg"><text>${G} ${G} ${"&f;".repeat(100)}</text></svg>`;
    expect(checkVersion({ version: 1, title: "t", kind: "svg", content: svg }).mapLinks).toBe(2);
  });

  it.each([
    ["a shortcut", `[a${" ".repeat(998)}b]\n\n[a b]: ${G}`, 1],
    ["a collapsed reference", `[a${" ".repeat(998)}b][]\n\n[a b]: ${G}`, 1],
    ["tabs and a line end folded", `[a${"\t ".repeat(400)}\n${" \t".repeat(400)}b]\n\n[a b]: ${G}`, 1],
    ["case folded (ß, final sigma)", `[Straße${" ".repeat(1_200)}ΟΔΟΣ]\n\n[STRASSE οδος]: ${G}`, 1],
    ["a picture", `![a${" ".repeat(1_500)}b]\n\n[a b]: ${G}`, 1],
    [
      "a full reference's label past 999 is none — its brackets a shortcut",
      `[x][a${" ".repeat(998)}b]\n\n[a b]: ${G}`,
      1,
    ],
    ["a long label no definition has", `[a${" ".repeat(998)}c]\n\n[a b]: ${G}`, 0],
    ["nested brackets around a defined label", `[[[a${" ".repeat(1_200)}b]]]\n\n[a b]: ${G}`, 1],
  ])("a label longer than 999 characters as the renderer looks it up: %s", (_w, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    ["a comment ends at its line's end", `$x % comment\n\\text{${G}}$`],
    ["a comment at the end", `$\\text{${G}} % comment\n$`],
    ["padding: a line end and a space", `$\n\\text{${G}} $`],
    ["CR LF in the math", `$x % c\r\n\\text{${G}}$`],
    ["a math block", `$$\nx % comment\n\\text{${G}}\n$$`],
    ["code keeps its line ends as spaces", `\`x\n${G}\``],
  ])("math as the renderer hands it to KaTeX: %s", (_w, content) => {
    expect(md(content)).toEqual({ check: 1, page: 1 });
  });

  it("footnotes in the renderer's order: by their first call, where the call is in the document", () => {
    const hrefs = (content: string) => {
      const out: string[] = [];
      readMarkdown(content, { link: (h) => out.push(h), text: () => {}, html: () => {} });
      return out;
    };
    const page = (content: string) =>
      [...markdownHtml(content).matchAll(/<a href="([^"]+)"/g)]
        .map((m) => m[1]!)
        .filter((h) => !h.startsWith("#"));
    for (const content of [
      `[^b] [^a]\n\n[^a]: [a](${G}/a)\n\n[^b]: [b](${G}/b)`,
      `[^a]: [a](${G}/a) [^c]\n\n[^c]: [c](${G}/c)\n\ntext [^b] [^a]\n\n[^b]: [b](${G}/b)`,
      `[^x]: [^c] [^a]\n\n[^a]: [a](${G}/a)\n\n[^c]: [c](${G}/c)\n\n[^b] [^a] [^b]\n\n[^b]: [b](${G}/b)`,
      `- [^b]\n\n  [^a]: [a](${G}/a)\n\n> [^a] [^b]\n\n[^b]: [b](${G}/b) [^a]`,
    ]) {
      expect(page(content).length, content).toBeGreaterThan(1);
      expect(hrefs(content), content).toEqual(page(content));
    }
  });

  it("past the math meter in a footnote: the footnotes the page shows before it are counted", () => {
    const content = (calls: string) => `${calls}\n\n[^a]: ${heavyMath}\n\n[^b]: ${two}`;
    // b's links come before a's math on the page: 2. a first: none before the point — the warning's minimum.
    expect(
      checkVersion({ version: 1, title: "t", kind: "markdown", content: content("[^b] [^a]") }).mapLinks,
    ).toBe(2);
    expect(
      checkVersion({ version: 1, title: "t", kind: "markdown", content: content("[^a] [^b]") }).mapLinks,
    ).toBe(1);
  });

  it("an SVG text past the meter keeps what it read before; one the XML parser stops in is not on the page", () => {
    const entity = `<!DOCTYPE svg [<!ENTITY f "${"x".repeat(60_000)}">]>`;
    const svg = (text: string) =>
      `${entity}<svg xmlns="http://www.w3.org/2000/svg"><a href="${G}/x"><text>${text}</text></a></svg>`;
    // Past the meter: the text before the point, with the link it is in (its own href and the two addresses).
    expect(countMapLinks(svg(`${G} ${G} ${"&f;".repeat(100)}`), "svg")).toBe(3);
    // Under the meter: all of it.
    expect(countMapLinks(svg(`${G} ${G} &f;`), "svg")).toBe(3);
    // An XML error (an undefined entity): the browser shows nothing of that text — the a's href only.
    expect(countMapLinks(svg(`${G} ${G} &nope;`), "svg")).toBe(1);
    // A meter stop in an attribute: the element is not read — what came before it is.
    const attr = `${entity}<svg xmlns="http://www.w3.org/2000/svg"><a href="${G}"/><a href="${"&f;".repeat(100)}"/></svg>`;
    expect(countMapLinks(attr, "svg")).toBe(1);
  });
});

describe("round 7 (#362): the meters' units on small inputs (design rows 39, 43–45; reversal rows H9, H10, M1, M8)", () => {
  const sink = { attribute: () => {}, text: () => {} };
  const work = (markup: string) => readHtml(markup, sink, Infinity).work;
  const mathWork = (source: string, limit?: number) => {
    const meter = new MathMeter(limit);
    mathTexts(source, false, meter);
    return meter.work;
  };

  it("H9·H10: four formatting elements — each node made, each one put in, each key of the formatting list", () => {
    // html, head, body: 3 made + 3 put in; four b: 4 + 4; the text: 1; the fourth b makes the list's index: its four
    // keys, 1 each (no attribute) — 19. Without the keys' cost: 15; without the puts': 12.
    expect(work("<b><b><b><b>x")).toBe(19);
    expect(work("<b><b><b>x")).toBe(13);
  });

  it("row 43: a formatting key's cost is 1 + k + ⌈pairs/64⌉ + ⌈k·⌈log₂k⌉·(longest name + 2)/64⌉", () => {
    const k = 16;
    const names = Array.from({ length: k }, (_, i) => `data-${"p".repeat(94)}${String(i).padStart(2, "0")}`);
    const tag = `<b ${names.map((n) => `${n}="vv"`).join(" ")}>`;
    const pairs = names.reduce((s, n) => s + n.length + 2 + 2, 0);
    const key = 1 + k + Math.ceil(pairs / 64) + Math.ceil((k * Math.ceil(Math.log2(k)) * (101 + 2)) / 64);
    expect(work(`${tag.repeat(4)}x`)).toBe(15 + 4 * key);
  });

  // Row 43's rule (design v5 3.2): the worst family's time a unit × the limit within 1,500 ms. The design's 310 ns was
  // that rule at the first limit (4,000,000 units — 1.25 s); the limit set by it (1,500,000) gives 1,500 ms / limit.
  it("row 43: each unit's time — the worst families at 512 KiB take at most 1,500 ms / HTML_WORK_LIMIT a unit", () => {
    const families = [
      `<b title="${"x".repeat(4096)}">${"<div>".repeat(57_000)}${"</b>".repeat(57_000)}`,
      `<b ${Array.from({ length: 64 }, (_, i) => `data-${"p".repeat(64)}${i}="v"`).join(" ")}>${"<div>".repeat(57_000)}${"</b>".repeat(57_000)}`,
      `<p>${Array.from({ length: 25_000 }, (_, i) => `<b id=${i}>`).join("")}</p>${"<p>x</p>".repeat(25_000)}`,
      "<b><i><u><s>x<p>".repeat(32_000),
    ];
    for (const markup of families) {
      expect(Buffer.byteLength(markup)).toBeGreaterThan(400 * 1024);
      const t = performance.now();
      const r = readHtml(markup, sink);
      const ns = ((performance.now() - t) * 1e6) / r.work;
      expect(r.work).toBeGreaterThan(HTML_WORK_LIMIT / 4);
      expect(HTML_WORK_LIMIT).toBe(1_500_000);
      expect(ns, markup.slice(0, 40)).toBeLessThan(1_500e6 / HTML_WORK_LIMIT);
    }
  });

  it("row 44: at every limit, exactly the links of the tokens read before it stopped", () => {
    // ADOPTED_LINKS' tokens: <b> <div> <a> 1 </a> <a> 2 </a> </b> z </div> EOF — the a's are the 3rd and 6th.
    const full = readHtml(ADOPTED_LINKS, sink, Infinity);
    expect(full.tokens).toBe(12);
    for (let limit = 0; limit <= full.work; limit++) {
      let n = 0;
      const r = readHtml(
        ADOPTED_LINKS,
        { attribute: (v) => (n += isGoogleMap(v) ? 1 : 0), text: () => {} },
        limit,
      );
      expect(n, `limit ${limit}`).toBe((r.tokens >= 3 ? 1 : 0) + (r.tokens >= 6 ? 1 : 0));
      expect(r.capped, `limit ${limit}`).toBe(r.tokens < 12);
    }
  });

  it("row 45: at every limit the math's work spans, the links before it in the paragraph — and the whole page at its end", () => {
    const heavy = `$\\def\\m{${"x".repeat(200)}}\\text{${"\\m".repeat(50)}}$`;
    const total = mathWork(heavy.slice(1, -1));
    const read = (content: string, limit: number) => {
      let n = 0;
      const r = readMarkdown(
        content,
        { link: (h) => (n += isGoogleMap(h) ? 1 : 0), text: (t) => (n += countMapLinks(t)), html: () => {} },
        limit,
      );
      return { n, capped: r.capped };
    };
    const after = `[가](${G}) [나](${G}/b) ${heavy} [다](${G}/c)`;
    const before = `${heavy} [가](${G}) [나](${G}/b)`;
    const step = Math.max(1, Math.floor(total / 97));
    for (let limit = 0; limit < total; limit += step) {
      expect(read(after, limit), `limit ${limit}`).toEqual({ n: 2, capped: true });
      expect(read(before, limit), `limit ${limit}`).toEqual({ n: 0, capped: true });
    }
    expect(read(after, total - 1)).toEqual({ n: 2, capped: true });
    expect(read(after, total)).toEqual({ n: 3, capped: false });
    expect(read(before, total)).toEqual({ n: 2, capped: false });
  });

  it("row 39 and M1: a function macro's own arguments carry no pasting cost — the units of each piece", () => {
    // A call costs 64 and its source's length; each token read or put back 1; a pasting its copy and moves, /32 up.
    const g = "\\def\\g#1{#1}\\g{a}";
    const ifnext = "\\text{\\@ifnextchar[{G}{x}[}";
    expect(mathWork(ifnext)).toBe(125);
    expect(mathWork(g + ifnext)).toBe(160);
    expect(mathWork(`\\def\\g#1{#1}\\g{\\@ifnextchar[{a}{b}[}`)).toBe(140);
    expect(mathWork(`\\def\\g#1{#1}\\def\\f#1{\\text{\\g{#1}}}\\f{G}`)).toBe(158);
    // The same function macro charged as a pasting (the slot not empty when its arguments are taken) would add more.
    expect(mathWork(`\\def\\g#1#2#3{#1#2#3}\\g{\\@ifstar{a}{b}*}{x}{y}`)).toBe(179);
  });

  it("M8: text-mode ligatures are metered — 200 hyphens cost 1,082 plus ⌊200·201/32⌋, and stop under a limit of 1,500", () => {
    const source = `\\text{${"-".repeat(200)}}`;
    expect(mathWork(source)).toBe(1_082 + Math.floor((200 * 201) / 32));
    expect(() => mathWork(source, 1_500)).toThrow(MathCapped);
  });
});

describe("round 8 (#362): links among open brackets, math's own line ends, and an SVG text cut by its meter", () => {
  const md = (content: string) => ({
    check: checkVersion({ version: 1, title: "t", kind: "markdown", content }).mapLinks ?? 0,
    page: countMapLinks(markdownHtml(content), "html"),
  });

  it.each([
    ["many open brackets before links", `${"[".repeat(200)}[a](${G}) [b](${G}/b)`],
    ["a link inside a link's text: the outer bracket inactive", `[a [b](${G}) c](${G}/x)`],
    ["a picture's bracket stays active around a link", `![a [b](${G}) c](${G}/x)`],
    ["a picture inside a link: the outer one goes on", `[a ![b](${G}) c](${G}/x)`],
    ["brackets opened after a link are active", `[x [y](${G}) [z](${G}/z)] [w](${G}/w)`],
    ["a link right after a link's own brackets", `[[a](${G})](${G}/x) [[b](${G}/b)]`],
    ["references around a link", `[a [b][r] c][r]\n\n[r]: ${G}`],
  ])("brackets as the renderer reads them: %s", (_w, content) => {
    const r = md(content);
    expect(r.check).toBe(r.page);
    expect(r.page).toBeGreaterThan(0);
  });

  it("a link inside a link's text: the outer brackets are no link — its address is text, counted where it is", () => {
    // As a link, the outer one would be 1 (its text its own address); as the renderer has it: two texts, 2.
    expect(md(`[${G} [b](y)](${G})`)).toEqual({ check: 2, page: 2 });
    expect(md(`${"[".repeat(300)}${G} [b](y)](${G})`)).toEqual({ check: 2, page: 2 });
    // A picture's brackets stay active: the outer one is a picture link.
    expect(md(`![${G} [b](y)](${G})`).check).toBe(md(`![${G} [b](y)](${G})`).page);
  });

  // A lone CR is a line end to the renderer's blocks, but to KaTeX only white space: a `%` comment runs past it.
  it("the review's inputs: a comment before a lone CR", () => {
    expect(md(`$x % comment\r\\text{${G}}$`)).toEqual({ check: 0, page: 0 });
    expect(md(`$\\text{${G}} % comment\r{z$`)).toEqual({ check: 1, page: 1 });
  });

  const ENDS = [
    ["LF", "\n"],
    ["CR", "\r"],
    ["CR LF", "\r\n"],
  ] as const;
  const SHAPES: [string, (e: string) => string][] = [
    ["a comment, then the address", (e) => `$x % comment${e}\\text{${G}}$`],
    ["the address, then a comment over a brace", (e) => `$\\text{${G}} % comment${e}{z$`],
    ["padding of line ends", (e) => `a $${e}\\text{${G}}${e}$ b`],
    ["two line ends in a math", (e) => `$x % c${e}y % d${e}\\text{${G}}$`],
    ["a math block", (e) => `$$${e}x % comment${e}\\text{${G}}${e}$$`],
    ["a math block's comment over a brace", (e) => `$$${e}\\text{${G}} % c${e}{z${e}$$`],
    ["in a quote", (e) => `> $\\text{${G}} % c${e}> {z$`],
    ["in a list item", (e) => `- $x % c${e}  \\text{${G}}$`],
    ["a definition before the math", (e) => `[r]: ${G}/r${e}$x % c${e}\\text{${G}}$ [r]`],
    ["code keeps its line ends as spaces", (e) => `\`x${e}${G}\``],
    ["a hard break and a link", (e) => `a  ${e}[b](${G})${e}c\\${e}${G}`],
  ];
  it.each(SHAPES.flatMap(([w, f]) => ENDS.map(([name, e]) => [`${w} (${name})`, f(e)] as const)))(
    "line ends as the renderer keeps them: %s",
    (_w, content) => {
      const r = md(content);
      expect(r.check).toBe(r.page);
    },
  );

  it("an SVG text cut by the meter: only the addresses whose end is read are counted", () => {
    const entity = `<!DOCTYPE svg [<!ENTITY f "${"x".repeat(60_000)}">]>`;
    const svg = (text: string) =>
      `${entity}<svg xmlns="http://www.w3.org/2000/svg"><text>${text}</text></svg>`;
    const refs = "&f;".repeat(74);
    const check = (text: string) =>
      checkVersion({ version: 1, title: "t", kind: "svg", content: svg(text) }).mapLinks;
    // The review's input: the last address goes on with the next reference's text (`/mapsx…`) — not a map.
    expect(check(`${refs} ${G} ${G}&f;`)).toBe(1);
    // Its end read (white space, a `/`): counted.
    expect(countMapLinks(svg(`${refs} ${G} ${G} &f;`), "svg")).toBe(2);
    expect(countMapLinks(svg(`${refs} ${G} ${G}/&f;`), "svg")).toBe(2);
    // A map host whose name the next reference may go on: not counted; with its end read, counted.
    expect(countMapLinks(svg(`${refs} https://maps.app.goo.gl&f;`), "svg")).toBe(0);
    expect(countMapLinks(svg(`${refs} https://maps.app.goo.gl/a &f;`), "svg")).toBe(1);
    // Past the meter with nothing counted: the warning's minimum.
    expect(check(`${refs} ${G}&f;`)).toBe(1);
    // Round 9: a host ended by a line end, a tab or a space before the cut is read whole — counted (its span goes on
    // through tabs and line ends, its host does not).
    const H = "https://map.naver.com";
    expect(check(`${refs} ${G} ${H}\n&f;`)).toBe(2);
    expect(check(`${refs} ${G} ${H}\t&f;`)).toBe(2);
    expect(check(`${refs} ${G} ${H} &f;`)).toBe(2);
    expect(check(`${refs} ${G} ${H}\r\n\t&f;`)).toBe(2);
    expect(check(`${refs} ${G} ${H}&f;`)).toBe(1);
    expect(check(`${refs} ${G} ${G}\n&f;`)).toBe(2);
    // Under the meter the text is read to its end: there the end of the text ends the address.
    expect(countMapLinks(svg(`${"&f;".repeat(10)} ${G} ${G}`), "svg")).toBe(2);
  });
});

/**
 * #362 review round 10: a picture's brackets come first — `![^x](x)` is a picture, never a footnote call; only where no
 * picture is made (no destination, no reference) does a description `^x` of a footnote call the footnote (`!` then the
 * call). Pinned to the renderer with the review's rows and with small documents made of the pieces around it (the
 * renderer only ever reads small documents here).
 */
describe("round 10 (#362): a picture or a footnote call, as the renderer decides", () => {
  const md = (content: string) => ({
    check: checkVersion({ version: 1, title: "t", kind: "markdown", content }).mapLinks ?? 0,
    page: countMapLinks(markdownHtml(content), "html"),
  });
  const NOTE = `[^x]: [지도](${G})`;

  it("the review's rows: a picture with a destination calls no footnote; without one the footnote is called", () => {
    expect(md(`![^x](x)\n\n${NOTE}`)).toEqual({ check: 0, page: 0 });
    expect(md(`![^x]\n\n${NOTE}`)).toEqual({ check: 1, page: 1 });
    expect(md(`![^x](x) [^x]\n\n${NOTE}`)).toEqual({ check: 1, page: 1 });
    // A reference picture: a picture too.
    expect(md(`![^x][r]\n\n[r]: x\n\n${NOTE}`)).toEqual({ check: 0, page: 0 });
    // The picture's own address a map: one link either way.
    expect(md(`![^x](${G})\n\n${NOTE}`)).toEqual({ check: 1, page: 1 });
  });

  /** Small documents: brackets, descriptions, ends and definitions in every order (seeded). */
  const documents = (count: number, seed: number) => {
    const next = random(seed);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!;
    const OPEN = ["![", "[", "! [", "!["];
    // (Not ` ^x ` — white space around a called footnote's label: the renderer itself throws on it.)
    const LABEL = ["^x", "^x", "^y", "^X", "^x_y", "^`x`", "x", "^x *a*", "^"];
    const CLOSE = ["]", "](x)", `](${G})`, "][r]", "][]", "][^x]", "]()", "] (x)", "]\n(x)", "]]"];
    const INLINE = ["", " ", "a ", "*", "\\", "[^x]", "!"];
    const DEFS = [
      NOTE,
      `[^y]: [가](${G}/y)`,
      `[^x_y]: ${G}/z`,
      `[^\`x\`]: [나](${G}/c)`,
      `[r]: ${G}/r`,
      "[r]: x",
      `[x]: ${G}/x`,
    ];
    const out: string[] = [];
    for (let d = 0; d < count; d++) {
      let doc = "";
      for (let k = 1 + Math.floor(next() * 3); k > 0; k--)
        doc += pick(INLINE) + pick(OPEN) + pick(LABEL) + pick(CLOSE);
      for (let k = Math.floor(next() * 3); k > 0; k--) doc += `\n\n${pick(DEFS)}`;
      out.push(doc);
    }
    return out;
  };

  it("2,000 small documents of pictures, links, footnote calls and definitions: the renderer's count", () => {
    const differ = documents(2000, 395)
      .map((content) => ({ content, ...md(content) }))
      .filter((r) => r.check !== r.page);
    expect(differ).toEqual([]);
  });
});

/**
 * #362 review round 11: the reader's grammar is the renderer's, character class by character class — micromark's own
 * (`markdownSpace`, `markdownLineEndingOrSpace`, `asciiControl`, `unicodeWhitespace`), never JavaScript's `\s`: a
 * footnote's label holds U+00A0 or U+3000, a reference's raw destination holds U+00A0 and no ASCII control, and its
 * parentheses nest without the inline link's limit of 32. Fences and HTML blocks open as micromark opens them. Pinned
 * to the renderer with the review's rows, the rows found besides, and documents made from each grammar's boundary
 * values combined (`documents` below — the renderer reads only small documents here).
 */
describe("round 11 (#362): the renderer's character classes in every grammar", () => {
  const md = (content: string) => ({
    check: checkVersion({ version: 1, title: "t", kind: "markdown", content }).mapLinks ?? 0,
    page: countMapLinks(markdownHtml(content), "html"),
  });
  const ch = (c: number) => String.fromCharCode(c);
  const NB = ch(0xa0);
  const IDEO = ch(0x3000);
  const DEL = ch(0x7f);
  const LS = ch(0x2028);
  const D = (depth: number) => `${G}/${"(".repeat(depth)}a${")".repeat(depth)}`;
  const NOTE = (label: string) => `[^${label}]: [지도](${G})`;
  /** The reference the rows use, defined first: an HTML block or a fence that runs on never hides it. */
  const R = `[r]: ${G}\n\n`;

  it.each([
    ["a footnote's label with U+00A0", `[^a${NB}b]\n\n${NOTE(`a${NB}b`)}`, 1],
    [
      "a picture's description calling a footnote whose label has U+3000",
      `![^a${IDEO}b]\n\n${NOTE(`a${IDEO}b`)}`,
      1,
    ],
    ["a definition whose parentheses nest 33 deep, unused", `[r]: ${D(33)}`, 0],
    ["a definition whose parentheses nest 33 deep, used twice", `[r] [r]\n\n[r]: ${D(33)}`, 2],
    [
      "a reference picture whose definition holds U+007F: the footnote call",
      `![^x][r]\n\n[r]: x${DEL}y\n\n${NOTE("x")}`,
      1,
    ],
    ["a raw destination with U+00A0", `[r]: ${G}/a${NB}b`, 0],
    ["a raw destination with U+007F", `[r]: ${G}/a${DEL}b`, 2],
  ])("the review's row: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    ["a definition's label of U+00A0 only", `[${NB}] [${NB}]\n\n[${NB}]: ${G}`, 2],
    ["a title's escape before a line end", `[r] [r]\n\n[r]: ${G} "a\\\nb"`, 2],
    ["a label's escape before a line end", `[a\\\nb] [a\\\nb]\n\n[a\\\nb]: ${G}`, 2],
    ["a destination after U+00A0 on the next line", `[r] [r]\n\n[r]:\n${NB}${G}`, 0],
    ["a code fence's info with U+2028", R + "```js" + LS + "x\n[a][r]\n```", 0],
    ["a math fence's meta with U+2028", R + "$$" + LS + "x\n[a][r]\n$$", 0],
    ["an HTML block's unquoted value with U+00A0", R + `<a b=c${NB}d>\n[x][r]`, 0],
    ["an HTML closing tag with an attribute: no block", R + `</a b>\n[x][r]`, 1],
    ["a block tag's slash with no `>`: no block", R + `<div/x\n[x][r]`, 1],
    ["an unquoted value then `=` and another", R + `<a b=c=d>\n[x][r]`, 0],
    ["an unquoted value ending at `/`: no block", R + `<a b=c/d>\n[x][r]`, 1],
    ["a comment ended by its own `-->`", R + `<!-->\n[x][r]`, 1],
    ["a comment ended by `--->`", R + `<!--->\n[x][r]`, 1],
    ["an instruction ended by its own `?>`", R + `<?>\n[x][r]`, 1],
    ["a raw block ended by another raw tag's end", R + `<pre>\n</script>\n\n[x][r]`, 1],
    ["a table row after U+3000 and a pipe", R + `| a |\n| - |\n${IDEO}| [x][r]`, 0],
    ["an autolink with U+00A0", `<http://x.com${NB}${G}>`, 1],
    ["inline HTML: an unquoted value ends at `/`", R + `x <a href=http://x b="[y][r]">`, 1],
    ["inline HTML: an unquoted value holds U+00A0", R + `x <a b=c${NB}d e="[y][r]">`, 0],
    // The random documents' one (before this round too): definitions alone are no heading's text.
    [
      "a break after definitions alone, then code whose line ends are dropped",
      `[r]: x\n---\n~~~\n${G}\nx\n~~~`,
      0,
    ],
    ["`===` after definitions alone: the paragraph's text", `[r]: ${G}\n===\n[a][r]`, 1],
  ])("found besides: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  /** Characters each grammar's classes tell apart: micromark's spaces, line ends, controls, Unicode white space. */
  const KINDS = ["a", " ", "\t", NB, IDEO, LS, ch(0x0c), DEL, ch(0x85), ch(0x01), "\\", "("];
  const LABELS = [
    ...KINDS.map((k) => `a${k}b`),
    NB,
    " ",
    "a\\\nb",
    "a\nb",
    "a\\]b",
    "x".repeat(999),
    "x".repeat(1000),
  ];
  const DESTS = [
    G,
    `<${G}>`,
    ...KINDS.map((k) => `${G}/a${k}b`),
    ...KINDS.map((k) => `<${G}/a${k}b>`),
    D(32),
    D(33),
    `${G}/(a`,
    `${G}/a)`,
    `${G}/\\(a`,
    `<${G}\\>>`,
    "",
  ];
  const TITLES = [
    "",
    ` "t"`,
    ` 't'`,
    " (t)",
    `\n"t"`,
    ` "t${LS}"`,
    ` "t" x`,
    `\n"t" x`,
    ` "t\\\n"`,
    " (t(u)",
  ];
  const SPACES = [" ", "\n", "", " \n "];
  const USES = (l: string) => [
    `[x][${l}]`,
    `[${l}][]`,
    `[${l}]`,
    `![x][${l}]`,
    `![^x][${l}]`,
    `[${l}][${l}]`,
  ];
  /** A definition's container (and what calls it, for a footnote). */
  const BOXES: [string, string][] = [
    ["", ""],
    ["> ", ""],
    ["- ", ""],
    ["[^n]: ", "[^n] "],
  ];
  const FN_LABELS = [
    ...KINDS.map((k) => `a${k}b`),
    "a\\]b",
    "a\\b",
    "a[b",
    "x".repeat(999),
    "x".repeat(1000),
  ];
  const CALLS = (l: string) => [
    `[^${l}]`,
    `![^${l}]`,
    `![^${l}][r]`,
    `![^${l}](x)`,
    `[^${l}][r]`,
    `![^${l}][]`,
  ];
  const FENCES = ["```", "~~~", "$$", "````", "~~~~", "$$$"];
  const AFTER = [...KINDS, "`", "~", "$", "js", " js", "js`"];
  const CLOSES = ["```", "~~~", "$$", "", "````", "~~~~"];
  const TAGS = ["div", "x", "script", "pre", "DIV", "x-y", "textarea"];
  const ATTRS = [
    "",
    " b",
    " b=c",
    ' b="c"',
    " b='c'",
    ...KINDS.map((k) => ` b=c${k}d`),
    " b=c=d",
    " b=c/d",
    ' b="c"d',
    " b=/",
    "/",
    " /",
    "  b = c ",
  ];
  const FORMS = (t: string, a: string) => [
    `<${t}${a}>`,
    `</${t}${a}>`,
    `<${t}${a}`,
    `<${t}${a}/>`,
    `<${t}${a}> x`,
  ];
  const OPENERS = [
    "<!-->",
    "<!--->",
    "<!-- x -->",
    "<!--",
    "<?>",
    "<? x ?>",
    "<?",
    "<!A>",
    "<!A",
    "<![CDATA[]]>",
  ];
  const ENDS = ["", "-->", "?>", ">", "]]>", "</script>", "</pre >", "</style>"];
  const PREFIXES = ["", "p\n", "> p\n"];
  const quoted = (box: string, text: string) =>
    text
      .split("\n")
      .map((l, k) => (k === 0 || box !== "- " ? box : "  ") + l)
      .join("\n");

  /**
   * Documents made of each grammar's boundary values, every value of a dimension with every other of the next — by
   * grammar (each part a few seconds: under T6's 20 s in CI too).
   */
  const documents = (): Record<string, string[]> => {
    const groups: Record<string, string[]> = {};
    let out: string[] = [];
    // Reference definitions: label × destination × title, the space before the destination, the use and the container
    // turned with them; then destination × space × container × use, the label and the title turned.
    groups["reference definitions: label × destination × title"] = out;
    let t = 0;
    for (const label of LABELS)
      for (const dest of DESTS)
        for (const title of TITLES) {
          const sp = SPACES[t % SPACES.length]!;
          const use = USES(label)[t % 6]!;
          const [box, call] = BOXES[t % BOXES.length]!;
          out.push(`${call}${use}\n\n${quoted(box, `[${label}]:${sp}${dest}${title}`)}`);
          t++;
        }
    groups["reference definitions: destination × space × container × use"] = out = [];
    for (const dest of DESTS)
      for (const sp of SPACES)
        for (const [box, call] of BOXES)
          for (let u = 0; u < 6; u++) {
            const label = LABELS[t % LABELS.length]!;
            const title = TITLES[t % TITLES.length]!;
            out.push(`${call}${USES(label)[u]}\n\n${quoted(box, `[${label}]:${sp}${dest}${title}`)}`);
            t++;
          }
    // Footnotes: label × call × container × the reference a picture may use.
    groups["footnotes: label × call × container × a picture's reference"] = out = [];
    const REFS = ["", "[r]: x", ...KINDS.map((k) => `[r]: x${k}y`)];
    for (const label of FN_LABELS)
      for (const call of CALLS(label))
        for (const box of ["", "> ", "- "])
          for (const ref of REFS) out.push(`${call}\n\n${ref}\n\n${quoted(box, NOTE(label))}`);
    // Fences: opening × what follows it × container × closing.
    groups["fences, HTML blocks, inline HTML and addresses"] = out = [];
    for (const fence of FENCES)
      for (const after of AFTER)
        for (const box of ["", "> ", "- "])
          for (const close of CLOSES) out.push(R + quoted(box, `${fence}${after}\n[a][r]\n${close}`));
    // HTML blocks: tag × attributes × form, alone, interrupting a paragraph, lazy in a quote.
    for (const tag of TAGS)
      for (const attrs of ATTRS)
        for (const form of FORMS(tag, attrs))
          for (const prefix of PREFIXES) out.push(`${R}${prefix}${form}\n[x][r]`);
    for (const opener of OPENERS)
      for (const end of ENDS)
        for (const prefix of PREFIXES) out.push(`${R}${prefix}${opener}${end}\n[x][r]\n\n[y][r]`);
    // Inline: autolinks, inline HTML's values, bare addresses — after and around each kind of character.
    for (const k of KINDS)
      out.push(
        `<${G}/a${k}b>`,
        `<http://x.com${k}${G}>`,
        R + `x <a b=c${k}d e="[y][r]">`,
        R + `x <a b=c${k}d>[y][r]`,
        R + `a${k}www.google.com/maps [y][r]`,
        // Round 12 (the review's U15 row): a path the URL parser shortens, so the text and a link differ.
        `a${k}www.google.com/other/../maps`,
        `https://${k}www.google.com/maps`,
        `[y](${G}/a${k}b) [z](<${G}/a${k}b>)`,
      );
    return groups;
  };
  const groups = documents();

  it("the boundary documents: over 15,000 different ones", () => {
    // (The two turns of the definitions meet now and then: a few hundred are made twice.)
    expect(new Set(Object.values(groups).flat()).size).toBeGreaterThan(15_000);
  });

  it.each(Object.keys(groups))(
    "documents of each grammar's boundary values (%s): the same count as the renderer's page of each",
    { timeout: 60_000 },
    (group) => {
      const differ: { content: string; check: number; page: number }[] = [];
      for (const content of groups[group]!) {
        const r = md(content);
        if (r.check !== r.page) differ.push({ content, ...r });
      }
      expect(differ.length, JSON.stringify(differ.slice(0, 8))).toBe(0);
    },
  );

  // The growth generator's own families (`fixtures/markdown-growth.ts`): each mark is the construct it is named for —
  // checked on small texts with the renderer.
  it("the growth generator writes each block mark where the renderer makes its construct", () => {
    const families = markdownGrowthFamilies();
    const missing: string[] = [];
    for (const mark of BLOCK_MARKS)
      for (const shape of SIGNED_SHAPES) {
        const name = `${shape} ${JSON.stringify(mark)}`;
        // A definition's long spaces then another mark: a definition that fails after its spaces, as meant.
        if (name === `long spaces ${JSON.stringify("[a]: ")}`) continue;
        if (!BLOCK_SIGNS[mark]!(markdownHtml(families[name]!(512)))) missing.push(name);
      }
    for (const ctx of CONTEXTS)
      for (const mark of INLINE_MARKS)
        for (const shape of ["in a container, one per line", "in a container, long spaces"]) {
          const name = `${shape} ${JSON.stringify(ctx.line + mark)}`;
          if (!ctx.sign(markdownHtml(families[name]!(512)))) missing.push(name);
        }
    expect(missing).toEqual([]);
  });

  // Round 14: 38 of its 1,155 inputs were another's text again — each measured once, the named ones by their name.
  it("the growth generator and the named inputs: no text twice", () => {
    const named = [REVIEW_ROUND_10, SWEEP_ROUND_11, REVIEW_ROUND_11, SWEEP_ROUND_12, SWEEP_ROUND_13];
    const all = [...named, markdownGrowthFamilies()].flatMap((f) => Object.values(f));
    expect(all.length).toBe(1_117);
    expect(new Set(all.map((make) => make(32 * 1024))).size).toBe(1_117);
  });
});

/**
 * #362 review round 12: the reader reads in micromark's stages and order (`markdown-links.ts`): the text preprocessed
 * first (the first byte order mark gone, U+0000 as U+FFFD), a content's lines as micromark has them (a continuation line
 * keeps its spaces: a label counts them, a definition and a full reference alike), a table's head from after its indent,
 * and one judgment of what interrupts a paragraph and under which `interrupt` a container starts (after indented code
 * too; an HTML block of kind 7 on a lazy line). The review's eight rows, then what joined grammars found besides
 * (`public-links-location-combos.test.ts` holds the documents themselves).
 */
describe("round 12 (#362): micromark's stages — preprocessing, a content's lines, interruptions", () => {
  const md = (content: string) => ({
    check: checkVersion({ version: 1, title: "t", kind: "markdown", content }).mapLinks ?? 0,
    page: countMapLinks(markdownHtml(content), "html"),
  });
  const ch = (c: number) => String.fromCharCode(c);
  /** A label's 998 characters (with a line ending and one more, 999 besides its line endings: the longest). */
  const A = "a".repeat(998);

  it.each([
    ["U+0000 in an unused definition's destination", `[r]: ${G}/a${ch(0)}b`, 0],
    ["a byte order mark before the first definition", `${ch(0xfeff)}[r]: ${G}`, 0],
    ["a label over two lines: the second line's space counts", `[${A}\n b]: ${G}`, 1],
    ["an indented table head is no first cell", ` | h |\n| - |\nx|${G}`, 0],
    ["an HTML block of kind 7 on a lazy line after a footnote", `[^n]: a\n<x>\n${G}`, 1],
    ["`2.` right after indented code is no list item", `    a\n2. [r]: ${G}`, 1],
    [
      "an indented head, a delimiter row of another size, then U+3000",
      ` | h |\n-|-\n${ch(0x3000)}|x|${G}`,
      1,
    ],
    ["a full reference's label counts no line ending", `[x][${A}\nb](z)\n\n[${A}\nb]: ${G}`, 1],
  ])("the review's row: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    [
      "a footnote right inside a footnote goes on with their one indent",
      `[^n]: [^n]: ${G}\n    2. ${G}\n\n[^n]`,
      2,
    ],
    [
      "an HTML block of kind 7 on a lazy line is its containers' (an uncalled footnote's)",
      `[^n]: a\n<x>\n    ${G}`,
      0,
    ],
    ["…and the lazy line after it ends it", `- [r]: ${G}\n<x>\n[x][r]`, 1],
    [
      "…but on the text's last line it comes after its containers",
      `> [^n]: 2. ${G}\n      [r]: ${G}\n<a href="${G}">`,
      1,
    ],
    ["indented code begun on a lazy line ends with it", `>\n    ${G}\n    ${G}/x\n2. [r]: ${G}\n\n[x][r]`, 3],
    ["indented code and a blank line, then `2.`", `    a\n\n2. [r]: ${G}`, 1],
    ["`01.` interrupts no paragraph", `a\n01. [r]: ${G}`, 1],
    [
      "a footnote's unclosed fence takes the line ending the next block loses",
      `[^n]: ~~~\n-     ${G}\n      y`,
      0,
    ],
    ["a definition after another, its line indented five", `[r]: ${G}\n     [s]: ${G}\n\n[x][s]`, 1],
    ["a continuation line's indented table head is no first cell", `a\n | h |\n| - |\nx|${G}`, 0],
    ["U+00A0 before a definition's first line: no definition", `${ch(0xa0)}[r]: ${G}`, 1],
    // Where a footnote's end leaves its line ending to drop (micromark's `slurpOneLineEnding`) and what takes it.
    [
      "…after definitions alone, line endings slurped there pass it on",
      `[^n]: [r]: x\n-     ${G}\n      y`,
      0,
    ],
    ["…a block quote going on around the footnote keeps it", `> [^n]: a\n> -     ${G}\n>       y`, 0],
    ["…the line ending after a closed quote takes it", `[^n]: ~~~\n>\n-     ${G}\n      y`, 1],
    ["…an empty item's blank line ending does not", `[^n]: ~~~\n-\n-     ${G}\n      y`, 0],
    ["…nor a heading's while slurped", `[^n]: [r]: x\n# h\n${G}\ny`, 1],
    ["…an item in a quote, closed by the next item", `[^n]: ~~~\n > -\n-     ${G}\n      1. ${G}`, 2],
    [
      "…a tight item's line ending before the next item passes it on",
      `[^n]: ~~~\n- x\n-     ${G}\n      z`,
      0,
    ],
    [
      "…inline HTML loses it with the spaces after it",
      `[^n]: [^m]: <![CDATA[\n-   <a b="\n   ${G}">\n\twww.google.com/maps\n- > *a`,
      2,
    ],
  ])("found besides: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });
});

/**
 * #362 review round 13: what the reader had rewritten before it read it — a tab made spaces for good, every space after
 * an inline tag's line ending dropped, a list's looseness asked before the list ended — and what it judged in two places
 * (what starts on a line, for a lazy line and for the others). The text is kept as written now, beside its columns; a
 * GFM task's check is no reference; one judgment says what starts on a line (`flowAt`).
 */
describe("round 13 (#362): the text as written, a task's check, one judgment of a line", () => {
  const md = (content: string) => ({
    check: checkVersion({ version: 1, title: "t", kind: "markdown", content }).mapLinks ?? 0,
    page: countMapLinks(markdownHtml(content), "html"),
  });
  /** An address without its protocol, its path apart: what is written between them decides whether it is one. */
  const H = "//www.google.com";
  const X = `\n\n[x]: ${G}`;

  it.each([
    ["a tab in a text is a tab", `${H}\t/maps`, 1],
    [
      "inline HTML's next line loses three spaces, not the fourth",
      `<a href="https://www.google.com\n    /maps">`,
      0,
    ],
    ["a task's check is no reference", `- [x] a${X}`, 0],
    [
      "a table's head that is a tag alone: the paragraph ends and the tag starts an HTML block",
      `a\n<x>\n|-|\nx|${G}`,
      1,
    ],
    ["the line ending an uncalled footnote drops, in inline HTML", `[^n]: ~~~\n> <a b="\n    ${G}">`, 0],
    ["…in a list that a later line makes loose", `[^n]: ~~~\n- a\n\n      ${G}\n      y`, 1],
  ])("the review's row: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    ["inline HTML's next line, three spaces", `<a href="https://www.google.com\n   /maps">`, 1],
    ["…three after a dropped line ending", `[^n]: ~~~\n> <a b="\n   ${G}">`, 1],
    [
      "…three between an address's parts after a dropped line ending",
      `[^n]: ~~~\n> <a b="${H}\n   /maps">`,
      1,
    ],
    ["…four", `[^n]: ~~~\n> <a b="${H}\n    /maps">`, 0],
    ["…a tab (four columns, the fourth a space)", `<a b="${H}\n\t/maps">`, 0],
    ["…one space and a tab (the rest of its columns)", `- <a b="${H}\n \t /maps">`, 1],
    [
      "…in a quote in a footnote, after an unclosed HTML block",
      `[^n]: > <style>\n > <a b="\n      ${G}">\n> >     ${G}\n\n[r]: ${G}`,
      1,
    ],
    [
      "a heading while line endings are slurped passes the dropped one on",
      `[^n]: [r]: x\n# h\n${H}/maps\ny`,
      0,
    ],
    ["…to a code span after it", `[^n]: [r]: x\n# h\n\`${H}\n/maps\``, 1],
    ["a code span's padding takes no dropped line ending", `[^n]: ~~~\n> \`\n> a \` \`${H}\n> /maps\``, 1],
    ["a space written as a reference stays before a line ending", `[^n]: ~~~\n> ${H}&#32;\n> /maps`, 0],
  ])("line endings and the spaces beside them: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    ["in a heading", `# ${H}\t/maps`, 1],
    ["in a setext heading", `${H}\t/maps\n===`, 1],
    ["in a table's cell", `| ${H}\t/maps |\n|-|`, 1],
    ["in a code span", `\`${H}\t/maps\``, 1],
    ["in math", `$${H}\t/maps$`, 1],
    ["in a math block", `$$\n${H}\t/maps\n$$`, 1],
    ["in a comment", `<!-- ${H}\t/maps -->`, 1],
    ["in an HTML block", `<div>\n${H}\t/maps`, 1],
    ["in a picture's description", `![${H}\t/maps](x)`, 1],
    ["in a fence whose line endings are slurped", `[r]: x\n~~~\n${H}\n\t/maps`, 1],
    ["in a label (its white space is one)", `[a\tb]\n\n[a b]: ${G}`, 1],
    ["in a destination (percent-encoded)", `[a](<https://www.google.com/\tmaps>)`, 0],
    ["before a line ending: no hard break", `${H}  \t\n/maps`, 1],
    ["after an item's mark: what is left of it are spaces", `-\t\t${H}\t/maps`, 1],
    ["after a quote's mark, twice", `[r]: x\n>\t\t${H}\n>\t\t/maps`, 0],
  ])("a tab %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    ["a tab after it", `- [x]\ta${X}`, 0],
    ["a line ending after it", `- [x]\n  a${X}`, 0],
    ["`X`, in an ordered item in another", `- 1. [X] a${X}`, 0],
    ["the item begun empty", `-\n  [x] a${X}`, 0],
    ["after a definition", `- [r]: x\n  [x] a${X}`, 0],
    ["a table after it", `- [x] a\n  h | i\n  -|-${X}`, 0],
    ["two items, the list loose", `- [x] a\n\n- [x] b${X}`, 0],
    ["what follows it is read as ever", `- [ ] [x]${X}`, 1],
    ["none: nothing after it", `- [x]${X}`, 1],
    ["none: only spaces after it", `[x]: ${G}\n\n- [x]  `, 1],
    ["none: a letter right after it", `- [x]a${X}`, 1],
    ["none: no item", `[x] a${X}`, 1],
    ["none: a quote in the item", `- > [x] a${X}`, 1],
    ["none: a footnote in the item", `- [^n]: [x] a${X}\n\n[^n]`, 1],
    ["none: a space after an empty item's mark", `- \n  [x] a${X}`, 1],
    ["none: the line after an empty item indented once more", `-\n   [x] a${X}`, 1],
    ["none: the item's second paragraph", `- a\n\n  [x] a${X}`, 1],
    ["none: a heading", `- # [x] a${X}`, 1],
    ["none: a setext heading", `- [x] a\n  ===${X}`, 1],
    ["none: a table's cell", `- [x] a | b\n  -|-${X}`, 1],
  ])("a task's check (GFM): %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    ["after a definition", `[r]: x\n<x>\n|-|\nx|${G}`, 1],
    ["in a list item", `- a\n  <x>\n  |-|\n  x|${G}`, 1],
    ["its head indented four: the paragraph goes on", `a\n    <x>\n|-|\nx|${G}`, 1],
    ["a head that is no tag: a table", `a\n<x\n|-|\nx|${G}`, 0],
    ["the delimiter row lazy: no table", `> a\n> <x>\n|-|\nx|${G}`, 1],
    ["the head lazy", `> a\n<x>\n> |-|\n> x|${G}`, 1],
  ])("a table that interrupts a paragraph at a tag alone: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    ["in indented code", `[r]: x\n\n    ${H}\n      \n    /maps`, 0],
    ["in an item's fence: the item's indent is not its own", `- [r]: x\n  ~~~\n  ${H}\n  \n  /maps`, 1],
    ["…two more are", `- [r]: x\n  ~~~\n  ${H}\n    \n  /maps`, 0],
  ])("a blank line's spaces where line endings are slurped, %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  /** An `a` inside an `a` ends the outer one (HTML's parser): what follows is no link's text, one text with the rest. */
  it.each([
    ["a picture: its own address after it is an address again", `[![b](y)${G}](${G})`, 2],
    ["a footnote's call", `[[^n]${G}](${G})\n\n[^n]: x`, 2],
    ["an address in angle brackets", `[<http://a> ${G}](${G})`, 2],
    ["no link inside: the link's own address, one", `[**${G}**](${G})`, 1],
    ["a picture with no address is no link", `[![b](javascript:x)${G}](${G})`, 1],
    ["what comes after the link is the same text", `[![b](y) ${H}](x)/maps`, 1],
    ["…strikethrough begun before the inner link has no end", `[~~a ![b](y) ${H}~~/maps](x)`, 1],
    ["…but ends one around the link", `~~[~~a ![b](y) ${H}~~/maps](x)~~`, 0],
    ["…emphasis goes on after it", `[*a ![b](y) ${H}*/maps](x)`, 0],
  ])("a link in a link's text: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    ["emphasis opens before a `~` (micromark's attention markers)", `${H}*~/maps***`, 0],
    ["…and closes after one", `***${H}~*/maps`, 0],
    ["…a `~` before other marks makes no emphasis of its own", `*${H}/maps~*b`, 1],
    ["math in a picture's description is not written", `![$${H}$/maps](x)`, 0],
    ["a hard break in a picture's description leaves its line ending", `![${H}  \n/maps](x)`, 1],
    ["…a backslash's too", `![${G}\\\n|](${G})`, 2],
    ["an empty item with a quote's mark alone is not empty any more", `-\n  >\n\n    s\n[x]:${H}/maps`, 1],
    ["indented code after an empty item that blank lines ended is one line", `-\n\n    ${H}\n    /maps`, 0],
    ["…and interrupts no list", `-\n\n    a\n2. [r]:${H}/maps`, 0],
    ["…a quote that a blank line ended: it goes on", `> -\n>\n\n    ${H}\n    /maps`, 1],
    ["a task's check on the line after an empty item, not in it", `-\n[x] a${X}`, 0],
    [
      "a footnote called in a cell past the table's head: the cell is not written, the footnote is",
      `a\n|-|\nb|[^n]\n\n[^n]: ${G}`,
      1,
    ],
    ["indented code's end leaves no line ending to drop", `[^n]: [r]: x\n***\n\ta\n${H}/maps\ny`, 1],
  ])("found by the wider comparison: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  it.each([
    [
      "a footnote ended by its item's sibling in a quote: the line ending stays",
      `> - [^n]: a\n> - ${H}\t/maps\n > | [x][r] |\n/maps\n\n[x]: ${G}`,
      1,
    ],
    [
      "a footnote in a footnote, a container after it: the next line ending is dropped",
      `[^n]: [^m]: x\n      - ${H}/maps\n    y\n\n[^n]`,
      0,
    ],
    ["…in an item: none is", `- [^m]: x\n    - ${H}/maps\n  y`, 1],
    ["a quote ended there: its line ending is written", `[^n]: [r]: x\n- > 1.\n- ${H}/maps\ny`, 1],
    ["…an empty item alone: none is", `[^n]: [r]: x\n-\n- ${H}/maps\ny`, 0],
    ["a blank line after an empty item, the list going on: none", `[^n]: [r]: x\n-\n\n- ${H}/maps\ny`, 0],
    ["…another list: written", `[^n]: [r]: x\n-\n\n+ ${H}/maps\ny`, 1],
  ])("the line ending where a container ends: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  /** A tight item's paragraph is no element, nor is an HTML block: what they show side by side is one text. */
  it.each([
    ["a paragraph after a comment", `- <!-- a -->${H}\n  /maps`, 1],
    ["…after a declaration", `- a\n  <!A>${H}\n  /maps`, 1],
    ["…after a script", `- <script></script>${H}\n  /maps`, 1],
    ["…after an element that ends on its last line", `- <pre>\n  </pre>${H}\n  /maps`, 1],
    ["a definition between them", `- <!A>${H}\n  [r]: x\n  /maps`, 1],
    ["a footnote between two paragraphs", `- ${H}\n  [^m]: # x\n  /maps`, 1],
    ["…two spaces before it: no hard break", `- ${H}  \n  [^m]: # x\n  /maps`, 1],
    ["…a tab before it", `- ${H}\t\n  [^m]: # x\n  /maps`, 1],
    ["…a space as a reference", `- ${H}&#32;\n  [^m]: # x\n  /maps`, 0],
    ["a footnote whose fence drops the line ending", `- <!A>${H}\n  [^m]: ~~~\n  /maps`, 1],
    ["after an inner list", `- a\n  - b\n  <!A>${H}\n  /maps`, 1],
    ["an inner list that is loose, the outer not", `- <!A>${H}\n  /maps\n  - a\n\n    b`, 1],
    ["a heading between them", `- <!A>${H}\n  # x\n  /maps`, 0],
    ["…a break, which writes no text", `- <!A>${H}\n  ***\n  /maps`, 0],
    ["…an empty quote", `- <!A>${H}\n  >\n  /maps`, 0],
    ["…an empty item", `- <!A>${H}\n  -\n  /maps`, 0],
    ["the list loose", `- <!A>${H}\n  /maps\n\n- a`, 0],
    ["…by the blank line that ends an HTML block (kind 6)", `- <div>\n\n  <!A>${H}\n  /maps`, 0],
    ["…(kind 7, begun on a lazy line)", `- a\n<x>\n\n  <!A>${H}\n  /maps`, 0],
    ["…in the item before", `- <div>\n\n- <!A>${H}\n  /maps`, 0],
    ["…a blank line inside an HTML block does not make it so", `- <!-- a\n\n  --><!A>${H}\n  /maps`, 1],
    ["no item", `<!A>${H}\n/maps`, 0],
  ])("one text in a tight list's item: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  /** Which list is loose: seen in whether a tight item's texts are one (above). */
  it.each([
    ["a paragraph between two lists: each its own", `- <!A>${H}\n  /maps\n\nc\n\n- d`, 1],
    ["…a definition", `- <!A>${H}\n  /maps\n\n[r]: x\n\n- d`, 1],
    ["…a quote", `- <!A>${H}\n  /maps\n\n> c\n\n- d`, 1],
    ["…a footnote", `- <!A>${H}\n  /maps\n\n[^n]: c\n\n- d`, 1],
    ["a list begun in the item after a blank line: loose", `- <!A>${H}\n  /maps\n\n  - d`, 0],
    ["…in a quote there", `- <!A>${H}\n  /maps\n\n  > - d`, 0],
    ["…with another mark", `- <!A>${H}\n  /maps\n  - b\n\n  + c`, 0],
    ["the inner list's next item: that list only", `- <!A>${H}\n  /maps\n  - b\n\n  - c`, 1],
    ["…which begins with a list", `- <!A>${H}\n  /maps\n  - b\n\n  - - c`, 1],
    ["a quote's blank line is no blank line of the item's", `- > a\n  >\n  b\n  <!-- ${H}/maps\n  y`, 0],
    ["…a quote of a heading", `- > # a\n  >\n  b\n  <!-- ${H}/maps\n  y`, 0],
    ["…nor one between two items", `- > a\n  >\n- b\n  <!-- ${H}/maps\n  y`, 0],
    ["…with one after the quote it is", `- > a\n  >\n\n  b\n  <!-- ${H}/maps\n  y`, 1],
    ["…or before it", `- > a\n\n  >\n  b\n  <!-- ${H}/maps\n  y`, 1],
    ["…a list in the quote is loose", `> - a\n>\n>   b\n>   <!-- ${H}/maps\n>   y`, 1],
    ["a blank line in indented code is the code's", `-     a\n\n      z\n- b\n  <!-- ${H}/maps\n  y`, 0],
    ["…after it, with four spaces, too", `-     a\n\n      \n- b\n  <!-- ${H}/maps\n  y`, 0],
    ["…with fewer it is not", `-     a\n     \n- b\n  <!-- ${H}/maps\n  y`, 1],
    ["a blank line in a footnote is the footnote's", `- [^n]: a\n\n      z\n- b\n  <!-- ${H}/maps\n  y`, 0],
    ["…after the footnote it is not", `- [^n]: a\n\n  z\n- b\n  <!-- ${H}/maps\n  y`, 1],
    [
      "a list ending after a quote's blank line takes it in",
      `> - - a\n>\n> - b\n>   <!-- ${H}/maps\n>   y`,
      0,
    ],
    ["…a footnote", `> - [^n]: a\n>\n> - b\n>   <!-- ${H}/maps\n>   y`, 0],
    ["…an empty item", `> - -\n>\n> - b\n>   <!-- ${H}/maps\n>   y`, 0],
    ["…a quote ends before it", `> - > a\n>\n> - b\n>   <!-- ${H}/maps\n>   y`, 1],
    ["…without a quote around no list does", `- - a\n\n- b\n  <!-- ${H}/maps\n  y`, 1],
    [
      "a list that ends before another container, a quote's mark there: its blank line stays",
      `> - b\n>   <!A>${H}/maps\n>   y\n>\n> 1. c`,
      1,
    ],
    ["…a quote there", `> - b\n>   <!A>${H}/maps\n>   y\n>\n> > c`, 1],
    ["…a footnote's indent there", `[^n]: - b\n      <!A>${H}/maps\n      y\n\n    1. c\n\n[^n]`, 1],
    ["…only the innermost list's", `> - b\n>   <!A>${H}/maps\n>   y\n>   - c\n>\n> 1. d`, 0],
    ["…before a paragraph it does not", `> - b\n>   <!A>${H}/maps\n>   y\n>\n> c`, 0],
    ["…with no quote around it does not", `- b\n  <!A>${H}/maps\n  y\n\n1. c`, 0],
    ["two of a quote's blank lines: the first stays", `> - b\n>   <!A>${H}/maps\n>   y\n>\n>\n> c`, 1],
    ["…at the text's end", `> - b\n>   <!A>${H}/maps\n>   y\n>\n>`, 1],
    ["…before a line out of the quote", `> - b\n>   <!A>${H}/maps\n>   y\n>\n>\n1. c`, 1],
    ["…after indented code", `> - b\n>   <!A>${H}/maps\n>   y\n>   # h\n>       x\n>\n>\n> c`, 1],
    ["…at the text's end after it", `> - b\n>   <!A>${H}/maps\n>   y\n>   # h\n>       x\n>\n>`, 1],
    ["…in indented code going on", `> - b\n>   <!A>${H}/maps\n>   y\n>   # h\n>       x\n>\n>\n>       z`, 0],
    [
      "an empty item before another list, in a quote: no line ending written",
      `[^n]: [r]: x\n    ***\n> -\n>\n> 1. ${H}/maps\ny`,
      0,
    ],
    ["…before a paragraph one is", `[^n]: [r]: x\n    ***\n> -\n>\n> ${H}/maps\ny`, 1],
    [
      "a loose list's paragraph before another list takes the drop",
      `[^n]: [r]: x\n    ***\n> - a\n>\n> 1. ${H}/maps\ny`,
      1,
    ],
  ])("a loose list: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  /** Right after a table a lazy line is tried as its next row only (micromark's GFM table), so it heads no new one. */
  it.each([
    ["a quote's table", `> h\n> |-|\n${H}/maps|a\n|-|-|`, 0],
    ["…an item's", `- h\n  |-|\n${H}/maps|a\n|-|-|`, 0],
    ["…a footnote's", `[^n]: h\n    |-|\n${H}/maps|a\n|-|-|\n\n[^n]`, 0],
    ["the paragraph's second line does", `> h\n> |-|\nz\n${H}/maps|a\n|-|-|`, 1],
    ["after a blank line in the quote it does", `> h\n> |-|\n>\n${H}/maps|a\n|-|-|`, 1],
    ["in a new item it does", `> h\n> |-|\n- ${H}/maps|a\n  |-|-|`, 1],
  ])("a lazy line right after a table: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });

  /** Emphasis: the rule of three looks at the marks left, not at the runs as written (micromark). */
  it.each([
    ["the closer's marks left", `a**b **c***`],
    ["the opener's: looked at again with fewer marks", `a__*****_*_~__**~~***~a`],
    ["both, an opener used three times", `a*.*******~**.a****a__a`],
  ])("the rule of three: %s", (_, content) => {
    const written = markdownHtml(content).replace(/<[^>]*>/g, "");
    let text = "";
    readMarkdown(content, { link: () => {}, html: () => {}, text: (t) => (text += t) });
    expect(text.trim()).toBe(written.trim());
  });
});

/**
 * #362 review round 14: a blank line that goes on in fewer quotes than the list is in ends that list before its own marks
 * (micromark's `document.js` closes the containers a lazy line leaves after the line before), so the blank line above is
 * outside the list — but the text's last line, with nothing after its marks, is read after them, and it is inside.
 */
describe("round 14 (#362): blank lines in fewer quotes, a definition's spaces before a task's look-alike", () => {
  const md = (content: string) => ({
    check: checkVersion({ version: 1, title: "t", kind: "markdown", content }).mapLinks ?? 0,
    page: countMapLinks(markdownHtml(content), "html"),
  });
  /** An item's HTML over two lines, `next` before the second: a link only when the list is loose, or only when tight. */
  const looseOnly = (mark: string, next: string) => `${mark}a\n${next}<div> ${G}\n${next}y\n`;
  const tightOnly = (mark: string, next: string) =>
    `${mark}a\n${next}<div> https://www.google.com/\n${next}maps\n`;

  it.each([
    ["one quote fewer on the next line (the review's)", "> > - ", "> > \n>\n본문", "tight"],
    ["…the text ending with that line's ending", "> > - ", "> >\n>\n", "tight"],
    ["…the text ending with a space left after its mark", "> > - ", "> >\n>  ", "tight"],
    ["…two quotes fewer", "> > > - ", "> > >\n>\nc", "tight"],
    ["…from three to two", "> > > - ", "> > >\n> >\nc", "tight"],
    ["…a quote in an item", "> - > - ", ">   >\n>\nc", "tight"],
    ["…more quotes again after it", "> > - ", "> >\n>\n> >\nc", "tight"],
    ["…indented code before it", "> > - ", "> >   # h\n> >       x\n> >\n>\nc", "tight"],
    ["the same quotes on both lines", "> > - ", "> >\n> >\nc", "loose"],
    ["…on two of three lines", "> > - ", "> >\n> >\n>\nc", "loose"],
    ["…in one quote", "> - ", ">\n>\nc", "loose"],
    ["the text ending right after the mark of the quote left", "> > - ", "> >\n>", "loose"],
    ["…after its one space", "> > - ", "> >\n> ", "loose"],
    ["an empty item before it, the list's last", "> > - ", "> > -\n> >\n>\nc", "tight"],
    ["…the same quotes on both lines", "> > - ", "> > -\n> >\n> >\nc", "loose"],
    ["…the text ending right after the mark of the quote left", "> > - ", "> > -\n> >\n>", "loose"],
    ["one blank line in the quotes, then text in fewer", "> > - ", "> >\n> c", "tight"],
    ["…then a list in fewer", "> > - ", "> >\n> 1. c", "loose"],
    ["a line of no quote after it", "> > - ", "> >\n\nc", "tight"],
  ])("a list in quotes: %s", (_, mark, after, list) => {
    const next = mark.replaceAll("-", " ");
    const loose = list === "loose" ? 1 : 0;
    const written = [looseOnly(mark, next) + after, tightOnly(mark, next) + after].map(md);
    expect(written).toEqual([
      { check: loose, page: loose },
      { check: 1 - loose, page: 1 - loose },
    ]);
  });

  /** A definition takes the spaces of the line after it: what is there is a reference, not the item's own check. */
  it.each([
    ["one more space than the item's", `- [r]: x\n   [x] a\n\n[x]: ${G}`, 0],
    ["two more", `- [r]: x\n    [x] a\n\n[x]: ${G}`, 0],
    ["after two definitions", `- [r]: x\n  [s]: x\n   [x] a\n\n[x]: ${G}`, 0],
  ])("a task's check after a definition: %s", (_, content, n) => {
    expect(md(content)).toEqual({ check: n, page: n });
  });
});

describe("a text version and a title: an address in its text", () => {
  it("a string in code: the address ends at its quote", () => {
    expect(countMapLinks(`{"url":"${G}"}`)).toBe(1);
    expect(countMapLinks(`const u = '${G}';`)).toBe(1);
    expect(countMapLinks(`{"url":"${G})x"}`)).toBe(0);
  });
});

/**
 * #362 round 5: time in proportion to the version's size — the growth, not only one size (the reviewer's input: one
 * reference with a long destination used again and again took 25·52·151·508·1,908 ms at 32·64·128·256·512 KiB).
 * Each family from 32 KiB to 256 KiB (8×), the exponent over four sizes when that ratio is high (`expectLinear`).
 */
describe("in time linear in the version's size: the growth (#362 round 5)", () => {
  const KB = 1024;
  const fill = (unit: string, size: number) => unit.repeat(Math.max(1, Math.floor(size / unit.length)));
  const families: Record<string, (size: number) => string> = {
    sharedReference: (size) => `[r]: ${G}/${"a".repeat(size / 2)}\n\n${fill("[x][r] ", size / 2)}`,
    sharedReferenceAngle: (size) => `[r]: <${G}/${"a".repeat(size / 2)}>\n\n${fill("[r] ", size / 2)}`,
    footnoteCalls: (size) => `${fill("[^1] ", size / 2)}\n\n[^1]: [지도](${G})`,
    footnoteDefinitions: (size) => fill(`[^a]: x\n    [지도](${G})\n`, size),
    literalRuns: (size) => fill(`${G}[a](b)`, size),
    unclosedLabels: (size) => fill(`[a ${G} `, size),
    angleDestinations: (size) => fill(`[x](< ${G}>)`, size),
    oneColumnTables: (size) => fill(`|위치|\n:---:\n|${G}|\n\n`, size),
    brackets: (size) => fill("[", size),
    parens: (size) => fill("[a](b", size),
    numericReferences: (size) => fill(`<a href="&#${"0".repeat(64)}104;ttps://www.google.com/maps">`, size),
    foreign: (size) => fill(`<svg><title/><a href="${G}"></a></svg>`, size),
    unclosedForeign: (size) => fill("<svg><math><title>", size),
    cdata: (size) => fill(`<svg><![CDATA[${G}`, size),
    comments: (size) => fill("<!--", size),
    scripts: (size) => fill("<script><!--<script>", size),
    entities: (size) => `<!DOCTYPE svg [<!ENTITY m "${G}">]><svg>${fill('<a href="&m;"/>', size)}</svg>`,
    // #362 design v3–v5 rows 28–30, 37–39, 42–43 (U4): a long-attribute formatting element adopted and reconstructed,
    // many attributes with a long common prefix, runs of hyphens and quotes in math, macros with many placeholders
    // and with `##`, entity white space in attributes, one long default address on many elements.
    longAttrAdoption: (size) => {
      const k = Math.floor((size - 4200) / 9);
      return `<b title="${"x".repeat(4096)}">${"<div>".repeat(k)}${"</b>".repeat(k)}`;
    },
    longAttrReconstruction: (size) => fill(`<p><b title="${"x".repeat(2048)}"><a href="${G}">x</p>`, size),
    prefixAttrAdoption: (size) => {
      const k = Math.floor(size / 20);
      const names = Array.from({ length: 64 }, (_, i) => `data-${"p".repeat(64)}${i}="v"`).join(" ");
      return `<b ${names}>${"<div>".repeat(k)}${"</b>".repeat(k)}`;
    },
    textHyphens: (size) => `$\\text{${"-".repeat(size)}}$`,
    textQuotes: (size) => `$\\text{${"'".repeat(size)}}$`,
    macroHyphens: (size) => `$\\def\\h{--}\\text{${"\\h".repeat(size / 2)}}$`,
    placeholderMacro: (size) =>
      `$\\def\\f#1#2#3#4#5#6#7#8#9{#1#2#3#4#5#6#7#8#9}${fill(`\\f{${"a".repeat(64)}}{b}{c}{d}{e}{f}{g}{h}{i}`, size)}$`,
    hashHash: (size) => `$\\def\\f#1{${"##".repeat(size / 2)}}\\f{x}$`,
    entitySpaces: (size) =>
      `<!DOCTYPE svg [<!ENTITY t "&#9;">]><svg>${fill(`<a href="&t;${G}"/>`, size)}</svg>`,
    // #362 U6–U7 (part 1's quadratic rows, and the meter's): nested elements and their text, nested brackets (U7),
    // repeated reconstruction,
    // formatting elements with distinct attributes reconstructed after each paragraph (the browser's own work grows
    // with the square: the meter stops it), many attributes with long names adopted.
    nestedElements: (size) => fill("<span>x", size),
    nestedBracketsText: (size) => "[".repeat(size / 2) + G + "]".repeat(size / 2),
    reconstructions: (size) => fill("<b><i><u><s>x<p>", size),
    distinctFormatting: (size) =>
      `<p>${Array.from({ length: Math.floor(size / 20) }, (_, i) => `<b id=${i}>`).join("")}</p>${fill("<p>x</p>", size / 2)}`,
    longNamesAdoption: (size) => {
      const names = Array.from({ length: 64 }, (_, i) => `d${"p".repeat(4090)}${i}="v"`).join(" ");
      const k = Math.max(1, Math.floor((size - names.length) / 9));
      return `<b ${names}>${"<div>".repeat(k)}${"</b>".repeat(k)}`;
    },
    // #362 review round 7: labels past 999 characters looked up as the renderer looks them up (a shortcut, a collapsed
    // reference), and brackets nested around long white space — no label folded again for each bracket around it.
    longShortcutLabels: (size) => `[a b]: ${G}\n\n${fill(`[a${" ".repeat(1_200)}b] `, size)}`,
    longCollapsedLabels: (size) => `[a b]: ${G}\n\n${fill(`[a${"\t".repeat(1_200)}c][] `, size)}`,
    nestedSpacedBrackets: (size) =>
      `[a b]: ${G}\n\n${fill(`[${" ".repeat(31)}`, size / 2)}${"]".repeat(size / 64)}`,
    // #362 review round 8: links among many open brackets — no bracket visited again for each link after it.
    openBracketsThenLinks: (size) =>
      `${"[".repeat(size / 4)}${"[x](v)".repeat(size / 32)}${"a ".repeat((size - size / 4 - (6 * size) / 32) / 2)}`,
    openBracketsBetweenLinks: (size) => fill("[[[[x](v)", size),
    // #362 review round 9: a paragraph with a lone CR and many short inline maths — each math's line ends looked for
    // in its own span only.
    crMaths: (size) => `한\r${"$x$ ".repeat((size - 4) / 4)}`,
    crMathsWithEnds: (size) => `한\r${fill("$x$ \r", size)}`,
    defaultHrefShared: (size) =>
      `<!DOCTYPE svg [<!ATTLIST a href CDATA "${G}/${"x".repeat(size / 2)}">]><svg>${fill("<a/>", size / 2)}</svg>`,
  };
  // #362 U5: an SVG's own — nested elements and their text, entities used again and again in a text and in an
  // attribute (the meter), parameter entities in a value, many namespace defaults on many elements.
  const own: Partial<Record<"markdown" | "html" | "svg" | "text", typeof families>> = {
    // #362 review round 10: the review's six inputs (nested list marks, blank lines and a deep indent after them, a
    // heading's long spaces, short lines, long spaces before a line end) — `fixtures/markdown-growth.ts`.
    // The round 11 sweep: a bare address's domain tried from each `_` of a long one.
    // Round 11's review: a definition with no destination before long spaces, long fences before U+2028.
    // Round 12: what this round reads anew — footnote chains, labels over continuation lines, lazy HTML, U+0000.
    markdown: {
      ...REVIEW_ROUND_10,
      ...SWEEP_ROUND_11,
      ...REVIEW_ROUND_11,
      ...SWEEP_ROUND_12,
      ...SWEEP_ROUND_13,
    },
    svg: {
      nestedElements: (size) => `<svg xmlns="http://www.w3.org/2000/svg">${fill("<g>x", size)}`,
      entityText: (size) =>
        `<!DOCTYPE svg [<!ENTITY f "${G}/${"x".repeat(size / 2)}">]><svg xmlns="http://www.w3.org/2000/svg">${fill("<text>&f;</text>", size / 2)}</svg>`,
      entityAttribute: (size) =>
        `<!DOCTYPE svg [<!ENTITY f "${G}/${"x".repeat(size / 2)}">]><svg xmlns="http://www.w3.org/2000/svg">${fill('<a href="&f;"/>', size / 2)}</svg>`,
      parameterValues: (size) =>
        `<!DOCTYPE svg [<!ENTITY % p "${"x".repeat(size / 2)}"><!ENTITY f "${fill("%p;", size / 2)}">]><svg xmlns="http://www.w3.org/2000/svg"><text>&f;</text></svg>`,
      // #362 round 11 (a sweep of every loop of the readers): defaults with long names applied to many elements — each
      // name's prefix and namespace prefix taken once, not again for every element.
      longDefaultNames: (size) =>
        `<!DOCTYPE svg [<!ATTLIST g xmlns:${"p".repeat(16_000)} CDATA 'u' ${"p".repeat(16_000)}:y CDATA 'v'>]><svg xmlns="http://www.w3.org/2000/svg">${fill("<g/>", size - 32_200)}</svg>`,
      namespaceDefaults: (size) =>
        `<!DOCTYPE svg [<!ATTLIST a ${Array.from({ length: size / 64 }, (_, i) => `xmlns:p${i} CDATA 'u' p${i}:y CDATA 'v'`).join(" ")}>]><svg xmlns="http://www.w3.org/2000/svg">${fill("<a/>", size / 2)}</svg>`,
    },
  };
  // Markdown's takes about 20 s in CI (T6); the other kinds' a few.
  const growth = {
    markdown: { tags: ["slow"], timeout: 60_000 },
    html: { timeout: 60_000 },
    svg: { timeout: 60_000 },
    text: { timeout: 60_000 },
  };
  for (const kind of ["markdown", "html", "svg", "text"] as const)
    it(`${kind}: every family grows in proportion to the size`, growth[kind], () => {
      for (const [name, make] of Object.entries({ ...families, ...own[kind] }))
        expectLinear(
          make,
          (content) =>
            checkVersion({ version: 1, title: "t", ...(kind === "text" ? {} : { kind }), content }),
          32 * KB,
          256 * KB,
          `${kind} ${name}`,
          1500,
        );
    });

  // #362 review round 8: its input at the largest version (512 KiB) — 4,035 ms before. Round 10: the review's six
  // (1,707·1,668·715·7,074·9,812·3,157 ms before). Round 11: the review's three (1,910·1,733·1,728 ms before).
  it(
    "markdown: links among open brackets and the review's round 10 inputs at 512 KiB within 1,500 ms",
    { tags: ["slow"], timeout: 60_000 },
    () => {
      const large: Record<string, (size: number) => string> = {
        ...families,
        ...REVIEW_ROUND_10,
        ...SWEEP_ROUND_11,
        ...REVIEW_ROUND_11,
        ...SWEEP_ROUND_12,
        ...SWEEP_ROUND_13,
      };
      for (const name of [
        "openBracketsThenLinks",
        "openBracketsBetweenLinks",
        "crMaths",
        "crMathsWithEnds",
        ...Object.keys(REVIEW_ROUND_10),
        ...Object.keys(SWEEP_ROUND_11),
        ...Object.keys(REVIEW_ROUND_11),
        ...Object.keys(SWEEP_ROUND_12),
        ...Object.keys(SWEEP_ROUND_13),
      ]) {
        const content = large[name]!(512 * KB);
        expect(Buffer.byteLength(content), name).toBeGreaterThan(512 * KB * 0.9);
        let best = Infinity;
        for (let k = 0; k < 3 && best >= 1500; k++) {
          const t = performance.now();
          checkVersion({ version: 1, title: "t", kind: "markdown", content });
          best = Math.min(best, performance.now() - t);
        }
        expect(best, name).toBeLessThan(1500);
      }
    },
  );

  // #362 review round 10: every mark of a block and of an inline construct, repeated, nested, spaced and broken in
  // every way the generator knows (`fixtures/markdown-growth.ts`) — not only the inputs a review found. Over 20 s in all
  // (T6): CI's tagged shard. Round 12: half of them here, the other half in `public-links-location-growth.test.ts` (T5).
  it(
    "markdown: every generated family (block and inline marks, repeated, nested, spaced, broken) grows in proportion to the size — first half",
    { tags: ["slow"], timeout: 900_000 },
    () => {
      for (const [name, make] of markdownGrowthHalf(0))
        expectLinear(
          make,
          (content) => checkVersion({ version: 1, title: "t", kind: "markdown", content }),
          32 * KB,
          256 * KB,
          `markdown ${name}`,
          1500,
        );
    },
  );

  // #362 U5: an SVG's own families at the largest version (512 KiB, UTF-8 bytes) — each within its meter.
  it("svg: its own families at 512 KiB within 1,500 ms", { timeout: 20_000 }, () => {
    for (const [name, make] of Object.entries(own.svg!)) {
      const content = make(512 * KB);
      expect(Buffer.byteLength(content), name).toBeGreaterThan(512 * KB * 0.9);
      const t = performance.now();
      checkVersion({ version: 1, title: "t", kind: "svg", content });
      expect(performance.now() - t, name).toBeLessThan(1500);
    }
  });
});

describe("addresses: road names with a building number, lots with a hyphenated number or 번지", () => {
  it.each([
    ["서울특별시 중구 합성대로 110", 1],
    ["서울특별시 용산구 예시로 22", 1],
    ["예시로35길 10-2", 1],
    ["예시동 2-2", 1],
    ["합성동 123번지", 1],
    ["도로명 예시로 1 그리고 지번 합성동 3-3", 2],
  ] as const)("%s → %d", (text, n) => {
    expect(countAddresses(text)).toBe(n);
  });
  it.each([
    ["합성대로를 따라 걸었다", 0], // no number
    ["주로 3번 갔다", 0], // one letter before 로
    ["예시동 123", 0], // a lot without a hyphen or 번지
    ["예시로", 0],
    ["길 2개", 0],
  ] as const)("%s → %d (boundary)", (text, n) => {
    expect(countAddresses(text)).toBe(n);
  });
});

describe("coordinates: a latitude and a longitude with four or more decimals", () => {
  it.each([
    ["37.5547, 126.9707", 1],
    ["126.9707,37.5547", 1], // either order
    ["37.5547 126.9707", 1],
    ["query=37.5547000%2C126.9707000", 1],
    ['{"lat": 37.5547, "lng": 126.9707}', 1],
    ["latitude=37.55471 longitude=126.97071", 1],
  ] as const)("%s → %d", (text, n) => {
    expect(countCoordinates(text)).toBe(n);
  });
  it.each([
    ["37.554, 126.970", 0], // three decimals
    ["237.5547, 326.9707", 0], // out of range either way
    ["1,234.5678", 0], // a thousands separator, not a pair
    ["버전 1.2345 2.3456 3.4567", 1], // two decimals of valid range read as a pair — best effort
  ] as const)("%s → %d (boundary)", (text, n) => {
    expect(countCoordinates(text)).toBe(n);
  });
});

describe("checkVersion: the warning fields", () => {
  it("counted over the title and the content; left out when none (the answer as before)", () => {
    const c = checkVersion({
      version: 1,
      title: "합성 카페 — 합성대로 110",
      content:
        "주소: 예시동 2-2\n위치: 37.5547, 126.9707\nhttps://map.naver.com/p/a https://map.naver.com/p/b https://www.google.com/search?q=x",
    });
    expect([c.addresses, c.coordinates, c.mapLinks]).toEqual([2, 1, 2]);
    // By the version's kind (round 4): its links as its page has them.
    expect(
      checkVersion({ version: 1, title: "t", kind: "markdown", content: `[지도]( ${G})보기` }).mapLinks,
    ).toBe(1);
    expect(
      checkVersion({ version: 1, title: "t", kind: "html", content: `<a href=" ${G}">지도</a>` }).mapLinks,
    ).toBe(1);
    expect(
      checkVersion({ version: 1, title: "t", kind: "html", content: `<a href=${G}*>지도</a>` }),
    ).not.toHaveProperty("mapLinks");
    // The title is text whatever the kind.
    expect(
      checkVersion({ version: 1, title: `${G} 지도`, kind: "html", content: "<p>글</p>" }).mapLinks,
    ).toBe(1);
    const none = checkVersion({ version: 1, title: "t", content: "주소 없는 글 https://example.com/" });
    expect(none).toEqual({
      version: 1,
      secret: false,
      emails: 0,
      phones: 0,
      externalHosts: ["example.com"],
      externalHostsMore: 0,
    });
  });

  // About 2 s here for every input as three kinds of version (a few ms to 0.2 s each): a limit of its own.
  it(
    "stays linear on the largest version (512 KiB), adversarial input for the new patterns too",
    { timeout: 20_000 },
    () => {
      const N = 512 * 1024;
      const inputs = {
        hangul: "가".repeat(N),
        roads: "가나로".repeat(N / 3),
        lots: "가동 1-".repeat(N / 5),
        digits: "1.2345 ".repeat(N / 7),
        labelled: "lat=1.2345 ".repeat(N / 11),
        slashes: "//maps.app.goo.gl".repeat(N / 17),
        google: "https://www.google.com/".repeat(N / 23),
        // Round 3: how an address ends — trails, quotes, table rows.
        trails: `${G}${"*".repeat(60)}x `.repeat(N / 90),
        entities: `${G}${"&amp;".repeat(12)}x `.repeat(N / 90),
        quoted: `href="${G})" `.repeat(N / 40),
        tables: `|a|b|\n|-|-|\n${`|${G}|x|\n`.repeat(N / 34)}`,
        delimiters: "|-|\n".repeat(N / 4),
        dashes: `|x|\n|${"-".repeat(N - 8)}x`,
      };
      // Round 4: the same inputs as a Markdown version (read as the server's renderer reads it — `readMarkdown`, which
      // never runs the renderer) and as an HTML version (read as markup), and markup made to be hard to read.
      const markup = {
        tags: "<a ".repeat(N / 3),
        attributes: `<a ${'href="x" '.repeat(N / 9)}>`,
        unclosed: `<a href="${"x".repeat(N - 10)}`,
        comments: "<!--".repeat(N / 4),
        references: "&#".repeat(N / 2),
        scripts: "<script>".repeat(N / 8),
        links: `<a href="${G}">x</a>`.repeat(N / 40),
        brackets: "[".repeat(N),
        emphasis: "*_".repeat(N / 2),
        quotes: "> ".repeat(N / 2),
      };
      for (const kind of [undefined, "markdown", "html"] as const)
        for (const [name, content] of Object.entries({ ...inputs, ...markup })) {
          const t = performance.now();
          checkVersion({ version: 1, title: "t", content, ...(kind ? { kind } : {}) });
          const ms = performance.now() - t;
          // A linear pass over 512 KiB takes a few ms; a quadratic one takes minutes. Generous for a loaded CI machine.
          expect(ms, `${kind} ${name}`).toBeLessThan(1500);
        }
    },
  );
});

describe("math the renderer cannot draw, and what math writes (#362 rows 31, 40)", () => {
  it("row 31: a math the renderer throws on (a long \\text argument) is counted as its source", () => {
    const md = `$\\text{${"가".repeat(20_000)}}$ [지도](${G})`;
    expect(countMapLinks(md, "markdown")).toBe(1);
    expect(checkVersion({ version: 1, title: "t", kind: "markdown", content: md }).mapLinks).toBe(1);
  });

  it("row 40: checking math writes nothing — no console line, nothing to standard output or error", () => {
    const writes: unknown[] = [];
    const spies = [
      ...(["log", "error", "warn", "info", "debug", "trace", "dir"] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void writes.push([m, ...a])),
      ),
      vi
        .spyOn(process.stdout, "write")
        .mockImplementation((c: unknown) => (writes.push(["stdout", c]), true)),
      vi
        .spyOn(process.stderr, "write")
        .mockImplementation((c: unknown) => (writes.push(["stderr", c]), true)),
    ];
    try {
      for (const md of [
        "$\\message{synthetic}$",
        "$\\errmessage{synthetic}$",
        "$\\show\\alpha$",
        "$\\def\\m{\\message{made}}\\m$",
        "$é$",
      ])
        checkVersion({ version: 1, title: "t", kind: "markdown", content: `${md} [지도](${G})` });
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(writes).toEqual([]);
  });
});
