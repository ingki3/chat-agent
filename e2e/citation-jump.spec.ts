import { expect, test, type Page } from "@playwright/test";
import { MOM, csrf, newConversation, newMember, signIn, useAccount } from "./helpers.js";
import {
  citationPressedTwice,
  expectParagraphKept,
  box,
  frameAfter,
  gap,
  instrument,
  jumpButton,
  logSince,
  pageNow,
  post,
  scrollUp,
  settled,
  still,
  thread,
} from "./thread-follow-helpers.js";

/**
 * #356 C2: the two buttons that move to a paragraph without a source ("⚠️ 출처 표시 없는 문단 N개", "다음 ↓") move a
 * conversation's thread at once. A smooth move is still under way when the user presses again, and what was left of it
 * then counted as the user coming back down: the thread followed the growing answer again, and the paragraph being read
 * was pushed away. A shared conversation follows nothing: it moves smoothly, as before.
 */

/** A conversation with a long answer, then one with two paragraphs without a source; open at its end. */
async function openCited(page: Page, baseURL: string, long = true) {
  await useAccount(page, MOM);
  await instrument(page);
  const c = await newConversation(page.request, baseURL, `출처 문단 이동 ${Date.now()}`);
  if (long) await post(page.request, baseURL, c.id, "/burst 300");
  await post(page.request, baseURL, c.id, "/cite partial");
  await page.goto(`/c/${c.id}`);
  await expect(page.getByTestId("assistant")).toHaveCount(long ? 2 : 1);
  return c.id;
}

for (const entry of ["warning", "next"] as const)
  for (const second of ["margin", "same"] as const)
    test(`C2: '${entry === "warning" ? "⚠️ 출처 표시 없는 문단" : "다음 ↓"}'으로 옮긴 직후 ${second === "margin" ? "여백을" : "같은 자리를"} 한 번 더 눌러도 그 문단에 머문다`, async ({
      page,
      baseURL,
      isMobile,
    }) => {
      test.setTimeout(60_000);
      // Tall enough on the desktop that the first paragraph, too, lands within 80 px of the end — from where a move
      // down that counts as the user's has the thread follow again.
      if (!isMobile && entry === "warning") await page.setViewportSize({ width: 1280, height: 880 });
      const id = await openCited(page, baseURL!);
      const r = await citationPressedTwice(page, id, { entry, second, mobile: isMobile });
      expect(r.gap, "the paragraph's place is within 80 px of the end").toBeLessThanOrEqual(80);
      expectParagraphKept(r);
      await expect(jumpButton(page)).toBeVisible();
    });

