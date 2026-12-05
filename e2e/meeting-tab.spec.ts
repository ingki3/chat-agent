import { expect, test, type Browser, type Page } from "@playwright/test";
import { ADMIN, csrf, newConversation, newMember, signIn, useAccount } from "./helpers.js";

/**
 * 회의록 모드's meeting-tab sound (#277 stage ②) in the real Chromium of the `meeting-tab` project (playwright.config.ts):
 * a second page of the same browser is the "meeting tab" — chosen by its title, no picker — and plays a 550 Hz tone
 * (Web Audio; nothing reaches the speakers: `--disable-audio-output`); the microphone is a 330 Hz tone file. The e2e
 * server's scripted runner transcribes any sound the same (apps/server/src/meetings/fixture.ts), so the sound itself is
 * checked here (review R6): each source's level, and pieces taken from the requests decoded in the page. Closing the
 * meeting tab is the share's end (stage ①: what Chrome does when the shared tab goes away). The switch is server-wide
 * and a server records one meeting at a time: the two meetings run one after the other.
 */
test.describe.configure({ mode: "serial" });
test.use({ permissions: ["microphone"] });

const TITLE = "MEETING-TAB-E2E";
/**
 * "Not silent": a silent source reads 0 (a silent meeting tab fails here); the tones read about 0.2 (tab) and, after
 * the browser's own echo cancellation and gain control, 0.04–0.2 (microphone — lower on Linux CI than on macOS).
 */
const SOUND = 0.01;
const TAB_LOST = "회의 탭 공유가 끝나 녹음을 마쳤어요. 받아쓴 내용은 남아 있어요.";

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

/** The meeting tab: its title the one the browser picks, a steady tone playing. */
async function meetingTab(page: Page): Promise<Page> {
  const meet = await page.context().newPage();
  await meet.setContent(`<!doctype html><title>${TITLE}</title><p>meeting</p>`);
  const state = await meet.evaluate(async () => {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 550;
    gain.gain.value = 0.3;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    await ctx.resume();
    (window as unknown as { keep: unknown }).keep = { ctx, osc };
    return ctx.state;
  });
  expect(state).toBe("running");
  // The app's page in front again: a share is only asked for by the page that has the focus (else InvalidStateError).
  await page.bringToFront();
  return meet;
}

/**
 * Every piece the page sends (its number), and its finish and stop requests, as the page sent them. The pieces' bodies
 * (Blobs, which the request events do not carry) are kept by the page itself: `fetch` wrapped before the app loads.
 */
async function watch(page: Page) {
  await page.addInitScript(() => {
    const kept: Record<number, Blob> = {};
    (window as unknown as { __pieces: Record<number, Blob> }).__pieces = kept;
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const m = /\/api\/meetings\/[^/]+\/pieces\/(\d+)$/.exec(String(input));
      if (m && init?.method === "PUT" && init.body instanceof Blob) kept[Number(m[1])] = init.body;
      return real(input, init);
    };
  });
  const pieces = new Set<number>();
  const finishes: string[] = [];
  const stops: string[] = [];
  page.on("request", (r) => {
    const p = new URL(r.url()).pathname;
    const piece = /^\/api\/meetings\/[^/]+\/pieces\/(\d+)$/.exec(p);
    if (r.method() === "PUT" && piece) pieces.add(Number(piece[1]));
    if (r.method() === "POST" && /^\/api\/meetings\/[^/]+\/finish$/.test(p))
      finishes.push(r.postData() ?? "");
    if (r.method() === "POST" && /^\/api\/meetings\/[^/]+\/stop$/.test(p)) stops.push(r.postData() ?? "");
  });
  return { pieces, finishes, stops };
}

/** A sent piece decoded by the page itself (it plays on its own): its loudness (RMS) and length. */
async function loudness(page: Page, seq: number): Promise<{ rms: number; seconds: number }> {
  return page.evaluate(async (n) => {
    const blob = (window as unknown as { __pieces: Record<number, Blob> }).__pieces[n];
    if (!blob) throw new Error(`piece ${n} not kept`);
    const ctx = new OfflineAudioContext(1, 1, 48_000);
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    const d = buf.getChannelData(0);
    let sum = 0;
    for (const v of d) sum += v * v;
    return { rms: Math.sqrt(sum / d.length), seconds: buf.duration };
  }, seq);
}

const level = async (page: Page, id: string) =>
  Number((await page.getByTestId(id).getAttribute("data-level")) ?? 0);

/** Stage ④'s end, its gates released in order (FAKE_MEETING_HOLD): the final speakers, then the minutes. */
async function releaseToDone(page: Page, baseURL: string) {
  const release = async (name: string) => {
    const c = await newConversation(page.request, baseURL, `release ${name}`);
    const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
      data: { text: `/release ${name}` },
      headers: csrf(baseURL),
    });
    expect(r.status()).toBe(201);
  };
  const status = page.getByTestId("meeting-panel").getByTestId("meeting-status");
  await expect(status).toHaveText("화자 정리 중", { timeout: 30_000 });
  await release("meeting-final");
  await expect(status).toHaveText("회의록 작성 중", { timeout: 30_000 });
  await release("meeting-minutes");
  await expect(status).toHaveText("완료", { timeout: 30_000 });
}

