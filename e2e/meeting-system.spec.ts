import { expect, test, type Browser, type Page, type Route } from "@playwright/test";
import { ADMIN, csrf, newConversation, newMember, sendMessage, signIn, useAccount } from "./helpers.js";

/**
 * 회의록 모드's system sound (#301) in the `meeting-system` project (playwright.config.ts): the browser answers the
 * share by itself with its fake screen — `displaySurface: "monitor"`, its sound the 330 Hz tone file. No real screen,
 * microphone or speaker is used, so this says nothing of a real Mac's sound (docs/ops.md §53.3). The share's end is the
 * track's `ended` event, fired by the test. One recording per server: the tests run one after the other.
 *
 * Then (#724) a meeting started in a used conversation, by its card and the bar over the other screens — here because
 * this browser has every sound source without a device, on a server of its own.
 */
test.describe.configure({ mode: "serial" });

const TONE = 330;
const SOUND = 0.01;
const MEETINGS = (u: URL) => u.pathname === "/api/meetings";
const HERE = (u: URL) => /^\/api\/conversations\/[^/]+\/meeting$/.test(u.pathname);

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
async function holdCreate(page: Page, at = MEETINGS) {
  let release!: () => void;
  const go = new Promise<void>((r) => (release = r));
  let made!: () => void;
  const answered = new Promise<void>((r) => (made = r));
  await page.route(at, async (route: Route) => {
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
  // Its final step (held by the fake) is let go: the next tests' words would wait for it.
  const c = await newConversation(page.request, baseURL!, "놓기");
  await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: "/release meeting-final" },
    headers: csrf(baseURL!),
  });
});

test("C9: another tab signs in to another account while the meeting is being made — nothing recorded or sent, the share closed", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  await setSwitch(browser, baseURL!, true);
  const first = await newMember(browser, baseURL!, "meeting-first");
  await signIn(page, baseURL!, first);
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
  // The meeting made for the first account is ended: the next test's would wait for it (one records at a time).
  const mine = await another(browser, baseURL!, first);
  const { open } = (await (await mine.request.get("/api/meetings")).json()) as {
    open: { conversationId: string };
  };
  expect((await mine.stop(open.conversationId)).status()).toBe(200);
  await mine.close();
});

// --- #724: a meeting in a used conversation ---

/** Every sound the page opened (the microphone's and the shares' tracks), whoever holds it. */
async function sounds(page: Page) {
  await page.addInitScript(() => {
    const all: MediaStreamTrack[] = [];
    Object.assign(window, { __sounds: all });
    const media = navigator.mediaDevices;
    for (const name of ["getUserMedia", "getDisplayMedia"] as const) {
      const real = media[name].bind(media);
      media[name] = async (o?: MediaStreamConstraints) => {
        const s = await real(o);
        all.push(...s.getAudioTracks());
        // The fake screen, said to be a tab where a tab was asked for.
        const tab = (o as { monitorTypeSurfaces?: string } | undefined)?.monitorTypeSurfaces === "exclude";
        for (const v of s.getVideoTracks())
          if (tab) v.getSettings = () => ({ displaySurface: "browser" }) as MediaTrackSettings;
        return s;
      };
    }
  });
  return () =>
    page.evaluate(() =>
      (window as unknown as { __sounds: MediaStreamTrack[] }).__sounds.map((t) => t.readyState),
    );
}

