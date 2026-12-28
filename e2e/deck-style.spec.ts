import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { contrastRatio } from "../packages/shared/src/visual/palette.js";
import { deckHtml } from "../apps/server/src/artifacts/deck.js";
import { deckStyle, fromDesign, LAYOUTS, placesOf } from "../apps/server/src/artifacts/deck-style.js";
import { DECK_SLIDES, deckBefore } from "../apps/server/test/helpers/deck-before.js";

/**
 * How the styles of a deck look in a browser (#591): every value of a DESIGN.md shows on a wide screen, a phone and
 * paper (C1), the basic style looks as decks did before (C2), and the report style as its approved sample (C3). The page
 * alone, without the app: its paging there is e2e/artifact-deck.spec.ts. Every slide is made up.
 */
test.skip(({ isMobile }) => isMobile, "the widths are set here");

const FENCE = "```";
const block = (lang: string, spec: unknown) => `${FENCE}${lang}\n${JSON.stringify(spec)}\n${FENCE}`;
const STEPS = block("steps", {
  title: "차례",
  steps: [
    { title: "인력 정하기", detail: "밤 근무 2명" },
    { title: "8주 시험", detail: "금·토만" },
    { title: "숫자로 판단", detail: "하루 80명" },
  ],
  note: "덧붙임",
});
const STATS = block("stats", {
  title: "여섯 달",
  items: [
    { label: "하루", value: 96, unit: "명", delta: "+16", trend: "up", tone: "good", note: "덧붙임" },
    { label: "민원", value: 5, unit: "건", delta: "+2", trend: "up", tone: "bad" },
    { label: "근무", value: 2, unit: "명" },
  ],
  source: "지어낸 자료",
});
const COMPARE = block("compare", {
  title: "두 안",
  columns: [
    { title: "가", summary: "설명", pros: ["좋음", "✓ 표시"], cons: ["나쁨"], note: "끝" },
    { title: "나", points: ["보통", "점"] },
  ],
});
const TIMELINE = block("timeline", {
  title: "일정",
  events: [
    { date: "2026-01", title: "시작", detail: "설명" },
    { date: "2026-03", title: "가운데", detail: "설명" },
    { date: "2026-06", title: "끝" },
  ],
});
const LINE = block("chart", {
  type: "line",
  labels: ["1월", "2월", "3월"],
  series: [{ name: "밤", values: [40, 46, 58] }],
});
const TABLE =
  "| 안 | 하루 이용 | 걸리는 점 | 판정 |\n|---|---|---|---|\n| 매일 열기 | 96명 | 밤 근무자를 새로 뽑아야 한다 | △ 조건부 |\n| 금·토만 열기 | 67명 | 평일 요청은 받지 못한다 | ✓ 가능 |\n| 무인으로 열기 | 80명 | 안전 규정에 맞지 않고 밤에는 살필 사람이 한 명도 없다 | ✕ 불가 |";
const REASONS =
  "- ✓ **요일이 몰린다.** 밤 이용의 70%가 금요일과 토요일이다\n- △ **매일 열려면 사람이 더 든다.** 밤 근무 5명을 새로 정해야 한다\n- ✕ **무인은 규정에 맞지 않는다.** 밤에는 안전 담당이 한 명 있어야 한다";
/** Every part the report style has. */
const REPORT = [
  `야간 개방 비교\n\n## 금·토에만 밤 9시까지 열면 지금 인력으로 이용의 70%를 받을 수 있다\n\n### 견준 안\n\n${TABLE}\n\n### 까닭\n\n${REASONS}`,
  `시험 운영\n\n## ✓ 8주 시험에서 하루 80명을 넘으면 정식으로 바꾼다\n\n${STEPS}\n\n### 왜 8주인가?\n\n달마다 다른 이용을 두 번 겹쳐 볼 수 있다.\n\n- 첫 두 주는 셈에서 뺀다\n\n### 80명에 못 미치면？\n\n금요일만 남긴다.`,
  `숫자\n\n## 여섯 달 사이에 두 배가 됐다\n\n${STATS}\n\n[주소](https://example.com/)`,
  `야간 개방 비교\n\n## 두 안의 좋고 나쁨\n\n${COMPARE}`,
  `시험 운영\n\n## 일정\n\n${TIMELINE}`,
  `넷째 주제\n\n## 차트\n\n### 왼쪽\n\n${LINE}\n\n### 오른쪽\n\n> [!NOTE]\n> 알림 글\n\n> [!WARNING]\n> 주의 글\n\n> [!TIP]\n> 도움 글\n\n> [!CAUTION]\n> 경고 글`,
];

