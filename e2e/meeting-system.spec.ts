import { expect, test, type Browser, type Page, type Route } from "@playwright/test";
import { ADMIN, csrf, newMember, signIn, useAccount } from "./helpers.js";

/**
 * 회의록 모드's system sound (#301) in the `meeting-system` project (playwright.config.ts): the browser answers the
 * share by itself with its fake screen — `displaySurface: "monitor"`, its sound the 330 Hz tone file. No real screen,
 * microphone or speaker is used, so this says nothing of a real Mac's sound (docs/ops.md §53.3). The share's end is the
 * track's `ended` event, fired by the test. One recording per server: the tests run one after the other.
 */
test.describe.configure({ mode: "serial" });

const TONE = 330;
const SOUND = 0.01;
const MEETINGS = (u: URL) => u.pathname === "/api/meetings";

async function setSwitch(browser: Browser, baseURL: string, enabled: boolean) {
  const ctx = await browser.newContext({ baseURL });
  const p = await ctx.newPage();
  await useAccount(p, ADMIN);
  const r = await p.request.put("/api/admin/meetings", { data: { enabled }, headers: csrf(baseURL) });
  expect(r.status()).toBe(200);
  await ctx.close();
}
test.afterAll(async ({ browser, baseURL }) => {
  await setSwitch(browser, baseURL!, false);
});

type Kept = { __pieces: Record<number, Blob>; __starts: number; __shared: MediaStreamTrack[] };

/** The page's shares, recorder starts and piece bodies kept in it; what it sends of a meeting, in order. */
async function watch(page: Page) {
  await page.addInitScript(() => {
    const kept: Kept = { __pieces: {}, __starts: 0, __shared: [] };
    Object.assign(window, kept);
    const w = window as unknown as Kept;
    const share = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getDisplayMedia = async (o) => {
      const s = await share(o);
      w.__shared = s.getTracks();
      return s;
    };
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (this: MediaRecorder, ...args: [number?]) {
      start.apply(this, args);
      w.__starts++;
    };
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const m = /\/pieces\/(\d+)$/.exec(String(input));
      if (m && init?.body instanceof Blob) w.__pieces[Number(m[1])] = init.body;
      return real(input, init);
    };
  });
  const sent: string[] = [];
  page.on("request", (r) => {
    const m = /^\/api\/meetings\/[^/]+\/(pieces\/\d+|live|finish|stop)$/.exec(new URL(r.url()).pathname);
    if (m && r.method() !== "GET") sent.push(m[1] === "finish" ? `finish ${r.postData()}` : m[1]!);
  });
  return sent;
}

/** The meeting's creation answered by the server at once, but the page gets that answer only on `release()`. */
async function holdCreate(page: Page) {
  let release!: () => void;
  const go = new Promise<void>((r) => (release = r));
  let made!: () => void;
  const answered = new Promise<void>((r) => (made = r));
  await page.route(MEETINGS, async (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    made();
    await go;
    await route.fulfill({ response });
  });
  return { answered, release };
}

const startSystem = async (page: Page) => {
  const start = page.getByTestId("meeting-start");
  await expect(start.getByTestId("meeting-source-mic")).toBeChecked();
  await expect(start.getByTestId("meeting-source-system-hint")).toContainText("이 페이지의 소리도 녹음될 수");
  await start.getByTestId("meeting-source-system").check();
  await start.getByRole("button", { name: "🎙️ 회의록 모드로 시작" }).click();
};
const tracks = (page: Page) =>
  page.evaluate(() => (window as unknown as Kept).__shared.map((t) => `${t.kind} ${t.readyState}`).sort());
const starts = (page: Page) => page.evaluate(() => (window as unknown as Kept).__starts);

