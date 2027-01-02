import { expect, test, type Page } from "@playwright/test";
import { ADMIN, csrf, newMember, SON, signIn, useAccount } from "./helpers.js";

/**
 * Schedules (#55, PRD FR-8.1·8.2·8.5): "매일 아침 8시 시장 브리핑" in a conversation → the confirmation card →
 * 예약 만들기 → the schedule is on the 예약 screen with the creator's defaults; the screen's own form, pause and
 * "바로 실행" (the FAKE_RUNTIME=1 server's fake handler runs it) with its history. Each test has its own account.
 */

test("대화에서 예약 만들기: 확인 카드 → 만들기 → 예약 화면", async ({ page, browser, baseURL }) => {
  const me = await newMember(browser, baseURL!, "sched");
  await signIn(page, baseURL!, me);
  await page.goto("/");
  const box = page.getByRole("textbox", { name: /메시지/ });
  await box.fill("매일 아침 8시 시장 브리핑");
  await box.press("Enter");
  const card = page.getByTestId("schedule-card");
  await expect(card).toBeVisible();
  await expect(card.getByText("아침 시장 브리핑")).toBeVisible();
  await expect(card.getByTestId("schedule-card-timing")).toContainText("매일 08:00");
  await expect(card.getByTestId("schedule-card-next")).toContainText("8:00");
  await expect(card).toContainText("내 기본값");
  // Not created before the confirm.
  const before = await page.request.get("/api/schedules");
  expect(((await before.json()) as { schedules: unknown[] }).schedules).toHaveLength(0);
  await card.getByRole("button", { name: "예약 만들기" }).click();
  await expect(card.getByText("만들었어요", { exact: true })).toBeVisible();
  await card.getByRole("link", { name: "예약 화면에서 보기" }).click();
  await expect(page.getByRole("heading", { name: "아침 시장 브리핑" })).toBeVisible();
  await expect(page.getByTestId("schedule-settings")).toContainText("Claude Code");
  await page.goto("/schedules");
  await expect(page.getByTestId("schedule-item")).toHaveCount(1);
});

test("예약 화면: 새 예약 폼(다음 실행 미리보기) · 일시정지 · 바로 실행 이력 · 삭제", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const me = await newMember(browser, baseURL!, "schedform");
  await signIn(page, baseURL!, me);
  await page.goto("/schedules");
  await expect(page.getByTestId("schedules-empty")).toBeVisible();
  await page.getByRole("link", { name: "+ 새 예약" }).click();
  await page.getByLabel("이름").fill("평일 환율");
  await page.getByLabel("실행할 프롬프트").fill("원·달러 환율 알려줘");
  await page.getByRole("radiogroup", { name: "일정 유형" }).getByText("cron 식").click();
  await expect(page.getByRole("radio", { name: "cron 식" })).toBeChecked();
  await page.getByRole("textbox", { name: "cron 식" }).fill("61 * * * *");
  await expect(page.getByTestId("schedule-next")).toContainText("cron 식이 올바르지 않아요");
  await page.getByRole("textbox", { name: "cron 식" }).fill("30 7 * * 1-5");
  await expect(page.getByTestId("schedule-next")).toContainText("다음 실행:");
  await expect(page.getByTestId("schedule-next")).toContainText("7:30");
  // Runtime·model start as my defaults; the chip offers only what is allowed.
  await expect(page.getByRole("button", { name: /런타임·모델:/ })).toBeVisible();
  await page.getByRole("button", { name: "예약 만들기" }).click();
  await expect(page.getByRole("heading", { name: "평일 환율" })).toBeVisible();

  await page.getByRole("button", { name: "⏸ 일시정지" }).click();
  await expect(page.getByTestId("schedule-next-run")).toHaveText("일시정지 중");
  await page.getByRole("button", { name: "▶ 다시 켜기" }).click();
  await expect(page.getByTestId("schedule-next-run")).not.toHaveText("일시정지 중");

  await page.getByRole("button", { name: "⚡ 바로 실행" }).click();
  const run = page.getByTestId("schedule-run").first();
  await expect(run).toContainText("바로 실행");
  await expect(run).toContainText("성공", { timeout: 15_000 });
  await expect(run).toContainText("—");
  // The result is a new message of the schedule's own conversation (#56): "새 결과" in the sidebar until opened.
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  const conv = page.getByTestId("sidebar").getByTestId("conv").filter({ hasText: "평일 환율" });
  await expect(conv.getByTestId("new-result")).toBeVisible();
  if (isMobile) await page.getByRole("button", { name: "메뉴 닫기" }).click();
  const back = page.url();
  await page.getByTestId("schedule-conversation").click();
  await expect(page.getByTestId("user-message")).toContainText("원·달러 환율 알려줘");
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete");
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await expect(conv).toBeVisible();
  await expect(conv.getByTestId("new-result")).toHaveCount(0);
  await page.goto(back);

  // Edit: the name changes, the rest stays.
  await page.getByRole("link", { name: "✎ 수정" }).click();
  await page.getByLabel("이름").fill("평일 아침 환율");
  await page.getByRole("button", { name: "저장" }).click();
  await expect(page.getByRole("heading", { name: "평일 아침 환율" })).toBeVisible();

  await page.getByRole("button", { name: "🗑 삭제" }).click();
  await page.getByRole("button", { name: "삭제", exact: true }).click();
  await expect(page).toHaveURL(/\/schedules$/);
  await expect(page.getByTestId("schedules-empty")).toBeVisible();
});

test("남의 예약은 관리자도 403, 허용 안 된 모델은 403", async ({ page, browser, baseURL }) => {
  const me = await newMember(browser, baseURL!, "schedperm");
  await signIn(page, baseURL!, me);
  const made = await page.request.post("/api/schedules", {
    data: { name: "x", prompt: "y", timing: { type: "daily", time: "08:00" } },
    headers: csrf(baseURL!),
  });
  expect(made.status()).toBe(201);
  const bad = await page.request.post("/api/schedules", {
    data: { name: "x", prompt: "y", timing: { type: "daily", time: "08:00" }, model: "no-such-model" },
    headers: csrf(baseURL!),
  });
  expect([bad.status(), ((await bad.json()) as { error: string }).error]).toEqual([403, "model_not_allowed"]);
});

test("폼: 칩 미리보기가 늦으면 저장 버튼이 그 결과까지 기다렸다 보낸다 (review #108, #326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedslow");
  await signIn(page, baseURL!, me);
  // Every chip preview takes 1.5 s.
  await page.route("**/api/settings/preview", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await page.goto("/schedules/new");
  await page.getByLabel("이름").fill("느린 미리보기");
  await page.getByLabel("실행할 프롬프트").fill("요약해줘");
  await page.getByRole("button", { name: /런타임·모델:/ }).click();
  await page
    .getByRole("dialog", { name: "런타임·모델 선택" })
    .getByLabel("모델")
    .selectOption({ label: "Fake Small" });
  const sent = page.waitForRequest(
    (r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/schedules",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "예약 만들기" }).click();
  const body = (await sent).postDataJSON() as { model?: string };
  expect(body.model).toBe("fake-small");
  await expect(page.getByTestId("schedule-settings")).toContainText("Fake Small");
});

/**
 * #326: the form keeps the runtime picked, whatever the defaults do; a save waits for nothing — its button is locked
 * while the chip's preview is on its way — and says what is not known.
 */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}
