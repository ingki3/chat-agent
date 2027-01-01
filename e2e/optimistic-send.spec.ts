import crypto from "node:crypto";
import path from "node:path";
import { expect, test, type Browser, type Page, type Route } from "@playwright/test";
import {
  ADMIN,
  MOM,
  SON,
  csrf,
  newConversation,
  newMember,
  ownAccount,
  signIn,
  useAccount,
} from "./helpers.js";

/**
 * Optimistic send (#308): Enter empties the composer at once and the message shows as "보내는 중" until the server has
 * it. One Idempotency-Key per send: the message is written once and shown once — whichever comes first, the send's
 * answer or a list read (matched by its `sendTag`). Response order is controlled by route hooks; FakeRuntime's
 * `/gate <name>` holds a reply half-way until `/release <name>` (apps/server/src/runtime/fake.ts).
 */

// Route hooks see every request only without the service worker in between (as in e2e/runtime-switch.spec.ts).
test.use({ serviceWorkers: "block" });

const box = (page: Page) => page.getByLabel("메시지 입력");
const users = (page: Page) => page.getByTestId("user-message");
const pendingRows = (page: Page) => page.locator('[data-testid="user-message"][data-pending]');
const reply = (page: Page) => page.getByTestId("assistant").last();
const chips = (page: Page) => page.getByTestId("attachment");
const tag = () => crypto.randomBytes(4).toString("hex");
const isMessages = (url: string, id?: string) =>
  id
    ? new URL(url).pathname === `/api/conversations/${id}/messages`
    : /\/api\/conversations\/[^/]+\/messages$/.test(new URL(url).pathname);

function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

/**
 * The page's next reads of conversation `id` — its list and its run — answered in full. To be called before what starts
 * them. An answer tells the server as it was when it answered: one still on its way while a run starts may name that
 * run, and the page then follows it (다시 보내기 disabled) in a test that means it not to know (#325). Only a read that
 * succeeded counts: a failed one, or one cut off in its body, is asked again.
 */
async function readsOf(page: Page, id: string) {
  const read = (what: "messages" | "active-run") =>
    page.waitForEvent("requestfinished", {
      predicate: async (r) =>
        r.method() === "GET" &&
        new URL(r.url()).pathname === `/api/conversations/${id}/${what}` &&
        ((await r.response())?.ok() ?? false),
    });
  await Promise.all([read("messages"), read("active-run")]);
}

/**
 * A new conversation on screen, its first reads over (`readsOf`): what a test does next is never in their answers.
 * `signedIn`: as the account the page has already (`ownAccount`).
 */
async function openChat(page: Page, baseURL: string, title: string, signedIn = false) {
  if (!signedIn) await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL, `${title} ${tag()}`);
  const reads = readsOf(page, c.id);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  await reads;
  return c;
}

/**
 * The account's tray of sent messages nothing on screen takes care of (#308 RY6): it has `text` — opened, and the
 * message put into the (empty) composer on screen. `noResend`: it offers no 다시 보내기 (its conversation is gone).
 */
async function fromTray(page: Page, text: string, opts: { noResend?: boolean } = {}) {
  const tray = page.getByTestId("send-tray");
  await expect(tray).toBeVisible();
  const toggle = tray.getByRole("button", { name: /보내지 못한 글/ });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  const item = tray.getByTestId("tray-item").filter({ hasText: text });
  await expect(item).toBeVisible();
  if (opts.noResend) await expect(item.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
  await item.getByRole("button", { name: "입력창으로" }).click();
  await expect(box(page)).toHaveValue(text);
  // Still kept, folded ("입력창에 있음"), until this composer sends again.
  await expect(tray.getByTestId("tray-item").filter({ hasText: text.slice(0, 30) })).toHaveAttribute(
    "data-folded",
    "true",
  );
}

/**
 * #308 r11: a message possibly stored (unknown once) whose conversation is gone — in the tray with "대화가 지워졌어요",
 * never put into a composer nor sent again: 복사 and 버리기 only.
 */
async function copyOnlyInTray(page: Page, text: string) {
  const tray = page.getByTestId("send-tray");
  await expect(tray).toBeVisible();
  const toggle = tray.getByRole("button", { name: /보내지 못한 글/ });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  const item = tray.getByTestId("tray-item").filter({ hasText: text });
  await expect(item).toBeVisible();
  await expect(item.getByTestId("tray-status")).toHaveText("대화가 지워졌어요.");
  await expect(item.getByRole("button", { name: "입력창으로" })).toHaveCount(0);
  await expect(item.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
  await expect(item.getByRole("button", { name: "복사" })).toBeVisible();
  await expect(item.getByRole("button", { name: "버리기" })).toBeVisible();
  return item;
}

/** Lets FakeRuntime's `/gate <name>` reply go on (sent from a conversation of its own). */
async function releaseGate(page: Page, baseURL: string, name: string) {
  const c = await newConversation(page.request, baseURL, `release ${name}`);
  const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: `/release ${name}` },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
}

/** The thread's messages in screen order: `u` user, `a` assistant. */
const order = (page: Page) =>
  page
    .getByTestId("thread")
    .locator('[data-testid="user-message"], [data-testid="assistant"]')
    .evaluateAll((els) =>
      els.map((e) => (e.getAttribute("data-testid") === "assistant" ? "a" : "u")).join(""),
    );

/** A focus refetch (TanStack's `visibilitychange`): every stale query of the page — the list, the run — is read again. */
const refocus = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));

for (const lose of [false, true])
  test(`written, its answer held: the list and the reply come first, then the answer ${lose ? "is lost" : "comes"} — one user row throughout`, async ({
    page,
    baseURL,
  }) => {
    const c = await openChat(page, baseURL!, "답보다 목록이 먼저");
    const name = `o308-${tag()}`;
    const stored = gate();
    const answer = gate();
    const keys: string[] = [];
    await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      keys.push(route.request().headers()["idempotency-key"] ?? "");
      const response = await route.fetch(); // written on the server now
      stored.open();
      await answer.p;
      if (lose) await route.abort("connectionreset");
      else await route.fulfill({ response });
    });
    // Every subscription to a run's events (a late answer must not open one again).
    let streams = 0;
    page.on("request", (r) => {
      if (/\/api\/runs\/[^/]+\/events/.test(r.url())) streams++;
    });
    // Older than the account's staleTime (5 s): a focus reads the list and the run again.
    await page.waitForTimeout(5_500);

    await box(page).fill(`/gate ${name}`);
    await box(page).press("Enter");
    // At once: the composer is empty, the message shows as on its way.
    await expect(box(page)).toHaveValue("");
    await expect(pendingRows(page)).toHaveAttribute("data-pending", "sending");
    await expect(pendingRows(page)).toContainText(`/gate ${name}`);
    await expect(users(page)).toHaveCount(1);
    await stored.p;

    // The list (with the message and its pending reply) and the run arrive before the send's answer.
    await refocus(page);
    await expect(reply(page)).toContainText("기다릴게요");
    await expect(reply(page)).toHaveAttribute("data-status", "streaming");
    await expect(page.getByRole("button", { name: "■ 중지" })).toBeVisible();
    await expect(users(page)).toHaveCount(1);
    await expect(pendingRows(page)).toHaveCount(0);
    expect(await order(page)).toBe("ua");

    // The reply ends — still before the send's answer.
    await releaseGate(page, baseURL!, name);
    await expect(reply(page)).toHaveAttribute("data-status", "complete");
    await expect(reply(page)).toContainText("끝났어요");
    await expect(page.getByRole("button", { name: "■ 중지" })).toHaveCount(0);
    expect(await order(page)).toBe("ua");
    const before = streams;
    expect(before).toBeGreaterThan(0);

    answer.open();
    // Neither the late answer nor its loss changes anything: the run is not followed again, nothing is said.
    await page.waitForTimeout(800);
    expect(streams).toBe(before);
    await expect(users(page)).toHaveCount(1);
    await expect(page.getByTestId("assistant")).toHaveCount(1);
    await expect(reply(page)).toHaveAttribute("data-status", "complete");
    await expect(page.getByRole("button", { name: "■ 중지" })).toHaveCount(0);
    await expect(page.getByTestId("send-unknown")).toHaveCount(0);
    expect(await order(page)).toBe("ua");
    expect(keys).toHaveLength(1);
    const list = (await (await page.request.get(`/api/conversations/${c.id}/messages`)).json()) as {
      items: { role: string }[];
    };
    expect(list.items.filter((m) => m.role === "user")).toHaveLength(1);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

test("taken, but the list is not answered until after the reply's end: the message stays; answered, it and its reply are there once (#645)", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "목록이 답하지 않는 동안");
  const name = `o645-${tag()}`;
  // From the send on, every read of the list waits.
  const lists = gate();
  let sent = false;
  let asked = 0;
  await page.route(`**/api/conversations/${c.id}/messages*`, async (route) => {
    if (route.request().method() === "POST") {
      sent = true;
      return route.fallback();
    }
    if (!sent) return route.fallback();
    asked++;
    await lists.p;
    // (The page may have given this one up meanwhile.)
    await route.fallback().catch(() => {});
  });
  await box(page).fill(`/gate ${name}`);
  await box(page).press("Enter");
  await expect(users(page)).toHaveCount(1);
  await expect.poll(() => asked).toBe(1);
  // The reply ends: the list is read again, the read under way cut off.
  await releaseGate(page, baseURL!, name);
  await expect.poll(() => asked).toBe(2);
  // Time enough for the bubble to go, were it to (at once, before #645).
  await page.waitForTimeout(500);
  await expect(users(page)).toHaveCount(1);
  await expect(users(page)).toContainText(`/gate ${name}`);

  lists.open();
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(reply(page)).toContainText("끝났어요");
  await expect(pendingRows(page)).toHaveCount(0);
  expect(await order(page)).toBe("ua");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("no answer and nothing written: '전송 여부를 확인하지 못했어요', then 다시 보내기 with the same key — once", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "응답 없음");
  const keys: string[] = [];
  let first = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    keys.push(route.request().headers()["idempotency-key"] ?? "");
    if (first) {
      first = false;
      return route.abort("connectionreset"); // never reached the server
    }
    return route.fallback();
  });
  await box(page).fill("닿지 못한 질문 수박");
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  const unknown = page.getByTestId("send-unknown");
  await expect(unknown).toContainText("전송 여부를 확인하지 못했어요");
  await expect(pendingRows(page)).toHaveAttribute("data-pending", "unknown");
  // Never restored to the composer (it may have been written), never sent again by itself.
  await page.waitForTimeout(1_500);
  await expect(box(page)).toHaveValue("");
  expect(keys).toHaveLength(1);

  await unknown.getByRole("button", { name: "다시 보내기" }).click();
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(reply(page)).toContainText("닿지 못한 질문 수박");
  await expect(users(page)).toHaveCount(1);
  await expect(pendingRows(page)).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test(
  "written, its answer lost and the list read failing: 다시 보내기 gets the same message back (200) — once",
  { tag: "@slow" },
  async ({ page, baseURL }) => {
    // Quick, but it once stopped at the 30 s limit (a mobile run): it sent before the page's first reads were over
    // (#325, now waited for in `openChat`). With the slow ones, within a limit of its own, like r11 below (T6, #377).
    test.setTimeout(30_000);
    const c = await openChat(page, baseURL!, "응답 유실");
    const statuses: number[] = [];
    let lose = true;
    // The reads after "no answer" fail too (the list, the run): nothing tells the page it was written.
    let failReads = false;
    const failing = async (route: Route) =>
      failReads ? route.fulfill({ status: 500, json: { error: "internal" } }) : route.fallback();
    await page.route(`**/api/conversations/${c.id}/active-run`, failing);
    // (A list read has a query string: matched by its path.)
    await page.route(
      (u) => u.pathname === `/api/conversations/${c.id}/messages`,
      async (route) => {
        if (route.request().method() === "GET") return failing(route);
        // 다시 보내기: the reads work again from here on.
        if (!lose) failReads = false;
        const response = await route.fetch();
        statuses.push(response.status());
        if (lose) {
          lose = false;
          failReads = true;
          return route.abort("connectionreset");
        }
        return route.fulfill({ response });
      },
    );
    await box(page).fill("저장된 질문 참외");
    await box(page).press("Enter");
    const unknown = page.getByTestId("send-unknown");
    await expect(unknown).toBeVisible();
    // Its reply is written all the same (the run is real): let it end before asking again.
    await expect
      .poll(async () => {
        const r = (await (await page.request.get(`/api/conversations/${c.id}/active-run`)).json()) as {
          run: unknown;
        };
        return r.run;
      })
      .toBeNull();
    await expect(unknown).toBeVisible();
    await unknown.getByRole("button", { name: "다시 보내기" }).click();
    await expect(pendingRows(page)).toHaveCount(0);
    await expect(users(page)).toHaveCount(1);
    await expect(page.getByTestId("assistant")).toHaveCount(1);
    await expect(reply(page)).toHaveAttribute("data-status", "complete");
    await expect(reply(page)).toContainText("저장된 질문 참외");
    expect(statuses).toEqual([201, 200]);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  },
);

