import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { csrf, newConversation } from "./helpers.js";

/**
 * Measuring the thread's following (#279, spec v2 C1 ①–④) — shared by thread-follow*.spec.ts, chat.spec.ts and
 * meeting.spec.ts. Everything is recorded in the page, frame by frame, from before the request is made (`instrument`,
 * `followed`): the real moments (the send, the thread's first connection, the new answer's insertion) and the distance
 * from the bottom in the rendered frame where each thing first shows. The user's own scrolling is real input here (a
 * wheel, a touch, a key, a scrollbar drag): a move made by code or by the browser never counts as the user's.
 */

export const box = (page: Page) => page.getByLabel("메시지 입력");
export const thread = (page: Page) => page.getByTestId("thread");
export const jumpButton = (page: Page) => page.getByRole("button", { name: "↓ 맨 아래로" });
/** px between the thread's bottom and the bottom of its content (scroll.ts `distance`). */
export const gap = (page: Page) =>
  thread(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
export const scrollTop = (page: Page) => thread(page).evaluate((el) => el.scrollTop);
/** The list read again the way the app does on returning to the tab (TanStack's focus manager). */
export const refocus = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));

/** What the in-page probe watches for one request (see `instrument`). */
type WatchSpec = {
  /** The reference moment for ①: the request's bubble inserted (`send`), the page's request (`post`), the thread's first connection (`thread`), the new answer inserted (`answer`), or the call itself (`act`). */
  ref: "send" | "post" | "thread" | "answer" | "act";
  /** The request's text: its bubble (the latest with this text) must have its bottom edge in view for ①. */
  text: string | null;
  /** For `send`: the bubble must be a new one (this request's, not an earlier one with the same text). */
  fresh: boolean;
  /** Words whose first frame is recorded (②). */
  words: number[];
  /** An answer already shown to watch (its id); otherwise the first new one. */
  answerId: string | null;
};

type Watched = {
  t0: number | null;
  first: number | null;
  firstGap: number | null;
  at: Record<string, { t: number; gap: number }>;
  done: { t: number; gap: number } | null;
  done2: number | null;
  jumps: number;
  frames: number;
};

/**
 * Installs the probe (before the page loads). It keeps, as `window.__follow`: the times the "↓ 맨 아래로" button was
 * added, the page's POSTs to a conversation (its real sends), the thread's connections, the insertion time of every
 * question bubble and answer — and measures the thread in every rendered frame: after the page's own resize observer
 * (its follower) where sizes changed (an observer of its own, created after the page's), two frames after a change
 * otherwise. `begin` sets what one request is measured on; `placeStart`/`placeEnd` follow one message's place on
 * screen (C3).
 */
