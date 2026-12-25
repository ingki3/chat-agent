import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { chromium, expect, test, type Browser, type Frame, type Locator, type Page } from "@playwright/test";
import { MOM, csrf, newConversation, newMember, sendMessage as send, signIn, useAccount } from "./helpers.js";

/**
 * 답변의 장소 목록과 지도 (#362, #429): "/places <words>" goes through the FakeRuntime to our real place search tool —
 * the search, then the choice of every place it found — whose scripted scenes
 * (apps/server/src/runtime/fake-places.ts — synthetic places, no network) the server checks and attaches to the answer; the map frame loads the scripted stand-in of Naver's map script from this server
 * (FAKE_MAP_SDK=1, playwright.config.ts) — never Naver. Desktop and mobile unless a test says otherwise.
 */

const ROWS = ["합성 카페 역앞점", "합성 서점", "합성 빵집"];
const MAP_SEARCH = "https://www.google.com/maps/search/?api=1&query=";
const SDK_PATH = "/map-frame/fake-sdk.js";

/**
 * Requests of the page and its frames, as they start (the path for ours, the whole address for anyone else's), and
 * the map objects made — the stand-in map says so on the console of its frame (#362 round 2: a map made again inside
 * the same frame loads nothing and is counted all the same).
 */
function record(page: Page, baseURL: string) {
  const ours = new URL(baseURL).origin;
  const seen: { url: string; path: string; ours: boolean }[] = [];
  let maps = 0;
  page.on("request", (r) => {
    const u = new URL(r.url());
    seen.push({ url: r.url(), path: u.pathname, ours: u.origin === ours || u.protocol === "data:" });
  });
  page.on("console", (m) => {
    if (m.text() === "agentlee-e2e:map-made") maps++;
  });
  return {
    seen,
    /** Maps made, and the loads behind them: the frame's page and the map script. */
    loads: () => ({
      maps,
      frames: seen.filter((s) => s.ours && s.path === "/map-frame").length,
      scripts: seen.filter((s) => s.ours && s.path === SDK_PATH).length,
    }),
  };
}

async function openNew(page: Page, baseURL: string): Promise<string> {
  await useAccount(page, MOM);
  const conv = await newConversation(page.request, baseURL, `장소 ${crypto.randomUUID().slice(0, 6)}`);
  await page.goto(`/c/${conv.id}`);
  return conv.id;
}

/** Sends a message and waits for its whole answer. */
async function answer(page: Page, text: string): Promise<Locator> {
  const before = await page.getByTestId("assistant").count();
  await send(page, text);
  await expect(page.getByTestId("assistant")).toHaveCount(before + 1, { timeout: 20_000 });
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 20_000 });
  return reply;
}

/**
 * The map of a list once drawn: the stand-in map inside its frame. The map loads only once its box is on screen (C2):
 * a list taller than the screen (long rows on a phone) leaves it above the answer's end, so it is scrolled to first.
 */
async function drawnMap(list: Locator): Promise<Frame> {
  const box = list.getByTestId("place-map");
  await box.scrollIntoViewIfNeeded();
  await expect(box).toHaveAttribute("data-state", "loaded", { timeout: 15_000 });
  const el = box.getByTestId("place-map-frame");
  await expect(el).toHaveAttribute("sandbox", "allow-scripts");
  const frame = await (await el.elementHandle())!.contentFrame();
  expect(frame).not.toBeNull();
  await expect(frame!.getByTestId("fake-map")).toBeVisible();
  return frame!;
}

/** The map's box on screen, if it is still there (it loads only when seen; a refused one may be gone already). */
async function showMapBox(page: Page) {
  await page
    .getByTestId("place-map")
    .scrollIntoViewIfNeeded({ timeout: 2_000 })
    .catch(() => {});
}

const pins = (frame: Frame) =>
  frame.getByTestId("fake-pin").evaluateAll((ps) => ps.map((p) => p.getAttribute("data-n")));

