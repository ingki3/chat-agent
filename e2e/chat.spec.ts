import { expect, test, type Page } from "@playwright/test";
import { SON, csrf, newConversation, useAccount } from "./helpers.js";
import { scrollUp, still } from "./thread-follow-helpers.js";

/** Chat screen (#14) against FakeRuntime: see apps/server/src/runtime/fake.ts for the `/…` commands. */

async function openChat(page: Page, baseURL: string, title: string) {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL, `${title} ${Date.now()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  return c;
}

async function send(page: Page, text: string) {
  await page.getByLabel("메시지 입력").fill(text);
  await page.getByLabel("메시지 입력").press("Enter");
}

const reply = (page: Page) => page.getByTestId("assistant").last();

test("send → streaming → stop → regenerate → edit and send again", async ({ page, baseURL }) => {
  await openChat(page, baseURL!, "흐름");
  await send(page, "/long 40");
  await expect(reply(page)).toHaveAttribute("data-status", "streaming");
  await expect(reply(page)).toContainText("단어3");
  await expect(page.getByRole("status").filter({ hasText: "응답 생성 중" })).toBeVisible();
  // While a reply is being written there is nothing to regenerate or edit.
  await expect(page.getByRole("button", { name: "✎ 수정" })).toHaveCount(0);
  await page.getByRole("button", { name: "■ 중지" }).click();
  await expect(reply(page)).toHaveAttribute("data-status", "stopped");
  await expect(reply(page).getByText("중지됨")).toBeVisible();
  await expect(reply(page)).not.toContainText("단어40");

  await reply(page).getByRole("button", { name: "↻ 다시 생성" }).click();
  await expect(reply(page)).toHaveAttribute("data-status", "streaming");
  await expect(reply(page)).toContainText("단어40", { timeout: 15_000 });
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(page.getByTestId("assistant")).toHaveCount(1); // replaced, not added

  await page.getByTestId("user-message").getByRole("button", { name: "✎ 수정" }).click();
  await page.getByLabel("메시지 수정").fill("고친 질문 포도");
  await page.getByRole("button", { name: "다시 보내기" }).click();
  await expect(reply(page)).toContainText("고친 질문 포도");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(page.getByTestId("user-message")).toHaveCount(1);
  await expect(page.getByTestId("user-message")).toHaveText(/고친 질문 포도/);
  await expect(page.getByTestId("thread")).not.toContainText("/long 40");
  // Still the same after a reload (it is the server's history, not just the screen).
  await page.reload();
  await expect(page.getByTestId("user-message")).toHaveText(/고친 질문 포도/);
  await expect(page.getByTestId("assistant")).toHaveCount(1);
});

test("an answer another window wrote after is not made again; what is being typed stays (#600)", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "다른 창");
  await send(page, "첫 질문");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  const mine = page.getByTestId("user-message");
  await mine.getByRole("button", { name: "✎ 수정" }).click();
  await page.getByLabel("메시지 수정").fill("고치던 글");
  await page.getByLabel("메시지 입력").fill("쓰던 글");
  const other = await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: "다른 창에서 보낸 말" },
    headers: csrf(baseURL!),
  });
  expect(other.status()).toBe(201);
  const running = async () =>
    ((await (await page.request.get(`/api/conversations/${c.id}/active-run`)).json()) as { run: unknown })
      .run;
  await expect.poll(running).toBeNull();
  const refused = page.waitForResponse((r) => r.url().endsWith("/regenerate"));
  await page.getByRole("button", { name: "↻ 다시 생성" }).click();
  expect((await refused).status()).toBe(409);
  await expect(page.getByRole("alert")).toHaveText(
    "이 답변 뒤에 새 메시지가 있어 다시 생성하지 않았어요. 화면을 새로 고치면 보여요.",
  );
  await expect(page.getByLabel("메시지 수정")).toHaveValue("고치던 글");
  await expect(page.getByLabel("메시지 입력")).toHaveValue("쓰던 글");
  await page.reload();
  await expect(mine).toHaveCount(2);
  await expect(mine.last()).toHaveText(/다른 창에서 보낸 말/);
  await expect(reply(page).getByRole("button", { name: "↻ 다시 생성" })).toBeVisible();
});

test("a message is not changed while another window has written after it; loaded again, it is (#606)", async ({
  page,
  baseURL,
}) => {
  const c = await openChat(page, baseURL!, "다른 창에서 이어 씀");
  await send(page, "첫 질문");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  const mine = page.getByTestId("user-message");
  // The list read after the answer is in: the other window's message is not in it.
  await expect(mine.getByRole("button", { name: "✎ 수정" })).toBeVisible();
  const change = async (text: string) => {
    await mine.first().getByRole("button", { name: "✎ 수정" }).click();
    await page.getByLabel("메시지 수정").fill(text);
    const answered = page.waitForResponse((r) => r.url().endsWith("/edit"));
    await page.getByRole("button", { name: "다시 보내기" }).click();
    return (await answered).status();
  };
  const other = await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: "다른 창에서 보낸 말" },
    headers: csrf(baseURL!),
  });
  expect(other.status()).toBe(201);
  const running = async () =>
    ((await (await page.request.get(`/api/conversations/${c.id}/active-run`)).json()) as { run: unknown })
      .run;
  await expect.poll(running).toBeNull();
  await page.getByLabel("메시지 입력").fill("쓰던 글");
  expect(await change("고치던 글")).toBe(409);
  await expect(page.getByRole("alert")).toHaveText(
    "이 메시지 뒤에 새 메시지가 있어 고치지 않았어요. 화면을 새로 고치면 보여요. 고치던 글과 입력창의 글은 없어지니 먼저 복사해 두세요.",
  );
  await expect(page.getByLabel("메시지 수정")).toHaveValue("고치던 글");
  await expect(page.getByLabel("메시지 입력")).toHaveValue("쓰던 글");
  await page.reload();
  await expect(mine).toHaveText([/첫 질문/, /다른 창에서 보낸 말/]);
  expect(await change("고친 질문")).toBe(200);
  await expect(mine).toHaveText([/고친 질문/]);
});

test("Enter sends, Shift+Enter starts a new line", async ({ page, baseURL }) => {
  await openChat(page, baseURL!, "엔터");
  const box = page.getByLabel("메시지 입력");
  await box.fill("첫 줄");
  await box.press("Shift+Enter");
  await box.pressSequentially("둘째 줄");
  await expect(box).toHaveValue("첫 줄\n둘째 줄");
  await expect(page.getByTestId("user-message")).toHaveCount(0);
  await box.press("Enter");
  await expect(page.getByTestId("user-message")).toHaveText(/첫 줄\s+둘째 줄/);
  await expect(box).toHaveValue("");
  // File attach is there (#22, e2e/files.spec.ts); the chip shows the defaults (nothing set: Opus 5.5, #19).
  await expect(page.getByRole("button", { name: "파일 첨부" })).toBeEnabled();
  await expect(page.locator("#runtime-chip")).toContainText("Claude Code · Opus 5.5");
});

test("markdown: table, highlighted code with copy, KaTeX, safe links; whole reply copy", async ({
  page,
  baseURL,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openChat(page, baseURL!, "마크다운");
  await send(page, "/md");
  const r = reply(page);
  await expect(r).toHaveAttribute("data-status", "complete");
  await expect(r.getByRole("heading", { name: "단진자 정리" })).toBeVisible();
  await expect(r.locator("table")).toContainText("주기 (s)");
  await expect(r.locator("td").filter({ hasText: "2.01" })).toHaveCSS("text-align", "right");
  await expect(r.locator(".katex").first()).toBeVisible();
  await expect(r.locator(".katex-display")).toHaveCount(1);
  await expect(r.locator("del")).toHaveText("취소선");
  const code = r.locator(".codeblk");
  await expect(code.locator(".ch")).toContainText("python");
  await expect(code.locator(".hljs-keyword").first()).toHaveText("import");
  await code.getByRole("button", { name: "코드 복사" }).click();
  await expect(code.getByRole("button", { name: "코드 복사" })).toHaveText("✓ 복사됨");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "import math\nprint(2 * math.pi * math.sqrt(1.0 / 9.8))",
  );
  const link = r.getByRole("link", { name: "참고 링크" });
  await expect(link).toHaveAttribute("href", "https://example.com/pendulum");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await r.getByRole("button", { name: "답변 복사" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("## 단진자 정리");
});

test("XSS payloads in a reply are shown as text and never run", async ({ page, baseURL }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await openChat(page, baseURL!, "XSS");
  await send(page, "/xss");
  const r = reply(page);
  await expect(r).toHaveAttribute("data-status", "complete");
  await expect(r).toContainText("끝");
  // The markdown renderer is a lazy chunk; until it loads the reply is plain text, where every check below would pass
  // without testing anything. Wait for the real render (a slow CI runner loads it late — #103).
  await expect(r.locator(".md.plain")).toHaveCount(0);
  await expect(r.locator(".katex").first()).toBeVisible();
  // The markup is visible as text …
  await expect(r).toContainText('<img src="x" onerror="window.__xss=1">');
  await expect(r).toContainText("<script>window.__xss=1</script>");
  // … and none of it became elements or live URLs.
  await expect(r.locator("script, img, iframe, [onerror], [onload]")).toHaveCount(0);
  expect(await r.locator("[href^='javascript' i], [src^='javascript' i]").count()).toBe(0);
  // The markdown link with a javascript: URL is not a link at all; clicking it does nothing.
  const bad = r.getByText("눌러 보세요");
  await expect(bad).toBeVisible();
  expect(await bad.evaluate((el) => el.closest("a"))).toBeNull();
  await bad.click();
  // \href in math renders as plain math, not a link. Click its visible rendering: getByText would find KaTeX's hidden
  // MathML <annotation>, which carries the TeX source, and never become clickable (#103).
  const math = r.locator(".katex", { hasText: "수식 링크" }).locator(".katex-html");
  await expect(math).toBeVisible();
  expect(await r.locator(".katex a").count()).toBe(0);
  await math.click();
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  expect(dialogs).toEqual([]);
});

test("tool progress line, then details with input and result; secret fields are hidden", async ({
  page,
  baseURL,
}) => {
  await openChat(page, baseURL!, "도구");
  await send(page, "/tool 2");
  const tools = reply(page).getByTestId("tools");
  await expect(tools.locator("summary")).toHaveText("⏳ slow_tool 실행 중…");
  await expect(reply(page)).toHaveAttribute("data-status", "complete", { timeout: 10_000 });
  await expect(tools.locator("summary")).toHaveText("도구 사용 1개 · slow_tool");
  await tools.locator("summary").click();
  await expect(tools.locator(".t")).toContainText('slow_tool{"ms":2000}');
  await expect(tools.locator(".t")).toContainText('→ {"ok":true}');
  await expect(reply(page)).toContainText("끝났어요.");

  await send(page, "/secrettool");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  const t2 = reply(page).getByTestId("tools");
  await t2.locator("summary").click();
  await expect(t2).toContainText("단진자 주기");
  await expect(t2).toContainText("[숨김]");
  await expect(page.getByTestId("thread")).not.toContainText(/sk-fake-secret-123|hunter2|tok-fake-456/);
});

test("usage limit: notice, error, and an offer to carry on with another runtime", async ({
  page,
  baseURL,
}) => {
  await openChat(page, baseURL!, "한도");
  await send(page, "/limit");
  const r = reply(page);
  await expect(r).toHaveAttribute("data-status", "error");
  await expect(r.getByTestId("notice")).toHaveText("사용 한도에 도달했어요 (가짜)");
  await expect(r.getByRole("alert")).toContainText("사용 한도에 도달했어요.");
  await r.getByRole("button", { name: "다른 런타임으로 이어가기" }).click();
  await expect(page.getByRole("dialog", { name: "런타임·모델 선택" })).toBeVisible();
  await page.keyboard.press("Escape");

  await send(page, "/error");
  await expect(reply(page)).toHaveAttribute("data-status", "error");
  await expect(reply(page).getByRole("alert")).toContainText("응답 중 오류가 났어요");
  await expect(reply(page).getByRole("button", { name: "↻ 다시 생성" })).toBeVisible();
  // After a reload the stream's text is gone, but the reply still says it failed.
  await page.reload();
  await expect(reply(page).getByRole("alert")).toContainText("응답이 끝나지 못했어요");
});

test("a dropped event stream shows that it is reconnecting, then carries on", async ({ page, baseURL }) => {
  await openChat(page, baseURL!, "재연결");
  let attempts = 0;
  await page.route("**/api/runs/*/events", (route) => (attempts++ === 0 ? route.abort() : route.continue()));
  await send(page, "/long 80");
  await expect(page.getByText("연결이 끊겼어요 — 다시 연결하는 중…")).toBeVisible();
  await expect(reply(page)).toContainText("단어80", { timeout: 15_000 });
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(page.getByText("연결이 끊겼어요 — 다시 연결하는 중…")).toHaveCount(0);
  expect(attempts).toBeGreaterThanOrEqual(2);
});

/** Reads the real event stream up to `count` events and returns them as text: a response cut mid-reply. */
async function partialStream(url: string, headers: Record<string, string>, count: number) {
  const ctrl = new AbortController();
  const res = await fetch(url, {
    headers: {
      cookie: headers.cookie ?? "",
      ...(headers["last-event-id"] ? { "last-event-id": headers["last-event-id"] } : {}),
    },
    signal: ctrl.signal,
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while ((text.match(/^id: /gm) ?? []).length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  ctrl.abort();
  return text.slice(0, text.lastIndexOf("\n\n") + 2); // whole frames only
}

test("a stream cut mid-reply is resumed; a refused retry is resubscribed from the last event seen", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  await openChat(page, baseURL!, "중간 단절");
  const requests: string[] = [];
  let lastServed = 0; // highest event id the page has been given
  await page.route("**/api/runs/*/events*", async (route) => {
    const req = route.request();
    requests.push(req.url());
    const n = requests.length;
    // 1st and 2nd connection: cut after 20 events; EventSource reconnects by itself (it sends Last-Event-ID,
    // which Playwright does not show us — the page skips anything replayed, see the next test).
    if (n <= 2) {
      const body = await partialStream(req.url(), await req.allHeaders(), 20);
      for (const m of body.matchAll(/^id: (\d+)$/gm)) lastServed = Math.max(lastServed, Number(m[1]));
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        body,
      });
    }
    // 3rd: the server refuses — an HTTP error closes the EventSource for good; the page must resubscribe.
    if (n === 3)
      return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"x"}' });
    return route.continue();
  });
  await send(page, "/long 120");
  await expect(page.getByText("연결이 끊겼어요 — 다시 연결하는 중…")).toBeVisible({ timeout: 10_000 });
  await expect(reply(page)).toHaveAttribute("data-status", "complete", { timeout: 30_000 });

  expect(requests.length).toBeGreaterThanOrEqual(4);
  expect(lastServed).toBeGreaterThan(0);
  // Our resubscribe asks for what comes after the last event the page saw.
  expect(new URL(requests[3]!).searchParams.get("lastEventId")).toBe(String(lastServed));
  await expect(reply(page)).toContainText("단어120");
  await expect(page.getByText("연결이 끊겼어요 — 다시 연결하는 중…")).toHaveCount(0);
});

test("the live reply has every word exactly once after a cut and a resubscribe", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(60_000);
  await openChat(page, baseURL!, "중복 없음");
  let n = 0;
  await page.route("**/api/runs/*/events*", async (route) => {
    const req = route.request();
    n++;
    if (n === 1)
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: await partialStream(req.url(), await req.allHeaders(), 30),
      });
    // 2nd: a replay that overlaps what the page already has (events 1–40 again): must not show twice.
    if (n === 2) {
      const { cookie = "" } = await req.allHeaders();
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: await partialStream(req.url().split("?")[0]!, { cookie }, 40),
      });
    }
    if (n === 3) return route.fulfill({ status: 503, body: "" });
    return route.continue();
  });
  await send(page, "/long 300");
  // Read while it is still streaming: this is the live state, rebuilt from the events (not the saved reply).
  await expect(reply(page)).toContainText("단어120", { timeout: 30_000 });
  await expect(reply(page)).toHaveAttribute("data-status", "streaming");
  const text = (await reply(page).locator(".md").first().textContent()) ?? "";
  const words = [...text.matchAll(/단어(\d+)/g)].map((m) => Number(m[1]));
  expect(words.length).toBeGreaterThanOrEqual(120);
  expect(words).toEqual(words.map((_, i) => i + 1));
  expect(n).toBeGreaterThanOrEqual(4);
  await page.getByRole("button", { name: "■ 중지" }).click();
  await expect(reply(page)).toHaveAttribute("data-status", "stopped");
});

/** Every subscription opens and then ends at once with nothing in it (and asks to retry quickly). */
const EMPTY_STREAM = {
  status: 200,
  headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
  body: "retry: 100\n\n",
};

test("a stream that keeps failing gives up (open without events does not reset the budget); 다시 연결 resumes", async ({
  page,
  baseURL,
}) => {
  await openChat(page, baseURL!, "연결 포기");
  let subscriptions = 0;
  await page.route("**/api/runs/*/events*", (route) => {
    subscriptions++;
    return route.fulfill(EMPTY_STREAM);
  });
  await send(page, "/long 120");
  const lostNotice = reply(page).getByText("연결이 끊겨 응답을 더 받아오지 못했어요", { exact: false });
  await expect(lostNotice).toBeVisible({ timeout: 15_000 });
  await expect(reply(page)).toHaveAttribute("data-status", "lost");
  const tried = subscriptions;
  expect(tried).toBeLessThanOrEqual(8); // the budget holds: no endless resubscribing
  await page.waitForTimeout(1500);
  expect(subscriptions).toBe(tried); // and nothing more after giving up
  // Not busy any more: the conversation can be edited, and the composer sends again.
  await expect(page.getByRole("button", { name: "✎ 수정" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "응답 생성 중" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(보내기|말하기)$/ })).toBeVisible();

  await page.unroute("**/api/runs/*/events*");
  await reply(page).getByRole("button", { name: "다시 연결" }).click();
  await expect(lostNotice).toHaveCount(0);
  await expect(reply(page)).toContainText("단어120", { timeout: 15_000 });
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  const words = [...((await reply(page).locator(".md").first().textContent()) ?? "").matchAll(/단어(\d+)/g)];
  expect(words.map((m) => Number(m[1]))).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
});

test("after giving up, the reply is shown once the run has ended — without 다시 연결", async ({
  page,
  baseURL,
}) => {
  await openChat(page, baseURL!, "포기 후 끝남");
  await page.route("**/api/runs/*/events*", (route) => route.fulfill(EMPTY_STREAM));
  await send(page, "/long 30");
  await expect(reply(page)).toHaveAttribute("data-status", "lost", { timeout: 15_000 });
  await expect(reply(page)).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  await expect(reply(page)).toContainText("단어30");
  await expect(reply(page).getByText("연결이 끊겨", { exact: false })).toHaveCount(0);
});

/** The latest reply's status in a messages response. */
const replyStatus = (body: unknown) =>
  (body as { items: { role: string; status: string }[] }).items.findLast((m) => m.role === "assistant")
    ?.status;
const UNFINISHED = ["pending", "streaming"];
/** The page's `active-run` answer that says no run is in progress. */
const noRunAnswer = (page: Page, conversationId?: string) =>
  page.waitForResponse(
    async (r) =>
      r.url().endsWith(conversationId ? `/conversations/${conversationId}/active-run` : "/active-run") &&
      r.ok() &&
      ((await r.json()) as { run: unknown }).run === null,
    {
      timeout: 20_000,
    },
  );

/** Lets a `/gate <name>` reply end (FakeRuntime): `/release <name>` sent in a conversation of its own. */
async function releaseGate(page: Page, baseURL: string, gate: string) {
  const c = await newConversation(page.request, baseURL, `gate ${gate}`);
  const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: `/release ${gate}` },
    headers: { ...csrf(baseURL), "Idempotency-Key": crypto.randomUUID() },
  });
  expect(r.ok()).toBe(true);
}

test("a reply that ends while the new conversation's first messages read is on its way ends complete (#103)", async ({
  page,
  baseURL,
}) => {
  // A new conversation opens as its run goes on; its first messages read is answered while the reply is certainly
  // unfinished (the run waits at a gate until the snapshot is taken), then held until the screen reads the messages
  // again after the run's `done`. That read must be a new one — not the held one joined (the reply then stayed
  // "streaming" for good: the citations e2e flake on a loaded CI runner).
  await useAccount(page, SON);
  const gate = crypto.randomUUID();
  let held: (() => void) | undefined;
  let first: string | undefined;
  let reads = 0;
  let captured = false;
  const capturedGate = (() => {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    return { p, open };
  })();
  await page.route("**/api/conversations/*/messages*", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    if (captured) {
      reads++;
      held?.();
      return route.continue();
    }
    const res = await route.fetch();
    const body: unknown = await res.json();
    // #308: the new chat opens its conversation as soon as it is made — a read from before its message was written
    // (no reply in it yet) is not the one this test is about.
    if (replyStatus(body) === undefined) return route.fulfill({ response: res, json: body });
    captured = true;
    reads++;
    first = replyStatus(body);
    capturedGate.open();
    await releaseGate(page, baseURL!, gate);
    // Released by the next read; without one (the bug), let go late so the stale answer shows.
    await new Promise<void>((r) => {
      held = r;
      setTimeout(r, 10_000);
    });
    await route.fulfill({ response: res, json: body });
  });
  await page.goto("/");
  await send(page, `/gate ${gate}`);
  await page.waitForURL(/\/c\/[^/]+$/);
  await capturedGate.p;
  expect(UNFINISHED).toContain(first);
  // #308: no "no run" answer is taken as the end (the new chat's own reads may say so before its message is sent):
  // the screen reads the messages again after the end — a new read, not the held one joined…
  await expect.poll(() => reads, { timeout: 20_000 }).toBeGreaterThan(1);
  // After the screen read that no run is in progress: the saved reply, complete.
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(reply(page)).toContainText("끝났어요");
});

test("opening a conversation as its run ends: messages read before the end, the run after it — ends complete (#103 review)", async ({
  page,
  baseURL,
}) => {
  // Not opened yet: the page loads only once the routes below are in place.
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `끝나는 순간 열기 ${Date.now()}`);
  const gate = crypto.randomUUID();
  const started = await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: `/gate ${gate}` },
    headers: { ...csrf(baseURL!), "Idempotency-Key": crypto.randomUUID() },
  });
  expect(started.ok()).toBe(true);
  const runId = ((await started.json()) as { run: { id: string } }).run.id;
  const runEnded = async () => {
    await expect
      .poll(
        async () =>
          ((await (await page.request.get(`/api/runs/${runId}`)).json()) as { endedAt: number | null })
            .endedAt,
        { timeout: 15_000 },
      )
      .not.toBeNull();
  };
  // The page's first messages read is answered before the end (the run waits at its gate), its first active-run read
  // after it: no stream is followed, so nothing else would read the messages again.
  let first: string | undefined;
  let snapshot!: () => void;
  const snapshotTaken = new Promise<void>((r) => (snapshot = r));
  let messageReads = 0;
  await page.route("**/api/conversations/*/messages*", async (route) => {
    if (route.request().method() !== "GET" || ++messageReads > 1) return route.continue();
    const res = await route.fetch();
    const body: unknown = await res.json();
    first = replyStatus(body);
    snapshot();
    await releaseGate(page, baseURL!, gate);
    await runEnded();
    await route.fulfill({ response: res, json: body });
  });
  let activeReads = 0;
  await page.route("**/api/conversations/*/active-run", async (route) => {
    if (++activeReads === 1) {
      await snapshotTaken;
      await runEnded();
    }
    await route.continue();
  });
  const ended = noRunAnswer(page);
  await page.goto(`/c/${c.id}`);
  await ended;
  expect(UNFINISHED).toContain(first);
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(reply(page)).toContainText("끝났어요");
  expect(messageReads).toBeGreaterThan(1);
});

test("a reply sent from another tab is found and followed even when the read after it still shows the previous reply (#103 review)", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `다른 탭 ${Date.now()}`);
  const post = (text: string) =>
    page.request.post(`/api/conversations/${c.id}/messages`, {
      data: { text },
      headers: { ...csrf(baseURL!), "Idempotency-Key": crypto.randomUUID() },
    });
  // A finished first reply, then "another tab" sends — its run waits at a gate.
  const first = await post("첫 질문");
  const firstRun = ((await first.json()) as { run: { id: string } }).run.id;
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/api/runs/${firstRun}`)).json()) as { endedAt: unknown }).endedAt,
    )
    .not.toBeNull();
  const gate = crypto.randomUUID();
  expect((await post(`/gate ${gate}`)).ok()).toBe(true);
  // The page reads the new reply as pending but the run as none (its read was answered before the send); the read
  // after that shows only the previous, finished reply (the new one not in it yet).
  let messageReads = 0;
  await page.route("**/api/conversations/*/messages*", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    if (++messageReads !== 2) return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { items: { role: string; status: string }[] };
    // Without the other tab's message and its unfinished reply.
    const isNew = (m: { role: string; status: string }) =>
      m.role === "assistant" ? m.status !== "complete" : JSON.stringify(m).includes(`/gate ${gate}`);
    const items = body.items.filter((m) => !isNew(m));
    await route.fulfill({ response: res, json: { ...body, items } });
  });
  let activeReads = 0;
  await page.route("**/api/conversations/*/active-run", (route) =>
    ++activeReads === 1 ? route.fulfill({ json: { run: null } }) : route.continue(),
  );
  const streams: string[] = [];
  page.on("request", (r) => {
    if (/\/api\/runs\/[^/]+\/events/.test(r.url())) streams.push(r.url());
  });
  await page.goto(`/c/${c.id}`);
  // The run is found by the settle's own read and followed: its stream is opened, ■ 중지 shows.
  await expect(page.getByRole("button", { name: "■ 중지" })).toBeVisible({ timeout: 15_000 });
  expect(messageReads).toBeGreaterThanOrEqual(2);
  // (The stream is opened by the effect after that render: its request may come a moment later.)
  await expect.poll(() => streams.length).toBeGreaterThan(0);
  await releaseGate(page, baseURL!, gate);
  await expect(reply(page)).toContainText("끝났어요");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
});

