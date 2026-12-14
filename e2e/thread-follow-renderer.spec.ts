import { expect, test, type Page } from "@playwright/test";
import { csrf, newMember, signIn } from "./helpers.js";
import {
  answersAbove,
  assetTimes,
  box,
  closingFrame,
  expectSeedShape,
  firstAnswerAt,
  firstInputAt,
  frameAfter,
  holdRenderer,
  instrument,
  logSince,
  pageNow,
  plainPartsIn,
  post,
  readingPlace,
  runEnded,
  seedMixed,
  seedShape,
  targetVerdict,
  targetWindow,
  thread,
  touchUp,
  waitFromList,
  wheelUp,
  type ListedPart,
} from "./thread-follow-helpers.js";

/**
 * #358 (spec v2): a conversation opened on a page whose Markdown renderer has not come yet (a chunk of its own) no
 * longer shows its answers as plain text to redraw them a moment later under the reader: its first display waits for
 * the renderer — at most 2 s after its list was read, then as plain text (C8) — unless the user's own send shows it at
 * once. So a place the user scrolled to right after opening (C4), the message a result link brought into view (C5) and
 * the end of the thread (C6) stay where they are when the renderer comes. The renderer's chunk is held back here (the
 * service worker blocked, or it would answer from its cache), the page's own frames and resource timings measure.
 */
test.use({ serviceWorkers: "block" });

/** How late the renderer's chunk comes in C4–C6 (spec v2: 1.0 s, the same before and after the fix). */
const LATE = 1000;

/**
 * An account of its own, signed in: its conversations never show in another test's sidebar (a title there is a menu
 * button's name — "… 메뉴" — that a role query by a part of its text would also find).
 */
async function member(page: Page, baseURL: string, label: string) {
  await signIn(page, baseURL, await newMember(page.context().browser()!, baseURL, label));
}

async function seededAs(page: Page, baseURL: string, title: string) {
  await member(page, baseURL, "first-display");
  await instrument(page);
  return seedMixed(page, baseURL, title);
}

const INPUTS = [
  { input: "wheel", project: "desktop" },
  { input: "touch", project: "mobile" },
] as const;

for (const { input, project } of INPUTS)
  test(`C4 ${input}: 처음 연 대화에서 곧바로 올려 읽으면, 렌더러가 늦게 와도 읽던 글줄이 움직이지 않는다`, async ({
    page,
    baseURL,
  }, info) => {
    test.skip(info.project.name !== project, `${input}: the ${project} project`);
    test.setTimeout(120_000);
    const c = await seededAs(page, baseURL!, `렌더러 C4 ${input}`);
    await holdRenderer(page, LATE);
    await page.goto(`/c/${c.id}`);
    const shownAt = await firstAnswerAt(page);
    const place = await readingPlace(page, null, "word");
    // The spec's conversation as drawn (four finished answers or more, twice the thread's height, its last answer too).
    const shape = await seedShape(page);
    expectSeedShape(shape);
    const top0 = shape.top;
    // A finger's move in one stroke (about 0.5 s): longer strokes ended after a renderer 1 s late had come.
    await place.move(
      () => (input === "wheel" ? wheelUp(page, 600) : touchUp(page, 340)),
      input === "touch" ? "held" : "scrolls",
    );
    const endedAt = await place.endedAt();
    // The move's input as the page had it — its first wheel or touchstart — within 0.5 s of the first display.
    const first = await firstInputAt(page);
    expect(first?.type, "the move's input reached the page").toBe(input === "wheel" ? "wheel" : "touchstart");
    expect(first!.t, "…after the answers' first display").toBeGreaterThanOrEqual(shownAt);
    expect(first!.t - shownAt, "…within 0.5 s of it (ms)").toBeLessThanOrEqual(500);
    expect(top0 - (await seedShape(page)).top, "moved up by the user (px)").toBeGreaterThanOrEqual(300);
    await expect
      .poll(async () => (await assetTimes(page, c.id)).chunkEnd, {
        message: "the renderer's chunk never came",
      })
      .not.toBeNull();
    const assets = await assetTimes(page, c.id);
    // From where the move ended to 1 s after the later of that and the chunk's arrival.
    const end = Math.max(endedAt, assets.chunkEnd!) + 1000;
    const r = await place.until(end);
    // The window's closing frame (the place's last one), as recorded then.
    const closing = closingFrame(await logSince(page, end), end);
    info.annotations.push({
      type: "reading place",
      description: JSON.stringify({
        ...r,
        shownAt,
        inputAt: first!.t,
        endedAt,
        end,
        closing: closing && { t: closing.t, plain: closing.plain },
        ...assets,
      }),
    });
    expect(r.word, "a word at the thread's top where the move ended").not.toBeNull();
    expect(r.max, "the reading place's largest move, in words (px)").toBeLessThanOrEqual(2);
    // "↓ 맨 아래로" (as in C5: its state is drawn a frame or so after the scroll that moved the thread away) within 100 ms
    // of where the move ended, then in every frame.
    expect(r.jumpOn, "↓ 맨 아래로 shown").not.toBeNull();
    expect(r.jumpOn!, "↓ 맨 아래로 within 100 ms (ms)").toBeLessThanOrEqual(100);
    expect(r.jumpKept, "↓ 맨 아래로 in every frame since").toBe(true);
    expect(closing, "the window's closing frame").not.toBeNull();
    expect(closing!.plain, "plain-text fallbacks in the thread at the window's end").toBe(0);
  });