test("new chat: the first message shows at once, then moves to its conversation as soon as it is made — before its answer", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  const answer = gate();
  const stored = gate();
  await page.route(/\/api\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    stored.open();
    await answer.p;
    await route.fulfill({ response });
  });
  await box(page).fill("새 대화 첫 질문 자두");
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect(users(page)).toContainText("새 대화 첫 질문 자두");
  await expect(page.getByText("무엇을 도와드릴까요?")).toHaveCount(0);
  await stored.p;
  // Its conversation is made: the screen is there already, the answer still on its way.
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  await expect(page.getByTestId("chat-split")).toBeVisible();
  await expect(users(page)).toContainText("새 대화 첫 질문 자두");
  await box(page).fill("이어서 쓸 다음 초안");
  answer.open();
  await expect(box(page)).toHaveValue("이어서 쓸 다음 초안");
  await expect(users(page)).toHaveCount(1);
  await expect(users(page)).toContainText("새 대화 첫 질문 자두");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(users(page)).toHaveCount(1);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: a late answer after moving to another conversation moves nothing", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `다른 대화 ${tag()}`);
  await page.goto("/");
  const answer = gate();
  const stored = gate();
  let sentTo = "";
  await page.route(/\/api\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sentTo = new URL(route.request().url()).pathname.split("/")[3]!;
    const response = await route.fetch();
    stored.open();
    await answer.p;
    await route.fulfill({ response });
  });
  await box(page).fill("늦게 답받을 질문 앵두");
  await box(page).press("Enter");
  await stored.p;
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.getByTestId("conv").filter({ hasText: other.title }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${other.id}$`));
  answer.open();
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(new RegExp(`/c/${other.id}$`));
  await expect(page.locator(".topbar .title")).toHaveText(other.title);
  await expect(users(page)).toHaveCount(0);
  // The message is in its own conversation, once.
  await page.goto(`/c/${sentTo}`);
  await expect(users(page)).toHaveCount(1);
  await expect(users(page)).toContainText("늦게 답받을 질문 앵두");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a file added while a message goes stays in the composer; only the sent one moves to the message", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `잠깐 들른 대화 ${tag()}`);
  const c = await openChat(page, baseURL!, "보내는 중 첨부", true);
  const visit = async (title: string) => {
    if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
    await page.getByTestId("conv").filter({ hasText: title }).click();
    await expect(page.locator(".topbar .title")).toHaveText(title);
  };
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "먼저.txt", mimeType: "text/plain", buffer: Buffer.from("a") }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  const answer = gate();
  const seen = gate();
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    // Held before the server sees it: the sent file is still unsent there while the next one uploads (and the
    // files list is read again) — it is never offered as a chip again.
    seen.open();
    await answer.p;
    await route.fulfill({ response: await route.fetch() });
  });
  await box(page).fill("먼저 보낸 파일과 함께");
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect(chips(page)).toHaveCount(0);
  await expect(pendingRows(page).getByTestId("pending-file")).toHaveText("📎 먼저.txt");
  await seen.p;
  const listed = page.waitForResponse(
    (r) => r.request().method() === "GET" && r.url().endsWith(`/api/conversations/${c.id}/files`),
  );
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "나중.txt", mimeType: "text/plain", buffer: Buffer.from("b") }]);
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  await listed;
  // Away and back while it is on its way: the message still shows as on its way; the new composer offers the
  // unsent file again, never the one being sent (still unsent on the server).
  await visit(other.title);
  await visit(c.title);
  await expect(pendingRows(page)).toHaveAttribute("data-pending", "sending");
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("나중.txt");
  await page.waitForTimeout(300);
  await expect(chips(page)).toHaveCount(1);
  answer.open();
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(pendingRows(page)).toHaveCount(0);
  await expect(users(page).getByTestId("file-ref")).toHaveText(["📎 먼저.txt"]);
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("나중.txt");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("refused for a file that is gone: the text and the still-unsent file come back, the missing one is named", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "빠진 첨부");
  await page.getByTestId("file-input").setInputFiles([
    { name: "남을파일.txt", mimeType: "text/plain", buffer: Buffer.from("k") },
    { name: "지울파일.txt", mimeType: "text/plain", buffer: Buffer.from("x") },
  ]);
  await expect(chips(page)).toHaveCount(2);
  for (const chip of await chips(page).all()) await expect(chip).toHaveAttribute("data-status", "done");
  const list = (await (await page.request.get(`/api/conversations/${c.id}/files`)).json()) as {
    items: { id: string; name: string }[];
  };
  const gone = list.items.find((f) => f.name === "지울파일.txt")!;
  expect((await page.request.delete(`/api/files/${gone.id}`, { headers: csrf(baseURL!) })).status()).toBe(
    200,
  );
  await box(page).fill("두 파일과 함께");
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("두 파일과 함께");
  await expect(page.getByRole("alert").filter({ hasText: "빠진 파일: 지울파일.txt" })).toBeVisible();
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("남을파일.txt");
  await expect(pendingRows(page)).toHaveCount(0);
  await page.getByRole("button", { name: "보내기" }).click();
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(users(page)).toHaveCount(1);
  await expect(users(page).getByTestId("file-ref")).toHaveText(["📎 남을파일.txt"]);
});

test("a shared reader on the conversation's own address gets no message on its way: the text stays", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "o308-owner");
  const viewer = await newMember(browser, baseURL!, "o308-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `공유 직접 ${tag()}`);
  const share = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  const held = gate();
  const seen = gate();
  await vpage.route(`**/api/conversations/${conv.id}/messages`, async (route: Route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await held.p;
    return route.fallback();
  });
  await vpage.goto(`/c/${conv.id}`);
  await expect(vpage.locator(".topbar .title")).toHaveText(conv.title);
  await box(vpage).fill("끼어들기");
  await box(vpage).press("Enter");
  await seen.p;
  await expect(box(vpage)).toHaveValue("끼어들기");
  await expect(pendingRows(vpage)).toHaveCount(0);
  await expect(users(vpage)).toHaveCount(0);
  held.open();
  await expect(vpage.getByRole("alert").filter({ hasText: "권한이 없어요" })).toBeVisible();
  await expect(box(vpage)).toHaveValue("끼어들기");
  await expect(users(vpage)).toHaveCount(0);
  await ctx.close();
});

test("Enter and the send button in the same instant send once", async ({ page, baseURL }) => {
  const c = await openChat(page, baseURL!, "두 번 입력");
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && isMessages(r.url(), c.id)) posts++;
  });
  await box(page).fill("한 번만 갈 질문 귤");
  // Both in one task, before React has drawn the emptied composer.
  await page.evaluate(() => {
    const input = document.getElementById("composer-input")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const send = [...document.querySelectorAll<HTMLButtonElement>(".composer button")].find(
      (b) => b.textContent === "보내기",
    )!;
    send.click();
  });
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await page.waitForTimeout(500);
  expect(posts).toBe(1);
  await expect(users(page)).toHaveCount(1);
});

/** Waits until the conversation has no run in progress (read through the API, not the page). */
async function idle(page: Page, id: string) {
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/api/conversations/${id}/active-run`)).json()) as { run: unknown })
          .run,
      { timeout: 15_000 },
    )
    .toBeNull();
}

/** Opens a conversation of the sidebar in the page (no reload: the tab's memory stays). */
async function openFromSidebar(page: Page, isMobile: boolean, id: string) {
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.locator(`[data-testid="conv"][href="/c/${id}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/c/${id}$`));
}

/** Opens the new-chat screen in the page — and waits until it is drawn (the move is a transition: the old screen
 * stays a moment after the address changed). */
async function openNewChat(page: Page, isMobile: boolean) {
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.getByRole("link", { name: "✏️ 새 대화" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator(".topbar .title")).toHaveText("새 대화");
}

test(
  "unknown, then 다시 보내기 refused (409) while the first request is still on its way: never a new key — one row",
  { tag: "@slow" },
  async ({ page, baseURL }) => {
    // Quick, but it once stopped at the 30 s limit: with the slow ones, within a limit of its own (T6, #377; the reads
    // it now waits for: #325).
    test.setTimeout(30_000);
    const c = await openChat(page, baseURL!, "순서 역전");
    const name = `o308-${tag()}`;
    let first: { key: string; body: unknown } | null = null;
    const statuses: number[] = [];
    await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
      const req = route.request();
      if (req.method() !== "POST") return route.fallback();
      if (!first) {
        // The first request is held up on the way (it reaches the server only later, below).
        first = { key: req.headers()["idempotency-key"] ?? "", body: req.postDataJSON() };
        return route.abort("connectionreset");
      }
      const response = await route.fetch();
      statuses.push(response.status());
      return route.fulfill({ response });
    });
    await box(page).fill("늦게 닿는 질문 배");
    // No answer: the page reads the list and the run again. Over before the other tab's reply starts — else the page
    // may follow that one, and 다시 보내기 waits for a reply that waits for it (#325).
    const reread = readsOf(page, c.id);
    await box(page).press("Enter");
    const unknown = page.getByTestId("send-unknown");
    await expect(unknown).toBeVisible();
    await reread;
    // Another tab starts a reply: "다시 보내기" is refused with 409 run_in_progress.
    const other = await page.request.post(`/api/conversations/${c.id}/messages`, {
      data: { text: `/gate ${name}` },
      headers: csrf(baseURL!),
    });
    expect(other.status()).toBe(201);
    await unknown.getByRole("button", { name: "다시 보내기" }).click();
    await expect.poll(() => statuses).toEqual([409]);
    // Still the same send (the first may still arrive): not given back to the composer for a new key.
    await expect(unknown).toContainText("아직 답하는 중");
    await expect(box(page)).toHaveValue("");
    await expect(pendingRows(page)).toHaveAttribute("data-pending", "unknown");
    await releaseGate(page, baseURL!, name);
    await idle(page, c.id);
    // The first request arrives after all: written.
    const late = await page.request.post(`/api/conversations/${c.id}/messages`, {
      data: first!.body,
      headers: { ...csrf(baseURL!), "idempotency-key": first!.key },
    });
    expect(late.status()).toBe(201);
    await idle(page, c.id);
    // A list read of the page may already have found it by its send tag; otherwise "다시 보내기" gets it back (200).
    await unknown
      .getByRole("button", { name: "다시 보내기" })
      .click({ timeout: 3_000 })
      .catch(() => undefined);
    await expect(pendingRows(page)).toHaveCount(0);
    await expect(users(page).filter({ hasText: "늦게 닿는 질문 배" })).toHaveCount(1);
    expect([[409], [409, 200]]).toContainEqual(statuses);
    const list = (await (await page.request.get(`/api/conversations/${c.id}/messages`)).json()) as {
      items: { role: string; parts: { type: string; text?: string }[] }[];
    };
    expect(
      list.items.filter((m) => m.role === "user" && m.parts.some((p) => p.text === "늦게 닿는 질문 배")),
    ).toHaveLength(1);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  },
);

