import { expect, test, type Page } from "@playwright/test";
import { SON, csrf, newConversation, useAccount } from "./helpers.js";
import { speak, tracks, voiceMic } from "./voice-helpers.js";

// One after another: the server works on one recording at a time.
test.describe.configure({ mode: "default" });
// What the page asks for is answered or counted here (`page.route`): the app's service worker, once it has the page, would
// ask for it past that.
test.use({ serviceWorkers: "block" });

/**
 * 말하기 (#655) in a real browser: its real MediaRecorder on a microphone made in the page, the words the server's own
 * (FAKE_RUNTIME) in the first test and made up here in the others.
 */
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const box = (page: Page) => page.getByLabel("메시지 입력");
const panel = (page: Page) => page.getByTestId("talk");
const WORDS = "베란다에서 뭘 키우면 좋을까?";

const madeUp = (page: Page, text = WORDS) =>
  page.route("**/api/dictation", (route) =>
    route.request().method() === "POST" ? route.fulfill({ json: { text } }) : route.continue(),
  );
/** What this page sends to a conversation, from now on; `through`: false — counted only. */
async function sends(page: Page, through = false) {
  const seen: string[] = [];
  await page.route(/\/(messages|research[^/]*)$/, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    seen.push(route.request().postDataJSON().text as string);
    return through ? route.continue() : route.abort();
  });
  return seen;
}
async function open(page: Page, baseURL: string) {
  await useAccount(page, SON);
  await voiceMic(page);
  const c = await newConversation(page.request, baseURL, `말로 묻기 ${Date.now()}`);
  await page.goto(`/c/${c.id}`);
}
/** 말하기, 다 말했어요. */
async function say(page: Page) {
  expect(await tracks(page)).toEqual([]);
  await button(page, "말하기").click();
  await listen(page);
  await button(page, "다 말했어요").click();
}
async function listen(page: Page) {
  await expect(panel(page)).toContainText("듣는 중");
  // (Earlier ones may be there, ended.)
  expect((await tracks(page)).filter((t) => t === "live")).toHaveLength(1);
  // Longer than what is taken for a slip (half a second).
  await page.waitForTimeout(600);
}

test("said and shown, nothing goes by itself; 보내기: sent once; its turn again after the reply", async ({
  page,
  baseURL,
}, info) => {
  test.skip(info.project.name !== "desktop", "one recording at a time on the server");
  await open(page, baseURL!);
  const seen = await sends(page, true);
  await say(page);
  await expect(panel(page)).toContainText("이렇게 들었어요");
  await expect(panel(page)).toContainText(/가짜 받아쓰기 \d+의 첫 문장이에요/);
  await expect(panel(page)).toContainText("확인하고 보내기를 누르세요.");
  expect(await tracks(page)).toEqual(["ended"]);
  await page.waitForTimeout(3000);
  expect(seen).toEqual([]);
  await button(page, "보내기").click();
  await expect.poll(() => seen.length).toBe(1);
  expect(seen[0]).toMatch(/^가짜 받아쓰기 \d+의 첫 문장이에요\. 가짜 받아쓰기 \d+의 둘째 문장이에요\.$/);
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete");
  await expect(button(page, "눌러서 말하기")).toBeEnabled();
  expect(seen).toHaveLength(1);
  // Nothing pressed for 3 s: the composer, no keyboard brought up, the microphone off; 말하기: listening at once.
  await expect(box(page)).toBeVisible();
  await expect(box(page)).not.toBeFocused();
  expect(await tracks(page)).toEqual(["ended"]);
  await page.waitForTimeout(600);
  await button(page, "말하기").click();
  await expect(panel(page)).toContainText("듣는 중");
  expect(await tracks(page)).toEqual(["ended", "live"]);
});