/** The ordinary list's rows and links (C1) — the same wherever the answer is read. */
async function expectOrdinaryList(list: Locator) {
  const rows = list.getByTestId("place-row");
  await expect(rows).toHaveCount(3);
  for (const [i, name] of ROWS.entries()) await expect(rows.nth(i)).toContainText(name);
  await expect(rows.nth(0)).toContainText("카페,디저트");
  await expect(rows.nth(0)).toContainText("서울특별시 중구 합성대로 1");
  // No road address: the lot address.
  await expect(rows.nth(2)).toContainText("서울특별시 중구 합성동 3-3");
  const links = list.getByTestId("place-link");
  await expect(links).toHaveCount(3);
  // Coordinates when known; else the name and the address.
  await expect(links.nth(0)).toHaveAttribute("href", `${MAP_SEARCH}37.5547000%2C126.9707000`);
  await expect(links.nth(1)).toHaveAttribute("href", `${MAP_SEARCH}37.5512000%2C126.9688000`);
  const third = new URL((await links.nth(2).getAttribute("href"))!);
  expect(`${third.origin}${third.pathname}`).toBe("https://www.google.com/maps/search/");
  expect(third.searchParams.get("query")).toBe("합성 빵집 서울특별시 중구 합성동 3-3");
  for (let i = 0; i < 3; i++) {
    await expect(links.nth(i)).toHaveAttribute("target", "_blank");
    await expect(links.nth(i)).toHaveAttribute("rel", "noopener noreferrer");
    await expect(links.nth(i)).toHaveAccessibleName(`${ROWS[i]} 지도에서 보기`);
  }
  await expect(list).toContainText(/출처: 네이버 지역 검색 · 기준: \d{4}-\d{2}-\d{2} \d{2}:\d{2} KST/);
}

/** One finger dragging from (x, y) by `dy` px (touch events as a touchscreen sends them; see thread-follow-helpers). */
async function fingerDrag(page: Page, x: number, y: number, dy: number) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    const steps = 10;
    for (let i = 1; i <= steps; i++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: y + Math.round((dy * i) / steps) }],
      });
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(120);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

const threadTop = (page: Page) => page.getByTestId("thread").evaluate((el) => el.scrollTop);

/**
 * A browser of the test's own, whose tabs are hidden for real (#362 round 3, C2). Playwright keeps every page it drives
 * "focused and active" (`Emulation.setFocusEmulationEnabled`), and so visible: another tab in front, a minimized or
 * covered window, headless or headed — `document.visibilityState` stays "visible" (all tried, rounds 1–3). Attached
 * with `connectOverCDP`'s documented `noDefaults` (Playwright 1.65), the browser's own context gets none of those
 * overrides: a tab behind another is hidden as in any browser, with the browser's own `visibilitychange`. Playwright's
 * Chromium build, headless, started here with Playwright's switches for a headless desktop page (no sandbox — its
 * default —, no scrollbars, a mouse's hover and pointer, the desktop project's 1280×720) and no background traffic.
 */
async function ownBrowser(dir: string): Promise<{ browser: Browser; close: () => Promise<void> }> {
  const proc = spawn(
    chromium.executablePath(),
    [
      "--headless",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--mute-audio",
      "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
      "--window-size=1280,720",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-extensions",
      "--disable-sync",
      "--password-store=basic",
      "--use-mock-keychain",
      `--user-data-dir=${dir}`,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let said = "";
  const endpoint = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no DevTools endpoint: ${said}`)), 30_000);
    proc.stderr!.on("data", (d: Buffer) => {
      said = (said + String(d)).slice(-2_000);
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(said);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]!);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the browser ended (${code}): ${said}`));
    });
    proc.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  const exited = new Promise((r) => proc.once("exit", r));
  const end = async () => {
    // By the protocol first; only a browser that does not end on it is stopped.
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  };
  let browser: Browser;
  try {
    browser = await chromium.connectOverCDP(await endpoint, { noDefaults: true });
  } catch (e) {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    throw e;
  }
  return {
    browser,
    close: async () => {
      await (await browser.newBrowserCDPSession()).send("Browser.close").catch(() => {});
      await end();
    },
  };
}

test("C1: a place list — numbered rows, the server's Google Maps links, the source line, pins 1 and 2 on the map", async ({
  page,
  baseURL,
}) => {
  const requests = record(page, baseURL!);
  await openNew(page, baseURL!);
  const reply = await answer(page, "/places 서울역 근처 카페");
  const list = reply.getByTestId("place-list");
  await expect(list).toHaveCount(1);
  await expectOrdinaryList(list);
  // The provider's own links are nowhere on the page.
  const html = await page.content();
  expect(html).not.toContain("provider-map-link");
  expect(html).not.toContain("provider-home");
  // One map, the places with coordinates as pins 1 and 2; its frame named for them.
  const frame = await drawnMap(list);
  // The map fills its frame, whatever inline position the map script gave its box (#419: it was 0 high).
  const height = await frame
    .getByTestId("fake-map")
    .evaluate((el) => ({ map: el.getBoundingClientRect().height, frame: window.innerHeight }));
  expect(height.map).toBeGreaterThan(0);
  expect(height.map).toBe(height.frame);
  await expect(list.getByTestId("place-map-frame")).toHaveAttribute("title", "지도: 장소 2곳");
  expect(await pins(frame)).toEqual(["1", "2"]);
  await expect(page.getByTestId("place-map-frame")).toHaveCount(1);
  expect(requests.loads()).toEqual({ maps: 1, frames: 1, scripts: 1 });
});

