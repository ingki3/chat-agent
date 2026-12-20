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
  checkVersion,
  countAddresses,
  countCoordinates,
  countMapLinks,
  MAP_LINK_HOSTS,
} from "../src/public-links/check.js";
import { EXPANSION } from "../src/public-links/svg-links.js";
import { HTML_WORK_LIMIT, readHtml } from "../src/public-links/html-links.js";
import { readMarkdown } from "../src/public-links/markdown-links.js";
import { MATH_WORK_LIMIT, substitutionCost } from "../src/public-links/math-texts.js";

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

  it("3,000 documents made of the pieces people write and of adversarial ones: the same count as the renderer's page of each", () => {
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
  });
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
    defaultHrefShared: (size) =>
      `<!DOCTYPE svg [<!ATTLIST a href CDATA "${G}/${"x".repeat(size / 2)}">]><svg>${fill("<a/>", size / 2)}</svg>`,
  };
  // #362 U5: an SVG's own — nested elements and their text, entities used again and again in a text and in an
  // attribute (the meter), parameter entities in a value, many namespace defaults on many elements.
  const own: Partial<Record<"markdown" | "html" | "svg" | "text", typeof families>> = {
    svg: {
      nestedElements: (size) => `<svg xmlns="http://www.w3.org/2000/svg">${fill("<g>x", size)}`,
      entityText: (size) =>
        `<!DOCTYPE svg [<!ENTITY f "${G}/${"x".repeat(size / 2)}">]><svg xmlns="http://www.w3.org/2000/svg">${fill("<text>&f;</text>", size / 2)}</svg>`,
      entityAttribute: (size) =>
        `<!DOCTYPE svg [<!ENTITY f "${G}/${"x".repeat(size / 2)}">]><svg xmlns="http://www.w3.org/2000/svg">${fill('<a href="&f;"/>', size / 2)}</svg>`,
      parameterValues: (size) =>
        `<!DOCTYPE svg [<!ENTITY % p "${"x".repeat(size / 2)}"><!ENTITY f "${fill("%p;", size / 2)}">]><svg xmlns="http://www.w3.org/2000/svg"><text>&f;</text></svg>`,
      namespaceDefaults: (size) =>
        `<!DOCTYPE svg [<!ATTLIST a ${Array.from({ length: size / 64 }, (_, i) => `xmlns:p${i} CDATA 'u' p${i}:y CDATA 'v'`).join(" ")}>]><svg xmlns="http://www.w3.org/2000/svg">${fill("<a/>", size / 2)}</svg>`,
    },
  };
  for (const kind of ["markdown", "html", "svg", "text"] as const)
    it(`${kind}: every family grows in proportion to the size`, { timeout: 60_000 }, () => {
      for (const [name, make] of Object.entries({ ...families, ...own[kind] }))
        expectLinear(
          make,
          (content) => checkVersion({ version: 1, title: "t", kind, content }),
          32 * KB,
          256 * KB,
          `${kind} ${name}`,
          1500,
        );
    });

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