test("a slow first load of the messages (10.5 s) still shows them: only the settle loop's reads have a time limit (#103 review)", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL!, `느린 첫 읽기 ${Date.now()}`);
  const sent = await page.request.post(`/api/conversations/${c.id}/messages`, {
    data: { text: "느린 기록" },
    headers: { ...csrf(baseURL!), "Idempotency-Key": crypto.randomUUID() },
  });
  const runId = ((await sent.json()) as { run: { id: string } }).run.id;
  await expect
    .poll(
      async () =>
        ((await (await page.request.get(`/api/runs/${runId}`)).json()) as { endedAt: unknown }).endedAt,
    )
    .not.toBeNull();
  let reads = 0;
  await page.route("**/api/conversations/*/messages*", async (route) => {
    if (route.request().method() !== "GET" || ++reads > 1) return route.continue();
    const res = await route.fetch();
    await new Promise((r) => setTimeout(r, 10_500));
    await route.fulfill({ response: res }).catch(() => {});
  });
  await page.goto(`/c/${c.id}`);
  await expect(reply(page)).toContainText("느린 기록", { timeout: 20_000 });
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  expect(reads).toBe(1); // the one read, not cancelled and sent again
});

test.describe("markdown chunk", () => {
  // The service worker serves cached assets itself; block it so the failed request is really the network's.
  test.use({ serviceWorkers: "block" });
  test("if the markdown renderer cannot be loaded, the reply stays readable and can retry", async ({
    page,
    baseURL,
  }) => {
    let block = true;
    await page.route(/\/assets\/Markdown-[^/]+\.(js|css)$/, (route) =>
      block ? route.abort() : route.continue(),
    );
    await openChat(page, baseURL!, "청크 실패");
    await send(page, "/md");
    await expect(reply(page)).toHaveAttribute("data-status", "complete");
    await expect(reply(page)).toContainText("주기는 진폭이 작을 때"); // plain text, still there
    await expect(reply(page).getByText("서식을 불러오지 못해 글자만 보여드려요.")).toBeVisible();
    await expect(page.getByTestId("user-message")).toHaveCount(1); // the page itself did not crash
    block = false;
    await reply(page).getByRole("button", { name: "다시 시도" }).click();
    await expect(reply(page).locator(".katex").first()).toBeVisible();
    await expect(reply(page).locator("table")).toBeVisible();
    await expect(reply(page).getByText("서식을 불러오지 못해 글자만 보여드려요.")).toHaveCount(0);
  });
});

