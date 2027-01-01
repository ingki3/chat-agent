import { expect, test } from "@playwright/test";
import { SON, newConversation, useAccount } from "./helpers.js";
import {
  box,
  dragScrollbarUp,
  instrument,
  jumpButton,
  openSeeded,
  readingPlace,
  readUpThenBack,
  scrollTop,
  seedConversation,
  still,
  thread,
} from "./thread-follow-helpers.js";

/**
 * #279 spec v2 C3 — the thread's scrollbar dragged up by the user stops the following like any other move of theirs.
 * Headless Chromium hides scrollbars (Playwright adds --hide-scrollbars): this file shows them, as classic ones of their
 * own width (overlay scrollbars — macOS's default — have none to drag). Should a browser still draw none, the test says
 * so instead of passing.
 */
test.use({
  launchOptions: {
    ignoreDefaultArgs: ["--hide-scrollbars"],
    args: ["--disable-features=OverlayScrollbar,FluentOverlayScrollbar"],
  },
});

for (const when of ["before", "growing"] as const)
  test(
    `C3 scrollbar · ${when === "before" ? "보낸 직후 답이 시작되기 전" : "답이 자라는 중"}: 스크롤바를 끌어 올리면 멈추고 읽던 자리가 남으며, 버튼으로 돌아가면 다시 따라간다`,
    { tag: "@slow" },
    async ({ page, baseURL }, info) => {
      test.skip(info.project.name !== "desktop", "a scrollbar to drag: the desktop project");
      test.setTimeout(150_000);
      await useAccount(page, SON);
      await instrument(page);
      const c = await seedConversation(page, baseURL!, "스크롤바");
      await openSeeded(page, c.id);
      const width = await thread(page).evaluate((el) => (el as HTMLElement).offsetWidth - el.clientWidth);
      test.skip(width === 0, "no scrollbar to drag in this browser (width 0)");
      // Lets the held send go (nothing to let go otherwise).
      let go = (): void => {};
      if (when === "before") {
        const p = new Promise<void>((r) => (go = r));
        await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
          if (route.request().method() !== "POST") return route.fallback();
          await p;
          return route.fallback();
        });
      }
      await box(page).fill("/long 300");
      await box(page).press("Enter");
      const reply = page.getByTestId("assistant").nth(3);
      if (when === "growing") await expect(reply).toContainText("단어30", { timeout: 15_000 });
      else await expect(page.getByTestId("user-message").last()).toHaveAttribute("data-pending", "sending");
      const replyId = when === "growing" ? await reply.getAttribute("id") : null;
      // The reading place: where the drag's scroll ended (the first frame at its highest point), judged from there on —
      // before the held send goes and its answer comes.
      const place = await readingPlace(page, replyId);
      const top0 = await scrollTop(page);
      await place.move(() => dragScrollbarUp(page, 600), "held");
      await expect(jumpButton(page)).toBeVisible({ timeout: 500 });
      await still(page);
      expect(top0 - (await scrollTop(page)), "moved up by the user (px)").toBeGreaterThanOrEqual(300);
      go();
      await readUpThenBack(page, c.id, reply, place);
    },
  );

test("#668: 스크롤바가 자리를 차지하는 좁은 화면에서, 이어서 할 일로 처음 넘치게 되어도 글이 움직이지 않는다", async ({
  page,
  baseURL,
}, info) => {
  test.skip(info.project.name !== "desktop", "classic scrollbars: the desktop project");
  await page.setViewportSize({ width: 390, height: 700 });
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, "스크롤바가 생길 때");
  let go!: () => void;
  const held = new Promise<void>((r) => (go = r));
  await page.route(`**/api/conversations/${c.id}/messages/*/next`, async (route) => {
    await held;
    await route.fulfill({ json: { items: ["표로 정리해줘", "더 짧게 줄여줘", "영어로 옮겨줘"] } });
  });
  await page.goto(`/c/${c.id}`);
  const asked = page.waitForRequest((r) => r.url().endsWith("/next"));
  await box(page).fill("짧은 질문을 하나 합니다 ".repeat(4));
  await box(page).press("Enter");
  await asked;
  // Just short of overflowing.
  const height = await page.evaluate(() => {
    const t = document.querySelector(".thread")!;
    return window.innerHeight - (t.clientHeight - (t.querySelector(".col")!.clientHeight + 36));
  });
  await page.setViewportSize({ width: 390, height: Math.ceil(height) + 40 });
  const place = () =>
    page.evaluate(() => {
      const t = document.querySelector(".thread")!;
      const at = document.querySelector('[data-testid="assistant"]')!.getBoundingClientRect();
      return { over: t.scrollHeight > t.clientHeight, at: [at.top, at.left, at.width].map(Math.round) };
    });
  // The thread has followed the new size before anything comes under it.
  await still(page);
  const before = await place();
  go();
  await expect(page.getByTestId("next-steps")).toBeVisible();
  const after = await place();
  expect([before.over, after.over]).toEqual([false, true]);
  expect(after.at).toEqual(before.at);
});
