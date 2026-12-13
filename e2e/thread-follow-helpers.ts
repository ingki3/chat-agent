import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { csrf, newConversation } from "./helpers.js";

/**
 * Measuring the thread's following (#279, spec v2 C1 ①–④) — shared by thread-follow*.spec.ts, chat.spec.ts and
 * meeting.spec.ts. Everything is recorded in the page, for every rendered frame, from before the request is made
 * (`instrument`, `followed`): the real moments (the Enter or the click that sent, the page's POST of the message, the
 * thread's first connection, the new answer's insertion, its completion) and the distance from the bottom in each frame
 * as painted. The user's own scrolling is real input here (a wheel, a touch, a key, a scrollbar drag): a move made by
 * code or by the browser never counts as the user's.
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
  /**
   * The reference moment for ①: the Enter (or 보내기 click) in the composer (`send`); the page's POST of a message to
   * `conv` (`post`: a send the page makes by itself — #141's queued one, a held one); the thread's first connection
   * (`thread`); the new answer inserted (`answer`); a click on `selector` (`click`).
   */
  ref: "send" | "post" | "thread" | "answer" | "click";
  /** The request's text: its bubble (the latest with this text) must have its bottom edge in view for ①. */
  text: string | null;
  /** For `send`: the bubble must be this request's (none of its keys an earlier bubble's). */
  fresh: boolean;
  /** Words whose first frame is recorded (②). */
  words: number[];
  /** For `click`: words counted from the answer's last word at the click (②). */
  wordsAfter: number[];
  /** An answer already shown to watch (its element id); otherwise the first one whose id is new. */
  answerId: string | null;
  /** For `post`: the conversation. */
  conv: string | null;
  /** For `click`: what is clicked. */
  selector: string | null;
};

type Watched = {
  t0: number | null;
  first: number | null;
  firstGap: number | null;
  at: Record<string, { t: number; gap: number }>;
  done: number | null;
  done2: number | null;
  jumps: number;
  frames: number;
  words: number[];
  unknown: { t: number; gap: number; bubbleIn: boolean; retryIn: boolean } | null;
  since: number | null;
  keyInPage: boolean;
};

/**
 * Installs the probe (before the page loads). It keeps, as `window.__follow`: the times the "↓ 맨 아래로" button was
 * added, the page's POSTs, the thread's connections — and a record of every rendered frame: taken in the frame's
 * animation callback, taken again by an observer of its own (created after the page's, so it is told after the page's
 * follower moved) in a frame where sizes changed, and counted at the next frame as the frame painted. `begin` sets what
 * one request is measured on — its moments are noted as they happen (the Enter, the click, the POST, the answer's
 * insertion and its completion). The reading place (C3·C4): `placeArm` before a move — the place is then taken at the
 * end of that move (the first `scrollend` after the user's last input) and followed in every frame from there, each
 * frame's deviation and word kept; `placeResult(n)` judges the frames up to and including the first one showing `n`
 * more words; `placeNow`/`placeStop` follow it from now until the frame painted last has been counted.
 */