test("C5: 결과 주소로 새로 연 페이지 — 렌더러가 늦게 와도 대상 메시지가 움직이지 않는다", async ({
  page,
  baseURL,
}, info) => {
  test.setTimeout(150_000);
  const c = await seededAs(page, baseURL!, "렌더러 C5");
  // The target: an answer after the four of C4, with long ones after it (opened at the end, it is out of view).
  await post(page.request, baseURL!, c.id, "/burst 300");
  for (let i = 0; i < 2; i++) await post(page.request, baseURL!, c.id, "/burst 900");
  const items = (
    (await (await page.request.get(`/api/conversations/${c.id}/messages`)).json()) as {
      items: { id: string; role: string; parts?: ListedPart[] }[];
    }
  ).items;
  const answers = items.filter((m) => m.role === "assistant");
  expect(answers).toHaveLength(7);
  // (No text part marked plain, #242: every `.md.plain` is the renderer's fallback.)
  expect(plainPartsIn(items), "text parts marked plain").toBe(0);
  const target = `m-${answers[4]!.id}`;
  await holdRenderer(page, LATE);
  await page.addInitScript(
    (t) => ((window as unknown as { __followTarget: string }).__followTarget = t),
    target,
  );
  await page.goto(`/c/${c.id}#${target}`);
  await expect(page.locator(`[id="${target}"]`)).toBeInViewport({ timeout: 10_000 });
  // The spec's premise, as drawn: four finished answers or more above the target.
  const above = await answersAbove(page, target);
  expect(above.finished, "finished answers above the target").toBeGreaterThanOrEqual(4);
  await expect
    .poll(async () => (await assetTimes(page, c.id)).chunkEnd, { message: "the renderer's chunk never came" })
    .not.toBeNull();
  const assets = await assetTimes(page, c.id);
  const log0 = await logSince(page);
  const i0 = log0.findIndex((f) => f.targetIn);
  expect(i0, "the target in view").toBeGreaterThanOrEqual(0);
  const end = Math.max(log0[i0]!.t, assets.chunkEnd!) + 1000;
  await frameAfter(page, end);
  const win = targetWindow(await logSince(page), end);
  expect(win, "the frames from the target's coming into view to the window's end").not.toBeNull();
  // "↓ 맨 아래로" after the link's move (as before: its state is drawn a frame or so after the move).
  const v = targetVerdict(win!);
  const closing = win!.at(-1)!;
  info.annotations.push({
    type: "target",
    description: JSON.stringify({
      ...v,
      from: win![0]!.t,
      gapAtEntry: win![0]!.gap,
      end,
      above,
      plainAtEnd: closing.plain,
      ...assets,
    }),
  });
  // The seed's premise: two long answers after it — the target comes into view far from the end (the button due).
  expect(v.far, "the target more than 80 px from the end as it came into view").toBe(true);
  expect(v.problems).toEqual([]);
  expect(closing.plain, "plain-text fallbacks in the thread at the window's end").toBe(0);
});

