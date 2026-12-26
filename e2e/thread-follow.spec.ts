import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { MOM, SON, csrf, newMember, signIn, useAccount } from "./helpers.js";
import {
  begin,
  box,
  followed,
  gap,
  instrument,
  jumpButton,
  openSeeded,
  pageUp,
  placeStart,
  post,
  readingPlace,
  readUpThenBack,
  readWatch,
  refocus,
  runEnded,
  scrollTop,
  scrollUp,
  seedConversation,
  settled,
  still,
  thread,
  touchUp,
  wheelUp,
} from "./thread-follow-helpers.js";

/**
 * #279 (spec v2): after a request is sent the thread sticks to its bottom while the answer grows, and "↓ 맨 아래로"
 * never shows unless the user moved the thread away — the browser's own corrections (anchoring and clamping when
 * heights change) and late scroll events never count as the user. Places the user or the page chose stay: reading up
 * while it streams (wheel, PageUp, touch), a result link, a jump to an uncited paragraph. Every send is measured on its
 * own answer, in the page, frame by frame (thread-follow-helpers.ts `followed`, C1 ①–④).
 */

const send = async (page: Page, text: string) => {
  await box(page).fill(text);
  await box(page).press("Enter");
};

async function seeded(page: Page, baseURL: string, title: string, who = SON) {
  await useAccount(page, who);
  await instrument(page);
  const c = await seedConversation(page, baseURL, title);
  await openSeeded(page, c.id);
  return c;
}

const WORDS = [50, 100];

test(
  "C1: 긴 대화에서 연속 3번 보내도 매번 맨 아래에 붙어 따라가고 '↓ 맨 아래로'가 나오지 않는다",
  { tag: "@slow" },
  async ({ page, baseURL }) => {
    test.setTimeout(150_000);
    const c = await seeded(page, baseURL!, "따라가기 C1");
    // A reply streamed word by word, one that comes in big chunks (many words a frame, as a real reply often does),
    // and word by word again.
    for (const text of ["/long 120", "/burst 400", "/long 120"])
      await followed(
        page,
        () => c.id,
        () => send(page, text),
        { ref: "send", text, words: WORDS },
      );
  },
);

test(
  "C2a: 새 대화 화면에서 보낸 첫 요청 — 대화 화면의 스레드가 처음 연결된 때부터",
  { tag: "@slow" },
  async ({ page }) => {
    test.setTimeout(90_000);
    await useAccount(page, SON);
    await instrument(page);
    await page.goto("/");
    let id = "";
    await box(page).fill("/long 400");
    await followed(
      page,
      () => id,
      async () => {
        await box(page).press("Enter");
        await page.waitForURL(/\/c\/[^/#?]+$/);
        id = new URL(page.url()).pathname.split("/c/")[1]!;
      },
      { ref: "thread", text: "/long 400", words: WORDS },
    );
    // The answer outgrew the thread: following it was needed.
    expect(await thread(page).evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  },
);

test("C2b: 스레드보다 긴 요청 글 — 말풍선의 아래 끝이 보이고 따라간다", async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const c = await seeded(page, baseURL!, "긴 요청");
  const text = ["/long 120", ...Array.from({ length: 60 }, (_, i) => `긴 요청 줄 ${i + 1}`)].join("\n");
  await followed(
    page,
    () => c.id,
    () => send(page, text),
    { ref: "send", text, words: WORDS },
  );
  const bubble = (await page.getByTestId("user-message").last().boundingBox())!;
  expect(bubble.height).toBeGreaterThan((await thread(page).boundingBox())!.height);
});

test("C2c: 전송 확인을 못 한 요청 — 그 순간에도 맨 아래, 이어 '다시 보내기'", async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const c = await seeded(page, baseURL!, "확인 못 함");
  let lose = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !lose) return route.fallback();
    lose = false;
    return route.abort("connectionreset");
  });
  const text = "/long 120";
  // The lost send: its bubble at the bottom within 0.5 s of the Enter, the button never shown — and in the first frame
  // that says it was not confirmed, still at the bottom with the bubble and its "다시 보내기" in view.
  await begin(page, { ref: "send", text });
  await send(page, text);
  const unknown = page.getByTestId("send-unknown");
  await expect(unknown).toBeVisible({ timeout: 15_000 });
  // Its first frame saying so, and ① decided (seen, or 0.5 s past).
  await expect
    .poll(async () => {
      const w = await readWatch(page);
      return !!w?.unknown && (w.first !== null || (w.since ?? 0) > 520);
    })
    .toBe(true);
  const lost = (await readWatch(page))!;
  test.info().annotations.push({ type: "lost", description: JSON.stringify(lost) });
  expect(lost.first, "① ≤ 80 px with the bubble's bottom in view, ms after the Enter").not.toBeNull();
  expect(lost.first!).toBeLessThanOrEqual(500);
  expect(lost.unknown!.gap, "px from the bottom when it said so").toBeLessThanOrEqual(80);
  expect(lost.unknown!.bubbleIn, "its bubble's bottom in view then").toBe(true);
  expect(lost.unknown!.retryIn, "다시 보내기 in view then").toBe(true);
  expect(lost.jumps).toBe(0);
  const retry = unknown.getByRole("button", { name: "다시 보내기" });
  await expect(retry).toBeInViewport();
  // Measured again from the click itself — ② at both words of its answer.
  const retried = await followed(
    page,
    () => c.id,
    () => retry.click(),
    { ref: "click", selector: '[data-testid="send-unknown"] button', text, words: WORDS },
  );
  expect(retried.words, "② the retry's words").toEqual(WORDS);
  for (const n of WORDS) expect(retried.at[n], `② the retry's 단어${n}`).toBeDefined();
});

