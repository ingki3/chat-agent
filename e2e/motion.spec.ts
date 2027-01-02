import crypto from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import {
  MOM,
  csrf,
  newConversation,
  newMember,
  ownAccount,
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

/** To another screen of the app, without loading anything again; the way back. */
async function away(page: Page) {
  await page.evaluate(() => {
    window.history.pushState(null, "", "/settings");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.getByTestId("thread")).toHaveCount(0);
  return () => page.goBack();
}

/** A conversation of one's own on screen, and the pages of pictures the browser asked for. */
async function open(page: Page, baseURL: string, ...said: string[]) {
  if (!(await page.context().cookies()).length) await useAccount(page, MOM);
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
  await (
    await away(page)
  )();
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
  const c = await open(page, baseURL!, `/artifact html 끝나지 않음\n${picture("끝없이", "for (;;);")}`);
  await send(page, made("떠난 동안", true));
  const back = await away(page);
  await c.over();
  await back();
  await done(page, 2);
  await expect(rests(page)).toHaveCount(2);
  // This tab stays here and sends nothing.
  await c.say(made("다른 탭"));
  await c.over();
  // Opened again: the answers it is read with have nothing of the pages drawn in them either (what was asked for has).
  const read: Promise<{ items: { role: string }[] }>[] = [];
  page.on("response", (r) => void (r.url().includes(`/${c.id}/messages`) && read.push(r.json())));
  await page.reload();
  await done(page, 3);
  const answers = (await Promise.all(read)).flatMap((r) => r.items.filter((m) => m.role === "assistant"));
  expect(JSON.stringify(answers).match(/"name":"[^"]*artifact_create"/g)?.length).toBeGreaterThanOrEqual(3);
  for (const drawn of ["t.toFixed(1)", "for (;;)"]) expect(JSON.stringify(answers)).not.toContain(drawn);
  await expect(rests(page)).toHaveCount(3);
  await send(page, "그대로 쓸 수 있나요");
  await done(page, 4);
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
  await (
    await away(page)
  )();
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
  await open(
    page,
    baseURL!,
    `/artifact html 막대\n${picture("막대", undefined, 10)}`,
    `/artifact html 안 됨\n${picture("안 됨", "nothing.here();")}`,
  );
  await expect(rests(page)).toHaveCount(2);
  const pages = await page
    .getByTestId("artifact-card")
    .evaluateAll((cards) => cards.map((a) => a.getAttribute("href")!));
  await page.goto(pages[0]!);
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
  await page.goto(pages[1]!);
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
  // The conversation's own address, its card there before whose it is: no more than a link then too.
  let go = () => {};
  const whose = new Promise<void>((r) => (go = r));
  await theirs.route(`**/api/conversations/${c.id}`, async (route) => {
    await whose;
    await route.continue().catch(() => {});
  });
  await theirs.goto(`/c/${c.id}`);
  await expect(card).toContainText("움직이는 그림 · 3초");
  await expect(theirs.getByTestId("motion-card")).toHaveCount(0);
  const told = theirs.waitForResponse(`**/api/conversations/${c.id}`);
  go();
  await told;
  await theirs.waitForTimeout(300);
  await expect(theirs.getByTestId("motion-card")).toHaveCount(0);
  await ctx.close();
});

test("내 대화로 복사한 그림을 고치면 하나만 재생한다", async ({ page, baseURL, browser }) => {
  const c = await open(page, baseURL!, made("복사할 그림"));
  const ids = async (at: Page, conversation: string) =>
    (
      (await (await at.request.get(`/api/conversations/${conversation}/artifacts`)).json()) as {
        items: { id: string }[];
      }
    ).items.map((a) => a.id);
  const who = await newMember(browser, baseURL!, "motion-copy");
  const shared = await page.request.post(`/api/artifacts/${(await ids(page, c.id))[0]!}/shares`, {
    data: { target: { audience: "users", userIds: [who.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(shared.ok(), await shared.text()).toBe(true);
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const theirs = await ctx.newPage();
  await signIn(theirs, baseURL!, who);
  const fork = await theirs.request.post(`/api/shares/${((await shared.json()) as { id: string }).id}/fork`, {
    headers: csrf(baseURL!),
  });
  const copy = ((await fork.json()) as { conversation: { id: string } }).conversation.id;
  await theirs.goto(`/c/${copy}`);
  await rests(theirs).click();
  await expect(frames(theirs)).toHaveCount(1);
  await theirs.getByRole("button", { name: "닫기" }).click();
  await send(theirs, `/artifact-update ${(await ids(theirs, copy))[0]!} content\n${picture("고친 사본")}`);
  await expect(frames(theirs)).toHaveAttribute("src", /\/v\/2\/raw$/, { timeout: 20_000 });
  await expect(frames(theirs)).toHaveCount(1);
  await expect(theirs.getByTestId("artifact-card")).toHaveCount(2);
  await expect(theirs.getByTestId("motion-card")).toHaveCount(1);
  await ctx.close();
});

test("MP4: 만드는 중, 까닭의 문구, 다른 화면으로 가도 내려받기, 로그아웃한 뒤에는 저장하지 않기", async ({
  page,
  baseURL,
}) => {
  /** What the server answers next, once `go` is called. */
  let answer: { status: number; contentType: string; body: string; headers?: Record<string, string> };
  let go = () => {};
  let asked = 0;
  await page.route("**/a/*/v/*/mp4", async (route) => {
    asked++;
    await new Promise<void>((r) => (go = r));
    await route.fulfill(answer).catch(() => {});
  });
  // Offered whether or not this machine has what makes one.
  await page.route(/\/api\/artifacts\/[^/?]+$/, async (route) => {
    const r = await route.fetch().catch(() => undefined);
    if (!r?.ok()) return route.continue().catch(() => {});
    await route.fulfill({ response: r, json: { ...((await r.json()) as object), mp4: true } });
  });
  // Signed out below: an account of its own.
  await ownAccount(page, baseURL!, "mp4");
  const c = await open(page, baseURL!, made("받을 그림"));
  const button = page.getByTestId("artifact-export-mp4");
  const error = page.getByTestId("artifact-mp4-error");
  const press = async (next: typeof answer) => {
    answer = next;
    const before = asked;
    await button.click();
    await expect(button).toHaveText("만드는 중…");
    await expect(button).toBeDisabled();
    await expect.poll(() => asked).toBe(before + 1);
  };
  const file = {
    status: 200,
    contentType: "video/mp4",
    body: "mp4",
    headers: { "content-disposition": "attachment; filename*=UTF-8''picture.mp4" },
  };
  await press({ status: 503, contentType: "application/json", body: '{"error":"export_busy"}' });
  go();
  await expect(error).toContainText("다른 그림의 MP4를 만들고 있어요");
  await press({ status: 504, contentType: "text/html", body: "<p>gateway</p>" });
  await expect(error).toHaveCount(0);
  go();
  await expect(error).toContainText("그림이 무거워 MP4로 만들지 못했어요");

  // Another screen of the app: saved all the same.
  await press(file);
  const first = page.waitForEvent("download");
  await page.getByTestId("artifact-card").click();
  await expect(page.getByTestId("artifact-page")).toBeVisible();
  go();
  expect((await first).suggestedFilename()).toBe("picture.mp4");
  await expect(page.getByText("앱 밖에서는 MP4로 보세요")).toBeVisible();
  await expect(button).toHaveText("MP4");

  // Signed out meanwhile: nothing is saved.
  let saved = 0;
  page.on("download", () => saved++);
  await press(file);
  await page.request.post("/api/auth/logout", { headers: csrf(baseURL!) });
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByLabel("비밀번호")).toBeVisible({ timeout: 10_000 });
  go();
  await page.waitForTimeout(500);
  expect(saved).toBe(0);
  expect(c.raw.length).toBeLessThanOrEqual(1);
});
