import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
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
      const html = deckHtml("발표", DECK_SLIDES);
      await show(page, deckBefore(html), view);
      const before = await looks(page);
      expect(await page.locator("figure[data-chart=waterfall], h6, h5").count()).toBeGreaterThan(4);
      await show(page, html, view);
      const now = await looks(page);
      expect(now.length).toBe(before.length);
      expect(now.length).toBeGreaterThan(800);
      const apart = now.flatMap((e, i) => {
        const was = before[i]!;
        const moved = e.at.some((v, k) => Math.abs(v - was.at[k]!) > 0.1);
        // `main` alone has a class now.
        return moved || e.look !== was.look ? [`${e.is}: ${was.at.join()} -> ${e.at.join()}`] : [];
      });
      expect(apart).toEqual([]);
    });
});

/** The style's CSS with each value of its file changed, one at a time. */
function changes(id: keyof typeof LAYOUTS) {
  const source = fs.readFileSync(
    new URL(`../apps/server/deck-styles/${id}/DESIGN.md`, import.meta.url),
    "utf8",
  );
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

test.describe("every value of a style's file shows (C1)", () => {
  for (const id of Object.keys(LAYOUTS) as (keyof typeof LAYOUTS)[])
    for (const view of [...VIEWS, PAPER])
      test(`${id}, ${name(view)}`, async ({ page }) => {
        const dark = view.colorScheme === "dark";
        const all = changes(id).filter((c) => c.key.startsWith("colors.dark") === dark);
        expect(all.length).toBe(id === "basic" ? (dark ? 19 : 29) : dark ? 22 : 36);
        const slides = [...REPORT, "# 제목\n\n##### 다섯째\n\n###### 여섯째"];
        await show(page, deckHtml("발표", slides, id), view);
        const seen = await page.evaluate(
          ({ base, all, framed }) => {
            const style = [...document.querySelectorAll("style")].at(-1)!;
            const whole = style.textContent!;
            const els = [...document.querySelectorAll("body, main *")].filter((e) => e.checkVisibility());
            const PROPS =
              "color background-color border-top-color border-bottom-color border-top-left-radius font-family font-size font-weight line-height padding-top padding-left padding-bottom fill stroke box-shadow".split(
                " ",
              );
            const snap = () =>
              els
                .flatMap((e) =>
                  ["", "::before", "::first-letter"].map((part) => {
                    const c = getComputedStyle(e, part);
                    return PROPS.map((p) => c.getPropertyValue(p)).join("|");
                  }),
                )
                .join("\n");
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
            const before = snap();
            return all.map(({ key, css, by }) => {
              const was = by ? sizes(key) : [];
              style.textContent = whole.replace(base, () => css);
              const shows = snap() !== before;
              const grew = by ? sizes(key).map((v, i) => v / was[i]! / by) : [];
              style.textContent = whole;
              return { key, shows, grew };
            });
          },
          { base: deckStyle(id).css, all, framed: LAYOUTS[id].framed },
        );
        expect(seen.filter((s) => !s.shows).map((s) => s.key)).toEqual([]);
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

test.describe("the report style (C3)", () => {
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
    const source = fs.readFileSync(
      new URL("../apps/server/deck-styles/conclusion/DESIGN.md", import.meta.url),
      "utf8",
    );
    const names = ["나눔고딕, Nanum Gothic", "Noto Serif KR, serif", "Verdana"];
    const css = fromDesign(
      "conclusion",
      source.replace(/fontFamily: .*/g, () => `fontFamily: ${names.shift()}`),
    ).css;
    await show(
      page,
      deckHtml("발표", REPORT, "conclusion").replace(deckStyle("conclusion").css, () => css),
      VIEWS[0]!,
    );
    const of = (sel: string) =>
      page
        .locator(sel)
        .first()
        .evaluate((e) => getComputedStyle(e).fontFamily);
    expect(await of("header h2")).toBe('나눔고딕, "Nanum Gothic", system-ui, sans-serif');
    expect(await of(".bd p")).toBe('"Noto Serif KR", serif, system-ui, sans-serif');
    expect(await of(".k")).toBe("Verdana, system-ui, sans-serif");
  });
});
