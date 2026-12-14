import { expect, test, type Page } from "@playwright/test";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";
import {
  box,
  followedResearch,
  frameAfter,
  gap,
  instrument,
  jumpButton,
  logSince,
  openSeeded,
  pageNow,
  placeStart,
  post,
  scrollUp,
  still,
} from "./thread-follow-helpers.js";

/**
 * #344 (spec v2): a 🔬 깊이 조사 question sticks the thread to the bottom like a send — once the server has taken it and
 * its card is drawn, wherever the user was reading — and the thread keeps following the card through its stages (the
 * plan to approve, the research, the end with its report); "↓ 맨 아래로" never shows unless the user moves the thread.
 * A question the server refuses (409 `research_busy`: one job at a time per person) leaves the thread where it was,
 * its error in the composer. Each test has an account of its own; the FakeRuntime answers the job's steps
 * (`fake-research.ts` — "느린 조사" makes them take a while).
 */

const QUESTION = "느린 조사: 10월 반도체 수출 동향을 깊이 조사해 줘";

/** An account of its own, signed in (one 🔬 job at a time per person). */
async function member(page: Page, baseURL: string, label: string) {
  const who = await newMember(page.context().browser()!, baseURL, label);
  await signIn(page, baseURL, who);
}

/**
 * A Claude conversation twice the thread's height or more, opened at its end and settled — its last answer a long one,
 * so that a move up of 600 px ends inside its words.
 */
async function seeded(page: Page, baseURL: string) {
  await instrument(page);
  const c = await newConversation(page.request, baseURL, `깊이 조사 따라가기 ${Date.now()}`);
  for (const text of ["/burst 300", "/burst 300", "/burst 900"])
    await post(page.request, baseURL, c.id, text);
  await openSeeded(page, c.id);
  const t = await page
    .getByTestId("thread")
    .evaluate((el) => ({ content: el.scrollHeight, view: el.clientHeight }));
  expect(t.content, "the conversation twice the thread's height or more (px)").toBeGreaterThanOrEqual(
    2 * t.view,
  );
  return c;
}

/** The user scrolls up 600 px (wheel, a finger on a phone): the button shows, the thread far from its end. */
async function readUp(page: Page, mobile: boolean) {
  await scrollUp(page, 600, mobile);
  await still(page);
  await expect(jumpButton(page)).toBeVisible();
  expect(await gap(page), "far from the end (px)").toBeGreaterThan(300);
}

const ask =
  (page: Page, text = QUESTION) =>
  async () => {
    await box(page).fill(text);
    await page.getByTestId("research-start").click();
  };

for (const where of ["bottom", "reading"] as const)
  test(`C1${where === "bottom" ? "a: 맨 아래에서" : "b: 위로 올려 읽던 중"} 🔬로 보내면 카드가 보일 때 맨 아래에 붙고, 계획·진행·끝을 따라간다`, async ({
    page,
    baseURL,
    isMobile,
  }) => {
    test.setTimeout(180_000);
    await member(page, baseURL!, `research-follow-${where}`);
    await seeded(page, baseURL!);
    if (where === "reading") await readUp(page, isMobile);
    await followedResearch(page, ask(page), "answer");
  });

test("C2a: 새 대화 화면에서 🔬로 시작하면 대화 화면의 스레드가 붙은 때부터 카드를 따라간다", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await member(page, baseURL!, "research-follow-new");
  await instrument(page);
  await page.goto("/");
  await box(page).fill(QUESTION);
  await followedResearch(page, () => page.getByTestId("research-start").click(), "thread");
});

test("C2b: 스레드보다 긴 질문(2,000자 이내)도 카드의 아래 끝이 보이고 따라간다", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await member(page, baseURL!, "research-follow-long");
  await seeded(page, baseURL!);
  const long =
    `${QUESTION} ${"지역별·품목별 흐름과 전년 같은 달 대비 변화를 하나씩 자세히 짚어 줘. ".repeat(60)}`
      .slice(0, 2000)
      .trim();
  expect(long.length).toBeGreaterThan(1500);
  await followedResearch(page, ask(page, long), "answer");
  // The question itself is taller than the thread: its bottom shows above the card, its top may not.
  const question = page.getByTestId("user-message").last();
  const h = await question.evaluate((el) => el.getBoundingClientRect().height);
  const th = await page.getByTestId("thread").evaluate((el) => el.clientHeight);
  test.info().annotations.push({ type: "heights", description: JSON.stringify({ question: h, thread: th }) });
  expect(h, "the question taller than the thread (px)").toBeGreaterThan(th);
});

