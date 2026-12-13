import { expect, test, type Page } from "@playwright/test";
import { dragScrollbarUp, instrument, pageUp, readingPlace, thread } from "./thread-follow-helpers.js";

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