/** Another window signed in as the same person: reads and stops what the page cannot any more. */
async function another(browser: Browser, baseURL: string, who: { email: string }) {
  const ctx = await browser.newContext({ baseURL });
  const r = await ctx.request.post("/api/auth/login", {
    data: { email: who.email, password: "admin-e2e-password-1" },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(200);
  const stop = async (id: string) =>
    ctx.request.post(`/api/meetings/${id}/stop`, { data: { reason: "user" }, headers: csrf(baseURL) });
  return { request: ctx.request, stop, close: () => ctx.close() };
}

const QUESTION = "가을 바자회에서 준비할 것을 나눠 줘.";
/** A member with two conversations: one used (on screen), and another to go to. */
async function atUsed(page: Page, browser: Browser, baseURL: string, label: string, text = QUESTION) {
  await setSwitch(browser, baseURL, true);
  const me = await newMember(browser, baseURL, label);
  await signIn(page, baseURL, me);
  const other = await newConversation(page.request, baseURL, "다른 이야기");
  const c = await newConversation(page.request, baseURL, "바자회 준비");
  await page.goto(`/c/${c.id}`);
  await sendMessage(page, text);
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete", {
    timeout: 20_000,
  });
  const go = (title: string) => page.getByTestId("conv").filter({ hasText: title }).click();
  return { me, id: c.id, other: other.id, go };
}
const here = (page: Page) => page.getByTestId("meeting-start");
const openHere = (page: Page) => page.getByTestId("meeting-open").click();
const press = (page: Page) => here(page).getByRole("button", { name: "녹음 시작" }).click();
const card = (page: Page) => page.getByTestId("meeting-card");
const bar = (page: Page) => page.getByTestId("recording-bar");
const state = async (page: Page, id: string) => {
  const c = (await (await page.request.get(`/api/conversations/${id}`)).json()) as {
    kind: string;
    title: string;
    settings: unknown;
  };
  const list = (await (await page.request.get(`/api/conversations/${id}/messages`)).json()) as {
    items: { id: string }[];
  };
  return { kind: c.kind, title: c.title, settings: c.settings, messages: list.items.map((m) => m.id) };
};