test("C2 (정상 이동): 옮긴 뒤에도 그 자리에 '다음 ↓'가 있어 다시 누르면 그다음 문단으로 간다", async ({
  page,
  baseURL,
  isMobile,
}) => {
  // Everything fits: nothing scrolls, so the button stays where it is.
  await page.setViewportSize({ width: isMobile ? 412 : 1280, height: 1400 });
  await openCited(page, baseURL!, false);
  const reply = page.getByTestId("assistant");
  const warning = reply.getByTestId("citation-missing-warning");
  await expect(warning).toHaveJSProperty("tagName", "BUTTON", { timeout: 15_000 });
  await (isMobile ? warning.tap() : warning.click());
  const next = reply.getByTestId("citation-missing-next");
  const marks = reply.getByTestId("citation-missing");
  await expect(marks.nth(0)).toBeFocused();
  await still(page);
  expect(await thread(page).evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  const b = (await next.boundingBox())!;
  const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  for (const n of [1, 0]) {
    const under = await page.evaluate(
      (p) => document.elementFromPoint(p.x, p.y)?.closest("button")?.getAttribute("data-testid"),
      at,
    );
    expect(under).toBe("citation-missing-next");
    await (isMobile ? page.touchscreen.tap(at.x, at.y) : page.mouse.click(at.x, at.y));
    await expect(marks.nth(n)).toBeFocused();
    await page.waitForTimeout(120);
  }
  expect(await gap(page)).toBe(0);
});

test("#325: 답이 끝나 질문의 '✎ 수정'이 돌아와도 위에서 읽던 문단은 움직이지 않는다", async ({
  page,
  baseURL,
  isMobile,
}) => {
  test.setTimeout(60_000);
  const id = await openCited(page, baseURL!);
  await settled(page, id);
  // The question above the paragraph being read: its button goes at a send and comes back at the end of the answer.
  const question = page.locator(`[data-testid="user-message"]`).nth(1);
  const edit = question.getByRole("button", { name: "수정" });
  const mark = page.getByTestId("assistant").nth(1).locator(".md p").last();
  await expect(question).toContainText("/cite partial");
  await expect(edit).toBeVisible();
  await mark.evaluate((el) => {
    el.id = "read-325";
    (window as unknown as { __followTarget: string }).__followTarget = el.id;
  });
  /** The meta line's height, and how far below its question the paragraph is. */
  const places = async () => {
    const q = (await question.boundingBox())!;
    const m = (await question.locator(".meta").boundingBox())!;
    return { meta: m.height, below: (await mark.boundingBox())!.y - q.y };
  };
  const before = await places();

  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  await page.route(`**/api/conversations/${id}/messages`, async (route) => {
    if (route.request().method() === "POST") await gate;
    return route.fallback();
  });
  await box(page).fill("/long 60");
  await box(page).press("Enter");
  await expect(edit).toHaveCount(0);
  await still(page);
  const t = (await thread(page).boundingBox())!;
  const q = (await question.boundingBox())!;
  await scrollUp(page, Math.max(150, Math.round(t.y + 40 - q.y)), isMobile);
  await still(page);
  // Both on the screen: what changes above it is made up for by the browser's scroll anchoring, what is on it is not.
  await expect(question.locator(".bubble")).toBeInViewport({ ratio: 1 });
  await expect(mark).toBeInViewport({ ratio: 1 });
  await expect(jumpButton(page)).toBeVisible();
  const during = await places();
  const top = (await mark.boundingBox())!.y;
  const from = await pageNow(page);
  await frameAfter(page, from);
  go();
  await expect(page.getByTestId("assistant")).toHaveCount(3, { timeout: 15_000 });
  await settled(page, id);
  await expect(edit).toBeVisible();
  await frameAfter(page, await pageNow(page));
  const after = await places();
  const log = await logSince(page, from);
  const moved = Math.max(
    ...log.map((f) => (f.targetTop === null ? Infinity : Math.abs(f.targetTop - top))),
    Math.abs((await mark.boundingBox())!.y - top),
  );
  test.info().annotations.push({
    type: "edit button back",
    description: JSON.stringify({ before, during, after, moved, frames: log.length }),
  });
  expect.soft(during.meta, "the meta line without its button (px)").toBeCloseTo(before.meta, 1);
  expect.soft(after.meta, "the meta line with its button back (px)").toBeCloseTo(during.meta, 1);
  expect.soft(during.below, "the paragraph below its question, once sent (px)").toBeCloseTo(before.below, 1);
  expect.soft(after.below, "the paragraph below its question, at the end (px)").toBeCloseTo(during.below, 1);
  expect.soft(moved, "the paragraph's largest move until the answer ended (px)").toBeLessThan(0.1);
});

test("공유 화면의 문단 이동은 지금처럼 부드럽다", async ({ page, browser, baseURL, isMobile }) => {
  test.setTimeout(60_000);
  const owner = await newMember(browser, baseURL!, "jump-owner");
  const viewer = await newMember(browser, baseURL!, "jump-viewer");
  await signIn(page, baseURL!, owner);
  const c = await newConversation(page.request, baseURL!, `출처 문단 이동 공유 ${Date.now()}`);
  await post(page.request, baseURL!, c.id, "/burst 300");
  await post(page.request, baseURL!, c.id, "/cite partial");
  await post(page.request, baseURL!, c.id, "/burst 300");
  const share = await page.request.post(`/api/conversations/${c.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const { id } = (await share.json()) as { id: string };
  await page.context().clearCookies();
  await signIn(page, baseURL!, viewer);
  await page.goto(`/shared/${id}`);
  const view = page.getByTestId("shared-view");
  const warning = view.getByTestId("citation-missing-warning");
  await expect(warning).toHaveJSProperty("tagName", "BUTTON", { timeout: 15_000 });
  // The buttons near the top of the screen: the way back up to the first paragraph is long enough to be seen moving.
  await warning.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const mark = view.getByTestId("citation-missing").first();
  // The paragraph's top edge in every frame until it has rested for 30 of them.
  await mark.evaluate((el) => {
    const w = window as unknown as { __tops: number[]; __rested: boolean };
    w.__tops = [el.getBoundingClientRect().top];
    w.__rested = false;
    let same = 0;
    const tick = () => {
      const top = el.getBoundingClientRect().top;
      same = top === w.__tops.at(-1) ? same + 1 : 0;
      if (!same) w.__tops.push(top);
      if (w.__tops.length > 1 && same >= 30) w.__rested = true;
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await (isMobile ? warning.tap() : warning.click());
  await expect(mark).toBeFocused();
  await page.waitForFunction(() => (window as unknown as { __rested: boolean }).__rested);
  const tops = await page.evaluate(() => (window as unknown as { __tops: number[] }).__tops);
  test.info().annotations.push({ type: "shared move", description: JSON.stringify(tops) });
  await expect(mark).toBeInViewport();
  expect(Math.abs(tops.at(-1)! - tops[0]!), "the move (px)").toBeGreaterThan(50);
  // The frames on the way (the marks take room as they open: one of them is that).
  expect(tops.length, "places on the way").toBeGreaterThan(4);
});
