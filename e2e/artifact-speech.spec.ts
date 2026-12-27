import crypto from "node:crypto";
import { expect, test, type Page, type Route } from "@playwright/test";
import { SON, csrf, newConversation, sendMessage, useAccount } from "./helpers.js";

/**
 * "다른 형식으로 ▾" on the artifact page (#478): "음성" and "발표 자료" only fill in the conversation's composer — the user
 * writes on and sends it. Whether speech can be made (`speech` of the owner's detail) is put into the detail's answer here: the
 * server's setting is one for all tests (its own side: apps/server/test/artifact-speech.test.ts). Nothing is generated.
 */

// Route hooks see every request only without the service worker in between.
test.use({ serviceWorkers: "block" });

const box = (page: Page) => page.getByLabel("메시지 입력");
const menu = (page: Page) => page.getByTestId("artifact-convert");
const button = (page: Page) => page.getByTestId("artifact-speech");
const slides = (page: Page) => page.getByTestId("artifact-slides");
const note = (page: Page) => page.getByTestId("speech-note");
const queued = (page: Page) => page.getByTestId("queued-send");
const users = (page: Page) => page.getByTestId("user-message");
const reply = (page: Page) => page.getByTestId("assistant").last();
const tag = () => crypto.randomBytes(4).toString("hex");
const request = (id: string, v: number) =>
  `아티팩트 /a/${id}?v=${v} (버전 ${v})을 음성으로 만들어 줘. 풀어서 5분 안팎으로.\n추가 지시: `;
const slidesRequest = (id: string, v: number) =>
  `아티팩트 /a/${id}?v=${v} (버전 ${v})을 화면에서 넘겨 보는 HTML 발표 자료로 만들어 줘. 10장 안팎으로.\n추가 지시: `;
/** The menu, opened if it is not: `item` is in it. */
const offered = async (page: Page, item = button) => {
  await expect(menu(page)).toBeVisible();
  if ((await menu(page).getAttribute("aria-expanded")) === "false") await menu(page).click();
  await expect(item(page)).toBeVisible();
};
/** The menu is there with slides alone in it: no speech. */
const onlySlides = async (page: Page) => {
  await offered(page, slides);
  await expect(page.getByRole("menuitem")).toHaveText(["발표 자료"]);
  await expect(button(page)).toHaveCount(0);
};
/** Away and back: a resume round of the artifact page (rounds.ts). */
const comeBack = (page: Page) =>
  page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });

/**
 * An artifact with `versions` versions made in a conversation, then its page opened afresh. `speech` is what the
 * detail says; `hold()` keeps its next answers until `release()`; `sends` counts the messages posted since.
 */
