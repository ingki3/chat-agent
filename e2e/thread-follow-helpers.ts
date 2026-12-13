import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { csrf, newConversation } from "./helpers.js";

/**
 * Measuring the thread's following (#279, spec v2 C1 ①–④) — shared by thread-follow*.spec.ts, chat.spec.ts and
 * meeting.spec.ts. The user's own scrolling is real input here (a wheel, a touch gesture, a key, a scrollbar drag):
 * a move made by code or by the browser never counts as the user's.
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

/** Counts every time the "↓ 맨 아래로" button is added to the page (from the next navigation on). */
export async function countJumps(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __jumps: number };
    w.__jumps = 0;
    new MutationObserver((records) => {
      for (const r of records)
        for (const n of r.addedNodes)
          if (n instanceof Element && (n.matches(".jump") || n.querySelector(".jump"))) w.__jumps++;
    }).observe(document, { childList: true, subtree: true });
  });
}
export const jumps = (page: Page) => page.evaluate(() => (window as unknown as { __jumps: number }).__jumps);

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

const answerIds = (page: Page) => page.getByTestId("assistant").evaluateAll((els) => els.map((e) => e.id));

/** Whether the bottom edge of `el` is within the thread's visible area (false while it is not drawn). */
export async function bottomVisible(page: Page, el: Locator) {
  const [b, t] = await Promise.all([
    el.boundingBox({ timeout: 200 }).catch(() => null),
    thread(page)
      .boundingBox({ timeout: 200 })
      .catch(() => null),
  ]);
  if (!b || !t) return false;
  const bottom = b.y + b.height;
  return bottom <= t.y + t.height + 1 && bottom >= t.y;
}

export type Followed = { first: number; at50?: number; at100?: number; end: number; added: number };

/**
 * One request measured on its own answer (spec C1 ①–④). `act` makes the request and resolves at the reference
 * moment for ①: right after the send (`ref: "send"` — the 보내는 중 bubble's bottom edge must be in view), or once the
 * server took it and the new answer shows (`ref: "answer"`: edit, regenerate, diagram fix — no bubble). ② is checked
 * on answers of 100 words or more (`words`). The previous run is settled before returning.
 */
export async function followed(
  page: Page,
  id: () => string,
  act: () => Promise<void>,
  o: { ref: "send" | "answer"; words: boolean },
): Promise<Followed> {
  const before = await answerIds(page).catch(() => [] as string[]);
  const added0 = await jumps(page);
  await act();
  let t0 = Date.now();
  const fresh = async () => (await answerIds(page)).find((i) => !before.includes(i)) ?? null;
  if (o.ref === "answer") {
    await expect.poll(fresh, { timeout: 15_000, intervals: [10, 20, 50] }).not.toBeNull();
    t0 = Date.now();
  }
  // ① within 0.5 s of the reference moment: ≤ 80 px from the bottom, with the request's bubble's bottom edge (or the
  // new answer) in view.
  const lastUser = page.getByTestId("user-message").last();
  const shown = async () =>
    o.ref === "send"
      ? bottomVisible(page, lastUser)
      : page
          .locator(`[id="${(await fresh())!}"]`)
          .evaluate((el) => {
            const t = document.querySelector('[data-testid="thread"]')!.getBoundingClientRect();
            const r = el.getBoundingClientRect();
            return r.top < t.bottom && r.bottom > t.top;
          })
          .catch(() => false);
  await expect
    .poll(async () => (await gap(page)) <= 80 && (await shown()), {
      timeout: Math.max(100, 500 - (Date.now() - t0)),
      intervals: [10, 20, 40],
      message: "① within 0.5 s: ≤ 80 px from the bottom, the request (or the new answer) in view",
    })
    .toBe(true);
  const first = await gap(page);
  await expect.poll(fresh, { timeout: 15_000, intervals: [20, 50] }).not.toBeNull();
  const reply = page.locator(`[id="${(await fresh())!}"]`);
  const out: Followed = { first, end: 0, added: 0 };
  // ② at its 50th and 100th word — read within a quarter second of its arrival: a reading taken between the commit
  // that drew the word and the next frame (where the follower moves) would see the chunk not yet followed; a thread
  // that stopped following stays far.
  if (o.words)
    for (const [w, k] of [
      ["단어50", "at50"],
      ["단어100", "at100"],
    ] as const) {
      await expect(reply).toContainText(w, { timeout: 20_000 });
      await expect
        .poll(() => gap(page), { timeout: 250, intervals: [10, 20, 40], message: `${w}: px from the bottom` })
        .toBeLessThanOrEqual(80);
      out[k] = await gap(page);
    }
  // ③ 1 s after it is complete.
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 30_000 });
  await expect.poll(() => gap(page), { timeout: 1000, intervals: [50, 100] }).toBeLessThanOrEqual(2);
  out.end = await gap(page);
  // ④ the button never added meanwhile.
  out.added = (await jumps(page)) - added0;
  expect(out.added, "times ↓ 맨 아래로 was added").toBe(0);
  test.info().annotations.push({ type: "turn", description: JSON.stringify(out) });
  await settled(page, id());
  return out;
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

/** The user drags the thread down with a finger (`px` > 0: the content goes down, the view up) — real touch input. */
export async function touchUp(page: Page, px: number) {
  const c = await center(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.synthesizeScrollGesture", {
    x: c.x,
    y: c.y,
    yDistance: px,
    gestureSourceType: "touch",
    speed: Math.max(1600, px * 2), // px per second: a long drag is quick, as a person's flick is
  });
  await cdp.detach();
}

/** The user scrolls up by about `px`: a touch gesture on a phone, the wheel elsewhere. */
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

/** Marks the message at the top of the thread's visible area; `shift()` says how far it has moved on screen since. */
export async function readingPlace(page: Page) {
  const top0 = await thread(page).evaluate((el) => {
    const t = el.getBoundingClientRect().top;
    const msgs = [...el.querySelectorAll<HTMLElement>(".msg")];
    const m = msgs.find((x) => x.getBoundingClientRect().bottom > t + 4)!;
    m.dataset.readingPlace = "1";
    return m.getBoundingClientRect().top;
  });
  return {
    shift: () =>
      page.evaluate(
        (t0) => document.querySelector<HTMLElement>("[data-reading-place]")!.getBoundingClientRect().top - t0,
        top0,
      ),
  };
}