test("#429 C1: two searches, places chosen from both — one list and one map, the chosen ones only, numbered in their order", async ({
  page,
  baseURL,
}) => {
  const requests = record(page, baseURL!);
  await openNew(page, baseURL!);
  await answer(page, "/places-pick 서울역 근처 카페");
  const list = page.getByTestId("place-list");
  await expect(list).toHaveCount(1);
  const rows = list.getByTestId("place-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.locator(".place-name")).toHaveText(["합성 다른 동네 찻집", "합성 서점"]);
  const frame = await drawnMap(list);
  expect(await pins(frame)).toEqual(["1", "2"]);
  // Room on every side for a pin at the edge (C8: the real map is looked at by hand).
  await expect(frame.getByTestId("fake-map")).toHaveAttribute("data-fit-margin", "48,48,48,48");
  await expect(page.getByTestId("place-map-frame")).toHaveCount(1);
  // The places not chosen are in neither.
  for (const name of ["합성 카페 역앞점", "합성 빵집", "합성 다른 동네 분식"])
    await expect(list).not.toContainText(name);
  // Searched and nothing chosen (C2): the words alone — still one list and one map on the page.
  const plain = await answer(page, "/places-only 서울역 근처 카페");
  await expect(plain).toContainText("찾은 장소를 정리했어요.");
  await expect(plain.getByTestId("place-list")).toHaveCount(0);
  await expect(list).toHaveCount(1);
  expect(requests.loads()).toEqual({ maps: 1, frames: 1, scripts: 1 });
});

test(
  "C2: the map loads when first on screen, once — scrolling, dark mode, a hidden tab and 60 s load nothing more",
  { tag: "@slow" },
  async ({ page, baseURL, isMobile }) => {
    // A minute of waiting by design (#362 C2): with the slow ones, within a limit of its own (T6). One project: the
    // rule is the app's, the same on a phone.
    test.skip(isMobile, "the load rule does not depend on the screen");
    test.setTimeout(120_000);
    const id = await openNew(page, baseURL!);
    await answer(page, "/places 서울역 근처 카페");
    // A long answer after it: opened again, the conversation shows its end — the list far above.
    await answer(page, "/burst 900");
    // Opened again in a browser whose tabs are hidden for real (round 3): the same account and conversation.
    const own = await ownBrowser(test.info().outputPath("own-browser"));
    try {
      const context = own.browser.contexts()[0]!;
      const tab = context.pages()[0] ?? (await context.newPage());
      await useAccount(tab, MOM);
      const requests = record(tab, baseURL!);
      await tab.goto(`${baseURL}/c/${id}`);
      const list = tab.getByTestId("place-list");
      await expect(list).toHaveCount(1);
      await expect(tab.getByTestId("assistant").last()).toBeInViewport();
      await expect(list).not.toBeInViewport();
      await tab.waitForTimeout(1_500);
      expect(requests.loads(), "before the list is on screen").toEqual({ maps: 0, frames: 0, scripts: 0 });
      await expect(list.getByTestId("place-map")).toHaveAttribute("data-state", "idle");

      await list.scrollIntoViewIfNeeded();
      await drawnMap(list);
      expect(requests.loads(), "once on screen").toEqual({ maps: 1, frames: 1, scripts: 1 });

      const thread = tab.getByTestId("thread");
      for (let i = 0; i < 3; i++) {
        await thread.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
        await expect(list).not.toBeInViewport();
        await list.scrollIntoViewIfNeeded();
        await expect(list).toBeInViewport();
      }
      await tab.emulateMedia({ colorScheme: "dark" });
      // The frame now on the page, marked: the same element must still be there at the end (no remount, no reload).
      await list.getByTestId("place-map-frame").evaluate((el) => el.setAttribute("data-e2e-mark", "kept"));

      // Another tab in front: this one hidden, as the browser has it; then back in front. What the page heard is the
      // browser's own events; the app's answer to a return — its stale data read again (`refetchOnWindowFocus`, 5 s)
      // — shows the app heard it too.
      await tab.evaluate(() => {
        const w = window as unknown as { __seen: string[] };
        w.__seen = [];
        document.addEventListener("visibilitychange", () => w.__seen.push(document.visibilityState));
      });
      await tab.waitForTimeout(6_000);
      const reads = () =>
        requests.seen.filter((r) => r.ours && r.path.startsWith(`/api/conversations/${id}`)).length;
      const before = reads();
      const other = await context.newPage();
      await other.bringToFront();
      await expect.poll(() => tab.evaluate(() => document.visibilityState)).toBe("hidden");
      await tab.waitForTimeout(2_000);
      expect(requests.loads(), "while hidden").toEqual({ maps: 1, frames: 1, scripts: 1 });
      await tab.bringToFront();
      await expect.poll(() => tab.evaluate(() => document.visibilityState)).toBe("visible");
      await expect
        .poll(reads, { message: "the app read its data again on the return" })
        .toBeGreaterThan(before);
      expect(await tab.evaluate(() => (window as unknown as { __seen: string[] }).__seen)).toEqual([
        "hidden",
        "visible",
      ]);
      await other.close();
      expect(requests.loads(), "after the tab came back").toEqual({ maps: 1, frames: 1, scripts: 1 });
      await tab.waitForTimeout(60_000);
      await expect(list.getByTestId("place-map-frame")).toHaveAttribute("data-e2e-mark", "kept");
      await expect(list.getByTestId("place-map")).toHaveAttribute("data-state", "loaded");
      expect(requests.loads(), "after scrolling, dark mode, the hidden tab and 60 s").toEqual({
        maps: 1,
        frames: 1,
        scripts: 1,
      });
    } finally {
      await own.close();
    }
  },
);

test("C3: dragging and the zoom buttons move the map, the wheel scrolls the conversation; on a phone only after '지도 움직이기'", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await openNew(page, baseURL!);
  // Enough above the list for the conversation to scroll.
  await answer(page, "/burst 400");
  const reply = await answer(page, "/places 서울역 근처 카페");
  const list = reply.getByTestId("place-list");
  const frame = await drawnMap(list);
  const map = frame.getByTestId("fake-map");
  const box = list.getByTestId("place-map");
  // Below the pins (top 60 px) and left of the zoom buttons (right 8 px).
  const spot = async () => {
    const b = (await box.boundingBox())!;
    return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height - 40) };
  };
  if (!isMobile) {
    // Desktop: no switch; the zoom buttons and dragging move the map from the start.
    await expect(list.getByTestId("place-map-move")).toHaveCount(0);
    await frame.getByTestId("fake-zoom-in").click();
    await expect(map).toHaveAttribute("data-zoom", "17");
    await expect(map).toHaveAttribute("data-draggable", "1");
    const at = await spot();
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + 80, at.y, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => Number(await map.getAttribute("data-panned"))).toBeGreaterThan(0);
    // The wheel over the map scrolls the conversation, not the map.
    const top = await threadTop(page);
    const w = await spot();
    await page.mouse.move(w.x, w.y);
    await page.mouse.wheel(0, -300);
    await expect.poll(() => threadTop(page)).toBeLessThan(top - 100);
    await expect(map).toHaveAttribute("data-zoom", "17");
    return;
  }

  // Phone: the map takes no finger and no zoom until '지도 움직이기' — no zoom buttons, no pinch, no double tap; a drag
  // over it scrolls the conversation.
  const move = list.getByTestId("place-map-move");
  await expect(move).toHaveAccessibleName("지도 움직이기");
  await expect(move).toHaveAttribute("aria-pressed", "false");
  await expect(map).toHaveAttribute("data-draggable", "0");
  await expect(map).toHaveAttribute("data-zoom-control", "0");
  await expect(map).toHaveAttribute("data-pinch", "0");
  await expect(frame.getByTestId("fake-zoom-in")).toHaveCount(0);
  const before = await spot();
  await page.touchscreen.tap(before.x, before.y);
  await page.touchscreen.tap(before.x, before.y);
  await expect(map).toHaveAttribute("data-zoom", "16");
  const top = await threadTop(page);
  const at = await spot();
  await fingerDrag(page, at.x, at.y, 120);
  await expect.poll(() => threadTop(page)).toBeLessThan(top - 40);
  await expect(map).toHaveAttribute("data-panned", "0");

  // On by keyboard (Enter), the map follows the finger and the conversation stays.
  await move.scrollIntoViewIfNeeded();
  await move.focus();
  await page.keyboard.press("Enter");
  await expect(move).toHaveAttribute("aria-pressed", "true");
  await expect(map).toHaveAttribute("data-draggable", "1");
  await expect(map).toHaveAttribute("data-pinch", "1");
  // Now the zoom buttons are there and work.
  await frame.getByTestId("fake-zoom-in").click();
  await expect(map).toHaveAttribute("data-zoom", "17");
  const still = await threadTop(page);
  const on = await spot();
  await fingerDrag(page, on.x, on.y, 60);
  await expect.poll(async () => Number(await map.getAttribute("data-panned"))).toBeGreaterThan(0);
  expect(Math.abs((await threadTop(page)) - still)).toBeLessThanOrEqual(2);
  // Off again (Space): no zoom buttons again.
  await move.focus();
  await page.keyboard.press("Space");
  await expect(move).toHaveAttribute("aria-pressed", "false");
  await expect(map).toHaveAttribute("data-draggable", "0");
  await expect(frame.getByTestId("fake-zoom-in")).toHaveCount(0);
});