test("C2d: 답 마무리 중 누른 Enter — 실제로 자동 전송된 때부터 (#141)", async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  const c = await seeded(page, baseURL!, "대기 전송");
  // The read that confirms the run's end is held: the reply is complete, the conversation still busy.
  let holding = true;
  const held: Route[] = [];
  await page.route(`**/api/conversations/${c.id}/active-run`, (route) => {
    if (holding) held.push(route);
    else void route.continue();
  });
  await send(page, "/long 30");
  await expect(page.getByTestId("assistant")).toHaveCount(4);
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete", {
    timeout: 20_000,
  });
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "■ 중지" })).toBeVisible();
  await send(page, "/long 120");
  await expect(page.getByTestId("queued-send")).toContainText("끝나면 바로 보낼게요");
  await followed(
    page,
    () => c.id,
    async () => {
      holding = false;
      for (const r of held.splice(0)) await r.continue();
    },
    { ref: "post", conv: c.id, text: "/long 120", words: WORDS },
  );
});

test("C2f: 위로 올려 읽던 중 보내면 보내기가 이긴다 — 맨 아래로 가서 따라간다", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(90_000);
  const c = await seeded(page, baseURL!, "읽던 중 보냄");
  await scrollUp(page, 600, isMobile);
  await expect(jumpButton(page)).toBeVisible();
  await still(page);
  await followed(
    page,
    () => c.id,
    () => send(page, "/long 120"),
    {
      ref: "send",
      text: "/long 120",
      words: WORDS,
    },
  );
  await expect(jumpButton(page)).toHaveCount(0);
});

/** The user scrolls (their own input) until `target` is fully in the thread's view. */
async function scrollToSee(page: Page, target: Locator, mobile: boolean) {
  for (let i = 0; i < 15; i++) {
    if (
      await target.evaluate((el) => {
        const t = document.querySelector('[data-testid="thread"]')!.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return r.top >= t.top && r.bottom <= t.bottom;
      })
    )
      return;
    await scrollUp(page, 200, mobile);
    await still(page);
  }
  throw new Error("never in view");
}

test("C2g: ✎ 수정 후 다시 보내기 — 서버가 받아 새 답 칸이 보인 때부터", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(90_000);
  const c = await seeded(page, baseURL!, "수정 후 다시");
  const edit = page.getByTestId("user-message").last().getByRole("button", { name: "✎ 수정" });
  await scrollToSee(page, edit, isMobile);
  await edit.click();
  await page.getByLabel("메시지 수정").fill("/long 120");
  await followed(
    page,
    () => c.id,
    () => page.locator(".editbox").getByRole("button", { name: "다시 보내기" }).click(),
    { ref: "answer", words: WORDS },
  );
});