test("the list shows the message before its answer: an Enter right after the reply's `done` is queued (#141) and sent once", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "목록 먼저 대기열");
  const name = `o308-${tag()}`;
  const stored = gate();
  const answer = gate();
  let firstPost = true;
  const sends: string[] = [];
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sends.push(String((route.request().postDataJSON() as { text?: string }).text));
    if (!firstPost) return route.fallback();
    firstPost = false;
    const response = await route.fetch();
    stored.open();
    await answer.p;
    await route.fulfill({ response }).catch(() => undefined);
  });
  let holding = false;
  const held: Route[] = [];
  await page.route(`**/api/conversations/${c.id}/active-run`, (route) => {
    if (holding) held.push(route);
    else void route.continue();
  });
  await page.waitForTimeout(5_500);
  await box(page).fill(`/gate ${name}`);
  await box(page).press("Enter");
  await stored.p;
  await refocus(page);
  await expect(reply(page)).toHaveAttribute("data-status", "streaming");
  await expect(pendingRows(page)).toHaveCount(0);
  // The reply's end is confirmed only once the held run reads go on: the #141 window.
  holding = true;
  await releaseGate(page, baseURL!, name);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "■ 중지" })).toBeVisible();
  await box(page).fill("다음 질문 감");
  await box(page).press("Enter");
  await expect(page.getByTestId("queued-send")).toBeVisible();
  await expect(box(page)).toHaveValue("다음 질문 감");
  holding = false;
  for (const r of held.splice(0)) await r.continue();
  await expect(box(page)).toHaveValue("");
  await expect(reply(page)).toContainText("다음 질문 감");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  answer.open();
  await page.waitForTimeout(800);
  await expect(users(page)).toHaveCount(2);
  expect(sends).toEqual([`/gate ${name}`, "다음 질문 감"]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

for (const lose of [false, true])
  test(`edited in another tab before this tab heard its answer (${lose ? "then lost" : "then late"}): the old text never comes back`, async ({
    page,
    baseURL,
  }) => {
    const c = await openChat(page, baseURL!, "다른 탭 수정");
    const stored = gate();
    const answer = gate();
    let firstPost = true;
    await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
      if (route.request().method() !== "POST" || !firstPost) return route.fallback();
      firstPost = false;
      const response = await route.fetch();
      stored.open();
      await answer.p;
      if (lose) await route.abort("connectionreset");
      else await route.fulfill({ response });
    });
    await page.waitForTimeout(5_500);
    await box(page).fill("고치기 전 글 포도");
    await box(page).press("Enter");
    await stored.p;
    await idle(page, c.id);
    // Another tab edits it.
    const list = (await (await page.request.get(`/api/conversations/${c.id}/messages`)).json()) as {
      items: { id: string; role: string }[];
    };
    const original = list.items.find((m) => m.role === "user")!;
    const edit = await page.request.post(`/api/conversations/${c.id}/messages/${original.id}/edit`, {
      data: { lastSeq: 9999, text: "고친 글 포도" },
      headers: csrf(baseURL!),
    });
    expect(edit.status()).toBeLessThan(300);
    await idle(page, c.id);
    // The list (with the edit, naming the send it replaced) comes first: settled at once, on that evidence.
    await refocus(page);
    await expect(users(page).filter({ hasText: "고친 글 포도" })).toHaveCount(1);
    await expect(pendingRows(page)).toHaveCount(0);
    await expect(users(page)).toHaveCount(1);
    answer.open();
    await page.waitForTimeout(800);
    await expect(users(page)).toHaveCount(1);
    await expect(page.getByTestId("thread")).not.toContainText("고치기 전 글 포도");
    await expect(page.getByTestId("send-unknown")).toHaveCount(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

test("new chat: what its composer holds when it moves to the conversation comes along (text and chips) — once", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("첫 질문 살구");
  await box(page).press("Enter");
  await seen.p;
  await expect(pendingRows(page)).toContainText("첫 질문 살구");
  await box(page).fill("이어서 쓴 초안");
  go.open();
  await expect(page.getByTestId("chat-split")).toBeVisible();
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  await expect(box(page)).toHaveValue("이어서 쓴 초안");
  await expect(users(page)).toHaveCount(1);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  // Taken out of the history entry: a reload starts empty (as any unsent text, #308 RY1).
  await page.reload();
  await expect(page.locator(".topbar .title")).not.toHaveText("…");
  await expect(users(page)).toHaveCount(1);
  await expect(box(page)).toHaveValue("");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: a later new-chat screen never takes over or moves for an earlier screen's message; its text stays", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `거쳐 간 대화 ${tag()}`);
  await page.goto("/");
  const seen = gate();
  const go = gate();
  let made = "";
  let creates = 0;
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST" || creates++ > 0) return route.fallback();
    seen.open();
    await go.p;
    const response = await route.fetch();
    made = ((await response.json()) as { id: string }).id;
    await route.fulfill({ response });
  });
  await box(page).fill("A 화면 첫 질문");
  await box(page).press("Enter");
  await seen.p;
  await openFromSidebar(page, isMobile, other.id);
  await openNewChat(page, isMobile);
  await expect(pendingRows(page)).toHaveCount(0); // not this screen's message
  await box(page).fill("B 화면 초안");
  go.open();
  await expect.poll(() => made).not.toBe("");
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(/\/$/);
  await expect(box(page)).toHaveValue("B 화면 초안");
  // The sent message went on: written once, in its own conversation.
  await openFromSidebar(page, isMobile, made);
  await expect(users(page)).toHaveCount(1);
  await expect(users(page)).toContainText("A 화면 첫 질문");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

for (const stay of [false, true])
  test(`new chat: refused because its conversation was deleted meanwhile (${stay ? "still on it" : "left"}) — the text comes back on the new-chat screen, its file is named`, async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await ownAccount(page, baseURL!, "o308-side");
    const other = await newConversation(page.request, baseURL!, `피한 대화 ${tag()}`);
    await page.goto("/");
    await page
      .getByTestId("file-input")
      .setInputFiles([{ name: "잃을첨부.txt", mimeType: "text/plain", buffer: Buffer.from("z") }]);
    await expect(chips(page).first()).toHaveAttribute("data-status", "done");
    const seen = gate();
    const go = gate();
    let target = "";
    await page.route(/\/api\/conversations\/[^/]+\/messages$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      target = new URL(route.request().url()).pathname.split("/")[3]!;
      seen.open();
      await go.p;
      await route.fallback();
    });
    await box(page).fill("지워진 대화로 간 글");
    await box(page).press("Enter");
    await seen.p;
    if (!stay) await openFromSidebar(page, isMobile, other.id);
    else await expect(page.getByTestId("chat-split")).toBeVisible();
    // Another tab deletes the conversation; then the request reaches the server: 404.
    expect(
      (await page.request.delete(`/api/conversations/${target}`, { headers: csrf(baseURL!) })).status(),
    ).toBe(200);
    go.open();
    await page.waitForTimeout(800);
    // The deleted conversation's own composer never takes it (it goes with that screen).
    if (stay) await expect(box(page)).toHaveValue("");
    // In the account's tray (not put back by any screen by itself), taken into the new chat's composer.
    await openNewChat(page, isMobile);
    await fromTray(page, "지워진 대화로 간 글", { noResend: true });
    await expect(
      page.getByRole("alert").filter({ hasText: "다시 붙일 수 없는 파일: 잃을첨부.txt" }),
    ).toBeVisible();
    await expect(chips(page)).toHaveCount(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

test("new chat: a first run shown before its answer still opens its artifact by itself", async ({ page }) => {
  await useAccount(page, SON);
  await page.goto("/");
  const seen = gate();
  const go = gate();
  const stored = gate();
  const answer = gate();
  let first = true;
  await page.route(/\/api\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    seen.open();
    await go.p;
    const response = await route.fetch();
    stored.open();
    await answer.p;
    await route.fulfill({ response }).catch(() => undefined);
  });
  await box(page).fill(`/artifact-slow markdown 자동 열기 ${tag()}\n# 메모`);
  await box(page).press("Enter");
  await seen.p;
  await expect(page.getByTestId("chat-split")).toBeVisible();
  // The conversation's first reads are older than the account's staleTime before the message is written.
  await page.waitForTimeout(5_500);
  go.open();
  await stored.p;
  // The list (and the run, still going) read before the send's answer: followed, its artifact shown on its page.
  await refocus(page);
  await expect(page).toHaveURL(/\/a\/[^/?]+/, { timeout: 15_000 });
  answer.open();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a file list read sent before the send was confirmed lands late: the sent file never comes back as a chip", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `들렀다 올 곳 ${tag()}`);
  const c = await openChat(page, baseURL!, "늦은 파일 목록", true);
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "늦게목록.txt", mimeType: "text/plain", buffer: Buffer.from("l") }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  const postGo = gate();
  const postSeen = gate();
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    postSeen.open();
    await postGo.p; // held before the server sees it: the file is still unsent there
    await route.fallback();
  });
  let holdFiles = false;
  const filesFetched = gate();
  const filesGo = gate();
  await page.route(`**/api/conversations/${c.id}/files`, async (route) => {
    if (route.request().method() !== "GET" || !holdFiles) return route.fallback();
    holdFiles = false;
    const response = await route.fetch(); // read while the file is unsent
    filesFetched.open();
    await filesGo.p;
    await route.fulfill({ response }).catch(() => undefined);
  });
  await page.waitForTimeout(5_500);
  await box(page).fill("늦은 목록과 간 글");
  await box(page).press("Enter");
  await postSeen.p;
  holdFiles = true;
  await refocus(page);
  await filesFetched.p;
  postGo.open();
  await expect(users(page).getByTestId("file-ref")).toHaveText(["📎 늦게목록.txt"]);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  // The old answer (file unsent) arrives only now.
  filesGo.open();
  await page.waitForTimeout(500);
  await openFromSidebar(page, isMobile, other.id);
  await openFromSidebar(page, isMobile, c.id);
  await page.waitForTimeout(500);
  await expect(chips(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: its answer held, the conversation's list and reply come first — the late answer opens no stream again", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  let streams = 0;
  page.on("request", (r) => {
    if (/\/api\/runs\/[^/]+\/events/.test(r.url())) streams++;
  });
  const stored = gate();
  const answer = gate();
  let first = true;
  await page.route(/\/api\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    const response = await route.fetch();
    stored.open();
    await answer.p;
    await route.fulfill({ response });
  });
  await box(page).fill("새 대화 늦은 답 대추");
  await box(page).press("Enter");
  await stored.p;
  // Moved to its conversation as soon as it was made; a list read there (a focus, once it is stale) shows the message
  // (by send tag) and the reply before the answer.
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  await page.waitForTimeout(5_500);
  await refocus(page);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(pendingRows(page)).toHaveCount(0);
  await expect(users(page)).toHaveCount(1);
  await page.waitForTimeout(500);
  const before = streams;
  answer.open();
  await page.waitForTimeout(800);
  expect(streams).toBe(before);
  await expect(users(page)).toHaveCount(1);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("shown by the list before its answer: a file it took is never offered again as a chip (away and back)", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `잠시 들른 곳 ${tag()}`);
  const c = await openChat(page, baseURL!, "목록 먼저 첨부", true);
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "보낸첨부.txt", mimeType: "text/plain", buffer: Buffer.from("s") }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  const stored = gate();
  const answer = gate();
  let first = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    const response = await route.fetch();
    stored.open();
    await answer.p;
    await route.fulfill({ response });
  });
  // Every file list read after the send is held: the cached one (file still unsent) is all the page has.
  const heldFiles: Route[] = [];
  await page.route(`**/api/conversations/${c.id}/files`, (route) => {
    if (route.request().method() === "GET" && !first) heldFiles.push(route);
    else void route.fallback();
  });
  await page.waitForTimeout(5_500);
  await box(page).fill("첨부와 함께 간 글");
  await box(page).press("Enter");
  await stored.p;
  await refocus(page);
  await expect(pendingRows(page)).toHaveCount(0);
  await expect(users(page).getByTestId("file-ref")).toHaveText(["📎 보낸첨부.txt"]);
  await openFromSidebar(page, isMobile, other.id);
  await openFromSidebar(page, isMobile, c.id);
  await page.waitForTimeout(500);
  await expect(chips(page)).toHaveCount(0);
  answer.open();
  for (const r of heldFiles.splice(0)) await r.fallback().catch(() => undefined);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: a first message that failed before its conversation was made, after leaving the screen, comes back on it", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `잠깐 간 대화 ${tag()}`);
  await page.goto("/");
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fulfill({ status: 400, json: { error: "invalid_request" } });
  });
  await box(page).fill("만들기 전 실패 글");
  await box(page).press("Enter");
  await expect(pendingRows(page)).toContainText("만들기 전 실패 글");
  await seen.p;
  await openFromSidebar(page, isMobile, other.id);
  go.open();
  await page.waitForTimeout(500);
  await openNewChat(page, isMobile);
  await fromTray(page, "만들기 전 실패 글");
  await expect(page.getByRole("alert").filter({ hasText: "입력값을 확인하세요" })).toBeVisible();
  await expect(pendingRows(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: the answer lost after its conversation was made — the conversation's list confirms it by send tag", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  let lost = false;
  await page.route(/\/api\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST" || lost) return route.fallback();
    lost = true;
    await route.fetch(); // written
    await route.abort("connectionreset");
  });
  await box(page).fill("응답 잃은 첫 질문 모과");
  await box(page).press("Enter");
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  await expect(users(page)).toHaveCount(1);
  await expect(users(page)).toContainText("응답 잃은 첫 질문 모과");
  await expect(page.getByTestId("send-unknown")).toHaveCount(0);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("refused for a file, and the file list cannot be read: nothing is dropped — '입력창으로' looks again", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "첨부 확인 실패");
  await page.getByTestId("file-input").setInputFiles([
    { name: "남을파일.txt", mimeType: "text/plain", buffer: Buffer.from("k") },
    { name: "지울파일.txt", mimeType: "text/plain", buffer: Buffer.from("x") },
  ]);
  await expect(chips(page)).toHaveCount(2);
  for (const chip of await chips(page).all()) await expect(chip).toHaveAttribute("data-status", "done");
  const files = (await (await page.request.get(`/api/conversations/${c.id}/files`)).json()) as {
    items: { id: string; name: string }[];
  };
  const gone = files.items.find((f) => f.name === "지울파일.txt")!;
  expect((await page.request.delete(`/api/files/${gone.id}`, { headers: csrf(baseURL!) })).status()).toBe(
    200,
  );
  let failFiles = true;
  await page.route(`**/api/conversations/${c.id}/files`, (route) =>
    route.request().method() === "GET" && failFiles
      ? route.fulfill({ status: 500, json: { error: "internal" } })
      : route.fallback(),
  );
  await box(page).fill("확인 실패 뒤 글");
  await box(page).press("Enter");
  const refused = page.getByTestId("send-refused");
  await expect(refused).toContainText("첨부 파일을 확인하지 못했어요");
  await expect(box(page)).toHaveValue("");
  failFiles = false;
  await refused.getByRole("button", { name: "입력창으로" }).click();
  await expect(box(page)).toHaveValue("확인 실패 뒤 글");
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("남을파일.txt");
  await expect(page.getByRole("alert").filter({ hasText: "빠진 파일: 지울파일.txt" })).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a file attached while a refused message was on its way: the refused one waits — never mixed with the new draft", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "첨부만 있는 새 초안");
  const name = `o308-${tag()}`;
  const seen = gate();
  const go = gate();
  let firstPost = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !firstPost) return route.fallback();
    firstPost = false;
    seen.open();
    await go.p;
    await route.fulfill({ response: await route.fetch() });
  });
  await box(page).fill("거절될 글");
  await box(page).press("Enter");
  await seen.p;
  // Another tab starts a reply first: this send is refused (409).
  expect(
    (
      await page.request.post(`/api/conversations/${c.id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "다음첨부.txt", mimeType: "text/plain", buffer: Buffer.from("n") }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  go.open();
  const refused = page.getByTestId("send-refused");
  await expect(refused).toBeVisible();
  await expect(box(page)).toHaveValue("");
  await expect(chips(page)).toHaveCount(1);
  await expect(refused.getByRole("button", { name: "입력창으로" })).toBeDisabled();
  await chips(page).first().getByRole("button", { name: /빼기/ }).click();
  await expect(chips(page)).toHaveCount(0);
  await refused.getByRole("button", { name: "입력창으로" }).click();
  await expect(box(page)).toHaveValue("거절될 글");
  await releaseGate(page, baseURL!, name);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/** The new chat's move held: the chip's model changed after a file made the conversation (its settings PUT waits). */
async function holdSettings(page: Page, answer?: { status: number; error: string }) {
  const chip = page.locator("#runtime-chip");
  await expect(chip).toContainText("Claude Code · Opus 5.5");
  await chip.click();
  await page
    .getByRole("dialog", { name: "런타임·모델 선택" })
    .getByLabel("모델")
    .selectOption({ label: "Fake Small" });
  await expect(chip).toContainText("Fake Small");
  await page.keyboard.press("Escape");
  const seen = gate();
  const go = gate();
  let id = "";
  await page.route(/\/api\/conversations\/[^/]+\/settings$/, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    id = new URL(route.request().url()).pathname.split("/")[3]!;
    seen.open();
    await go.p;
    if (answer) await route.fulfill({ status: answer.status, json: { error: answer.error } });
    else await route.fallback();
  });
  return { seen: seen.p, open: go.open, id: () => id };
}

test("the sign-in check fails for a while: the screens are covered, nothing sent is dropped — the same account carries on", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "로그인 확인 실패");
  let first = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    await route.abort("connectionreset"); // never reached the server
  });
  await box(page).fill("확인 중에도 남을 글 호두");
  await box(page).press("Enter");
  const unknown = page.getByTestId("send-unknown");
  await expect(unknown).toBeVisible();
  let failAuth = true;
  await page.route("**/api/auth/state", (route) =>
    failAuth ? route.fulfill({ status: 500, json: { error: "internal" } }) : route.fallback(),
  );
  await refocus(page);
  await expect(page.getByTestId("auth-lock")).toBeVisible();
  failAuth = false;
  await page.getByTestId("auth-lock").getByRole("button", { name: "다시 확인" }).click();
  await expect(page.getByTestId("auth-lock")).toHaveCount(0);
  await expect(unknown).toBeVisible();
  await expect(pendingRows(page)).toContainText("확인 중에도 남을 글 호두");
  await unknown.getByRole("button", { name: "다시 보내기" }).click();
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(users(page)).toHaveCount(1);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

for (const kind of ["refused", "unknown"] as const)
  test(`a ${kind} message whose conversation is then deleted: it is in the tray, taken into the new chat`, async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await useAccount(page, SON);
    const c = await openChat(page, baseURL!, `지워질 대화 ${kind}`);
    const name = `o308-${tag()}`;
    const seen = gate();
    const go = gate();
    if (kind === "refused") {
      // Held before the server sees it; meanwhile another tab's reply starts: this send is refused (409).
      let first = true;
      await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
        if (route.request().method() !== "POST" || !first) return route.fallback();
        first = false;
        seen.open();
        await go.p;
        await route.fallback();
      });
    } else {
      let first = true;
      await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
        if (route.request().method() !== "POST" || !first) return route.fallback();
        first = false;
        await route.abort("connectionreset");
      });
    }
    await box(page).fill("지워진 대화의 글 은행");
    await box(page).press("Enter");
    if (kind === "refused") {
      await seen.p;
      expect(
        (
          await page.request.post(`/api/conversations/${c.id}/messages`, {
            data: { text: `/gate ${name}` },
            headers: csrf(baseURL!),
          })
        ).status(),
      ).toBe(201);
      // Something new typed meanwhile: the refused one waits beside it…
      await box(page).fill("새로 쓰던 글");
      go.open();
      await expect(page.getByTestId("send-refused")).toBeVisible();
    } else await expect(page.getByTestId("send-unknown")).toBeVisible();
    // …and another tab deletes the conversation.
    if (kind === "refused") await releaseGate(page, baseURL!, name);
    await idle(page, c.id);
    expect(
      (await page.request.delete(`/api/conversations/${c.id}`, { headers: csrf(baseURL!) })).status(),
    ).toBe(200);
    await page.waitForTimeout(5_500);
    await refocus(page);
    await expect(page.getByText("대화를 열 수 없어요")).toBeVisible();
    await openNewChat(page, isMobile);
    // Refused (never stored): into the composer. Unknown (possibly stored): 복사·버리기 only (r11).
    if (kind === "refused") await fromTray(page, "지워진 대화의 글 은행", { noResend: true });
    else await copyOnlyInTray(page, "지워진 대화의 글 은행");
    await expect(pendingRows(page)).toHaveCount(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

test("handed over once: the conversation closed (403) and open again never brings the handed text back", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("첫 질문 매실");
  await box(page).press("Enter");
  await seen.p;
  await box(page).fill("넘겨받은 다음 질문");
  go.open();
  await expect(page.getByTestId("chat-split")).toBeVisible();
  await expect(box(page)).toHaveValue("넘겨받은 다음 질문");
  const id = new URL(page.url()).pathname.split("/").pop()!;
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect(users(page)).toHaveCount(2);
  await expect(reply(page)).toContainText("넘겨받은 다음 질문");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  let fail = true;
  await page.route(`**/api/conversations/${id}`, (route) =>
    fail && route.request().method() === "GET"
      ? route.fulfill({ status: 403, json: { error: "forbidden" } })
      : route.fallback(),
  );
  await page.waitForTimeout(5_500);
  await refocus(page);
  await expect(page.getByText("대화를 열 수 없어요")).toBeVisible();
  fail = false;
  await refocus(page);
  await expect(page.getByTestId("chat-split")).toBeVisible();
  await expect(users(page)).toHaveCount(2);
  await page.waitForTimeout(300);
  await expect(box(page)).toHaveValue("");
  await expect(chips(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: its settings refused after its conversation was made (screen left) — the text and its file come back in that conversation", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `피신한 대화 ${tag()}`);
  await page.goto("/");
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "함께갈.txt", mimeType: "text/plain", buffer: Buffer.from("w") }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  const settings = await holdSettings(page, { status: 403, error: "model_not_allowed" });
  await box(page).fill("설정 거절될 글");
  await box(page).press("Enter");
  await settings.seen;
  await openFromSidebar(page, isMobile, other.id);
  settings.open();
  await page.waitForTimeout(500);
  // Its screen is gone: in the tray; taken into that conversation's composer, its file with it.
  await openFromSidebar(page, isMobile, settings.id());
  await fromTray(page, "설정 거절될 글");
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("함께갈.txt");
  await expect(page.getByRole("alert").filter({ hasText: "허용되지 않은 모델" })).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: its conversation deleted before its settings — refused, back here, and the next send makes a new conversation", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "지워질곳.txt", mimeType: "text/plain", buffer: Buffer.from("d") }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  const settings = await holdSettings(page);
  await box(page).fill("다시 만들 대화의 글");
  await box(page).press("Enter");
  await settings.seen;
  const first = settings.id();
  expect(
    (await page.request.delete(`/api/conversations/${first}`, { headers: csrf(baseURL!) })).status(),
  ).toBe(200);
  settings.open();
  // Refused because its conversation is gone: the tray (never put back by itself), taken here.
  await fromTray(page, "다시 만들 대화의 글", { noResend: true });
  await expect(page).toHaveURL(/\/$/);
  await page.unroute(/\/api\/conversations\/[^/]+\/settings$/);
  await box(page).press("Enter");
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  expect(new URL(page.url()).pathname).not.toContain(first);
  await expect(users(page)).toHaveCount(1);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: its first send refused while another tab's reply makes an artifact — this tab is never moved to it", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  const seen = gate();
  const go = gate();
  let target = "";
  await page.route(/\/api\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    target = new URL(route.request().url()).pathname.split("/")[3]!;
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("거절될 첫 글");
  await box(page).press("Enter");
  await seen.p;
  await expect(page.getByTestId("chat-split")).toBeVisible();
  // Another tab's reply (an artifact) starts first: this send is refused (409).
  expect(
    (
      await page.request.post(`/api/conversations/${target}/messages`, {
        data: { text: `/artifact-twice-slow markdown 남의 것 ${tag()}\n# 남 v1\n===\n# 남 v2` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  go.open();
  // The composer that sent it (the new chat's) is gone: in the tray, taken into this conversation's composer.
  await fromTray(page, "거절될 첫 글");
  await page.waitForTimeout(5_500);
  await refocus(page);
  await expect(reply(page)).toHaveAttribute("data-status", "streaming");
  await expect(reply(page)).toContainText("아티팩트를 만들게요");
  await page.waitForTimeout(2_000);
  await expect(page).toHaveURL(new RegExp(`/c/${target}$`));
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("chips are named by type until the server names them; handed-over chips still tell an unreadable file", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  // A refused-before-upload chip (empty file): never its picked name.
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "비밀-이름-sk-test.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "failed");
  await expect(chips(page).first()).toContainText("TXT 파일");
  await expect(chips(page).first()).not.toContainText("비밀-이름");
  await chips(page).first().getByRole("button", { name: /빼기/ }).click();
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "먼저.txt", mimeType: "text/plain", buffer: Buffer.from("a") }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  const settings = await holdSettings(page);
  // Extraction answers are held until the page has moved: the notice comes to the new composer.
  let holdExtract = true;
  const extracts: Route[] = [];
  await page.route(/\/api\/files\/[^/]+\/extract/, (route) => {
    if (holdExtract) extracts.push(route);
    else void route.fallback();
  });
  await box(page).fill("먼저와 함께");
  await box(page).press("Enter");
  await settings.seen;
  await page
    .getByTestId("file-input")
    .setInputFiles([path.join(import.meta.dirname, "../fixtures/extract/encrypted.hwp")]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  await expect(chips(page).first()).toContainText("encrypted.hwp");
  settings.open();
  await expect(page.getByTestId("chat-split")).toBeVisible();
  await expect(chips(page)).toHaveCount(1);
  holdExtract = false;
  for (const r of extracts.splice(0)) await r.fallback().catch(() => undefined);
  await expect(chips(page).first().getByTestId("attachment-notice")).toBeVisible({ timeout: 20_000 });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("before the page knows whose conversation it is, Enter keeps the text and sends nothing; once known, it goes by itself, once", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `소유 확인 전 ${tag()}`);
  const go = gate();
  await page.route(`**/api/conversations/${c.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await go.p;
    await route.fallback();
  });
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${c.id}/messages`) posts++;
  });
  await page.goto(`/c/${c.id}`);
  await box(page).fill("소유 확인 전 글 산딸기");
  await box(page).press("Enter");
  // Held in the account's outbox (no bubble, no request): the composer is free, the note names what will go.
  await expect(page.getByTestId("queued-send")).toContainText("불러오면 바로 보낼게요");
  await expect(page.getByTestId("queued-send")).toContainText("소유 확인 전 글 산딸기");
  await expect(pendingRows(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(posts).toBe(0);
  go.open();
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  await expect(box(page)).toHaveValue("");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  expect(posts).toBe(1);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a refused message waiting beside new text, then the conversation deleted from its own menu: the new chat has it", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "메뉴로 지울 대화");
  const name = `o308-${tag()}`;
  const seen = gate();
  const go = gate();
  let first = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("메뉴 삭제 뒤 찾을 글");
  await box(page).press("Enter");
  await seen.p;
  expect(
    (
      await page.request.post(`/api/conversations/${c.id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  await box(page).fill("새로 쓰던 글");
  go.open();
  await expect(page.getByTestId("send-refused")).toBeVisible();
  await releaseGate(page, baseURL!, name);
  await idle(page, c.id);
  page.once("dialog", (d) => void d.accept());
  await page
    .locator(".topbar")
    .getByRole("button", { name: `${c.title} 메뉴` })
    .click();
  await page.getByRole("menuitem", { name: "삭제" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator(".topbar .title")).toHaveText("새 대화");
  await fromTray(page, "메뉴 삭제 뒤 찾을 글", { noResend: true });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("locked while the sign-in is checked again: the screens cannot be reached, a new chat's send waits and then goes once", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fallback();
  });
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/api\/conversations\/[^/]+\/messages$/.test(new URL(r.url()).pathname))
      posts++;
  });
  await box(page).fill("잠금 동안 기다릴 글 오디");
  await box(page).press("Enter");
  await seen.p;
  let failAuth = true;
  await page.route("**/api/auth/state", (route) =>
    failAuth ? route.fulfill({ status: 500, json: { error: "internal" } }) : route.fallback(),
  );
  await refocus(page);
  const lock = page.getByTestId("auth-lock");
  await expect(lock).toBeVisible();
  // The account's screens and the banner above them: none can be reached.
  for (const frame of await page.locator(".account-frame").all())
    await expect(frame).toHaveAttribute("inert", "");
  await expect(lock.getByRole("button", { name: "다시 확인" })).toBeFocused();
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => !!document.activeElement?.closest(".account-frame"))).toBe(false);
  // The conversation is made meanwhile: nothing more is written while locked.
  go.open();
  await page.waitForTimeout(1_000);
  expect(posts).toBe(0);
  failAuth = false;
  await lock.getByRole("button", { name: "다시 확인" }).click();
  await expect(lock).toHaveCount(0);
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(users(page)).toHaveCount(1);
  expect(posts).toBe(1);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: the chip's preview refused after a file made the conversation (screen left) — text and file come back there", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `미리보기 피신 ${tag()}`);
  await page.goto("/");
  const upload = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      /\/api\/conversations\/[^/]+\/files$/.test(new URL(r.url()).pathname),
  );
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "미리보기첨부.txt", mimeType: "text/plain", buffer: Buffer.from("p") }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  const target = new URL((await upload).url()).pathname.split("/")[3]!;
  const seen = gate();
  const go = gate();
  await page.route("**/api/settings/preview", async (route) => {
    seen.open();
    await go.p;
    await route.fulfill({ status: 403, json: { error: "model_not_allowed" } });
  });
  const chip = page.locator("#runtime-chip");
  await expect(chip).toContainText("Claude Code · Opus 5.5");
  await chip.click();
  await page
    .getByRole("dialog", { name: "런타임·모델 선택" })
    .getByLabel("모델")
    .selectOption({ label: "Fake Small" });
  await seen.p;
  await page.keyboard.press("Escape");
  await box(page).fill("미리보기 거절될 글");
  await box(page).press("Enter");
  await openFromSidebar(page, isMobile, other.id);
  go.open();
  await page.waitForTimeout(500);
  await openFromSidebar(page, isMobile, target);
  await fromTray(page, "미리보기 거절될 글");
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("미리보기첨부.txt");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a proxy's 404 page for the conversation is not a deletion: the refused message stays with it", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const c = await openChat(page, baseURL!, "프록시 404", true);
  const name = `o308-${tag()}`;
  const seen = gate();
  const go = gate();
  let first = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("프록시 뒤에 남을 글");
  await box(page).press("Enter");
  await seen.p;
  expect(
    (
      await page.request.post(`/api/conversations/${c.id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  await box(page).fill("새로 쓰던 글");
  go.open();
  await expect(page.getByTestId("send-refused")).toBeVisible();
  await releaseGate(page, baseURL!, name);
  let proxy = true;
  await page.route(`**/api/conversations/${c.id}`, (route) =>
    proxy && route.request().method() === "GET"
      ? route.fulfill({ status: 404, contentType: "text/html", body: "<h1>Not Found</h1>" })
      : route.fallback(),
  );
  await page.waitForTimeout(5_500);
  await refocus(page);
  await expect(page.getByTestId("read-failed")).toBeVisible();
  await openNewChat(page, isMobile);
  await expect(box(page)).toHaveValue("");
  // Not deleted: back on it — it says it is not read, until it is, on the same screen — its composer (empty: the one
  // before went with the screen left) takes the message back from the tray.
  await openFromSidebar(page, isMobile, c.id);
  await expect(page.getByTestId("read-failed")).toHaveText("최신 내용을 읽지 못했어요.");
  proxy = false;
  await refocus(page);
  await expect(page.getByTestId("read-failed")).toHaveCount(0);
  await fromTray(page, "프록시 뒤에 남을 글");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("the browser's session changes to another account while a new chat is being made: nothing lands in it (409 account_mismatch)", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fallback();
  });
  const answers: { status: number; error: string | undefined }[] = [];
  page.on("response", async (r) => {
    if (r.request().method() === "POST" && new URL(r.url()).pathname === "/api/conversations")
      answers.push({
        status: r.status(),
        error: ((await r.json().catch(() => ({}))) as { error?: string }).error,
      });
  });
  let messagePosts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/api\/conversations\/[^/]+\/messages$/.test(new URL(r.url()).pathname))
      messagePosts++;
  });
  await box(page).fill("아들 계정에서 쓴 글 다래");
  await box(page).press("Enter");
  await seen.p;
  // Another tab signs in as someone else: this browser's session is mom's now.
  await useAccount(page, MOM);
  go.open();
  // Refused before anything is made (the son's write never lands in mom's session); who is signed in is read again.
  await expect.poll(() => answers).toEqual([{ status: 409, error: "account_mismatch" }]);
  // At once: the son's screens are locked and his text never comes back into a composer…
  await expect(box(page)).not.toHaveValue("아들 계정에서 쓴 글 다래");
  await expect(page.getByText("아들 계정에서 쓴 글 다래")).toHaveCount(0);
  // …then mom's account is shown — still without it.
  await expect(page.getByTestId("whoami")).toHaveText(MOM.name, { timeout: 10_000 });
  await expect(page.getByTestId("auth-lock")).toHaveCount(0);
  await expect(page.getByText("아들 계정에서 쓴 글 다래")).toHaveCount(0);
  await expect(box(page)).toHaveValue("");
  expect(messagePosts).toBe(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("an Enter held before the owner is known survives the conversation's read failing (503) and goes once it answers", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `조회 실패 보류 ${tag()}`);
  const go = gate();
  let fail = true;
  await page.route(`**/api/conversations/${c.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await go.p;
    if (fail) return route.fulfill({ status: 503, json: { error: "unavailable" } });
    return route.fallback();
  });
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${c.id}/messages`) posts++;
  });
  await page.goto(`/c/${c.id}`);
  await box(page).fill("조회 실패에도 남을 글 보리수");
  await box(page).press("Enter");
  await expect(page.getByTestId("queued-send")).toContainText("불러오면 바로 보낼게요");
  go.open();
  await expect(page.getByText("대화를 열 수 없어요")).toBeVisible();
  expect(posts).toBe(0);
  fail = false;
  await refocus(page);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(users(page)).toHaveCount(1);
  await expect(users(page)).toContainText("조회 실패에도 남을 글 보리수");
  expect(posts).toBe(1);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("refused off screen, then its conversation deleted in another tab: the new-chat screen finds out and has it", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `떠나 있을 곳 ${tag()}`);
  const c = await openChat(page, baseURL!, "화면 밖 거절", true);
  const name = `o308-${tag()}`;
  const seen = gate();
  const go = gate();
  let first = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("화면 밖에서 거절될 글");
  await box(page).press("Enter");
  await seen.p;
  expect(
    (
      await page.request.post(`/api/conversations/${c.id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  await openFromSidebar(page, isMobile, other.id);
  go.open(); // refused (409) while this tab is elsewhere
  await page.waitForTimeout(500);
  await releaseGate(page, baseURL!, name);
  await idle(page, c.id);
  expect(
    (await page.request.delete(`/api/conversations/${c.id}`, { headers: csrf(baseURL!) })).status(),
  ).toBe(200);
  await openNewChat(page, isMobile);
  await fromTray(page, "화면 밖에서 거절될 글", { noResend: true });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("new chat: a link clicked while its conversation is made wins — the late answer moves nothing", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `먼저 간 곳 ${tag()}`);
  await page.goto("/");
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("늦게 만들어질 대화의 글");
  await box(page).press("Enter");
  await seen.p;
  await openFromSidebar(page, isMobile, other.id);
  go.open();
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(new RegExp(`/c/${other.id}$`));
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("held before the owner was known, and the conversation turns out deleted (404): the new-chat screen gives it back", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `읽기 전 삭제 ${tag()}`);
  const go = gate();
  await page.route(`**/api/conversations/${c.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await go.p;
    await route.fallback();
  });
  await page.goto(`/c/${c.id}`);
  await box(page).fill("읽기 전에 쓴 글 개암");
  await box(page).press("Enter");
  await expect(page.getByTestId("queued-send")).toContainText("읽기 전에 쓴 글 개암");
  expect(
    (await page.request.delete(`/api/conversations/${c.id}`, { headers: csrf(baseURL!) })).status(),
  ).toBe(200);
  go.open();
  await expect(page.getByText("대화를 열 수 없어요")).toBeVisible();
  await openNewChat(page, isMobile);
  await fromTray(page, "읽기 전에 쓴 글 개암", { noResend: true });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("unknown off screen, then its conversation deleted: the tray finds out — possibly stored, so 복사·버리기 only", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `미확인 뒤 피신 ${tag()}`);
  await page.goto("/");
  let lose = true;
  let target = "";
  await page.route(/\/api\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST" || !lose) return route.fallback();
    lose = false;
    target = new URL(route.request().url()).pathname.split("/")[3]!;
    await route.abort("connectionreset"); // never reached the server
  });
  await box(page).fill("미확인으로 남을 글 머루");
  await box(page).press("Enter");
  await expect(page.getByTestId("send-unknown")).toBeVisible();
  await openFromSidebar(page, isMobile, other.id);
  expect(
    (await page.request.delete(`/api/conversations/${target}`, { headers: csrf(baseURL!) })).status(),
  ).toBe(200);
  await openNewChat(page, isMobile);
  await copyOnlyInTray(page, "미확인으로 남을 글 머루");
  await expect(pendingRows(page)).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("RY7: a 409 account_mismatch locks at once; a sign-in answer from before it never unlocks — only a fresh one does", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  await expect(page.getByTestId("whoami")).toHaveText(SON.name);
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fallback();
  });
  let holdAuth = false;
  const heldAuth: Route[] = [];
  await page.route("**/api/auth/state", (route) => (holdAuth ? void heldAuth.push(route) : route.fallback()));
  await box(page).fill("아들의 글 앵두나무");
  await box(page).press("Enter");
  await seen.p;
  // A sign-in read started before the 409 (still the son's session): held.
  holdAuth = true;
  await page.waitForTimeout(5_500);
  await refocus(page);
  await expect.poll(() => heldAuth.length).toBeGreaterThan(0);
  const early = heldAuth.splice(0);
  // Another tab signs in as mom; the son's write is refused.
  await useAccount(page, MOM);
  go.open();
  const lock = page.getByTestId("auth-lock");
  await expect(lock).toBeVisible();
  for (const frame of await page.locator(".account-frame").all())
    await expect(frame).toHaveAttribute("inert", "");
  await expect(box(page)).toHaveValue("");
  // The early answer (the son, from before the 409) arrives: still locked, the text nowhere.
  for (const r of early) await r.fallback();
  await page.waitForTimeout(800);
  await expect(lock).toBeVisible();
  await expect(box(page)).toHaveValue("");
  await expect(page.getByText("아들의 글 앵두나무")).toHaveCount(0);
  // The fresh reads (mom's) answer: mom's screens, without the son's text.
  holdAuth = false;
  for (const r of heldAuth.splice(0)) await r.fallback();
  await expect(page.getByTestId("whoami")).toHaveText(MOM.name, { timeout: 10_000 });
  await expect(page.getByText("아들의 글 앵두나무")).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a shared reader's Enter held before the owner was known: never sent — in the tray with the reason", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "r8-owner");
  const viewer = await newMember(browser, baseURL!, "r8-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `공유 보류 ${tag()}`);
  expect(
    (
      await page.request.post(`/api/conversations/${conv.id}/shares`, {
        data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  const go = gate();
  await vpage.route(`**/api/conversations/${conv.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await go.p;
    await route.fallback();
  });
  let posts = 0;
  vpage.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${conv.id}/messages`)
      posts++;
  });
  await vpage.goto(`/c/${conv.id}`);
  await box(vpage).fill("읽기만 하는 사람의 글");
  await box(vpage).press("Enter");
  await expect(vpage.getByTestId("queued-send")).toBeVisible();
  go.open();
  const tray = vpage.getByTestId("send-tray");
  await expect(tray).toBeVisible();
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  await expect(tray.getByTestId("tray-item")).toContainText("권한이 없어요");
  // A reader's composer cannot send here: nothing is put into it (r10) — the message stays in the tray to copy.
  await expect(tray.getByTestId("tray-item").getByRole("button", { name: "입력창으로" })).toBeDisabled();
  await expect(tray.getByTestId("tray-item")).toContainText("읽기만 하는 사람의 글");
  expect(posts).toBe(0);
  await ctx.close();
});

test("held, then the screen left before the owner was known, and the conversation deleted: the tray has it", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `보류 중 떠난 곳 ${tag()}`);
  const c = await newConversation(page.request, baseURL!, `보류 중 지워질 ${tag()}`);
  // Every read of that conversation waits until it is deleted (whoever asks: its page, the tray).
  const go = gate();
  await page.route(`**/api/conversations/${c.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await go.p;
    await route.fallback();
  });
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${c.id}/messages`) posts++;
  });
  await page.goto(`/c/${c.id}`);
  await box(page).fill("떠나기 전 보류한 글");
  await box(page).press("Enter");
  await expect(page.getByTestId("queued-send")).toBeVisible();
  await openFromSidebar(page, isMobile, other.id);
  expect(
    (await page.request.delete(`/api/conversations/${c.id}`, { headers: csrf(baseURL!) })).status(),
  ).toBe(200);
  go.open();
  await refocus(page);
  await openNewChat(page, isMobile);
  await fromTray(page, "떠나기 전 보류한 글", { noResend: true });
  expect(posts).toBe(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("refused off screen, then deleted, then back on that conversation's address: nothing is consumed — the tray has it", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `잠깐 들른 ${tag()}`);
  const c = await openChat(page, baseURL!, "돌아올 지운 대화", true);
  const name = `o308-${tag()}`;
  const seen = gate();
  const go = gate();
  let first = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("돌아와도 남을 글");
  await box(page).press("Enter");
  await seen.p;
  expect(
    (
      await page.request.post(`/api/conversations/${c.id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  await openFromSidebar(page, isMobile, other.id);
  go.open(); // refused (409) while this tab is elsewhere
  await page.waitForTimeout(500);
  await releaseGate(page, baseURL!, name);
  await idle(page, c.id);
  expect(
    (await page.request.delete(`/api/conversations/${c.id}`, { headers: csrf(baseURL!) })).status(),
  ).toBe(200);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/c/${c.id}$`));
  await page.waitForTimeout(800);
  await openNewChat(page, isMobile);
  await fromTray(page, "돌아와도 남을 글");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("put back into a composer that then goes (its conversation found deleted): the tray shows it again", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `들렀다 갈 곳 ${tag()}`);
  const c = await openChat(page, baseURL!, "회수 뒤 지워질 대화", true);
  const name = `o308-${tag()}`;
  const seen = gate();
  const go = gate();
  let first = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("다시 넣었다가 남을 글");
  await box(page).press("Enter");
  await seen.p;
  expect(
    (
      await page.request.post(`/api/conversations/${c.id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  await openFromSidebar(page, isMobile, other.id);
  go.open(); // refused off screen: the tray
  await page.waitForTimeout(500);
  await releaseGate(page, baseURL!, name);
  await idle(page, c.id);
  // Back on it (cached), the conversation's read held; taken into its composer.
  const read = gate();
  await page.route(`**/api/conversations/${c.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await read.p;
    await route.fallback();
  });
  await openFromSidebar(page, isMobile, c.id);
  await fromTray(page, "다시 넣었다가 남을 글");
  // Deleted meanwhile: the read answers 404, the composer goes — the message shows in the tray again.
  expect(
    (await page.request.delete(`/api/conversations/${c.id}`, { headers: csrf(baseURL!) })).status(),
  ).toBe(200);
  read.open();
  await page.waitForTimeout(5_500);
  await refocus(page);
  await expect(page.getByText("대화를 열 수 없어요")).toBeVisible();
  await openNewChat(page, isMobile);
  await fromTray(page, "다시 넣었다가 남을 글", { noResend: true });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a 깊이 조사 question on its way: the tray cannot put anything into that composer, and its answer clears only what it took", async ({
  page,
  baseURL,
  isMobile,
}) => {
  // An account of its own (one 깊이 조사 job at a time per account).
  const who = await newMember(page.context().browser()!, baseURL!, "o308-research");
  await signIn(page, baseURL!, who);
  const a = await newConversation(page.request, baseURL!, `미확인 남길 곳 ${tag()}`);
  const b = await newConversation(page.request, baseURL!, `조사할 곳 ${tag()}`);
  // An unknown message of another conversation: in the tray while that one is not on screen.
  await page.goto(`/c/${a.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(a.title);
  let lose = true;
  await page.route(`**/api/conversations/${a.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !lose) return route.fallback();
    lose = false;
    await route.abort("connectionreset");
  });
  await box(page).fill("다른 대화의 미확인 글");
  await box(page).press("Enter");
  await expect(page.getByTestId("send-unknown")).toBeVisible();
  await openFromSidebar(page, isMobile, b.id);
  await expect(page.locator(".topbar .title")).toHaveText(b.title);
  const go = gate();
  await page.route(`**/api/conversations/${b.id}/research`, async (route) => {
    await go.p;
    await route.fallback();
  });
  await box(page).fill("깊이 조사할 질문");
  const asked = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${b.id}/research`,
  );
  await page.getByTestId("research-start").click();
  await box(page).fill("");
  const tray = page.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  const item = tray.getByTestId("tray-item").filter({ hasText: "다른 대화의 미확인 글" });
  await expect(item).toBeVisible();
  // Possibly stored (unknown): never put into a composer (r11) — and this composer could still be cleared anyway.
  await expect(item.getByRole("button", { name: "입력창으로" })).toHaveCount(0);
  await box(page).fill("나중에 쓴 글");
  go.open();
  expect((await asked).status()).toBe(201);
  await expect(page.getByTestId("research-card")).toBeVisible({ timeout: 15_000 });
  // Its answer cleared only what it took: what was typed since stays; the tray still has the other message.
  await expect(box(page)).toHaveValue("나중에 쓴 글");
  await expect(item).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("the opened tray never covers the composer or its send button, and stays under the sidebar drawer", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await useAccount(page, SON);
  const c = await openChat(page, baseURL!, "회수함 배치");
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.abort("connectionreset");
  });
  for (let i = 1; i <= 6; i++) {
    await box(page).fill(`배치 확인용 미확인 글 ${i}번 — 길게 써서 회수함 항목이 여러 줄을 차지하게 합니다`);
    await box(page).press("Enter");
    await expect(page.getByTestId("send-unknown")).toHaveCount(i);
  }
  await openNewChat(page, isMobile);
  const tray = page.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  await expect(tray.getByTestId("tray-item")).toHaveCount(6);
  /** Whether what a click at the middle of `sel` reaches is inside it (nothing on top of it). */
  const reachable = (sel: string) =>
    page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!hit && (el === hit || el.contains(hit));
    }, sel);
  for (const size of [
    { width: 375, height: 300 },
    { width: 667, height: 375 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await page.waitForTimeout(200);
    expect(await reachable(".composer textarea"), `입력창 ${size.width}×${size.height}`).toBe(true);
    expect(await reachable(".composer button.primary"), `보내기 ${size.width}×${size.height}`).toBe(true);
  }
  // The sidebar drawer (a modal on narrow screens) is above the tray.
  await page.setViewportSize({ width: 375, height: 667 });
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  expect(await reachable(".side input.search")).toBe(true);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("after a 409, the account's own read finds another account: the son's store is closed then — coming back to the son restores nothing", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  await expect(page.getByTestId("whoami")).toHaveText(SON.name);
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fallback();
  });
  let holdAuth = false;
  const heldAuth: Route[] = [];
  await page.route("**/api/auth/state", (route) => (holdAuth ? void heldAuth.push(route) : route.fallback()));
  await box(page).fill("아들의 글 살구나무");
  await box(page).press("Enter");
  await seen.p;
  holdAuth = true;
  // Another tab signs in as mom; the son's write is refused (409) — every sign-in read from here is mom's.
  await useAccount(page, MOM);
  const mom = await (await page.request.get("/api/auth/state")).text();
  go.open();
  await expect(page.getByTestId("auth-lock")).toBeVisible();
  await expect.poll(() => heldAuth.length).toBeGreaterThan(0);
  // The first read after the 409 answers: mom.
  await heldAuth.shift()!.fulfill({ status: 200, contentType: "application/json", body: mom });
  // Then the son is back (that tab signed in again) before the other reads answer.
  await useAccount(page, SON);
  const son = await (await page.request.get("/api/auth/state")).text();
  holdAuth = false;
  for (const r of heldAuth.splice(0))
    await r.fulfill({ status: 200, contentType: "application/json", body: son });
  await page.waitForTimeout(5_500);
  await refocus(page);
  await expect(page.getByTestId("whoami")).toHaveText(SON.name, { timeout: 10_000 });
  await expect(page.getByTestId("auth-lock")).toHaveCount(0);
  // The son's store went when mom was found: nothing of it comes back.
  await page.waitForTimeout(800);
  await expect(box(page)).toHaveValue("");
  await expect(page.getByText("아들의 글 살구나무")).toHaveCount(0);
  await expect(page.getByTestId("send-tray")).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/** The user rows of conversation `id` on the server with `text` (how many times it is stored). */
async function stored(page: Page, id: string, text: string) {
  const rows = (await (await page.request.get(`/api/conversations/${id}/messages`)).json()) as {
    items: { role: string }[];
  };
  return rows.items.filter((m) => m.role === "user" && JSON.stringify(m).includes(text)).length;
}

/** In conversation `c` on screen: `text` sent and refused (409 run_in_progress — a reply started by another tab). */
async function refuse(page: Page, baseURL: string, id: string, text: string, typedMeanwhile?: string) {
  const name = `o308-${tag()}`;
  const seen = gate();
  const go = gate();
  let first = true;
  const hold = async (route: Route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    seen.open();
    await go.p;
    await route.fallback();
  };
  await page.route(`**/api/conversations/${id}/messages`, hold);
  await box(page).fill(text);
  await box(page).press("Enter");
  await seen.p;
  expect(
    (
      await page.request.post(`/api/conversations/${id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL),
      })
    ).status(),
  ).toBe(201);
  if (typedMeanwhile) await box(page).fill(typedMeanwhile);
  go.open();
  if (typedMeanwhile) await expect(page.getByTestId("send-refused")).toBeVisible();
  else await expect(box(page)).toHaveValue(text);
  await releaseGate(page, baseURL, name);
  await idle(page, id);
  await page.unroute(`**/api/conversations/${id}/messages`, hold);
}