test("3 s of quiet end it, a sound meanwhile does not; the button stays where it is; nothing goes by itself", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await useAccount(page, SON);
  await voiceMic(page, true);
  await madeUp(page);
  const seen = await sends(page);
  const c = await newConversation(page.request, baseURL!, `조용하면 끝 ${Date.now()}`);
  await page.goto(`/c/${c.id}`);
  await button(page, "말하기").click();
  await listen(page);
  const at = () => button(page, "다 말했어요").boundingBox();
  const before = await at();
  await speak(page, 1000);
  await expect(panel(page)).toContainText("초 뒤에 끝내요");
  expect(await at()).toEqual(before);
  const stopped = await speak(page, 800);
  await expect(panel(page)).not.toContainText("초 뒤에 끝내요");
  expect(await tracks(page)).toEqual(["live"]);
  await expect(panel(page)).toContainText("이렇게 들었어요");
  expect((await page.evaluate(() => Date.now())) - stopped).toBeGreaterThan(2500);
  expect(await tracks(page)).toEqual(["ended"]);
  await page.waitForTimeout(2500);
  expect(seen).toEqual([]);
  await button(page, "보내기").click();
  await expect.poll(() => seen).toEqual([WORDS]);
});

test("a new chat's first words: the panel goes along to its conversation, and the time of its reply", async ({
  page,
}) => {
  await useAccount(page, SON);
  await voiceMic(page);
  // (The reply waits at a gate.)
  const words = `/gate ${crypto.randomUUID()}`;
  await madeUp(page, words);
  await page.goto("/");
  const seen = await sends(page, true);
  await say(page);
  await expect(panel(page)).toContainText(words);
  const at = Date.now();
  await button(page, "보내기").click();
  await expect(page).toHaveURL(/\/c\//);
  await expect(panel(page)).toContainText(/답을 만드는 중 \d:\d\d/);
  await page.waitForTimeout(2000);
  const [, shown] = /답을 만드는 중 0:(\d\d)/.exec((await panel(page).textContent())!)!;
  expect(Number(shown)).toBeGreaterThanOrEqual(1);
  expect(Number(shown)).toBeLessThanOrEqual((Date.now() - at) / 1000);
  await button(page, "■ 답 중지").click();
  await expect(button(page, "눌러서 말하기")).toBeEnabled();
  await expect(panel(page)).not.toContainText(/\d:\d\d/);
  expect(seen).toEqual([words]);
  await expect(box(page)).toBeVisible();
});

for (const stage of ["listening", "shown"] as const)
  test(`back to the screen before while ${stage}: the microphone closed, nothing sent, nothing said of it`, async ({
    page,
    baseURL,
  }) => {
    await useAccount(page, SON);
    await voiceMic(page);
    await madeUp(page);
    const seen = await sends(page);
    const c = await newConversation(page.request, baseURL!, `뒤로 가기 ${Date.now()}`);
    await page.goto("/");
    // Within the app: no page is loaded anew.
    await page.evaluate((to) => {
      history.pushState(null, "", to);
      dispatchEvent(new PopStateEvent("popstate"));
    }, `/c/${c.id}`);
    await expect(page.getByRole("heading", { name: "무엇을 도와드릴까요?" })).toHaveCount(0);
    await button(page, "말하기").click();
    await listen(page);
    if (stage === "shown") {
      await button(page, "다 말했어요").click();
      await expect(panel(page)).toContainText(WORDS);
    }
    await page.goBack();
    await expect(page.getByRole("heading", { name: "무엇을 도와드릴까요?" })).toBeVisible();
    expect(await tracks(page)).toEqual(["ended"]);
    await page.goForward();
    await expect(box(page)).toHaveValue("");
    await expect(button(page, "말하기")).toBeVisible();
    await expect(page.getByText("화면을 떠나서")).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(seen).toEqual([]);
  });

test("the app left and come back while it listens: closed, said so, to be pressed again", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL!);
  await button(page, "말하기").click();
  await listen(page);
  await page.evaluate(() => {
    const set = (v: string) => {
      Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
      Object.defineProperty(document, "hidden", { value: v === "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    set("hidden");
    set("visible");
  });
  expect(await tracks(page)).toEqual(["ended"]);
  await expect(panel(page)).toContainText("화면을 떠나서 멈췄어요");
  await expect(button(page, "눌러서 말하기")).toBeEnabled();
});

for (const under of ["보내기", "깊이 조사"] as const)
  test(`고치기 pressed twice, ${under} under its second: nothing sent, the words in the composer`, async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await open(page, baseURL!);
    await madeUp(page);
    const seen = await sends(page);
    await say(page);
    await expect(panel(page)).toContainText(WORDS);
    // Past the half second after the words came: that rule is not what holds the second one.
    await page.waitForTimeout(700);
    const b = (await button(page, "고치기").boundingBox())!;
    const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    const one = under === "보내기" ? ".primary:not(.talk-open)" : ".research-start";
    await page.addStyleTag({
      content: `.composer .bar ${one} { position: fixed; left: ${at.x - 30}px; top: ${at.y - 15}px;
        width: 60px; height: 30px; z-index: 40 }`,
    });
    if (isMobile) {
      await page.touchscreen.tap(at.x, at.y);
      await page.touchscreen.tap(at.x, at.y);
    } else await page.mouse.dblclick(at.x, at.y);
    await expect(box(page)).toHaveValue(WORDS);
    await page.waitForTimeout(500);
    expect(seen).toEqual([]);
    // Pressed anew, there it is.
    if (under === "보내기") {
      await (isMobile ? page.touchscreen.tap(at.x, at.y) : page.mouse.click(at.x, at.y));
      await expect.poll(() => seen).toEqual([WORDS]);
    }
  });

test.describe("a press right after (#707)", () => {
  /** When 말하기, or 이어서 할 일, last came back on the screen (this page's clock). */
  const watch = (page: Page) =>
    page.evaluate(() => {
      const w = Object.assign(window as unknown as { came: number }, { came: 0 });
      let there = true;
      new MutationObserver(() => {
        const now = !!document.querySelector(".talk-open");
        if (now && !there) w.came = performance.now();
        there = now;
      }).observe(document.body, { childList: true, subtree: true });
    });
  const came = (page: Page) => page.evaluate(() => (window as unknown as { came: number }).came);
  /** Down `after` ms after that, as the browser dates it, however late it is heard of. */
  async function pressAt(page: Page, name: string, after: number, by: "touch" | "mouse" | "pen") {
    await expect.poll(() => came(page)).toBeGreaterThan(0);
    const when = (await came(page)) + after;
    await page.waitForFunction((t) => performance.now() > t, when + 20);
    const b = (await button(page, name).boundingBox())!;
    const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    const timestamp = ((await page.evaluate(() => performance.timeOrigin)) + when) / 1000;
    const cdp = await page.context().newCDPSession(page);
    if (by === "touch") {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at], timestamp });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp });
    } else {
      const it = { ...at, button: "left", clickCount: 1, pointerType: by, timestamp } as const;
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...it });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...it });
    }
    await page.waitForTimeout(400);
  }
  async function answered(page: Page, baseURL: string) {
    await useAccount(page, SON);
    await voiceMic(page);
    const made = await page.request.post("/api/conversations", {
      data: { title: `바로 누름 ${Date.now()}`, settings: { runtime: "codex", model: "fake-codex" } },
      headers: csrf(baseURL),
    });
    await page.goto(`/c/${((await made.json()) as { id: string }).id}`);
    const seen = await sends(page, true);
    await watch(page);
    await box(page).fill("안녕 (다음: 표로 정리해줘)");
    await box(page).press("Enter");
    return seen;
  }
  /** The panel opened and left, until it goes by itself. */
  async function goes(page: Page) {
    await page.evaluate(() => Object.assign(window, { came: 0 }));
    await button(page, "말하기").click();
    await button(page, "취소").click();
    await expect.poll(() => came(page)).toBeGreaterThan(0);
  }
  const live = async (page: Page) => (await tracks(page)).includes("live");

  for (const by of ["touch", "mouse", "pen"] as const)
    test(`the panel gone by itself, ${by}: 0.3 s after nothing is sent nor listened to, 0.7 s after it is`, async ({
      page,
      baseURL,
      isMobile,
    }) => {
      test.skip(isMobile !== (by === "touch"), "on the other project");
      const seen = await answered(page, baseURL!);
      await expect(button(page, "표로 정리해줘")).toBeVisible();
      await goes(page);
      for (const name of ["표로 정리해줘", "말하기"]) {
        await pressAt(page, name, 300, by);
        expect([seen.length, await live(page), await panel(page).count()], name).toEqual([1, false, 0]);
      }
      await pressAt(page, "말하기", 700, by);
      await expect.poll(() => live(page)).toBe(true);
      await page.evaluate(() => Object.assign(window, { came: 0 }));
      await button(page, "✕ 말하기 끝내기").click();
      await pressAt(page, "표로 정리해줘", 700, by);
      await expect.poll(() => seen.length).toBe(2);
    });

  test("the panel gone by itself: by the keyboard 말하기 is taken at once", async ({ page, baseURL }) => {
    await answered(page, baseURL!);
    await expect(button(page, "표로 정리해줘")).toBeVisible();
    await page.evaluate(() => {
      const w = Object.assign(window as unknown as { keyed: number }, { keyed: 0 });
      window.addEventListener("keydown", (e) => (w.keyed = e.timeStamp), true);
    });
    await button(page, "말하기").click();
    // Within the half second a finger's is not taken, by the page's own clock: pressed later (a busy machine), that one
    // tells nothing — left, and done again.
    let after = Infinity;
    for (let i = 0; i < 4 && after >= 500; i++) {
      await page.evaluate(() => Object.assign(window, { came: 0 }));
      await button(page, "취소").click();
      await page.waitForFunction(() => {
        if (!(window as unknown as { came: number }).came) return false;
        document.querySelector<HTMLElement>(".talk-open")!.focus();
        return true;
      });
      await page.keyboard.press("Enter");
      await expect(panel(page)).toContainText("듣는 중");
      after = await page.evaluate(() => {
        const w = window as unknown as { came: number; keyed: number };
        return w.keyed - w.came;
      });
    }
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThan(500);
    await expect.poll(() => live(page)).toBe(true);
  });

  for (const [name, end] of [
    ["말하기", "a reply's end"],
    ["표로 정리해줘", "a reply's end"],
    ["말하기", "🎤's 취소"],
  ] as const)
    test(`${end}, no panel: ${name} 0.3 s after is taken as ever`, async ({ page, baseURL, isMobile }) => {
      test.skip(!isMobile, "a finger's rule");
      const seen = await answered(page, baseURL!);
      if (end === "🎤's 취소") {
        await expect(button(page, "표로 정리해줘")).toBeVisible();
        await button(page, "음성으로 입력").click();
        await expect.poll(() => live(page)).toBe(true);
        await page.evaluate(() => Object.assign(window, { came: 0 }));
        await button(page, "취소").click();
        await expect.poll(() => live(page)).toBe(false);
      }
      await pressAt(page, name, 300, "touch");
      if (name === "말하기") await expect(panel(page)).toContainText("듣는 중");
      else await expect.poll(() => seen.length).toBe(2);
    });

  test("in its box, a key on the box itself and a press on its edge: 3 s anew from each", async ({
    page,
    baseURL,
  }) => {
    await open(page, baseURL!);
    await button(page, "말하기").click();
    await listen(page);
    await button(page, "취소").click();
    await expect(panel(page)).toBeFocused();
    await page.waitForTimeout(1700);
    await page.keyboard.press("Shift");
    await page.waitForTimeout(1700);
    await expect(panel(page)).toContainText("말할 차례예요");
    const b = (await panel(page).boundingBox())!;
    await page.mouse.click(b.x + 4, b.y + 4);
    await page.waitForTimeout(1700);
    await expect(panel(page)).toContainText("말할 차례예요");
    await expect(box(page)).toBeVisible({ timeout: 2000 });
  });
});

