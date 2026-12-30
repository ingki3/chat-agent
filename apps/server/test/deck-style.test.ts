import fs from "node:fs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckStyle } from "@agentlee/shared";
import { chartColors, contrastRatio, inkOn } from "@agentlee/shared/visual-palette";
import {
  deckStyle,
  fromDesign,
  LAYOUTS,
  layOut,
  parseDesign,
  placesOf,
  readStyles,
  SECTIONS,
  StyleError,
} from "../src/artifacts/deck-style.js";
import { deckHtml } from "../src/artifacts/deck.js";
import { markdownHtml } from "../src/artifacts/markdown.js";
import { styleOf } from "../src/artifacts/store.js";
import { DECK_SLIDES } from "./helpers/deck-before.js";

/**
 * A deck's styles (#591): what a DESIGN.md may say and what is refused, place by place (C1), the slides in a style's
 * boxes (C3) and the style a page says it was made in (C4). How they look: e2e/deck-style.spec.ts; the tools:
 * artifact-deck.test.ts.
 */
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const readFileSync = vi.fn(real.readFileSync);
  return { ...real, readFileSync, default: { ...real, readFileSync } };
});
beforeEach(() => readStyles.clear());
const file = (id: DeckStyle) =>
  fs.readFileSync(new URL(`../deck-styles/${id}/DESIGN.md`, import.meta.url), "utf8");