export async function instrument(page: Page) {
  await page.addInitScript(() => {
    const now = () => performance.now();
    type El = Element & { __added?: number };
    const S = {
      jumps: [] as number[],
      posts: [] as [number, string][],
      threads: [] as number[],
      watch: null as null | Record<string, unknown>,
      place: null as null | { el: Element; top: number; max: number },
      // Placeholders, set below.
      begin: (() => {}) as (spec: Record<string, unknown>) => void,
      placeStart: () => {},
      placeEnd: () => null as number | null,
      result: () => null as unknown,
    };
    (window as unknown as { __follow: typeof S }).__follow = S;
    const fetch0 = window.fetch;
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      try {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = String(
          init?.method ?? (input instanceof Request ? input.method : "GET"),
        ).toUpperCase();
        if (method === "POST" && url.includes("/api/conversations/")) S.posts.push([now(), url]);
      } catch {
        /* the page's request goes on regardless */
      }
      return fetch0.call(this, input, init);
    };
    let thread: Element | null = null;
    let ro: ResizeObserver | null = null;
    let dirty = 0;
    const attach = () => {
      const t = document.querySelector('[data-testid="thread"]');
      if (t === thread) return;
      thread = t;
      ro?.disconnect();
      ro = null;
      if (!t) return;
      S.threads.push(now());
      // Made after the page's own observer of the thread: in every frame it is told after the page's follower moved.
      ro = new ResizeObserver(() => frame());
      ro.observe(t);
      const col = t.querySelector(".col");
      if (col) ro.observe(col);
    };
    const stamp = (n: Element) => {
      for (const el of [n, ...n.querySelectorAll('[data-testid="user-message"],[data-testid="assistant"]')]) {
        if (!el.matches('[data-testid="user-message"],[data-testid="assistant"]')) continue;
        const at = ((el as El).__added ??= now());
        // The reference moment, the instant it is inserted: this request's bubble, or the new answer.
        const w = S.watch as null | Watch;
        if (!w || w.t0 !== null) continue;
        if (
          w.ref === "send" &&
          el.matches('[data-testid="user-message"]') &&
          !w.usersBefore.has(el) &&
          textOf(el) === w.text
        )
          w.t0 = at;
        if (w.ref === "answer" && el.matches('[data-testid="assistant"]') && !w.answersBefore.has(el)) {
          w.t0 = at;
          w.answer = el;
        }
      }
    };
    new MutationObserver((records) => {
      dirty = 2;
      for (const r of records)
        for (const n of r.addedNodes)
          if (n instanceof Element) {
            if (n.matches(".jump") || n.querySelector(".jump")) S.jumps.push(now());
            stamp(n);
          }
      attach();
    }).observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
    const textOf = (u: Element) => (u.querySelector(".bubble")?.textContent ?? "").trim();
    const inside = (el: Element, tb: DOMRect, whole: boolean) => {
      const r = el.getBoundingClientRect();
      return whole ? r.bottom <= tb.bottom + 1 && r.bottom >= tb.top : r.top < tb.bottom && r.bottom > tb.top;
    };
    const frame = () => {
      dirty = 0;
      if (!thread || !thread.isConnected) return;
      const t = now();
      const th = thread as HTMLElement;
      const gapNow = th.scrollHeight - th.scrollTop - th.clientHeight;
      const tb = th.getBoundingClientRect();
      const p = S.place;
      if (p) {
        const dev = p.el.isConnected ? Math.abs(p.el.getBoundingClientRect().top - p.top) : Infinity;
        p.max = Math.max(p.max, dev);
      }
      const w = S.watch as null | (Record<string, unknown> & Watch);
      if (w) watchFrame(w, t, gapNow, tb);
    };
    type Watch = {
      ref: string;
      text: string | null;
      fresh: boolean;
      words: number[];
      started: number;
      t0: number | null;
      usersBefore: Set<Element>;
      answersBefore: Set<Element>;
      answer: Element | null;
      first: number | null;
      firstGap: number | null;
      at: Record<string, { t: number; gap: number }>;
      done: { t: number; gap: number } | null;
      done2: number | null;
      frames: number;
    };
    const bubbleOf = (w: Watch) => {
      if (!w.text || !thread) return null;
      const all = [...thread.querySelectorAll('[data-testid="user-message"]')].filter(
        (u) => textOf(u) === w.text && (!w.fresh || !w.usersBefore.has(u)),
      );
      return all.at(-1) ?? null;
    };
    const watchFrame = (w: Watch, t: number, gapNow: number, tb: DOMRect) => {
      w.frames++;
      if (!w.answer && thread)
        w.answer =
          [...thread.querySelectorAll('[data-testid="assistant"]')].find((a) => !w.answersBefore.has(a)) ??
          null;
      if (w.t0 === null) {
        if (w.ref === "post") w.t0 = S.posts.find(([at]) => at >= w.started)?.[0] ?? null;
        else if (w.ref === "thread") w.t0 = S.threads.find((at) => at >= w.started) ?? null;
      }
      if (w.t0 === null) return;
      const since = t - w.t0;
      // ① within 0.5 s: ≤ 80 px from the bottom, the request's bubble's bottom edge (or the new answer) in view.
      if (w.first === null && since <= 500 && gapNow <= 80) {
        const b = w.text ? bubbleOf(w) : null;
        const ok =
          w.ref === "answer"
            ? !!w.answer && inside(w.answer, tb, false)
            : w.text
              ? !!b && inside(b, tb, true)
              : true;
        if (ok) {
          w.first = since;
          w.firstGap = gapNow;
        }
      }
      if (!w.answer) return;
      // ② the frame where each word first shows.
      const text = w.answer.textContent ?? "";
      for (const n of w.words)
        if (!w.at[n] && new RegExp(`단어${n}(?![0-9])`).test(text)) w.at[n] = { t: since, gap: gapNow };
      // ③ complete, then ≤ 2 px.
      if (!w.done && w.answer.getAttribute("data-status") === "complete") w.done = { t: since, gap: gapNow };
      if (w.done && w.done2 === null && gapNow <= 2) w.done2 = since - w.done.t;
    };
    const loop = () => {
      if (dirty > 0) dirty--;
      else frame();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    S.begin = (spec) => {
      const s = spec as unknown as WatchSpec & Record<string, unknown>;
      const t = now();
      S.watch = {
        ...s,
        started: t,
        t0: s.ref === "act" ? t : null,
        usersBefore: new Set(document.querySelectorAll('[data-testid="user-message"]')),
        answersBefore: new Set(document.querySelectorAll('[data-testid="assistant"]')),
        answer: s.answerId ? document.getElementById(String(s.answerId)) : null,
        first: null,
        firstGap: null,
        at: {},
        done: null,
        done2: null,
        frames: 0,
      };
    };
    S.result = () => {
      const w = S.watch as null | Watch;
      if (!w) return null;
      return {
        t0: w.t0,
        first: w.first,
        firstGap: w.firstGap,
        at: w.at,
        done: w.done,
        done2: w.done2,
        frames: w.frames,
        jumps: w.t0 === null ? -1 : S.jumps.filter((at) => at >= (w.t0 as number)).length,
      };
    };
    S.placeStart = () => {
      if (!thread) return;
      const tb = thread.getBoundingClientRect();
      const el = [...thread.querySelectorAll(".msg")].find(
        (m) => m.getBoundingClientRect().bottom > tb.top + 4,
      );
      S.place = el ? { el, top: el.getBoundingClientRect().top, max: 0 } : null;
    };
    S.placeEnd = () => {
      const p = S.place;
      S.place = null;
      return p ? p.max : null;
    };
  });
}