test("its reply failed, the thread scrolled and pressed meanwhile: the composer after 3 s all the same, what is read where it was", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  await voiceMic(page);
  await madeUp(page, "/error");
  const c = await newConversation(page.request, baseURL!, `실패한 답 ${Date.now()}`);
  const long = Array.from({ length: 60 }, (_, i) => `${i + 1}번째 줄`).join("\n\n");
  const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: long },
    headers: csrf(baseURL!),
  });
  expect(r.ok()).toBe(true);
  await page.goto(`/c/${c.id}`);
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete");
  await say(page);
  await expect(panel(page)).toContainText("/error");
  await button(page, "보내기").click();
  await expect(page.getByTestId("assistant")).toHaveCount(2);
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "error");
  await expect(button(page, "눌러서 말하기")).toBeEnabled();
  const turn = Date.now();
  const thread = page.locator(".thread");
  const t = (await thread.boundingBox())!;
  const middle = { x: t.x + t.width / 2, y: t.y + t.height / 2 };
  await page.mouse.move(middle.x, middle.y);
  await page.mouse.wheel(0, -500);
  await page.waitForTimeout(1500);
  await page.mouse.click(middle.x, middle.y);
  await page.waitForTimeout(700);
  await expect(panel(page)).toContainText("말할 차례예요");
  const at = () =>
    page.evaluate(() => [
      document.querySelector(".thread")!.scrollTop,
      document.querySelector('[data-testid="user-message"]')!.getBoundingClientRect().top,
    ]);
  const before = await at();
  await expect(box(page)).toBeVisible({ timeout: 2000 });
  // (Counted anew from that press, it would be 4.5 s.)
  expect(Date.now() - turn).toBeLessThan(4000);
  await page.waitForTimeout(300);
  expect(await at()).toEqual(before);
  await expect(box(page)).not.toBeFocused();
  expect(await tracks(page)).toEqual(["ended"]);
});