async function open(page: Page, baseURL: string, versions = 1, kind = "markdown") {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL, `음성 ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await sendMessage(page, `/artifact ${kind} 보고서 ${tag()}\n# 첫 버전`);
  await expect(page).toHaveURL(/\/a\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/").pop()!;
  const post = async (text: string) => {
    const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
      data: { text },
      headers: csrf(baseURL),
    });
    expect(r.status(), await r.text()).toBe(201);
    return ((await r.json()) as { run: { id: string } }).run;
  };
  const idle = () =>
    expect
      .poll(async () => (await page.request.get(`/api/conversations/${c.id}/active-run`)).json())
      .toEqual({ run: null });
  await idle();
  for (let v = 2; v <= versions; v++) {
    await post(`/artifact-update ${id} content\n# 버전 ${v}`);
    await idle();
  }
  const s = { on: true, holding: false, frozen: false };
  const held: Route[] = [];
  let last: unknown;
  const answer = async (route: Route) => {
    if (s.frozen) return route.fulfill({ json: last });
    const res = await route.fetch();
    const detail = (await res.json()) as Record<string, unknown>;
    last = s.on ? { ...detail, speech: true } : detail;
    await route.fulfill({ response: res, json: last });
  };
  await page.route(`**/api/artifacts/${id}`, (route) => {
    if (s.holding) held.push(route);
    else return answer(route);
  });
  const sends: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${c.id}/messages`)
      sends.push(String((r.postDataJSON() as { text?: string }).text));
  });
  await page.goto(`/a/${id}`);
  await offered(page);
  return {
    c,
    id,
    s,
    held,
    sends,
    post,
    idle,
    release: async () => {
      s.holding = false;
      for (const r of held.splice(0)) await answer(r);
    },
  };
}
const caretAtEnd = (page: Page) =>
  box(page).evaluate((el: HTMLTextAreaElement) => [
    document.activeElement === el,
    el.selectionStart === el.value.length,
    el.selectionEnd === el.value.length,
  ]);

test("shown only from a detail read again for the version on screen: switched off meanwhile, it goes at once (T1)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!, 2);
  // Switched off, then back to the tab at the same version: nothing until the answer, and nothing after it.
  h.s.on = false;
  h.s.holding = true;
  await comeBack(page);
  await expect(menu(page)).toHaveCount(0);
  await expect(button(page)).toHaveCount(0);
  await expect.poll(() => h.held.length).toBeGreaterThan(0);
  await h.release();
  await expect(page.getByTestId("artifact-title")).toContainText("보고서");
  await onlySlides(page);
  // Switched on again: back with the next return.
  h.s.on = true;
  await comeBack(page);
  await offered(page);
  // v2 → v1 → v2: each version waits for a read of its own.
  h.s.on = false;
  for (const v of ["1", "2"]) {
    h.s.holding = true;
    await page.getByTestId("artifact-version").selectOption(v);
    await expect(menu(page)).toHaveCount(0);
    await expect(button(page)).toHaveCount(0);
    await expect.poll(() => h.held.length).toBeGreaterThan(0);
    await h.release();
    await expect(page.getByTestId("artifact-text")).toBeVisible();
    await onlySlides(page);
  }
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a held Enter only fills the composer in; a new Enter sends it once with what was added; reload and back bring nothing again (T2, T3, T8)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  await button(page).focus();
  // Until this answer an Enter sends nothing (its own test below).
  const runRead = page.waitForResponse(`**/api/conversations/${h.c.id}/active-run`);
  await page.keyboard.down("Enter");
  await expect(box(page)).toBeFocused();
  await (await runRead).finished();
  // Still held: the browser goes on repeating it, now into the composer.
  for (let i = 0; i < 5; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(page).toHaveURL(new RegExp(`/c/${h.c.id}$`));
  await expect(box(page)).toHaveValue(request(h.id, 1));
  expect(await caretAtEnd(page)).toEqual([true, true, true]);
  await expect(note(page)).toContainText("외부 음성 서비스로 보내지고 비용이 들어요");
  await expect(queued(page)).toHaveCount(0);
  // Written on at the caret: the notice stays while the text is edited.
  await page.keyboard.type("차분하게");
  await expect(box(page)).toHaveValue(`${request(h.id, 1)}차분하게`);
  await expect(note(page)).toBeVisible();
  expect(h.sends).toEqual([]);

  await page.keyboard.press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect(note(page)).toHaveCount(0);
  await expect(users(page)).toHaveCount(2);
  await h.idle();
  expect(h.sends).toEqual([`${request(h.id, 1)}차분하게`]);

  await page.reload();
  await expect(users(page)).toHaveCount(2);
  await expect(box(page)).toHaveValue("");
  await expect(note(page)).toHaveCount(0);
  await page.goBack();
  await offered(page);
  await page.goForward();
  await expect(users(page)).toHaveCount(2);
  await expect(box(page)).toHaveValue("");
  await expect(note(page)).toHaveCount(0);
  expect(h.sends).toHaveLength(1);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a held Enter while the owner is not known yet holds nothing; Space, a click and a double click send nothing (T2)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  let hold = true;
  const waiting: Route[] = [];
  await page.route(`**/api/conversations/${h.c.id}`, (route) => {
    if (hold && route.request().method() === "GET") waiting.push(route);
    else return route.fallback();
  });
  await button(page).focus();
  await page.keyboard.down("Enter");
  await expect(box(page)).toBeFocused();
  for (let i = 0; i < 5; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect.poll(() => waiting.length).toBeGreaterThan(0);
  await expect(box(page)).toHaveValue(request(h.id, 1));
  await expect(queued(page)).toHaveCount(0);
  hold = false;
  for (const r of waiting.splice(0)) await r.continue();
  await expect(page.locator(".topbar .title")).toHaveText(h.c.title);
  await expect(box(page)).toHaveValue(request(h.id, 1));

  for (const press of [
    () => button(page).click(),
    () => button(page).dblclick(),
    () => button(page).press("Space"),
  ]) {
    await page.goto(`/a/${h.id}`);
    await offered(page);
    const entries = await page.evaluate(() => history.length);
    await press();
    await expect(box(page)).toHaveValue(request(h.id, 1));
    expect(await caretAtEnd(page)).toEqual([true, true, true]);
    expect(await page.evaluate(() => history.length)).toBe(entries + 1);
  }
  // Everything cleared: the notice goes, and does not come back with other words.
  await box(page).fill("");
  await expect(note(page)).toHaveCount(0);
  await box(page).fill("다른 이야기");
  await expect(note(page)).toHaveCount(0);
  await expect(users(page)).toHaveCount(1);
  expect(h.sends).toEqual([]);
  // The conversation simply opened: nothing filled in, no notice.
  await page.goto(`/c/${h.c.id}`);
  await expect(users(page)).toHaveCount(1);
  await expect(box(page)).toHaveValue("");
  await expect(note(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("while a reply is written an Enter sends and queues nothing; while it is being finished a held one neither (T2, T3)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  const name = `speech-${tag()}`;
  const run = await h.post(`/gate ${name}`);
  await button(page).click();
  await expect(page.getByRole("button", { name: "■ 중지" })).toBeVisible();
  await expect(box(page)).toHaveValue(request(h.id, 1));
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("busy-hint")).toHaveText("답변이 끝난 뒤에 보낼 수 있어요.");
  await expect(queued(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue(request(h.id, 1));
  // The reply is done; the read that confirms the run's end is held: the finishing window (#141).
  const confirms: Route[] = [];
  let hold = true;
  await page.route(`**/api/conversations/${h.c.id}/active-run`, (route) => {
    if (hold) confirms.push(route);
    else return route.fallback();
  });
  const other = await newConversation(page.request, baseURL!, `놓기 ${name}`);
  await page.request.post(`/api/conversations/${other.id}/messages`, {
    data: { text: `/release ${name}` },
    headers: csrf(baseURL!),
  });
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect.poll(() => confirms.length).toBeGreaterThan(0);
  expect(run.id).toBeTruthy();
  await box(page).evaluate((el) => {
    for (let i = 0; i < 3; i++)
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true }),
      );
  });
  await expect(queued(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue(request(h.id, 1));
  hold = false;
  for (const r of confirms.splice(0)) await r.continue();
  await expect(page.getByRole("button", { name: "보내기" })).toBeEnabled();
  await page.waitForTimeout(300);
  await expect(box(page)).toHaveValue(request(h.id, 1));
  await expect(note(page)).toBeVisible();
  expect(h.sends).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("the version on screen when it is pressed: an older one, or the newest shown while a newer one is made; the conversation read again never fills it in twice (T3, T4)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!, 2);
  await page.getByTestId("artifact-version").selectOption("1");
  await expect(page.getByTestId("artifact-text")).toHaveAttribute("data-version", "1");
  await offered(page);
  await button(page).click();
  await expect(box(page)).toHaveValue(request(h.id, 1));

  await page.goto(`/a/${h.id}`);
  await expect(page.getByTestId("artifact-version")).toHaveValue("2");
  h.s.frozen = true;
  await h.post(`/artifact-update ${h.id} content\n# 버전 3`);
  await h.idle();
  await offered(page);
  await button(page).click();
  await expect(box(page)).toHaveValue(request(h.id, 2));

  // Closed (403), then open again: the composer that took it is gone, and the new one starts empty.
  let fail = true;
  await page.route(`**/api/conversations/${h.c.id}`, (route) =>
    fail && route.request().method() === "GET"
      ? route.fulfill({ status: 403, json: { error: "forbidden" } })
      : route.fallback(),
  );
  const refocus = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(5_500);
  await refocus();
  await expect(page.getByText("대화를 열 수 없어요")).toBeVisible();
  fail = false;
  await refocus();
  await expect(page.getByTestId("chat-split")).toBeVisible();
  await expect(box(page)).toHaveValue("");
  await expect(note(page)).toHaveCount(0);
  expect(h.sends).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/** The conversation opened (its run state read: none), then the artifact's card — all in the app, nothing reloaded. */