test("#724 C1, C2, C7, C9: 🎙️ 회의 in a used conversation — refused, cancelled and started with what is written and attached kept; its card at once, nothing before it to change", async ({
  page,
  browser,
  baseURL,
}) => {
  const { id } = await atUsed(page, browser, baseURL!, "here-start");
  const before = await state(page, id);
  const box = page.getByLabel("메시지 입력");
  const chip = page.getByTestId("attachment");
  await box.fill("쓰던 글");
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name: "메모.txt", mimeType: "text/plain", buffer: Buffer.from("메모") });
  await expect(chip).toHaveAttribute("data-status", "done");
  const kept = async () => {
    await expect(box).toHaveValue("쓰던 글");
    await expect(chip).toHaveCount(1);
  };
  await openHere(page);
  await expect(here(page).getByRole("heading")).toHaveText("🎙️ 이 대화에서 회의 시작");
  await expect(here(page).getByTestId("meeting-here-private")).toContainText("이 대화는 나만 볼 수 있어요");
  await expect(here(page).getByTestId("meeting-source-choice").locator("option")).toHaveCount(5);
  for (const choice of ["meeting-place-choice", "meeting-source-lang", "meeting-target-lang"])
    await expect(here(page).getByTestId(choice)).toBeEnabled();
  await here(page).getByRole("button", { name: "취소" }).click();
  await kept();
  // Shared with the family: refused, nothing changed, a new conversation offered.
  const shared = await page.request.post(`/api/conversations/${id}/shares`, {
    data: { target: { audience: "family" }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(shared.status()).toBe(201);
  await openHere(page);
  await press(page);
  await expect(here(page).getByRole("heading")).toHaveText("🎙️ 공유 중인 대화예요");
  await expect(here(page).getByRole("button", { name: "새 대화에서 회의 시작" })).toBeVisible();
  expect(await state(page, id)).toEqual(before);
  await here(page).getByRole("button", { name: "취소" }).click();
  await kept();
  const { id: share } = (await shared.json()) as { id: string };
  await page.request.delete(`/api/shares/${share}`, { headers: csrf(baseURL!) });
  await expect(page.getByRole("button", { name: "수정" })).toHaveCount(1);
  await openHere(page);
  await here(page).getByTestId("meeting-target-lang").selectOption("en");
  const sent = page.waitForRequest((r) => HERE(new URL(r.url())));
  await press(page);
  expect((await sent).postDataJSON()).toEqual({ sourceLang: "ko", targetLang: "en", place: "usual" });
  // The same conversation, its card in it without reading the page again.
  await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect(card(page)).toContainText("나만 볼 수 있어요");
  await expect(page.getByTestId("meeting-side")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/c/${id}$`));
  await kept();
  const now = await state(page, id);
  expect(now).toEqual({ ...before, kind: "meeting", messages: [...before.messages, expect.any(String)] });
  const all = (await (await page.request.get("/api/conversations")).json()) as { items: unknown[] };
  expect(all.items).toHaveLength(2);
  // What was said before the card is not changed any more; what comes after it is.
  await expect(page.getByTestId("user-message").first()).toContainText(QUESTION);
  await expect(page.getByRole("button", { name: "수정" })).toHaveCount(0);
  await box.press("Enter");
  await expect(page.getByTestId("assistant").last()).toContainText("쓰던 글", { timeout: 20_000 });
  await expect(page.getByRole("button", { name: "수정" })).toHaveCount(1);
  await expect(page.getByTestId("user-message").last().getByRole("button", { name: "수정" })).toHaveCount(1);
  // Over while it is looked at: its words stay unfolded; opened again, folded. One meeting a conversation.
  await card(page).getByTestId("meeting-finish").scrollIntoViewIfNeeded();
  await page.request.post(`/api/meetings/${id}/stop`, { data: { reason: "user" }, headers: csrf(baseURL!) });
  await expect(card(page).getByTestId("meeting-status")).toHaveText("멈춤", { timeout: 15_000 });
  await expect(card(page).getByTestId("meeting-transcript")).toBeVisible();
  // (Its words masked since: the card's place is its message's, whatever that says.)
  await page.route(`**/api/conversations/${id}/messages*`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({
      response: res,
      body: (await res.text()).replaceAll(/회의 \d+월 [^"]*/g, "[숨김]"),
    });
  });
  await page.reload();
  await expect(card(page).getByTestId("meeting-status")).toHaveText("멈춤");
  await expect(card(page).getByTestId("meeting-transcript")).toHaveCount(0);
  await openHere(page);
  await expect(here(page).getByRole("heading")).toHaveText("🎙️ 이 대화에는 이미 회의가 있어요");
  await here(page).getByRole("button", { name: "새 대화에서 회의 시작" }).click();
  await expect(page.getByRole("button", { name: "🎙️ 회의록 모드로 시작" })).toBeVisible();
});

test("#724 C1, C2, C3 at 390 px: from the conversation's menu; a microphone refused asks the server for nothing; the card fits, its words unfolded while it records", async ({
  page,
  browser,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { id } = await atUsed(page, browser, baseURL!, "here-narrow");
  const before = await state(page, id);
  const asked: string[] = [];
  page.on("request", (r) => HERE(new URL(r.url())) && asked.push(r.url()));
  await expect(page.getByTestId("meeting-open")).toBeHidden();
  const menu = async () => {
    await page
      .getByTestId("chat-split")
      .locator("xpath=..")
      .getByRole("button", { name: "바자회 준비 메뉴" })
      .click();
    await page.getByRole("menuitem", { name: "🎙️ 회의" }).click();
  };
  await menu();
  await page.evaluate(() => {
    const w = window as unknown as { __real: MediaDevices["getUserMedia"] };
    w.__real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("no", "NotAllowedError"));
  });
  await press(page);
  await expect(page.getByTestId("meeting-start-notice")).toContainText("마이크를 쓸 수 없어요");
  expect(asked).toEqual([]);
  expect(await state(page, id)).toEqual(before);
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = (
      window as unknown as { __real: MediaDevices["getUserMedia"] }
    ).__real;
  });
  await press(page);
  await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect(card(page).getByTestId("meeting-line").first()).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const r = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(200);
  // A meeting from before the card: its panel above, folded on a narrow screen, as ever — beside and unfolded on a
  // wide one.
  await page.route(`**/api/conversations/${id}`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), meetingCardId: undefined } });
  });
  await page.reload();
  const side = page.getByTestId("meeting-side");
  await expect(side.getByTestId("meeting-status")).toHaveText("멈춤");
  await expect(side.getByTestId("meeting-transcript")).toHaveCount(0);
  await expect(card(page)).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await expect(side.getByTestId("meeting-transcript")).toBeVisible();
});

/** The seconds of a bar's "… 01:05". */
const mmss = (text: string) => Number(text.slice(-5, -3)) * 60 + Number(text.slice(-2));

test("#724 C2, C5: left while it starts — it records, the bar says so on every screen and brings back; out of the card's sight too; ended from there", async ({
  page,
  browser,
  baseURL,
}) => {
  const { id, other, go } = await atUsed(page, browser, baseURL!, "here-away");
  const sent = await watch(page);
  await page.reload();
  const create = await holdCreate(page, HERE);
  await openHere(page);
  await press(page);
  await create.answered;
  await go("다른 이야기");
  await expect(page).toHaveURL(new RegExp(`/c/${other}$`));
  await expect(bar(page)).toHaveCount(0);
  create.release();
  await expect(bar(page)).toContainText(/회의 녹음 중 \d\d:\d\d/);
  await expect(bar(page)).toContainText("바자회 준비");
  await expect(page).toHaveURL(new RegExp(`/c/${other}$`));
  await expect(card(page)).toHaveCount(0);
  await page.getByRole("link", { name: "⚙️ 설정" }).click();
  await expect(page).toHaveURL(/\/settings/);
  await expect.poll(() => sent.includes("pieces/1"), { timeout: 15_000 }).toBe(true);
  const was = mmss((await bar(page).locator("b").textContent())!);
  await bar(page).getByRole("button", { name: "회의로 가기" }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${id}`));
  await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect(bar(page)).toHaveCount(0);
  // A long answer after it: its bar out of sight, the page's own is there, with the time as it is now from the first —
  // and back again.
  await expect
    .poll(async () =>
      parseInt(
        (await card(page)
          .getByText(/^\d+초$/)
          .textContent())!,
      ),
    )
    .toBeGreaterThan(was + 2);
  await page.evaluate(() => {
    const first = new MutationObserver(() => {
      const b = document.querySelector("[data-testid=recording-bar] b");
      if (b) document.body.dataset.firstTime ??= b.textContent!;
    });
    first.observe(document.body, { childList: true, subtree: true });
  });
  await sendMessage(page, "/long 400");
  await expect(bar(page)).toBeVisible({ timeout: 15_000 });
  expect(mmss((await page.locator("body").getAttribute("data-first-time"))!)).toBeGreaterThan(was + 2);
  await bar(page).getByRole("button", { name: "회의로 가기" }).click();
  await expect(card(page).getByTestId("meeting-finish")).toBeInViewport();
  await expect(bar(page)).toHaveCount(0);
  await go("다른 이야기");
  await page.getByTestId("recording-bar-finish").click();
  await expect(bar(page)).toHaveCount(0, { timeout: 15_000 });
  const order = sent.filter((x) => x !== "live");
  const last = order.length - 1;
  // Every piece, in order, then its end.
  expect(order).toEqual([
    ...Array.from({ length: last }, (_, i) => `pieces/${i + 1}`),
    `finish ${JSON.stringify({ lastSeq: last })}`,
  ]);
});