const chip = (page: Page) => page.locator("#runtime-chip");
const popover = (page: Page) => page.getByRole("dialog", { name: "런타임·모델 선택" });
const saveButton = (page: Page) => page.getByRole("button", { name: "예약 만들기" });
const listOf = async (page: Page) =>
  ((await (await page.request.get("/api/schedules")).json()) as { schedules: { settings: object }[] })
    .schedules;
/** Every create or edit of a schedule this page asks for. */
function writesOf(page: Page) {
  const writes: { method: string; body: Record<string, unknown> }[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (/^\/api\/schedules(\/[^/]+)?$/.test(path) && ["POST", "PATCH"].includes(r.method()))
      if (path !== "/api/schedules/preview")
        writes.push({ method: r.method(), body: r.postDataJSON() as Record<string, unknown> });
  });
  return writes;
}
async function fillNew(page: Page, name: string) {
  await page.goto("/schedules/new");
  await page.getByLabel("이름").fill(name);
  await page.getByLabel("실행할 프롬프트").fill("요약해줘");
}
async function pickCodex(page: Page) {
  await chip(page).click();
  await popover(page).getByText("Codex", { exact: true }).click();
}
/** The defaults answered as an account with nothing to start on now (the server's own answer, `start` null). */
const noStart = (page: Page) =>
  page.route("**/api/settings/defaults", async (route) => {
    const res = await route.fetch();
    const headers: Record<string, string> = { ...res.headers() };
    delete headers["content-length"];
    const body = (await res.json()) as Record<string, unknown>;
    await route.fulfill({ status: res.status(), headers, json: { ...body, start: null } });
  });

/** The runtimes' list as the server's own, changed by `edit`. */
const listed = (page: Page, edit: (o: Record<string, unknown>) => Record<string, unknown>) =>
  page.route("**/api/runtimes/usable", async (route) => {
    const res = await route.fetch();
    const headers: Record<string, string> = { ...res.headers() };
    delete headers["content-length"];
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    await route.fulfill({ status: res.status(), headers, json: { ...body, items: body.items.map(edit) } });
  });
/** A save without a pick, refused by the server the way it refuses with nothing to start on. */
const refuseCreates = (page: Page) =>
  page.route("**/api/schedules", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, json: { error: "no_usable_runtime" } })
      : route.fallback(),
  );
/** The page looked at again after a while: what it has read is old by now, and read again. */
async function lookAgain(page: Page) {
  await page.clock.fastForward(6_000);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
}
/** What came before is on the screen: asked by the page itself after it, answered, and drawn. */
const settledIn = (page: Page) =>
  page.evaluate(async () => {
    await (await fetch("/api/health")).text();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
const PICK_ONE = "기본값을 지금 쓸 수 없어요 — 런타임을 골라 주세요.";
const ASK_ADMIN = "쓸 수 있는 런타임이 없어요 — 관리자에게 문의하세요.";

test("폼: 기본값보다 먼저 고른 런타임이 남고, 확인하는 동안 저장이 잠기고, 그 값으로 예약된다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedearly");
  await signIn(page, baseURL!, me);
  const defaultsGo = gate();
  await page.route("**/api/settings/defaults", async (route) => {
    await defaultsGo.p;
    await route.continue();
  });
  const previews: unknown[] = [];
  const previewGo = gate();
  await page.route("**/api/settings/preview", async (route) => {
    previews.push(route.request().postDataJSON());
    await previewGo.p;
    await route.continue();
  });
  const writes = writesOf(page);
  await fillNew(page, "먼저 고른 런타임");
  await pickCodex(page);
  await expect(chip(page)).toContainText("Codex");
  await expect.poll(() => previews).toEqual([{ base: null, change: { runtime: "codex" } }]);
  // The defaults come after the pick: they never cover it, nor pass for it.
  const defaultsAnswered = page.waitForResponse((r) => r.url().endsWith("/api/settings/defaults"));
  defaultsGo.open();
  expect((await defaultsAnswered).status()).toBe(200);
  await page.waitForTimeout(300);
  await expect(chip(page)).toContainText("Codex");
  await expect(page.getByText("내 기본값", { exact: true })).toHaveCount(0);
  // Locked meanwhile: neither the button, nor Enter in a field, nor the form asked to submit sends anything.
  await page.keyboard.press("Escape");
  await expect(saveButton(page)).toBeDisabled();
  await page.getByLabel("이름").press("Enter");
  await page.getByRole("form", { name: "새 예약" }).evaluate((f: HTMLFormElement) => f.requestSubmit());
  await page.waitForTimeout(300);
  previewGo.open();
  await expect(saveButton(page)).toBeEnabled();
  expect(writes).toEqual([]);
  await expect(page).toHaveURL(/\/schedules\/new$/);
  await saveButton(page).click();
  await expect(page.getByTestId("schedule-settings")).toContainText("Codex");
  expect(writes).toHaveLength(1);
  expect(writes[0]!.body).toMatchObject({ runtime: "codex", useShared: false });
  expect(writes[0]!.body.model).toBeTruthy();
  expect(await listOf(page)).toMatchObject([{ settings: { runtime: "codex" } }]);
});

test("폼: 확인을 기다리다 취소하면 만들기·고치기 모두 아무것도 보내지 않는다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedcancel");
  await signIn(page, baseURL!, me);
  const made = await page.request.post("/api/schedules", {
    data: { name: "그대로", prompt: "y", timing: { type: "daily", time: "08:00" } },
    headers: csrf(baseURL!),
  });
  const { id } = (await made.json()) as { id: string };
  let previewGo = gate();
  await page.route("**/api/settings/preview", async (route) => {
    await previewGo.p;
    await route.continue();
  });
  const writes = writesOf(page);
  for (const [url, button] of [
    ["/schedules/new", "예약 만들기"],
    [`/schedules/${id}?edit=1`, "저장"],
  ] as const) {
    previewGo = gate();
    await page.goto(url);
    await page.getByLabel("이름").fill("취소한 예약");
    await page.getByLabel("실행할 프롬프트").fill("요약해줘");
    await expect(chip(page)).toContainText("Claude Code");
    await pickCodex(page);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: button, exact: true })).toBeDisabled();
    await page.getByLabel("이름").press("Enter");
    const answered = page.waitForResponse((r) => r.url().endsWith("/api/settings/preview"));
    await page.getByRole("button", { name: "취소", exact: true }).click();
    previewGo.open();
    expect((await answered).status()).toBe(200);
    await expect(page.getByRole("form")).toHaveCount(0);
    await page.waitForTimeout(300);
  }
  expect(writes).toEqual([]);
  expect(await listOf(page)).toMatchObject([{ name: "그대로", settings: { runtime: "claude-code" } }]);
});