const viaChat = async (page: Page, h: { c: { id: string }; id: string }) => {
  await page.goto(`/c/${h.c.id}`);
  await expect(users(page)).toHaveCount(1);
  await expect(page.getByRole("button", { name: "보내기" })).toBeVisible();
  await page.locator(`a[href^="/a/${h.id}"]`).first().click();
  await offered(page);
};

test("back in a conversation where a reply was started elsewhere meanwhile: a new Enter sends nothing, says to wait, and keeps the text and the notice (C3, C7)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  const name = `speech-${tag()}`;
  await viaChat(page, h);
  await h.post(`/gate ${name}`);
  await button(page).click();
  await expect(box(page)).toHaveValue(request(h.id, 1));
  await page.keyboard.type("짧게");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("busy-hint")).toHaveText("답변이 끝난 뒤에 보낼 수 있어요.");
  await expect(box(page)).toHaveValue(`${request(h.id, 1)}짧게`);
  await expect(note(page)).toBeVisible();
  // The reply shows as running; the hint stays with it.
  await expect(page.getByRole("button", { name: "■ 중지" })).toBeVisible();
  await expect(page.getByTestId("busy-hint")).toBeVisible();
  await expect(queued(page)).toHaveCount(0);
  expect(h.sends).toEqual([]);

  const other = await newConversation(page.request, baseURL!, `놓기 ${name}`);
  await page.request.post(`/api/conversations/${other.id}/messages`, {
    data: { text: `/release ${name}` },
    headers: csrf(baseURL!),
  });
  await expect(page.getByRole("button", { name: "보내기" })).toBeEnabled();
  await expect(box(page)).toHaveValue(`${request(h.id, 1)}짧게`);
  await expect(note(page)).toBeVisible();
  expect(h.sends).toEqual([]);
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect(users(page)).toHaveCount(3);
  expect(h.sends).toEqual([`${request(h.id, 1)}짧게`]);
  await h.idle();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("until the run state is read again an Enter sends nothing; a read that failed is asked again by the next Enter (C3, C7)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  await viaChat(page, h);
  const reads: Route[] = [];
  let mode: "hold" | "fail" | "pass" = "hold";
  let failed = 0;
  await page.route(`**/api/conversations/${h.c.id}/active-run`, (route) => {
    if (mode === "hold") reads.push(route);
    else if (mode === "fail") {
      failed++;
      return route.fulfill({ status: 503, json: { error: "unavailable" } });
    } else return route.fallback();
  });
  const hint = page.getByTestId("busy-hint");
  const kept = async () => {
    await expect(box(page)).toHaveValue(request(h.id, 1));
    await expect(note(page)).toBeVisible();
    expect(h.sends).toEqual([]);
  };
  await button(page).click();
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  await box(page).press("Enter");
  await expect(hint).toBeVisible();
  await kept();
  // Offline: said as ever.
  await page.context().setOffline(true);
  await box(page).press("Enter");
  await expect(page.getByTestId("composer").getByRole("alert")).toContainText("오프라인");
  await kept();
  await page.context().setOffline(false);
  // The read fails, and its one retry: still not known.
  mode = "fail";
  for (const r of reads.splice(0)) await r.fulfill({ status: 503, json: { error: "unavailable" } });
  await expect.poll(() => failed).toBe(1);
  await page.waitForTimeout(500);
  await box(page).press("Enter");
  await expect(hint).toBeVisible();
  await expect.poll(() => failed).toBe(3);
  await page.waitForTimeout(500);
  await expect(hint).toBeVisible();
  await kept();
  // Asked again by the next Enter: none is running, so the hint goes — that Enter itself is never sent later.
  mode = "pass";
  await box(page).press("Enter");
  await expect(hint).toHaveCount(0);
  await page.waitForTimeout(300);
  await kept();
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect(users(page)).toHaveCount(2);
  expect(h.sends).toEqual([request(h.id, 1).trim()]);
  await h.idle();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/** The `active-run` reads of a conversation, kept unanswered while `on`; `failed` counts those the app gave up on. */
const holdRunReads = async (page: Page, conversationId: string) => {
  const path = `/api/conversations/${conversationId}/active-run`;
  const h = { on: true, reads: [] as Route[], failed: 0 };
  page.on("requestfailed", (r) => {
    if (new URL(r.url()).pathname === path) h.failed++;
  });
  await page.route(`**${path}`, (route) => {
    if (h.on) h.reads.push(route);
    else return route.fallback();
  });
  return h;
};

test("a read of the run state that is never answered is given up after its limit: the next Enter reads again, and one after it sends (C3, C7)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  await viaChat(page, h);
  const run = await holdRunReads(page, h.c.id);
  const hint = page.getByTestId("busy-hint");
  await page.clock.install();
  await button(page).click();
  await expect.poll(() => run.reads.length).toBe(1);
  await box(page).press("Enter");
  await expect(hint).toBeVisible();
  // The limit (10 s), then the one retry every read has, never answered either.
  await page.clock.fastForward(10_000);
  await expect.poll(() => run.failed).toBe(1);
  await expect.poll(() => run.reads.length).toBe(2);
  await page.clock.fastForward(10_000);
  await expect.poll(() => run.failed).toBe(2);
  await page.waitForTimeout(500);
  await expect(hint).toBeVisible();
  await expect(box(page)).toHaveValue(request(h.id, 1));
  await expect(note(page)).toBeVisible();
  expect(h.sends).toEqual([]);

  run.on = false;
  await box(page).press("Enter");
  await expect(hint).toHaveCount(0);
  await expect(box(page)).toHaveValue(request(h.id, 1));
  expect(h.sends).toEqual([]);
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect(users(page)).toHaveCount(2);
  expect(h.sends).toEqual([request(h.id, 1).trim()]);
  await h.idle();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a conversation simply opened waits for its run state as long as it takes: the slow read is never cut short", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  const name = `speech-${tag()}`;
  await h.post(`/gate ${name}`);
  const run = await holdRunReads(page, h.c.id);
  await page.clock.install();
  await page.goto(`/c/${h.c.id}`);
  await expect(users(page)).toHaveCount(2);
  await expect.poll(() => run.reads.length).toBe(1);
  await page.clock.fastForward(60_000);
  await page.waitForTimeout(1_500);
  expect([run.reads.length, run.failed]).toEqual([1, 0]);
  // That very read is the one taken: the reply in progress is followed.
  run.on = false;
  await run.reads[0]!.continue();
  await expect(page.getByRole("button", { name: "■ 중지" })).toBeVisible();
  const other = await newConversation(page.request, baseURL!, `놓기 ${name}`);
  await page.request.post(`/api/conversations/${other.id}/messages`, {
    data: { text: `/release ${name}` },
    headers: csrf(baseURL!),
  });
  await h.idle();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("the menu by its keys: a held Enter opens it and picks nothing; Escape closes it alone; it stays on a phone's screen (C2)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!, 1, "html");
  const here = new RegExp(`/a/${h.id}$`);
  await page.keyboard.press("Escape");
  await expect(button(page)).toHaveCount(0);
  await expect(menu(page)).toBeFocused();
  await expect(menu(page)).toHaveAttribute("aria-expanded", "false");

  await page.keyboard.down("Enter");
  await expect(button(page)).toBeFocused();
  for (let i = 0; i < 5; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(page).toHaveURL(here);
  await expect(page.getByRole("menuitem")).toHaveText(["음성", "발표 자료"]);
  for (const [key, item] of [
    ["ArrowDown", slides],
    ["ArrowDown", button],
    ["ArrowUp", slides],
    ["Home", button],
    ["End", slides],
  ] as const) {
    await page.keyboard.press(key);
    await expect(item(page)).toBeFocused();
  }
  // On to what comes after it; a press elsewhere; a press inside the document's own frame.
  await page.keyboard.press("Tab");
  await expect(slides(page)).toHaveCount(0);
  await offered(page);
  await page.getByTestId("artifact-title").click();
  await expect(slides(page)).toHaveCount(0);
  await offered(page);
  await page.getByTestId("artifact-frame").click({ position: { x: 20, y: 200 } });
  await expect(slides(page)).toHaveCount(0);
  await expect(page).toHaveURL(here);
  // From the frame to the page is a return to it: the menu is there again once the detail is read again.
  const read = page.waitForResponse(`**/api/artifacts/${h.id}`);
  await page.getByTestId("artifact-title").click();
  await read;

  for (const width of [page.viewportSize()!.width, 412, 390, 375, 360, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await offered(page);
    const at = (await page.getByRole("menu").boundingBox())!;
    expect(at.x, `${width} px`).toBeGreaterThanOrEqual(0);
    expect(at.x + at.width, `${width} px`).toBeLessThanOrEqual(width);
  }
  // Closed, Escape is the page's again: back to the conversation, nothing filled in.
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(here);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(new RegExp(`/c/${h.c.id}$`));
  await expect(box(page)).toHaveValue("");
  expect(h.sends).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("slides, speech being off: a held Enter only fills the composer in, with no notice; a reload empties it; a new Enter sends once (C1, C2)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!, 2);
  h.s.on = false;
  await page.goto(`/a/${h.id}?v=1`);
  await onlySlides(page);
  const pick = async () => {
    await expect(slides(page)).toBeFocused();
    const runRead = page.waitForResponse(`**/api/conversations/${h.c.id}/active-run`);
    await page.keyboard.down("Enter");
    await expect(box(page)).toBeFocused();
    await (await runRead).finished();
    for (let i = 0; i < 5; i++) await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(page).toHaveURL(new RegExp(`/c/${h.c.id}$`));
    await expect(box(page)).toHaveValue(slidesRequest(h.id, 1));
    expect(await caretAtEnd(page)).toEqual([true, true, true]);
    await expect(note(page)).toHaveCount(0);
    await expect(queued(page)).toHaveCount(0);
    expect(h.sends).toEqual([]);
  };
  await pick();
  await page.reload();
  await expect(users(page)).toHaveCount(2);
  await expect(box(page)).toHaveValue("");

  await page.goto(`/a/${h.id}?v=1`);
  await onlySlides(page);
  await pick();
  await page.keyboard.type("5장으로");
  await page.keyboard.press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect(users(page)).toHaveCount(3);
  await h.idle();
  expect(h.sends).toEqual([`${slidesRequest(h.id, 1)}5장으로`]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("slides: an Enter sends nothing until the run state is read, when that read failed, and while a reply is written (C2)", async ({
  page,
  baseURL,
}) => {
  const h = await open(page, baseURL!);
  await viaChat(page, h);
  const name = `slides-${tag()}`;
  await h.post(`/gate ${name}`);
  const reads: Route[] = [];
  let mode: "hold" | "fail" | "pass" = "hold";
  let failed = 0;
  const unavailable = { status: 503, json: { error: "unavailable" } };
  await page.route(`**/api/conversations/${h.c.id}/active-run`, (route) => {
    if (mode === "pass") return route.fallback();
    if (mode === "hold") return void reads.push(route);
    failed++;
    return route.fulfill(unavailable);
  });
  await slides(page).click();
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  const refused = async () => {
    await box(page).press("Enter");
    await expect(page.getByTestId("busy-hint")).toHaveText("답변이 끝난 뒤에 보낼 수 있어요.");
    await expect(box(page)).toHaveValue(slidesRequest(h.id, 1));
    await expect(queued(page)).toHaveCount(0);
    await expect(note(page)).toHaveCount(0);
    expect(h.sends).toEqual([]);
  };
  await refused();
  // That read fails, and its one retry.
  mode = "fail";
  for (const r of reads.splice(0)) await r.fulfill(unavailable);
  await expect.poll(() => failed).toBe(1);
  await page.waitForTimeout(500);
  await refused();
  // Read again: a reply is being written.
  mode = "pass";
  await box(page).press("Enter");
  await expect(page.getByRole("button", { name: "■ 중지" })).toBeVisible();
  await refused();
  const other = await newConversation(page.request, baseURL!, `놓기 ${name}`);
  await page.request.post(`/api/conversations/${other.id}/messages`, {
    data: { text: `/release ${name}` },
    headers: csrf(baseURL!),
  });
  await expect(page.getByRole("button", { name: "보내기" })).toBeEnabled();
  await page.waitForTimeout(300);
  await expect(box(page)).toHaveValue(slidesRequest(h.id, 1));
  expect(h.sends).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("slides picked while words said before are still being written: they never come into the request; said after it, they follow it (#477)", async ({
  page,
  baseURL,
}) => {
  // A tone into a stream only: no real microphone, nothing to the speakers.
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const tone = ctx.createOscillator();
      const out = ctx.createMediaStreamDestination();
      tone.connect(out);
      tone.start();
      return out.stream;
    };
  });
  const h = await open(page, baseURL!);
  await page.goto(`/c/${h.c.id}`);
  const written: Route[] = [];
  await page.route("**/api/dictation", (route) => {
    if (route.request().method() === "POST") written.push(route);
    else return route.fallback();
  });
  const say = async (n: number) => {
    await page.getByRole("button", { name: "음성으로 입력", exact: true }).click();
    await expect(page.getByTestId("voice")).toContainText("듣는 중");
    await page.waitForTimeout(600);
    await page.getByRole("button", { name: "끝내기", exact: true }).click();
    await expect.poll(() => written.length).toBe(n);
  };
  await say(1);
  await page.locator(`a[href^="/a/${h.id}"]`).first().click();
  await offered(page, slides);
  await slides(page).click();
  await expect(box(page)).toHaveValue(slidesRequest(h.id, 1));
  await written[0]!.fulfill({ json: { text: "앞에서 한 말" } }).catch(() => undefined); // given up on meanwhile
  await say(2);
  await expect(box(page)).toHaveValue(slidesRequest(h.id, 1));
  await written[1]!.fulfill({ json: { text: "다섯 장으로" } });
  await expect(box(page)).toHaveValue(`${slidesRequest(h.id, 1)}다섯 장으로`);
  expect(h.sends).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
