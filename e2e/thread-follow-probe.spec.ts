import { expect, test, type Page } from "@playwright/test";
import {
  SHAPE,
  TARGET,
  answersAbove,
  assetTimes,
  begin,
  closingFrame,
  dragScrollbarUp,
  firstInputAt,
  frameAfter,
  instrument,
  logSince,
  pageNow,
  pageUp,
  placeStart,
  plainPartsIn,
  readingPlace,
  readWatch,
  researchProblems,
  seedShape,
  seedShapeProblems,
  targetVerdict,
  targetWindow,
  thread,
  touchUp,
  waitFromList,
  wheelUp,
  type Logged,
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
 * however little of it is below the edge, so its first word is the place (not the first word of the line under it).
 * Lines of words, each a block of its own, the edge through line 20 — 8 px of its 24 above the edge, or all of it but
 * its first word's last 0.25 px (the scroll to a whole pixel, the rest by a transform of the content); then only that
 * line moved 30 px (a transform: the lines under it stay) — it reads 30 px — or only the line under it — it reads ≤ 2 px.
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

for (const cut of ["8px", "0.25px"] as const)
  for (const moved of ["edge", "under"] as const)
    test(`읽던 자리 계측, 글 단위: 위쪽 끝에 걸친 줄(${cut === "8px" ? "줄의 8px가 위" : "단어의 0.25px만 아래"}) — ${moved === "edge" ? "그 줄만 움직이면 잰다" : "아래 줄만 움직이면 그대로"}`, async ({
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
      // The edge through line 20 (its words 단어96–단어100).
      const at = await thread(page).evaluate((el, how) => {
        const edge = () => el.getBoundingClientRect().top;
        const lines = el.querySelectorAll<HTMLElement>(".line");
        // A line's first word, its own text range (단어96: 4 characters; 단어101 too).
        const first = (line: HTMLElement) => {
          const r = document.createRange();
          r.setStart(line.firstChild!, 0);
          r.setEnd(line.firstChild!, 4);
          return r.getBoundingClientRect();
        };
        const line = lines[19]!;
        if (how === "8px") el.scrollTop = line.offsetTop + 8;
        else {
          const bottom = first(line).bottom - edge() + el.scrollTop;
          const whole = Math.ceil(bottom - 0.25);
          el.scrollTop = whole;
          el.querySelector<HTMLElement>(".col")!.style.transform = `translateY(${whole + 0.25 - bottom}px)`;
        }
        return {
          lineTop: line.getBoundingClientRect().top - edge(),
          wordBottom: first(line).bottom - edge(),
          nextTop: first(lines[20]!).top - edge(),
        };
      }, cut);
      test.info().annotations.push({ type: "cut", description: JSON.stringify(at) });
      if (cut === "8px") expect(at.lineTop, "line 20's top above the edge (px)").toBeCloseTo(-8, 0);
      else {
        expect(at.wordBottom, "단어96's bottom just under the edge (px)").toBeGreaterThan(0);
        expect(at.wordBottom).toBeLessThan(0.5);
      }
      expect(at.nextTop, "the next line's first word under the edge (px)").toBeGreaterThan(0);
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
        else if (part === "head" || part === "plain")
          // #366's card message: its markdown line, then the 요약 미리보기 as a text part marked plain (\`.md.plain\`).
          m.insertBefore(
            Object.assign(document.createElement("div"), part === "head"
              ? { className: "md stage", textContent: "깊이 조사 보고서를 만들었어요 — 보고서 요약 (출처는 보고서에 있어요):" }
              : { className: "md plain stage", textContent: "요약 미리보기의 온전한 문장." }),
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

type Part = "summary" | "report" | "cardText" | "head" | "plain";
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
    name: "#366 꼴의 끝 — 머리 글·plain 요약 미리보기·보고서 카드가 한 번에",
    steps: [
      [0, "planning"],
      [300, "awaiting_approval"],
      [600, "researching"],
      [900, "done", ["head", "plain", "report"]],
    ],
    problems: [],
    done: true,
    doneFrom: 850,
  },
  {
    name: "plain 요약 미리보기만 카드 밖에 — 요약 글로 셈",
    steps: [
      [0, "planning"],
      [300, "awaiting_approval"],
      [600, "researching"],
      [900, "done", ["plain", "report"]],
    ],
    problems: [],
    done: true,
    doneFrom: 850,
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

/**
 * #358 C5 — the target's measure (`targetWindow`, `targetVerdict`), on a page of its own: a thread whose content after
 * the target can be cut, no follower; the link's move brings the target 100 px under the thread's top (far from the
 * end, or 50 px from it with the content after it cut), "↓ 맨 아래로" drawn a frame later (not when near). Then, from a
 * window of 1 s: kept still; the thread moved 14 px for one frame and back, 300 ms or 900 ms in; the button gone for one
 * frame; the button gone for one frame and, in another, the thread 50 px from its end (the content after it cut, the
 * target where it was).
 */
const TARGET_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0}
[data-testid="thread"]{height:500px;width:420px;overflow-y:auto;overflow-anchor:none}
.msg{min-height:300px;border-bottom:1px solid #ccc;box-sizing:border-box}
#filler{height:3000px}
</style></head><body>
<div data-testid="thread"><div class="col">
${Array.from({ length: 10 }, (_, i) => `<div class="msg">메시지 ${i + 1}</div>`).join("\n")}
<div class="msg" id="m-target">대상</div>
<div id="filler"></div>
</div></div>
<script>
const thread = document.querySelector('[data-testid="thread"]');
const target = document.getElementById("m-target");
const filler = document.getElementById("filler");
const button = (on) => {
  const b = document.querySelector(".jump");
  if (on && !b) document.body.append(Object.assign(document.createElement("div"), { className: "jump", textContent: "↓ 맨 아래로" }));
  if (!on && b) b.remove();
};
// One frame: changed in an animation frame (so painted), put back in the next.
const oneFrame = (change, back) => requestAnimationFrame(() => { change(); requestAnimationFrame(back); });
const later = (ms, f) => setTimeout(f, ms);
window.go = (kind) => {
  if (kind === "near") filler.style.height = "150px";
  thread.scrollTop = target.offsetTop - 100;
  if (kind !== "near") requestAnimationFrame(() => button(true));
  const move = () => oneFrame(() => (thread.scrollTop += 14), () => (thread.scrollTop -= 14));
  if (kind === "move") later(300, move);
  if (kind === "moveLate") later(900, move);
  if (kind === "noButton" || kind === "noButtonNear") later(300, () => oneFrame(() => button(false), () => button(true)));
  if (kind === "noButtonNear")
    later(600, () => oneFrame(() => (filler.style.height = "150px"), () => (filler.style.height = "3000px")));
};
</script></body></html>`;

const TARGET_CASES = [
  { kind: "stay", name: "그대로", far: true, problems: [] },
  { kind: "move", name: "한 프레임 14px 이동 후 복귀", far: true, problems: [TARGET.moved] },
  { kind: "moveLate", name: "창 후반 한 프레임 14px 이동 후 복귀", far: true, problems: [TARGET.moved] },
  { kind: "noButton", name: "버튼이 한 프레임 빠짐", far: true, problems: [TARGET.gone] },
  {
    kind: "noButtonNear",
    name: "버튼이 한 프레임 빠지고, 다른 프레임은 맨 아래 50px",
    far: true,
    problems: [TARGET.gone],
  },
  { kind: "near", name: "맨 아래 50px에서 들어옴 — 버튼 없어도 됨", far: false, problems: [] },
] as const;

for (const { kind, name, far, problems } of TARGET_CASES)
  test(`결과 링크 대상 계측: ${name}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "the page's own probe: once");
    await page.route("**/__thread-follow-target", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: TARGET_PAGE }),
    );
    await page.addInitScript(
      () => ((window as unknown as { __followTarget: string }).__followTarget = "m-target"),
    );
    await instrument(page);
    await page.goto("/__thread-follow-target");
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__follow.threads.length))
      .toBeGreaterThan(0);
    await page.evaluate((k) => (window as unknown as { go: (k: string) => void }).go(k), kind);
    await expect.poll(async () => (await logSince(page)).some((f) => f.targetIn)).toBe(true);
    const from = (await logSince(page)).find((f) => f.targetIn)!.t;
    await frameAfter(page, from + 1000);
    const win = targetWindow(await logSince(page), from + 1000);
    expect(win, "the window").not.toBeNull();
    const v = targetVerdict(win!);
    test.info().annotations.push({ type: "target", description: JSON.stringify(v) });
    expect(v.far, "far from the end as it came into view").toBe(far);
    expect(v.problems).toEqual(problems);
    if (kind === "move" || kind === "moveLate") {
      expect(v.max, "the one frame's move (px)").toBeGreaterThanOrEqual(13);
      expect(v.max).toBeLessThanOrEqual(15);
    }
  });