test("#724 C2, C5: refused after it was left — why, in the bar's place; its answer lost — said so, and its card stops it", async ({
  page,
  browser,
  baseURL,
}) => {
  const open = await sounds(page);
  const { id, other, go } = await atUsed(page, browser, baseURL!, "here-failed");
  const before = await state(page, id);
  let way: "refuse" | "lose" = "refuse";
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route(HERE, async (route) => {
    if (way === "refuse") await held;
    else {
      await route.fetch();
      return route.abort();
    }
    return route.continue();
  });
  const shared = await page.request.post(`/api/conversations/${id}/shares`, {
    data: { target: { audience: "family" }, mode: "live" },
    headers: csrf(baseURL!),
  });
  await openHere(page);
  await press(page);
  await expect.poll(open).toEqual(["live"]);
  await go("다른 이야기");
  release();
  const failed = page.getByTestId("meeting-start-failed");
  await expect(failed).toContainText("가족에게 공유하고 있어");
  expect(await open()).toEqual(["ended"]);
  expect(await state(page, id)).toEqual(before);
  await expect(page).toHaveURL(new RegExp(`/c/${other}$`));
  await failed.getByRole("button", { name: "대화로 가기" }).click();
  await expect(here(page).getByRole("heading")).toHaveText("🎙️ 공유 중인 대화예요");
  await expect(failed).toHaveCount(0);
  await here(page).getByRole("button", { name: "취소" }).click();
  const { id: share } = (await shared.json()) as { id: string };
  await page.request.delete(`/api/shares/${share}`, { headers: csrf(baseURL!) });
  way = "lose";
  await openHere(page);
  await press(page);
  await expect(page.getByTestId("meeting-start-notice")).toContainText("시작됐는지 확인하지 못했어요");
  expect(await open()).toEqual(["ended", "ended"]);
  await expect(card(page).getByTestId("meeting-elsewhere")).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  await card(page).getByTestId("meeting-stop").click();
  await expect(card(page).getByTestId("meeting-status")).toHaveText("멈춤", { timeout: 15_000 });
  await here(page).getByRole("button", { name: "닫기" }).click();
  await expect(page.getByLabel("메시지 입력")).toBeVisible();
  expect((await state(page, other)).messages).toEqual([]);
});