export async function instrument(page: Page) {
  await page.addInitScript(() => {
    const now = () => performance.now();
    type Watch = {
      ref: string;
      text: string | null;
      fresh: boolean;
      words: number[];
      wordsAfter: number[];
      conv: string | null;
      selector: string | null;
      started: number;
      t0: number | null;
      usersBefore: Set<string>;
      answersBefore: Set<string>;
      answerId: string | null;
      first: number | null;
      firstGap: number | null;
      at: Record<string, { t: number; gap: number }>;
      doneAt: number | null;
      done2: number | null;
      frames: number;
      unknown: { t: number; gap: number; bubbleIn: boolean; retryIn: boolean } | null;
    };
    type Frame = {
      t: number;
      gap: number;
      bubbleIn: boolean;
      answerIn: boolean;
      word: number;
      unknown: { bubbleIn: boolean; retryIn: boolean } | null;
      place: number | null;
      placeWord: number;
    };
    type Place = {
      /** Armed: waiting for the move to end; on: followed from its end. */
      mode: "armed" | "on";
      /** The answer whose words count (null until the first answer not shown when armed). */
      answerId: string | null;
      before: Set<string>;
      el: Element | null;
      top: number;
      word0: number;
      startedAt: number;
      /** Each counted frame since: the answer's last word shown, the place's distance from where it was (px). */
      frames: [number, number][];
      /** Resolves once the frame painted when it was asked for has been counted. */
      stop: null | ((max: number) => void);
    };
    const S = {
      jumps: [] as number[],
      posts: [] as [number, string][],
      threads: [] as number[],
      watch: null as Watch | null,
      place: null as Place | null,
      /** When the user last gave an input (a key, the wheel, a touch, a mouse button, a drag). */
      lastInputAt: Number.NEGATIVE_INFINITY,
      /** S1: a send's key (`newKey`: `k-…`, an Idempotency-Key header's value) was ever in a piece's `data-key`. */
      keyInPage: false,
      // Placeholders, set below.
      begin: (() => {}) as (spec: Record<string, unknown>) => void,
      placeArm: (() => {}) as (answerId: string | null) => void,
      placeNow: () => {},
      placeMode: () => null as string | null,
      placeResult: (() => null) as (n: number) => unknown,
      placeStop: () => Promise.resolve(null) as Promise<number | null>,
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
        if (method === "POST") {
          S.posts.push([now(), new URL(url, location.href).pathname]);
          moments();
        }
      } catch {
        /* the page's request goes on regardless */
      }
      return fetch0.call(this, input, init);
    };
    const keysOf = (el: Element) => (el.getAttribute("data-key") ?? "").split(" ").filter(Boolean);
    const textOf = (u: Element) => (u.querySelector(".bubble")?.textContent ?? "").trim();
    const lastWordIn = (el: Element) =>
      Math.max(0, ...[...(el.textContent ?? "").matchAll(/단어(\d+)/g)].map((m) => Number(m[1])));
    const answerOf = (w: Watch) => (w.answerId ? document.getElementById(w.answerId) : null);
    const inside = (el: Element, tb: DOMRect, whole: boolean) => {
      const r = el.getBoundingClientRect();
      return whole ? r.bottom <= tb.bottom + 1 && r.bottom >= tb.top : r.top < tb.bottom && r.bottom > tb.top;
    };
    let thread: Element | null = null;
    let ro: ResizeObserver | null = null;
    /** This frame's record, until the next frame counts it. */
    let pending: Frame | null = null;
    /** The answer a reading place counts the words of: the one named, or the first not shown when it was armed. */
    const placeAnswer = (p: Place) => {
      if (p.answerId) return document.getElementById(p.answerId);
      const a = [...document.querySelectorAll('[data-testid="assistant"]')].find(
        (el) => el.id && !p.before.has(el.id),
      );
      if (a) p.answerId = a.id;
      return a ?? null;
    };
    /** From here: the message shown at the thread's top, where it is, the words its answer shows. */
    const startPlace = (p: Place) => {
      const tb = thread?.getBoundingClientRect();
      const el = tb
        ? ([...thread!.querySelectorAll(".msg")].find((m) => m.getBoundingClientRect().bottom > tb.top + 4) ??
          null)
        : null;
      const a = placeAnswer(p);
      p.el = el;
      p.top = el ? el.getBoundingClientRect().top : 0;
      p.word0 = a ? lastWordIn(a) : 0;
      p.frames = [];
      p.mode = "on";
      p.startedAt = now();
    };
    /** A move ended: the first end after the user's last input is where the reading place starts (again). */
    const onScrollEnd = () => {
      const p = S.place;
      if (!p || p.stop) return;
      if (p.mode === "armed" || p.startedAt < S.lastInputAt) startPlace(p);
    };
    const attach = () => {
      const t = document.querySelector('[data-testid="thread"]');
      if (t === thread) return;
      thread?.removeEventListener("scrollend", onScrollEnd);
      thread = t;
      ro?.disconnect();
      ro = null;
      if (!t) return;
      t.addEventListener("scrollend", onScrollEnd);
      S.threads.push(now());
      // Made after the page's own observer of the thread: in every frame it is told after the page's follower moved.
      ro = new ResizeObserver(() => {
        pending = look();
      });
      ro.observe(t);
      const col = t.querySelector(".col");
      if (col) ro.observe(col);
    };
    /** The request's moments as they happen: its new answer (by id) and its insertion, its completion, a POST, the thread. */
    const moments = () => {
      const w = S.watch;
      if (!w) return;
      if (!w.answerId) {
        const a = [...document.querySelectorAll('[data-testid="assistant"]')].find(
          (el) => el.id && !w.answersBefore.has(el.id),
        );
        if (a) {
          w.answerId = a.id;
          if (w.ref === "answer" && w.t0 === null) w.t0 = now();
        }
      }
      if (w.t0 === null && w.ref === "post")
        w.t0 =
          S.posts.find(
            ([at, path]) => at >= w.started && path === `/api/conversations/${w.conv}/messages`,
          )?.[0] ?? null;
      if (w.t0 === null && w.ref === "thread") w.t0 = S.threads.find((at) => at >= w.started) ?? null;
      if (w.doneAt === null && answerOf(w)?.getAttribute("data-status") === "complete") w.doneAt = now();
    };
    new MutationObserver((records) => {
      for (const r of records)
        for (const n of r.addedNodes)
          if (n instanceof Element && (n.matches(".jump") || n.querySelector(".jump"))) S.jumps.push(now());
      attach();
      moments();
    }).observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
    // The user's inputs, whatever they are on (a move of theirs ends after the last one).
    const input = () => {
      S.lastInputAt = now();
    };
    for (const type of [
      "keydown",
      "wheel",
      "touchstart",
      "touchmove",
      "touchend",
      "pointerdown",
      "pointerup",
    ])
      document.addEventListener(type, input, { capture: true, passive: true });
    document.addEventListener(
      "pointermove",
      (e) => {
        if ((e as PointerEvent).buttons) input();
      },
      { capture: true, passive: true },
    );
    // The user's own moments: the Enter in the composer, a click (보내기, or what `begin` names).
    document.addEventListener(
      "keydown",
      (e) => {
        const w = S.watch;
        const el = e.target as Element | null;
        const enter = e.key === "Enter" && !e.shiftKey && !e.isComposing;
        if (w?.ref === "send" && w.t0 === null && enter && el?.id === "composer-input") w.t0 = now();
      },
      { capture: true },
    );
    document.addEventListener(
      "click",
      (e) => {
        const w = S.watch;
        const el = e.target instanceof Element ? e.target : null;
        if (!w || w.t0 !== null || !el) return;
        const button = el.closest("button");
        if (w.ref === "send" && button?.closest(".composer") && button.textContent?.trim() === "보내기")
          w.t0 = now();
        if (w.ref === "click" && w.selector && el.closest(w.selector)) {
          w.t0 = now();
          // ② counted from the words the answer showed at the click — only when asked so (`wordsAfter`).
          if (w.wordsAfter.length) {
            const a = answerOf(w);
            const base = a ? lastWordIn(a) : 0;
            w.words = w.wordsAfter.map((n) => base + n);
          }
        }
      },
      { capture: true },
    );
    const bubbleOf = (w: Watch) => {
      if (!w.text || !thread) return null;
      const all = [...thread.querySelectorAll('[data-testid="user-message"]')].filter(
        (u) => textOf(u) === w.text && (!w.fresh || !keysOf(u).some((k) => w.usersBefore.has(k))),
      );
      return all.at(-1) ?? null;
    };
    /** The thread as it is now. */
    const look = (): Frame | null => {
      if (!thread || !thread.isConnected) return null;
      const th = thread as HTMLElement;
      const tb = th.getBoundingClientRect();
      const f: Frame = {
        t: now(),
        gap: th.scrollHeight - th.scrollTop - th.clientHeight,
        bubbleIn: false,
        answerIn: false,
        word: 0,
        unknown: null,
        place: null,
        placeWord: 0,
      };
      if ([...th.querySelectorAll("[data-key]")].some((el) => keysOf(el).some((k) => k.startsWith("k-"))))
        S.keyInPage = true;
      const w = S.watch;
      if (w) {
        const b = bubbleOf(w);
        f.bubbleIn = !!b && inside(b, tb, true);
        const a = answerOf(w);
        f.answerIn = !!a && inside(a, tb, false);
        f.word = a ? lastWordIn(a) : 0;
        const u = th.querySelector('[data-testid="send-unknown"]');
        if (u) {
          const bubble = u.closest('[data-testid="user-message"]');
          const retry = u.querySelector("button");
          f.unknown = {
            bubbleIn: !!bubble && inside(bubble, tb, true),
            retryIn: !!retry && inside(retry, tb, true),
          };
        }
      }
      const p = S.place;
      if (p?.mode === "on") {
        f.place = p.el?.isConnected ? Math.abs(p.el.getBoundingClientRect().top - p.top) : Infinity;
        const a = placeAnswer(p);
        f.placeWord = a ? lastWordIn(a) : 0;
      }
      return f;
    };
    /** A frame as painted. */
    const count = (f: Frame) => {
      const p = S.place;
      // Only frames taken since the place was (re)taken: one taken before measured against the place before.
      if (p?.mode === "on" && f.place !== null && f.t >= p.startedAt) {
        p.frames.push([f.placeWord, f.place]);
        if (p.stop) {
          p.stop(Math.max(0, ...p.frames.map(([, d]) => d)));
          S.place = null;
        }
      }
      const w = S.watch;
      if (!w) return;
      w.frames++;
      if (w.t0 === null || f.t < w.t0) return;
      const since = f.t - w.t0;
      // ① within 0.5 s: ≤ 80 px from the bottom, the request's bubble's bottom edge (or the new answer) in view.
      if (w.first === null && since <= 500 && f.gap <= 80) {
        const ok = w.ref === "answer" ? f.answerIn : w.text ? f.bubbleIn : true;
        if (ok) {
          w.first = since;
          w.firstGap = f.gap;
        }
      }
      // ② the frame where each word first shows.
      for (const n of w.words) if (!w.at[n] && f.word >= n) w.at[n] = { t: since, gap: f.gap };
      // ③ the first frame ≤ 2 px from the answer's completion on.
      if (w.doneAt !== null && w.done2 === null && f.t >= w.doneAt && f.gap <= 2) w.done2 = f.t - w.doneAt;
      // C2c: the first frame showing that the send was not confirmed.
      if (f.unknown && !w.unknown) w.unknown = { t: since, gap: f.gap, ...f.unknown };
    };
    const loop = () => {
      if (pending) count(pending);
      pending = look();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    S.begin = (spec) => {
      const s = spec as unknown as WatchSpec & Record<string, unknown>;
      S.watch = {
        ...s,
        started: now(),
        t0: null,
        usersBefore: new Set(
          [...document.querySelectorAll('[data-testid="user-message"]')].flatMap((u) => keysOf(u)),
        ),
        answersBefore: new Set(
          [...document.querySelectorAll('[data-testid="assistant"]')].map((a) => a.id).filter(Boolean),
        ),
        answerId: s.answerId,
        first: null,
        firstGap: null,
        at: {},
        doneAt: null,
        done2: null,
        frames: 0,
        unknown: null,
      };
      // A frame taken before this request is not its own.
      pending = null;
    };
    S.result = () => {
      const w = S.watch;
      if (!w) return null;
      return {
        t0: w.t0,
        first: w.first,
        firstGap: w.firstGap,
        at: w.at,
        done: w.doneAt,
        done2: w.done2,
        frames: w.frames,
        words: w.words,
        unknown: w.unknown,
        jumps: w.t0 === null ? -1 : S.jumps.filter((at) => at >= (w.t0 as number)).length,
        /** ms since the reference moment, now (① is decided once it is past 500). */
        since: w.t0 === null ? null : now() - w.t0,
        keyInPage: S.keyInPage,
      };
    };
    S.placeArm = (answerId) => {
      S.place = {
        mode: "armed",
        answerId,
        before: new Set(
          [...document.querySelectorAll('[data-testid="assistant"]')].map((a) => a.id).filter(Boolean),
        ),
        el: null,
        top: 0,
        word0: 0,
        startedAt: Number.NEGATIVE_INFINITY,
        frames: [],
        stop: null,
      };
    };
    S.placeNow = () => {
      S.placeArm(null);
      startPlace(S.place!);
    };
    S.placeMode = () => S.place?.mode ?? null;
    S.placeResult = (n) => {
      const p = S.place;
      if (p?.mode !== "on") return null;
      const target = p.word0 + n;
      const i = p.frames.findIndex(([word]) => word >= target);
      if (i < 0) return null;
      const upto = p.frames.slice(0, i + 1);
      return { max: Math.max(0, ...upto.map(([, d]) => d)), word0: p.word0, target, frames: upto.length };
    };
    S.placeStop = () =>
      new Promise((resolve) => {
        const p = S.place;
        if (p?.mode !== "on") return resolve(null);
        p.stop = resolve;
      });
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
export const readWatch = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __follow: { result: () => unknown } }).__follow.result() as Watched | null,
  );