test("폼: 기본값이 없거나 못 불러오면 고르라고 하고, 고르지 않은 저장도 같은 말로 거절한다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schednone");
  await signIn(page, baseURL!, me);
  await noStart(page);
  await fillNew(page, "기본값 없음");
  await expect(page.getByText(PICK_ONE)).toBeVisible();
  await refuseCreates(page);
  await saveButton(page).click();
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  await expect(page.getByText("관리자에게 문의하세요")).toHaveCount(0);
  await page.unroute("**/api/schedules");
  await pickCodex(page);
  await expect(chip(page)).toContainText("Codex");
  await expect(page.getByText(PICK_ONE)).toHaveCount(0);

  await page.unroute("**/api/settings/defaults");
  await page.route("**/api/settings/defaults", (route) => route.abort("connectionrefused"));
  await fillNew(page, "기본값 조회 실패");
  const failed = page.getByText("기본값을 불러오지 못했어요 — 런타임을 골라 주세요.");
  await expect(failed).toBeVisible({ timeout: 10_000 });
  await pickCodex(page);
  await expect(failed).toHaveCount(0);
  await page.keyboard.press("Escape");
  await saveButton(page).click();
  await expect(page.getByTestId("schedule-settings")).toContainText("Codex");
});

test("폼: 목록보다 먼저 저장해 거절돼도 두 안내가 같고, 기본값이 돌아온 뒤 다시 저장하면 만들어진다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedlatelist");
  await signIn(page, baseURL!, me);
  await page.clock.install();
  await noStart(page);
  const listGo = gate();
  await page.route("**/api/runtimes/usable", async (route) => {
    await listGo.p;
    await route.continue();
  });
  await refuseCreates(page);
  await fillNew(page, "목록보다 먼저");
  await saveButton(page).click();
  // Not known yet whether there is something to pick: nobody is sent to the administrator.
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  const listCame = page.waitForResponse((r) => r.url().endsWith("/api/runtimes/usable"));
  listGo.open();
  expect((await listCame).status()).toBe(200);
  await chip(page).click();
  await expect(popover(page).getByText("Codex", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  await expect(page.getByText(PICK_ONE)).toHaveCount(2);
  await expect(page.getByText(ASK_ADMIN)).toHaveCount(0);
  // The defaults can be started on again: the refusal is said until the next save, which goes with them.
  await page.unroute("**/api/settings/defaults");
  await page.unroute("**/api/schedules");
  await lookAgain(page);
  await expect(chip(page)).toContainText("Claude Code");
  await expect(page.getByText("내 기본값", { exact: true })).toBeVisible();
  await settledIn(page);
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  await expect(page.getByText(PICK_ONE)).toHaveCount(2);
  const answer = gate();
  await page.route("**/api/schedules", async (route) => {
    if (route.request().method() === "POST") await answer.p;
    return route.fallback();
  });
  await saveButton(page).click();
  await expect(page.getByRole("button", { name: "저장 중…" })).toBeDisabled();
  await expect(page.getByText(PICK_ONE)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  answer.open();
  await expect(page.getByTestId("schedule-settings")).toContainText("Claude Code");
  expect(await listOf(page)).toMatchObject([{ settings: { runtime: "claude-code" } }]);
});

test("폼: 열어 둔 사이 한도가 풀리면 두 안내가 함께 바뀌고 고를 수 있다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedlimit");
  await signIn(page, baseURL!, me);
  await page.clock.install();
  const now = Date.now();
  const connection = (runtime: unknown, scope: "personal" | "shared", until: number) => ({
    id: `e2e-${scope}`,
    runtime,
    authType: "subscription",
    scope,
    ownerId: scope === "personal" ? "me" : null,
    label: scope,
    hint: null,
    accountEmail: null,
    status: "passed",
    lastTestAt: now,
    lastTestCode: "ok",
    limits: [{ scope: "all", until }],
    registeredByAdmin: false,
    createdAt: now,
  });
  await noStart(page);
  await listed(page, (o) => ({
    ...o,
    needsConnection: true,
    connections: [
      connection(o.runtime, "personal", now + 86_400_000),
      connection(o.runtime, "shared", now + 600_000),
    ],
  }));
  await refuseCreates(page);
  await fillNew(page, "한도가 풀림");
  await expect(page.getByText(ASK_ADMIN)).toHaveCount(1);
  await saveButton(page).click();
  await expect(page.getByRole("alert")).toHaveText(ASK_ADMIN);
  await expect(page.getByText(ASK_ADMIN)).toHaveCount(2);
  // The shared connection's limit ends: nothing is read, typed or pressed meanwhile.
  await page.clock.fastForward(601_000);
  await expect(page.getByText(PICK_ONE)).toHaveCount(2);
  await expect(page.getByText(ASK_ADMIN)).toHaveCount(0);
  // Refused again: the same words.
  await saveButton(page).click();
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  await expect(page.getByText(ASK_ADMIN)).toHaveCount(0);
  await chip(page).click();
  await expect(popover(page).getByRole("radio", { name: /Codex/ })).toBeEnabled();
});

test("폼: 목록을 다시 읽다 실패하면 고른 값과 예전 목록이 있어도 알린다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedrelist");
  await signIn(page, baseURL!, me);
  await page.clock.install();
  const failed = page.getByText(
    "런타임 목록을 불러오지 못했어요 — 위의 런타임·모델을 눌러 다시 시도해 주세요.",
  );
  await fillNew(page, "목록 다시 읽기 실패");
  await expect(chip(page)).toContainText("Claude Code");
  await pickCodex(page);
  await expect(chip(page)).toContainText("Codex");
  await page.keyboard.press("Escape");
  await expect(failed).toHaveCount(0);
  await page.route("**/api/runtimes/usable", (route) =>
    route.fulfill({ status: 503, json: { error: "unavailable" } }),
  );
  await lookAgain(page);
  await expect(failed).toBeVisible({ timeout: 10_000 });
  // The choice and the list read before stay.
  await expect(chip(page)).toContainText("Codex");
  await saveButton(page).click();
  await expect(page.getByTestId("schedule-settings")).toContainText("Codex");
});

/** The defaults' answers in the order asked: each is the server's own, on the way until its gate opens. */
async function heldDefaults(page: Page, gates: { p: Promise<void> }[]) {
  const asked: number[] = [];
  await page.route("**/api/settings/defaults", async (route) => {
    const gate = gates[asked.length];
    asked.push(asked.length);
    const response = await route.fetch();
    await gate?.p;
    await route.fulfill({ response });
  });
  return asked;
}

