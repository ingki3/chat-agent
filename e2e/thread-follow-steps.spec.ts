import { expect, test, type Page } from "@playwright/test";
import { SON, useAccount } from "./helpers.js";
import {
  box,
  gap,
  instrument,
  jumpButton,
  logSince,
  openSeeded,
  pageNow,
  readingPlace,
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
 * #485: one small move up (over 16 px) stops the thread's following, so reading up a little at a time never ends in
 * being pulled back down; slips of a px or two do not stop it; coming back down to the end follows again. Judged on every
 * painted frame (thread-follow-helpers.ts `instrument`), with real browser input. The order of the browser's events and
 * the exact limits are in apps/web/test/chat-scroll.test.ts.
 */

const lines = (what: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${what} ${i + 1}번째 문단입니다.\n`);
/** An answer growing word by word (20 words a second); what it shows once under way. */
const growing = (words: number) => ({ text: `/long ${words}`, shown: "단어10 " });
/** An answer that waits `pauses` × 1.5 s before its rest comes; what it shows once it waits. */
const paused = (pauses: number) => ({
  text: ["/mdecho", ...lines("앞", 5), ...Array<string>(pauses).fill("@@pause@@"), ...lines("뒤", 20)].join(
    "\n",
  ),
  shown: "앞 5번째 문단입니다.",
});

/** A long conversation at its end, that answer under way. */
async function answering(page: Page, baseURL: string, answer: { text: string; shown: string }) {
  await useAccount(page, SON);
  await instrument(page);
  const c = await seedConversation(page, baseURL, "조금씩 올려 읽기");
  await openSeeded(page, c.id);
  await box(page).fill(answer.text);
  await box(page).press("Enter");
  await expect(page.getByTestId("assistant").nth(3)).toContainText(answer.shown, { timeout: 15_000 });
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(2);
  return c.id;
}

/** The user pushes the thread up with a finger by about `px` (the view goes down), held still before it lifts. */
async function touchDown(page: Page, px: number) {
  const t = (await thread(page).boundingBox())!;
  const x = Math.round(t.x + t.width / 2);
  const from = Math.round(t.y + t.height - 96); // above "↓ 맨 아래로", which floats over the thread's end
  const d = Math.min(px + 16, Math.round(t.height - 120)); // about 16 px go before it scrolls
  const cdp = await page.context().newCDPSession(page);
  try {
    const touch = (type: "touchStart" | "touchMove", y: number) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: [{ x, y }] });
    await touch("touchStart", from);
    for (let i = 1; i <= 8; i++) {
      await touch("touchMove", from - Math.round((d * i) / 8));
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(120);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

/** The focus in the thread, moving nothing: the arrows and End scroll it. */
const focusThread = async (page: Page) => {
  const focused = await thread(page).evaluate((el) => {
    const b = el.querySelector<HTMLElement>(".msg.assistant .actions button");
    b?.focus({ preventScroll: true });
    return !!b && document.activeElement === b;
  });
  expect(focused, "focus in the thread").toBe(true);
};

const INPUTS = [
  { input: "wheel", project: "desktop" },
  { input: "arrowUp", project: "desktop" },
  { input: "touch", project: "mobile" },
] as const;

for (const { input, project } of INPUTS)
  for (const when of ["quiet", "growing"] as const)
    for (const times of [1, 5])
      test(`#485 C1 ${input} · 답이 ${when === "quiet" ? "멈춘 동안" : "자라는 동안"} ${times === 1 ? "40px 한 번" : "조금씩 5번"} 올리면 첫 번째에서 멈추고, 답이 끝날 때까지 읽던 자리가 남는다`, async ({
        page,
        baseURL,
      }, info) => {
        test.skip(info.project.name !== project, `${input}: the ${project} project`);
        const id = await answering(
          page,
          baseURL!,
          when === "growing" ? growing(120) : paused(times === 1 ? 2 : 3),
        );
        if (input === "arrowUp") await focusThread(page);
        const px = times === 1 ? 40 : 45;
        const place = await readingPlace(page);
        const t0 = await pageNow(page);
        for (let i = 0; i < times; i++) {
          const top = await scrollTop(page);
          await place.move(
            async () => {
              if (input === "wheel") await wheelUp(page, px);
              else if (input === "touch") await touchUp(page, px);
              else await page.keyboard.press("ArrowUp"); // 40 px
            },
            input === "touch" ? "held" : "scrolls",
          );
          await still(page); // 400 ms without a scroll: the next one is a gesture of its own
          const up = top - (await scrollTop(page));
          // Nothing grows meanwhile: what the user moved, less than the 80 px that used to stop it. (Growing, `top` may
          // be read before the answer's last growth was followed.)
          if (when === "quiet") {
            expect(up, `move ${i + 1} (px)`).toBeGreaterThanOrEqual(38);
            expect(up, `move ${i + 1} (px)`).toBeLessThanOrEqual(60);
          }
        }
        const ended = await place.endedAt();
        await settled(page, id);
        const r = await place.until(await pageNow(page));
        const log = (await logSince(page, t0)).filter((f) => f.t >= t0);
        // "↓ 맨 아래로": within 0.5 s of the first frame stopped and over 80 px from the end, and in every frame from then on
        // — and never gone again once it came, those first 0.5 s too (`turns`).
        const far = log.findIndex((f) => f.gap > 80);
        const late = log.filter((f) => far >= 0 && f.t >= log[far]!.t + 500 && !f.jump);
        const turns = log.filter((f, i) => i > 0 && f.jump !== log[i - 1]!.jump).length;
        info.annotations.push({
          type: "reading place",
          description: JSON.stringify({
            ...r,
            ended,
            far: log[far]?.t,
            late: late.length,
            turns,
            end: log.at(-1)?.gap,
          }),
        });
        expect(r.frames).toBeGreaterThan(10);
        expect(r.max, "the reading place's largest move until the answer's end (px)").toBeLessThanOrEqual(2);
        expect(far, "the answer's end went over 80 px away").toBeGreaterThanOrEqual(0);
        expect(late.length, "frames without the button, 0.5 s after it was due").toBe(0);
        expect(turns, "times the button came or went: once there, it never goes").toBe(1);
        await expect(jumpButton(page)).toBeVisible();
      });

