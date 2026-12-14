import { expect, test, type Page } from "@playwright/test";
import {
  assetTimes,
  begin,
  dragScrollbarUp,
  instrument,
  pageNow,
  pageUp,
  placeStart,
  readingPlace,
  readWatch,
  researchProblems,
  thread,
} from "./thread-follow-helpers.js";

/**
 * #279 — the reading place's measurement itself (`readingPlace`), on a page of its own: a thread of messages whose last
 * answer grows a word every 20 ms, and no follower. The user's move up is real input: the scrollbar dragged and held
 * still before letting go (`held`), or PageUp, whose scroll is animated after the key (`scrolls`). Once the move has
 * ended, the thread is moved by script, with no input: kept still it reads ≤ 2 px; 150 px down or up (and left there),
 * both ways for a while, 150 px down and back in the very frame the scroll came to rest, or 150 px in the frame showing
 * the 50th word, it reads 150 px. A `held` move's words are counted from the input's end.
 */
test.use({
  launchOptions: {
    ignoreDefaultArgs: ["--hide-scrollbars"],
    args: ["--disable-features=OverlayScrollbar,FluentOverlayScrollbar"],
  },
});

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0}
[data-testid="thread"]{height:600px;width:420px;overflow-y:auto;overflow-anchor:none}
[data-testid="thread"]::-webkit-scrollbar{width:14px}
[data-testid="thread"]::-webkit-scrollbar-thumb{background:#888}
.msg{min-height:400px;border-bottom:1px solid #ccc;box-sizing:border-box}
</style></head><body>
<div data-testid="thread"><div class="col">
${Array.from({ length: 10 }, (_, i) => `<div class="msg">메시지 ${i + 1}</div>`).join("\n")}
<div class="msg assistant" data-testid="assistant" id="probe-answer"><p>${Array.from({ length: 30 }, (_, i) => `단어${i + 1}`).join(" ")}</p><div class="actions"><button type="button">복사</button></div></div>
</div></div>
<script>
const thread = document.querySelector('[data-testid="thread"]');
const words = document.querySelector("#probe-answer p");
let n = 30;
window.grow = () => setInterval(() => words.append(" 단어" + ++n), 20);
// The thread moved by script, with no input: after "input" (\`at\` ms after the move's input ended) or "rest" (once its
// scroll has gone up and a frame goes no further up: in that frame for "pushBack", 5 frames later for the others).
window.after = (kind, when, at) => {
  const move = () => {
    const base = thread.scrollTop;
    if (kind === "down") thread.scrollTop = base + 150;
    else if (kind === "up") thread.scrollTop = base - 150;
    else if (kind === "pushBack") {
      thread.scrollTop = base + 150;
      requestAnimationFrame(() => (thread.scrollTop = base));
    } else if (kind === "both") {
      const t0 = performance.now();
      const step = () => {
        const e = performance.now() - t0;
        if (e >= 480) return void (thread.scrollTop = base);
        thread.scrollTop = base + 150 * Math.sin((2 * Math.PI * e) / 240);
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }
  };
  if (kind === "stay") return;
  if (when === "input") {
    const due = window.__follow.place.dueAt;
    return void setTimeout(move, Math.max(0, due + at - performance.now()));
  }
  const from = thread.scrollTop;
  let prev = from;
  let up = false;
  let still = -1;
  const tick = () => {
    const at = thread.scrollTop;
    if (still < 0) {
      if (!up) up = at < from - 0.5;
      else if (at >= prev - 0.01) still = 0;
      prev = at;
    }
    if (still >= 0 && still++ === (kind === "pushBack" ? 0 : 5)) return move();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};
// 150 px in the frame that shows the word \`target\` (a word appended in a task: the scroll in the same one).
window.atWord = (target) => {
  const seen = new RegExp("단어" + target + "(?![0-9])");
  const mo = new MutationObserver(() => {
    if (!seen.test(words.textContent)) return;
    mo.disconnect();
    thread.scrollTop += 150;
  });
  mo.observe(words, { childList: true, characterData: true, subtree: true });
};
</script></body></html>`;

type Win = {
  grow: () => void;
  after: (kind: string, when: "input" | "rest", at?: number) => void;
  atWord: (target: number) => void;
  __follow: { threads: number[]; place: { word0: number } };
};

async function open(page: Page) {
  await page.route("**/__thread-follow-probe", (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: PAGE }),
  );
  await instrument(page);
  await page.goto("/__thread-follow-probe");
  await thread(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
  await page.evaluate(() => (window as unknown as Win).grow());
  // The probe has the thread (it finds it on the page's first change).
  await expect
    .poll(() => page.evaluate(() => (window as unknown as Win).__follow.threads.length))
    .toBeGreaterThan(0);
}

const lastWord = (page: Page) =>
  page.evaluate(() =>
    Math.max(
      0,
      ...[...(document.getElementById("probe-answer")?.textContent ?? "").matchAll(/단어(\d+)/g)].map((m) =>
        Number(m[1]),
      ),
    ),
  );

// A held move's after-move comes 40 ms after its input ended (before the thread could have been still for long) and
// 120 ms after (review round 4's case); a scrolling move's comes once its scroll has come to rest.
const CASES = [
  { ends: "held", after: "stay", at: 120 },
  { ends: "held", after: "down", at: 40 },
  { ends: "held", after: "down", at: 120 },
  { ends: "held", after: "up", at: 40 },
  { ends: "held", after: "up", at: 120 },
  { ends: "held", after: "both", at: 40 },
  { ends: "held", after: "both", at: 120 },
  { ends: "held", after: "atWord", at: 0 },
  { ends: "scrolls", after: "stay", at: 0 },
  { ends: "scrolls", after: "down", at: 0 },
  { ends: "scrolls", after: "up", at: 0 },
  { ends: "scrolls", after: "both", at: 0 },
  { ends: "scrolls", after: "pushBack", at: 0 },
] as const;

for (const { ends, after, at } of CASES)
  test(`읽던 자리 계측 (${ends}): 이동이 끝난 뒤 ${after}${ends === "held" && at ? ` (입력 끝 +${at}ms)` : ""}`, async ({
    page,
  }, info) => {
    test.skip(info.project.name !== "desktop", "a scrollbar to drag and PageUp: the desktop project");
    await open(page);
    if (ends === "held") {
      const width = await thread(page).evaluate((el) => (el as HTMLElement).offsetWidth - el.clientWidth);
      expect(width, "a classic scrollbar to drag").toBeGreaterThan(0);
    }
    const place = await readingPlace(page, "probe-answer");
    // A `scrolls` move's rest is watched from before its input (its scroll can start before the input returns).
    if (ends === "scrolls") await page.evaluate((k) => (window as unknown as Win).after(k, "rest"), after);
    await place.move(() => (ends === "held" ? dragScrollbarUp(page, 600) : pageUp(page)), ends);
    const wordsAtEnd = await lastWord(page);
    if (ends === "held" && after === "atWord")
      await page.evaluate(() => {
        const w = window as unknown as Win;
        w.atWord(w.__follow.place.word0 + 50);
      });
    else if (ends === "held")
      await page.evaluate(([k, ms]) => (window as unknown as Win).after(k, "input", ms), [
        after,
        at,
      ] as const);
    const r = await place.over(50);
    test.info().annotations.push({ type: "reading place", description: JSON.stringify(r) });
    if (after === "stay") expect(r.max, "kept still (px)").toBeLessThanOrEqual(2);
    else {
      expect(r.max, `${after} after the move (px)`).toBeGreaterThanOrEqual(140);
      expect(r.max).toBeLessThanOrEqual(160);
    }
    // A held move's words are counted from the input's end (never from a later frame).
    if (ends === "held") {
      expect(r.word0).toBeLessThanOrEqual(wordsAtEnd);
      expect(r.word0).toBeGreaterThanOrEqual(wordsAtEnd - 2);
    }
  });

/**
 * #358 — the reading place in words: the first word at or below the thread's top edge where the move ended, followed
 * in every frame by its message's id and its number, where each frame recorded it (never found again in a page that
 * has changed since). Messages of words here, no follower. After the move: kept still, or its word's text node drawn
 * again in place, it reads ≤ 2 px; 150 px down or up, pushed in the frame the scroll came to rest and back, or the word
 * pushed 150 px down inside its own message (the message's top unmoved), it reads 150 px.
 */
const WORDS_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0}
[data-testid="thread"]{height:600px;width:420px;overflow-y:auto;overflow-anchor:none}
[data-testid="thread"]::-webkit-scrollbar{width:14px}
[data-testid="thread"]::-webkit-scrollbar-thumb{background:#888}
.msg{border-bottom:1px solid #ccc;padding:4px}
</style></head><body>
<div data-testid="thread"><div class="col">
${Array.from(
  { length: 6 },
  (_, i) =>
    `<div class="msg assistant" data-testid="assistant" id="w-${i + 1}"><p>${Array.from({ length: 160 }, (_, j) => `단어${j + 1}`).join(" ")}</p><div class="actions"><button type="button">복사</button></div></div>`,
).join("\n")}
</div></div>
<script>
const thread = document.querySelector('[data-testid="thread"]');
/** The message at the thread's top now. */
const topMsg = () => {
  const t = thread.getBoundingClientRect().top;
  return [...thread.querySelectorAll(".msg")].find((m) => m.getBoundingClientRect().bottom > t + 4);
};
window.after = (kind, when, at) => {
  const move = () => {
    const base = thread.scrollTop;
    if (kind === "down") thread.scrollTop = base + 150;
    else if (kind === "up") thread.scrollTop = base - 150;
    else if (kind === "pushBack") {
      thread.scrollTop = base + 150;
      requestAnimationFrame(() => (thread.scrollTop = base));
    } else if (kind === "redraw") {
      // The same words drawn again by new nodes, in place.
      const p = topMsg().querySelector("p");
      p.replaceWith(Object.assign(document.createElement("p"), { textContent: p.textContent }));
    } else if (kind === "inner") {
      // The words pushed down inside their message (a block above them), the message's top where it was.
      const m = topMsg();
      const block = document.createElement("div");
      block.style.height = "150px";
      m.insertBefore(block, m.firstChild);
      thread.scrollTop = base;
    }
  };
  if (kind === "stay") return;
  if (when === "input") {
    const due = window.__follow.place.dueAt;
    return void setTimeout(move, Math.max(0, due + at - performance.now()));
  }
  const from = thread.scrollTop;
  let prev = from;
  let up = false;
  let still = -1;
  const tick = () => {
    const now = thread.scrollTop;
    if (still < 0) {
      if (!up) up = now < from - 0.5;
      else if (now >= prev - 0.01) still = 0;
      prev = now;
    }
    if (still >= 0 && still++ === (kind === "pushBack" ? 0 : 5)) return move();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};
</script></body></html>`;

const WORD_CASES = [
  { ends: "held", after: "stay", at: 120 },
  { ends: "held", after: "down", at: 40 },
  { ends: "held", after: "up", at: 120 },
  { ends: "held", after: "redraw", at: 40 },
  { ends: "held", after: "inner", at: 40 },
  { ends: "scrolls", after: "stay", at: 0 },
  { ends: "scrolls", after: "down", at: 0 },
  { ends: "scrolls", after: "up", at: 0 },
  { ends: "scrolls", after: "pushBack", at: 0 },
  { ends: "scrolls", after: "redraw", at: 0 },
  { ends: "scrolls", after: "inner", at: 0 },
] as const;

for (const { ends, after, at } of WORD_CASES)
  test(`읽던 자리 계측, 글 단위 (${ends}): 이동이 끝난 뒤 ${after}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "a scrollbar to drag and PageUp: the desktop project");
    await page.route("**/__thread-follow-words", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: WORDS_PAGE }),
    );
    await instrument(page);
    await page.goto("/__thread-follow-words");
    await thread(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__follow.threads.length))
      .toBeGreaterThan(0);
    // A frame recorded since.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const place = await readingPlace(page, null, "word");
    if (ends === "scrolls") await page.evaluate((k) => (window as unknown as Win).after(k, "rest"), after);
    await place.move(() => (ends === "held" ? dragScrollbarUp(page, 600) : pageUp(page)), ends);
    if (ends === "held")
      await page.evaluate(([k, ms]) => (window as unknown as Win).after(k, "input", ms), [
        after,
        at,
      ] as const);
    const endedAt = await place.endedAt();
    const r = await place.until(endedAt + 800);
    test.info().annotations.push({ type: "reading place", description: JSON.stringify(r) });
    expect(r.word, "a word at the top where the move ended").not.toBeNull();
    if (after === "stay" || after === "redraw") expect(r.max, `${after} (px)`).toBeLessThanOrEqual(2);
    else {
      expect(r.max, `${after} after the move (px)`).toBeGreaterThanOrEqual(140);
      expect(r.max).toBeLessThanOrEqual(160);
    }
  });

/**
 * #358 — the reading place in words when the thread's top edge cuts through a line: that line is the one being read,
 * so its first word is the place (not the first word of the line under it). Lines of words, each a block of its own,
 * the edge through line 20 (8 px of its 24 above the edge); then only that line moved 30 px (a transform: the lines
 * under it stay) — it reads 30 px — or only the line under it — it reads ≤ 2 px.
 */
const LINES_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0}
[data-testid="thread"]{position:relative;height:600px;width:420px;overflow-y:auto;overflow-anchor:none}
.line{margin:0;height:24px;line-height:24px;white-space:nowrap}
</style></head><body>
<div data-testid="thread"><div class="col">
<div class="msg assistant" data-testid="assistant" id="lines-1">${Array.from(
  { length: 60 },
  (_, i) => `<p class="line">${Array.from({ length: 5 }, (_, j) => `단어${i * 5 + j + 1}`).join(" ")}</p>`,
).join("")}</div>
</div></div>
</body></html>`;

for (const moved of ["edge", "under"] as const)
  test(`읽던 자리 계측, 글 단위: 위쪽 끝에 걸친 줄 — ${moved === "edge" ? "그 줄만 움직이면 잰다" : "아래 줄만 움직이면 그대로"}`, async ({
    page,
  }, info) => {
    test.skip(info.project.name !== "desktop", "the page's own probe: once");
    await page.route("**/__thread-follow-lines", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: LINES_PAGE }),
    );
    await instrument(page);
    await page.goto("/__thread-follow-lines");
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__follow.threads.length))
      .toBeGreaterThan(0);
    // The edge through line 20 (its words 단어96–단어100): 8 px of it above the thread's top edge.
    const cut = await thread(page).evaluate((el) => {
      const line = el.querySelectorAll<HTMLElement>(".line")[19]!;
      el.scrollTop = line.offsetTop + 8;
      return { top: line.getBoundingClientRect().top - el.getBoundingClientRect().top };
    });
    expect(cut.top, "line 20's top above the edge (px)").toBeCloseTo(-8, 0);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const place = await placeStart(page, "word");
    await page.evaluate((which) => {
      const lines = document.querySelectorAll<HTMLElement>(".line");
      lines[which === "edge" ? 19 : 20]!.style.transform = "translateY(30px)";
    }, moved);
    const r = await place.until((await pageNow(page)) + 300);
    test.info().annotations.push({ type: "reading place", description: JSON.stringify(r) });
    expect(r.word?.n, "the first word of the line the edge cuts through").toBe(96);
    if (moved === "edge") {
      expect(r.max, "that line moved (px)").toBeGreaterThanOrEqual(28);
      expect(r.max).toBeLessThanOrEqual(32);
    } else expect(r.max, "the line under it moved, not the place (px)").toBeLessThanOrEqual(2);
  });

/**
 * #358 — when the page had the renderer's chunk (`assetTimes`): only once both its files have answered — the later
 * one's end, whichever comes first; never while one of them has not.
 */
const ASSETS_PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>자원 계측</body></html>`;
const ASSET_CASES = [
  { name: "JS만 오고 CSS는 오지 않음", js: 200, css: null },
  { name: "CSS가 먼저, JS가 나중", js: 1200, css: 200 },
  { name: "JS가 먼저, CSS가 나중", js: 200, css: 1200 },
] as const;

for (const { name, js, css } of ASSET_CASES)
  test(`렌더러 청크 도착 계측: ${name}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "the page's own probe: once");
    await page.route("**/__thread-follow-assets", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: ASSETS_PAGE }),
    );
    await page.route(/\/assets\/Markdown-probe\.(js|css)$/, async (route) => {
      const ms = route.request().url().endsWith(".js") ? js : css;
      if (ms === null) return new Promise<void>(() => {});
      await new Promise((r) => setTimeout(r, ms));
      await route.fulfill({ contentType: "text/plain; charset=utf-8", body: "/* probe */" }).catch(() => {});
    });
    await instrument(page);
    await page.goto("/__thread-follow-assets");
    const t0 = await page.evaluate(() => {
      const t = performance.now();
      for (const f of ["/assets/Markdown-probe.js", "/assets/Markdown-probe.css"])
        void fetch(f).catch(() => {});
      return t;
    });
    // The first file in, the other not yet: not had.
    await page.waitForTimeout(700);
    let a = await assetTimes(page, "probe");
    expect(a.chunkFiles, "one of the two answered").toBe(1);
    expect(a.chunkEnd, "not had with one file").toBeNull();
    if (css === null) {
      await page.waitForTimeout(1500);
      a = await assetTimes(page, "probe");
      expect(a.chunkCss, "the CSS never answered").toBeNull();
      expect(a.chunkEnd, "never had with the JS alone").toBeNull();
      return;
    }
    await expect
      .poll(async () => (await assetTimes(page, "probe")).chunkEnd, { timeout: 10_000 })
      .not.toBeNull();
    a = await assetTimes(page, "probe");
    test.info().annotations.push({ type: "assets", description: JSON.stringify({ ...a, t0 }) });
    const later = js > css ? a.chunkJs! : a.chunkCss!;
    expect(a.chunkEnd, "the later file's end").toBe(later);
    expect(a.chunkEnd! - t0, "no earlier than the later file was sent (ms)").toBeGreaterThanOrEqual(
      Math.max(js, css),
    );
  });