test("C6: 처음 연 대화를 맨 아래에서 — 렌더러가 늦게 와도 맨 아래에 남는다", async ({
  page,
  baseURL,
}, info) => {
  test.setTimeout(120_000);
  const c = await seededAs(page, baseURL!, "렌더러 C6");
  await holdRenderer(page, LATE);
  await page.goto(`/c/${c.id}`);
  const shownAt = await firstAnswerAt(page);
  await expect
    .poll(async () => (await assetTimes(page, c.id)).chunkEnd, { message: "the renderer's chunk never came" })
    .not.toBeNull();
  const assets = await assetTimes(page, c.id);
  const from = Math.max(shownAt, assets.chunkEnd!);
  await frameAfter(page, from + 1000);
  const log = await logSince(page);
  const atEnd = log.find((f) => f.t >= from && f.gap <= 2);
  const closing = closingFrame(log, from + 1000);
  info.annotations.push({
    type: "end",
    description: JSON.stringify({
      shownAt,
      from,
      atEnd: atEnd?.t ?? null,
      plainAtEnd: closing?.plain,
      ...assets,
    }),
  });
  expect(atEnd, "≤ 2 px from the bottom").toBeDefined();
  expect(atEnd!.t - from, "within 1 s (ms)").toBeLessThanOrEqual(1000);
  expect(
    log.filter((f) => f.t <= from + 1000).some((f) => f.jump),
    "↓ 맨 아래로 shown",
  ).toBe(false);
  expect(closing, "the window's closing frame").not.toBeNull();
  expect(closing!.plain, "plain-text fallbacks in the thread at the window's end").toBe(0);
  // C4's conversation, as the spec has it.
  expectSeedShape(await seedShape(page));
});

test("C8a: 렌더러가 오지 않으면 목록 응답 뒤 2초에 평문으로 보인다", async ({ page, baseURL }, info) => {
  test.setTimeout(120_000);
  const c = await seededAs(page, baseURL!, "렌더러 C8a");
  await holdRenderer(page, null);
  await page.goto(`/c/${c.id}`);
  const shownAt = await firstAnswerAt(page);
  const assets = await assetTimes(page, c.id);
  const first = (await logSince(page, shownAt))[0]!;
  const wait = waitFromList(shownAt, assets.messagesEnd);
  info.annotations.push({ type: "first display", description: JSON.stringify({ wait, shownAt, ...assets }) });
  expect(assets.chunkEnd, "the chunk held back").toBeNull();
  expect(wait, "from the list's response — recorded, before the first display (ms)").not.toBeNull();
  expect(wait!).toBeGreaterThanOrEqual(1700);
  expect(wait!).toBeLessThanOrEqual(2300);
  expect(first.plain, "as plain text, in that very frame").toBeGreaterThan(0);
  expectSeedShape(await seedShape(page));
});

test("C8b: 첫 표시 실측 — 렌더러를 늦추지 않으면 목록 응답 뒤 얼마 만에 답이 보이나", async ({
  page,
  baseURL,
}, info) => {
  test.setTimeout(120_000);
  const c = await seededAs(page, baseURL!, "렌더러 C8b");
  await page.goto(`/c/${c.id}`);
  const shownAt = await firstAnswerAt(page);
  const assets = await assetTimes(page, c.id);
  const first = (await logSince(page, shownAt))[0]!;
  const wait = waitFromList(shownAt, assets.messagesEnd);
  info.annotations.push({
    type: "first display",
    description: JSON.stringify({ wait, shownAt, plain: first.plain, ...assets }),
  });
  expect(wait, "from the list's response — recorded, before the first display (ms)").not.toBeNull();
  expect(wait!, "within the cap (ms)").toBeLessThanOrEqual(2300);
  expectSeedShape(await seedShape(page));
});

