import { expect, test, type Browser, type Page } from "@playwright/test";
import { ADMIN, csrf, newMember, signIn, useAccount } from "./helpers.js";

/**
 * 회의록 모드 (#273 stage ②) in desktop Chromium with a fake microphone (`--use-fake-device-for-media-stream`: a
 * beeping track) and the permission prompt answered (`--use-fake-ui-for-media-stream`). The e2e server
 * (FAKE_RUNTIME) transcribes with a scripted runner (no ffmpeg, no model — `apps/server/src/meetings/fixture.ts`)
 * and cuts pieces of 4 seconds. The switch is server-wide and so is the one recording a server allows: these tests run
 * one after another, in the desktop project only.
 */
test.describe.configure({ mode: "serial" });
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
  permissions: ["microphone"],
});
// eslint-disable-next-line no-empty-pattern -- Playwright fixtures are named by destructuring; none are needed here.
test.beforeEach(({}, info) => {
  test.skip(info.project.name !== "desktop", "a server-wide switch and one recording per server");
});

async function setSwitch(browser: Browser, baseURL: string, enabled: boolean) {
  const ctx = await browser.newContext({ baseURL });
  const p = await ctx.newPage();
  await useAccount(p, ADMIN);
  const r = await p.request.put("/api/admin/meetings", { data: { enabled }, headers: csrf(baseURL) });
  expect(r.status()).toBe(200);
  await ctx.close();
}
// Only where the tests ran: the other projects' (skipped) workers must not turn the switch off under a recording.
test.afterAll(async ({ browser, baseURL }, info) => {
  if (info.project.name !== "desktop") return;
  await setSwitch(browser, baseURL!, false);
});

async function member(page: Page, browser: Browser, baseURL: string, label: string) {
  const m = await newMember(browser, baseURL, label);
  await signIn(page, baseURL, m);
  return m;
}

test("switched off (the default): no entry on the new-conversation screen, the API refuses", async ({
  page,
  browser,
  baseURL,
}) => {
  await setSwitch(browser, baseURL!, false);
  await member(page, browser, baseURL!, "meeting-off");
  await page.goto("/");
  await expect(page.getByLabel("메시지 입력")).toBeVisible();
  await expect(page.getByRole("heading", { name: "무엇을 도와드릴까요?" })).toBeVisible();
  await expect(page.getByTestId("meeting-start")).toHaveCount(0);
  const r = await page.request.post("/api/meetings", { data: {}, headers: csrf(baseURL!) });
  expect([r.status(), (await r.json()).error]).toEqual([403, "meeting_disabled"]);
});

test("a browser that cannot record is told so, and no meeting is made", async ({
  page,
  browser,
  baseURL,
}) => {
  await setSwitch(browser, baseURL!, true);
  await member(page, browser, baseURL!, "meeting-old");
  await page.addInitScript(() => {
    Object.defineProperty(window, "MediaRecorder", { value: undefined, configurable: true });
  });
  await page.goto("/");
  const start = page.getByTestId("meeting-start");
  await expect(start.getByTestId("meeting-privacy")).toHaveText(
    "음성은 이 Mac에서만 받아쓰고, 받아쓴 글은 선택한 런타임에 전달돼요",
  );
  await start.getByRole("button", { name: "🎙️ 회의록 모드로 시작" }).click();
  await expect(start.getByTestId("meeting-start-notice")).toContainText("회의 녹음을 지원하지 않아요");
  await expect(page).toHaveURL(/\/$/);
  const st = await (await page.request.get("/api/meetings")).json();
  expect(st.open).toBeNull();
  const list = await (await page.request.get("/api/conversations")).json();
  expect(list.items).toEqual([]);
});

test("start → pieces → the transcript with provisional speakers → 회의 종료; at 390 px too", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await setSwitch(browser, baseURL!, true);
  await member(page, browser, baseURL!, "meeting-rec");
  await page.goto("/");
  const start = page.getByTestId("meeting-start").getByRole("button", { name: "🎙️ 회의록 모드로 시작" });
  // A double click makes one meeting.
  await start.dblclick();
  await expect(page).toHaveURL(/\/c\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/")[2]!;
  const panel = page.getByTestId("meeting-panel");
  await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect(panel.getByTestId("meeting-finish")).toBeVisible();
  // Pieces of 4 s: three of them transcribed (two sentences each), with times and speaker numbers.
  await expect
    .poll(async () => panel.getByTestId("meeting-line").count(), { timeout: 45_000 })
    .toBeGreaterThanOrEqual(6);
  await expect(panel.getByTestId("meeting-line").first()).toContainText("[00:00]");
  await expect(panel.getByTestId("meeting-line").first()).toContainText("가짜 받아쓰기");
  await expect(panel.locator(".meeting-speaker").first()).toContainText(/화자 \d/);
  await expect(panel.getByTestId("meeting-progress")).toContainText("까지 받아씀");
  const pieces = (await (await page.request.get(`/api/meetings/${id}`)).json()).pieces;
  expect(pieces.done).toBeGreaterThanOrEqual(3);

  // The narrow screen: nothing wider than the window.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toBeVisible();
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(wide).toBeLessThanOrEqual(390);
  const box = (await panel.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await expect(panel.getByTestId("meeting-finish")).toBeInViewport();

  await panel.getByTestId("meeting-finish").click();
  await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 끝", { timeout: 30_000 });
  await expect(panel.getByTestId("meeting-finish")).toHaveCount(0);
  const v = await (await page.request.get(`/api/meetings/${id}`)).json();
  expect(v).toMatchObject({ status: "ended", errorCode: null });
  expect(v.expectedLastSeq).toBeGreaterThanOrEqual(3);
  expect(v.pieces.missing).toBe(0);
  // The recording is over: the new-conversation screen offers a new one again, and the meeting is never shared.
  const share = await page.request.post(`/api/conversations/${id}/shares`, {
    data: { target: { audience: "family" }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect([share.status(), (await share.json()).error]).toEqual([409, "meeting_private"]);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "🎙️ 회의록 모드로 시작" })).toBeEnabled();
});
