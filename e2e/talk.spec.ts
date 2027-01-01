import { expect, test, type Page } from "@playwright/test";
import { SON, newConversation, useAccount } from "./helpers.js";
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
/** 말하기, the microphone, 다 말했어요. */
async function say(page: Page) {
  await button(page, "말하기").click();
  expect(await tracks(page)).toEqual([]);
  await listen(page);
  await button(page, "다 말했어요").click();
}
async function listen(page: Page) {
  await button(page, "눌러서 말하기").click();
  await expect(panel(page)).toContainText("듣는 중");
  expect(await tracks(page)).toEqual(["live"]);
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