test("C4 (a)(b)(c)(e): no key, a missing script, a refused key, no coordinates — the list and its links stand alone", async ({
  page,
  baseURL,
}) => {
  const id = await openNew(page, baseURL!);
  await answer(page, "/places 서울역 근처 카페");
  const list = page.getByTestId("place-list");
  await drawnMap(list);

  // (a) No key: the frame's page without the map script — no map box within 1 s, no note, the list as in C1.
  await page.route("**/map-frame", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replace(/ data-sdk="[^"]*"/, "") });
  });
  await page.goto(`/c/${id}`);
  await expect(list.getByTestId("place-row")).toHaveCount(3);
  await showMapBox(page);
  await expect(list.getByTestId("place-map")).toHaveCount(0, { timeout: 1_000 });
  await expect(list.getByTestId("place-map-failed")).toHaveCount(0);
  await expectOrdinaryList(list);
  await page.unroute("**/map-frame");

  // (b) The map script missing (404): the note in the map's place, the list as in C1.
  await page.route(`**${SDK_PATH}*`, (route) => route.fulfill({ status: 404, body: "" }));
  await page.goto(`/c/${id}`);
  await showMapBox(page);
  await expect(list.getByTestId("place-map-failed")).toHaveText(
    "지도를 불러오지 못했어요. 목록의 링크로 열 수 있어요.",
    { timeout: 10_000 },
  );
  await expect(list.getByTestId("place-map-frame")).toHaveCount(0);
  await expectOrdinaryList(list);
  await page.unroute(`**${SDK_PATH}*`);

  // (c) The provider refuses the key after drawing (its auth failure hook): the note, the frame gone.
  await page.route(`**${SDK_PATH}*`, async (route) => {
    const res = await route.fetch();
    const refuse =
      ";setTimeout(function(){window.navermap_authFailure&&window.navermap_authFailure();},300);";
    await route.fulfill({ response: res, body: (await res.text()) + refuse });
  });
  await page.goto(`/c/${id}`);
  await showMapBox(page);
  await expect(list.getByTestId("place-map-failed")).toBeVisible({ timeout: 10_000 });
  await expect(list.getByTestId("place-map-frame")).toHaveCount(0);
  await expectOrdinaryList(list);
  await page.unroute(`**${SDK_PATH}*`);

  // (e) No place with coordinates: no map box and no frame request at all; a link per row all the same.
  const requests = record(page, baseURL!);
  const reply = await answer(page, "/places 좌표 없는 장소");
  const bare = reply.getByTestId("place-list");
  await expect(bare.getByTestId("place-row")).toHaveCount(2);
  await expect(bare.getByTestId("place-link")).toHaveCount(2);
  await expect(bare.getByTestId("place-map")).toHaveCount(0);
  await page.waitForTimeout(1_000);
  expect(requests.loads()).toEqual({ maps: 0, frames: 0, scripts: 0 });
});