/** A synthetic C5 record (review round 2's): a frame every 16 ms from the target's coming into view, through 1 s. */
const record = (edit: (f: Logged, i: number) => void = () => {}): Logged[] =>
  Array.from({ length: 64 }, (_, i) => {
    const f: Logged = {
      t: 1000 + i * 16,
      gap: 900,
      jump: i > 0,
      plain: 0,
      answersIn: true,
      targetTop: 100,
      targetIn: true,
      textIn: false,
    };
    edit(f, i);
    return f;
  });
const RECORDS: { name: string; log: Logged[]; far: boolean; problems: string[] }[] = [
  { name: "그대로", log: record(), far: true, problems: [] },
  { name: "2px 이동", log: record((f, i) => i === 20 && (f.targetTop = 102)), far: true, problems: [] },
  {
    name: "한 프레임 14px 이동 후 복귀",
    log: record((f, i) => i === 20 && (f.targetTop = 114)),
    far: true,
    problems: [TARGET.moved],
  },
  {
    name: "창 후반 14px 이동 후 복귀",
    log: record((f, i) => i === 58 && (f.targetTop = 86)),
    far: true,
    problems: [TARGET.moved],
  },
  {
    name: "대상 요소 사라짐",
    log: record((f, i) => i === 30 && Object.assign(f, { targetTop: null, targetIn: false })),
    far: true,
    problems: [TARGET.out, TARGET.moved],
  },
  {
    name: "버튼 한 프레임 누락, 모든 프레임 80px 초과",
    log: record((f, i) => i === 30 && (f.jump = false)),
    far: true,
    problems: [TARGET.gone],
  },
  {
    name: "버튼 누락과 다른 프레임의 하단 거리 80px",
    log: record((f, i) => {
      if (i === 30) f.jump = false;
      if (i === 40) f.gap = 80;
    }),
    far: true,
    problems: [TARGET.gone],
  },
  {
    name: "버튼이 0.1초 넘게 늦음",
    log: record((f, i) => (f.jump = i > 8)),
    far: true,
    problems: [TARGET.late],
  },
  {
    name: "들어올 때 맨 아래 80px 이내 — 버튼 없어도 됨",
    log: record((f) => Object.assign(f, { gap: 60, jump: false })),
    far: false,
    problems: [],
  },
];