/** Starts measuring one request (see `WatchSpec`) — before what makes it. */
export async function begin(
  page: Page,
  o: {
    ref: WatchSpec["ref"];
    text?: string;
    words?: number[];
    wordsAfter?: number[];
    answerId?: string;
    conv?: string;
    selector?: string;
  },
) {
  const spec: WatchSpec = {
    ref: o.ref,
    text: o.text?.trim() ?? null,
    fresh: o.ref === "send",
    words: o.words ?? [],
    wordsAfter: o.wordsAfter ?? [],
    answerId: o.answerId ?? null,
    conv: o.conv ?? null,
    selector: o.selector ?? null,
  };
  expect(spec.ref !== "post" || !!spec.conv, "a POST is the conversation's").toBe(true);
  expect(spec.ref !== "click" || !!spec.selector, "a click on what").toBe(true);
  await page.evaluate(
    (s) => (window as unknown as { __follow: { begin: (s: unknown) => void } }).__follow.begin(s),
    spec,
  );
}

/**
 * One request measured on its own answer (spec C1 ①–④), from the page's own record: `begin` before the action, then
 * `act`. ① within 0.5 s of the reference moment (`ref`, see `WatchSpec`) ≤ 80 px from the bottom with the request's
 * bubble's bottom edge in view (or, `answer`, the new answer in view); ② in the frame where each of the words first
 * shows, ≤ 80 px; ③ within 1 s of the answer's completion, ≤ 2 px; ④ "↓ 맨 아래로" added 0 times from the reference
 * moment. The run is settled before returning.
 */