test("C4 (d)(f): the app's 10 s — still waiting at 9.999 s, the note at 10 s; the late success changes nothing", async ({
  page,
  baseURL,
}) => {
  // The app's own clock under the test's control (#362 round 1). It flows as usual while the answer comes; it is
  // paused before the map's box is first on screen, so the map's timer is set at a known instant — then stepped.
  await page.clock.install();
  await page.addInitScript(() => {
    if (location.pathname.startsWith("/map-frame")) return;
    const w = window as unknown as { __mapMessages: string[]; __timers: { at: number; ms: number }[] };
    w.__mapMessages = [];
    w.__timers = [];
    // Every map message the app's window gets (the app's own listener decides what it takes).
    addEventListener("message", (e) => {
      const type = (e.data as { type?: unknown } | null)?.type;
      if (typeof type === "string" && type.startsWith("agentlee:map-")) w.__mapMessages.push(type);
    });
    // From when the frame appears: every timer of a second or more the page sets, when and for how long.
    const seen = new MutationObserver(() => {
      if (!document.querySelector('[data-testid="place-map-frame"]')) return;
      seen.disconnect();
      const set = window.setTimeout;
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
        if ((ms ?? 0) >= 1_000) w.__timers.push({ at: Date.now(), ms: ms ?? 0 });
        return set(fn, ms, ...rest);
      }) as typeof window.setTimeout;
    });
    seen.observe(document, { childList: true, subtree: true });
  });
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const id = await openNew(page, baseURL!);
  await answer(page, "/places 서울역 근처 카페");
  // A long answer after it: opened again, the list is far above the end — its map not made yet.
  await answer(page, "/burst 900");
  await page.route(`**${SDK_PATH}*`, async (route) => {
    const res = await route.fetch();
    await held;
    await route.fulfill({ response: res }).catch(() => {});
  });
  await page.goto(`/c/${id}`);
  const list = page.getByTestId("place-list");
  await expect(list).toHaveCount(1);
  await expect(list).not.toBeInViewport();
  await expect(list.getByTestId("place-map-frame")).toHaveCount(0);
  const paused = (await page.evaluate(() => Date.now())) + 100;
  await page.clock.pauseAt(paused);
  await showMapBox(page);
  await expect(list.getByTestId("place-map-frame")).toHaveCount(1);
  // (d) The map's timer, set at the paused instant: the spec's 10,000 ms — nothing at 9.999 s, the note at 10 s.
  const timers = await page.evaluate(
    () => (window as unknown as { __timers: { at: number; ms: number }[] }).__timers,
  );
  expect(timers, JSON.stringify(timers)).toContainEqual({ at: paused, ms: 10_000 });
  await page.clock.runFor(9_999);
  await expect(list.getByTestId("place-map-frame")).toHaveCount(1);
  await expect(list.getByTestId("place-map-failed")).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(list.getByTestId("place-map-failed")).toHaveText(
    "지도를 불러오지 못했어요. 목록의 링크로 열 수 있어요.",
  );
  await expect(list.getByTestId("place-map-frame")).toHaveCount(0);
  const atFailure = await page.evaluate(
    () => (window as unknown as { __mapMessages: string[] }).__mapMessages.length,
  );
  // (f) The script comes now: nothing changes, and no message of the frame reaches the app any more.
  release();
  await page.clock.runFor(5_000);
  await page.waitForTimeout(1_000);
  await expect(list.getByTestId("place-map-failed")).toBeVisible();
  await expect(list.getByTestId("place-map-frame")).toHaveCount(0);
  await expectOrdinaryList(list);
  expect(
    await page.evaluate(() => (window as unknown as { __mapMessages: string[] }).__mapMessages.length),
  ).toBe(atFailure);
});