test("판정 함수: 결과 링크 대상(C5)의 합성 기록", () => {
  test.skip(test.info().project.name !== "desktop", "pure functions: once");
  for (const { name, log, far, problems } of RECORDS) {
    const win = targetWindow(log, log.at(-1)!.t);
    expect(win, name).not.toBeNull();
    const v = targetVerdict(win!);
    expect(v.far, `${name}: far`).toBe(far);
    expect(v.problems, name).toEqual(problems);
  }
});

test("판정 함수: 창 끝의 평문 대체는 그 프레임의 기록으로, 첫 표시 시간은 기록된 목록 응답에서만, 대화 모양은 끝난 답으로", () => {
  test.skip(test.info().project.name !== "desktop", "pure functions: once");
  const f = (t: number, plain: number): Logged => ({
    t,
    gap: 0,
    jump: false,
    plain,
    answersIn: true,
    targetTop: null,
    targetIn: false,
    textIn: false,
  });
  // Review round 2's record: four fallbacks still in the window's closing frame (2,108 ms), gone at 2,412 ms.
  expect(closingFrame([f(1500, 4), f(2108, 4), f(2412, 0)], 2100)?.plain).toBe(4);
  expect(closingFrame([f(1500, 4), f(2108, 0), f(2412, 0)], 2100)?.plain).toBe(0);
  expect(closingFrame([f(1500, 0)], 2100), "no frame at the window's end yet").toBeNull();
  // C8: nothing to measure from without the list's response recorded before the first display.
  expect(waitFromList(2110, null)).toBeNull();
  expect(waitFromList(180, 0)).toBeNull();
  expect(waitFromList(180, 250)).toBeNull();
  expect(waitFromList(2110, 100)).toBe(2010);
  // #242's text parts marked plain (drawn like the renderer's fallback): counted in a conversation's messages.
  expect(plainPartsIn([{ parts: [{ type: "text" }] }, { parts: [{ type: "research" }] }]), "none").toBe(0);
  expect(
    plainPartsIn([
      { parts: [{ type: "text" }] },
      {
        parts: [
          { type: "research" },
          { type: "text" },
          { type: "text", plain: true },
          { type: "artifact_ref" },
        ],
      },
    ]),
    "a 깊이 조사 card's 요약 미리보기",
  ).toBe(1);
  // The spec's conversation: finished answers counted, the last one finished.
  const shape = { top: 0, content: 4000, view: 600, answers: 4, finished: 4, last: 1500, lastFinished: true };
  expect(seedShapeProblems(shape)).toEqual([]);
  expect(seedShapeProblems({ ...shape, finished: 3, lastFinished: false })).toEqual([
    SHAPE.few,
    SHAPE.lastOpen,
  ]);
  expect(seedShapeProblems({ ...shape, content: 1100, last: 1100 })).toEqual([SHAPE.short, SHAPE.lastShort]);
});