test("폼: 저장의 답을 기다리는 동안 런타임을 바꿀 수 없고, 거절·오류 뒤에 풀려 다시 고른다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedlock");
  await signIn(page, baseURL!, me);
  await noStart(page);
  let answer = gate();
  let lost = false;
  await page.route("**/api/schedules", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await answer.p;
    return lost
      ? route.abort("connectionreset")
      : route.fulfill({ status: 409, json: { error: "no_usable_runtime" } });
  });
  const previews: string[] = [];
  const defaultsAsked: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/settings/preview")) previews.push(r.url());
    if (r.url().endsWith("/api/settings/defaults")) defaultsAsked.push(r.url());
  });
  await fillNew(page, "저장 중 고르기");
  await expect(page.getByText(PICK_ONE)).toHaveCount(1);
  expect(defaultsAsked).toHaveLength(1);
  // The chip's popover is open when the form is sent (Enter in a field): nothing in it can be picked meanwhile.
  await chip(page).click();
  const codex = popover(page).getByRole("radio", { name: /Codex/ });
  await expect(codex).toBeEnabled();
  await page.getByLabel("이름").press("Enter");
  await expect(page.getByRole("button", { name: "저장 중…" })).toBeDisabled();
  await expect(codex).toBeDisabled();
  await expect(chip(page)).toBeDisabled();
  await popover(page).getByText("Codex", { exact: true }).click({ force: true });
  await page.keyboard.press("Escape");
  await expect(popover(page)).toHaveCount(0);
  await chip(page).click({ force: true });
  await settledIn(page);
  await expect(popover(page)).toHaveCount(0);
  expect(previews).toEqual([]);
  // Refused: unlocked, both places say to pick, and nothing is read again.
  answer.open();
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  await expect(chip(page)).toBeEnabled();
  await settledIn(page);
  expect(defaultsAsked).toHaveLength(1);
  await expect(page.getByText(PICK_ONE)).toHaveCount(2);
  await pickCodex(page);
  await expect(chip(page)).toContainText("Codex · ");
  await expect(page.getByText(PICK_ONE)).toHaveCount(0);
  await page.keyboard.press("Escape");
  // No answer at all: locked until then, and the choice stays.
  answer = gate();
  lost = true;
  await saveButton(page).click();
  await expect(chip(page)).toBeDisabled();
  answer.open();
  await expect(page.getByRole("alert")).toContainText("예약이 만들어졌는지 확인하지 못했어요.");
  await expect(chip(page)).toBeEnabled();
  await expect(chip(page)).toContainText("Codex · ");
  await page.unroute("**/api/schedules");
  await saveButton(page).click();
  await expect(page.getByTestId("schedule-settings")).toContainText("Codex");
  expect(defaultsAsked).toHaveLength(1);
});

test("폼: 거절 뒤에 어떤 기본값이 와도 거절 안내는 남고, 런타임을 고르면 사라진다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedolddefaults");
  await signIn(page, baseURL!, me);
  await page.clock.install();
  const [before, after] = [gate(), gate()];
  const asked = await heldDefaults(page, [before, after]);
  await refuseCreates(page);
  await fillNew(page, "늦게 온 기본값");
  await expect.poll(() => asked.length).toBe(1);
  await saveButton(page).click();
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  await expect(page.getByText(PICK_ONE)).toHaveCount(2);
  const arrives = async (held: { open: () => void }) => {
    const answered = page.waitForResponse((r) => r.url().endsWith("/api/settings/defaults"));
    held.open();
    await (await answered).finished();
    await settledIn(page);
  };
  // Asked for before the refusal, here after it: shown, and not the refusal's end. The form asks for no others.
  await arrives(before);
  await expect(chip(page)).toContainText("Claude Code");
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  await expect(page.getByText(PICK_ONE)).toHaveCount(2);
  expect(asked).toHaveLength(1);
  // Nor are the ones being read again, as the page is looked at again, while the next save is refused.
  await lookAgain(page);
  await expect.poll(() => asked.length).toBe(2);
  const refused = page.waitForResponse(
    (r) => r.url().endsWith("/api/schedules") && r.request().method() === "POST",
  );
  await saveButton(page).click();
  expect((await refused).status()).toBe(409);
  await settledIn(page);
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  await expect(page.getByText(PICK_ONE)).toHaveCount(2);
  await arrives(after);
  await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  await expect(page.getByText(PICK_ONE)).toHaveCount(2);
  // A runtime picked is.
  await pickCodex(page);
  await expect(chip(page)).toContainText("Codex · ");
  await expect(page.getByText(PICK_ONE)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.unroute("**/api/schedules");
  await saveButton(page).click();
  await expect(page.getByTestId("schedule-settings")).toContainText("Codex");
});

test("폼: 시작할 기본값이 없다고 읽은 뒤 다시 읽기에 실패하면 못 불러왔다고 한다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedredefaults");
  await signIn(page, baseURL!, me);
  await page.clock.install();
  await noStart(page);
  await fillNew(page, "기본값 다시 읽기 실패");
  await expect(page.getByText(PICK_ONE)).toHaveCount(1);
  await expect(chip(page)).toHaveText("쓸 수 있는 런타임 없음");
  await page.unroute("**/api/settings/defaults");
  await page.route("**/api/settings/defaults", (route) =>
    route.fulfill({ status: 503, json: { error: "unavailable" } }),
  );
  await lookAgain(page);
  const failed = page.getByText("기본값을 불러오지 못했어요 — 런타임을 골라 주세요.");
  await expect(failed).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(PICK_ONE)).toHaveCount(0);
  await expect(chip(page)).toHaveText("불러오지 못함");
  await pickCodex(page);
  await expect(failed).toHaveCount(0);
});

test("폼: 저장 중에 취소하고 연 화면은 칩이 잠기지 않고, 늦은 거절은 그 화면의 기본값을 건드리지 않는다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedleave");
  await signIn(page, baseURL!, me);
  // A new form, and the new-conversation screen: both read the same defaults.
  for (const next of ["/schedules/new", "/"]) {
    const [before, answer] = [gate(), gate()];
    const asked = await heldDefaults(page, [before]);
    await page.route("**/api/schedules", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await answer.p;
      return route.fulfill({ status: 409, json: { error: "no_usable_runtime" } });
    });
    await fillNew(page, "저장 중 취소");
    await expect.poll(() => asked.length).toBe(1);
    await saveButton(page).click();
    await expect(chip(page)).toBeDisabled();
    await page.getByRole("button", { name: "취소", exact: true }).click();
    await expect(page.getByRole("form")).toHaveCount(0);
    // Within the app: what is being read goes on.
    await page.evaluate((to) => {
      history.pushState({}, "", to);
      dispatchEvent(new PopStateEvent("popstate"));
    }, next);
    await expect(chip(page)).toBeEnabled();
    await chip(page).click();
    await expect(popover(page).getByRole("radio", { name: /Codex/ })).toBeEnabled();
    await page.keyboard.press("Escape");
    expect(asked).toHaveLength(1);
    // The save left behind is refused: nothing is said here, and the defaults on their way are still this screen's.
    const refused = page.waitForResponse((r) => r.status() === 409);
    answer.open();
    await (await refused).finished();
    await settledIn(page);
    expect(asked).toHaveLength(1);
    before.open();
    await expect(chip(page)).toContainText("Claude Code");
    await expect(chip(page)).toBeEnabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText(PICK_ONE)).toHaveCount(0);
    await page.unroute("**/api/schedules");
    await page.unroute("**/api/settings/defaults");
  }
  expect(await listOf(page)).toEqual([]);
});