/** The conversation has no run in progress (its last answer settled on the server). */
export async function runEnded(request: APIRequestContext, id: string) {
  await expect
    .poll(
      async () =>
        ((await (await request.get(`/api/conversations/${id}/active-run`)).json()) as { run: unknown }).run,
      { timeout: 30_000, intervals: [50, 100, 250] },
    )
    .toBeNull();
}

/** …and the page took the end in too: the composer offers 보내기 again. */
export async function settled(page: Page, id: string) {
  await runEnded(page.request, id);
  await expect(page.getByRole("button", { name: "■ 중지" })).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole("button", { name: "보내기" })).toBeVisible();
}

/** A message sent through the API, answered to its end. */
export async function post(request: APIRequestContext, baseURL: string, id: string, text: string) {
  const r = await request.post(`/api/conversations/${id}/messages`, {
    data: { text },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  await runEnded(request, id);
}

/** A conversation of three long answers (spec C1: at least twice the thread's height), made through the API. */
export async function seedConversation(page: Page, baseURL: string, title: string) {
  const c = await newConversation(page.request, baseURL, `${title} ${Date.now()}`);
  for (let i = 0; i < 3; i++) await post(page.request, baseURL, c.id, "/burst 300");
  return c;
}

/** Opens it and waits until it is shown, settled, at its end. */
export async function openSeeded(page: Page, id: string) {
  await page.goto(`/c/${id}`);
  await expect(page.getByTestId("assistant")).toHaveCount(3);
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete");
  await settled(page, id);
  expect(await thread(page).evaluate((el) => el.scrollHeight >= 2 * el.clientHeight)).toBe(true);
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(2);
}

export type Followed = NonNullable<Awaited<ReturnType<typeof readWatch>>>;
const readWatch = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __follow: { result: () => unknown } }).__follow.result() as Watched | null,
  );

/**
 * One request measured on its own answer (spec C1 ①–④), from the page's own record: `begin` before the action, then
 * `act`. ① within 0.5 s of the reference moment (`ref`, see `WatchSpec`) ≤ 80 px from the bottom with the request's
 * bubble's bottom edge in view (or, `answer`, the new answer in view); ② in the frame where each of `words` first
 * shows, ≤ 80 px; ③ within 1 s of the answer's completion, ≤ 2 px; ④ "↓ 맨 아래로" added 0 times from the reference
 * moment. The run is settled before returning.
 */
export async function followed(
  page: Page,
  id: () => string,
  act: () => Promise<void>,
  o: {
    ref: WatchSpec["ref"];
    text?: string;
    words?: number[];
    answerId?: string;
  },
): Promise<Followed> {
  const spec: WatchSpec = {
    ref: o.ref,
    text: o.text?.trim() ?? null,
    fresh: o.ref === "send",
    words: o.words ?? [],
    answerId: o.answerId ?? null,
  };
  await page.evaluate(
    (s) => (window as unknown as { __follow: { begin: (s: unknown) => void } }).__follow.begin(s),
    spec,
  );
  await act();
  await expect
    .poll(async () => (await readWatch(page))?.done ?? null, {
      timeout: 60_000,
      message: "the answer was never seen complete",
    })
    .not.toBeNull();
  // ③'s second.
  await page.waitForTimeout(1100);
  const w = (await readWatch(page))!;
  test.info().annotations.push({ type: "turn", description: JSON.stringify(w) });
  expect(w.t0, "the reference moment").not.toBeNull();
  expect(
    w.first,
    "① ≤ 80 px with the request (or the answer) in view, ms after the reference moment",
  ).not.toBeNull();
  expect(w.first!).toBeLessThanOrEqual(500);
  for (const n of spec.words) {
    expect(w.at[n], `② 단어${n} seen`).toBeDefined();
    expect(w.at[n]!.gap, `② 단어${n}: px from the bottom in its frame`).toBeLessThanOrEqual(80);
  }
  expect(w.done2, "③ ms from completion to ≤ 2 px").not.toBeNull();
  expect(w.done2!).toBeLessThanOrEqual(1000);
  expect(w.jumps, "④ times ↓ 맨 아래로 was added").toBe(0);
  await settled(page, id());
  return w;
}