test("첫 표시를 기다리는 동안 보낸 글은 말풍선이나 목록으로 프레임마다 보이고, 목록은 바로 보인다", async ({
  page,
  baseURL,
}, info) => {
  test.setTimeout(120_000);
  const c = await seededAs(page, baseURL!, "렌더러 첫 표시 전 전송");
  await holdRenderer(page, null);
  const text = `첫 표시 전 보내기 ${Date.now()}`;
  await page.addInitScript((t) => ((window as unknown as { __followText: string }).__followText = t), text);
  await page.goto(`/c/${c.id}`);
  // The list read, nothing drawn: the first display waits for the renderer.
  await expect.poll(async () => (await assetTimes(page, c.id)).messagesEnd).not.toBeNull();
  expect(
    (await logSince(page)).some((f) => f.answersIn),
    "drawn before the renderer",
  ).toBe(false);
  await box(page).fill(text);
  const t0 = await pageNow(page);
  await box(page).press("Enter");
  const shownAt = await firstAnswerAt(page);
  expect(shownAt - t0, "the list shown at once (ms)").toBeLessThanOrEqual(500);
  await expect(page.getByTestId("assistant")).toHaveCount(5, { timeout: 30_000 });
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete", {
    timeout: 30_000,
  });
  await runEnded(page.request, c.id);
  const done = await pageNow(page);
  await frameAfter(page, done + 500);
  const log = await logSince(page, t0);
  const first = log.findIndex((f) => f.textIn);
  info.annotations.push({ type: "sent", description: JSON.stringify({ first: log[first]?.t, t0, shownAt }) });
  expect(first, "the sent text shown").toBeGreaterThanOrEqual(0);
  expect(log[first]!.t - t0, "within 0.5 s (ms)").toBeLessThanOrEqual(500);
  expect(
    log.slice(first).every((f) => f.textIn),
    "the sent text in every frame since (its bubble, then the list)",
  ).toBe(true);
});