test("Enter twice on 고치기, in the new chat (its text takes the focus as it opens): nothing sent", async ({
  page,
}) => {
  await useAccount(page, SON);
  await voiceMic(page);
  await madeUp(page);
  await page.goto("/");
  const seen = await sends(page);
  await say(page);
  await button(page, "고치기").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(box(page)).toHaveValue(WORDS);
  await expect(page.getByTestId("user")).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(box(page)).toHaveValue(WORDS);
  expect(seen).toEqual([]);
  // The keyboard goes on from there: the text is the next one.
  await page.keyboard.press("Tab");
  await expect(box(page)).toBeFocused();
});

test("by the keyboard: opened, said, Esc is 고치기; every button 44 px high, nothing sticks out at 360", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await open(page, baseURL!);
  await madeUp(page);
  const seen = await sends(page);
  const fits = async () => {
    for (const b of await panel(page).getByRole("button").all())
      expect((await b.boundingBox())!.height, (await b.textContent())!).toBeGreaterThanOrEqual(44);
    expect(
      await panel(page).evaluate((el) =>
        [el, ...el.querySelectorAll("*")].every((x) => !x.clientWidth || x.scrollWidth <= x.clientWidth),
      ),
    ).toBe(true);
  };
  await button(page, "말하기").focus();
  await page.keyboard.press("Enter");
  await expect(panel(page)).toBeFocused();
  await expect(panel(page)).toContainText("듣는 중");
  await button(page, "취소").press("Enter");
  await fits();
  await page.keyboard.press("Tab");
  await expect(button(page, "눌러서 말하기")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel(page)).toContainText("듣는 중");
  await page.waitForTimeout(600);
  await fits();
  await button(page, "다 말했어요").press("Enter");
  await expect(panel(page)).toContainText(WORDS);
  await fits();
  await page.keyboard.press("Escape");
  await expect(box(page)).toHaveValue(WORDS);
  await page.waitForTimeout(500);
  expect(seen).toEqual([]);
});