test("폼: 저장 중에 취소하고 새 대화에서 쓰던 글은 늦은 거절 뒤에도 그대로다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedkeeptext");
  await signIn(page, baseURL!, me);
  const answer = gate();
  await page.route("**/api/schedules", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await answer.p;
    return route.fulfill({ status: 409, json: { error: "no_usable_runtime" } });
  });
  let asked = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/settings/defaults")) asked++;
  });
  await fillNew(page, "저장 중 새 대화");
  await expect(chip(page)).toContainText("Claude Code");
  await saveButton(page).click();
  await expect(chip(page)).toBeDisabled();
  await page.getByRole("button", { name: "취소", exact: true }).click();
  await expect(page.getByRole("form")).toHaveCount(0);
  await page.evaluate(() => {
    history.pushState({}, "", "/");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  const message = page.getByLabel("메시지 입력");
  await message.fill("작성하던 질문");
  await settledIn(page);
  // Defaults asked for from here on have nothing to start on: the new-conversation screen would drop its composer.
  const before = asked;
  await noStart(page);
  const refused = page.waitForResponse((r) => r.status() === 409);
  answer.open();
  await (await refused).finished();
  await settledIn(page);
  await expect(message).toHaveValue("작성하던 질문");
  expect(asked).toBe(before);
  await settledIn(page);
  await expect(message).toHaveValue("작성하던 질문");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("폼: 거절된 선택은 이유를 보이고, 다음 저장은 칩에 보이는 값으로 한 번에 간다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedrefused");
  await signIn(page, baseURL!, me);
  const go = gate();
  await page.route("**/api/settings/preview", async (route) => {
    await go.p;
    await route.fulfill({ status: 403, json: { error: "runtime_not_allowed" } });
  });
  const writes = writesOf(page);
  await fillNew(page, "거절된 선택");
  await expect(chip(page)).toContainText("Claude Code");
  await pickCodex(page);
  // The popover closed before the answer: the reason is still said, on the form.
  await page.keyboard.press("Escape");
  await expect(saveButton(page)).toBeDisabled();
  go.open();
  await expect(page.getByRole("alert")).toHaveText("허용되지 않은 런타임이에요.");
  await expect(chip(page)).toContainText("Claude Code");
  expect(writes).toEqual([]);
  // …and in the chip's popover, opened again.
  await chip(page).click();
  await expect(popover(page).getByRole("alert")).toHaveText("허용되지 않은 런타임이에요.");
  await page.keyboard.press("Escape");
  await saveButton(page).click();
  await expect(page.getByTestId("schedule-settings")).toContainText("Claude Code");
  expect(writes).toHaveLength(1);
  expect(writes[0]!.body).not.toHaveProperty("runtime");
});

test("폼: 만들기 답을 받지 못하면 확인하지 못했다고 하고 다시 보내지 않는다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedlost");
  await signIn(page, baseURL!, me);
  const writes = writesOf(page);
  // Made by the server, its answer lost on the way.
  await page.route("**/api/schedules", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch();
    await route.abort("connectionreset");
  });
  await fillNew(page, "답을 잃은 예약");
  await expect(chip(page)).toContainText("Claude Code");
  await saveButton(page).click();
  await expect(page.getByRole("alert")).toHaveText(
    "예약이 만들어졌는지 확인하지 못했어요. 연결이 돌아오면 화면을 새로 고쳐 예약 목록을 확인해 주세요.",
  );
  await page.waitForTimeout(1_000);
  expect(writes).toHaveLength(1);
  expect(await listOf(page)).toHaveLength(1);
});

test("폼: 그사이 다른 계정으로 로그인됐으면 어느 계정에도 만들지 않는다 (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedswap");
  await signIn(page, baseURL!, me);
  await fillNew(page, "남의 예약이 될 뻔한 글");
  await expect(chip(page)).toContainText("Claude Code");
  // Another tab signs in as someone else: this browser's session is the son's now.
  await useAccount(page, SON);
  const before = (await listOf(page)).length;
  const answer = page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/schedules",
  );
  await saveButton(page).click();
  const refused = await answer;
  expect([refused.status(), ((await refused.json()) as { error: string }).error]).toEqual([
    409,
    "account_mismatch",
  ]);
  // Who is signed in is read again: the son's account, without what was typed.
  await expect(page.getByLabel("이름")).not.toHaveValue("남의 예약이 될 뻔한 글");
  expect(await listOf(page)).toHaveLength(before);
});

test("확인 카드: 그사이 기본값이 바뀌면 새로 고친 카드를 보이고 다시 눌러야 만든다 (review #108)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedstale");
  await signIn(page, baseURL!, me);
  await page.goto("/");
  const box = page.getByRole("textbox", { name: /메시지/ });
  await box.fill("매일 아침 8시 시장 브리핑");
  await box.press("Enter");
  const card = page.getByTestId("schedule-card");
  await expect(card.getByRole("button", { name: "예약 만들기" })).toBeVisible();
  await expect(card).not.toContainText("fake-small");
  // The defaults change in another tab.
  const set = await page.request.put("/api/settings/defaults", {
    data: {
      defaults: { runtime: "claude-code", models: { "claude-code": { model: "fake-small", effort: null } } },
    },
    headers: csrf(baseURL!),
  });
  expect(set.status()).toBe(200);
  await card.getByRole("button", { name: "예약 만들기" }).click();
  await expect(card.getByTestId("schedule-card-changed")).toBeVisible();
  await expect(card).toContainText("fake-small");
  expect(
    ((await (await page.request.get("/api/schedules")).json()) as { schedules: unknown[] }).schedules,
  ).toHaveLength(0);
  await card.getByRole("button", { name: "예약 만들기" }).click();
  await expect(card.getByText("만들었어요", { exact: true })).toBeVisible();
  const list = (await (await page.request.get("/api/schedules")).json()) as {
    schedules: { settings: { model: string } }[];
  };
  expect(list.schedules.map((s) => s.settings.model)).toEqual(["fake-small"]);
});

test("확인 카드: 다른 화면에서 만든 뒤 취소를 누르면 까닭을 말하고 만든 것으로 보인다 (#725)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedelse");
  await signIn(page, baseURL!, me);
  await page.goto("/");
  const read = page.waitForResponse((r) => new URL(r.url()).pathname.startsWith("/api/schedule-proposals/"));
  const box = page.getByRole("textbox", { name: /메시지/ });
  await box.fill("매일 아침 8시 시장 브리핑");
  await box.press("Enter");
  const proposal = (await (await read).json()) as { id: string; version: string };
  const card = page.getByTestId("schedule-card");
  await expect(card.getByText("확인 필요")).toBeVisible();
  // Made in another tab.
  const made = await page.request.post(`/api/schedule-proposals/${proposal.id}/confirm`, {
    data: { version: proposal.version },
    headers: csrf(baseURL!),
  });
  expect(made.status()).toBe(201);
  await card.getByRole("button", { name: "취소" }).click();
  await expect(card.getByText("만들었어요", { exact: true })).toBeVisible();
  await expect(card.getByTestId("schedule-card-error")).toHaveText("이미 만든 예약이에요.");
  await expect(card.getByRole("button")).toHaveCount(0);
});

test("수정: 권한이 빠진 스킬은 ‘사용할 수 없어요’로 보이고, 빼고 다른 스킬로 저장된다 (review #108)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedskill");
  await signIn(page, baseURL!, me);
  const made = await page.request.post("/api/schedules", {
    data: {
      name: "스킬 예약",
      prompt: "y",
      timing: { type: "daily", time: "08:00" },
      skills: ["kr-stock-skill"],
    },
    headers: csrf(baseURL!),
  });
  expect(made.status()).toBe(201);
  const { id } = (await made.json()) as { id: string };
  // The admin takes kr-stock-skill away from this member.
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const adminPage = await ctx.newPage();
  await useAccount(adminPage, ADMIN);
  const off = await adminPage.request.put(`/api/admin/users/${me.id}/skills/kr-stock-skill`, {
    data: { enabled: false },
    headers: csrf(baseURL!),
  });
  expect(off.status()).toBe(200);
  await ctx.close();

  await page.goto(`/schedules/${id}?edit=1`);
  const form = page.getByRole("form", { name: "예약 수정" });
  const revoked = form.getByTestId("skill-revoked");
  await expect(revoked).toContainText("kr-stock-skill");
  await expect(revoked).toContainText("사용할 수 없어요");
  await revoked.getByRole("checkbox").uncheck();
  await expect(revoked.getByRole("checkbox")).toBeDisabled();
  await form.getByRole("checkbox", { name: "us-stock-skill" }).check();
  await form.getByRole("button", { name: "저장" }).click();
  await expect(page.getByRole("form", { name: "예약 수정" })).toHaveCount(0);
  const after = (await (await page.request.get(`/api/schedules/${id}`)).json()) as { skills: string[] };
  expect(after.skills).toEqual(["us-stock-skill"]);
});