test("#485: '↓ 맨 아래로'가 나와도 스레드의 크기가 그대로다 — 버튼이 커져도, 자리는 입력창 위 8px", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await useAccount(page, SON);
  const c = await seedConversation(page, baseURL!, "버튼의 자리");
  await openSeeded(page, c.id);
  const height = () => thread(page).evaluate((el) => el.getBoundingClientRect().height);
  const before = await height();
  await scrollUp(page, 200, isMobile);
  await expect(jumpButton(page)).toBeVisible();
  for (const size of ["", "28px"]) {
    await jumpButton(page).evaluate((el, s) => (el.style.fontSize = s), size);
    const button = (await jumpButton(page).boundingBox())!;
    const t = (await thread(page).boundingBox())!;
    expect(await height(), `the thread's height (${size || "the button as it is"})`).toBeCloseTo(before, 1);
    expect(t.y + t.height - (button.y + button.height), "px under the button").toBeCloseTo(8, 1);
  }
});

test("#485 C2: 답이 자라는 동안 휠이 1~2px씩 여섯 번 흔들려도 계속 따라간다", async ({
  page,
  baseURL,
}, info) => {
  test.skip(info.project.name !== "desktop", "a wheel: the desktop project");
  const id = await answering(page, baseURL!, growing(120));
  const t0 = await pageNow(page);
  for (const px of [1, 2, 2, 1, 2, 2]) {
    await wheelUp(page, px);
    await page.waitForTimeout(400); // each a gesture of its own
  }
  await settled(page, id);
  await expect.poll(() => gap(page)).toBeLessThanOrEqual(2);
  const log = await logSince(page, t0);
  expect(log.filter((f) => f.gap >= 1).length, "frames the slips moved it up in").toBeGreaterThan(0);
  expect(log.filter((f) => f.jump).length, "frames with the button").toBe(0);
});

for (const { input, project } of [
  { input: "wheel", project: "desktop" },
  { input: "End", project: "desktop" },
  { input: "touch", project: "mobile" },
] as const)
  test(`#485 C3 ${input}: 답이 자라는 동안 올려 읽다가 맨 아래까지 내려오면 다시 따라간다`, async ({
    page,
    baseURL,
    isMobile,
  }, info) => {
    test.skip(info.project.name !== project, `${input}: the ${project} project`);
    const id = await answering(page, baseURL!, growing(160));
    await scrollUp(page, 200, isMobile);
    await expect(jumpButton(page)).toBeVisible({ timeout: 2000 });
    await still(page);
    if (input === "wheel") await wheelUp(page, -2000);
    else if (input === "End") {
      await focusThread(page);
      await page.keyboard.press("End");
    } else await touchDown(page, Math.round(await gap(page)) + 40);
    await expect(jumpButton(page)).toHaveCount(0, { timeout: 2000 });
    await page.waitForTimeout(400); // that gesture is over
    const t0 = await pageNow(page);
    const words = await page.getByTestId("assistant").nth(3).textContent();
    await settled(page, id);
    await expect.poll(() => gap(page)).toBeLessThanOrEqual(2);
    const log = await logSince(page, t0);
    expect(words, "the answer went on after it").not.toContain("단어160");
    expect(log.filter((f) => f.jump).length, "frames with the button").toBe(0);
    expect(Math.max(...log.map((f) => f.gap)), "px from the end, at most").toBeLessThanOrEqual(80);
  });