test("tab + microphone: both sounds recorded; the tab closed — noted, the microphone goes on; 회의 종료 → done", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await setSwitch(browser, baseURL!, true);
  const m = await newMember(browser, baseURL!, "meeting-tab-mic");
  await signIn(page, baseURL!, m);
  const meet = await meetingTab(page);
  const sent = await watch(page);
  await page.goto("/");
  const start = page.getByTestId("meeting-start");
  await expect(start.getByTestId("meeting-source-mic")).toBeChecked();
  await expect(start.getByTestId("meeting-source-tab_mic")).toBeEnabled();
  await expect(start.getByTestId("meeting-source-consent")).toBeVisible();
  await start.getByTestId("meeting-source-tab_mic").check();
  await start.getByRole("button", { name: "🎙️ 회의록 모드로 시작" }).click();
  await expect(page).toHaveURL(/\/c\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/")[2]!;
  const panel = page.getByTestId("meeting-panel");
  await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 중");
  // Two bars, each of its own source, both hearing something; never the microphone mode's one bar.
  await expect(panel.getByTestId("meeting-level")).toHaveCount(0);
  await expect.poll(() => level(page, "meeting-level-tab"), { timeout: 20_000 }).toBeGreaterThan(SOUND);
  await expect.poll(() => level(page, "meeting-level-mic"), { timeout: 20_000 }).toBeGreaterThan(SOUND);
  // The first piece sent: the mix, decoded on its own, not silent.
  await expect.poll(() => sent.pieces.size, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  const first = await loudness(page, 1);
  expect(first.seconds).toBeGreaterThan(1);
  expect(first.rms).toBeGreaterThan(SOUND);

  // The share ends (the meeting tab closed): the moment noted, the recording goes on with the microphone.
  await meet.close();
  const lost = panel.getByTestId("meeting-tab-lost");
  await expect(lost).toHaveText(/^탭 소리 끊김\(\d{2}:\d{2}\)$/);
  const noted = await lost.innerText();
  await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect(panel.getByTestId("meeting-finish")).toBeVisible();
  await expect(panel.getByTestId("meeting-error")).toHaveCount(0);
  await expect.poll(() => level(page, "meeting-level-mic"), { timeout: 10_000 }).toBeGreaterThan(SOUND);
  // A piece cut wholly after the tab was gone: sent, and still not silent (the microphone).
  const after = Math.max(...sent.pieces) + 1;
  await expect.poll(() => sent.pieces.has(after), { timeout: 30_000 }).toBe(true);
  expect((await loudness(page, after)).rms).toBeGreaterThan(SOUND);
  await expect(lost).toHaveText(noted);

  // 회의 종료: the normal end, through stage ④ to the minutes.
  await panel.getByTestId("meeting-finish").click();
  await releaseToDone(page, baseURL!);
  expect(sent.finishes).toHaveLength(1);
  expect(sent.stops).toEqual([]);
  const v = await (await page.request.get(`/api/meetings/${id}`)).json();
  expect(v).toMatchObject({ status: "done", errorCode: null, finalPass: "final" });
  expect(v.pieces.missing).toBe(0);
  // The note stays, and no error is shown.
  await expect(lost).toHaveText(noted);
  await expect(panel.getByTestId("meeting-error")).toHaveCount(0);
});

test("the tab alone: its sound recorded; the tab closed — the meeting finishes normally, the transcript kept, nothing sent after", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await setSwitch(browser, baseURL!, true);
  const m = await newMember(browser, baseURL!, "meeting-tab-only");
  await signIn(page, baseURL!, m);
  const meet = await meetingTab(page);
  const sent = await watch(page);
  await page.goto("/");
  const start = page.getByTestId("meeting-start");
  await start.getByTestId("meeting-source-tab").check();
  await start.getByRole("button", { name: "🎙️ 회의록 모드로 시작" }).click();
  await expect(page).toHaveURL(/\/c\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/")[2]!;
  const panel = page.getByTestId("meeting-panel");
  await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 중");
  await expect(panel.getByTestId("meeting-level")).toHaveCount(0);
  await expect(panel.getByTestId("meeting-level-mic")).toHaveCount(0);
  await expect.poll(() => level(page, "meeting-level-tab"), { timeout: 20_000 }).toBeGreaterThan(SOUND);
  // A line of the transcript first; the piece behind it is the tab's tone alone (no microphone in this mode).
  await expect
    .poll(async () => panel.getByTestId("meeting-line").count(), { timeout: 45_000 })
    .toBeGreaterThanOrEqual(1);
  const first = await loudness(page, 1);
  expect(first.rms).toBeGreaterThan(SOUND);

  // The share ends: the meeting finishes as by 회의 종료 — once, never stopped — and says why.
  await meet.close();
  await expect(panel.getByTestId("meeting-error")).toHaveText(TAB_LOST, { timeout: 20_000 });
  await expect(panel.getByTestId("meeting-finish")).toHaveCount(0);
  await expect(panel.getByTestId("meeting-tab-lost")).toHaveCount(0);
  const last = Math.max(...sent.pieces);
  const lines = await panel.getByTestId("meeting-line").count();
  // Longer than a piece (4 s on the e2e server): nothing more is cut or sent.
  await page.waitForTimeout(6_000);
  expect(Math.max(...sent.pieces)).toBe(last);
  expect(sent.finishes).toEqual([JSON.stringify({ lastSeq: last })]);
  expect(sent.stops).toEqual([]);
  // The transcript is kept, and the meeting ends the normal way, through stage ④.
  expect(await panel.getByTestId("meeting-line").count()).toBeGreaterThanOrEqual(lines);
  await releaseToDone(page, baseURL!);
  const v = await (await page.request.get(`/api/meetings/${id}`)).json();
  expect(v).toMatchObject({ status: "done", errorCode: null, expectedLastSeq: last });
  expect(v.pieces.missing).toBe(0);
  await expect(panel.getByTestId("meeting-error")).toHaveText(TAB_LOST);
  expect(sent.stops).toEqual([]);
});