/** Presses "바로 실행" through the API and waits for the run's end; returns the schedule as it is then. */
async function runToEnd(page: import("@playwright/test").Page, baseURL: string, id: string) {
  const r = await page.request.post(`/api/schedules/${id}/run`, { headers: csrf(baseURL) });
  expect(r.status()).toBe(201);
  await expect
    .poll(
      async () => {
        const runs = (await (await page.request.get(`/api/schedules/${id}/runs`)).json()) as {
          runs: { status: string; resultSavedAt: number | null }[];
        };
        return runs.runs[0]?.status === "succeeded" && runs.runs[0].resultSavedAt !== null;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  return (await (await page.request.get(`/api/schedules/${id}`)).json()) as { conversationId: string };
}

test("새 결과: 알림이 꺼져 있고 예약 화면이 닫혀 있어도 사이드바에 뜬다 (review #116)", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const me = await newMember(browser, baseURL!, "schednew");
  await signIn(page, baseURL!, me);
  const s = (await (
    await page.request.post("/api/schedules", {
      data: {
        name: "조용한 예약",
        prompt: "조용히",
        timing: { type: "daily", time: "08:00" },
        notify: false,
      },
      headers: csrf(baseURL!),
    })
  ).json()) as { id: string };
  // On another conversation, with no push.
  const other = (await (
    await page.request.post("/api/conversations", { data: {}, headers: csrf(baseURL!) })
  ).json()) as { id: string };
  await page.clock.install();
  await page.goto(`/c/${other.id}`);
  await expect(page.getByTestId("sidebar")).toBeAttached();
  await runToEnd(page, baseURL!, s.id);
  // Nothing happens on the page (no focus change, no push): the list is looked at again every minute while visible.
  await page.clock.fastForward(61_000);
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  const conv = page.getByTestId("sidebar").getByTestId("conv").filter({ hasText: "조용한 예약" });
  await expect(conv.getByTestId("new-result")).toBeVisible();
  const inbox = (await (await page.request.get("/api/notifications")).json()) as { items: unknown[] };
  expect(inbox.items).toHaveLength(0);
});

/** A schedule result followed by 51 more turns (past the first page of 100); returns the notification's link. */
async function buriedResult(page: import("@playwright/test").Page, baseURL: string, name: string) {
  const s = (await (
    await page.request.post("/api/schedules", {
      data: { name, prompt: "결과 하나", timing: { type: "daily", time: "08:00" } },
      headers: csrf(baseURL),
    })
  ).json()) as { id: string };
  const { conversationId } = await runToEnd(page, baseURL, s.id);
  const items = (
    (await (await page.request.get("/api/notifications")).json()) as {
      items: { kind: string; url: string }[];
    }
  ).items;
  const url = items.find((n) => n.kind === "schedule_succeeded")!.url;
  expect(url).toMatch(new RegExp(`^/c/${conversationId}#m-`));
  for (let i = 0; i < 51; i++) {
    const sent = await page.request.post(`/api/conversations/${conversationId}/messages`, {
      data: { text: `이어서 ${i}` },
      headers: csrf(baseURL),
    });
    expect(sent.status()).toBe(201);
    await expect
      .poll(
        async () =>
          (
            (await (await page.request.get(`/api/conversations/${conversationId}/active-run`)).json()) as {
              run: unknown;
            }
          ).run,
        { timeout: 10_000, intervals: [20, 50, 100] },
      )
      .toBeNull();
  }
  return url;
}

test("결과 링크: 뒤에 대화가 많이 쌓여도 그 메시지로 간다 (review #116)", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const me = await newMember(browser, baseURL!, "schedlink");
  await signIn(page, baseURL!, me);
  const url = await buriedResult(page, baseURL!, "링크 예약");
  await page.goto(url);
  const target = page.locator(`#${url.split("#")[1]}`);
  await expect(target).toBeInViewport({ timeout: 10_000 });
  await expect(target).toContainText("결과 하나");
});

test("결과 링크: 이전 페이지를 못 불러오면 몇 번만 묻고 멈춘 뒤 '다시 시도'로 이어간다 (review #116)", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const me = await newMember(browser, baseURL!, "schedlinkerr");
  await signIn(page, baseURL!, me);
  const url = await buriedResult(page, baseURL!, "링크 오류 예약");
  let older = 0;
  let status = 500;
  await page.route(/\/api\/conversations\/[^/]+\/messages\?.*before=/, async (route) => {
    older++;
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error: "x" }) });
  });
  await page.goto(url);
  const stopped = page.getByTestId("link-search-stopped");
  await expect(stopped).toBeVisible();
  await page.waitForTimeout(1500);
  // The result was never shown: "새 결과" stays.
  const conversationId = url.split("/")[2]!.split("#")[0]!;
  const marked = async () =>
    (
      (await (await page.request.get(`/api/conversations/${conversationId}`)).json()) as {
        newResult: boolean;
      }
    ).newResult;
  expect(await marked()).toBe(true);
  // One page asked for (and the client's one retry) — not a loop.
  expect(older).toBeGreaterThan(0);
  expect(older).toBeLessThanOrEqual(2);
  // The permission is gone (403): "다시 시도" asks once more and stops again.
  status = 403;
  await stopped.getByRole("button", { name: "다시 시도" }).click();
  await expect(stopped).toBeVisible();
  await page.waitForTimeout(1500);
  expect(older).toBeLessThanOrEqual(4);
  // Back: "다시 시도" finds it.
  await page.unroute(/\/api\/conversations\/[^/]+\/messages\?.*before=/);
  await stopped.getByRole("button", { name: "다시 시도" }).click();
  const target = page.locator(`#${url.split("#")[1]}`);
  await expect(target).toBeInViewport({ timeout: 10_000 });
  await expect(stopped).toHaveCount(0);
  await expect.poll(marked).toBe(false);
});