test("🔬 뒤 목록 다시 읽기가 실패하면, 파일 목록 읽기가 아직이어도 나중 읽기가 가져온 카드로 끌어내리지 않는다", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(150_000);
  await member(page, baseURL!, "research-reread-failed");
  const c = await seeded(page, baseURL!);
  await readUp(page, isMobile);
  // After the question: the list's read refused (and its retry), the files' read held until the end.
  let asked = false;
  let refused = 0;
  let filesHeld = 0;
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  await page.route(
    (u) => u.pathname === `/api/conversations/${c.id}/research`,
    async (route) => {
      asked = true;
      await route.continue();
    },
  );
  await page.route(
    (u) => u.pathname === `/api/conversations/${c.id}/messages`,
    async (route) => {
      if (route.request().method() === "GET" && asked && refused < 2) {
        refused++;
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "unavailable", message: "synthetic" } }),
        });
      }
      await route.continue();
    },
  );
  await page.route(
    (u) => u.pathname === `/api/conversations/${c.id}/files`,
    async (route) => {
      if (asked) {
        filesHeld++;
        await gate;
      }
      await route.continue().catch(() => {});
    },
  );
  try {
    await box(page).fill(QUESTION);
    const t0 = await pageNow(page);
    await page.getByTestId("research-start").click();
    // The server took it; both reads of the list after it failed — its card not drawn, the files' read on its way.
    await expect.poll(() => refused, { timeout: 15_000 }).toBe(2);
    await expect(page.getByText("메시지를 불러오지 못했어요")).toHaveCount(1, { timeout: 15_000 });
    await expect(page.getByTestId("research-card")).toHaveCount(0);
    expect(filesHeld, "the files' read held").toBeGreaterThan(0);
    // A later read (the window shown again) brings the card: the thread stays where the user reads.
    await page.evaluate(() => dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByTestId("research-card")).toHaveCount(1, { timeout: 15_000 });
    const cardAt = await pageNow(page);
    await frameAfter(page, cardAt + 1000);
    const log = await logSince(page, t0);
    const near = log.filter((f) => f.gap <= 300).map((f) => Math.round(f.t - t0));
    const noButton = log.filter((f) => !f.jump).map((f) => Math.round(f.t - t0));
    test.info().annotations.push({
      type: "reread failed",
      description: JSON.stringify({ frames: log.length, cardAt: cardAt - t0, near, noButton }),
    });
    expect(near, "frames within 300 px of the end (ms after the click)").toEqual([]);
    expect(noButton, "frames without ↓ 맨 아래로 (ms after the click)").toEqual([]);
  } finally {
    release();
  }
});

test("C3: 다른 깊이 조사가 진행 중이면 거절 — 오류는 입력창에, 글은 그대로, 읽던 자리와 버튼도 그대로", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(150_000);
  await member(page, baseURL!, "research-busy");
  await seeded(page, baseURL!);
  // Another conversation's job, through the API: approved just before the question (busy while it researches).
  const other = await newConversation(page.request, baseURL!, `다른 조사 ${Date.now()}`);
  const started = await page.request.post(`/api/conversations/${other.id}/research`, {
    data: { text: "느린 조사: 다른 질문의 흐름을 알려 줘" },
    headers: csrf(baseURL!),
  });
  expect(started.status()).toBe(201);
  const job = ((await started.json()) as { job: { id: string } }).job.id;
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/api/research/${job}`)).json()) as { status: string }).status,
      { timeout: 20_000 },
    )
    .toBe("awaiting_approval");
  await readUp(page, isMobile);
  await box(page).fill(QUESTION);
  const approved = await page.request.post(`/api/research/${job}/approve`, {
    data: {},
    headers: csrf(baseURL!),
  });
  expect(approved.status()).toBe(200);
  // The reading place, in words, from before the click.
  const place = await placeStart(page, "word");
  const t0 = await pageNow(page);
  await page.getByTestId("research-start").click();
  const refused = page.locator(".composer [role=alert]").filter({ hasText: "진행 중인 깊이 조사가 있어요" });
  await expect(refused).toBeVisible({ timeout: 1000 });
  const shownBy = await pageNow(page);
  expect(shownBy - t0, "the refusal shown within 1 s of the click (ms, at most)").toBeLessThanOrEqual(1000);
  const r = await place.until(shownBy + 1000);
  test.info().annotations.push({ type: "reading place", description: JSON.stringify(r) });
  expect(r.word, "a word at the thread's top when the question was asked").not.toBeNull();
  expect(r.max, "the reading place's largest move, in words (px)").toBeLessThanOrEqual(2);
  expect(r.jumpEvery, "↓ 맨 아래로 in every frame").toBe(true);
  await expect(box(page)).toHaveValue(QUESTION);
  await expect(page.getByTestId("research-card")).toHaveCount(0);
});