for (const [mode, leaves] of [
  ["mic", "signs out"],
  ["tab_mic", "another signs in"],
  ["system", "another signs in"],
] as const)
  test(`#724 C5: ${mode}, the account leaves (${leaves}) while the start's answer is waited for — every sound closed before it comes, nothing recorded after it`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const open = await sounds(page);
    const { me, id } = await atUsed(page, browser, baseURL!, `here-${mode.replace("_", "-")}`);
    const mine = await another(browser, baseURL!, me);
    const next = await newMember(browser, baseURL!, "here-next");
    const sent = await watch(page);
    await page.reload();
    const create = await holdCreate(page, HERE);
    await openHere(page);
    await here(page).getByTestId("meeting-source-choice").selectOption(mode);
    await press(page);
    await create.answered;
    const live = mode === "tab_mic" ? ["live", "live"] : ["live"];
    expect(await open()).toEqual(live);
    if (leaves === "signs out") await page.getByRole("button", { name: "로그아웃" }).click();
    else {
      const tab = await page.context().newPage();
      await tab.goto("/api/health");
      await signIn(tab, baseURL!, next);
      await tab.evaluate(() => new BroadcastChannel("agentlee-auth").postMessage("changed"));
      await expect(page.getByTestId("whoami")).toHaveText(next.name);
    }
    // The answer is still held.
    await expect.poll(open).toEqual(live.map(() => "ended"));
    create.release();
    // Longer than a piece (4 s here).
    await page.waitForTimeout(4_500);
    expect(await starts(page)).toBe(0);
    expect(sent).toEqual([]);
    await expect(bar(page)).toHaveCount(0);
    expect((await mine.stop(id)).status()).toBe(200);
    await mine.close();
  });

test("#724 C5: the account leaves while it records — the microphone closed, no bar for who comes next", async ({
  page,
  browser,
  baseURL,
}) => {
  const open = await sounds(page);
  const { me, id, go } = await atUsed(page, browser, baseURL!, "here-recording");
  const mine = await another(browser, baseURL!, me);
  const next = await newMember(browser, baseURL!, "here-after");
  await openHere(page);
  await press(page);
  await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
  await go("다른 이야기");
  await expect(bar(page)).toBeVisible();
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect.poll(open).toEqual(["ended"]);
  await expect(bar(page)).toHaveCount(0);
  await signIn(page, baseURL!, next);
  const tab = await page.context().newPage();
  await tab.goto("/api/health");
  await tab.evaluate(() => new BroadcastChannel("agentlee-auth").postMessage("changed"));
  await expect(page.getByTestId("whoami")).toHaveText(next.name);
  await expect(bar(page)).toHaveCount(0);
  expect((await mine.stop(id)).status()).toBe(200);
  await mine.close();
});