test("새 결과: 결과 대화를 열어 둔 채 실행되면 그 화면에 결과가 뜨고 표시가 지워진다 (review #116)", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const me = await newMember(browser, baseURL!, "schedopen");
  await signIn(page, baseURL!, me);
  const s = (await (
    await page.request.post("/api/schedules", {
      data: {
        name: "열린 예약",
        prompt: "열어 둔 채",
        timing: { type: "daily", time: "08:00" },
        notify: false,
      },
      headers: csrf(baseURL!),
    })
  ).json()) as { id: string };
  const { conversationId } = await runToEnd(page, baseURL!, s.id);
  await page.clock.install();
  await page.goto(`/c/${conversationId}`);
  await expect(page.getByTestId("user-message")).toHaveCount(1);
  // Opened: seen.
  await expect
    .poll(
      async () =>
        (
          (await (await page.request.get(`/api/conversations/${conversationId}`)).json()) as {
            newResult: boolean;
          }
        ).newResult,
    )
    .toBe(false);
  // Another run while it is open (no push, no focus change).
  await runToEnd(page, baseURL!, s.id);
  // The view's messages come slowly: the result is marked seen only once they are there.
  await page.route(/\/api\/conversations\/[^/]+\/messages\?limit=100$/, async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.continue();
  });
  const seen = async () =>
    (
      (await (await page.request.get(`/api/conversations/${conversationId}`)).json()) as {
        newResult: boolean;
      }
    ).newResult;
  await page.clock.fastForward(61_000);
  await page.waitForTimeout(1000);
  expect(await seen()).toBe(true);
  await expect(page.getByTestId("user-message")).toHaveCount(2);
  await expect(page.getByTestId("assistant").last()).toHaveAttribute("data-status", "complete");
  await expect
    .poll(
      async () =>
        (
          (await (await page.request.get(`/api/conversations/${conversationId}`)).json()) as {
            newResult: boolean;
          }
        ).newResult,
    )
    .toBe(false);
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  const conv = page.getByTestId("sidebar").getByTestId("conv").filter({ hasText: "열린 예약" });
  await expect(conv).toBeVisible();
  await expect(conv.getByTestId("new-result")).toHaveCount(0);
});

/** A schedule (notifications off) whose result conversation exists and is open on this page, seen. */
async function openResult(page: import("@playwright/test").Page, baseURL: string, name: string) {
  const s = (await (
    await page.request.post("/api/schedules", {
      data: { name, prompt: "열어 둔 채", timing: { type: "daily", time: "08:00" }, notify: false },
      headers: csrf(baseURL),
    })
  ).json()) as { id: string };
  const { conversationId } = await runToEnd(page, baseURL, s.id);
  await page.clock.install();
  await page.goto(`/c/${conversationId}`);
  await expect(page.getByTestId("user-message")).toHaveCount(1);
  const marked = async () =>
    (
      (await (await page.request.get(`/api/conversations/${conversationId}`)).json()) as {
        newResult: boolean;
      }
    ).newResult;
  await expect.poll(marked).toBe(false);
  return { id: s.id, conversationId, marked };
}

test("새 결과: 사이드바가 다른 것을 검색 중이어도 열린 결과 대화가 갱신된다 (review #116)", async ({
  page,
  browser,
  baseURL,
  isMobile,
}) => {
  const me = await newMember(browser, baseURL!, "schedsearch");
  await signIn(page, baseURL!, me);
  const r = await openResult(page, baseURL!, "검색 중 예약");
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.getByRole("searchbox", { name: "내 대화 검색" }).fill("전혀 다른 것");
  await expect(page.getByTestId("sidebar").getByTestId("conv")).toHaveCount(0);
  if (isMobile) await page.getByRole("button", { name: "메뉴 닫기" }).click();
  await runToEnd(page, baseURL!, r.id);
  await page.clock.fastForward(61_000);
  await expect(page.getByTestId("user-message")).toHaveCount(2);
  await expect.poll(r.marked).toBe(false);
});

test("새 결과: 결과 메시지를 못 불러오면 표시가 남는다 (review #116)", async ({ page, browser, baseURL }) => {
  const me = await newMember(browser, baseURL!, "schedfail");
  await signIn(page, baseURL!, me);
  const r = await openResult(page, baseURL!, "실패 예약");
  const latest = /\/api\/conversations\/[^/]+\/messages\?limit=100$/;
  await page.route(latest, (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "x" }) }),
  );
  await runToEnd(page, baseURL!, r.id);
  await page.clock.fastForward(61_000);
  // The client's retry, too.
  await page.waitForTimeout(500);
  await page.clock.fastForward(5_000);
  await page.waitForTimeout(1500);
  expect(await r.marked()).toBe(true);
  await expect(page.getByTestId("user-message")).toHaveCount(1);
  // Readable again: the next look shows it and only then clears the mark.
  await page.unroute(latest);
  await page.clock.fastForward(61_000);
  await expect(page.getByTestId("user-message")).toHaveCount(2);
  await expect.poll(r.marked).toBe(false);
});

test("보내기: 늦게 온 이전 active-run 응답(null)이 방금 시작한 실행을 지우지 않는다 (review #116)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "activerace");
  await signIn(page, baseURL!, me);
  const c = (await (
    await page.request.post("/api/conversations", { data: {}, headers: csrf(baseURL!) })
  ).json()) as {
    id: string;
  };
  await page.goto(`/c/${c.id}`);
  await expect(page.getByRole("textbox", { name: /메시지/ })).toBeVisible();
  let slow = 0;
  let armed = false;
  await page.route(/\/api\/conversations\/[^/]+\/active-run$/, async (route) => {
    // Only the one background read made below is slow (and says "no run"); every other goes to the server.
    if (!armed || slow > 0) return route.continue().catch(() => {});
    slow++;
    await new Promise((r) => setTimeout(r, 1500));
    // The page may have cancelled it meanwhile (that is the fix): then there is nothing to answer.
    await route
      .fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ run: null }) })
      .catch(() => {});
  });
  // A background read of the active run (focus) is on its way, slowly, with "no run"…
  await page.waitForTimeout(5_500);
  armed = true;
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => slow).toBeGreaterThan(0);
  // Every opening of a run's event stream (a stream closed by a stale "no run" would be opened again).
  const streams: string[] = [];
  page.on("request", (r) => {
    if (/\/api\/runs\/[^/]+\/events/.test(r.url())) streams.push(r.url());
  });
  // …when the user sends.
  const box = page.getByRole("textbox", { name: /메시지/ });
  await box.fill("/long 60");
  await box.press("Enter");
  const reply = page.getByTestId("assistant").last();
  await expect(reply).toHaveAttribute("data-status", "streaming", { timeout: 5_000 });
  await page.waitForTimeout(2_000);
  // The stream stayed open: the reply goes on and ends complete.
  await expect(reply).toHaveAttribute("data-status", "complete", { timeout: 15_000 });
  expect((await reply.innerText()).split(/\s+/).length).toBeGreaterThan(30);
  // One stream, never closed and reopened on the way.
  expect(streams).toHaveLength(1);
});

test("결과 링크로 연 화면도 다음 결과를 받아 보이고 표시를 지운다 (review #116)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedlinknext");
  await signIn(page, baseURL!, me);
  const s = (await (
    await page.request.post("/api/schedules", {
      data: { name: "링크 다음 예약", prompt: "다음 결과", timing: { type: "daily", time: "08:00" } },
      headers: csrf(baseURL!),
    })
  ).json()) as { id: string };
  const { conversationId } = await runToEnd(page, baseURL!, s.id);
  const items = (
    (await (await page.request.get("/api/notifications")).json()) as { items: { url: string }[] }
  ).items;
  const url = items[0]!.url;
  const marked = async () =>
    (
      (await (await page.request.get(`/api/conversations/${conversationId}`)).json()) as {
        newResult: boolean;
      }
    ).newResult;
  await page.clock.install();
  await page.goto(url);
  await expect(page.locator(`#${url.split("#")[1]}`)).toBeInViewport();
  await expect.poll(marked).toBe(false);
  // The link's hash stays in the address; the next result still comes into this view.
  await runToEnd(page, baseURL!, s.id);
  expect(await marked()).toBe(true);
  await page.clock.fastForward(61_000);
  await expect(page.getByTestId("user-message")).toHaveCount(2);
  await expect.poll(marked).toBe(false);
  expect(page.url()).toContain("#m-");
});