test("C2h: ↻ 다시 생성 — 서버가 받아 새 답 칸이 보인 때부터", async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  const c = await seeded(page, baseURL!, "다시 생성");
  await followed(
    page,
    () => c.id,
    () => send(page, "/long 120"),
    {
      ref: "send",
      text: "/long 120",
      words: WORDS,
    },
  );
  const again = page.getByTestId("assistant").last().getByRole("button", { name: "↻ 다시 생성" });
  await expect(again).toBeInViewport();
  await followed(
    page,
    () => c.id,
    () => again.click(),
    { ref: "answer", words: WORDS },
  );
});

test("C2i: 다이어그램 고치기 — 서버가 받아 새 답 칸이 보인 때부터", async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  const c = await seeded(page, baseURL!, "다이어그램 고치기");
  const broken = "flowchart TD\n  A[시작 --> B((";
  const text = `/mdecho\n그림입니다.\n\n\`\`\`mermaid\n${broken}\n\`\`\``;
  await followed(
    page,
    () => c.id,
    () => send(page, text),
    { ref: "send", text },
  );
  const fix = page.getByTestId("assistant").last().getByTestId("mermaid-fix");
  await expect(fix).toBeEnabled({ timeout: 20_000 });
  await expect(fix).toBeInViewport();
  await followed(
    page,
    () => c.id,
    () => fix.click(),
    { ref: "answer" },
  );
});