type View = { width: number; height: number; colorScheme: "light" | "dark"; media: "screen" | "print" };
const VIEWS: View[] = [1280, 390].flatMap((width) =>
  (["light", "dark"] as const).map((colorScheme) => ({
    width,
    height: width > 700 ? 720 : 844,
    colorScheme,
    media: "screen" as const,
  })),
);
const PAPER: View = { width: 1280, height: 720, colorScheme: "light", media: "print" };
const name = (v: View) => `${v.media === "print" ? "print" : v.width} ${v.colorScheme}`;
async function show(page: Page, html: string, { width, height, colorScheme, media }: View) {
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme, media });
  await page.setContent(html);
}

/** What the elements of the page are given to look like, their marks and arrows too, and where they are. */
const looks = (page: Page) =>
  page.evaluate(() => {
    const PROPS =
      "color background-color border-top-color border-right-color border-bottom-color border-left-color border-top-width border-left-width border-top-left-radius font-size font-weight line-height padding-top padding-right padding-bottom padding-left margin-top margin-bottom text-align fill stroke box-shadow opacity zoom list-style-type".split(
        " ",
      );
    return [...document.querySelectorAll("body, main, main *")].map((e) => {
      const r = e.getBoundingClientRect();
      const look = ["", "::before", "::marker"].map((part) => {
        const c = getComputedStyle(e, part);
        return part === "::before" && c.content === "none"
          ? ""
          : PROPS.map((p) => c.getPropertyValue(p)).join("|");
      });
      // A drawing's letters by their fonts' names: another list is another font on some device, if not on this one.
      if (e.tagName === "text") look.push(getComputedStyle(e).fontFamily);
      return {
        is: `${e.tagName}.${e.getAttribute("class") ?? ""}`,
        look: look.join("\n").replace(/-?\d+\.\d+/g, (n) => String(Math.round(+n * 20) / 20)),
        at: [r.x, r.y, r.width, r.height],
      };
    });
  });

test.describe("the basic style looks as decks did before it had a file (C2)", () => {
  // The picture's window is 100px high. On a dark device paper was dark in an emulated print, and is light now.
  const picture = { ...VIEWS[0]!, height: 100 };
  for (const view of [...VIEWS, picture, { ...picture, colorScheme: "dark" as const }, PAPER])
    test(`${name(view)}, ${view.height} high`, async ({ page }) => {
      await show(page, deckBefore(DECK_SLIDES), view);
      const before = await looks(page);
      expect(await page.locator("figure[data-chart=waterfall], h6, h5").count()).toBeGreaterThan(4);
      await show(page, deckHtml("발표", DECK_SLIDES), view);
      const now = await looks(page);
      expect(now.length).toBe(before.length);
      expect(now.length).toBeGreaterThan(800);
      const apart = now.flatMap((e, i) => {
        const was = before[i]!;
        const moved = e.at.some((v, k) => Math.abs(v - was.at[k]!) > 0.1);
        // `main` alone has a class now.
        const other = e.is !== was.is && e.is !== "MAIN.st st-basic";
        return moved || other || e.look !== was.look ? [`${e.is}: ${was.at.join()} -> ${e.at.join()}`] : [];
      });
      expect(apart).toEqual([]);
    });
});

type Id = keyof typeof LAYOUTS;
const STYLES = Object.keys(LAYOUTS) as Id[];
const designOf = (id: Id) =>
  fs.readFileSync(new URL(`../apps/server/deck-styles/${id}/DESIGN.md`, import.meta.url), "utf8");
/** A deck of a style whose file is changed so. */
function deckOf(id: Id, slides: readonly string[], from: RegExp, to: (all: string) => string) {
  const source = designOf(id);
  expect(source).toMatch(from);
  const { css } = deckStyle(id);
  const html = deckHtml("발표", slides, id);
  expect(html.split(css)).toHaveLength(2);
  return html.replace(css, () => fromDesign(id, source.replace(from, to)).css);
}