/** C3: one message's place on screen, followed in every frame until `end` (its largest move, px). */
export async function placeStart(page: Page) {
  await page.evaluate(() =>
    (window as unknown as { __follow: { placeStart: () => void } }).__follow.placeStart(),
  );
  return {
    end: () =>
      page.evaluate(() =>
        (window as unknown as { __follow: { placeEnd: () => number | null } }).__follow.placeEnd(),
      ),
  };
}

/**
 * Waits until the thread has not scrolled for 400 ms (a wheel's, a key's or a fling's animation over — one that stalls
 * for a moment on a busy machine is not taken for over), at most 5 s.
 */
export async function still(page: Page) {
  await thread(page).evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        let quiet: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          el.removeEventListener("scroll", again);
          resolve();
        };
        const again = () => {
          clearTimeout(quiet);
          quiet = setTimeout(done, 400);
        };
        el.addEventListener("scroll", again, { passive: true });
        again();
        setTimeout(done, 5000);
      }),
  );
}

const center = async (page: Page) => {
  const t = (await thread(page).boundingBox())!;
  return { x: Math.round(t.x + t.width / 2), y: Math.round(t.y + t.height / 2) };
};

/** The user turns the mouse wheel over the thread (`px` > 0: up). */
export async function wheelUp(page: Page, px: number) {
  const c = await center(page);
  await page.mouse.move(c.x, c.y);
  await page.mouse.wheel(0, -px);
}

/**
 * The user drags the thread down with a finger (`px` > 0: the content goes down, the view up): touch events (start,
 * moves, end) as a touchscreen sends them, in strokes that stay inside the thread, the finger held still before it
 * lifts (no fling). CDP `Input.synthesizeScrollGesture` is not used: on Linux headless Chromium its touch gesture sends
 * a press and a release with no move in between and scrolls nothing (#279 PR #352 CI, checked in Playwright's 1.65 image).
 */
export async function touchUp(page: Page, px: number) {
  const t = (await thread(page).boundingBox())!;
  const x = Math.round(t.x + t.width / 2);
  const top = Math.round(t.y + 24);
  const span = Math.max(48, Math.round(t.height - 48));
  const cdp = await page.context().newCDPSession(page);
  try {
    for (let left = px; left > 0; left -= span - 16) {
      // Each stroke spends the touch slop (about 16 px) before it scrolls.
      const d = Math.min(left + 16, span);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: top }] });
      const steps = Math.max(4, Math.round(d / 24));
      for (let i = 1; i <= steps; i++) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y: top + Math.round((d * i) / steps) }],
        });
        await page.waitForTimeout(16);
      }
      await page.waitForTimeout(120);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
  } finally {
    await cdp.detach();
  }
}

/** The user scrolls up by about `px`: a finger on a phone, the wheel elsewhere. */
export const scrollUp = (page: Page, px: number, mobile: boolean) =>
  mobile ? touchUp(page, px) : wheelUp(page, px);

/** PageUp with the focus in the thread (a button of an earlier answer, focused without moving the thread). */
export async function pageUp(page: Page) {
  const focused = await thread(page).evaluate((el) => {
    const b = el.querySelector<HTMLElement>(".msg.assistant .actions button");
    b?.focus({ preventScroll: true });
    return !!b && document.activeElement === b && el.contains(document.activeElement);
  });
  expect(focused, "focus in the thread").toBe(true);
  await page.keyboard.press("PageUp");
}

/** The highest "단어N" an answer shows. */
export const lastWord = (reply: Locator) =>
  reply.evaluate((el) =>
    Math.max(0, ...[...(el.textContent ?? "").matchAll(/단어(\d+)/g)].map((m) => Number(m[1]))),
  );

/**
 * C3 once the user is up there: 50 more words while the same message's place is followed in every frame (its largest
 * move ≤ 2 px), the button shown; back by the button, the answer followed again — ①–④ from the press, ② at 50 and 100
 * more words.
 */
export async function readUpThenBack(page: Page, id: string, reply: Locator) {
  const place = await placeStart(page);
  const n = await lastWord(reply);
  await expect(reply).toContainText(`단어${n + 50}`, { timeout: 20_000 });
  expect(await place.end(), "reading place's largest move over 50 words (px)").toBeLessThanOrEqual(2);
  await expect(jumpButton(page)).toBeVisible();
  const m = await lastWord(reply);
  await followed(
    page,
    () => id,
    () => jumpButton(page).click(),
    {
      ref: "act",
      answerId: (await reply.getAttribute("id"))!,
      words: [m + 50, m + 100],
    },
  );
}
