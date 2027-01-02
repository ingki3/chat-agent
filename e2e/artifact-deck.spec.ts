import crypto from "node:crypto";
import { expect, test, type Browser, type FrameLocator, type Page } from "@playwright/test";
import type { DeckStyle } from "../packages/shared/src/index.js";
import { deckHtml } from "../apps/server/src/artifacts/deck.js";
import { MOM, csrf, newConversation, newMember, signIn, useAccount } from "./helpers.js";

/**
 * A slide deck on its artifact page (#478 C4) and on a public page (C8): the page the server makes of a deck's slides,
 * paged with its buttons, keys and swipes inside the app's sandboxed frame. FakeRuntime's commands hand over a page, not
 * slides, so the page is made here by the same function the tool uses (that the tool does: artifact-deck.test.ts).
 */
const LONG = Array.from({ length: 60 }, (_, i) => `- 줄 ${i + 1}`).join("\n");
const INERT =
  '<script>document.title="ran"</script>\n\n<img src="x" onerror="document.title=1">\n\n[눌러](javascript:alert(1))';
const SLIDES = [
  "# 표지\n\n한 줄",
  '## 차트\n\n```chart\n{"type":"bar","labels":["가","나"],"series":[{"name":"값","values":[3,5]}]}\n```',
  `## 긴 장\n\n${LONG}\n\n마지막 줄`,
  `## 글자\n\n${INERT}`,
  "## 출처\n\n- [기관 자료](https://example.com/report)",
];

/** Makes the deck in a conversation of its own; the artifact's id, and the console's errors from here on. */
async function deck(page: Page, baseURL: string, style?: DeckStyle) {
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(e.message));
  await useAccount(page, MOM);
  const title = `발표 ${crypto.randomUUID().slice(0, 8)}`;
  const conv = await newConversation(page.request, baseURL, title);
  const r = await page.request.post(`/api/conversations/${conv.id}/messages`, {
    data: { text: `/artifact html ${title}\n${deckHtml(title, SLIDES, style)}` },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  let id = "";
  await expect
    .poll(async () => {
      const list = await page.request.get(`/api/conversations/${conv.id}/artifacts`);
      return (id = ((await list.json()) as { items: { id: string }[] }).items[0]?.id ?? "");
    })
    .not.toBe("");
  return { id, title, chat: `/c/${conv.id}`, errors };
}

/** Which slide shows: what the deck says, and the one that fills its window. */
const at = (f: FrameLocator) => async () => [
  await f.locator("output").textContent(),
  await f.locator("main").evaluate((m) => m.scrollLeft / m.clientWidth),
];
const slide = (n: number) => [`${n} / ${SLIDES.length}`, n - 1];

/**
 * One finger over 60% of the frame's width, held still before it lifts (no fling: under half, the slide goes back).
 * Touch events as a touchscreen sends them, not CDP's `synthesizeScrollGesture`: on Linux headless Chromium that sends a
 * press and a release with no move in between (see `touchUp` in thread-follow-helpers).
 */
async function swipe(page: Page, to: 1 | -1, halfway?: () => Promise<void>) {
  const box = (await page.getByTestId("artifact-frame").boundingBox())!;
  const from = box.x + box.width * (to < 0 ? 0.8 : 0.2);
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from, y }] });
    for (let i = 1; i <= 10; i++) {
      const x = from + (to * box.width * 0.6 * i) / 10;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] });
      await page.waitForTimeout(16);
      if (i === 5) await halfway?.();
    }
    await page.waitForTimeout(120);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

