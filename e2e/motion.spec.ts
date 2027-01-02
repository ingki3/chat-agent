import crypto from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import {
  MOM,
  backToChat,
  csrf,
  newConversation,
  newMember,
  sendMessage as send,
  signIn,
  useAccount,
} from "./helpers.js";

/**
 * 움직이는 그림 (#758) in a real browser: the card that plays it in the conversation — by itself only what was asked for on
 * this screen —, and its bar. Everything drawn here is made up.
 */
// Route hooks see every request only without the service worker in between.
test.use({ serviceWorkers: "block" });

const picture = (
  name = "하나",
  draw = 'document.getElementById("n").textContent = t.toFixed(1);',
  seconds = 3,
) =>
  `<!doctype html><meta name="motion" content="${seconds}">
<html lang="ko"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#f4f1ea}svg{display:block;width:100%;height:100%}</style></head><body>
<svg viewBox="0 0 1280 720"><text x="110" y="200" font-size="72">${name}</text><text id="n" x="110" y="420" font-size="160"></text></svg>
<script>
window.motion = (t) => {
  ${draw}
};
</script></body></html>`;
const made = (name: string, slow = false) => `/artifact${slow ? "-slow" : ""} html ${name}\n${picture(name)}`;

const frames = (page: Page) => page.getByTestId("motion-frame");
const rests = (page: Page) => page.getByRole("button", { name: "누르면 재생돼요" });
const reply = (page: Page) => page.getByTestId("assistant").last();
const done = (page: Page, count: number) =>
  Promise.all([
    expect(page.getByTestId("assistant")).toHaveCount(count, { timeout: 20_000 }),
    expect(page.getByRole("button", { name: "답변 복사" })).toHaveCount(count, { timeout: 20_000 }),
  ]);
const bar = (page: Page, id = "motion-frame") => {
  const f = page.getByTestId(id).contentFrame();
  const b = f.locator("#motion-bar");
  return {
    f,
    n: f.locator("#n"),
    press: b.locator("button"),
    at: b.locator("input"),
    says: b.locator("output"),
  };
};

/** A conversation of one's own on screen, and the pages of pictures the browser asked for. */
async function open(page: Page, baseURL: string, ...said: string[]) {
  await useAccount(page, MOM);
  const c = await newConversation(page.request, baseURL, `그림 ${crypto.randomBytes(4).toString("hex")}`);
  /** As another tab asks it: this screen did not. */
  const say = async (text: string) => {
    const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
      data: { text },
      headers: csrf(baseURL),
    });
    expect(r.status()).toBe(201);
  };
  const over = () =>
    expect
      .poll(
        async () =>
          (
            (await (await page.request.get(`/api/conversations/${c.id}/active-run`)).json()) as {
              run: unknown;
            }
          ).run,
        { timeout: 20_000 },
      )
      .toBeNull();
  for (const text of said) {
    await say(text);
    await over();
  }
  const raw: string[] = [];
  page.on("request", (r) => void (r.url().endsWith("/raw") && raw.push(new URL(r.url()).pathname)));
  await page.goto(`/c/${c.id}`);
  await expect(page.getByTestId("assistant")).toHaveCount(said.length);
  return { ...c, say, over, raw };
}