export async function followed(
  page: Page,
  id: () => string,
  act: () => Promise<void>,
  o: Parameters<typeof begin>[1],
): Promise<Followed> {
  await begin(page, o);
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
  // S1: no send's key (a request header's value) in the page, in any frame so far.
  expect(w.keyInPage, "a send's key in a data-key").toBe(false);
  // ② on every word asked for (counted from the click when `wordsAfter`): none ever dropped from the list.
  expect(w.words.length, "② the words measured").toBe(o.wordsAfter?.length || o.words?.length || 0);
  expect(
    w.first,
    "① ≤ 80 px with the request (or the answer) in view, ms after the reference moment",
  ).not.toBeNull();
  expect(w.first!).toBeLessThanOrEqual(500);
  for (const n of w.words) {
    expect(w.at[n], `② 단어${n} seen`).toBeDefined();
    expect(w.at[n]!.gap, `② 단어${n}: px from the bottom in its frame`).toBeLessThanOrEqual(80);
  }
  expect(w.done2, "③ ms from completion to ≤ 2 px").not.toBeNull();
  expect(w.done2!).toBeLessThanOrEqual(1000);
  expect(w.jumps, "④ times ↓ 맨 아래로 was added").toBe(0);
  await settled(page, id());
  return w;
}

type Probe = {
  placeArm: (answerId: string | null) => void;
  placeNow: () => void;
  placeMode: () => string | null;
  placeResult: (n: number) => { max: number; word0: number; target: number; frames: number } | null;
  placeStop: () => Promise<number | null>;
};
/**
 * C3·C4b: the reading place after a move — armed before it (an input of the user's, or a click that has the page move
 * the thread). `over(n)`: the largest move (px) of the message shown at the thread's top, from the frame where the move
 * ended (the first `scrollend` after the user's last input) through the first frame showing `n` more words of `answerId`
 * (none: the first answer not shown yet when armed), every frame between them included — all counted in the page.
 */