/** The newest schedule result's message id (from its notification link). */
async function latestResultId(page: import("@playwright/test").Page) {
  const items = (
    (await (await page.request.get("/api/notifications")).json()) as { items: { url: string }[] }
  ).items;
  return items[0]!.url.split("#m-")[1]!;
}

async function idleConversation(page: import("@playwright/test").Page, conversationId: string) {
  await expect
    .poll(
      async () =>
        (
          (await (await page.request.get(`/api/conversations/${conversationId}/active-run`)).json()) as {
            run: unknown;
          }
        ).run,
      { timeout: 10_000, intervals: [20, 50, 100] },
    )
    .toBeNull();
}

test("결과 링크로 찾은 뒤 그 답을 다시 생성·앞 질문을 수정해도 다음 결과가 온다 (review #116)", async ({
  page,
  browser,
  baseURL,
}) => {
  const me = await newMember(browser, baseURL!, "schedlinkregen");
  await signIn(page, baseURL!, me);
  const s = (await (
    await page.request.post("/api/schedules", {
      data: { name: "링크 재생성 예약", prompt: "재생성", timing: { type: "daily", time: "08:00" } },
      headers: csrf(baseURL!),
    })
  ).json()) as { id: string };
  const { conversationId } = await runToEnd(page, baseURL!, s.id);
  const first = await latestResultId(page);
  const marked = async () =>
    (
      (await (await page.request.get(`/api/conversations/${conversationId}`)).json()) as {
        newResult: boolean;
      }
    ).newResult;
  await page.clock.install();
  await page.goto(`/c/${conversationId}#m-${first}`);
  await expect(page.locator(`#m-${first}`)).toBeInViewport();
  await expect.poll(marked).toBe(false);
  // The linked answer is regenerated (another tab): it leaves the list.
  const regen = await page.request.post(`/api/conversations/${conversationId}/messages/${first}/regenerate`, {
    data: {},
    headers: csrf(baseURL!),
  });
  expect(regen.status()).toBe(200);
  await idleConversation(page, conversationId);
  await runToEnd(page, baseURL!, s.id);
  const second = await latestResultId(page);
  await page.clock.fastForward(61_000);
  await expect(page.locator(`#m-${second}`)).toBeVisible();
  await expect.poll(marked).toBe(false);
  // An earlier question is edited (another tab): everything after it leaves, the next result still comes.
  const firstUser = (
    (await (await page.request.get(`/api/conversations/${conversationId}/messages`)).json()) as {
      items: { id: string; role: string }[];
    }
  ).items.find((m) => m.role === "user")!;
  const edited = await page.request.post(
    `/api/conversations/${conversationId}/messages/${firstUser.id}/edit`,
    { data: { lastSeq: 9999, text: "고친 질문" }, headers: csrf(baseURL!) },
  );
  expect(edited.status()).toBe(200);
  await idleConversation(page, conversationId);
  await runToEnd(page, baseURL!, s.id);
  const third = await latestResultId(page);
  await page.clock.fastForward(61_000);
  await expect(page.locator(`#m-${third}`)).toBeVisible();
  await expect.poll(marked).toBe(false);
});

test("결과 링크로 찾은 뒤 그 메시지가 첫 페이지 밖으로 밀려도 다음 결과가 온다 (review #116)", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const me = await newMember(browser, baseURL!, "schedlinkpush");
  await signIn(page, baseURL!, me);
  const s = (await (
    await page.request.post("/api/schedules", {
      data: { name: "링크 밀림 예약", prompt: "밀림", timing: { type: "daily", time: "08:00" } },
      headers: csrf(baseURL!),
    })
  ).json()) as { id: string };
  const { conversationId } = await runToEnd(page, baseURL!, s.id);
  const first = await latestResultId(page);
  const marked = async () =>
    (
      (await (await page.request.get(`/api/conversations/${conversationId}`)).json()) as {
        newResult: boolean;
      }
    ).newResult;
  await page.clock.install();
  await page.goto(`/c/${conversationId}#m-${first}`);
  await expect(page.locator(`#m-${first}`)).toBeInViewport();
  await expect.poll(marked).toBe(false);
  // 51 turns elsewhere (another tab): the linked message is past the first page of 100 now.
  for (let i = 0; i < 51; i++) {
    const sent = await page.request.post(`/api/conversations/${conversationId}/messages`, {
      data: { text: `밀어내기 ${i}` },
      headers: csrf(baseURL!),
    });
    expect(sent.status()).toBe(201);
    await idleConversation(page, conversationId);
  }
  await runToEnd(page, baseURL!, s.id);
  const next = await latestResultId(page);
  await page.clock.fastForward(61_000);
  await expect(page.locator(`#m-${next}`)).toBeVisible();
  await expect.poll(marked).toBe(false);
  await expect(page.getByTestId("link-search-stopped")).toHaveCount(0);
});

test("결과 링크를 지웠다 다시 붙이거나 다른 링크를 거쳐 돌아와도 다시 찾아 간다 (review #116)", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const me = await newMember(browser, baseURL!, "schedlinkback");
  await signIn(page, baseURL!, me);
  const s = (await (
    await page.request.post("/api/schedules", {
      data: { name: "링크 왕복 예약", prompt: "왕복", timing: { type: "daily", time: "08:00" } },
      headers: csrf(baseURL!),
    })
  ).json()) as { id: string };
  const { conversationId } = await runToEnd(page, baseURL!, s.id);
  const a = await latestResultId(page);
  const setHash = (h: string) => page.evaluate((v) => (window.location.hash = v), h);
  await page.clock.install();
  await page.goto(`/c/${conversationId}#m-${a}`);
  await expect(page.locator(`#m-${a}`)).toBeInViewport();
  // The hash goes; meanwhile A falls off the first page (51 turns, then a result the view reads again).
  await setHash("");
  for (let i = 0; i < 51; i++) {
    const sent = await page.request.post(`/api/conversations/${conversationId}/messages`, {
      data: { text: `왕복 ${i}` },
      headers: csrf(baseURL!),
    });
    expect(sent.status()).toBe(201);
    await idleConversation(page, conversationId);
  }
  await runToEnd(page, baseURL!, s.id);
  const newest = await latestResultId(page);
  await page.clock.fastForward(61_000);
  await expect(page.locator(`#m-${newest}`)).toBeVisible();
  await expect(page.locator(`#m-${a}`)).toHaveCount(0);
  // A again: a new link — it is looked for and shown.
  await setHash(`#m-${a}`);
  await expect(page.locator(`#m-${a}`)).toBeInViewport({ timeout: 10_000 });
  // Through a link that is never found (B), and back to A: shown again.
  await page.locator(`#m-${newest}`).scrollIntoViewIfNeeded();
  await expect(page.locator(`#m-${a}`)).not.toBeInViewport();
  await setHash(`#m-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`);
  await expect(page.getByTestId("link-search-stopped")).toBeVisible();
  await setHash(`#m-${a}`);
  await expect(page.locator(`#m-${a}`)).toBeInViewport({ timeout: 10_000 });
  await expect(page.getByTestId("link-search-stopped")).toHaveCount(0);
});