/** A schedule's result in a conversation of its own (FR-8.3): "새 결과" until it is seen. */
async function scheduleResult(page: Page, baseURL: string) {
  const s = (await (
    await page.request.post("/api/schedules", {
      data: { name: "첫 표시 결과", prompt: "결과 하나", timing: { type: "daily", time: "08:00" } },
      headers: csrf(baseURL),
    })
  ).json()) as { id: string };
  expect((await page.request.post(`/api/schedules/${s.id}/run`, { headers: csrf(baseURL) })).status()).toBe(
    201,
  );
  await expect
    .poll(
      async () => {
        const runs = (await (await page.request.get(`/api/schedules/${s.id}/runs`)).json()) as {
          runs: { status: string; resultSavedAt: number | null }[];
        };
        return runs.runs[0]?.status === "succeeded" && runs.runs[0].resultSavedAt !== null;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  return ((await (await page.request.get(`/api/schedules/${s.id}`)).json()) as { conversationId: string })
    .conversationId;
}

const newResult = async (page: Page, id: string) =>
  ((await (await page.request.get(`/api/conversations/${id}`)).json()) as { newResult: boolean }).newResult;

test("예약 결과는 그려진 뒤에 읽음 — 첫 표시 전에 떠나면 '새 결과'가 남는다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(150_000);
  const me = await newMember(browser, baseURL!, "first-display-result");
  await signIn(page, baseURL!, me);
  await instrument(page);
  const id = await scheduleResult(page, baseURL!);
  // Earlier answers too: the list needs the renderer.
  for (const text of ["/md", "/burst 300"]) await post(page.request, baseURL!, id, text);
  expect(await newResult(page, id)).toBe(true);
  await holdRenderer(page, null);
  await page.goto(`/c/${id}`);
  await expect.poll(async () => (await assetTimes(page, id)).messagesEnd).not.toBeNull();
  expect(
    (await logSince(page)).some((f) => f.answersIn),
    "drawn before the renderer",
  ).toBe(false);
  // Left before it was shown (inside the app), past the cap: still a new result.
  await page.evaluate(() => {
    history.pushState(null, "", "/");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await page.waitForTimeout(2500);
  expect(await newResult(page, id), "seen without being shown").toBe(true);
  // Shown (another tab of the same account, the renderer not held): seen.
  const again = await browser.newContext({ baseURL: baseURL!, serviceWorkers: "block" });
  try {
    await again.addCookies(await page.context().cookies());
    const p2 = await again.newPage();
    await p2.goto(`/c/${id}`);
    await expect(p2.getByTestId("assistant").first()).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => newResult(p2, id), { timeout: 15_000 }).toBe(false);
  } finally {
    await again.close();
  }
});

test("예약 결과 — 대화를 다시 읽지 못해 스레드 대신 '열 수 없어요'가 보이는 동안 목록이 와도 '새 결과'가 남는다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(150_000);
  const me = await newMember(browser, baseURL!, "first-display-result-missing");
  await signIn(page, baseURL!, me);
  await instrument(page);
  const id = await scheduleResult(page, baseURL!);
  for (const text of ["/md", "/burst 300"]) await post(page.request, baseURL!, id, text);
  expect(await newResult(page, id)).toBe(true);
  // The conversation's reads: the first answered, later ones refused (the query's own retry too).
  let convReads = 0;
  let refuse = false;
  await page.route(
    (u) => u.pathname === `/api/conversations/${id}`,
    (route) => {
      if (route.request().method() !== "GET") return route.continue();
      convReads++;
      if (!refuse) return route.continue();
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "unavailable", message: "synthetic" } }),
      });
    },
  );
  // Its list's first read held until the conversation's read has failed.
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let held = 0;
  await page.route(
    (u) => u.pathname === `/api/conversations/${id}/messages`,
    async (route) => {
      if (route.request().method() === "GET" && held++ === 0) await gate;
      await route.continue().catch(() => {});
    },
  );
  await page.goto(`/c/${id}`);
  await expect.poll(() => convReads).toBeGreaterThan(0);
  await expect.poll(() => held).toBeGreaterThan(0);
  // Read again once it is stale (5 s): the window shown again — refused, so the thread goes ("열 수 없어요").
  await page.waitForTimeout(5_500);
  refuse = true;
  await page.evaluate(() => dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByRole("heading", { name: "대화를 열 수 없어요" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("thread")).toHaveCount(0);
  // The list comes now, the renderer too (not held): past the first display's cap, still a new result.
  release();
  await expect.poll(async () => (await assetTimes(page, id)).messagesEnd, { timeout: 15_000 }).not.toBeNull();
  await page.waitForTimeout(2500);
  await expect(page.getByTestId("thread")).toHaveCount(0);
  expect(await newResult(page, id), "seen while its thread was not on screen").toBe(true);
});

// (A fresh conversation for the account's own new-chat flow is not gated: nothing in its list needs the renderer.)
test("새 대화의 첫 요청은 기다리지 않는다 — 렌더러를 붙잡아도 말풍선과 답 칸이 바로 보인다", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await member(page, baseURL!, "first-display-new");
  await instrument(page);
  await holdRenderer(page, null);
  await page.goto("/");
  const text = `새 대화 첫 요청 ${Date.now()}`;
  await box(page).fill(text);
  await box(page).press("Enter");
  await page.waitForURL(/\/c\/[^/#?]+$/);
  await expect(page.getByTestId("user-message").last()).toContainText(text);
  await expect(page.getByTestId("assistant")).toHaveCount(1, { timeout: 15_000 });
  const id = new URL(page.url()).pathname.split("/c/")[1]!;
  await runEnded(page.request, id);
  // Its answer, with the renderer held: plain text (as before #358).
  await expect(thread(page).locator(".md.plain").first()).toBeVisible();
});