test("editing with the keyboard: Escape returns focus to ✎ 수정, sending moves it to the composer", async ({
  page,
  baseURL,
}) => {
  await openChat(page, baseURL!, "포커스");
  await send(page, "처음 질문");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  const edit = page.getByTestId("user-message").getByRole("button", { name: "✎ 수정" });
  await edit.focus();
  await page.keyboard.press("Enter");
  const box = page.getByLabel("메시지 수정");
  await expect(box).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(box).toHaveCount(0);
  await expect(edit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(box).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("고친 질문");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("메시지 입력")).toBeFocused();
  await expect(reply(page)).toContainText("고친 질문");
});

test("a changed message on its way takes no typing, no 취소 and no Esc until it is answered: refused, lost or taken (#570)", async ({
  page,
  baseURL,
}) => {
  await openChat(page, baseURL!, "수정 잠금");
  await send(page, "처음 질문");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  const asked: (() => void)[] = [];
  /** Answers the change on its way — once it is known to wait here. */
  const go = async () => {
    await expect.poll(() => asked.length).toBe(1);
    asked.pop()!();
  };
  let answer: "refused" | "lost" | "taken" = "refused";
  await page.route("**/api/conversations/*/messages/*/edit", async (route) => {
    const how = answer;
    await new Promise<void>((done) => asked.push(done));
    if (how === "taken") return route.fallback();
    if (how === "refused") return route.fulfill({ status: 409, json: { error: "conversation_busy" } });
    return route.abort("failed");
  });
  await page.getByTestId("user-message").getByRole("button", { name: "✎ 수정" }).click();
  const box = page.getByLabel("메시지 수정");
  await box.fill("고친 질문");
  for (const how of ["refused", "lost", "taken"] as const) {
    answer = how;
    await box.press("Enter");
    await expect(box).not.toBeEditable();
    await page.keyboard.type("더 쓴 글");
    await page.keyboard.press("Escape");
    await expect(box).toHaveValue("고친 질문");
    await expect(page.locator(".editbox").getByRole("button", { name: "취소" })).toBeDisabled();
    if (how === "taken") break;
    await go();
    await expect(box).toBeEditable();
    await expect(page.locator(".editbox").getByRole("alert")).toBeVisible();
    await expect(box).toHaveValue("고친 질문");
  }
  // Taken: closed with its new text, before the list is read again.
  const reads: (() => void)[] = [];
  const list = /\/api\/conversations\/[^/]+\/messages\?/;
  await page.route(list, async (route) => {
    await new Promise<void>((done) => reads.push(done));
    return route.fallback();
  });
  await go();
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  await expect(box).toHaveCount(0);
  await expect(page.getByTestId("user-message")).toHaveText(/고친 질문/);
  await expect(page.locator("#composer-input")).toBeFocused();
  await page.unroute(list);
  for (const done of reads) done();
  await expect(page.getByTestId("user-message")).toContainText("고친 질문");
  await expect(reply(page)).toContainText("고친 질문");
});