test("시스템 소리만: started while the user is on another screen, its bar and pieces with the sound; the share's end finishes it once", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await setSwitch(browser, baseURL!, true);
  await signIn(page, baseURL!, await newMember(browser, baseURL!, "meeting-system"));
  const sent = await watch(page);
  const create = await holdCreate(page);
  await page.goto("/");
  await startSystem(page);
  await create.answered;
  // The whole screen's share was taken, its video stopped at once.
  expect(await tracks(page)).toEqual(["audio live", "video ended"]);
  // Another screen meanwhile: the start goes on, and the page comes to the meeting once it is made.
  await page.getByRole("link", { name: "예약" }).click();
  await expect(page).toHaveURL(/\/schedules$/);
  create.release();
  await expect(page).toHaveURL(/\/c\/[^/?]+$/);
  const panel = page.getByTestId("meeting-panel");
  const bar = panel.getByRole("meter", { name: "시스템 소리 입력" });
  const level = async () => Number((await bar.getAttribute("data-level")) ?? 0);
  await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect.poll(level, { timeout: 20_000 }).toBeGreaterThan(SOUND);
  await expect(panel.getByTestId("meeting-level-mic")).toHaveCount(0);
  await expect(panel.getByTestId("meeting-level")).toHaveCount(0);
  // Away and back: the same recording, the same bar.
  const meeting = page.url();
  await page.getByRole("link", { name: "예약" }).click();
  await expect(page).toHaveURL(/\/schedules$/);
  await page.goBack();
  await expect(page).toHaveURL(meeting);
  await expect.poll(level, { timeout: 20_000 }).toBeGreaterThan(SOUND);
  // A piece sent has the tone in it.
  await expect.poll(() => sent.includes("pieces/1"), { timeout: 30_000 }).toBe(true);
  const tone = await page.evaluate(async (hz) => {
    const blob = (window as unknown as Kept).__pieces[1]!;
    const buf = await new OfflineAudioContext(1, 1, 48_000).decodeAudioData(await blob.arrayBuffer());
    const d = buf.getChannelData(0);
    const k = 2 * Math.cos((2 * Math.PI * hz) / buf.sampleRate);
    let a = 0;
    let b = 0;
    for (const x of d) [a, b] = [x + k * a - b, a];
    return (2 * Math.sqrt(Math.max(0, a * a + b * b - k * a * b))) / d.length;
  }, TONE);
  expect(tone).toBeGreaterThan(SOUND);

  // The share ends, a second into a piece: that piece is the last one, sent before the one finish that names it.
  const before = await starts(page);
  await expect.poll(() => starts(page), { timeout: 20_000, intervals: [50] }).toBeGreaterThan(before);
  await page.waitForTimeout(1_000);
  const last = await page.evaluate(() => {
    const w = window as unknown as Kept;
    w.__shared.find((t) => t.kind === "audio")!.dispatchEvent(new Event("ended"));
    return w.__starts;
  });
  await expect(panel.getByTestId("meeting-error")).toHaveText(
    "시스템 소리 공유가 끝나 녹음을 마쳤어요. 받아쓴 내용은 남아 있어요.",
    { timeout: 20_000 },
  );
  expect(await tracks(page)).toEqual(["audio ended", "video ended"]);
  // Longer than a piece: nothing more is recorded or sent.
  await page.waitForTimeout(5_000);
  expect(await starts(page)).toBe(last);
  const order = sent.filter((x) => x !== "live");
  expect(order.slice(-2)).toEqual([`pieces/${last}`, `finish ${JSON.stringify({ lastSeq: last })}`]);
  expect(order.filter((x) => x.startsWith("finish"))).toHaveLength(1);
  expect(order).not.toContain("stop");
});

test("C9: another tab signs in to another account while the meeting is being made — nothing recorded or sent, the share closed", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  await setSwitch(browser, baseURL!, true);
  await signIn(page, baseURL!, await newMember(browser, baseURL!, "meeting-first"));
  const other = await newMember(browser, baseURL!, "meeting-second");
  const sent = await watch(page);
  const create = await holdCreate(page);
  await page.goto("/");
  await startSystem(page);
  await create.answered;
  // The sign-in read again after the notice is held: who it is now is not known yet.
  let answer!: () => void;
  const known = new Promise<void>((r) => (answer = r));
  let asked!: () => void;
  const asking = new Promise<void>((r) => (asked = r));
  await page.route("**/api/auth/state", async (route) => {
    asked();
    await known;
    await route.continue();
  });
  const tab = await page.context().newPage();
  await tab.goto("/api/health");
  await signIn(tab, baseURL!, other);
  await tab.evaluate(() => new BroadcastChannel("agentlee-auth").postMessage("changed"));
  await asking;
  expect(await tracks(page)).toEqual(["audio live", "video ended"]);
  create.release();
  await expect(page.getByTestId("meeting-start-notice")).toHaveText(
    "로그인을 다시 확인하고 있어요. 잠시 뒤 다시 시작해 주세요.",
  );
  expect(await tracks(page)).toEqual(["audio ended", "video ended"]);
  // Longer than a piece (4 s here): nothing was recorded, no piece and no live sound sent.
  await page.waitForTimeout(5_000);
  expect(await starts(page)).toBe(0);
  expect(sent).toEqual([]);
  await expect(page).toHaveURL(/\/$/);
  // The sign-in answered: the other account's screens.
  answer();
  await expect(page.getByTestId("whoami")).toHaveText(other.name);
  expect(sent).toEqual([]);
});