export async function readingPlace(page: Page, answerId: string | null = null) {
  await page.evaluate((a) => (window as unknown as { __follow: Probe }).__follow.placeArm(a), answerId);
  return {
    over: async (n: number) => {
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __follow: Probe }).__follow.placeMode()), {
          message: "the move never ended (no scrollend after the last input)",
        })
        .toBe("on");
      await expect
        .poll(
          () =>
            page.evaluate(
              (k) => (window as unknown as { __follow: Probe }).__follow.placeResult(k) !== null,
              n,
            ),
          { timeout: 20_000, message: `${n} more words never shown` },
        )
        .toBe(true);
      return (await page.evaluate(
        (k) => (window as unknown as { __follow: Probe }).__follow.placeResult(k),
        n,
      ))!;
    },
  };
}

/** C4a: the reading place from now — `end()` once the frame painted last has been counted (its largest move, px). */
export async function placeStart(page: Page) {
  await page.evaluate(() => (window as unknown as { __follow: Probe }).__follow.placeNow());
  return {
    end: () => page.evaluate(() => (window as unknown as { __follow: Probe }).__follow.placeStop()),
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

/**
 * C3 once the user is up there: from the end of their scroll through 50 more words, the reading place's largest move
 * ≤ 2 px (`readingPlace`, armed before the scroll), the button shown; back by the button, the answer followed again —
 * ①–④ from the click, ② at 50 and 100 words after the last one shown at the click.
 */
export async function readUpThenBack(
  page: Page,
  id: string,
  reply: Locator,
  place: Awaited<ReturnType<typeof readingPlace>>,
) {
  const r = await place.over(50);
  test.info().annotations.push({ type: "reading place", description: JSON.stringify(r) });
  expect(
    r.max,
    "reading place's largest move from the end of the scroll through 50 more words (px)",
  ).toBeLessThanOrEqual(2);
  await expect(jumpButton(page)).toBeVisible();
  await followed(
    page,
    () => id,
    () => jumpButton(page).click(),
    {
      ref: "click",
      selector: ".jump button",
      answerId: (await reply.getAttribute("id"))!,
      wordsAfter: [50, 100],
    },
  );
}