test("r10: put back by itself, then a 깊이 조사 question, emptied, something else sent: the first stays (tray)", async ({
  page,
  baseURL,
}) => {
  const who = await newMember(page.context().browser()!, baseURL!, "o308-r10a");
  await signIn(page, baseURL!, who);
  const c = await newConversation(page.request, baseURL!, `조사 뒤 비우기 ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  await refuse(page, baseURL!, c.id, "되돌아온 글 자두");
  // A 깊이 조사 question of it, refused in the end.
  const go = gate();
  await page.route(`**/api/conversations/${c.id}/research`, async (route) => {
    await go.p;
    await route.fulfill({ status: 409, json: { error: "run_in_progress" } });
  });
  await page.getByTestId("research-start").click();
  await box(page).fill("");
  // Emptied: the message is let go at once — in the tray.
  const tray = page.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  await expect(tray.getByTestId("tray-item").filter({ hasText: "되돌아온 글 자두" })).toBeVisible();
  await box(page).fill("다른 글 앵두");
  go.open();
  await expect(page.getByTestId("research-start")).toBeEnabled({ timeout: 15_000 });
  await box(page).press("Enter");
  await expect.poll(() => stored(page, c.id, "다른 글 앵두")).toBe(1);
  // Not taken along by that send: still in the tray, never written.
  await expect(tray.getByTestId("tray-item").filter({ hasText: "되돌아온 글 자두" })).toBeVisible();
  expect(await stored(page, c.id, "되돌아온 글 자두")).toBe(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("r10: a refused message offered beside the composer cannot be put in while its 깊이 조사 question is on its way", async ({
  page,
  baseURL,
}) => {
  const who = await newMember(page.context().browser()!, baseURL!, "o308-r10b");
  await signIn(page, baseURL!, who);
  const c = await newConversation(page.request, baseURL!, `조사 중 회수 ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  await refuse(page, baseURL!, c.id, "옆에 남은 글 머루", "조사할 질문 다래");
  const go = gate();
  await page.route(`**/api/conversations/${c.id}/research`, async (route) => {
    await go.p;
    await route.fallback();
  });
  await page.getByTestId("research-start").click();
  await box(page).fill("");
  const take = page.getByTestId("send-refused").getByRole("button", { name: "입력창으로" });
  await expect(take).toBeDisabled();
  go.open();
  await expect(page.getByTestId("research-card")).toBeVisible({ timeout: 15_000 });
  await expect(take).toBeEnabled();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("r11: written but its answer lost, seen from another conversation: never put into that composer — 다시 보내기 with its own key, stored once", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const other = await newConversation(page.request, baseURL!, `다른 대화 ${tag()}`);
  const c = await openChat(page, baseURL!, "같은 키로만 갈 곳", true);
  const keys: string[] = [];
  const statuses: number[] = [];
  let lose = true;
  let failReads = false;
  const failing = async (route: Route) =>
    failReads ? route.fulfill({ status: 500, json: { error: "internal" } }) : route.fallback();
  await page.route(`**/api/conversations/${c.id}/active-run`, failing);
  await page.route(
    (u) => u.pathname === `/api/conversations/${c.id}/messages`,
    async (route) => {
      if (route.request().method() === "GET") return failing(route);
      keys.push((await route.request().headerValue("idempotency-key")) ?? "");
      const response = await route.fetch();
      statuses.push(response.status());
      if (lose) {
        lose = false;
        failReads = true;
        return route.abort("connectionreset");
      }
      return route.fulfill({ response });
    },
  );
  let postsOther = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${other.id}/messages`)
      postsOther++;
  });
  await box(page).fill("저장됐지만 답을 잃은 글 오디");
  await box(page).press("Enter");
  await expect(page.getByTestId("send-unknown")).toBeVisible();
  await idle(page, c.id);
  await openFromSidebar(page, isMobile, other.id);
  await expect(page.locator(".topbar .title")).toHaveText(other.title);
  const tray = page.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  const item = tray.getByTestId("tray-item").filter({ hasText: "저장됐지만 답을 잃은 글 오디" });
  await expect(item.getByTestId("tray-status")).toHaveText("전송 여부를 확인하지 못했어요.");
  // Possibly stored: never into this (another conversation's) composer — no second message anywhere.
  await expect(item.getByRole("button", { name: "입력창으로" })).toHaveCount(0);
  failReads = false;
  await item.getByRole("button", { name: "다시 보내기" }).click();
  await expect.poll(() => statuses.length).toBe(2);
  expect(new Set(keys).size).toBe(1);
  expect(statuses).toEqual([201, 200]);
  await expect(item).toHaveCount(0);
  expect(await stored(page, c.id, "저장됐지만 답을 잃은 글 오디")).toBe(1);
  expect(await stored(page, other.id, "저장됐지만 답을 잃은 글 오디")).toBe(0);
  expect(postsOther).toBe(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("r10: a held message taken into another composer is not sent by itself when its owner is known", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const b = await newConversation(page.request, baseURL!, `옮겨 받을 곳 ${tag()}`);
  const a = await newConversation(page.request, baseURL!, `소유 확인 기다릴 곳 ${tag()}`);
  const go = gate();
  await page.route(`**/api/conversations/${a.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await go.p;
    await route.fallback();
  });
  let postsA = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${a.id}/messages`)
      postsA++;
  });
  await page.goto(`/c/${a.id}`);
  await box(page).fill("보류했다 옮긴 글 보리수");
  await box(page).press("Enter");
  await expect(page.getByTestId("queued-send")).toContainText("보류했다 옮긴 글 보리수");
  await openFromSidebar(page, isMobile, b.id);
  await expect(page.locator(".topbar .title")).toHaveText(b.title);
  await fromTray(page, "보류했다 옮긴 글 보리수");
  go.open();
  await page.waitForTimeout(1_500);
  await refocus(page);
  await page.waitForTimeout(1_000);
  expect(postsA).toBe(0);
  await box(page).press("Enter");
  await expect.poll(() => stored(page, b.id, "보류했다 옮긴 글 보리수")).toBe(1);
  expect(postsA).toBe(0);
  expect(await stored(page, a.id, "보류했다 옮긴 글 보리수")).toBe(0);
  await expect(page.getByTestId("tray-item").filter({ hasText: "보류했다 옮긴 글 보리수" })).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("r10: put into the new chat's composer while its conversation is made: it moves along, and sent there it leaves the tray", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await useAccount(page, SON);
  const x = await newConversation(page.request, baseURL!, `거절 남길 곳 ${tag()}`);
  await page.goto(`/c/${x.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(x.title);
  // Refused (409: another tab's reply) after this screen was left: in the tray, never stored.
  const name = `o308-${tag()}`;
  const sent = gate();
  const answer = gate();
  let firstPost = true;
  await page.route(`**/api/conversations/${x.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !firstPost) return route.fallback();
    firstPost = false;
    sent.open();
    await answer.p;
    await route.fallback();
  });
  await box(page).fill("넘겨질 글 블루베리");
  await box(page).press("Enter");
  await sent.p;
  expect(
    (
      await page.request.post(`/api/conversations/${x.id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  await openNewChat(page, isMobile);
  answer.open();
  await page.waitForTimeout(500);
  await releaseGate(page, baseURL!, name);
  await idle(page, x.id);
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(page).fill("새 대화 첫 글 라임");
  await box(page).press("Enter");
  await seen.p;
  await fromTray(page, "넘겨질 글 블루베리");
  go.open();
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  const id = new URL(page.url()).pathname.split("/")[2]!;
  // (The move is a transition: its own screen drawn — the thread with the first message — before typing there.)
  await expect(page.locator(".topbar .title")).not.toHaveText("새 대화");
  await expect(users(page).first()).toContainText("새 대화 첫 글 라임");
  await expect(box(page)).toHaveValue("넘겨질 글 블루베리");
  await box(page).press("Enter"); // queued until the first one's reply is done
  await expect.poll(() => stored(page, id, "넘겨질 글 블루베리"), { timeout: 20_000 }).toBe(1);
  await expect(page.getByTestId("tray-item").filter({ hasText: "넘겨질 글 블루베리" })).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(await stored(page, id, "넘겨질 글 블루베리")).toBe(1);
  expect(await stored(page, x.id, "넘겨질 글 블루베리")).toBe(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("r10: after a 409, a late sign-in answer of the closed account changes nothing once another account's screens are up", async ({
  page,
}) => {
  await useAccount(page, SON);
  await page.goto("/");
  await expect(page.getByTestId("whoami")).toHaveText(SON.name);
  const seen = gate();
  const go = gate();
  await page.route(/\/api\/conversations$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    seen.open();
    await go.p;
    await route.fallback();
  });
  let holdAuth = false;
  const heldAuth: Route[] = [];
  await page.route("**/api/auth/state", (route) => (holdAuth ? void heldAuth.push(route) : route.fallback()));
  await box(page).fill("아들의 글 모과");
  await box(page).press("Enter");
  await seen.p;
  holdAuth = true;
  await useAccount(page, MOM);
  const mom = await (await page.request.get("/api/auth/state")).text();
  go.open();
  await expect(page.getByTestId("auth-lock")).toBeVisible();
  await expect.poll(() => heldAuth.length).toBeGreaterThanOrEqual(2);
  // The page's own read answers first: the admin (signed in meanwhile) — the admin's screens.
  await useAccount(page, ADMIN);
  const admin = await (await page.request.get("/api/auth/state")).text();
  holdAuth = false;
  const [first, ...rest] = heldAuth.splice(0);
  for (const r of rest) await r.fulfill({ status: 200, contentType: "application/json", body: admin });
  await expect(page.getByTestId("whoami")).toHaveText(ADMIN.name, { timeout: 10_000 });
  // The son's own read (started at the 409) answers late, with mom: nothing changes.
  await first!.fulfill({ status: 200, contentType: "application/json", body: mom });
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId("whoami")).toHaveText(ADMIN.name);
  await expect(page.getByText("아들의 글 모과")).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("r10: a conversation read started before the tray was opened answers 200 late: no 다시 보내기 from it — only the latest read counts", async ({
  page,
  baseURL,
  isMobile,
}) => {
  const c = await openChat(page, baseURL!, "늦은 조회 뒤 지워질 곳");
  let lose = true;
  let posts = 0;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    posts++;
    if (!lose) return route.fallback();
    lose = false;
    await route.abort("connectionreset"); // never reached the server
  });
  await box(page).fill("늦은 조회의 미확인 글 개암");
  await box(page).press("Enter");
  await expect(page.getByTestId("send-unknown")).toBeVisible();
  // The tray's first read of it: answered by the server (200) at once, handed to the page only later.
  const fetched = gate();
  const late = gate();
  const latest = gate();
  let first = true;
  await page.route(`**/api/conversations/${c.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (first) {
      first = false;
      const response = await route.fetch();
      fetched.open();
      await late.p;
      return route.fulfill({ response });
    }
    await latest.p;
    await route.fallback();
  });
  await openNewChat(page, isMobile);
  await fetched.p;
  expect(
    (await page.request.delete(`/api/conversations/${c.id}`, { headers: csrf(baseURL!) })).status(),
  ).toBe(200);
  const tray = page.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  const item = tray.getByTestId("tray-item").filter({ hasText: "늦은 조회의 미확인 글 개암" });
  await expect(item).toBeVisible();
  late.open(); // the old 200 arrives while the read started on opening is still on its way
  await page.waitForTimeout(1_000);
  await expect(item.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
  latest.open(); // 404: deleted
  await expect(item).toContainText("대화가 지워졌어요.");
  await expect(item.getByRole("button", { name: "다시 보내기" })).toHaveCount(0);
  expect(posts).toBe(1);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("r11: a refused message taken by a 깊이 조사 question, the screen left before it is answered: put nowhere meanwhile, gone once asked — stored once", async ({
  page,
  baseURL,
  isMobile,
}) => {
  const who = await newMember(page.context().browser()!, baseURL!, "o308-r11r");
  await signIn(page, baseURL!, who);
  const other = await newConversation(page.request, baseURL!, `잠깐 갈 곳 ${tag()}`);
  const c = await newConversation(page.request, baseURL!, `조사로 보낼 곳 ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  await refuse(page, baseURL!, c.id, "조사로 넘길 글 유자");
  const go = gate();
  await page.route(`**/api/conversations/${c.id}/research`, async (route) => {
    await go.p;
    await route.fallback();
  });
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${c.id}/messages`) posts++;
  });
  await page.getByTestId("research-start").click();
  await openFromSidebar(page, isMobile, other.id);
  await expect(page.locator(".topbar .title")).toHaveText(other.title);
  const tray = page.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  const item = tray.getByTestId("tray-item").filter({ hasText: "조사로 넘길 글 유자" });
  await expect(item.getByTestId("tray-status")).toHaveText("깊이 조사 질문으로 보내는 중…");
  await expect(item.getByRole("button", { name: "입력창으로" })).toHaveCount(0);
  go.open();
  // Asked: done with — nowhere to send it from again.
  await expect(item).toHaveCount(0, { timeout: 15_000 });
  await openFromSidebar(page, isMobile, c.id);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  await expect(box(page)).toHaveValue("");
  await expect.poll(() => stored(page, c.id, "조사로 넘길 글 유자")).toBe(1);
  expect(posts).toBe(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test(
  "r11: uncertain for life — its same-key retry refused (503) stays unknown, never put back into the composer; the next retry: stored once",
  { tag: "@slow" },
  async ({ page, baseURL }) => {
    // About a second, but it once stopped at the 30 s limit (a mobile run; the same order of reads makes it stop —
    // #325, now waited for in `openChat`): a test that went over 20 s runs with the slow ones, within a limit of its
    // own (T6, #377).
    test.setTimeout(30_000);
    const c = await openChat(page, baseURL!, "503 뒤에도 같은 키");
    const keys: string[] = [];
    const statuses: number[] = [];
    let n = 0;
    let failReads = false;
    const failing = async (route: Route) =>
      failReads ? route.fulfill({ status: 500, json: { error: "internal" } }) : route.fallback();
    await page.route(`**/api/conversations/${c.id}/active-run`, failing);
    await page.route(
      (u) => u.pathname === `/api/conversations/${c.id}/messages`,
      async (route) => {
        if (route.request().method() === "GET") return failing(route);
        keys.push((await route.request().headerValue("idempotency-key")) ?? "");
        n++;
        if (n === 2) {
          statuses.push(503);
          return route.fulfill({ status: 503, json: { error: "shutting_down" } });
        }
        const response = await route.fetch();
        statuses.push(response.status());
        if (n === 1) {
          failReads = true;
          return route.abort("connectionreset"); // written, its answer lost
        }
        failReads = false;
        return route.fulfill({ response });
      },
    );
    await box(page).fill("한 번만 저장될 글 산수유");
    await box(page).press("Enter");
    const unknown = page.getByTestId("send-unknown");
    await expect(unknown).toBeVisible();
    await idle(page, c.id);
    await unknown.getByRole("button", { name: "다시 보내기" }).click();
    await expect.poll(() => statuses.length).toBe(2);
    // Refused this time (503), but it may be stored: still unknown, the composer stays empty.
    await expect(unknown).toBeVisible();
    await expect(page.getByTestId("send-refused")).toHaveCount(0);
    await expect(box(page)).toHaveValue("");
    await unknown.getByRole("button", { name: "다시 보내기" }).click();
    await expect.poll(() => statuses.length).toBe(3);
    expect(new Set(keys).size).toBe(1);
    expect(statuses).toEqual([201, 503, 200]);
    expect(await stored(page, c.id, "한 번만 저장될 글 산수유")).toBe(1);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  },
);

test("r11: a held Enter, then the screen left, the conversation found shared (200, not owned): kept in the tray with the reason, never sent", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const owner = await newMember(browser, baseURL!, "r11-owner");
  const viewer = await newMember(browser, baseURL!, "r11-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `화면 밖 공유 보류 ${tag()}`);
  expect(
    (
      await page.request.post(`/api/conversations/${conv.id}/shares`, {
        data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  const ctx = await browser.newContext({
    baseURL: baseURL!,
    ...(isMobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}),
  });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  const go = gate();
  await vpage.route(`**/api/conversations/${conv.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await go.p;
    await route.fallback();
  });
  let posts = 0;
  vpage.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${conv.id}/messages`)
      posts++;
  });
  await vpage.goto(`/c/${conv.id}`);
  await box(vpage).fill("화면 밖 독자의 글");
  await box(vpage).press("Enter");
  await expect(vpage.getByTestId("queued-send")).toBeVisible();
  // Left before the owner is known: the tray looks it up (200, not this account's).
  await openNewChat(vpage, isMobile);
  go.open();
  const tray = vpage.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  const item = tray.getByTestId("tray-item").filter({ hasText: "화면 밖 독자의 글" });
  await expect(item).toContainText("권한이 없어요");
  await page.waitForTimeout(500);
  expect(posts).toBe(0);
  await ctx.close();
});

test("r11: a conversation's composer takes nothing from the tray until it is known to be this account's", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  const b = await newConversation(page.request, baseURL!, `확인 전 회수 금지 ${tag()}`);
  const c = await openChat(page, baseURL!, "거절 남길 곳", true);
  const name = `o308-${tag()}`;
  const sent = gate();
  const answer = gate();
  let first = true;
  await page.route(`**/api/conversations/${c.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !first) return route.fallback();
    first = false;
    sent.open();
    await answer.p;
    await route.fallback();
  });
  await box(page).fill("확인 뒤에만 들어갈 글 탱자");
  await box(page).press("Enter");
  await sent.p;
  expect(
    (
      await page.request.post(`/api/conversations/${c.id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  // b's read held: its owner not known yet.
  const read = gate();
  await page.route(`**/api/conversations/${b.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await read.p;
    await route.fallback();
  });
  await openFromSidebar(page, isMobile, b.id);
  answer.open(); // refused off screen: the tray
  await releaseGate(page, baseURL!, name);
  const tray = page.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  const take = tray
    .getByTestId("tray-item")
    .filter({ hasText: "확인 뒤에만 들어갈 글 탱자" })
    .getByRole("button", { name: "입력창으로" });
  await expect(take).toBeDisabled();
  read.open();
  await expect(page.locator(".topbar .title")).toHaveText(b.title);
  await expect(take).toBeEnabled();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("r12: a refused message asked as a 깊이 조사 question, its answer lost: the composer's unchanged text is not sent again — stored once", async ({
  page,
  baseURL,
}) => {
  const who = await newMember(page.context().browser()!, baseURL!, "o308-r12a");
  await signIn(page, baseURL!, who);
  const c = await newConversation(page.request, baseURL!, `조사 응답 유실 ${tag()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  await refuse(page, baseURL!, c.id, "조사 응답을 잃을 글 비파");
  let researches = 0;
  await page.route(`**/api/conversations/${c.id}/research`, async (route) => {
    researches++;
    await route.fetch(); // asked (stored), its answer lost
    await route.abort("connectionreset");
  });
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${c.id}/messages`) posts++;
  });
  await page.getByTestId("research-start").click();
  const notice = page.getByTestId("research-maybe-asked");
  await expect(notice).toBeVisible();
  await expect(box(page)).toHaveValue("조사 응답을 잃을 글 비파");
  // Unchanged: neither Enter nor 깊이 조사 sends it again.
  await box(page).press("Enter");
  await page.getByTestId("research-start").click();
  await page.waitForTimeout(800);
  expect(posts).toBe(0);
  expect(researches).toBe(1);
  expect(await stored(page, c.id, "조사 응답을 잃을 글 비파")).toBe(1);
  // 버리기: the composer is free again.
  await notice.getByRole("button", { name: "버리기" }).click();
  await expect(box(page)).toHaveValue("");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("r12: a held Enter cancelled, then the conversation found shared (not this account's): on this very screen, in the tray with the reason", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "r12-owner");
  const viewer = await newMember(browser, baseURL!, "r12-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `취소 뒤 공유 확인 ${tag()}`);
  expect(
    (
      await page.request.post(`/api/conversations/${conv.id}/shares`, {
        data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  const go = gate();
  await vpage.route(`**/api/conversations/${conv.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await go.p;
    await route.fallback();
  });
  let posts = 0;
  vpage.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${conv.id}/messages`)
      posts++;
  });
  await vpage.goto(`/c/${conv.id}`);
  await box(vpage).fill("취소한 독자의 글 구아바");
  await box(vpage).press("Enter");
  const queued = vpage.getByTestId("queued-send");
  await expect(queued).toBeVisible();
  await queued.getByRole("button", { name: "취소" }).click();
  go.open();
  const tray = vpage.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  const item = tray.getByTestId("tray-item").filter({ hasText: "취소한 독자의 글 구아바" });
  await expect(item).toContainText("권한이 없어요");
  await expect(item.getByRole("button", { name: "복사" })).toBeVisible();
  await expect(item.getByRole("button", { name: "버리기" })).toBeVisible();
  await expect(vpage.getByTestId("send-refused")).toHaveCount(0);
  await vpage.waitForTimeout(300);
  expect(posts).toBe(0);
  await ctx.close();
});

test("r12: a 깊이 조사 question from the new chat failing before its request (the conversation not made): the message it took is refused as it was", async ({
  page,
  baseURL,
  isMobile,
}) => {
  const who = await newMember(page.context().browser()!, baseURL!, "o308-r12c");
  await signIn(page, baseURL!, who);
  const x = await newConversation(page.request, baseURL!, `거절 남길 곳 ${tag()}`);
  await page.goto(`/c/${x.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(x.title);
  const name = `o308-${tag()}`;
  const sent = gate();
  const answer = gate();
  let firstPost = true;
  await page.route(`**/api/conversations/${x.id}/messages`, async (route) => {
    if (route.request().method() !== "POST" || !firstPost) return route.fallback();
    firstPost = false;
    sent.open();
    await answer.p;
    await route.fallback();
  });
  await box(page).fill("조사 전 실패할 글 살구");
  await box(page).press("Enter");
  await sent.p;
  expect(
    (
      await page.request.post(`/api/conversations/${x.id}/messages`, {
        data: { text: `/gate ${name}` },
        headers: csrf(baseURL!),
      })
    ).status(),
  ).toBe(201);
  await openNewChat(page, isMobile);
  answer.open();
  await page.waitForTimeout(500);
  await releaseGate(page, baseURL!, name);
  await idle(page, x.id);
  await fromTray(page, "조사 전 실패할 글 살구");
  let researches = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/research$/.test(new URL(r.url()).pathname)) researches++;
  });
  await page.route(/\/api\/conversations$/, async (route) =>
    route.request().method() === "POST" ? route.abort("connectionreset") : route.fallback(),
  );
  await page.getByTestId("research-start").click();
  await expect(page.getByTestId("research-start")).toBeEnabled();
  await page.waitForTimeout(500);
  expect(researches).toBe(0);
  await expect(page.getByTestId("research-maybe-asked")).toHaveCount(0);
  // Nothing asked: emptied, it is in the tray as it was — into a composer again.
  await box(page).fill("");
  const tray = page.getByTestId("send-tray");
  const item = tray.getByTestId("tray-item").filter({ hasText: "조사 전 실패할 글 살구" });
  await expect(item.getByTestId("tray-status")).not.toContainText("깊이 조사");
  await expect(item.getByRole("button", { name: "입력창으로" })).toBeEnabled();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/** A context of `who`'s own, the size of this project's (a reader's screen beside the owner's). */
async function otherContext(browser: Browser, baseURL: string, isMobile: boolean) {
  return browser.newContext({
    baseURL,
    ...(isMobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}),
  });
}

/** A conversation of `owner` shared (live) with `viewer`. */
async function sharedWith(page: Page, baseURL: string, viewerId: string, title: string) {
  const conv = await newConversation(page.request, baseURL, `${title} ${tag()}`);
  expect(
    (
      await page.request.post(`/api/conversations/${conv.id}/shares`, {
        data: { target: { audience: "users", userIds: [viewerId] }, mode: "live" },
        headers: csrf(baseURL),
      })
    ).status(),
  ).toBe(201);
  return conv;
}

test("r13: a shared reader's Enter (the owner known): nothing optimistic — the text stays, read-only, while it is asked; refused (403): still there — one POST, nothing stored", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const owner = await newMember(browser, baseURL!, "r13-owner");
  const viewer = await newMember(browser, baseURL!, "r13-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await sharedWith(page, baseURL!, viewer.id, "독자 제출");
  const ctx = await otherContext(browser, baseURL!, isMobile);
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/c/${conv.id}`);
  await expect(vpage.locator(".topbar .title")).toContainText(conv.title);
  const seen = gate();
  const go = gate();
  let posts = 0;
  await vpage.route(`**/api/conversations/${conv.id}/messages`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    posts++;
    seen.open();
    await go.p;
    await route.fallback();
  });
  await box(vpage).fill("독자가 보낸 글 자몽");
  await box(vpage).press("Enter");
  await seen.p;
  // Nothing left the composer: the text stays, and cannot be changed nor sent again while it is asked.
  await expect(box(vpage)).toHaveValue("독자가 보낸 글 자몽");
  await expect(box(vpage)).not.toBeEditable();
  await box(vpage).press("x");
  await box(vpage).press("Enter");
  await expect(box(vpage)).toHaveValue("독자가 보낸 글 자몽");
  await expect(pendingRows(vpage)).toHaveCount(0);
  go.open();
  await expect(vpage.getByRole("alert").filter({ hasText: "권한이 없어요" })).toBeVisible();
  await expect(box(vpage)).toHaveValue("독자가 보낸 글 자몽");
  await expect(box(vpage)).toBeEditable();
  await vpage.waitForTimeout(500);
  expect(posts).toBe(1);
  expect(await stored(page, conv.id, "독자가 보낸 글 자몽")).toBe(0);
  await ctx.close();
});

test("r13: new chat — its settings answered late while its conversation is deleted here: never moved there; nothing sent — refused, into the composer again", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  await page.goto("/");
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "설정뒤삭제.txt", mimeType: "text/plain", buffer: Buffer.from("s") }]);
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  // The chip changed after the file made the conversation: a settings PUT — done by the server, its answer held.
  const chip = page.locator("#runtime-chip");
  await expect(chip).toContainText("Claude Code · Opus 5.5");
  await chip.click();
  await page
    .getByRole("dialog", { name: "런타임·모델 선택" })
    .getByLabel("모델")
    .selectOption({ label: "Fake Small" });
  await expect(chip).toContainText("Fake Small");
  await page.keyboard.press("Escape");
  const seen = gate();
  const go = gate();
  let id = "";
  await page.route(/\/api\/conversations\/[^/]+\/settings$/, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    id = new URL(route.request().url()).pathname.split("/")[3]!;
    const response = await route.fetch();
    seen.open();
    await go.p;
    await route.fulfill({ response });
  });
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && /^\/api\/conversations\/[^/]+\/messages$/.test(new URL(r.url()).pathname))
      posts++;
  });
  await box(page).fill("설정 뒤 지워질 대화의 글");
  await box(page).press("Enter");
  await seen.p;
  // Deleted from its menu here (the sidebar) before the settings' answer arrives.
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  page.once("dialog", (d) => void d.accept());
  await page
    .locator(".conv")
    .filter({ has: page.locator(`a[href="/c/${id}"]`) })
    .getByRole("button", { name: /메뉴$/ })
    .click();
  await page.getByRole("menuitem", { name: "삭제" }).click();
  await expect(page.locator(`a[href="/c/${id}"]`)).toHaveCount(0);
  const close = page.getByRole("button", { name: "메뉴 닫기" });
  if (isMobile && (await close.isVisible())) await close.click();
  go.open();
  await page.waitForTimeout(800);
  // Never moved to the deleted address; nothing sent; back into this composer from the tray.
  await expect(page).toHaveURL(/\/$/);
  await fromTray(page, "설정 뒤 지워질 대화의 글", { noResend: true });
  expect(posts).toBe(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

for (const where of ["composer", "tray"] as const)
  test(`r13: a 깊이 조사 question whose outcome is unknown, thrown away (${where}): the guard and the tray's row go together — the same text goes afresh, once`, async ({
    page,
    baseURL,
  }) => {
    const who = await newMember(page.context().browser()!, baseURL!, `o308-r13-${where}`);
    await signIn(page, baseURL!, who);
    const c = await newConversation(page.request, baseURL!, `조사 버리기 ${tag()}`);
    await page.goto(`/c/${c.id}`);
    await expect(page.locator(".topbar .title")).toHaveText(c.title);
    const text = `버리고 다시 쓸 글 ${where}`;
    await refuse(page, baseURL!, c.id, text);
    // The question never reaches the server: its outcome unknown all the same.
    await page.route(`**/api/conversations/${c.id}/research`, (route) => route.abort("connectionreset"));
    await page.getByTestId("research-start").click();
    const notice = page.getByTestId("research-maybe-asked");
    await expect(notice).toBeVisible();
    const tray = page.getByTestId("send-tray");
    await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
    const item = tray.getByTestId("tray-item").filter({ hasText: text });
    await expect(item.getByTestId("tray-status")).toHaveText(
      "깊이 조사 질문으로 보냈는지 확인하지 못했어요.",
    );
    // Kept as long as it is not thrown away: Enter sends nothing.
    await box(page).press("Enter");
    await page.waitForTimeout(300);
    expect(await stored(page, c.id, text)).toBe(0);
    if (where === "composer") {
      await notice.getByRole("button", { name: "버리기" }).click();
      await expect(box(page)).toHaveValue("");
      await box(page).fill(text);
    } else await item.getByRole("button", { name: "버리기" }).click();
    await expect(notice).toHaveCount(0);
    await expect(item).toHaveCount(0);
    await expect(box(page)).toHaveValue(text);
    await box(page).press("Enter");
    await expect.poll(() => stored(page, c.id, text)).toBe(1);
    await expect(reply(page)).toHaveAttribute("data-status", "complete");
    expect(await stored(page, c.id, text)).toBe(1);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

test("r13: a held Enter cancelled, the screen left, then the conversation found shared: the tray gives the reason", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const owner = await newMember(browser, baseURL!, "r13c-owner");
  const viewer = await newMember(browser, baseURL!, "r13c-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await sharedWith(page, baseURL!, viewer.id, "떠난 뒤 공유 확인");
  const ctx = await otherContext(browser, baseURL!, isMobile);
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  const go = gate();
  await vpage.route(`**/api/conversations/${conv.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await go.p;
    await route.fallback();
  });
  let posts = 0;
  vpage.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${conv.id}/messages`)
      posts++;
  });
  await vpage.goto(`/c/${conv.id}`);
  await box(vpage).fill("취소하고 떠난 글 모과");
  await box(vpage).press("Enter");
  const queued = vpage.getByTestId("queued-send");
  await expect(queued).toBeVisible();
  await queued.getByRole("button", { name: "취소" }).click();
  await openNewChat(vpage, isMobile);
  go.open();
  const tray = vpage.getByTestId("send-tray");
  await tray.getByRole("button", { name: /보내지 못한 글/ }).click();
  const item = tray.getByTestId("tray-item").filter({ hasText: "취소하고 떠난 글 모과" });
  await expect(item.getByTestId("tray-status")).toHaveText("권한이 없어요.");
  await vpage.waitForTimeout(300);
  expect(posts).toBe(0);
  await ctx.close();
});

test("r14: new chat — the conversation a file made, its chip removed and that conversation deleted here: the next send makes a new one, stored once there; nothing goes to the deleted one", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await ownAccount(page, baseURL!, "o308-side");
  await page.goto("/");
  const made = page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/conversations",
  );
  await page
    .getByTestId("file-input")
    .setInputFiles([{ name: "지울첨부.txt", mimeType: "text/plain", buffer: Buffer.from("x") }]);
  const x = ((await (await made).json()) as { id: string }).id;
  await expect(chips(page).first()).toHaveAttribute("data-status", "done");
  await page.getByRole("button", { name: "지울첨부.txt 빼기" }).click();
  await expect(chips(page)).toHaveCount(0);
  const visited: string[] = [];
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) visited.push(new URL(f.url()).pathname);
  });
  let postsX = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/conversations/${x}/messages`) postsX++;
  });
  // Deleted from its menu here, with nothing sent to it.
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  page.once("dialog", (d) => void d.accept());
  await page
    .locator(".conv")
    .filter({ has: page.locator(`a[href="/c/${x}"]`) })
    .getByRole("button", { name: /메뉴$/ })
    .click();
  await page.getByRole("menuitem", { name: "삭제" }).click();
  await expect(page.locator(`a[href="/c/${x}"]`)).toHaveCount(0);
  const close = page.getByRole("button", { name: "메뉴 닫기" });
  if (isMobile && (await close.isVisible())) await close.click();
  await box(page).fill("새로 만들 대화의 첫 글");
  await box(page).press("Enter");
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  const id = new URL(page.url()).pathname.split("/")[2]!;
  expect(id).not.toBe(x);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  expect(await stored(page, id, "새로 만들 대화의 첫 글")).toBe(1);
  expect(postsX).toBe(0);
  expect(visited.filter((v) => v === `/c/${x}`)).toEqual([]);
  await expect(page.getByTestId("tray-item")).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