/**
 * #344 — a 🔬 card's measure (`begin({ research: true })`): its message is `complete` from the start (the app's), ①
 * needs the card itself with its bottom edge in view, its stages are its card's `data-status`, its end the card `done`
 * with the summary text (outside the card) and the report card in the same answer. A page of its own: the card's
 * message inserted (the reference moment) — its card with it, or 600 ms later — and taken through stages, the thread
 * brought to its end after each; or left 300 px up for 700 ms in one stage, a stage skipped, done with no report, done
 * with no summary (text inside the card only), the summary 600 ms after done, the report before done.
 */
const CARD_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0}
[data-testid="thread"]{height:500px;width:420px;overflow-y:auto;overflow-anchor:none}
.msg{min-height:300px;border-bottom:1px solid #ccc}
.stage{height:120px}
</style></head><body>
<div data-testid="thread"><div class="col">
${Array.from({ length: 6 }, (_, i) => `<div class="msg">메시지 ${i + 1}</div>`).join("\n")}
</div></div>
<script>
const thread = document.querySelector('[data-testid="thread"]');
const end = () => (thread.scrollTop = thread.scrollHeight);
// Steps: [ms, status | null, parts?, away?] — parts: "summary" (the answer's text, after the card), "report" (its
// report card, last), "cardText" (text inside the card: not a summary). \`cardAt\`: the card drawn that long after
// its message.
window.card = (steps, cardAt = 0) => {
  const m = document.createElement("div");
  m.className = "msg assistant";
  m.dataset.testid = "assistant";
  m.dataset.status = "complete";
  m.id = "m-card";
  const card = document.createElement("div");
  card.dataset.testid = "research-card";
  document.querySelector(".col").append(m);
  const t0 = performance.now();
  const attach = () => {
    m.prepend(card);
    end();
  };
  if (cardAt > 0) setTimeout(attach, cardAt);
  else attach();
  end();
  for (const [ms, status, parts = [], away] of steps)
    setTimeout(() => {
      if (status) {
        card.dataset.status = status;
        card.append(Object.assign(document.createElement("div"), { className: "stage", textContent: status }));
      }
      for (const part of parts) {
        if (part === "summary")
          m.insertBefore(
            Object.assign(document.createElement("div"), { className: "md stage", textContent: "깊이 조사 보고서 요약" }),
            m.querySelector('[data-testid="artifact-card"]'),
          );
        else if (part === "cardText")
          card.append(Object.assign(document.createElement("div"), { className: "md", textContent: "카드 안의 글" }));
        else {
          const report = Object.assign(document.createElement("div"), { className: "stage", textContent: "보고서" });
          report.dataset.testid = "artifact-card";
          m.append(report);
        }
      }
      if (away) {
        thread.scrollTop -= 300;
        setTimeout(end, 700);
      } else end();
    }, Math.max(0, t0 + ms - performance.now()));
};
</script></body></html>`;

type Part = "summary" | "report" | "cardText";
type Step = [number, string | null, Part[]?, boolean?];
const ENDED: Part[] = ["summary", "report"];
const NEVER_OVER = "③ the card never seen done with its summary and report";
const CARD_CASES: {
  name: string;
  steps: Step[];
  problems: string[];
  done: boolean;
  /** The card drawn this long after its message (ms). */
  cardAt?: number;
  /** Its end seen no earlier than this (ms after the reference moment). */
  doneFrom?: number;
}[] = [
  {
    name: "계획·승인·조사·작성·끝",
    steps: [
      [0, "planning"],
      [300, "awaiting_approval"],
      [600, "researching"],
      [900, "writing"],
      [1200, "done", ENDED],
    ],
    problems: [],
    done: true,
  },
  {
    name: "조사 단계에서 300px 위에 700ms",
    steps: [
      [0, "planning"],
      [300, "awaiting_approval"],
      [600, "researching", [], true],
      [1500, "writing"],
      [1800, "done", ENDED],
    ],
    problems: ["② stage researching: not ≤ 80 px within 0.5 s"],
    done: true,
  },
  {
    name: "보고서 없는 끝",
    steps: [
      [0, "planning"],
      [300, "awaiting_approval"],
      [600, "researching"],
      [900, "done", ["summary"]],
    ],
    problems: [NEVER_OVER],
    done: false,
  },
  {
    name: "요약 없는 끝 — 카드 안의 글만",
    steps: [
      [0, "planning"],
      [300, "awaiting_approval"],
      [600, "researching"],
      [900, "done", ["report", "cardText"]],
    ],
    problems: [NEVER_OVER],
    done: false,
  },
  {
    name: "요약이 끝보다 600ms 늦게",
    steps: [
      [0, "planning"],
      [300, "awaiting_approval"],
      [600, "researching"],
      [900, "done", ["report"]],
      [1500, null, ["summary"]],
    ],
    problems: [],
    done: true,
    doneFrom: 1450,
  },
  {
    name: "보고서가 먼저, 끝은 나중",
    steps: [
      [0, "planning"],
      [300, "awaiting_approval"],
      [600, "researching", ["report"]],
      [1200, "done", ["summary"]],
    ],
    problems: [],
    done: true,
    doneFrom: 1150,
  },
  {
    name: "계획 확인·조사 단계를 건너뜀",
    steps: [
      [0, "planning"],
      [300, "done", ENDED],
    ],
    problems: ["② stage awaiting_approval never seen", "② no stage of the research seen"],
    done: true,
  },
  {
    name: "카드가 메시지보다 600ms 늦게",
    cardAt: 600,
    steps: [
      [600, "planning"],
      [900, "awaiting_approval"],
      [1200, "researching"],
      [1500, "writing"],
      [1800, "done", ENDED],
    ],
    problems: ["① not ≤ 80 px with the card's bottom edge in view within 0.5 s (null)"],
    done: true,
  },
];

for (const { name, steps, problems, done, cardAt, doneFrom } of CARD_CASES)
  test(`깊이 조사 카드 계측: ${name}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "the page's own probe: once");
    await page.route("**/__thread-follow-card", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: CARD_PAGE }),
    );
    await instrument(page);
    await page.goto("/__thread-follow-card");
    await thread(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__follow.threads.length))
      .toBeGreaterThan(0);
    await begin(page, { ref: "answer", research: true });
    await page.evaluate(
      ([s, at]) => (window as unknown as { card: (s: Step[], at: number) => void }).card(s, at),
      [steps, cardAt ?? 0] as const,
    );
    await page.waitForTimeout(steps.at(-1)![0] + 1600);
    const w = (await readWatch(page))!;
    test.info().annotations.push({ type: "research", description: JSON.stringify(w) });
    expect(w.done !== null, "its end seen").toBe(done);
    // The message's own `complete` never ended it: only the card done with its summary and report, in one frame.
    if (w.done !== null) {
      const doneStage = w.stages.find((st) => st.status === "done")!;
      expect(w.done - w.t0!).toBeGreaterThanOrEqual(doneStage.t - 1);
      if (doneFrom !== undefined)
        expect(w.done - w.t0!, "not before the last of the three").toBeGreaterThanOrEqual(doneFrom);
    }
    expect(researchProblems(w)).toEqual(problems);
  });