/** The style's CSS with each value of its file changed, one at a time. */
function changes(id: Id) {
  const source = designOf(id);
  const lines = source.split("\n");
  const places = placesOf(LAYOUTS[id].unused);
  const at: string[] = [];
  return lines.slice(1, lines.indexOf("---", 1)).flatMap((line, n) => {
    const [, pad, last, v] = /^( *)([\w-]+):(?: "?([^"]*)"?)?$/.exec(line)!;
    at.splice(pad!.length / 2, 9, last!);
    const key = at.join(".");
    if (!places.get(key) || at.length < 2) return [];
    const tenth = (x: string) => String(Math.round(parseFloat(x) * 110) / 100);
    const next = v!.startsWith("#")
      ? '"#ff00ee"'
      : last === "fontFamily"
        ? "Courier New"
        : last === "fontWeight"
          ? "200"
          : last === "box"
            ? "33px"
            : tenth(v!) + (v!.endsWith("em") ? "em" : "");
    const css = fromDesign(id, lines.with(n + 1, `${pad}${last}: ${next}`).join("\n")).css;
    return [{ key, css, by: last === "fontSize" || last === "page" ? parseFloat(next) / parseFloat(v!) : 0 }];
  });
}

/**
 * What each place of a file shows in (C1): all of these, not one of them — a rule of the page that holds one part back
 * from the file is seen here. `body`: every element with a text of its own. No place says, and so none changes: the
 * code's font, the numbers' size inside a drawing (they are the drawing's), the weight of what stands out (a first
 * cell, a small heading, a block's title), the other series' colours.
 */
const FRAMED = "header :is(h1,h2)";
const SHOWS: [place: string, look: string, basic: string, framed?: string][] = [
  ["colors.surface", "background-color", "body"],
  [
    "colors.on-surface",
    "color",
    ".in>:is(h1,h2,h3,p),li:not(.vz *),td",
    `${FRAMED},.bd>p,li:not(.vz *,.qa *),td:not([class^=v-])`,
  ],
  ["colors.on-surface", "fill", 'svg text[style*="vz-fg"]'],
  [
    "colors.muted",
    "color",
    ".vz-stat dt,.vz-foot,.vz-step-detail,.vz-tl-date,summary",
    ".k,.cols h3,th,.vz-stat dt,.vz-foot,.vz-step-n,summary",
  ],
  ["colors.muted", "fill", 'svg text[style*="vz-muted"]'],
  [
    "colors.line",
    "border-bottom-color",
    "th,td,.vz,.vz-col",
    "th,td,.vz:not(.vz-steps),.vz-col,.vz-step-list li",
  ],
  ["colors.primary", "border-left-color", ".callout-note", ".callout-note,.callout-important"],
  ["colors.primary-soft", "background-color", ".callout-note,.vz-step-n", ".callout-note,.callout-important"],
  ["colors.link", "color", "a"],
  ["colors.panel", "background-color", ".vz", ".vz:not(.vz-steps)"],
  ["colors.card", "background-color", ".vz-stat"],
  ["colors.table-head", "background-color", "th"],
  ["colors.chart", "fill", '[data-chart=pie] path[style*="vz-s0"],[data-chart=bar] path'],
  ["colors.grid", "stroke", 'line[style*="vz-grid"]'],
  ["colors.axis", "stroke", 'line[style*="vz-axis"]'],
  [
    "colors.ok",
    "color",
    ".tone-good,.callout-tip .callout-title",
    "td.v-ok,.tone-good,.callout-tip .callout-title",
  ],
  ["colors.ok-soft", "background-color", ".callout-tip"],
  [
    "colors.warn",
    "color",
    ".vz-reason,.callout-warning .callout-title",
    "td.v-warn,.vz-reason,.callout-warning .callout-title",
  ],
  ["colors.warn-soft", "background-color", ".callout-warning"],
  [
    "colors.no",
    "color",
    ".tone-bad,.callout-caution .callout-title",
    "td.v-no,.tone-bad,.callout-caution .callout-title",
  ],
  ["colors.no-soft", "background-color", ".callout-caution"],
  ["colors.topic-1", "border-top-color", "", '[data-topic="1"]'],
  ["colors.topic-2", "border-top-color", "", '[data-topic="2"]'],
  ["colors.topic-3", "border-top-color", "", '[data-topic="3"]'],
  ...["font-family", "font-size", "font-weight", "line-height"].flatMap((look): typeof SHOWS => {
    const of = look.replace(/-./, (c) => c[1]!.toUpperCase());
    return [
      [`typography.headline.${of}`, look, ".in>:is(h1,h2)", FRAMED],
      [`typography.label.${of}`, look, "", ".k,.k *"],
    ];
  }),
  ["typography.body.fontFamily", "font-family", "body", "body"],
  ["typography.body.fontFamily", "font-family", "svg text"],
  ["typography.body.fontSize", "font-size", "body", "body"],
  [
    "typography.body.fontWeight",
    "font-weight",
    ".in>p,li:not(.vz *,h6 *),td",
    ".bd p:not(.qa h3+p,.vz-col-sub,.vz-reason),.bd li:not(.vz *),td:not(:first-child,[class^=v-],.vz *)",
  ],
  ["typography.body.lineHeight", "line-height", ".in>p,li,td", ".bd p,.bd li,td"],
  [
    "rounded.box",
    "border-top-right-radius",
    ".vz,.vz-stat,.vz-col,.callout",
    ".vz,.vz-stat,.vz-col,.callout,.vz-step-list li",
  ],
  ["spacing.page", "padding-left", ".in"],
];