/**
 * #358 C4·C6·C8 — the seeded conversation as drawn (`seedShape`): its answers counted by their `data-status` — four
 * finished, or three finished and one still on its way (the last).
 */
const shapePage = (last: string) => `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0}
[data-testid="thread"]{height:600px;width:420px;overflow-y:auto}
.msg{min-height:1300px;border-bottom:1px solid #ccc}
</style></head><body>
<div data-testid="thread"><div class="col">
${["complete", "complete", "complete", last]
  .map(
    (s, i) =>
      `<div class="msg assistant" data-testid="assistant" data-status="${s}" id="s-${i + 1}">답 ${i + 1}</div>`,
  )
  .join("\n")}
</div></div></body></html>`;

for (const last of ["complete", "streaming"] as const)
  test(`대화 모양 계측: 끝난 답 3개 뒤 마지막 답 ${last}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "the page's own probe: once");
    await page.route("**/__thread-follow-shape", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: shapePage(last) }),
    );
    await page.goto("/__thread-follow-shape");
    const s = await seedShape(page);
    test.info().annotations.push({ type: "shape", description: JSON.stringify(s) });
    expect(s.answers).toBe(4);
    expect(seedShapeProblems(s)).toEqual(last === "complete" ? [] : [SHAPE.few, SHAPE.lastOpen]);
  });

/**
 * #358 C4 — the move's input as the page had it (`firstInputAt`): its own wheel (desktop) or touchstart (a finger,
 * mobile), never the moment the test asked for it — here 300 ms before it does.
 */
test("입력 시각 계측: 페이지가 받은 첫 휠·touchstart", async ({ page }, info) => {
  await page.route("**/__thread-follow-input", (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: WORDS_PAGE }),
  );
  await instrument(page);
  await page.goto("/__thread-follow-input");
  await thread(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect
    .poll(() => page.evaluate(() => (window as unknown as Win).__follow.threads.length))
    .toBeGreaterThan(0);
  expect(await firstInputAt(page), "no input yet").toBeNull();
  const asked = await pageNow(page);
  await page.waitForTimeout(300);
  const mobile = info.project.name === "mobile";
  await (mobile ? touchUp(page, 200) : wheelUp(page, 200));
  // (A wheel reaches the page's listener a moment after the call returns: the browser scrolls first.)
  await expect.poll(() => firstInputAt(page), { message: "the input never reached the page" }).not.toBeNull();
  const first = await firstInputAt(page);
  test.info().annotations.push({ type: "input", description: JSON.stringify({ asked, first }) });
  expect(first?.type).toBe(mobile ? "touchstart" : "wheel");
  expect(first!.t - asked, "the page's own event, after the wait (ms)").toBeGreaterThanOrEqual(300);
});

/**
 * #358 C4 — a finger's `held` move: its place is taken in the page as it has the `touchend` (review round 3), before
 * anything else of that moment can move the thread. The words page, its thread moved by the page's own `touchend`
 * handler (after the probe's, in the same event — before the test's touch call has even returned) 14 px or not at all:
 * it reads 14 px, or ≤ 2 px.
 */
const TOUCH_PAGE = WORDS_PAGE.replace(
  "</script>",
  `thread.addEventListener("touchend", () => {
  if (window.moveOnTouchEnd) thread.scrollTop += window.moveOnTouchEnd;
});
</script>`,
);

for (const moved of [0, 14] as const)
  test(`읽던 자리 계측, 손가락: 뗀 순간에 ${moved ? "페이지가 14px 옮기면 잰다" : "그대로면 그대로"}`, async ({
    page,
  }, info) => {
    test.skip(info.project.name !== "mobile", "a finger: the mobile project");
    await page.route("**/__thread-follow-touch", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: TOUCH_PAGE }),
    );
    await instrument(page);
    await page.goto("/__thread-follow-touch");
    await thread(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__follow.threads.length))
      .toBeGreaterThan(0);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.evaluate(
      (px) => ((window as unknown as { moveOnTouchEnd: number }).moveOnTouchEnd = px),
      moved,
    );
    const place = await readingPlace(page, null, "word");
    await place.move(() => touchUp(page, 200), "held");
    const endedBy = await page.evaluate(
      () => (window as unknown as { __follow: { place: { endedBy: string | null } } }).__follow.place.endedBy,
    );
    expect(endedBy, "the place taken as the page had the finger's end").toBe("touchend");
    const endedAt = await place.endedAt();
    const r = await place.until(endedAt + 500);
    test.info().annotations.push({ type: "reading place", description: JSON.stringify(r) });
    expect(r.word, "a word at the top where the finger let go").not.toBeNull();
    if (moved) {
      expect(r.max, "moved by the page as the finger let go (px)").toBeGreaterThanOrEqual(12);
      expect(r.max).toBeLessThanOrEqual(16);
    } else expect(r.max, "kept still (px)").toBeLessThanOrEqual(2);
  });

/**
 * #344 ④ — "↓ 맨 아래로" added after the request's reference event (its answer inserted, its thread attached) counts in
 * the order the page had the changes (review round 3): one batch of DOM changes is told at once, after all of it. On a
 * page of its own: the answer (or the thread) and the button added in one task — the button after it counts, the
 * button before it does not — and a button already there before does not.
 */
const JUMP_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0}
[data-testid="thread"]{height:400px;width:420px;overflow-y:auto}
.msg{min-height:200px}
</style></head><body><div id="root"></div>
<script>
const root = document.getElementById("root");
const make = {
  thread: () => {
    const t = document.createElement("div");
    t.dataset.testid = "thread";
    t.innerHTML = '<div class="col"><div class="msg">메시지</div></div>';
    root.append(t);
  },
  answer: () => {
    const m = Object.assign(document.createElement("div"), { className: "msg assistant", id: "m-new", textContent: "새 답" });
    m.dataset.testid = "assistant";
    document.querySelector('[data-testid="thread"] .col').append(m);
  },
  button: () => document.body.append(Object.assign(document.createElement("div"), { className: "jump", textContent: "↓ 맨 아래로" })),
};
// Each in turn, in one task: one batch of DOM changes.
window.add = (what) => { for (const w of what) make[w](); };
</script></body></html>`;

const JUMP_CASES = [
  {
    name: "답과 같은 묶음에서 답 뒤에 추가된 버튼",
    ref: "answer",
    before: ["thread"],
    add: ["answer", "button"],
    jumps: 1,
  },
  {
    name: "답과 같은 묶음에서 답 앞에 추가된 버튼",
    ref: "answer",
    before: ["thread"],
    add: ["button", "answer"],
    jumps: 0,
  },
  { name: "답보다 먼저 있던 버튼", ref: "answer", before: ["thread", "button"], add: ["answer"], jumps: 0 },
  {
    name: "스레드와 같은 묶음에서 스레드 뒤에 추가된 버튼",
    ref: "thread",
    before: [],
    add: ["thread", "button"],
    jumps: 1,
  },
  { name: "스레드보다 먼저 있던 버튼", ref: "thread", before: ["button"], add: ["thread"], jumps: 0 },
] as const;

for (const { name, ref, before, add, jumps } of JUMP_CASES)
  test(`버튼 추가 계측(④): ${name}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "the page's own probe: once");
    await page.route("**/__thread-follow-jump", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: JUMP_PAGE }),
    );
    await instrument(page);
    await page.goto("/__thread-follow-jump");
    const frames = () =>
      page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    if (before.length)
      await page.evaluate((b) => (window as unknown as { add: (w: string[]) => void }).add(b), [...before]);
    await frames();
    await begin(page, { ref });
    await page.evaluate((a) => (window as unknown as { add: (w: string[]) => void }).add(a), [...add]);
    await expect
      .poll(async () => (await readWatch(page))?.jumps ?? -1, { message: "no reference event" })
      .not.toBe(-1);
    await frames();
    const w = (await readWatch(page))!;
    test
      .info()
      .annotations.push({ type: "jumps", description: JSON.stringify({ t0: w.t0, jumps: w.jumps }) });
    expect(w.jumps, "buttons added after the reference event").toBe(jumps);
  });

/**
 * #344 ① — a 🔬 card's bottom edge in view exactly (review round 3): no part of a pixel past the thread's bottom edge.
 * The card's answer inserted and, in the same task, the thread moved so that the card's bottom edge is at the thread's
 * bottom edge or 0.75 px under it (a whole-pixel scroll, the rest by a transform of the content), 38 px of content under
 * it — the distance from the end ≤ 80 px — and left there: ① at once, or never.
 */
const EDGE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0}
[data-testid="thread"]{height:500px;width:420px;overflow-y:auto;overflow-anchor:none}
.msg{min-height:300px;border-bottom:1px solid #ccc;box-sizing:border-box}
.card{height:120px}
</style></head><body>
<div data-testid="thread"><div class="col">
${Array.from({ length: 6 }, (_, i) => `<div class="msg">메시지 ${i + 1}</div>`).join("\n")}
</div></div>
<script>
const thread = document.querySelector('[data-testid="thread"]');
const col = thread.querySelector(".col");
window.place = (beyond) => {
  const m = Object.assign(document.createElement("div"), { id: "m-card" });
  m.dataset.testid = "assistant";
  m.dataset.status = "complete";
  const card = Object.assign(document.createElement("div"), { className: "card" });
  card.dataset.testid = "research-card";
  card.dataset.status = "planning";
  m.append(card);
  col.append(m, Object.assign(document.createElement("div"), { style: "height:38px" }));
  const edge = thread.getBoundingClientRect().bottom;
  const bottom = card.getBoundingClientRect().bottom + thread.scrollTop;
  const whole = Math.ceil(bottom - edge - beyond);
  thread.scrollTop = whole;
  col.style.transform = "translateY(" + (whole + edge + beyond - bottom) + "px)";
  return { edge, bottom: card.getBoundingClientRect().bottom, gap: thread.scrollHeight - thread.scrollTop - thread.clientHeight };
};
</script></body></html>`;

for (const beyond of [0, 0.75] as const)
  test(`깊이 조사 카드 ① 계측: 카드 아래 끝이 스레드 아래 끝${beyond ? "보다 0.75px 아래 — 통과하지 않는다" : "과 같음 — 통과한다"}`, async ({
    page,
  }, info) => {
    test.skip(info.project.name !== "desktop", "the page's own probe: once");
    await page.route("**/__thread-follow-edge", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: EDGE_PAGE }),
    );
    await instrument(page);
    await page.goto("/__thread-follow-edge");
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Win).__follow.threads.length))
      .toBeGreaterThan(0);
    await begin(page, { ref: "answer", research: true });
    const at = await page.evaluate(
      (b) =>
        (window as unknown as { place: (b: number) => { edge: number; bottom: number; gap: number } }).place(
          b,
        ),
      beyond,
    );
    test.info().annotations.push({ type: "edge", description: JSON.stringify(at) });
    expect(at.bottom - at.edge, "the card's bottom edge past the thread's (px)").toBe(beyond);
    expect(at.gap, "px from the end").toBeLessThanOrEqual(80);
    await page.waitForTimeout(800);
    const w = (await readWatch(page))!;
    test.info().annotations.push({ type: "research", description: JSON.stringify(w) });
    if (beyond) expect(w.first, "① never (its bottom edge out of view)").toBeNull();
    else {
      expect(w.first, "① at once (its bottom edge on the thread's)").not.toBeNull();
      expect(w.first!).toBeLessThanOrEqual(500);
    }
  });

/**
 * #358 C5 — the finished answers above a result link's target (`answersAbove`), on a page of its own: three finished
 * and one on its way above it, two finished under it — three.
 */
const ABOVE_PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div data-testid="thread"><div class="col">
${[
  ["a-1", "complete"],
  ["a-2", "complete"],
  ["a-3", "streaming"],
  ["a-4", "complete"],
  ["m-target", "complete"],
  ["b-1", "complete"],
  ["b-2", "complete"],
]
  .map(
    ([id, s]) =>
      `<div class="msg assistant" data-testid="assistant" data-status="${s}" id="${id}">답 ${id}</div>`,
  )
  .join("\n")}
</div></div></body></html>`;

test("결과 링크 대상 위의 끝난 답 계측: 위에 끝난 답 3개와 진행 중 1개, 아래에 끝난 답 2개 — 3개", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "desktop", "the page's own probe: once");
  await page.route("**/__thread-follow-above", (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: ABOVE_PAGE }),
  );
  await page.goto("/__thread-follow-above");
  const above = await answersAbove(page, "m-target");
  test.info().annotations.push({ type: "above", description: JSON.stringify(above) });
  expect(above).toEqual({ answers: 4, finished: 3 });
});
