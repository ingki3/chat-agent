import { expect, test, type Browser, type Locator, type Page, type Route } from "@playwright/test";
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
/** The conversation's own menu, opened, and its 🎙️ 회의 (on a narrow screen alone). */
const dots = (page: Page) =>
  page
    .getByTestId("chat-split")
    .locator("xpath=..")
    .getByRole("button", { name: / 메뉴$/ });
const inMenu = (page: Page) => page.getByRole("menuitem", { name: "🎙️ 회의" });
/** Another screen, without loading the page again. */
const away = (page: Page, path: string) =>
  page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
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
  expect((await sent).postDataJSON()).toEqual({
    sourceLang: "ko",
    targetLang: "en",
    place: "usual",
    useShared: false,
  });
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
  await dots(page).click();
  await inMenu(page).click();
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

test("#724 C1: one sound at a time — spoken to, neither the button nor the menu starts a meeting, and both say why; a meeting's sound asked for, nothing is spoken to", async ({
  page,
  browser,
  baseURL,
}) => {
  const open = await sounds(page);
  const { go } = await atUsed(page, browser, baseURL!, "here-voice");
  const narrow = () => page.setViewportSize({ width: 390, height: 844 });
  const wide = () => page.setViewportSize({ width: 1280, height: 800 });
  const mic = page.getByRole("button", { name: /^음성으로 입력/ });
  const talk = page.getByRole("button", { name: "말하기", exact: true });
  const SPOKEN = "음성 입력을 끝낸 뒤에 시작할 수 있어요";
  /** As the menu has it, whatever it was pressed with. */
  const menuSays = async (why: string) => {
    await narrow();
    await dots(page).click();
    await expect(inMenu(page)).toBeDisabled();
    await expect(inMenu(page).getByText(why)).toBeVisible();
    await inMenu(page).click({ force: true });
    await expect(here(page)).toHaveCount(0);
    await dots(page).click();
  };
  await page.getByLabel("메시지 입력").fill("쓰던 글");
  await mic.click();
  await expect(page.getByTestId("voice")).toContainText("듣는 중");
  await expect(page.getByTestId("meeting-open")).toBeDisabled();
  await expect(page.getByTestId("meeting-open")).toHaveAttribute("title", SPOKEN);
  await menuSays(SPOKEN);
  await expect(page.getByTestId("voice")).toContainText("듣는 중");
  await page.getByTestId("voice").getByRole("button", { name: "취소" }).click();
  // Over: both open again. While the panel stands there is nothing to speak to.
  await dots(page).click();
  await inMenu(page).click();
  await expect(here(page)).toBeVisible();
  await expect(mic.or(talk)).toHaveCount(0);
  await here(page).getByRole("button", { name: "취소" }).click();
  await expect(page.getByLabel("메시지 입력")).toHaveValue("쓰던 글");
  // The talking panel, too.
  await page.getByLabel("메시지 입력").fill("");
  await talk.click();
  await expect(page.getByTestId("talk")).toContainText("듣는 중");
  await menuSays(SPOKEN);
  await expect(page.getByTestId("talk")).toContainText("듣는 중");
  await page.getByRole("button", { name: "✕ 말하기 끝내기" }).click();
  await expect.poll(open).toEqual(["ended", "ended"]);
  // The other way round: the meeting's own sound is being asked for.
  await wide();
  await page.evaluate(() => {
    const w = window as unknown as { __asked: number; __refuse: () => void };
    w.__asked = 0;
    navigator.mediaDevices.getUserMedia = () => {
      w.__asked++;
      return new Promise((_, no) => (w.__refuse = () => no(new DOMException("no", "NotAllowedError"))));
    };
  });
  await openHere(page);
  await press(page);
  await go("다른 이야기");
  await expect(mic).toBeDisabled();
  await expect(mic).toHaveAttribute("title", "회의를 녹음하는 동안에는 쓸 수 없어요");
  await expect(page.getByTestId("meeting-open")).toHaveAttribute("title", "녹음 중인 회의가 있어요");
  await menuSays("녹음 중인 회의가 있어요");
  await talk.click();
  await expect(page.getByTestId("talk")).toContainText("회의를 녹음하는 동안에는 쓸 수 없어요.");
  await expect(page.getByTestId("talk").getByRole("button", { name: "눌러서 말하기" })).toBeDisabled();
  expect(await page.evaluate(() => (window as unknown as { __asked: number }).__asked)).toBe(1);
  await page.evaluate(() => (window as unknown as { __refuse: () => void }).__refuse());
  await expect(page.getByTestId("meeting-start-failed")).toContainText("마이크를 쓸 수 없어요");
});