test.describe("every value of a style's file shows (C1)", () => {
  for (const id of STYLES)
    for (const view of [...VIEWS, PAPER])
      test(`${id}, ${name(view)}`, async ({ page }) => {
        const dark = view.colorScheme === "dark";
        const all = changes(id).filter((c) => c.key.startsWith("colors.dark") === dark);
        expect(all.length).toBe(id === "basic" ? (dark ? 19 : 29) : dark ? 22 : 36);
        const framed = LAYOUTS[id].framed;
        const rows = SHOWS.map(([place, look, basic, report]) => ({
          place,
          look,
          of: (framed && report) || basic,
        }));
        const slides = [...REPORT, "# ✕ 제목\n\n##### 다섯째\n\n###### 여섯째", ...DECK_SLIDES];
        await show(page, deckHtml("발표", slides, id), view);
        const seen = await page.evaluate(
          ({ base, all, framed, rows }) => {
            for (const d of document.querySelectorAll("details")) d.open = true;
            const style = [...document.querySelectorAll("style")].at(-1)!;
            const whole = style.textContent!;
            const texts = [...document.querySelectorAll(framed ? ".bd *" : ".in *")].filter(
              (e) =>
                !e.closest("svg, code, math" + (framed ? "" : ", h1, h2")) &&
                [...e.childNodes].some((n) => n.nodeType === 3 && n.nodeValue!.trim()),
            );
            const looks = (key: string) =>
              rows
                .filter((r) => r.of && r.place === key.replace(/^colors\.\w+/, "colors"))
                .map(({ of, look }) =>
                  (of === "body" && key.startsWith("typo") ? texts : [...document.querySelectorAll(of)])
                    .filter((e) => e.checkVisibility())
                    .map((e) => ({
                      is: `${look} of ${e.parentElement!.className}>${e.tagName}.${e.getAttribute("class")}`,
                      v: getComputedStyle(e).getPropertyValue(look),
                    })),
                );
            /** The sizes a changed size is measured by. */
            const sizes = (key: string) => {
              const page = key.startsWith("spacing");
              const of = page
                ? [".in"]
                : /headline/.test(key)
                  ? ["h2"]
                  : /label/.test(key)
                    ? [".k"]
                    : framed
                      ? [".bd"]
                      : // The deeper headings of the default look are proportions of the body too.
                        [".in>p", ".in>h3", ".in>h5", ".in>h6"];
              return of
                .map((s) => getComputedStyle(document.querySelector(s)!))
                .flatMap((c) => (page ? [c.paddingLeft, c.paddingTop, c.paddingBottom] : [c.fontSize]))
                .map(parseFloat);
            };
            return all.map(({ key, css, by }) => {
              const before = looks(key);
              const was = by ? sizes(key) : [];
              style.textContent = whole.replace(base, () => css);
              const now = looks(key);
              const grew = by ? sizes(key).map((v, i) => v / was[i]! / by) : [];
              style.textContent = whole;
              // Each of them changed, and there is one for every line of the table.
              const held = before.flatMap((l, i) =>
                l.filter((e, k) => e.v === now[i]![k]!.v).map((e) => e.is),
              );
              const none = !before.length || before.some((l) => !l.length);
              return { key, held: [...new Set(none ? [...held, "nothing to see it in"] : held)], grew };
            });
          },
          { base: deckStyle(id).css, all, framed, rows },
        );
        expect(seen.filter((s) => s.held.length).map((s) => `${s.key}: ${s.held.join(", ")}`)).toEqual([]);
        // A size and the padding grow by as much as the file's.
        expect(seen.flatMap((s) => s.grew)).toHaveLength(dark ? 0 : id === "basic" ? 8 : 6);
        for (const { key, grew } of seen)
          for (const g of grew) expect(Math.abs(g - 1), key).toBeLessThan(0.01);
      });
});