test("#419 C3: a map object made but never ready — its style or its tiles missing — is a failure after 10 s, not a map", async ({
  page,
  baseURL,
}) => {
  // The app's clock flows as usual; only the wait for the 10 s is skipped (their exact edge: C4 (d)).
  await page.clock.install();
  await page.addInitScript(() => {
    if (location.pathname.startsWith("/map-frame")) return;
    const w = window as unknown as { __mapMessages: string[] };
    w.__mapMessages = [];
    addEventListener("message", (e) => {
      const type = (e.data as { type?: unknown } | null)?.type;
      if (e.origin === "null" && typeof type === "string") w.__mapMessages.push(type);
    });
  });
  const id = await openNew(page, baseURL!);
  await answer(page, "/places 서울역 근처 카페");
  const list = page.getByTestId("place-list");
  await drawnMap(list);
  for (const scene of ["no-style", "no-tiles"]) {
    await page.route(`**${SDK_PATH}*`, async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, body: `window.__fakeMapScene="${scene}";${await res.text()}` });
    });
    const made = page.waitForEvent("console", (m) => m.text() === "agentlee-e2e:map-made");
    await page.goto(`/c/${id}`);
    await showMapBox(page);
    await made;
    // Time enough for a tile (the ordinary map above takes less): the object is there, and nothing was said of a map.
    await page.waitForTimeout(700);
    await expect(list.getByTestId("place-map"), scene).toHaveAttribute("data-state", "loading");
    const said = await page.evaluate(() => (window as unknown as { __mapMessages: string[] }).__mapMessages);
    expect(said, scene).toContain("agentlee:map-ready");
    expect(said, scene).not.toContain("agentlee:map-loaded");
    await page.clock.runFor(10_000);
    await expect(list.getByTestId("place-map-failed"), scene).toHaveText(
      "지도를 불러오지 못했어요. 목록의 링크로 열 수 있어요.",
    );
    await expect(list.getByTestId("place-map-frame"), scene).toHaveCount(0);
    await expectOrdinaryList(list);
    await page.unroute(`**${SDK_PATH}*`);
  }
});