describe("the ink on a pie's slices (#591 C1, C3)", () => {
  const css = (id: DeckStyle, chart: string) =>
    fromDesign(
      id,
      file(id).replace(/chart: ".*"/g, () => `chart: "${chart}"`),
    ).css;
  /** Each screen's colours: the light ones first. */
  const inks = (id: DeckStyle, chart: string) =>
    css(id, chart)
      .split("prefers-color-scheme:dark")
      .map((mode) => [...mode.matchAll(/--on(\d):(#\w{6})/g)].map((m) => m[2]!));

  it("report: 4.5 or more on every slice, whatever the file's colour is", () => {
    const hex = (...rgb: number[]) => `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    const steps = [0, 51, 102, 153, 204, 255];
    const colours = [
      ...Array.from({ length: 256 }, (_, v) => hex(v, v, v)),
      ...steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => hex(r, g, b)))),
    ];
    let least = 21;
    for (const chart of colours)
      for (const [dark, mode] of inks("conclusion", chart).entries()) {
        const slices = [chart, ...chartColors(dark === 1).slice(1)];
        expect(mode).toHaveLength(slices.length);
        for (const [i, ink] of mode.entries()) {
          const [black, white] = ["#000000", "#ffffff"].map((c) => contrastRatio(c, slices[i]!));
          expect(ink, slices[i]).toBe(white! >= black! ? "#ffffff" : "#000000");
          least = Math.min(least, contrastRatio(ink, slices[i]!));
        }
      }
    expect(least).toBeGreaterThan(4.5);
    for (let i = 0; i < 8; i++) expect(css("conclusion", "#000000")).toContain(`--vz-on${i}:var(--on${i})`);
  });

  it("default: the first slice's ink as before, and no word about the others'", () => {
    for (const chart of ["#2f6db5", "#4a8fe0", "#7c7c7c", "#ffff00"]) {
      expect(inks("basic", chart)).toEqual([[inkOn(chart)], [inkOn(chart)]]);
      expect(css("basic", chart)).not.toMatch(/--vz-on[1-9]/);
    }
  });
});

describe.each(DeckStyle.options)("the DESIGN.md of %s (#591 C1)", (id) => {
  const good = file(id);
  const places = placesOf(LAYOUTS[id].unused);
  const parse = (s: string) => parseDesign(s, LAYOUTS[id].unused);
  const lines = good.split("\n");
  const end = lines.indexOf("---", 1);
  const put = (i: number, ...l: string[]) => [...lines.slice(0, i), ...l, ...lines.slice(i)].join("\n");
  const swap = (i: number, ...l: string[]) => [...lines.slice(0, i), ...l, ...lines.slice(i + 1)].join("\n");
  /** Each line of the front matter: its place, its own name and its indent. */
  const at: string[] = [];
  const front = lines.slice(1, end).map((line, n) => {
    const m = /^( *)([\w-]+):/.exec(line)!;
    at.splice(m[1]!.length / 2, 9, m[2]!);
    return {
      i: n + 1,
      line,
      pad: m[1]!,
      name: m[2]!,
      key: at.join("."),
      group: places.get(at.join(".")) === null,
    };
  });
  /** Those of `cases` that are taken, or refused for another reason. */
  const passed = (cases: [what: string, source: string][], why: RegExp) =>
    cases.flatMap(([what, source]) => {
      try {
        parse(source);
        return [`${what}: taken`];
      } catch (e) {
        return why.test((e as Error).message) ? [] : [`${what}: ${(e as Error).message}`];
      }
    });

  it("is taken, every place in it once; CRLF too; what the model reads has its three sections and no colour", () => {
    const { rules } = parse(good);
    expect(front.map((f) => f.key).sort()).toEqual([...places.keys()].sort());
    expect(parse(good.replace(/\n/g, "\r\n")).rules).toBe(rules);
    expect(rules.match(/^## .*/gm)).toEqual([
      "## Voice & Content Strategy",
      "## Components",
      "## Do's and Don'ts",
    ]);
    expect(rules).not.toMatch(/#[0-9a-f]{6}/);
  });

  it("at every place: a name it does not know, whatever its value, is refused", () => {
    const cases = front.flatMap(({ i, line, pad, name, key }): [string, string][] => [
      ...["zz", "constructor", name.toUpperCase(), `${name}-x`].flatMap((x) =>
        ["", ' ""', " 8px"].map((v): [string, string] => [`${key}/${x}${v}`, put(i, `${pad}${x}:${v}`)]),
      ),
      [`${key} below`, put(i + 1, `${pad}  zz:`)],
      [`${key} below, a value`, put(i + 1, `${pad}  zz: 1em`)],
      [`${key} renamed`, swap(i, line.replace(name, `${name}s`))],
    ]);
    expect(cases.length).toBeGreaterThan(800);
    expect(passed(cases, /^unknown: /)).toEqual([]);
  });

  it("a value the style's layout does not use has no place", () => {
    const other = file("conclusion").split("\n");
    const cases = LAYOUTS[id].unused.map((u): [string, string] => {
      const i = other.findIndex((l) => l.trim().startsWith(`${u}:`));
      return u === "label"
        ? [u, put(lines.indexOf("rounded:"), ...other.slice(i, i + 5))]
        : [
            u,
            put(
              lines.findIndex((l) => l.startsWith("    ok:")),
              other[i]!,
            ),
          ];
    });
    expect(cases).toHaveLength({ basic: 4, conclusion: 0, evidence: 3, bigword: 3 }[id]);
    expect(passed(cases, /^unknown: /)).toEqual([]);
  });

  it("at every place: twice, or not at all, is refused", () => {
    expect(
      passed(
        front.map(({ i, line, key }) => [key, put(i + 1, line)]),
        /^twice: /,
      ),
    ).toEqual([]);
    expect(
      passed(
        front.map(({ i, key }) => [key, swap(i)]),
        /^(missing|unknown|bad line|twice): /,
      ),
    ).toEqual([]);
  });

  it("at every place: a value of another shape is refused, a group's any", () => {
    const wrong =
      '|""|" "|null|~|red|"#1d5"|"#1D5D8F"|"#1d5d8f80"|#1d5d8f|"#1d5d8f|+1em|-1em|1.em|1e1em|.5em|0.4em|5em|9em|0em|20|1050|050|00|bold|100px|07px|-1px|3|0.9|calc(1em + 2vw)|var(--x)|url(https://example.com/x)|x;}|a}body{display:none|</style>|\\22|x\'y|a/*b|@import x|, a|expression(1)!|1em 1em;|!important|가나다라마바사아자차카타파하가나다라마바사'.split(
        "|",
      );
    /** What a name, a description or a font's name may be after all. */
    const words = /^(null|red|bold|\d+(px|em)?|1\.em|1e1em|0\.[49](em)?|가[가-힣]+)$/;
    const cases = front.flatMap(({ i, pad, name, key, group }) =>
      (group ? ['""', "8px", "{}", "[]", "|"] : wrong)
        .filter(
          (v) => !(/^(name|description)$/.test(key) && words.test(v) && !(key === "name" && v.length > 20)),
        )
        .filter((v) => !(name === "fontFamily" && /^가/.test(v)))
        .filter(
          (v) =>
            !(key === "rounded.box" && v === "20px") && !(key === "description" && v === "expression(1)"),
        )
        .map((v): [string, string] => [`${key}=${v}`, swap(i, `${pad}${name}:${v && ` ${v}`}`)]),
    );
    expect(cases.length).toBeGreaterThan(1500);
    expect(passed(cases, /^bad (value|line): /)).toEqual([]);
  });

  it("at every place: a line of another shape is refused", () => {
    const cases = front.flatMap(({ i, line, pad, key }): [string, string][] => [
      ...[
        `${pad} zz: 1`,
        `${pad}\tzz: 1`,
        `${pad}      zz: 1`,
        "",
        `${pad}# 글`,
        `${pad}- zz`,
        `${pad}zz:1`,
        "...",
        "---",
      ].map((l): [string, string] => [`${key} after ${l}`, put(i, l)]),
      [`${key} deeper`, swap(i, `  ${line}`)],
    ]);
    expect(passed(cases, /./)).toEqual([]);
    for (const source of ["", "x", "---\n", good.slice(4), good.replace("\n---\n", "\n")])
      expect(() => parse(source)).toThrow("no front matter");
  });

  it("a character that does not show is refused anywhere", () => {
    const cases = ["\0", "\t", "\u00ad", "\u200b", "\u202e", "\u2028", "\u2029", "\ufeff", "\r"].flatMap(
      (c) =>
        [1, 3, end - 3, end + 2, lines.length - 2].map((i): [string, string] => [
          `U+${c.codePointAt(0)!.toString(16)} at ${i}`,
          swap(i, `${lines[i]!.slice(0, 4)}${c}${lines[i]!.slice(4)}`),
        ]),
    );
    expect(passed(cases, /^a character that does not show$/)).toEqual([]);
  });

  it("every section: another name, twice, empty, missing or of another level is refused", () => {
    for (const [k, must] of SECTIONS) {
      const i = lines.indexOf(`## ${k}`);
      const next = lines.findIndex((l, j) => j > i && l.startsWith("## "));
      const to = next < 0 ? lines.length : next;
      expect(
        passed(
          [
            [k, `${good}\n## ${k}\n또\n`],
            [`${k} empty`, put(i + 1, `## ${k}`)],
          ],
          /^twice: /,
        ),
      ).toEqual([]);
      const without = (...l: string[]) => [...lines.slice(0, i), ...l, ...lines.slice(to)].join("\n");
      expect(passed([[k, without(`## ${k}`, "", " ")]], /^empty section: /)).toEqual([]);
      if (must) expect(passed([[k, without()]], /^no section: /)).toEqual([]);
      else expect(() => parse(without())).not.toThrow();
      const headings = `# ${k}|### ${k}|##${k}|##  ${k}| ## ${k}|## ${k} |## ${k} ##|## ${k.toUpperCase()}|## Summary|## |#|제목\n===|제목\n---|---`;
      const cases = headings
        .split("|")
        .flatMap((h) => [i, i + 1, to].map((j): [string, string] => [`${h} at ${j}`, put(j, h)]));
      expect(passed(cases, /^(unknown: |text before)/)).toEqual([]);
    }
    expect(() => parse(put(end + 1, "글"))).toThrow("text before the first section");
  });

  it("an error says the kind, a place it knows and the line, nothing the file says (review of #612)", () => {
    const why = (source: string) => {
      try {
        parse(source);
      } catch (e) {
        return e instanceof StyleError && e.message;
      }
    };
    const secret = "Synth_Hidden-9";
    for (const { i, pad, key, group } of front) {
      expect(why(put(i, `${pad}${secret}`))).toBe(`bad line: ${i + 1}`);
      expect(why(put(i, `${pad}Synth-Hidden: 1`))).toBe(`unknown: line ${i + 1}`);
      expect(why(swap(i, `${pad}${lines[i]!.trim().split(":")[0]}: ${secret}\\`))).toBe(`bad value: ${key}`);
      if (!group) expect(why(put(i + 1, lines[i]!))).toBe(`twice: ${key}`);
    }
    for (const i of lines.flatMap((l, i) => (l.startsWith("## ") ? [i] : [])))
      expect(why(put(i, `## ${secret}`))).toBe(`unknown: line ${i + 1}`);
    expect(why(put(end + 1, secret))).toBe("text before the first section");
  });

  it("another rule in a section is another rule for the model; another value, other CSS", () => {
    const { css, rules } = fromDesign(id, good);
    const more = fromDesign(id, good.replace("## Components\n", "## Components\n- 새 규칙\n"));
    expect(more.rules).toBe(rules.replace("## Components\n", "## Components\n- 새 규칙\n"));
    expect(more.css).toBe(css);
    expect(fromDesign(id, good.replace("page: 1", "page: 2")).css).not.toBe(css);
  });
});

describe("the fonts of a DESIGN.md (#591 C1)", () => {
  const font = (v: string) =>
    parseDesign(file("conclusion").replace(/fontFamily: .*/, `fontFamily: ${v}`)).tokens.get(
      "typography.headline.fontFamily",
    );
  it.each([
    ["system-ui", "system-ui,sans-serif"],
    ["Arial, sans-serif", '"Arial",sans-serif,system-ui'],
    ["나눔고딕, Nanum Gothic", '"나눔고딕","Nanum Gothic",system-ui,sans-serif'],
    ["AppleMyungjo, Noto Serif KR, serif", '"AppleMyungjo","Noto Serif KR",serif,system-ui,sans-serif'],
    ["S-Core Dream, 210 하얀바람", '"S-Core Dream","210 하얀바람",system-ui,sans-serif'],
  ])("%s", (given, css) => expect(font(given)).toBe(css));
  it.each(
    "Arial -Bold|Arial Bold-|Arial--Bold|-apple-system|inherit|unset|cursive|ui-serif|Sans-Serif|system-ui, Arial|serif, sans-serif|Arial, Arial|Arial, ARIAL|Arial,Verdana|Arial,  Verdana|Arial  Bold| Arial|Arial |A, B, C, D, E|Arial_1|Arial.1|Arial\\|'Arial'|Arial;|Arial(1)|ㄱ|漢字|10em"
      .split("|")
      .concat("A".repeat(41)),
  )("refused: %s", (given) => expect(() => font(given)).toThrow(/^bad (value|line)/));
  it("whatever is written, only quoted names and the generic ones come out", () => {
    const bits = [
      "A",
      "a",
      "가",
      "9",
      " ",
      "-",
      ",",
      ", ",
      '"',
      "'",
      ";",
      "}",
      "\\",
      "(",
      "serif",
      "system-ui",
      "/*",
    ];
    const read = placesOf([]).get("typography.body.fontFamily")!;
    let seed = 1;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let taken = 0;
    for (let i = 0; i < 30_000; i++) {
      const css = read(Array.from({ length: 1 + rnd(7) }, () => bits[rnd(bits.length)]!).join(""));
      if (css === undefined) continue;
      taken++;
      if (
        !/^("[가-힣A-Za-z0-9]+([ -][가-힣A-Za-z0-9]+)*"|system-ui|sans-serif|serif)(,(?!$)|$)/.test(css) ||
        /[;}\\(/']/.test(css)
      )
        throw new Error(css);
    }
    expect(taken).toBeGreaterThan(100);
  });
});

describe("a style's file as it is read (#591 C1)", () => {
  const read = vi.mocked(fs.readFileSync);
  let real: typeof import("node:fs");
  beforeAll(async () => (real = await vi.importActual("node:fs")));
  it("once; a wrong one fails that style alone, with why, until a restart", () => {
    const wrong = file("basic").replace('ok: "#2e7d4f"', 'ok: "green"');
    read.mockClear();
    read.mockImplementationOnce(() => wrong);
    expect(() => deckHtml("발표", ["# 하나"])).toThrow("bad value: colors.light.ok");
    expect(() => deckStyle("basic")).toThrow("bad value: colors.light.ok");
    expect(deckHtml("발표", ["# 하나"], "conclusion")).toContain('data-style="conclusion"');
    deckHtml("발표", ["# 하나"], "conclusion");
    expect(read).toHaveBeenCalledTimes(2);
    readStyles.clear();
    // Not there at all: no path of the server.
    read.mockImplementationOnce(() => real.readFileSync("/synthetic/server/path/DESIGN.md"));
    expect(() => deckStyle("basic")).toThrow(/^cannot be read: ENOENT$/);
    readStyles.clear();
    expect(deckHtml("발표", ["# 하나"])).toContain('data-style="basic"');
  });
});

/** Slides as they are in the boxes of `conclusion`. */
const frame = (...slides: string[]) =>
  layOut(
    "conclusion",
    slides.map((s) => markdownHtml(s)),
  );
const topics = (...slides: string[]) =>
  frame(...slides)
    .map((s) => /data-topic="(\d)"/.exec(s)![1])
    .join("");
const texts = (html: string) =>
  html
    .split(/<[^>]*>/)
    .map((t) => t.trim())
    .filter(Boolean);

describe("a slide in the boxes of the report style (#591 C3)", () => {
  it("the topic is a first paragraph of one line right before ##; every slide has its number", () => {
    const [html] = frame("가 **나**\n\n## 다\n\n라");
    expect(html).toBe(
      '<div class="in" data-topic="1"><header><p class="k"><span class="n">1</span> 가 <strong>나</strong></p><h2>다</h2></header><div class="bd">\n<p>라</p></div></div>',
    );
    for (const s of [
      "## 다\n\n라",
      "가\n나\n\n## 다",
      "가  \n나\n\n## 다",
      "가\n\n# 다",
      "가\n\n나\n\n## 다",
      "- 가",
      "가",
    ]) {
      const [html] = frame(s);
      expect(html).toContain('data-topic="0"');
      expect(html).toContain('<p class="k"><span class="n">1</span> </p>');
      expect(texts(html!)).toEqual(["1", ...texts(markdownHtml(s))]);
    }
  });

  it("the same topic has the same colour, the fourth the first's", () => {
    const s = (k: string) => `${k}\n\n## 결론`;
    expect(topics(s("가"), s("나"), "## 없음", s("가"), s("다"), s("라"), s("나"))).toBe("1201312");
  });

  it.each([
    ["two", "### 하나\n\n1\n\n### 둘\n\n2", "cols"],
    ["after a block", "글\n\n### 하나\n\n### 둘", "cols"],
    ["one", "### 하나\n\n1", ""],
    ["three", "### 하나\n\n### 둘\n\n### 셋", ""],
    ["a question and another", "### 하나?\n\n1\n\n### 둘\n\n2", "cols"],
    ["two questions", "### 하나?\n\n1\n\n### **둘？**\n\n2", "qa qa"],
    ["one question", "### 하나? \n\n1", "qa"],
    ["three questions", "### 하나?\n\n### 둘?\n\n### 셋?", "qa qa qa"],
    ["in a quote", "> ### 하나\n\n### 둘", ""],
    ["in a list", "- ### 하나\n- ### 둘\n\n### 셋?", "qa"],
    [
      "beside a drawn block",
      '```compare\n{"columns":[{"title":"가","pros":["나"]},{"title":"다","cons":["라"]}]}\n```\n\n### 하나\n\n### 둘',
      "cols",
    ],
  ])("###: %s", (_what, body, boxes) => {
    const [html] = frame(`## 가\n\n${body}`);
    expect([...html!.matchAll(/<div class="(cols|qa)">/g)].map((m) => m[1]).join(" ")).toBe(boxes);
    expect(html!.split("<div").length).toBe(html!.split("</div>").length);
    expect(texts(html!)).toEqual(["1", ...texts(markdownHtml(`## 가\n\n${body}`))]);
  });

  it.each([
    ["a cell", "| 가 | 나 |\n|---|:-:|\n| ✓ 다 | ✕ 라 |", 'td class="v-ok"|td align="center" class="v-no"'],
    ["an item", "- △ 가\n- **✓ 나**\n- ✕ **다** 라", 'li class="v-warn"|li class="v-ok"|li class="v-no"'],
    ["a loose item", "- ✓ 가\n\n- 나", 'li class="v-ok"'],
    ["a heading", "## ✓ 가", 'h2 class="v-ok"'],
    ["no space", "- ✓가\n- ✓", ""],
    ["not first", "- 가 ✓ 나", ""],
    ["code", "- `✓ 가`\n\n```\n<li>✓ 나\n```\n\n`✓ 다`", ""],
    [
      "a drawn block's own",
      '```compare\n{"columns":[{"title":"가","pros":["✓ 나"]},{"title":"다","cons":["✕ 라"]}]}\n```\n\n- ✓ 마',
      'li class="v-ok"',
    ],
    [
      "a chart's table",
      '```chart\n{"type":"bar","labels":["✓ 가","✕ 나"],"series":[{"name":"다","values":[1,2]}]}\n```',
      "",
    ],
  ])("a verdict's mark gives a class and touches no text: %s", (_what, body, classes) => {
    const [html] = frame(`${body}\n\n끝`);
    expect([...html!.matchAll(/<((?:td|li|h2)[^>]* class="v-\w+")>/g)].map((m) => m[1]).join("|")).toBe(
      classes,
    );
    expect(texts(html!).slice(1)).toEqual(texts(markdownHtml(`${body}\n\n끝`)));
  });

  it("no slide of any kind has a piece of text split or changed", () => {
    for (const s of DECK_SLIDES) expect(texts(frame(s)[0]!).slice(1)).toEqual(texts(markdownHtml(s)));
  });
});

describe("the page of a deck in a style (#591 C2, C4)", () => {
  it("the basic style's slide is what it was; both say their style", () => {
    const html = deckHtml("발표", ["가\n\n## 나"]);
    expect(html).toContain(
      '<main tabindex="0" class="st st-basic" data-style="basic"><section class="md" aria-label="1 / 1"><div class="in"><p>가</p>\n<h2>나</h2></div></section></main>',
    );
    expect(html).toBe(deckHtml("발표", ["가\n\n## 나"], "basic"));
    expect(deckHtml("발표", ["# 하나"], "conclusion")).toContain('data-style="conclusion"');
  });

  const deck = deckHtml("발표", ["# 하나", '글 <main data-style="basic">'], "conclusion");
  it.each([
    ["a deck", deck, "conclusion"],
    ["a basic deck", deckHtml("발표", ["# 하나"]), "basic"],
    ["a deck of before", deck.replace(/ data-style="\w+"/, ""), "basic"],
    ["a deck whose slide writes the mark", deckHtml("발표", ['<main data-style="conclusion">']), "basic"],
    ["a page of one's own with the mark", "<p>글</p><MAIN DATA-STYLE=conclusion>글</MAIN>", "conclusion"],
    ["a plain page", "<p>글</p>", "basic"],
    ["an unknown name", '<main data-style="poster">', "basic"],
    ["a name of the language", '<main data-style="constructor">', "basic"],
    ["another case", '<main data-style="Conclusion">', "basic"],
    ["a space", '<main data-style=" conclusion">', "basic"],
    [
      "in a comment, a script and text",
      `<!--<main data-style="conclusion">--><script>"<main data-style='conclusion'>"</script>&lt;main data-style="conclusion"&gt;`,
      "basic",
    ],
    ["on another element", '<div data-style="conclusion"><main>글</main></div>', "basic"],
    ["on the second main", '<main>글</main><main data-style="conclusion">', "basic"],
    ["on an SVG's main", '<svg><main data-style="conclusion"/></svg>', "basic"],
    [
      "in a template",
      '<template><main data-style="conclusion"></main></template><main>글</main>',
      "conclusion",
    ],
    ["unreadable", "[redacted]", "basic"],
  ])("read back from %s", (_what, html, style) => expect(styleOf(html)).toBe(style));

  it("past the parser's limit nothing is read; before it, all that was", () => {
    const work = "<b>".repeat(300);
    const main = '<main data-style="conclusion">';
    expect(styleOf(`${work}${main}`)).toBe("conclusion");
    expect(styleOf(`${work}${main}`, 200)).toBe("basic");
    expect(styleOf(`${main}${work}`, 200)).toBe("conclusion");
  });
});