/**
 * The approved sample at 1280 (its slide is 1,086px wide): a part's letters and its height, over the body's letters (0: its
 * height is its font's). Of a deck they are what `deckHtml` makes, at 1280×720: nothing enlarged twice.
 */
const SAMPLE: [part: string, letters: number, height: number][] = [
  [".k", 0.806, 1.13],
  ["header h2", 1.806, 2.35],
  [".cols li:not([class])", 1, 1.5],
  [".cols .vz-n svg", 1, 13.2],
  [".vz-title", 0.9, 2.03],
  [".vz-foot", 0.75, 1.8],
  [".vz-step-list li", 1, 5.59],
  [".vz-step-n", 0.8, 1.2],
  [".vz-step-title", 1, 1.5],
  [".vz-step-detail", 0.85, 1.27],
  [".vz-stats", 1, 12.34],
  [".vz-stat", 1, 6.93],
  [".vz-stat dt", 0.85, 1.27],
  [".vz-stat-value", 1.355, 1.63],
  [".vz-stat-unit", 0.791, 0],
  [".vz-stat-delta", 0.706, 1.06],
  [".vz-stat-note", 0.85, 1.27],
  [".vz-compare", 1, 17.89],
  [".vz-col", 1, 14.28],
  [".vz-col-sub", 0.85, 1.27],
  [".vz-list-title", 0.85, 1.27],
  [".vz-list li", 1, 1.5],
  [".vz-timeline", 1, 14.91],
  [".vz-tl li", 1, 4.34],
  [".vz-tl-date", 0.678, 1.02],
  [".vz-tl-title", 1, 1.5],
  [".vz-tl-detail", 0.762, 1.14],
  [".callout", 1, 4],
  [".callout-title", 0.762, 1.14],
  [".qa h3", 1.05, 1.57],
  [".qa p", 1, 1.5],
  [".qa li", 0.92, 1.38],
];

/** Slides whose tables are too wide for a phone: a chart's of eight series, and one of the slide's own, in a column too. */
const COLUMNS = Array.from({ length: 8 }, (_, i) => `구역이름${i + 1}`);
const WIDE_CHART = block("chart", {
  type: "line",
  labels: ["1월", "2월", "3월"],
  series: COLUMNS.map((name, i) => ({ name, values: [1234.5 + i, 2345.5 + i, 3456.5 + i] })),
  unit: "명",
});
const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
const WIDE_TABLE = [
  row(["구역", ...COLUMNS, "판정"]),
  row(Array(10).fill("---")),
  row(["하루이용자수", ...COLUMNS.map((_, i) => `${i + 1},234명`), "✓ 가능"]),
].join("\n");
const WIDE = [
  `넓은 표\n\n## 여덟 구역을 견준다\n\n${WIDE_TABLE}\n\n끝`,
  `넓은 표\n\n## 차트의 표\n\n${WIDE_CHART}`,
  `넓은 표\n\n## 두 단\n\n### 표\n\n${WIDE_TABLE}\n\n### 차트\n\n${WIDE_CHART}`,
];

