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
  /**
   * A 🔬 깊이 조사 question (#344): the answer is its card — ① needs the card itself there with its bottom edge in view,
   * exactly (no part of a pixel past the thread's bottom edge; in the same frame as the distance; its message can be
   * drawn before it), ② is each change of the card's stage
   * (`data-status`), and the answer is over once that card is `done` with the summary text and the report card in the
   * same answer, in one frame (never its message's own `complete`, which it has from the start).
   */
  research: boolean;
};

/** A stage of a 🔬 card as seen: its `data-status`, when it first showed (ms after the reference moment) and how long
 * until a frame within 0.5 s of it was ≤ 80 px from the bottom (null: none was). */
export type Stage = { status: string; t: number; ok: number | null };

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
  research: boolean;
  stages: Stage[];
  /** The first frame from the reference moment with no "↓ 맨 아래로" (ms after it; null: none yet). */
  jumpGone: number | null;
};

/**
 * Installs the probe (before the page loads). It keeps, as `window.__follow`: the times the "↓ 맨 아래로" button was
 * added, the page's POSTs, the thread's connections — and a record of every rendered frame: taken in the frame's
 * animation callback, taken again by an observer of its own (created after the page's, so it is told after the page's
 * follower moved) in a frame where sizes changed, and counted at the next frame as the frame painted. `begin` sets what
 * one request is measured on — its moments are noted as they happen (the Enter, the click, the POST, the answer's
 * insertion and its completion). The reading place (C3·C4): `placeArm`, then a move up whose input is made between
 * `placeMove("start")` and `placeMove("end")` (the test's own input, or the click that has the page move the thread). The
 * place is the message shown at the thread's top where the move ended, and every frame from there is judged against it
 * — a move either way, whenever it comes; nothing after that point moves it. Where the move ended depends on how its
 * input ends: `held` (a drag or a finger held still before it lets go — the thread has caught up when it does) — the
 * thread as it is at the input's end, taken then (a finger's in the page itself, as it has the `touchend`); `scrolls`
 * (the wheel, a key, a jump — its scroll comes after the input returns, at once or animated) — the
 * frame where that scroll came to rest: from the input's end, the
 * frames once the thread has gone up from where the move began, up to the last one before the first frame that goes no
 * further up (the thread at the input's end, should it not go up within 2 s). `placeResult(n)` judges the frames up to
 * and including the first one showing `n` more words; `placeNow`/`placeStop` follow it from now until the frame painted
 * last has been counted.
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
      /** The reference event's place in the order of noted events (`order`): a button added after it counts for ④. */
      t0Order: number | null;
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
      research: boolean;
      stages: { status: string; t: number; ok: number | null }[];
      jumpGone: number | null;
    };
    /** A word of a message (`단어N` of the message with that id) and its line's top edge (px, the page) in a frame. */
    type WordAt = { msg: string; n: number; top: number };
    type Frame = {
      t: number;
      gap: number;
      bubbleIn: boolean;
      answerIn: boolean;
      word: number;
      unknown: { bubbleIn: boolean; retryIn: boolean } | null;
      place: number | null;
      placeWord: number;
      /** The thread's scroll position, its top edge, and — while a move's end is found — each message's top and bottom. */
      top: number;
      tbTop: number;
      msgs: [Element, number, number][] | null;
      /**
       * "↓ 맨 아래로" shown; a 🔬 answer's card (`research-card`) there with its bottom edge in view, the card's stage,
       * the answer's summary text (a text part drawn outside the card) and its report card (`artifact-card`).
       */
      jump: boolean;
      cardWhole: boolean;
      status: string | null;
      summary: boolean;
      report: boolean;
      /**
       * Plain-text fallbacks in the thread (`.md.plain` — the renderer's; a text part marked plain, #242's 요약 미리보기,
       * is drawn the same way: the renderer tests' conversations have none, `plainPartsOf`); an answer at least partly in
       * view.
       */
      plain: number;
      answersIn: boolean;
      /** The element `window.__followTarget` names: its top edge (px, the page), and whether it is in the thread's view. */
      targetTop: number | null;
      targetIn: boolean;
      /** A user's message whose text holds `window.__followText` is in the thread (its bubble on its way, or listed). */
      textIn: boolean;
      /**
       * While a move's end is found in words: the first word reaching below the thread's top edge in this frame, and
       * where each word that was such a first word in an earlier frame of the move is in this one (keyed `msg n`).
       */
      wordAt: WordAt | null;
      cands: Record<string, number> | null;
    };
    /** The thread at a moment: the time, its scroll position, the answer's last word shown, its top edge, its messages. */
    type Kept = {
      t: number;
      top: number;
      word: number;
      tbTop: number;
      msgs: [Element, number, number][];
      wordAt: WordAt | null;
      cands: Record<string, number>;
      jump: boolean;
    };
    type Place = {
      /** Armed: waiting for a move and its end; on: followed from where the move ended. */
      mode: "armed" | "on";
      /** What the place is (#358): the message at the thread's top (#279) or the word there (its line). */
      unit: "msg" | "word";
      /** The word, when that is the unit (null: none found where the move ended — the place then reads Infinity). */
      word: WordAt | null;
      /** How the move's input ends (see `instrument`). */
      ends: "held" | "scrolls";
      /** `scrolls`: the thread at the input's end, then each frame since, until the scroll came to rest (else null). */
      after: Kept[] | null;
      /** The scroll position when the move began; when its input was over (`placeMove("end")`). */
      fromTop: number;
      dueAt: number;
      /** The answer whose words count (null until the first answer not shown when armed). */
      answerId: string | null;
      before: Set<string>;
      el: Element | null;
      top: number;
      word0: number;
      startedAt: number;
      /**
       * Each counted frame since: the answer's last word shown, the place's distance from where it was (px), the frame's
       * time and whether "↓ 맨 아래로" showed in it.
       */
      frames: [number, number, number, boolean][];
      /** Resolves once the frame painted when it was asked for has been counted. */
      stop: null | ((max: number) => void);
      /** Word unit, while the move's end is found: every word that was the first at the thread's top in a kept frame. */
      cands: WordAt[];
      /** Between `placeMove("start")` and `placeMove("end")`: the move's input is being made. */
      moving: boolean;
      /**
       * `held` by a finger: the place was taken in the page as it had the input's end (`touchend` — before anything
       * else of that moment could move the thread); null: taken by `placeMove("end")`.
       */
      endedBy: string | null;
    };
    /** One painted frame of the page as a whole (#358): kept for the last minute or so. */
    type Logged = {
      t: number;
      gap: number;
      jump: boolean;
      plain: number;
      answersIn: boolean;
      targetTop: number | null;
      targetIn: boolean;
      textIn: boolean;
    };
    /**
     * The order of noted events (#344 review round 3): a batch of DOM changes is told at once, after all of it, so the
     * order of its records — not one time for all of them — says whether a button came after a request's answer or
     * thread.
     */
    let order = 0;
    const S = {
      /** Each "↓ 맨 아래로" added: when, and its place in the order of noted events. */
      jumps: [] as [number, number][],
      posts: [] as [number, string][],
      threads: [] as number[],
      watch: null as Watch | null,
      place: null as Place | null,
      /** S1: a send's key (`newKey`: `k-…`, an Idempotency-Key header's value) was ever in a piece's `data-key`. */
      keyInPage: false,
      /** Every painted frame (#358), oldest first. */
      log: [] as Logged[],
      /** The user's scrolling input as the page had it (#358 C4): each `wheel` and `touchstart` — when, which. */
      inputs: [] as [number, string][],
      now,
      // Placeholders, set below.
      begin: (() => {}) as (spec: Record<string, unknown>) => void,
      placeArm: (() => {}) as (answerId: string | null, unit?: "msg" | "word") => void,
      placeNow: (() => {}) as (unit?: "msg" | "word") => void,
      placeMove: (() => {}) as (phase: "start" | "end", ends?: "held" | "scrolls") => void,
      placeMode: () => null as string | null,
      placeResult: (() => null) as (n: number) => unknown,
      placeStop: () => Promise.resolve(null) as Promise<number | null>,
      /** The place's frames up to time `t` (page clock) — null until a frame at or after it has been counted. */
      placeUntil: (() => null) as (t: number) => unknown,
      result: () => null as unknown,
      /**
       * When the page had the renderer's chunk (`/assets/Markdown-*`: its .js and its .css both answered — the later
       * `responseEnd`; null while either has not, whichever came first) and the conversation's first page of messages
       * (its first `responseEnd`) — null for what it has not had.
       */
      assets: (() => null) as (conv: string) => unknown,
    };
    // Every request of the run is kept (the default buffer holds 250, a long page makes more).
    try {
      performance.setResourceTimingBufferSize(100_000);
    } catch {
      /* an old browser: the default buffer */
    }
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
    /**
     * Words (`단어N`, the fake runtime's) of a message, with their line's top and bottom edges — each from its own text
     * `Range`, in reading order.
     */
    const wordsOf = function* (m: Element) {
      const walker = document.createTreeWalker(m, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? "";
        if (!text.includes("단어")) continue;
        for (const match of text.matchAll(/단어(\d+)/g)) {
          const r = document.createRange();
          r.setStart(node, match.index);
          r.setEnd(node, match.index + match[0].length);
          const b = r.getBoundingClientRect();
          yield { n: Number(match[1]), top: b.top, bottom: b.bottom };
        }
      }
    };
    /**
     * The reading place in words now: the first word reaching below the thread's top edge — a line the edge cuts
     * through first (the one being read, however little of it is below the edge), else the first line under it — in the
     * first message reaching below it whose words do.
     */
    const wordAt = (th: Element): WordAt | null => {
      const tb = th.getBoundingClientRect();
      for (const m of th.querySelectorAll(".msg")) {
        if (m.getBoundingClientRect().bottom <= tb.top) continue;
        // Only a message known by its id (an answer) can be found again.
        if (!m.id) return null;
        for (const w of wordsOf(m)) if (w.bottom > tb.top) return { msg: m.id, n: w.n, top: w.top };
        // Only its padding below the edge: the next message's words.
      }
      return null;
    };
    /** Where that word is now (its line's top edge, px), found again in its message; null when it is not there. */
    const wordTop = (w: WordAt): number | null => {
      const m = document.getElementById(w.msg);
      if (!m) return null;
      for (const x of wordsOf(m)) if (x.n === w.n) return x.top;
      return null;
    };
    const wordKey = (w: WordAt) => `${w.msg} ${w.n}`;
    /** Word unit, while a move's end is found: this frame's first word, and where every candidate so far is now. */
    const candsNow = (p: Place, th: Element): { wordAt: WordAt | null; cands: Record<string, number> } => {
      const at = wordAt(th);
      if (at && !p.cands.some((c) => wordKey(c) === wordKey(at))) p.cands.push(at);
      const cands: Record<string, number> = {};
      for (const c of p.cands) {
        const top = wordTop(c);
        if (top !== null) cands[wordKey(c)] = top;
      }
      return { wordAt: at, cands };
    };
    const inside = (el: Element, tb: DOMRect, whole: boolean) => {
      const r = el.getBoundingClientRect();
      return whole ? r.bottom <= tb.bottom + 1 && r.bottom >= tb.top : r.top < tb.bottom && r.bottom > tb.top;
    };
    /** Its bottom edge in the thread's view, exactly — no pixel past the thread's bottom edge (a 🔬 card's ①). */
    const bottomIn = (el: Element, tb: DOMRect) => {
      const r = el.getBoundingClientRect();
      return r.bottom <= tb.bottom && r.bottom >= tb.top;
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
    /** The message shown at the thread's top now, and where. */
    const topMessage = (th: Element) => {
      const tb = th.getBoundingClientRect();
      const el =
        [...th.querySelectorAll(".msg")].find((m) => m.getBoundingClientRect().bottom > tb.top + 4) ?? null;
      return { el, top: el ? el.getBoundingClientRect().top : 0 };
    };
    /** From now (C4a): the message shown at the thread's top, where it is, the words its answer shows. */
    const startPlace = (p: Place) => {
      const ref = thread ? topMessage(thread) : { el: null, top: 0 };
      const a = placeAnswer(p);
      p.el = ref.el;
      p.top = ref.top;
      p.word = p.unit === "word" && thread ? wordAt(thread) : null;
      p.word0 = a ? lastWordIn(a) : 0;
      p.frames = [];
      p.mode = "on";
      p.after = null;
      p.startedAt = now();
    };
    /** Each message in the thread now, with its top and bottom edges. */
    const msgsOf = (th: Element) =>
      [...th.querySelectorAll(".msg")].map((m): [Element, number, number] => {
        const r = m.getBoundingClientRect();
        return [m, r.top, r.bottom];
      });
    /** The thread as it is now (a move's input has just ended). */
    const snapshot = (p: Place): Kept => {
      const th = thread as HTMLElement | null;
      const a = placeAnswer(p);
      const words = p.unit === "word" && th ? candsNow(p, th) : { wordAt: null, cands: {} };
      return {
        t: now(),
        top: th?.scrollTop ?? 0,
        word: a ? lastWordIn(a) : 0,
        tbTop: th ? th.getBoundingClientRect().top : 0,
        msgs: th ? msgsOf(th) : [],
        wordAt: words.wordAt,
        cands: words.cands,
        jump: !!document.querySelector(".jump"),
      };
    };
    /**
     * The place, where the move ended (`kept[end]`): the message shown at the thread's top there. It and every frame kept
     * after it are judged against it, and the frames to come as they are counted; nothing later moves it.
     */
    const takePlace = (p: Place, kept: Kept[], end: number) => {
      const k0 = kept[end]!;
      const ref = k0.msgs.find(([, , bottom]) => bottom > k0.tbTop + 4) ?? null;
      p.el = ref ? ref[0] : null;
      p.top = ref ? ref[1] : 0;
      p.word0 = k0.word;
      // In words: the word first at the top in that very frame, and where it was in each kept frame — all as recorded
      // in those frames, never found again in a page that has changed since.
      p.word = p.unit === "word" ? k0.wordAt : null;
      const w = p.word;
      p.frames = kept.slice(end).map((k) => {
        if (p.unit === "word") {
          const top = w ? k.cands[wordKey(w)] : undefined;
          return [k.word, top === undefined ? Infinity : Math.abs(top - w!.top), k.t, k.jump];
        }
        const m = ref ? k.msgs.find(([el]) => el === ref[0]) : undefined;
        return [k.word, m ? Math.abs(m[1] - ref![1]) : Infinity, k.t, k.jump];
      });
      p.startedAt = k0.t;
      p.after = null;
      p.mode = "on";
    };
    /** The thread in the page now (its time noted when it is a new one, `at`); whether a new one was attached. */
    const attach = (at = now()) => {
      const t = document.querySelector('[data-testid="thread"]');
      if (t === thread) return false;
      thread = t;
      ro?.disconnect();
      ro = null;
      if (!t) return false;
      S.threads.push(at);
      // Made after the page's own observer of the thread: in every frame it is told after the page's follower moved.
      ro = new ResizeObserver(() => {
        pending = look();
      });
      ro.observe(t);
      const col = t.querySelector(".col");
      if (col) ro.observe(col);
      return true;
    };
    /** The request's reference moment: now (`t`), next in the order of noted events (or at `inOrder`). */
    const refAt = (w: Watch, t: number, inOrder?: number) => {
      w.t0 = t;
      w.t0Order = inOrder ?? ++order;
    };
    /** The first answer not shown before the request, in an element added (or anywhere, `el` the document). */
    const newAnswerIn = (w: Watch, el: Element | Document) =>
      [
        ...(el instanceof Element && el.matches('[data-testid="assistant"]') ? [el] : []),
        ...el.querySelectorAll('[data-testid="assistant"]'),
      ].find((a) => a.id && !w.answersBefore.has(a.id)) ?? null;
    /**
     * The request's moments as they happen: its new answer (by id) and its insertion, its completion, a POST, the thread.
     * `from`: the order the batch of DOM changes that called it began at — a moment found here, not by an added node of
     * that batch (an id given later, say), is put first in it, so every button of the batch counts from it.
     */
    const moments = (from?: number) => {
      const w = S.watch;
      if (!w) return;
      if (!w.answerId) {
        const a = newAnswerIn(w, document);
        if (a) {
          w.answerId = a.id;
          if (w.ref === "answer" && w.t0 === null) refAt(w, now(), from);
        }
      }
      if (w.t0 === null && w.ref === "post") {
        const at = S.posts.find(
          ([t, path]) => t >= w.started && path === `/api/conversations/${w.conv}/messages`,
        )?.[0];
        if (at !== undefined) refAt(w, at);
      }
      if (w.t0 === null && w.ref === "thread") {
        const at = S.threads.find((t) => t >= w.started);
        if (at !== undefined) refAt(w, at, from);
      }
      // (A 🔬 card's message is complete from the start: its end is its card's, counted per frame.)
      if (!w.research && w.doneAt === null && answerOf(w)?.getAttribute("data-status") === "complete")
        w.doneAt = now();
    };
    new MutationObserver((records) => {
      const t = now();
      const from = order;
      // In the order of the batch's records: the thread attached and the request's answer inserted are noted where
      // they come, so a button added after them in the same batch counts from them and one added before does not.
      for (const r of records)
        for (const n of r.addedNodes) {
          if (!(n instanceof Element)) continue;
          const w = S.watch;
          const has = (sel: string) => n.matches(sel) || !!n.querySelector(sel);
          if (
            has('[data-testid="thread"]') &&
            attach(t) &&
            w?.ref === "thread" &&
            w.t0 === null &&
            t >= w.started
          )
            refAt(w, t);
          if (w && !w.answerId && has('[data-testid="assistant"]')) {
            const a = newAnswerIn(w, n);
            if (a) {
              w.answerId = a.id;
              if (w.ref === "answer" && w.t0 === null) refAt(w, t);
            }
          }
          if (has(".jump")) S.jumps.push([t, ++order]);
        }
      attach(t);
      moments(from);
    }).observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
    // The user's own moments: the Enter in the composer, a click (보내기, or what `begin` names).
    document.addEventListener(
      "keydown",
      (e) => {
        const w = S.watch;
        const el = e.target as Element | null;
        const enter = e.key === "Enter" && !e.shiftKey && !e.isComposing;
        if (w?.ref === "send" && w.t0 === null && enter && el?.id === "composer-input") refAt(w, now());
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
          refAt(w, now());
        if (w.ref === "click" && w.selector && el.closest(w.selector)) {
          refAt(w, now());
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
    // The user's scrolling input (#358 C4): when the page itself had each wheel or touchstart — never when a test asked
    // for it (finding the element, moving the mouse, opening a CDP session come first).
    for (const type of ["wheel", "touchstart"])
      document.addEventListener(type, () => S.inputs.push([now(), type]), { capture: true, passive: true });
    // A finger's `held` move (#358 review round 3): its place is taken as the page has the finger's end — first, in the
    // capture phase, before anything else of that moment (the page's own handlers, a frame, the test's next call) could
    // move the thread. Each stroke's end takes it again; the last one's is the place.
    document.addEventListener(
      "touchend",
      () => {
        const p = S.place;
        if (!p?.moving || p.ends !== "held") return;
        const k0 = snapshot(p);
        p.dueAt = k0.t;
        takePlace(p, [k0], 0);
        p.endedBy = "touchend";
      },
      { capture: true, passive: true },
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
        top: th.scrollTop,
        tbTop: tb.top,
        msgs: null,
        jump: !!document.querySelector(".jump"),
        cardWhole: false,
        status: null,
        summary: false,
        report: false,
        plain: th.querySelectorAll(".md.plain").length,
        answersIn: [...th.querySelectorAll('[data-testid="assistant"]')].some((a) => inside(a, tb, false)),
        targetTop: null,
        targetIn: false,
        textIn: false,
        wordAt: null,
        cands: null,
      };
      const watched = (window as unknown as { __followText?: string }).__followText;
      if (watched)
        f.textIn = [...th.querySelectorAll('[data-testid="user-message"] .bubble')].some((b) =>
          (b.textContent ?? "").includes(watched),
        );
      const target = (window as unknown as { __followTarget?: string }).__followTarget;
      const te = target ? document.getElementById(target) : null;
      if (te) {
        const r = te.getBoundingClientRect();
        f.targetTop = r.top;
        f.targetIn = r.top < tb.bottom && r.bottom > tb.top;
      }
      if ([...th.querySelectorAll("[data-key]")].some((el) => keysOf(el).some((k) => k.startsWith("k-"))))
        S.keyInPage = true;
      const w = S.watch;
      if (w) {
        const b = bubbleOf(w);
        f.bubbleIn = !!b && inside(b, tb, true);
        const a = answerOf(w);
        f.answerIn = !!a && inside(a, tb, false);
        f.word = a ? lastWordIn(a) : 0;
        if (w.research && a) {
          // The card itself (not its message: the message can be drawn before its card is).
          const card = a.querySelector('[data-testid="research-card"]');
          f.cardWhole = !!card && bottomIn(card, tb);
          f.status = card?.getAttribute("data-status") ?? null;
          // The summary: text the answer draws outside its card (`.md`, plain text too), not empty.
          f.summary = [...a.querySelectorAll(".md")].some(
            (el) => !el.closest('[data-testid="research-card"]') && (el.textContent ?? "").trim() !== "",
          );
          f.report = !!a.querySelector('[data-testid="artifact-card"]');
        }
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
      if (p) {
        const a = placeAnswer(p);
        f.placeWord = a ? lastWordIn(a) : 0;
        if (p.mode === "on" && p.unit === "word") {
          const top = p.word ? wordTop(p.word) : null;
          f.place = top === null ? Infinity : Math.abs(top - p.word!.top);
        } else if (p.mode === "on")
          f.place = p.el?.isConnected ? Math.abs(p.el.getBoundingClientRect().top - p.top) : Infinity;
        else if (p.after) {
          f.msgs = msgsOf(th);
          if (p.unit === "word") {
            const c = candsNow(p, th);
            f.wordAt = c.wordAt;
            f.cands = c.cands;
          }
        }
      }
      return f;
    };
    /** A frame as painted. */
    const count = (f: Frame) => {
      S.log.push({
        t: f.t,
        gap: f.gap,
        jump: f.jump,
        plain: f.plain,
        answersIn: f.answersIn,
        targetTop: f.targetTop,
        targetIn: f.targetIn,
        textIn: f.textIn,
      });
      if (S.log.length > 6000) S.log.splice(0, S.log.length - 6000);
      const p = S.place;
      if (p?.after && f.msgs && f.t > p.dueAt) {
        // `scrolls`: a frame after the input's end. Its scroll is under way once the thread has gone up from where the
        // move began, and came to rest at the frame before the first one after that which goes no further up.
        const kept = p.after;
        kept.push({
          t: f.t,
          top: f.top,
          word: f.placeWord,
          tbTop: f.tbTop,
          msgs: f.msgs,
          wordAt: f.wordAt,
          cands: f.cands ?? {},
          jump: f.jump,
        });
        const i = kept.length - 1;
        const under = kept.findIndex((k) => k.top < p.fromTop - 0.5);
        if (under >= 0 && i > under && kept[i]!.top >= kept[i - 1]!.top - 0.01) takePlace(p, kept, i - 1);
        else if (under < 0 && f.t - p.dueAt >= 2000) takePlace(p, kept, 0);
      } else if (p?.mode === "on" && f.place !== null && f.t > p.startedAt) {
        // Only frames taken since the place was taken: one taken before is measured against the place before.
        p.frames.push([f.placeWord, f.place, f.t, f.jump]);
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
      if (w.jumpGone === null && !f.jump) w.jumpGone = since;
      if (w.research) {
        // ① within 0.5 s: ≤ 80 px from the bottom, the card there with its bottom edge in view (exactly), in one frame.
        if (w.first === null && since <= 500 && f.gap <= 80 && f.cardWhole) {
          w.first = since;
          w.firstGap = f.gap;
        }
        // ② each stage of the card as it first shows; how soon, within 0.5 s of it, a frame was ≤ 80 px.
        if (f.status !== null && f.status !== w.stages.at(-1)?.status)
          w.stages.push({ status: f.status, t: since, ok: null });
        for (const st of w.stages)
          if (st.ok === null && since - st.t <= 500 && f.gap <= 80) st.ok = since - st.t;
        // Over: the card done, with the summary text and the report card in the same answer — in one frame.
        if (w.doneAt === null && f.status === "done" && f.summary && f.report) w.doneAt = f.t;
      }
      // ① within 0.5 s: ≤ 80 px from the bottom, the request's bubble's bottom edge (or the new answer) in view.
      else if (w.first === null && since <= 500 && f.gap <= 80) {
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
        t0Order: null,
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
        research: !!s.research,
        stages: [],
        jumpGone: null,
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
        // Added after the reference event, in the order of noted events (in its own batch too).
        jumps: w.t0Order === null ? -1 : S.jumps.filter(([, o]) => o > (w.t0Order as number)).length,
        /** ms since the reference moment, now (① is decided once it is past 500). */
        since: w.t0 === null ? null : now() - w.t0,
        keyInPage: S.keyInPage,
        research: w.research,
        stages: w.stages,
        jumpGone: w.jumpGone,
      };
    };
    S.placeArm = (answerId, unit = "msg") => {
      S.place = {
        mode: "armed",
        unit,
        word: null,
        cands: [],
        ends: "scrolls",
        after: null,
        fromTop: 0,
        dueAt: Number.POSITIVE_INFINITY,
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
        moving: false,
        endedBy: null,
      };
    };
    S.placeNow = (unit = "msg") => {
      S.placeArm(null, unit);
      startPlace(S.place!);
    };
    S.placeMove = (phase, ends = "scrolls") => {
      const p = S.place;
      if (!p) return;
      if (phase === "start") {
        // Another move: the place is taken again where it ends.
        p.mode = "armed";
        p.ends = ends;
        p.after = null;
        p.frames = [];
        p.fromTop = (thread as HTMLElement | null)?.scrollTop ?? 0;
        p.dueAt = Number.POSITIVE_INFINITY;
        p.word = null;
        p.cands = [];
        p.moving = true;
        p.endedBy = null;
        return;
      }
      // The input's end: `held` — the place is the thread now (unless the page had a finger's end already: taken then);
      // `scrolls` — from now until its scroll came to rest.
      p.moving = false;
      if (p.ends === "held" && p.endedBy) return;
      const k0 = snapshot(p);
      p.dueAt = k0.t;
      if (p.ends === "held") takePlace(p, [k0], 0);
      else p.after = [k0];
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
    S.placeUntil = (t) => {
      const p = S.place;
      if (p?.mode !== "on") return null;
      const i = p.frames.findIndex(([, , ft]) => ft >= t);
      if (i < 0) return null;
      const upto = p.frames.slice(0, i + 1);
      const on = upto.findIndex(([, , , j]) => j);
      return {
        max: Math.max(0, ...upto.map(([, d]) => d)),
        frames: upto.length,
        from: p.startedAt,
        jumpEvery: upto.every(([, , , j]) => j),
        jumpOn: on < 0 ? null : upto[on]![2] - p.startedAt,
        jumpKept: on >= 0 && upto.slice(on).every(([, , , j]) => j),
        noButton: upto.filter(([, , , j]) => !j).map(([, , t]) => Math.round(t - p.startedAt)),
        word: p.word,
      };
    };
    S.assets = (conv) => {
      const all = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      const path = (e: PerformanceResourceTiming) => new URL(e.name, location.href).pathname;
      // An entry is added once its response has ended (one with no end yet, or none at all, is not there).
      const chunk = all.filter(
        (e) => /^\/assets\/Markdown-[^/]+\.(js|css)$/.test(path(e)) && e.responseEnd > 0,
      );
      const js = chunk.filter((e) => path(e).endsWith(".js"));
      const css = chunk.filter((e) => path(e).endsWith(".css"));
      const list = all.filter((e) => path(e) === `/api/conversations/${conv}/messages` && e.responseEnd > 0);
      return {
        chunkEnd: js.length && css.length ? Math.max(...chunk.map((e) => e.responseEnd)) : null,
        chunkFiles: chunk.length,
        chunkJs: js.length ? Math.max(...js.map((e) => e.responseEnd)) : null,
        chunkCss: css.length ? Math.max(...css.map((e) => e.responseEnd)) : null,
        messagesEnd: list.length ? Math.min(...list.map((e) => e.responseEnd)) : null,
      };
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

/** …and the page took the end in too: the composer offers 보내기 again (empty: 말하기, #655). */
export async function settled(page: Page, id: string) {
  await runEnded(page.request, id);
  await expect(page.getByRole("button", { name: "■ 중지" })).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole("button", { name: /^(보내기|말하기)$/ })).toBeVisible();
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
  // (#358: no wait for the Markdown renderer here any more — the first display waits for it.)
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
    research?: boolean;
  },
) {
  const spec: WatchSpec = {
    research: !!o.research,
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
 * moment (in the order the page had them: one added after it in the same batch of DOM changes counts too). The run is
 * settled before returning.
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

/** A 🔬 card's stages, in the order a job goes through them (#211). */
const STAGES = ["planning", "clarifying", "awaiting_approval", "researching", "writing", "done"];

/**
 * What is wrong with one 🔬 question's measure (#344 spec C1 ①–④) — nothing: [].
 * ① within 0.5 s of the reference moment ≤ 80 px with the card there and its bottom edge in view, in one frame;
 * "↓ 맨 아래로" gone within 0.5 s of it (when it showed); ② every stage the card showed, in order and none twice, ≤ 80 px
 * within 0.5 s of showing — the plan to approve, a stage of the research and the end among them; ③ the end (the card
 * done, the summary text and the report card in the same answer) ≤ 2 px within 1 s; ④ the button added 0 times from
 * the reference moment on.
 */
export function researchProblems(w: Followed): string[] {
  const out: string[] = [];
  if (w.t0 === null) out.push("no reference moment");
  if (w.keyInPage) out.push("a send's key in a data-key");
  if (w.first === null || w.first > 500)
    out.push(`① not ≤ 80 px with the card's bottom edge in view within 0.5 s (${w.first})`);
  if (w.jumpGone === null || w.jumpGone > 500)
    out.push(`"↓ 맨 아래로" still showing 0.5 s after the reference moment (${w.jumpGone})`);
  const seen = w.stages.map((st) => st.status);
  for (const need of ["awaiting_approval", "done"])
    if (!seen.includes(need)) out.push(`② stage ${need} never seen`);
  if (!seen.includes("researching") && !seen.includes("writing")) out.push("② no stage of the research seen");
  const at = seen.map((st) => STAGES.indexOf(st));
  if (at.some((x, i) => x < 0 || (i > 0 && x <= at[i - 1]!)))
    out.push(`② stages out of order or twice: ${seen.join(" → ")}`);
  for (const st of w.stages)
    if (st.ok === null || st.ok > 500) out.push(`② stage ${st.status}: not ≤ 80 px within 0.5 s`);
  if (w.done === null) out.push("③ the card never seen done with its summary and report");
  else if (w.done2 === null || w.done2 > 1000) out.push(`③ not ≤ 2 px within 1 s of the end (${w.done2})`);
  if (w.jumps !== 0) out.push(`④ "↓ 맨 아래로" added ${w.jumps} times`);
  return out;
}

/**
 * #344: one 🔬 question measured on its card (spec C1, C2): `begin` before `act` (which asks it); the plan approved once
 * the card shows it; then until the card is done with its summary and report, and 1 s more. `ref`: the new answer's
 * insertion (`answer` — the card drawn: the server took the question) or the thread's first connection (`thread`, a
 * new chat).
 */
export async function followedResearch(page: Page, act: () => Promise<unknown>, ref: "answer" | "thread") {
  await begin(page, { ref, research: true });
  await act();
  const card = page.getByTestId("research-card").last();
  await expect(card).toHaveAttribute("data-status", "awaiting_approval", { timeout: 20_000 });
  // Pressed where it is: a button that moved in that very frame (the thread following the plan) has Playwright try again
  // with a `scrollIntoView` of its own — the thread moved up just before the press, as if the user had (#685).
  await card.getByTestId("research-approve").click({ scroll: "none" });
  await expect
    .poll(async () => (await readWatch(page))?.done ?? null, {
      timeout: 90_000,
      message: "the card never seen done with its summary and report",
    })
    .not.toBeNull();
  // ③'s second.
  await page.waitForTimeout(1100);
  const w = (await readWatch(page))!;
  test.info().annotations.push({ type: "research", description: JSON.stringify(w) });
  expect(researchProblems(w)).toEqual([]);
  return w;
}

/** A word of an answer and its line's top edge (px) — the reading place in words (#358). */
export type WordAt = { msg: string; n: number; top: number };
/** The place's frames up to a moment (#358): their largest move (px), how many, from when, "↓ 맨 아래로" in every one. */
export type Until = {
  max: number;
  frames: number;
  /** The window's first frame (the page's clock). */
  from: number;
  /** "↓ 맨 아래로" in every frame of the window. */
  jumpEvery: boolean;
  /** …its first frame showing it (ms after the window's first; null: none), every frame since showing it too. */
  jumpOn: number | null;
  jumpKept: boolean;
  /** The frames without it (ms after the window's first). */
  noButton: number[];
  word: WordAt | null;
};
type Probe = {
  placeArm: (answerId: string | null, unit?: "msg" | "word") => void;
  placeNow: (unit?: "msg" | "word") => void;
  placeMove: (phase: "start" | "end", ends?: "held" | "scrolls") => void;
  placeMode: () => string | null;
  placeResult: (n: number) => { max: number; word0: number; target: number; frames: number } | null;
  placeStop: () => Promise<number | null>;
  placeUntil: (t: number) => Until | null;
};
/**
 * C3·C4b: the reading place after a move up. `move(act, ends)`: the move's input — the test's own, or the click that has
 * the page move the thread — made by `act`; `ends` says how it ends: `held` (a drag or a finger held still before it lets
 * go: the place is the thread at that moment) or `scrolls` (the wheel, a key, a jump: the place is where
 * that scroll came to rest). Called again for another move, the place is taken again after that one. `over(n)`: the
 * largest move (px), either way, of the message shown at the thread's top, from where the last move ended through the
 * first frame showing `n` more words of `answerId` (none: the first answer not shown yet when armed), every frame
 * between them included — all counted in the page.
 */
export async function readingPlace(page: Page, answerId: string | null = null, unit: "msg" | "word" = "msg") {
  await page.evaluate(([a, u]) => (window as unknown as { __follow: Probe }).__follow.placeArm(a, u), [
    answerId,
    unit,
  ] as const);
  return {
    move: async (act: () => Promise<unknown>, ends: "held" | "scrolls") => {
      await page.evaluate(
        (e) => (window as unknown as { __follow: Probe }).__follow.placeMove("start", e),
        ends,
      );
      await act();
      await page.evaluate(() => (window as unknown as { __follow: Probe }).__follow.placeMove("end"));
    },
    over: async (n: number) => {
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __follow: Probe }).__follow.placeMode()), {
          message: "the move never came to rest (no frame after its input)",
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
    /** #358: from where the move ended through the first frame counted at or after `t` (the page's clock). */
    until: (t: number) => placeUntil(page, t),
    /** When the move ended (the place's own frame, the page's clock). */
    endedAt: async () => {
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __follow: Probe }).__follow.placeMode()), {
          message: "the move never came to rest (no frame after its input)",
        })
        .toBe("on");
      return page.evaluate(
        () =>
          (window as unknown as { __follow: { place: { startedAt: number } | null } }).__follow.place!
            .startedAt,
      );
    },
  };
}

/** The place's frames through the first one counted at or after `t` (page clock), once there is such a frame. */
async function placeUntil(page: Page, t: number): Promise<Until> {
  await expect
    .poll(
      () =>
        page.evaluate((x) => (window as unknown as { __follow: Probe }).__follow.placeUntil(x) !== null, t),
      { timeout: 20_000, message: "no frame counted at the window's end" },
    )
    .toBe(true);
  return (await page.evaluate((x) => (window as unknown as { __follow: Probe }).__follow.placeUntil(x), t))!;
}

/**
 * C4a: the reading place from now — `end()` once the frame painted last has been counted (its largest move, px);
 * `until(t)` (#358): through the first frame counted at or after `t`. `unit`: the message at the top (#279) or the
 * word there (#358).
 */
export async function placeStart(page: Page, unit: "msg" | "word" = "msg") {
  await page.evaluate((u) => (window as unknown as { __follow: Probe }).__follow.placeNow(u), unit);
  return {
    end: () => page.evaluate(() => (window as unknown as { __follow: Probe }).__follow.placeStop()),
    until: (t: number) => placeUntil(page, t),
  };
}

/** One painted frame of the page (#358, the instrument's log). */
export type Logged = {
  t: number;
  gap: number;
  jump: boolean;
  plain: number;
  answersIn: boolean;
  targetTop: number | null;
  targetIn: boolean;
  textIn: boolean;
};
/** The painted frames from `t` on (the page's clock). */
export const logSince = (page: Page, t = 0) =>
  page.evaluate(
    (x) => (window as unknown as { __follow: { log: Logged[] } }).__follow.log.filter((f) => f.t >= x),
    t,
  );
/** The page's clock now. */
export const pageNow = (page: Page) => page.evaluate(() => performance.now());
/** Waits for the first painted frame with an answer in view (checked every frame); its time (the page's clock). */
export async function firstAnswerAt(page: Page, timeout = 15_000): Promise<number> {
  const t = await page.waitForFunction(
    () =>
      (window as unknown as { __follow: { log: Logged[] } }).__follow.log.find((f) => f.answersIn)?.t ?? null,
    undefined,
    { polling: "raf", timeout },
  );
  return (await t.jsonValue()) as number;
}
/** Waits until the page's clock is past `t` and a frame at or after it has been painted and counted. */
export async function frameAfter(page: Page, t: number, timeout = 15_000) {
  await page.waitForFunction(
    (x) => (window as unknown as { __follow: { log: Logged[] } }).__follow.log.some((f) => f.t >= x),
    t,
    { polling: "raf", timeout },
  );
}
/** The frame that closes a window ending at `end` (the page's clock): the first painted one counted at or after it. */
export const closingFrame = (log: Logged[], end: number) => log.find((f) => f.t >= end) ?? null;
/**
 * #358 C4: the page's first scrolling input — its first `wheel` or `touchstart`, when the page had it (its clock) — or
 * null before any.
 */
export const firstInputAt = (page: Page) =>
  page.evaluate(() => {
    const first = (window as unknown as { __follow: { inputs: [number, string][] } }).__follow.inputs[0];
    return first ? { t: first[0], type: first[1] } : null;
  });
/**
 * #358 C8: ms from the list's response to the first display — only from a response the page recorded (its
 * `responseEnd`, above 0) no later than that display; null when there is none to measure from.
 */
export function waitFromList(shownAt: number, messagesEnd: number | null): number | null {
  if (messagesEnd === null || !(messagesEnd > 0) || messagesEnd > shownAt) return null;
  return shownAt - messagesEnd;
}

/**
 * #358 C5: the painted frames from the target's coming into view (the first with it in the thread's view) through the
 * first one counted at or after `end` (the page's clock) — null until there is such a frame.
 */
export function targetWindow(log: Logged[], end: number): Logged[] | null {
  const i0 = log.findIndex((f) => f.targetIn);
  if (i0 < 0) return null;
  const j = log.findIndex((f, i) => i >= i0 && f.t >= end);
  return j < 0 ? null : log.slice(i0, j + 1);
}
/** What can be wrong with C5's window (`targetVerdict`). */
export const TARGET = {
  out: "the target out of the thread's view in a frame",
  moved: "the target's top edge moved more than 2 px",
  never: "↓ 맨 아래로 never shown (the target far from the end)",
  late: "↓ 맨 아래로 later than 100 ms after the target came into view",
  gone: "↓ 맨 아래로 missing in a frame since it showed",
} as const;
export type TargetVerdict = {
  /** The target's top edge: its largest move from where it came into view (px). */
  max: number;
  frames: number;
  /** More than 80 px from the end in the frame it came into view: "↓ 맨 아래로" is due. */
  far: boolean;
  /** "↓ 맨 아래로" first shown (ms after the target came into view; null: never). */
  on: number | null;
  /** The frames without it (ms after the target came into view). */
  noButton: number[];
  problems: string[];
};
/**
 * C5 judged on its window (`targetWindow`): the target in view in every frame, its top edge moved ≤ 2 px; when it came
 * into view more than 80 px from the end — decided in that frame, never by a later one — "↓ 맨 아래로" within 100 ms of
 * it, then in every frame of the window.
 */
export function targetVerdict(win: Logged[]): TargetVerdict {
  const first = win[0]!;
  const top0 = first.targetTop;
  const max = Math.max(
    0,
    ...win.map((f) => (f.targetTop === null || top0 === null ? Infinity : Math.abs(f.targetTop - top0))),
  );
  const far = first.gap > 80;
  const i = win.findIndex((f) => f.jump);
  const on = i < 0 ? null : win[i]!.t - first.t;
  const problems: string[] = [];
  if (!win.every((f) => f.targetIn)) problems.push(TARGET.out);
  if (max > 2) problems.push(TARGET.moved);
  if (far && on === null) problems.push(TARGET.never);
  if (far && on !== null && on > 100) problems.push(TARGET.late);
  if (far && i >= 0 && !win.slice(i).every((f) => f.jump)) problems.push(TARGET.gone);
  const noButton = win.filter((f) => !f.jump).map((f) => Math.round(f.t - first.t));
  return { max, frames: win.length, far, on, noButton, problems };
}
/**
 * When the page had the renderer's chunk (both files) and the conversation's first page of messages, from its own
 * resource timing (`responseEnd`, the page's clock) — null for what it has not had.
 */
export const assetTimes = (page: Page, conv: string) =>
  page.evaluate(
    (c) =>
      (
        window as unknown as {
          __follow: {
            assets: (c: string) => {
              chunkEnd: number | null;
              chunkFiles: number;
              chunkJs: number | null;
              chunkCss: number | null;
              messagesEnd: number | null;
            };
          };
        }
      ).__follow.assets(c),
    conv,
  );

/**
 * #358: the Markdown renderer's chunk (`/assets/Markdown-*`, its .js and its .css) answered `ms` late — or never
 * (`null`: held until the page goes). The service worker must be blocked (`test.use({ serviceWorkers: "block" })`), or
 * it would answer from its cache.
 */
export async function holdRenderer(page: Page, ms: number | null) {
  await page.route(/\/assets\/Markdown-[^/]+\.(js|css)$/, async (route) => {
    if (ms === null) return new Promise<void>(() => {});
    await new Promise((r) => setTimeout(r, ms));
    await route.continue();
  });
}

/**
 * #358 C4: a conversation of four answers of different shapes — headings, a list, a table, code and math (`/md`) and
 * paragraphs with bold words (`/burst`) in turn — the last a `/burst` answer at least twice the thread's height (the
 * thread's top lands in its words after a move up).
 */
export async function seedMixed(page: Page, baseURL: string, title: string) {
  const c = await newConversation(page.request, baseURL, `${title} ${Date.now()}`);
  for (const text of ["/md", "/burst 300", "/md", "/burst 900"])
    await post(page.request, baseURL, c.id, text);
  // No text part marked plain (#242): every `.md.plain` its thread shows is the renderer's fallback.
  expect(await plainPartsOf(page.request, c.id), "text parts marked plain").toBe(0);
  return c;
}

/** A message's parts as the API gives them (only what is read here). */
export type ListedPart = { type: string; plain?: boolean };
/**
 * #242's text parts marked plain (a 깊이 조사 card's 요약 미리보기 — shown as written, `.md.plain`, as the renderer's
 * plain-text fallback is) in a list of messages.
 */
export const plainPartsIn = (items: { parts?: ListedPart[] }[]) =>
  items.reduce((n, m) => n + (m.parts ?? []).filter((p) => p.type === "text" && p.plain === true).length, 0);
/** …in a conversation (its first page of messages, through the API). */
export async function plainPartsOf(request: APIRequestContext, id: string) {
  const r = await request.get(`/api/conversations/${id}/messages`);
  expect(r.ok(), "the conversation's messages").toBe(true);
  return plainPartsIn(((await r.json()) as { items: { parts?: ListedPart[] }[] }).items);
}

/**
 * The seeded conversation as drawn: the thread's scroll position, its content's and its view's heights, its answers and
 * those finished (`data-status="complete"` — not one still on its way, stopped or failed), the last one's height and
 * whether it finished.
 */
export type SeedShape = {
  top: number;
  content: number;
  view: number;
  answers: number;
  finished: number;
  last: number;
  lastFinished: boolean;
};
export const seedShape = (page: Page): Promise<SeedShape> =>
  thread(page).evaluate((el) => {
    const answers = [...el.querySelectorAll('[data-testid="assistant"]')];
    const done = (a: Element | undefined) => a?.getAttribute("data-status") === "complete";
    return {
      top: el.scrollTop,
      content: el.scrollHeight,
      view: el.clientHeight,
      answers: answers.length,
      finished: answers.filter((a) => done(a)).length,
      last: answers.at(-1)?.getBoundingClientRect().height ?? 0,
      lastFinished: done(answers.at(-1)),
    };
  });

/** What keeps a seeded conversation from being the spec's C4 one (`expectSeedShape`). */
export const SHAPE = {
  few: "fewer than 4 finished answers",
  lastOpen: "the last answer not finished",
  short: "the content less than twice the thread's height",
  lastShort: "the last answer less than twice the thread's height",
} as const;
export function seedShapeProblems(s: SeedShape): string[] {
  const out: string[] = [];
  if (s.finished < 4) out.push(SHAPE.few);
  if (!s.lastFinished) out.push(SHAPE.lastOpen);
  if (s.content < 2 * s.view) out.push(SHAPE.short);
  if (s.last < 2 * s.view) out.push(SHAPE.lastShort);
  return out;
}
/**
 * The spec's C4 conversation, checked as drawn: four finished answers or more, the last one finished too, twice the
 * thread's height or more, its last answer too.
 */
export function expectSeedShape(s: SeedShape) {
  expect(seedShapeProblems(s), `the spec's conversation as drawn: ${JSON.stringify(s)}`).toEqual([]);
}
/** #358 C5: the answers drawn above the element `id` (in the document's order), and how many of them finished. */
export const answersAbove = (page: Page, id: string) =>
  thread(page).evaluate((el, t) => {
    const target = document.getElementById(t);
    const above = [...el.querySelectorAll('[data-testid="assistant"]')].filter(
      (a) =>
        !!target && a !== target && !!(a.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
    return {
      answers: above.length,
      finished: above.filter((a) => a.getAttribute("data-status") === "complete").length,
    };
  }, id);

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

/**
 * The user drags the thread's scrollbar thumb so the content moves up by about `px`, and holds it still for 120 ms before
 * letting go: the thread has caught up with the thumb when the drag ends (without the hold, its last step can land a
 * frame after the release — `readingPlace`'s `held`). Needs classic scrollbars (`thread-follow-scrollbar.spec.ts`).
 */
export async function dragScrollbarUp(page: Page, px: number) {
  const g = await thread(page).evaluate((el) => {
    const r = el.getBoundingClientRect();
    const bar = (el as HTMLElement).offsetWidth - el.clientWidth;
    const track = el.clientHeight;
    const thumb = Math.max(24, (el.clientHeight / el.scrollHeight) * track);
    const thumbTop = (el.scrollTop / (el.scrollHeight - el.clientHeight)) * (track - thumb);
    return { x: r.right - bar / 2, y: r.top + thumbTop + thumb / 2, perPx: el.scrollHeight / track };
  });
  await page.mouse.move(g.x, g.y);
  await page.mouse.down();
  await page.mouse.move(g.x, g.y - px / g.perPx, { steps: 12 });
  await page.waitForTimeout(120);
  await page.mouse.up();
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

/** What `citationPressedTwice` saw. */
export type PressedTwice = {
  /** The button under the second press, by its text (null: none — nothing there but the thread). */
  under: string | null;
  /**
   * The paragraph's top edge as the first press gave it the focus, at the second press, and once all was still (px, the
   * page): the same when it moved at once.
   */
  atFocus: number;
  atSecond: number;
  atRest: number;
  /** The distance from the bottom at rest, and in the last frame looked at. */
  gap: number;
  gapAfter: number;
  /** The paragraph's largest move from rest through the frame 50 words of the new answer were shown in (px), its frames. */
  max: number;
  frames: number;
};
/**
 * #356 C2: a conversation open at its end whose last answer has two paragraphs without a source (`/cite partial`), a
 * question on its way (held, so nothing grows during the presses): its "⚠️ 출처 표시 없는 문단" pressed (`warning`), or
 * "다음 ↓" beside it once that is open (`next`), and 0.12 s later a second press — on the thread's margin, or at the same
 * place on the screen. Then the question is let go and its answer grows by 50 words: how far the paragraph moved.
 * Needs `instrument`.
 */
export async function citationPressedTwice(
  page: Page,
  id: string,
  { entry, second, mobile }: { entry: "warning" | "next"; second: "margin" | "same"; mobile: boolean },
): Promise<PressedTwice> {
  const last = page.getByTestId("assistant").last();
  await expect(last.getByTestId("citation-missing-warning")).toHaveJSProperty("tagName", "BUTTON", {
    timeout: 15_000,
  });
  // By its id: the question's own answer comes after it.
  const cited = page.locator(`[id="${await last.getAttribute("id")}"]`);
  const warning = cited.getByTestId("citation-missing-warning");
  await settled(page, id);
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(2);
  const press = (p: { x: number; y: number }) =>
    mobile ? page.touchscreen.tap(p.x, p.y) : page.mouse.click(p.x, p.y);
  let button = warning;
  if (entry === "next") {
    await (mobile ? warning.tap() : warning.click());
    button = cited.getByTestId("citation-missing-next");
    await expect(button).toBeVisible();
    await still(page);
  }
  const mark = cited.getByTestId("citation-missing").nth(entry === "warning" ? 0 : 1);
  const top = () => mark.evaluate((el) => el.getBoundingClientRect().top);

  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  const url = `**/api/conversations/${id}/messages`;
  await page.route(url, async (route) => {
    if (route.request().method() === "POST") await gate;
    return route.fallback();
  });
  await box(page).fill("/long 60");
  await box(page).press("Enter");
  await expect(page.getByTestId("user-message").last()).toHaveAttribute("data-pending", "sending");
  await still(page);
  // The button brought to just above "↓ 맨 아래로", which floats over the thread's last 44 px.
  const t = (await thread(page).boundingBox())!;
  const b = (await button.boundingBox())!;
  await scrollUp(page, Math.round(t.y + t.height - 48 - (b.y + b.height)), mobile);
  await still(page);
  const now = (await button.boundingBox())!;
  const at = { x: now.x + now.width / 2, y: now.y + now.height / 2 };
  const under = (p: { x: number; y: number }) =>
    page.evaluate(
      (q) => document.elementFromPoint(q.x, q.y)?.closest("button")?.textContent?.trim() ?? null,
      p,
    );
  expect(await under(at), "the button under the first press").toBe((await button.textContent())!.trim());
  // Read in the page as the focus comes, right after the move was asked for: a move that takes time is seen by it even
  // when the second press comes late, once that move is over.
  await mark.evaluate((el) =>
    el.addEventListener(
      "focus",
      () => {
        (window as unknown as { __citeAtFocus: number }).__citeAtFocus = el.getBoundingClientRect().top;
      },
      { once: true },
    ),
  );
  await press(at);
  await expect(mark).toBeFocused();
  const atFocus = await page.evaluate(() => (window as unknown as { __citeAtFocus: number }).__citeAtFocus);
  await page.waitForTimeout(120);
  const point = second === "same" ? at : { x: t.x + 5, y: t.y + t.height / 2 };
  const seen = await under(point);
  const atSecond = await top();
  await press(point);
  await still(page);
  // The paragraph's place in every painted frame from here (the instrument's log).
  const name = `cite-target-${Date.now()}`;
  await mark.evaluate((el, n) => {
    el.id = n;
    (window as unknown as { __followTarget: string }).__followTarget = n;
  }, name);
  const atRest = await top();
  const gap0 = await gap(page);
  const from = await pageNow(page);
  await frameAfter(page, from);
  go();
  await expect(page.getByTestId("assistant").last()).toContainText("단어51", { timeout: 20_000 });
  await frameAfter(page, await pageNow(page));
  const log = await logSince(page, from);
  await runEnded(page.request, id);
  await page.unroute(url);
  return {
    under: seen,
    atFocus,
    atSecond,
    atRest,
    gap: gap0,
    gapAfter: log.at(-1)!.gap,
    max: Math.max(...log.map((f) => (f.targetTop === null ? Infinity : Math.abs(f.targetTop - atRest)))),
    frames: log.length,
  };
}
/** …the paragraph stayed (≤ 2 px) while the answer grew under it, having been moved to before the second press. */
export function expectParagraphKept(r: PressedTwice) {
  test.info().annotations.push({ type: "citation pressed twice", description: JSON.stringify(r) });
  // "다음 ↓" or "↓ 맨 아래로" there would be a move asked for, not a press that moves nothing.
  expect(r.under, "no button under the second press").toBeNull();
  expect(r.max, "the paragraph's largest move through 50 more words (px)").toBeLessThanOrEqual(2);
  expect(r.gapAfter - r.gap, "the answer grew below (px)").toBeGreaterThan(50);
  expect(
    Math.abs(r.atRest - r.atFocus),
    "how far the thread still had to go as the paragraph got the focus (px)",
  ).toBeLessThanOrEqual(2);
  expect(
    Math.abs(r.atRest - r.atSecond),
    "how far the thread still had to go at the second press (px)",
  ).toBeLessThanOrEqual(2);
}