test("a changed message taken after the user went on: the focus stays where it is — another box, another conversation (#570)", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, SON);
  const other = await newConversation(page.request, baseURL!, `수정 뒤 옮긴 곳 ${Date.now()}`);
  await openChat(page, baseURL!, "수정 초점");
  for (const [i, text] of ["첫 질문", "둘째 질문"].entries()) {
    await send(page, text);
    await expect(page.getByTestId("assistant")).toHaveCount(i + 1);
    await expect(reply(page)).toHaveAttribute("data-status", "complete");
  }
  const asked: (() => void)[] = [];
  await page.route("**/api/conversations/*/messages/*/edit", async (route) => {
    await new Promise<void>((done) => asked.push(done));
    return route.fallback();
  });
  // Counts the answers the page is done with: the body read whole, then a new task — what the page does with a change
  // taken, the focus too, follows that read with no task in between.
  await page.evaluate(() => {
    const done = window as unknown as { __edits: number };
    done.__edits = 0;
    const text = Response.prototype.text;
    Response.prototype.text = async function (this: Response) {
      const body = await text.call(this);
      if (this.url.endsWith("/edit")) setTimeout(() => done.__edits++);
      return body;
    };
  });
  const edits = () => page.evaluate(() => (window as unknown as { __edits: number }).__edits);
  const go = async () => {
    await expect.poll(() => asked.length).toBe(1);
    const before = await edits();
    const answered = page.waitForResponse((r) => r.url().endsWith("/edit"));
    asked.pop()!();
    const answer = await answered;
    expect(answer.status()).toBe(200);
    await answer.finished();
    await expect.poll(edits).toBe(before + 1);
  };
  const messages = page.getByTestId("user-message");
  const box = (n: number) => messages.nth(n).getByLabel("메시지 수정");
  for (const n of [0, 1]) await messages.nth(n).getByRole("button", { name: "✎ 수정" }).click();
  await box(1).fill("고친 둘째");
  await box(1).press("Enter");
  await box(0).focus();
  await go();
  await expect(messages.nth(1)).toContainText("고친 둘째");
  await expect(reply(page)).toContainText("고친 둘째");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(box(0)).toBeFocused();
  // Now the first one, and on to another conversation before its answer.
  await box(0).fill("고친 첫째");
  await box(0).press("Enter");
  await expect.poll(() => asked.length).toBe(1);
  await page.evaluate((path) => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/c/${other.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(other.title);
  await expect(page.locator("#composer-input")).toBeEditable();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await go();
  await expect(page.locator("#composer-input")).not.toBeFocused();
});