test("C2j: 대화를 불러오는 중에 누른 Enter — 소유가 확인되어 실제로 보낸 때부터", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(90_000);
  await useAccount(page, SON);
  await instrument(page);
  const c = await seedConversation(page, baseURL!, "보류 전송");
  // The conversation's own read waits: whose conversation it is stays unknown meanwhile (its messages show).
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  await page.route(`**/api/conversations/${c.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await gate;
    return route.fallback();
  });
  await page.goto(`/c/${c.id}`);
  await expect(page.getByTestId("assistant")).toHaveCount(3);
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(2);
  await send(page, "/long 120");
  await expect(page.getByTestId("queued-send")).toContainText("불러오면 바로 보낼게요");
  await followed(
    page,
    () => c.id,
    async () => open(),
    { ref: "post", conv: c.id, text: "/long 120", words: WORDS },
  );
});

const C3_INPUTS = [
  { input: "wheel", project: "desktop" },
  { input: "pageUp", project: "desktop" },
  { input: "touch", project: "mobile" },
] as const;

for (const { input, project } of C3_INPUTS)
  for (const when of ["before", "growing"] as const)
    test(
      `C3 ${input} · ${when === "before" ? "보낸 직후 답이 시작되기 전" : "답이 자라는 중"}: 위로 올리면 멈추고 읽던 자리가 남으며, 버튼으로 돌아가면 다시 따라간다`,
      { tag: "@slow" },
      async ({ page, baseURL }, info) => {
        test.skip(info.project.name !== project, `${input}: the ${project} project`);
        test.setTimeout(150_000);
        const c = await seeded(page, baseURL!, `올려 읽기 ${input}`);
        // Lets the held send go (nothing to let go otherwise).
        let go = (): void => {};
        if (when === "before") {
          // The send held back a moment at the network: the bubble shows, the answer has not started.
          const p = new Promise<void>((r) => (go = r));
          await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            await p;
            return route.fallback();
          });
        }
        await send(page, "/long 300");
        const reply = page.getByTestId("assistant").nth(3);
        if (when === "growing") await expect(reply).toContainText("단어30", { timeout: 15_000 });
        else await expect(page.getByTestId("user-message").last()).toHaveAttribute("data-pending", "sending");
        const replyId = when === "growing" ? await reply.getAttribute("id") : null;
        // The reading place: where the user's scroll ended (the first frame at its highest point), judged from there on —
        // before the held send goes and its answer comes.
        const place = await readingPlace(page, replyId);
        const top0 = await scrollTop(page);
        // A finger is held still before it lets go (`touchUp`); the wheel's and PageUp's scroll comes after the input.
        await place.move(
          async () => {
            if (input === "wheel") await wheelUp(page, 600);
            else if (input === "touch") await touchUp(page, 600);
            else await pageUp(page);
          },
          input === "touch" ? "held" : "scrolls",
        );
        await expect(jumpButton(page)).toBeVisible({ timeout: 500 });
        await still(page);
        // A page of a short thread can be under 300 px: the user presses again (focus still in the thread).
        for (let i = 0; input === "pageUp" && i < 2 && top0 - (await scrollTop(page)) < 300; i++) {
          await place.move(() => page.keyboard.press("PageUp"), "scrolls");
          await still(page);
        }
        expect(top0 - (await scrollTop(page)), "moved up by the user (px)").toBeGreaterThanOrEqual(300);
        go();
        await readUpThenBack(page, c.id, reply, place);
      },
    );

test("C3 (움직임 없는 입력): 답이 자라는 중의 Tab·여백 누름·탭은 따라가기를 끄지 않는다", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(90_000);
  const c = await seeded(page, baseURL!, "움직임 없는 입력");
  // While the answer grows (its height changes meanwhile): inputs that move nothing.
  const noise = (async () => {
    await expect(page.getByTestId("assistant").nth(3)).toContainText("단어20", { timeout: 15_000 });
    const t = (await thread(page).boundingBox())!;
    if (isMobile) {
      await page.touchscreen.tap(t.x + 4, t.y + t.height / 2);
      await page.touchscreen.tap(t.x + t.width / 2, t.y + t.height - 6);
    } else {
      await box(page).press("Tab");
      await page.mouse.click(t.x + 6, t.y + t.height / 2);
      await page.mouse.click(t.x + t.width / 2, t.y + t.height - 6);
    }
  })();
  await followed(
    page,
    () => c.id,
    () => send(page, "/long 150"),
    {
      ref: "send",
      text: "/long 150",
      words: WORDS,
    },
  );
  await noise;
});

/** px from the end at each ↓, before and after the page handled it (the thread moves in the key's own event). */
type Downs = { before: number; after: number }[];

test("#356 C4: 스레드 밖에서 ↑를 누르는 동안 답이 자랐으면, 이어 누른 첫 ↓에서 바로 맨 아래로 간다", async ({
  page,
  baseURL,
}, info) => {
  test.skip(info.project.name !== "desktop", "a keyboard: the desktop project");
  test.setTimeout(60_000);
  // The page's clock, stopped from the first ↑ and moved on between the keys: however slow the machine, no ↑ is over
  // (300 ms) before the key after it.
  await page.clock.install();
  const c = await seeded(page, baseURL!, "밀린 변화 따라잡기");
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="thread"]')!;
    const gap = () => el.scrollHeight - el.scrollTop - el.clientHeight;
    const downs: Downs = [];
    (window as unknown as { __downs: Downs }).__downs = downs;
    // The window hears a key before the page's own listeners (capture), and after them (bubble).
    const on = (capture: boolean, note: () => void) =>
      window.addEventListener("keydown", (e) => e.key === "ArrowDown" && note(), { capture });
    on(true, () => downs.push({ before: gap(), after: Number.NaN }));
    on(false, () => (downs.at(-1)!.after = gap()));
  });
  await send(page, "/long 60");
  const reply = page.getByTestId("assistant").nth(3);
  await expect(reply).toContainText("단어5", { timeout: 15_000 });
  // The focus outside the thread, not in a field: arrows scroll nothing there.
  const outside = page.getByRole("button", { name: "파일 첨부" });
  await outside.focus();
  await expect(outside).toBeFocused();
  // ↑ held down (a key repeats) until the answer is over: nothing grows after it, so nothing else brings the thread down.
  const stop = page.getByRole("button", { name: "■ 중지" });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await expect(async () => {
    await page.keyboard.press("ArrowUp");
    await page.clock.runFor(40);
    expect(await reply.getAttribute("data-status")).toBe("complete");
    expect(await stop.count()).toBe(0);
  }).toPass({ intervals: [40], timeout: 20_000 });
  // The rest of what the end changes (the buttons) is drawn under it too.
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("ArrowUp");
    await page.clock.runFor(40);
  }
  await page.keyboard.press("ArrowUp");
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("ArrowDown");
    await page.clock.runFor(240);
  }
  await page.clock.resume();
  const downs = await page.evaluate(() => (window as unknown as { __downs: Downs }).__downs);
  info.annotations.push({ type: "downs", description: JSON.stringify(downs) });
  expect(downs).toHaveLength(6);
  expect(downs[0]!.before, "the growth ↑ kept back").toBeGreaterThan(20);
  expect(Math.max(...downs.map((d) => d.after)), "px from the end after each ↓").toBeLessThanOrEqual(2);
  await expect(jumpButton(page)).toHaveCount(0);
  await settled(page, c.id);
});

/** A schedule's result in a conversation of its own, with its notification's link (FR-8.4). */
async function scheduleResult(page: Page, baseURL: string) {
  const s = (await (
    await page.request.post("/api/schedules", {
      data: { name: "따라가기 결과", prompt: "결과 하나", timing: { type: "daily", time: "08:00" } },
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
  const { conversationId } = (await (await page.request.get(`/api/schedules/${s.id}`)).json()) as {
    conversationId: string;
  };
  const items = (
    (await (await page.request.get("/api/notifications")).json()) as {
      items: { kind: string; url: string }[];
    }
  ).items;
  return { id: conversationId, url: items.find((n) => n.kind === "schedule_succeeded")!.url };
}

for (const cached of [false, true])
  test(`C4a: 결과 링크(캐시 ${cached ? "있음 — 대화를 읽고 알림함에 갔다가 돌아옴" : "없음"}) — 그 메시지에 머물고, 목록이 다시 읽혀 높이가 바뀌어도 남는다`, async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const me = await newMember(browser, baseURL!, "follow-link");
    await signIn(page, baseURL!, me);
    await instrument(page);
    const r = await scheduleResult(page, baseURL!);
    for (let i = 0; i < 3; i++) await post(page.request, baseURL!, r.id, "/burst 300");
    const target = page.locator(`[id="${r.url.split("#")[1]}"]`);
    if (cached) {
      await page.goto(`/c/${r.id}`);
      await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete");
      await expect(page.getByTestId("assistant")).toHaveCount(4);
      // To the notifications inside the app (the cache stays), then back by the result's notification.
      await page.evaluate(() => {
        history.pushState(null, "", "/notifications");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await page.getByTestId("notification").first().click();
      await expect(page).toHaveURL(new RegExp(`/c/${r.id}#m-`));
    } else await page.goto(r.url);
    await expect(target).toBeInViewport({ timeout: 10_000 });
    await expect(jumpButton(page)).toBeVisible();
    await still(page);
    // The list read again with a new answer in it (stale after 5 s, read on returning to the tab): the target stays —
    // followed in every frame meanwhile.
    const place = await placeStart(page);
    const h0 = await thread(page).evaluate((el) => el.scrollHeight);
    const tag = `꼬리-${Date.now()}`;
    await post(page.request, baseURL!, r.id, `/burst 200 ${tag}`);
    await page.waitForTimeout(5_500);
    await refocus(page);
    await expect(page.getByText(tag)).toHaveCount(1, { timeout: 10_000 });
    expect(await thread(page).evaluate((el) => el.scrollHeight)).toBeGreaterThan(h0);
    expect(await place.end(), "the shown place's largest move while the list grew (px)").toBeLessThanOrEqual(
      2,
    );
    await expect(target).toBeInViewport();
    await expect(jumpButton(page)).toBeVisible();
  });

test("C4a+C5: 결과 링크로 옮긴 뒤 대화 읽기가 실패했다 같은 화면에서 회복돼도 그 메시지로 돌아간다 (리뷰 1회차 #8)", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const me = await newMember(browser, baseURL!, "follow-link-again");
  await signIn(page, baseURL!, me);
  await instrument(page);
  const r = await scheduleResult(page, baseURL!);
  for (let i = 0; i < 3; i++) await post(page.request, baseURL!, r.id, "/burst 300");
  const target = page.locator(`[id="${r.url.split("#")[1]}"]`);
  let fail = false;
  await page.route(`**/api/conversations/${r.id}`, async (route) => {
    if (route.request().method() !== "GET" || !fail) return route.fallback();
    return route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  await page.goto(r.url);
  await expect(target).toBeInViewport({ timeout: 10_000 });
  await still(page);
  // The conversation's read fails (the thread goes), then succeeds on the same screen (a thread drawn again).
  fail = true;
  await page.waitForTimeout(5_500);
  await refocus(page);
  await expect(page.getByText("대화를 열 수 없어요")).toBeVisible({ timeout: 15_000 });
  fail = false;
  await refocus(page);
  await expect(page.getByTestId("assistant")).toHaveCount(4, { timeout: 15_000 });
  await expect(target).toBeInViewport();
  await expect(jumpButton(page)).toBeVisible();
});

test("C4b: 답이 자라는 중 앞 답의 '출처 표시 없는 문단'으로 옮기면 그 자리에 남는다", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(120_000);
  await useAccount(page, MOM);
  await instrument(page);
  await page.goto("/");
  await send(page, "/cite partial");
  await page.waitForURL(/\/c\/[^/#?]+$/);
  const id = new URL(page.url()).pathname.split("/c/")[1]!;
  const cited = page.getByTestId("assistant").first();
  await expect(cited).toHaveAttribute("data-status", "complete", { timeout: 30_000 });
  const warn = cited.getByTestId("citation-missing-warning");
  await expect(warn).toHaveJSProperty("tagName", "BUTTON", { timeout: 15_000 });
  await settled(page, id);
  await send(page, "/long 200");
  const reply = page.getByTestId("assistant").nth(1);
  await expect(reply).toContainText("단어10", { timeout: 15_000 });
  // The reading place: where the jump ended (the first frame at its highest point), through 50 more words.
  const place = await readingPlace(page, await reply.getAttribute("id"));
  await place.move(() => (isMobile ? warn.tap() : warn.click()), "scrolls");
  // The first uncited paragraph, focused and brought into view (CitationNote's jump, at once: #356) — the press
  // opened the marks (#391), and opening moves like the jump did, stopping the thread's following too.
  await expect(warn).toHaveAttribute("aria-expanded", "true");
  const mark = cited.getByTestId("citation-missing").first();
  await expect(mark).toBeFocused();
  await expect(mark).toBeInViewport();
  const r = await place.over(50);
  test.info().annotations.push({ type: "reading place", description: JSON.stringify(r) });
  expect(
    r.max,
    "the shown place's largest move from the jump's end through 50 more words (px)",
  ).toBeLessThanOrEqual(2);
  await expect(mark).toBeInViewport();
  await runEnded(page.request, id);
});

test("C5: 대화 읽기가 실패했다가 같은 화면에서 다시 읽히면, 새로 그려진 스레드도 따라간다", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(90_000);
  await useAccount(page, SON);
  await instrument(page);
  const c = await seedConversation(page, baseURL!, "조회 실패 회복");
  let fail = true;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  await page.route(`**/api/conversations/${c.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await gate;
    if (fail) return route.fulfill({ status: 503, json: { error: "unavailable" } });
    return route.fallback();
  });
  await page.goto(`/c/${c.id}`);
  // The thread is shown (its messages read) while the conversation's own read waits — then that read fails.
  await expect(page.getByTestId("assistant")).toHaveCount(3);
  await thread(page).evaluate((el) => (el.dataset.before = "1"));
  open();
  await expect(page.getByText("대화를 열 수 없어요")).toBeVisible({ timeout: 15_000 });
  await expect(thread(page)).toHaveCount(0);
  // Back on the same screen: read again the way the app does when the tab is shown again.
  fail = false;
  await refocus(page);
  await expect(page.getByTestId("assistant")).toHaveCount(3, { timeout: 15_000 });
  await expect(page.locator('[data-testid="thread"][data-before]')).toHaveCount(0); // a new thread element
  await settled(page, c.id);
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(2);
  await followed(
    page,
    () => c.id,
    () => send(page, "/long 150"),
    {
      ref: "send",
      text: "/long 150",
      words: WORDS,
    },
  );
});