test("#724 C9: nothing before the card is changed while the messages are late, when they fail, and when the card is not among them; what comes after it is", async ({
  page,
  browser,
  baseURL,
}) => {
  const { id } = await atUsed(page, browser, baseURL!, "here-late");
  const edits = page.getByRole("button", { name: "수정" });
  await expect(edits).toHaveCount(1);
  let way: "hold" | "fail" | "after" | "as is" = "hold";
  let held = 0;
  const waiting: (() => void)[] = [];
  await page.route(
    (u) => u.pathname === `/api/conversations/${id}/messages`,
    async (route) => {
      if (route.request().method() !== "GET" || way === "as is") return route.fallback();
      if (way === "hold") {
        held++;
        await new Promise<void>((r) => waiting.push(r));
      }
      if (way === "fail") return route.fulfill({ status: 500, json: { error: "internal_error" } });
      const response = await route.fetch().catch(() => null);
      if (!response) return;
      const list = (await response.json()) as { items: { id: string; seq: number }[] };
      const c = (await (await page.request.get(`/api/conversations/${id}`)).json()) as {
        meetingCardId: string;
      };
      const at = list.items.find((m) => m.id === c.meetingCardId)!.seq;
      // The first page ends right after the card: the card itself is on the one before.
      const first = !new URL(route.request().url()).searchParams.get("before");
      return route.fulfill({
        json: first
          ? { items: list.items.filter((m) => m.seq > at), nextBefore: at + 1 }
          : { items: list.items.filter((m) => m.seq <= at), nextBefore: null },
      });
    },
  );
  await openHere(page);
  await press(page);
  await expect(bar(page)).toContainText("회의 녹음 중");
  await expect.poll(() => held).toBeGreaterThan(0);
  await expect(card(page)).toHaveCount(0);
  await expect(page.getByTestId("user-message")).toContainText(QUESTION);
  await expect(edits).toHaveCount(0);
  way = "fail";
  waiting.splice(0).forEach((go) => go());
  await page.waitForTimeout(1_500);
  await expect(card(page)).toHaveCount(0);
  await expect(edits).toHaveCount(0);
  way = "as is";
  await page.reload();
  await expect(card(page)).toBeVisible();
  await sendMessage(page, "끝난 뒤에 볼 것은?");
  await expect(edits).toHaveCount(1);
  const r = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(200);
  way = "after";
  await page.reload();
  const last = page.getByTestId("user-message").last();
  await expect(last).toContainText("끝난 뒤에 볼 것은?");
  await expect(last.getByRole("button", { name: "수정" })).toBeVisible();
  await page.getByRole("button", { name: "이전 메시지 보기" }).click();
  await expect(page.getByTestId("user-message")).toHaveCount(2);
  await expect(edits).toHaveCount(1);
  // The messages are there, the conversation is not (late, then failing): which of them stand before a card is not known.
  way = "as is";
  let known: "hold" | "fail" | "as is" = "hold";
  await page.route(
    (u) => u.pathname === `/api/conversations/${id}`,
    async (route) => {
      if (known === "hold") await new Promise<void>((r) => waiting.push(r));
      if (known === "fail") return route.fulfill({ status: 500, json: { error: "internal_error" } });
      return route.fallback();
    },
  );
  await page.reload();
  await expect(page.getByTestId("user-message")).toHaveCount(2);
  await expect.poll(() => waiting.length).toBeGreaterThan(0);
  await expect(edits).toHaveCount(0);
  known = "fail";
  waiting.splice(0).forEach((go) => go());
  await page.waitForTimeout(1_500);
  await expect(page.getByTestId("user-message")).toHaveCount(2);
  await expect(edits).toHaveCount(0);
  known = "as is";
  await page.reload();
  await expect(card(page)).toBeVisible();
  await expect(edits).toHaveCount(1);
  await expect(last.getByRole("button", { name: "수정" })).toBeVisible();
  // (A read of the page's own may be on its way through here as the test ends.)
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("#724 C2, C3, C9: settings changed before a meeting began, answered after it — the card stays, nothing before it to change, and each setting is as it was set", async ({
  page,
  browser,
  baseURL,
}) => {
  const { id } = await atUsed(page, browser, baseURL!, "here-settings");
  const edits = page.getByRole("button", { name: "수정" });
  await expect(edits).toHaveCount(1);
  const OF = `/api/conversations/${id}`;
  const answers: (() => void)[] = [];
  const reads: (() => void)[] = [];
  let holdReads = false;
  await page.route(
    (u) => u.pathname === OF || u.pathname === `${OF}/settings`,
    async (route) => {
      if (route.request().method() === "GET") {
        if (holdReads) await new Promise<void>((r) => reads.push(r));
        return route.fallback();
      }
      const response = await route.fetch();
      await new Promise<void>((r) => answers.push(r));
      return route.fulfill({ response });
    },
  );
  const chip = page.locator("#runtime-chip");
  const research = page.getByTestId("research-toggle");
  await expect(chip).toContainText("Claude Code");
  await research.click();
  await chip.click();
  await page.getByRole("dialog", { name: "런타임·모델 선택" }).getByRole("radio", { name: "Codex" }).click();
  await page.keyboard.press("Escape");
  await expect.poll(() => answers.length).toBe(2);
  await openHere(page);
  await press(page);
  await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect(edits).toHaveCount(0);
  const asSet = async () => {
    await expect(research).toHaveAttribute("aria-pressed", "true");
    await expect(chip).toContainText("Codex");
    await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
    await expect(edits).toHaveCount(0);
  };
  // While the conversation is read again, and once it is.
  holdReads = true;
  answers.splice(0).forEach((go) => go());
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  await asSet();
  const read = page.waitForResponse(
    (r) => new URL(r.url()).pathname === OF && r.request().method() === "GET",
  );
  holdReads = false;
  reads.splice(0).forEach((go) => go());
  await read;
  await asSet();
  const stop = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(stop.status()).toBe(200);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("#724 C5: in a low window the bar and its end stay in view however far a long screen is scrolled; a start refused for good says why there", async ({
  page,
  browser,
  baseURL,
}) => {
  const { id, other } = await atUsed(page, browser, baseURL!, "here-low");
  const long = `<h1>안내</h1>${"<p>줄</p>".repeat(80)}`;
  const asked = await page.request.post(`/api/conversations/${other}/messages`, {
    data: { text: `/artifact html 긴 안내\n${long}` },
    headers: csrf(baseURL!),
  });
  expect(asked.status()).toBe(201);
  const docs = async () =>
    ((await (await page.request.get("/api/artifacts")).json()) as { items: { id: string }[] }).items;
  await expect.poll(async () => (await docs()).length).toBe(1);
  const doc = (await docs())[0]!;
  const SIZES = [
    { width: 390, height: 500 },
    { width: 1280, height: 500 },
  ];
  /** Every scroller of the screen at its end, and something did scroll. */
  const toEnd = () =>
    page.evaluate(() => {
      let by = 0;
      for (const el of document.querySelectorAll<HTMLElement>(".main, .main *")) {
        if (!/auto|scroll/.test(getComputedStyle(el).overflowY)) continue;
        el.scrollTop = el.scrollHeight;
        by += el.scrollTop;
      }
      return by;
    });
  const inSight = async (what: Locator, button: Locator) => {
    for (const path of [`/a/${doc.id}`, "/settings"])
      for (const size of SIZES) {
        await page.setViewportSize(size);
        await away(page, path);
        await expect(
          path === "/settings"
            ? page.getByRole("heading").first()
            : page.getByTestId("artifact-page").getByTestId("artifact-frame"),
        ).toBeVisible();
        await expect.poll(toEnd).toBeGreaterThan(0);
        await expect(what).toBeInViewport({ ratio: 1 });
        await expect(button).toBeInViewport({ ratio: 1 });
      }
  };
  // Refused by the server's own word, which the page has left meanwhile: that word, not that nothing is known.
  const failed = page.getByTestId("meeting-start-failed");
  const answers: [object, string][] = [
    [{ status: 507, json: { error: "meeting_disk_full" } }, "서버의 저장 공간이 부족해요."],
    [{ status: 503, json: { error: "meeting_unavailable" } }, "지금 받아쓰기를 할 수 없어요."],
    [{ status: 502, contentType: "text/html", body: "<html>bad</html>" }, "시작됐는지 확인하지 못했어요"],
  ];
  for (const [answer, says] of answers) {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await page.route(
      HERE,
      async (route) => {
        await held;
        await route.fulfill(answer);
      },
      { times: 1 },
    );
    await away(page, `/c/${id}`);
    await openHere(page);
    await press(page);
    await expect(here(page).getByRole("button", { name: "시작하는 중…" })).toBeVisible();
    await away(page, `/c/${other}`);
    release();
    await expect(failed).toContainText(says);
    if (says.startsWith("서버")) {
      await inSight(failed, failed.getByRole("button", { name: "닫기" }));
      await page.setViewportSize({ width: 1280, height: 720 });
      await away(page, `/c/${id}`);
      await expect(here(page).getByTestId("meeting-start-notice")).toContainText(says);
      await here(page).getByRole("button", { name: "취소" }).click();
    } else await failed.getByRole("button", { name: "닫기" }).click();
  }
  await away(page, `/c/${id}`);
  await openHere(page);
  await press(page);
  await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
  await inSight(bar(page), page.getByTestId("recording-bar-finish"));
  // Stopped, not finished: an end waits for what is still transcribed, and the next test's start would be refused.
  const stop = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(stop.status()).toBe(200);
});

test("#724 C1, C2: with translation, no start on a connection other than the one shown; the panel opened again, there is", async ({
  page,
  browser,
  baseURL,
}) => {
  const { id } = await atUsed(page, browser, baseURL!, "here-choice");
  const elsewhere = async (useShared: boolean) => {
    const r = await page.request.put(`/api/conversations/${id}/settings`, {
      data: { useShared },
      headers: csrf(baseURL!),
    });
    expect(r.status()).toBe(200);
  };
  const begin = here(page).getByRole("button", { name: "녹음 시작" });
  const lang = here(page).getByTestId("meeting-target-lang");
  const says = here(page).getByTestId("meeting-start-notice");
  const CHANGED = "이 대화의 연결 설정이 바뀌었어요. 회의 시작 창을 닫고 확인한 뒤 다시 열어 주세요.";
  const asked: { targetLang: string | null; useShared: boolean | null }[] = [];
  page.on("request", (r) => HERE(new URL(r.url())) && asked.push(r.postDataJSON()));
  await openHere(page);
  await lang.selectOption("en");
  await expect(begin).toBeEnabled();
  await elsewhere(true);
  await expect(async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await expect(begin).toBeDisabled({ timeout: 300 });
  }).toPass({ timeout: 15_000 });
  await expect(says).toHaveText(CHANGED);
  // Without translation: not stopped.
  await lang.selectOption("");
  await expect(begin).toBeEnabled();
  await expect(says).toHaveCount(0);
  await lang.selectOption("en");
  await expect(begin).toBeDisabled();
  await here(page).getByRole("button", { name: "취소" }).click();
  await openHere(page);
  await lang.selectOption("en");
  await expect(begin).toBeEnabled();
  expect(asked).toEqual([]);
  await elsewhere(false);
  const before = await state(page, id);
  await press(page);
  await expect(says).toHaveText(CHANGED);
  expect(asked).toMatchObject([{ targetLang: "en", useShared: true }]);
  expect(await state(page, id)).toEqual(before);
  await expect(lang).toHaveValue("en");
  await expect(begin).toBeDisabled();
  await here(page).getByRole("button", { name: "취소" }).click();
  await openHere(page);
  await lang.selectOption("en");
  await press(page);
  await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
  expect(asked).toMatchObject([{ useShared: true }, { targetLang: "en", useShared: false }]);
  const stop = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(stop.status()).toBe(200);
});

test("#724 C14: a red dot by the conversation this page records, in the sidebar alone — not in another window", async ({
  page,
  browser,
  baseURL,
}) => {
  const { id, other, go } = await atUsed(page, browser, baseURL!, "here-dot");
  const side = (p: Page) => p.getByTestId("sidebar");
  const dot = (p: Page) => side(p).getByRole("img", { name: "회의 녹음 중" });
  const mine = side(page).getByTestId("conv").filter({ hasText: "바자회 준비" });
  await expect(mine).toBeVisible();
  await expect(dot(page)).toHaveCount(0);
  await openHere(page);
  await press(page);
  await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect(mine.getByRole("img", { name: "회의 녹음 중" })).toBeVisible();
  await expect(dot(page)).toHaveCount(1);
  // Another window of the same account reads the same meeting, and does not record it.
  const second = await page.context().newPage();
  await second.goto(`/c/${id}`);
  await expect(card(second).getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect(side(second).getByTestId("conv").filter({ hasText: "바자회 준비" })).toBeVisible();
  await expect(dot(second)).toHaveCount(0);
  await second.close();
  await go("다른 이야기");
  await expect(page).toHaveURL(new RegExp(`/c/${other}$`));
  await expect(mine.getByRole("img", { name: "회의 녹음 중" })).toBeVisible();
  await side(page).getByRole("link", { name: "모든 대화 보기" }).click();
  await expect(page.getByTestId("all-conv").filter({ hasText: "바자회 준비" })).toBeVisible();
  await expect(page.getByRole("img", { name: "회의 녹음 중" })).toHaveCount(1);
  await expect(dot(page)).toHaveCount(1);
  await page.getByTestId("recording-bar-finish").click();
  await expect(dot(page)).toHaveCount(0, { timeout: 15_000 });
  // Not left finishing: the next test's start would be refused.
  const stop = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(stop.status()).toBe(200);
});

test("#724 C14: the minutes' notification opens the conversation at their reply, far above its end", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const { id } = await atUsed(page, browser, baseURL!, "here-told");
  await openHere(page);
  await press(page);
  await expect(card(page).getByTestId("meeting-status")).toHaveText("녹음 중");
  await card(page).getByTestId("meeting-finish").click();
  // The end's two gates let go (FAKE_MEETING_HOLD) until this meeting is through each: one that an earlier test ended
  // may wait there first.
  const send = async (to: string, text: string) => {
    const r = await page.request.post(`/api/conversations/${to}/messages`, {
      data: { text },
      headers: csrf(baseURL!),
    });
    expect(r.status()).toBe(201);
  };
  const meeting = async () => {
    const r = await page.request.get(`/api/meetings/${id}`);
    expect(r.status()).toBe(200);
    return (await r.json()) as { status: string; minutes: { runId: string | null } };
  };
  const release = async (gate: string) => {
    const r = await page.request.post("/api/conversations", {
      data: { title: "놓기" },
      headers: csrf(baseURL!),
    });
    expect(r.status()).toBe(201);
    await send(((await r.json()) as { id: string }).id, `/release ${gate}`);
  };
  // Only the wait is repeated: a request that fails, or is answered with another status, fails the test there.
  const through = async (gate: string, passed: (m: Awaited<ReturnType<typeof meeting>>) => boolean) => {
    const end = Date.now() + 45_000;
    let again = 0;
    while (!passed(await meeting())) {
      expect(Date.now(), `not through ${gate}`).toBeLessThan(end);
      if (Date.now() >= again) {
        await release(gate);
        again = Date.now() + 1_500;
      }
      await page.waitForTimeout(250);
    }
  };
  await through("meeting-final", (m) => m.minutes.runId !== null);
  await through("meeting-minutes", (m) => m.status === "done");
  const reply = (await state(page, id)).messages.at(-1)!;
  // A long question after the minutes, so that the conversation opens away from them.
  await send(id, Array.from({ length: 60 }, (_, i) => `${i + 1}번 줄`).join("\n"));
  await page.goto(`/c/${id}`);
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete", {
    timeout: 30_000,
  });
  await page.reload();
  await expect(page.locator(`#m-${reply}`)).toBeAttached();
  await expect(page.locator(`#m-${reply}`)).not.toBeInViewport();
  await page
    .getByTestId("sidebar")
    .getByRole("link", { name: /^알림함/ })
    .click();
  await page.getByTestId("notification").filter({ hasText: "회의록이 완성됐어요" }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${id}#m-${reply}$`));
  await expect(page.locator(`#m-${reply}`)).toBeInViewport();
  await expect(page.locator(`#m-${reply}`)).toContainText("회의록");
});