/** An owner's answer with the ordinary list, and a share of it (live, or a snapshot to that answer). */
async function sharedAnswer(page: Page, browser: Browser, baseURL: string, viewers: { id: string }[]) {
  const owner = await newMember(browser, baseURL, "places-owner");
  await signIn(page, baseURL, owner);
  const conv = await newConversation(page.request, baseURL, `장소 공유 ${crypto.randomUUID().slice(0, 6)}`);
  await page.goto(`/c/${conv.id}`);
  await answer(page, "/places 서울역 근처 카페");
  const msgs = (await (await page.request.get(`/api/conversations/${conv.id}/messages`)).json()) as {
    items: { id: string; role: string }[];
  };
  const boundary = msgs.items.filter((m) => m.role === "assistant").at(-1)!.id;
  return async (mode: "live" | "snapshot") => {
    const r = await page.request.post(`/api/conversations/${conv.id}/shares`, {
      data: {
        target: { audience: "users", userIds: viewers.map((v) => v.id) },
        mode,
        ...(mode === "snapshot" ? { boundaryMessageId: boundary } : {}),
      },
      headers: csrf(baseURL),
    });
    expect(r.status()).toBe(201);
    return ((await r.json()) as { id: string }).id;
  };
}

test("C5: a family share — live and snapshot, an adult and a youth viewer — shows the same list and map", async ({
  page,
  browser,
  baseURL,
}) => {
  const adult = await newMember(browser, baseURL!, "places-viewer");
  const youth = await newMember(browser, baseURL!, "places-youth", true);
  const share = await sharedAnswer(page, browser, baseURL!, [adult, youth]);
  const ids = [await share("live"), await share("snapshot")];
  for (const viewer of [adult, youth]) {
    const ctx = await browser.newContext({ baseURL: baseURL! });
    const vpage = await ctx.newPage();
    await signIn(vpage, baseURL!, viewer);
    for (const id of ids) {
      await vpage.goto(`/shared/${id}`);
      const list = vpage.getByTestId("shared-view").getByTestId("place-list");
      await expect(list).toHaveCount(1, { timeout: 20_000 });
      await expectOrdinaryList(list);
      expect(await pins(await drawnMap(list))).toEqual(["1", "2"]);
    }
    await ctx.close();
  }
});

test("C5: a fork of a shared answer shows the same list and map", async ({ page, browser, baseURL }) => {
  const viewer = await newMember(browser, baseURL!, "places-forker");
  const share = await sharedAnswer(page, browser, baseURL!, [viewer]);
  const live = await share("live");
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  const forked = await vpage.request.post(`/api/shares/${live}/fork`, { headers: csrf(baseURL!) });
  expect(forked.status()).toBe(201);
  const fid = ((await forked.json()) as { conversation: { id: string } }).conversation.id;
  await vpage.goto(`/c/${fid}`);
  const list = vpage.getByTestId("place-list");
  await expect(list).toHaveCount(1, { timeout: 20_000 });
  await expectOrdinaryList(list);
  expect(await pins(await drawnMap(list))).toEqual(["1", "2"]);
  await ctx.close();
});

test("C7: a failed search and none found add no list and no map", async ({ page, baseURL }) => {
  const requests = record(page, baseURL!);
  await openNew(page, baseURL!);
  for (const words of ["실패 401", "실패 형식", "없는 장소"]) {
    const reply = await answer(page, `/places ${words}`);
    await expect(reply).toContainText("찾은 장소를 정리했어요.");
    await expect(reply.getByTestId("place-list")).toHaveCount(0);
  }
  await expect(page.getByTestId("place-map")).toHaveCount(0);
  expect(requests.loads()).toEqual({ maps: 0, frames: 0, scripts: 0 });
});