test("새 대화의 첫 말로 부탁한 그림이 한 번 재생되고, 열려 있으면 다음 그림은 눌러서 하나만 재생한다", async ({
  page,
}) => {
  await useAccount(page, MOM);
  await page.goto("/");
  await send(page, made("첫 그림"));
  await done(page, 1);
  await expect(page).toHaveURL(/\/c\//);
  await expect(frames(page)).toHaveAttribute("sandbox", "allow-scripts");
  const { n, press, says } = bar(page);
  await expect(press).toHaveText("멈춤");
  await expect(says).toHaveText("3 / 3초", { timeout: 10_000 });
  await expect(n).toHaveText("3.0");
  await expect(press).toHaveText("재생");
  await expect(reply(page).getByTestId("artifact-card")).toContainText("움직이는 그림 · 3초 · v1 만듦");

  await send(page, made("다음 그림"));
  await done(page, 2);
  await expect(rests(page)).toHaveCount(1);
  await expect(frames(page)).toHaveAttribute("title", "첫 그림");
  await expect(n).toHaveText("3.0");
  await rests(page).click();
  await expect(frames(page)).toHaveCount(1);
  await expect(frames(page)).toHaveAttribute("title", "다음 그림");
  await expect(rests(page)).toHaveCount(1);
  // Put down: nothing is up, so the next one plays by itself again.
  await page.getByRole("button", { name: "닫기" }).click();
  await expect(rests(page)).toHaveCount(2);
  await send(page, made("끝 그림"));
  await done(page, 3);
  await expect(frames(page)).toHaveAttribute("title", "끝 그림");
});

test("만드는 중이 같은 크기로 보인다; 답이 도는 중에 떠났다가 돌아오면 눌러서 재생한다", async ({
  page,
  baseURL,
}) => {
  const c = await open(page, baseURL!);
  await send(page, made("느린 그림", true));
  const making = page.getByTestId("motion-making");
  await expect(making).toHaveText("움직이는 그림을 만드는 중…");
  const before = await making.boundingBox();
  await expect(rests(page)).toHaveCount(1, { timeout: 10_000 });
  await expect(making).toHaveCount(0);
  const after = await page.locator(".motion-stage").boundingBox();
  expect([after!.width, after!.height]).toEqual([before!.width, before!.height]);
  // Away by the app's own links, and back well before the answer is over.
  await page.evaluate(() => window.history.pushState(null, "", "/settings"));
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent("popstate")));
  await expect(page.getByTestId("thread")).toHaveCount(0);
  await page.goBack();
  await done(page, 1);
  await expect(rests(page)).toHaveCount(1);
  await page.waitForTimeout(500);
  await expect(frames(page)).toHaveCount(0);
  expect(c.raw).toEqual([]);
});

test("떠난 동안 끝난 답, 다른 탭이 부탁한 답, 새로 고침: 누르기 전에는 불러오지 않는다", async ({
  page,
  baseURL,
}) => {
  const endless = `/artifact html 끝나지 않음\n${picture("끝없이", "for (;;);")}`;
  const c = await open(page, baseURL!, endless);
  await c.say(made("다른 탭"));
  await done(page, 2);
  await expect(rests(page)).toHaveCount(2);
  await page.reload();
  await done(page, 2);
  await expect(rests(page)).toHaveCount(2);
  await send(page, "그대로 쓸 수 있나요");
  await done(page, 3);
  expect(c.raw).toEqual([]);
});

test("보류된 말을 두고 떠났다가 돌아와서 보내진 답은 눌러서 재생한다", async ({ page, baseURL }) => {
  const c = await open(page, baseURL!);
  let hold = true;
  const held: (() => void)[] = [];
  await page.route(`**/api/conversations/${c.id}`, async (route) => {
    if (hold) await new Promise<void>((r) => held.push(r));
    await route.continue().catch(() => {});
  });
  await page.reload();
  const box = page.getByLabel("메시지 입력");
  await box.fill(made("보류"));
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await page.evaluate(() => window.history.pushState(null, "", "/settings"));
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent("popstate")));
  await expect(page.getByTestId("thread")).toHaveCount(0);
  await page.goBack();
  await expect(page.getByTestId("thread")).toBeVisible();
  hold = false;
  for (const go of held) go();
  await done(page, 1);
  await expect(rests(page)).toHaveCount(1);
  await page.waitForTimeout(500);
  expect(c.raw).toEqual([]);
});