async function pagesThrough(page: Page, baseURL: string, style?: DeckStyle) {
  const { id, errors } = await deck(page, baseURL, style);
  await page.goto(`/a/${id}`);
  await expect(page.getByTestId("artifact-frame")).toHaveAttribute("sandbox", "allow-scripts");
  const f = page.frameLocator("[data-testid=artifact-frame]");
  const shown = at(f);
  const next = f.getByRole("button", { name: "다음 장" });
  const back = f.getByRole("button", { name: "이전 장" });
  await expect.poll(shown).toEqual(slide(1));
  await expect(back).toBeDisabled();
  await next.click();
  await expect.poll(shown).toEqual(slide(2));
  await expect(f.locator("section").nth(1).locator("svg:visible")).toHaveCount(1);
  await back.click();
  await expect.poll(shown).toEqual(slide(1));

  // The frame has been touched: its keys work.
  await f.locator("h1").click();
  for (const [key, n] of [
    ["ArrowRight", 2],
    ["PageDown", 3],
    [" ", 4],
    ["ArrowLeft", 3],
    ["PageUp", 2],
    ["End", 5],
    ["ArrowRight", 5],
    ["Home", 1],
    ["ArrowLeft", 1],
  ] as const) {
    await page.keyboard.press(key);
    await expect.poll(shown, key).toEqual(slide(n));
  }
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
  await expect.poll(shown).toEqual(slide(5));
  await expect(next).toBeDisabled();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(shown).toEqual(slide(4));
  // Tags a slide writes are its text; nothing of them runs.
  await expect(f.locator("section").nth(3)).toContainText('<script>document.title="ran"</script>');
  await expect(f.locator("section").nth(3)).toContainText("onerror=");
  await expect(f.locator("section img, section script")).toHaveCount(0);
  await expect(f.getByText("눌러")).toHaveAttribute("href", "");

  // A long slide scrolls inside itself, to its last line.
  await page.keyboard.press("ArrowLeft");
  await expect.poll(shown).toEqual(slide(3));
  const last = f.getByText("마지막 줄");
  await expect(last).not.toBeInViewport();
  await f.locator("section").nth(2).hover();
  await page.mouse.wheel(0, 20_000);
  await expect(last).toBeInViewport();
  await expect.poll(shown).toEqual(slide(3));

  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: height, height: width });
  await expect.poll(shown).toEqual(slide(3));
  await page.setViewportSize({ width, height });
  await expect.poll(shown).toEqual(slide(3));
  expect(errors).toEqual([]);

  // A link never takes the deck away: a tab of its own, which the app's frame does not open.
  await page.keyboard.press("End");
  await expect.poll(shown).toEqual(slide(5));
  await f.getByText("기관 자료").click();
  await expect.poll(() => errors.some((e) => e.includes("allow-popups"))).toBe(true);
  expect(page.context().pages()).toHaveLength(1);
  await expect.poll(shown).toEqual(slide(5));
}
test("pages with its buttons and keys, stops at both ends, keeps its slide when the window changes", async ({
  page,
  baseURL,
}) => pagesThrough(page, baseURL!));
for (const style of ["conclusion", "evidence", "bigword"] as const)
  test(`so does one of the style ${style} (#591 C5)`, async ({ page, baseURL }) =>
    pagesThrough(page, baseURL!, style));

test("pages with a swipe, one slide each", async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, "a touch screen's");
  const { id } = await deck(page, baseURL!);
  await page.goto(`/a/${id}`);
  const f = page.frameLocator("[data-testid=artifact-frame]");
  const shown = at(f);
  await expect.poll(shown).toEqual(slide(1));
  await f.getByRole("button", { name: "다음 장" }).tap();
  await expect.poll(shown).toEqual(slide(2));
  await swipe(page, -1);
  await expect.poll(shown).toEqual(slide(3));
  await swipe(page, -1);
  await expect.poll(shown).toEqual(slide(4));
  await swipe(page, 1);
  await expect.poll(shown).toEqual(slide(3));
  // Turned sideways (the frame as wide as the window by then): the same slide, and the next swipe goes on from it.
  const main = f.locator("main");
  const narrow = await main.evaluate((m) => m.clientWidth);
  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width: height, height: width });
  await expect.poll(() => main.evaluate((m) => m.clientWidth)).toBeGreaterThan(narrow);
  await expect.poll(shown).toEqual(slide(3));
  await swipe(page, -1);
  await expect.poll(shown).toEqual(slide(4));
});

test("a swipe goes on when only the frame's height changes under it", async ({ page, baseURL, isMobile }) => {
  test.skip(!isMobile, "a touch screen's");
  const { id } = await deck(page, baseURL!);
  await page.goto(`/a/${id}`);
  const f = page.frameLocator("[data-testid=artifact-frame]");
  await expect.poll(at(f)).toEqual(slide(1));
  const height = () => f.locator("html").evaluate(() => innerHeight);
  const before = await height();
  // As a phone's address bar or keyboard does.
  await swipe(page, -1, async () => {
    await page.getByTestId("artifact-frame").evaluate((e, h) => (e.style.maxHeight = `${h}px`), before - 60);
    await expect.poll(height).toBeLessThan(before);
  });
  await expect.poll(at(f)).toEqual(slide(2));
});