test("follows the reply at the bottom, stops when scrolled up, ↓ brings it back", async ({
  page,
  baseURL,
  isMobile,
}) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 420 });
  await openChat(page, baseURL!, "스크롤");
  const thread = page.getByTestId("thread");
  const gap = () => thread.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await send(page, "/long 400");
  await expect(reply(page)).toContainText("단어150", { timeout: 15_000 });
  expect(await thread.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  expect(await gap()).toBeLessThan(80);
  // The user's own scrolling — the wheel, or a finger on a phone (#279: a move made by code never counts as theirs).
  await scrollUp(page, 1500, isMobile);
  await still(page);
  await expect(page.getByRole("button", { name: "↓ 맨 아래로" })).toBeVisible();
  await expect(reply(page)).toContainText("단어220", { timeout: 15_000 });
  expect(await thread.evaluate((el) => el.scrollTop)).toBeLessThan(50); // left where the user put it
  await page.getByRole("button", { name: "↓ 맨 아래로" }).click();
  await expect(reply(page)).toContainText("단어260", { timeout: 15_000 });
  expect(await gap()).toBeLessThan(80);
  await page.getByRole("button", { name: "■ 중지" }).click();
  await expect(reply(page)).toHaveAttribute("data-status", "stopped");
});

test("a 10,000-token reply streams without long main-thread tasks", async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== "desktop", "measured once, on desktop Chrome");
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    const w = window as unknown as { __long: { start: number; duration: number }[] };
    w.__long = [];
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__long.push({ start: e.startTime, duration: e.duration });
    }).observe({ type: "longtask", buffered: true });
    // DOM updates come in one MutationObserver callback per React commit: counts renders of the stream.
    const m = window as unknown as { __commits: number };
    m.__commits = 0;
    new MutationObserver(() => m.__commits++).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  await openChat(page, baseURL!, "성능");
  // Load the markdown chunk first, so the measurement is about streaming, not about fetching code.
  await send(page, "/md");
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  await expect(reply(page).locator(".katex").first()).toBeVisible();
  const t0 = await page.evaluate(() => performance.now());
  const c0 = await page.evaluate(() => (window as unknown as { __commits: number }).__commits);
  await send(page, "/burst 10000");
  await expect(reply(page)).toContainText("단어10000", { timeout: 90_000 });
  await expect(reply(page)).toHaveAttribute("data-status", "complete");
  const t1 = await page.evaluate(() => performance.now());
  const commits = (await page.evaluate(() => (window as unknown as { __commits: number }).__commits)) - c0;
  const long = await page.evaluate(
    ({ t0, t1 }) =>
      (window as unknown as { __long: { start: number; duration: number }[] }).__long.filter(
        (e) => e.start >= t0 && e.start <= t1,
      ),
    { t0, t1 },
  );
  const over50 = long.filter((e) => e.duration > 50);
  const result = {
    streamMs: Math.round(t1 - t0),
    longTasks: long.length,
    over50ms: over50.length,
    maxMs: Math.round(Math.max(0, ...long.map((e) => e.duration))),
    domUpdates: commits,
  };
  info.annotations.push({ type: "perf", description: JSON.stringify(result) });
  console.log(`[perf] 10k-token stream: ${JSON.stringify(result)}`);
  // At most one render per animation frame (~60 a second), not one per token; slack for the final updates.
  expect(commits).toBeLessThanOrEqual(Math.ceil((result.streamMs / 1000) * 60 * 1.5) + 20);
  // Target: no task over 50 ms. A slow CI machine gets a little slack; the recorded numbers are the evidence.
  expect(over50.length).toBeLessThanOrEqual(process.env.CI ? 3 : 0);
});