test("열어 둔 그림을 고치면 옛 카드는 링크가 되고 새 버전은 눌러서, 닫혀 있었으면 한 번 저절로 재생한다", async ({
  page,
  baseURL,
}) => {
  const c = await open(page, baseURL!, made("고칠 그림"));
  const list = await page.request.get(`/api/conversations/${c.id}/artifacts`);
  const id = ((await list.json()) as { items: { id: string }[] }).items[0]!.id;
  await rests(page).click();
  await expect(frames(page)).toHaveAttribute("src", `/a/${id}/v/1/raw`);
  await send(page, `/artifact-update ${id} content\n${picture("고친 그림")}`);
  await done(page, 2);
  await expect(page.getByTestId("motion-card")).toHaveCount(1);
  await expect(reply(page).getByTestId("motion-card")).toContainText("v2 새 버전");
  await expect(rests(page)).toHaveCount(1);
  await page.waitForTimeout(500);
  await expect(frames(page)).toHaveCount(0);

  await send(page, `/artifact-update ${id} content\n${picture("또 고친 그림")}`);
  await done(page, 3);
  await expect(frames(page)).toHaveAttribute("src", `/a/${id}/v/3/raw`);
  await expect(page.getByTestId("artifact-card")).toHaveCount(3);
  await expect(page.getByTestId("motion-card")).toHaveCount(1);
});

test("움직임을 줄이는 설정: 저절로 재생하지 않고, 누르면 마지막 화면에서 쉰다", async ({ page, baseURL }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, baseURL!);
  await send(page, made("차분하게"));
  await done(page, 1);
  await rests(page).click();
  const { n, press } = bar(page);
  await expect(n).toHaveText("3.0");
  await expect(press).toHaveText("재생");
  await page.waitForTimeout(400);
  await expect(n).toHaveText("3.0");
  await press.click();
  await expect(press).toHaveText("멈춤");
});

test("아티팩트 화면의 막대: 멈춤, 위치, 마지막 화면, 재생할 수 없는 그림", async ({ page, baseURL }) => {
  const c = await open(
    page,
    baseURL!,
    `/artifact html 막대\n${picture("막대", undefined, 10)}`,
    `/artifact html 안 됨\n${picture("안 됨", "nothing.here();")}`,
  );
  await page.getByTestId("artifact-card").first().click();
  await expect(page.getByTestId("artifact-kind")).toHaveText("움직이는 그림");
  await expect(page.getByTestId("artifact-title")).toContainText("🎬 막대");
  const { n, press, at, says } = bar(page, "artifact-frame");
  await expect(press).toHaveText("멈춤");
  await press.click();
  await expect(press).toHaveText("재생");
  const still = await n.textContent();
  await page.waitForTimeout(300);
  await expect(n).toHaveText(still!);
  await at.fill("4");
  await expect(n).toHaveText("4.0");
  await expect(says).toHaveText("4 / 10초");
  await at.fill("9.5");
  await press.click();
  await expect(n).toHaveText("10.0");
  await expect(press).toHaveText("재생");
  await backToChat(page);
  await expect(page).toHaveURL(new RegExp(`/c/${c.id}$`));
  await page.getByTestId("artifact-card").last().click();
  const bad = bar(page, "artifact-frame");
  await expect(bad.says).toHaveText("재생할 수 없어요");
  await expect(bad.press).toBeDisabled();
});

test("공유받은 대화에서는 링크 카드이고, 아티팩트 화면에서 재생한다", async ({ page, baseURL, browser }) => {
  const c = await open(page, baseURL!, made("나눈 그림"));
  const who = await newMember(browser, baseURL!, "motion");
  const shared = await page.request.post(`/api/conversations/${c.id}/shares`, {
    data: { target: { audience: "users", userIds: [who.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(shared.ok(), await shared.text()).toBe(true);
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const theirs = await ctx.newPage();
  await signIn(theirs, baseURL!, who);
  await theirs.goto(`/shared/${((await shared.json()) as { id: string }).id}`);
  const card = theirs.getByTestId("artifact-card");
  await expect(card).toContainText("움직이는 그림 · 3초");
  await expect(theirs.getByTestId("motion-card")).toHaveCount(0);
  await card.click();
  await expect(bar(theirs, "artifact-frame").says).toHaveText("3 / 3초", { timeout: 10_000 });
  await ctx.close();
});