test("C8: a hostile map script reaches nothing — no request outside our origin, no app data, only numbers and coordinates in the frame", async ({
  page,
  baseURL,
  isMobile,
}) => {
  // What the frame receives, seen from inside it (before its own scripts: Playwright's init script runs first).
  await page.addInitScript(() => {
    if (location.pathname !== "/map-frame") return;
    const w = window as unknown as { __got: string[] };
    w.__got = [];
    addEventListener("message", (e) => w.__got.push(JSON.stringify(e.data)));
  });
  const requests = record(page, baseURL!);
  /** Every response: its address, and its path when a frame of the page (not the app's document) asked for it. */
  const responses: { url: string; framePath?: string; headers: Record<string, string> }[] = [];
  page.on("response", (r) => {
    let child = false;
    try {
      child = r.frame().parentFrame() !== null;
    } catch {
      // A service worker's own request has no frame.
    }
    responses.push({
      url: r.url(),
      ...(child ? { framePath: new URL(r.url()).pathname } : {}),
      headers: r.headers(),
    });
  });
  const id = await openNew(page, baseURL!);
  const reply = await answer(page, "/places 서울역 근처 카페");
  const list = reply.getByTestId("place-list");
  const frame = await drawnMap(list);

  // The hostile script's tries, each refused.
  await expect
    .poll(async () => JSON.parse((await frame.locator("html").getAttribute("data-probes")) ?? "{}").api)
    .toBe("blocked");
  const probes = JSON.parse((await frame.locator("html").getAttribute("data-probes"))!) as Record<
    string,
    string
  >;
  expect(probes).toMatchObject({
    parentDocument: "blocked",
    cookie: "blocked",
    localStorage: "blocked",
    rtc: "undefined,undefined",
    open: "blocked",
    messages: "sent",
    api: "blocked",
  });
  expect(["blocked", "assigned"]).toContain(probes.top);
  // Its messages to the app changed nothing: the app is where it was, no window opened, the map still drawn.
  await page.waitForTimeout(500);
  expect(new URL(page.url()).pathname).toBe(`/c/${id}`);
  expect(page.context().pages()).toHaveLength(1);
  await expect(list.getByTestId("place-map")).toHaveAttribute("data-state", "loaded");

  // What the frame got from the app: the pins' numbers and coordinates (and whether it may be dragged), nothing else.
  const got = await frame.evaluate(() => (window as unknown as { __got: string[] }).__got);
  expect(got).toEqual([
    JSON.stringify({
      type: "agentlee:map-places",
      pins: [
        { n: 1, lat: 37.5547, lng: 126.9707 },
        { n: 2, lat: 37.5512, lng: 126.9688 },
      ],
      drag: !isMobile,
    }),
  ]);
  // No name, address or search words (the message type is the only word in it).
  expect(got.join("")).not.toMatch(/합성|서울|카페|역|근처/);

  // No request outside our origin; the frame's own: its page and the map script only (its /api try was refused by its
  // policy before any request).
  expect(requests.seen.filter((s) => !s.ours).map((s) => s.url)).toEqual([]);
  const fromFrames = responses.filter((r) => r.framePath !== undefined);
  expect([...new Set(fromFrames.map((r) => r.framePath))].sort()).toEqual(["/map-frame", SDK_PATH]);
  const framePage = fromFrames.find((r) => r.framePath === "/map-frame")!;
  expect(framePage.headers["x-dns-prefetch-control"]).toBe("off");
  expect(framePage.headers["content-security-policy"]).toContain("sandbox allow-scripts");
  // The synthetic browser key is in the frame's page only: not in the conversation's messages.
  const messages = await (await page.request.get(`/api/conversations/${id}/messages`)).text();
  expect(messages).not.toContain("synthetic-map-id");

  // Last (it takes the frame down): the frame moving itself to another origin — the app's policy refuses it.
  const other = new URL(baseURL!);
  other.hostname = other.hostname === "localhost" ? "127.0.0.1" : "localhost";
  const target = `${other.origin}/api/health`;
  await frame
    .evaluate((to) => {
      location.href = to;
    }, target)
    .catch(() => {});
  await page.waitForTimeout(1_500);
  // Allowed, it would have loaded (the server answers that address too); refused, no response came.
  expect(responses.filter((r) => r.url === target)).toEqual([]);
  expect(new URL(page.url()).pathname).toBe(`/c/${id}`);
});

test("C9: odd values — no pin outside Korea, cleaned and bounded text, the server's links only, five places", async ({
  page,
  baseURL,
}) => {
  await openNew(page, baseURL!);
  const reply = await answer(page, "/places 이상한 값");
  const list = reply.getByTestId("place-list");
  const rows = list.getByTestId("place-row");
  await expect(rows).toHaveCount(5);
  await expect(rows.nth(0).locator(".place-name")).toHaveText("합성 & 가게 이름");
  await expect(rows.nth(0)).toContainText("음식점>한식");
  expect(((await rows.nth(1).locator(".place-name").textContent()) ?? "").length).toBe(100);
  // Every link is the server's; the provider's well-formed link to another place and its script link: nowhere.
  const links = list.getByTestId("place-link");
  await expect(links).toHaveCount(5);
  for (let i = 0; i < 5; i++)
    await expect(links.nth(i)).toHaveAttribute("href", new RegExp(`^${MAP_SEARCH.replace(/[?.]/g, "\\$&")}`));
  const html = await page.content();
  expect(html).not.toContain("35.6812");
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("<b>합성");
  expect(html).not.toContain("&lt;b&gt;");
  // Pins only for places inside Korea with numeric coordinates: 3, 4 and 5.
  const frame = await drawnMap(list);
  expect(await pins(frame)).toEqual(["3", "4", "5"]);
  await expect(list.getByTestId("place-map-frame")).toHaveAttribute("title", "지도: 장소 3곳");
});