test.describe("a table wider than a phone scrolls inside itself (C3)", () => {
  for (const id of STYLES)
    test(id, async ({ page }) => {
      await show(page, deckHtml("발표", WIDE, id), VIEWS[2]!);
      for (const s of await page.getByText("표로 보기").all()) await s.click();
      const tables = await page.locator("table").evaluateAll((all) =>
        all.map((t) => {
          const slide = t.closest("section")!;
          let box: Element = t;
          while (box !== slide && getComputedStyle(box).overflowX !== "auto") box = box.parentElement!;
          const last = t.querySelector("tr:last-child > :last-child")!;
          const hidden = last.getBoundingClientRect().right > slide.getBoundingClientRect().right;
          box.scrollLeft = 1e6;
          const [cell, frame, page] = [last, box, slide].map((e) => e!.getBoundingClientRect());
          return {
            itself: box !== slide,
            hidden,
            shown:
              cell!.left >= frame!.left && cell!.right <= frame!.right + 0.5 && frame!.right <= page!.right,
            // No scroll of its height, and no wider slide.
            high: box.scrollHeight - box.clientHeight,
            slide: slide.scrollWidth - slide.clientWidth,
          };
        }),
      );
      expect(tables).toEqual(Array(4).fill({ itself: true, hidden: true, shown: true, high: 0, slide: 0 }));
    });

  test("one that fits takes the whole width, on every screen and on paper", async ({ page }) => {
    const slide = "## 표\n\n| 가 | 나 |\n|---|---|\n| 1 | ✓ 됨 |";
    for (const view of [VIEWS[0]!, VIEWS[2]!, PAPER]) {
      await show(page, deckHtml("발표", [slide], "conclusion"), view);
      const [table, column] = await page
        .locator("table")
        .evaluate((t) => [t, t.closest(".bd")!].map((e) => e.getBoundingClientRect().width));
      expect(Math.abs(table! - column!)).toBeLessThan(1);
    }
  });
});

test.describe("a colour of the chart takes its own ink (C1)", () => {
  const hex = (c: string) =>
    `#${c
      .match(/\d+/g)!
      .slice(0, 3)
      .map((n) => (+n).toString(16).padStart(2, "0"))
      .join("")}`;
  for (const id of STYLES)
    for (const view of [VIEWS[0]!, VIEWS[1]!])
      test(`${id}, ${name(view)}`, async ({ page }) => {
        const pie = DECK_SLIDES.filter((s) => s.includes('"pie"'));
        for (const chart of ["#ffff00", "#101010"]) {
          await show(
            page,
            deckOf(id, pie, /chart: ".*"/g, () => `chart: "${chart}"`),
            view,
          );
          const fills = await page
            .locator('.vz-n :is(path, text):is([fill*="s0"], [style*="s0"], [fill*="on0"], [style*="on0"])')
            .evaluateAll((l) =>
              l.filter((e) => e.checkVisibility()).map((e) => [e.tagName, getComputedStyle(e).fill]),
            );
          const slice = fills.find(([t]) => t === "path")![1]!;
          const ink = fills.find(([t]) => t === "text")![1]!;
          expect(hex(slice)).toBe(chart);
          expect(contrastRatio(hex(slice), hex(ink)), `${ink} on ${chart}`).toBeGreaterThan(4.5);
        }
      });
});