async function pagesInPublic(page: Page, baseURL: string, browser: Browser, style?: DeckStyle) {
  const { id } = await deck(page, baseURL, style);
  const r = await page.request.post(`/api/artifacts/${id}/public-links`, {
    data: { version: 1, expiresInDays: 7 },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  const { path } = (await r.json()) as { path: string };
  const stranger = await browser.newContext({ baseURL });
  const visitor = await stranger.newPage();
  await visitor.goto(path);
  const f = visitor.frameLocator("[data-testid=public-frame]");
  await expect.poll(at(f)).toEqual(slide(1));
  await f.getByRole("button", { name: "다음 장" }).click();
  await expect.poll(at(f)).toEqual(slide(2));
  await visitor.keyboard.press("End");
  await expect.poll(at(f)).toEqual(slide(5));
  await stranger.close();
}
test("pages on a public page too, for a visitor without an account", async ({ page, baseURL, browser }) =>
  pagesInPublic(page, baseURL!, browser));
for (const style of ["conclusion", "evidence", "bigword"] as const)
  test(`so does one of the style ${style} on a public page (#591 C5)`, async ({ page, baseURL, browser }) =>
    pagesInPublic(page, baseURL!, browser, style));

test("is called 발표 자료 on its card, its page and in the list; a version that is a page of one's own, HTML (#738 C8, C9)", async ({
  page,
  baseURL,
}) => {
  const { id, title, chat } = await deck(page, baseURL!);
  await page.goto(chat);
  await expect(page.getByTestId("artifact-card")).toContainText("발표 자료 · v1 만듦");
  await page.goto(`/a/${id}`);
  const kind = page.getByTestId("artifact-kind");
  await expect(kind).toHaveText("발표 자료");
  const item = page.getByTestId("artifact-item").filter({ hasText: title });
  const views = page.getByRole("group", { name: "보기 방식" });
  await page.goto("/artifacts");
  for (const view of ["카드", "목록"]) {
    await views.getByRole("button", { name: view, exact: true }).click();
    await expect(item).toContainText("발표 자료 · v1");
  }

  const r = await page.request.post(`/api${chat.replace("/c/", "/conversations/")}/messages`, {
    data: { text: `/artifact-update ${id} content\n<main><p>직접 쓴 쪽</p></main>` },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  await page.goto(`/a/${id}`);
  await expect(page.getByTestId("artifact-version")).toHaveValue("2");
  await expect(kind).toHaveText("HTML");
  await page.getByTestId("artifact-version").selectOption("1");
  await expect(kind).toHaveText("발표 자료");
  await page.goto("/artifacts");
  await expect(item).toContainText("HTML · v2");
  await page.goto(chat);
  const cards = page.getByTestId("artifact-card");
  await expect(cards.nth(0)).toContainText("발표 자료 · v1 만듦");
  await expect(cards.nth(1)).toContainText("HTML 아티팩트 · v2 새 버전");
});

test("a shared conversation left open: its card follows the reply's second version, by that version's name (#738 C8, C9)", async ({
  page,
  baseURL,
  browser,
}) => {
  test.setTimeout(60_000);
  await useAccount(page, MOM);
  const viewer = await newMember(browser, baseURL!, "deck-viewer");
  const title = `두 번 ${crypto.randomUUID().slice(0, 8)}`;
  const conv = await newConversation(page.request, baseURL!, title);
  const shared = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(shared.status()).toBe(201);
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);

  // v1 a page of one's own; the same reply makes it a deck 14 s later.
  const r = await page.request.post(`/api/conversations/${conv.id}/messages`, {
    data: {
      text: `/artifact-twice-slow html ${title}\n<main><p>직접 쓴 쪽</p></main>\n===\n${deckHtml(title, SLIDES)}`,
    },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  await vpage.goto(`/shared/${((await shared.json()) as { id: string }).id}`);
  const card = vpage.getByTestId("shared-view").getByTestId("artifact-card");
  await expect(card).toContainText("HTML 아티팩트 · v1 만듦", { timeout: 10_000 });
  await expect(card).toContainText("발표 자료 · v2 새 버전", { timeout: 25_000 });
  await ctx.close();
});
