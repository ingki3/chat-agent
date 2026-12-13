import { expect, test, type Page } from "@playwright/test";
import { SON, useAccount } from "./helpers.js";
import {
  box,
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

/** Drags the thread's scrollbar thumb so the content moves up by about `px`. */
async function dragScrollbarUp(page: Page, px: number) {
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
  await page.mouse.up();
}

for (const when of ["before", "growing"] as const)
  test(`C3 scrollbar · ${when === "before" ? "보낸 직후 답이 시작되기 전" : "답이 자라는 중"}: 스크롤바를 끌어 올리면 멈추고 읽던 자리가 남으며, 버튼으로 돌아가면 다시 따라간다`, async ({
    page,
    baseURL,
  }, info) => {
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
    await place.move(() => dragScrollbarUp(page, 600));
    await expect(jumpButton(page)).toBeVisible({ timeout: 500 });
    await still(page);
    expect(top0 - (await scrollTop(page)), "moved up by the user (px)").toBeGreaterThanOrEqual(300);
    go();
    await readUpThenBack(page, c.id, reply, place);
  });