test.describe("the report style (C3)", () => {
  test("a verdict's mark changes no weight of the conclusion's sentence", async ({ page }) => {
    const slides = ["## 결론", "## ✓ 결론", "# △ 결론", "## ✕ 결론", "작은 제목\n\n## ✓ 결론"];
    for (const weight of [700, 300]) {
      const html = deckOf("conclusion", slides, /fontWeight: 700/, () => `fontWeight: ${weight}`);
      await show(page, html, VIEWS[0]!);
      const got = await page
        .locator("header :is(h1, h2)")
        .evaluateAll((l) =>
          l.flatMap((e) => ["", "::first-letter"].map((part) => getComputedStyle(e, part).fontWeight)),
        );
      expect(got).toEqual(Array(10).fill(String(weight)));
    }
  });

  test("is in the proportions of the approved sample, its drawn blocks too", async ({ page }) => {
    // One line in every heading, as measured.
    const slides = REPORT.map((s) => s.replace(/## (✓ )?.*/, "## 한 줄"));
    slides[5] = slides[5]!.replace(LINE, `${LINE}\n\n- 항목`);
    await show(page, deckHtml("발표", slides, "conclusion"), VIEWS[0]!);
    const parts = await page.evaluate(
      (sample) =>
        sample.map(([part]) => {
          const e = document.querySelector(part)!;
          const zoom = (x: Element) => (x as Element & { currentCSSZoom: number }).currentCSSZoom;
          const body = parseFloat(getComputedStyle(e.closest(".in")!.querySelector(".bd")!).fontSize);
          const letters = (parseFloat(getComputedStyle(e).fontSize) * zoom(e)) / body;
          return { part, letters, height: e.getBoundingClientRect().height / body };
        }),
      SAMPLE,
    );
    for (const [i, [part, letters, height]] of SAMPLE.entries()) {
      expect(Math.abs(parts[i]!.letters / letters - 1), `${part}: letters`).toBeLessThan(0.015);
      if (height) expect(Math.abs(parts[i]!.height / height - 1), `${part}: height`).toBeLessThan(0.03);
    }
    // The arrow stands between two steps, on neither.
    const gap = await page.locator(".vz-step-list li").evaluateAll(([a, b]) => {
      const body = parseFloat(getComputedStyle(a!.closest(".bd")!).fontSize);
      return (b!.getBoundingClientRect().left - a!.getBoundingClientRect().right) / body;
    });
    expect(gap).toBeCloseTo(1.6, 1);
  });

  /** Another font, one that no device has, and wider letters: whatever this machine's fonts are. */
  const fonts: [string, string][] = [
    ["its own font", ""],
    ["another font", "body{--hf:serif;--bf:serif;--lf:serif}"],
    ["a font that is not there", 'body{--hf:"없는 글꼴",sans-serif;--bf:"없는 글꼴",sans-serif}'],
    ["wider letters", ".md{letter-spacing:.1em}"],
  ];
  for (const [what, more] of fonts)
    for (const view of [VIEWS[0]!, VIEWS[2]!])
      test(`nothing runs out of its place or over another, ${view.width}: ${what}`, async ({ page }) => {
        const long = `야간 개방 비교\n\n## 표\n\n${TABLE}${"\n| 지금 그대로 두고 다음 해에 다시 정하기 | 0명 | 해마다 느는 요청이 그대로 남는다 | ✕ 불가 |".repeat(8)}`;
        const html = deckHtml("발표", [...REPORT, long], "conclusion");
        await show(page, html.replace("</style><main", `${more}</style><main`), view);
        const wrong = await page.evaluate(() => {
          const out: string[] = [];
          const over = (a: DOMRect, b: DOMRect) =>
            Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
            Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
          for (const [i, s] of [...document.querySelectorAll("section.md")].entries()) {
            const box = s.getBoundingClientRect();
            if (s.scrollWidth > s.clientWidth) out.push(`${i + 1}: wider than its slide`);
            // To the bottom of a long one: the padding is still under its last line.
            const [inner, body] = [".in", ".bd"].map(
              (c) => s.querySelector(c)!.getBoundingClientRect().bottom,
            );
            const last = Math.max(
              ...[...s.querySelector(".bd")!.children].map((e) => e.getBoundingClientRect().bottom),
            );
            if (last > body! + 0.5 || inner! - body! < 10) out.push(`${i + 1}: no room under it`);
            // Every line of text inside its slide and its own cell, item or card.
            const walk = document.createTreeWalker(s, NodeFilter.SHOW_TEXT);
            for (let t = walk.nextNode(); t; t = walk.nextNode()) {
              const p = t.parentElement!;
              if (!t.nodeValue?.trim() || p.closest("svg, math") || !p.checkVisibility()) continue;
              const range = document.createRange();
              range.selectNodeContents(t);
              const cell = p.closest("td, th, li, .vz-stat, .vz-col")?.getBoundingClientRect() ?? box;
              for (const r of range.getClientRects())
                if (r.left < box.left || r.right > box.right + 0.5 || r.right > cell.right + 0.5)
                  out.push(`${i + 1}: ${t.nodeValue.slice(0, 20)}`);
            }
            for (const group of [
              ".in",
              ".cols",
              ".cols > div",
              ".bd",
              ".vz-step-list",
              ".vz-stat-grid",
              ".vz-compare-grid",
              ".vz-tl",
              "tr",
              ".qa",
            ])
              for (const g of s.querySelectorAll(group)) {
                const rects = [...g.children].map((c) => c.getBoundingClientRect());
                rects.forEach(
                  (a, k) =>
                    rects.slice(k + 1).some((b) => over(a, b)) && out.push(`${i + 1}: ${group} ${k + 1}`),
                );
              }
          }
          return out;
        });
        expect(wrong).toEqual([]);
        const steps = await page
          .locator(".vz-step-list li")
          .evaluateAll((l) =>
            l.map((e) => e.getBoundingClientRect()).map((r) => [Math.round(r.x), Math.round(r.y)]),
          );
        // From left to right; on a phone from top to bottom, and one column.
        expect(new Set(steps.map((p) => p[view.width > 600 ? 1 : 0])).size).toBe(1);
        const cols = await page
          .locator(".cols")
          .first()
          .evaluate((e) => getComputedStyle(e).gridTemplateColumns);
        expect(cols.split(" ")).toHaveLength(view.width > 600 ? 2 : 1);
      });

  for (const view of [VIEWS[0]!, VIEWS[1]!, PAPER])
    test(`every text stands out from what is behind it, ${name(view)}`, async ({ page }) => {
      await show(page, deckHtml("발표", [...REPORT, ...DECK_SLIDES], "conclusion"), view);
      const low = await page.evaluate(() => {
        const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
        const mix = (top: number[], under: number[]) => {
          const a = top[3] ?? 1;
          return [0, 1, 2].map((i) => top[i]! * a + under[i]! * (1 - a));
        };
        const behind = (e: Element | null): number[] =>
          e ? mix(rgb(getComputedStyle(e).backgroundColor), behind(e.parentElement)) : [255, 255, 255];
        const light = (c: number[]) => {
          const [r, g, b] = c
            .map((v) => v / 255)
            .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const seen = new Map<string, number>();
        // Not a pie's: its numbers stand on their slices, in the ink `inkOn` picks for each.
        const walk = document.createTreeWalker(document.querySelector("main")!, NodeFilter.SHOW_TEXT);
        for (let t = walk.nextNode(); t; t = walk.nextNode()) {
          const e = t.parentElement!;
          if (!t.nodeValue?.trim() || !e.checkVisibility() || e.closest("title, [data-chart=pie]")) continue;
          const svg = e.closest("svg");
          const c = getComputedStyle(e);
          const under = behind(svg ? svg.parentElement : e);
          // A quote is a little see-through.
          const alpha = +getComputedStyle(e.closest("blockquote") ?? e).opacity;
          const top = mix([...rgb(svg ? c.fill : c.color).slice(0, 3), alpha], under);
          const [a, b] = [light(top), light(under)].sort((x, y) => y - x);
          const ratio = (a! + 0.05) / (b! + 0.05);
          if (ratio < 4.5)
            seen.set(
              `${e.tagName}.${e.getAttribute("class")} in ${e.closest("[data-kind], .in > *")?.className}: ${t.nodeValue.slice(0, 12)}`,
              +ratio.toFixed(2),
            );
        }
        return [...seen];
      });
      expect(low).toEqual([]);
    });

  test("a cell is in the middle of its row, and no Korean word is cut, on paper too", async ({ page }) => {
    for (const view of [VIEWS[0]!, PAPER]) {
      await show(page, deckHtml("발표", REPORT, "conclusion"), view);
      const cells = await page.locator(".cols td").evaluateAll((l) =>
        l.map((e) => {
          const range = document.createRange();
          range.selectNodeContents(e);
          const [cell, text] = [e.getBoundingClientRect(), range.getBoundingClientRect()];
          return cell.top + cell.bottom - text.top - text.bottom;
        }),
      );
      for (const off of cells) expect(Math.abs(off)).toBeLessThan(4);
      const cut = await page.evaluate(() => {
        const out: string[] = [];
        const walk = document.createTreeWalker(document.querySelector(".cols")!, NodeFilter.SHOW_TEXT);
        for (let t = walk.nextNode(); t; t = walk.nextNode())
          for (const w of (t.nodeValue ?? "").matchAll(/[가-힣]+/g)) {
            const range = document.createRange();
            range.setStart(t, w.index);
            range.setEnd(t, w.index + w[0].length);
            if (range.getClientRects().length > 1) out.push(w[0]);
          }
        return out;
      });
      expect(cut).toEqual([]);
    }
  });

  test("its three texts have the fonts of the file, quoted by the server", async ({ page }) => {
    const names = ["나눔고딕, Nanum Gothic", "Noto Serif KR, serif", "Verdana"];
    const html = deckOf("conclusion", REPORT, /fontFamily: .*/g, () => `fontFamily: ${names.shift()}`);
    await show(page, html, VIEWS[0]!);
    const of = (sel: string) =>
      page
        .locator(sel)
        .first()
        .evaluate((e) => getComputedStyle(e).fontFamily);
    expect(await of("header h2")).toBe('나눔고딕, "Nanum Gothic", system-ui, sans-serif');
    expect(await of(".bd p")).toBe('"Noto Serif KR", serif, system-ui, sans-serif');
    expect(await of(".bd svg text")).toBe('"Noto Serif KR", serif, system-ui, sans-serif');
    expect(await of(".k")).toBe("Verdana, system-ui, sans-serif");
  });
});
