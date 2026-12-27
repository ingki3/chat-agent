import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { ADMIN, MOM, SON, csrf, newConversation, newMember, signIn, useAccount } from "./helpers.js";

/**
 * 새 버전 안내 (#262). Every `/api` answer names the server's build (`X-App-Build`, the entry file of the served
 * `index.html`); a tab whose own entry script differs shows "새 버전이 있어요 · 새로고침" and never reloads by itself.
 * "Another build" is made here by rewriting that header on one kind of answer at a time (`page.route`), the others
 * left as the server sent them — so each way the page learns of a build is shown to work on its own.
 */

const OLD = "index-OLDBUILD0.js";
const STALE = "화면이 최신이 아니에요. 새로고침해 주세요.";
/** The layout checks run at the narrowest width the app is made for (the mobile project is 412px wide). */
const NARROW = { width: 390, height: 844 };
const banner = (page: Page) => page.getByTestId("build-banner");
const composer = (page: Page) => page.getByLabel("메시지 입력");

// Before the page closes, the routes registered by then are removed and their running handlers finish (#312): one
// still in `route.fetch()` when the test ends — a read the page made last, e.g. after the tab was shown again —
// would fail with "route.fetch: Test ended".
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

/** Document loads of the main frame: the first page load, a reload, an intentional outer-login reload. */
function countLoads(page: Page) {
  const n = { count: 0 };
  page.on("request", (r) => {
    if (r.isNavigationRequest() && r.frame() === page.mainFrame() && r.resourceType() === "document")
      n.count++;
  });
  return n;
}

/** The answer as the server sent it, but naming `build`. */
async function asBuild(route: Route, build: string) {
  const res = await route.fetch();
  await route.fulfill({ response: res, headers: { ...res.headers(), "x-app-build": build } });
}

/** This document's build: its entry module script's file name. */
const pageEntry = (page: Page) =>
  page.evaluate(
    () =>
      [...document.querySelectorAll('script[type="module"][src]')]
        .map((s) => s.getAttribute("src") ?? "")
        .find((s) => /\/assets\/index-[\w-]+\.js$/.test(s))
        ?.split("/")
        .pop() ?? null,
  );

/** What the server answers `/api/health` with, asked by the page itself (no route in between). */
const healthBuild = (page: Page) =>
  page.evaluate(async () => (await fetch("/api/health")).headers.get("x-app-build"));

/** "The tab was shown again": what the page and TanStack Query listen for. */
const tabShown = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));

async function openChat(page: Page, baseURL: string, title: string) {
  await useAccount(page, SON);
  const c = await newConversation(page.request, baseURL, `${title} ${Date.now()}`);
  await page.goto(`/c/${c.id}`);
  await expect(page.locator(".topbar .title")).toHaveText(c.title);
  return c;
}

test.describe("at 390px", () => {
  test.use({ viewport: NARROW });

  test("an answer of another build: the banner, no reload of its own, the draft kept; its button reloads once into the server's build", async ({
    page,
    baseURL,
  }) => {
    const loads = countLoads(page);
    await openChat(page, baseURL!, "새 버전");
    expect(loads.count).toBe(1);
    // The server names the build this page was loaded from.
    const entry = await pageEntry(page);
    expect(entry).toMatch(/^index-[\w-]+\.js$/);
    expect(await healthBuild(page)).toBe(entry);
    await expect(banner(page)).toHaveCount(0);

    await composer(page).fill("쓰는 중인 글");
    // A release happened: the login re-check (tab shown again) is answered by another build.
    await page.route("**/api/auth/state", (r) => asBuild(r, OLD));
    await tabShown(page);
    await expect(banner(page)).toBeVisible();
    await expect(banner(page)).toHaveText(/새 버전이 있어요.*새로고침/);
    await expect(banner(page).getByRole("button", { name: "새로고침" })).toBeVisible();

    // Nothing reloads by itself; the draft and the screen stay; the composer is still on screen below the banner.
    await page.waitForTimeout(1500);
    expect(loads.count).toBe(1);
    await expect(composer(page)).toHaveValue("쓰는 중인 글");
    await expect(composer(page)).toBeInViewport({ ratio: 1 });
    const fit = await page.evaluate(() => ({
      doc: document.documentElement.scrollHeight,
      win: window.innerHeight,
      bannerBottom: document.querySelector('[data-testid="build-banner"]')!.getBoundingClientRect().bottom,
      appTop: document.querySelector(".app")!.getBoundingClientRect().top,
    }));
    expect(fit.doc).toBeLessThanOrEqual(fit.win); // the shell shrank; the document does not scroll
    expect(fit.appTop).toBeGreaterThanOrEqual(fit.bannerBottom - 0.5); // below the banner, not under it

    // The button: one reload. The new document is the server's build — no banner.
    await page.unroute("**/api/auth/state");
    await banner(page).getByRole("button", { name: "새로고침" }).click();
    await expect.poll(() => loads.count).toBe(2);
    await expect(composer(page)).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
    const after = await pageEntry(page);
    expect(after).toMatch(/^index-[\w-]+\.js$/); // the new document has an entry file of its own
    expect(await healthBuild(page)).toBe(after);
    await page.waitForTimeout(500);
    expect(loads.count).toBe(2);
  });

  test("the sign-in card shows the banner too, above it", async ({ page }) => {
    await page.route("**/api/auth/state", (r) => asBuild(r, OLD));
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Agent Lee", exact: true })).toBeVisible();
    await expect(banner(page)).toBeVisible();
    const box = await page.evaluate(() => ({
      banner: document.querySelector('[data-testid="build-banner"]')!.getBoundingClientRect().bottom,
      card: document.querySelector(".card")!.getBoundingClientRect().top,
    }));
    expect(box.card).toBeGreaterThan(box.banner);
  });
});

test("미디어 생성 tab (#262's case): an unknown settings field reads as a fault of the same build, as 'reload' from another", async ({
  page,
}) => {
  await useAccount(page, ADMIN);
  const answer: { build?: string } = {}; // no build: the server's own header
  await page.route("**/api/admin/media", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const body = (await res.json()) as { settings: Record<string, unknown> };
    body.settings.futureSwitch = true; // a field a newer server added
    const headers = { ...res.headers() };
    delete headers["content-length"];
    if (answer.build) headers["x-app-build"] = answer.build;
    else expect(headers["x-app-build"]).toMatch(/^index-[\w-]+\.js$/);
    await route.fulfill({ status: res.status(), headers, json: body });
  });
  const loads = countLoads(page);
  await page.goto("/admin?tab=media");
  const alert = page.getByRole("alert").filter({ hasText: "다시 시도" });
  // Same build: what was wrong — not "no connection", no banner.
  await expect(alert).toContainText("서버 응답의 형식이 예상과 달라요.", { timeout: 10_000 });
  await expect(page.locator("body")).not.toContainText("서버에 연결하지 못했어요");
  await expect(banner(page)).toHaveCount(0);

  // The same answer from another build: reload — and the banner.
  answer.build = OLD;
  await alert.getByRole("button", { name: "다시 시도" }).click();
  await expect(alert).toContainText(STALE, { timeout: 10_000 });
  await expect(banner(page)).toBeVisible();
  expect(loads.count).toBe(1);

  // The server as it is: the reload shows the tab.
  await page.unroute("**/api/admin/media");
  await banner(page).getByRole("button", { name: "새로고침" }).click();
  await expect(page.getByRole("region", { name: "미디어 생성" })).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  expect(loads.count).toBe(2);
  const entry = await pageEntry(page);
  expect(entry).toMatch(/^index-[\w-]+\.js$/);
  expect(await healthBuild(page)).toBe(entry);
});

test("the media settings save's answer alone from another build: its failure says 'reload' (the server untouched)", async ({
  page,
}) => {
  await useAccount(page, ADMIN);
  await page.goto("/admin?tab=media");
  const form = page.getByRole("form", { name: "미디어 생성 설정" });
  const limit = form.getByLabel("1인당 하루 비용 한도 (USD)");
  await expect(limit).toBeEnabled();
  await expect(banner(page)).toHaveCount(0);
  // The save is answered here (settings are server-wide: media-admin.spec.ts writes them): today's status, as a
  // newer server would send it — one settings field more — naming another build.
  let saves = 0;
  await page.route("**/api/admin/media/settings", async (route) => {
    saves++;
    const now = (await (await page.request.get("/api/admin/media")).json()) as {
      settings: Record<string, unknown>;
    };
    now.settings.futureSwitch = true;
    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/json", "x-app-build": OLD },
      json: now,
    });
  });
  await limit.fill("33");
  await form.getByRole("button", { name: "확인하고 저장" }).click();
  await expect(form.getByRole("alert")).toContainText(STALE);
  await expect(form.getByRole("alert")).not.toContainText("오류가 났어요");
  await expect(banner(page)).toBeVisible();
  expect(saves).toBe(1);
});

/** Sends a FakeRuntime command as `request`'s user and waits until the run has ended (as artifacts.spec.ts). */
async function runCommand(request: APIRequestContext, baseURL: string, conversationId: string, text: string) {
  const r = await request.post(`/api/conversations/${conversationId}/messages`, {
    data: { text },
    headers: { ...csrf(baseURL), "Idempotency-Key": `e2e-${Date.now()}-${Math.random()}` },
  });
  expect(r.status()).toBe(201);
  const { run } = (await r.json()) as { run: { id: string } };
  await expect
    .poll(
      async () => ((await (await request.get(`/api/runs/${run.id}`)).json()) as { status: string }).status,
    )
    .toBe("done");
}

test("an artifact's read alone from another build: the page says 'reload', not 'could not load'", async ({
  page,
  baseURL,
}) => {
  await useAccount(page, MOM);
  const conv = await newConversation(page.request, baseURL!, `배너 아티팩트 ${Date.now()}`);
  await runCommand(page.request, baseURL!, conv.id, "/artifact markdown 배너 메모\n# 메모");
  const list = (await (await page.request.get(`/api/conversations/${conv.id}/artifacts`)).json()) as {
    items: { id: string }[];
  };
  const id = list.items[0]!.id;
  // A newer server's artifact: a kind this page does not know.
  await page.route(new RegExp(`/api/artifacts/${id}$`), async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as Record<string, unknown>;
    const headers: Record<string, string> = { ...res.headers(), "x-app-build": OLD };
    delete headers["content-length"];
    await route.fulfill({ status: res.status(), headers, json: { ...body, kind: "hologram" } });
  });
  await page.goto(`/a/${id}`);
  await expect(page.getByText(STALE)).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("body")).not.toContainText("불러오지 못했어요.");
  await expect(banner(page)).toBeVisible();
});

test.describe("each way of learning the build, alone", () => {
  test("an upload's answer", async ({ page, baseURL }) => {
    await openChat(page, baseURL!, "업로드 빌드");
    await page.route("**/api/conversations/*/files", (r) =>
      r.request().method() === "POST" ? asBuild(r, OLD) : r.continue(),
    );
    await expect(banner(page)).toHaveCount(0);
    await page
      .getByTestId("file-input")
      .setInputFiles([{ name: "메모.txt", mimeType: "text/plain", buffer: Buffer.from("안녕하세요") }]);
    await expect(banner(page)).toBeVisible();
  });

  test("a run's event stream (its headers are unreadable: /api/health when it opens)", async ({
    page,
    baseURL,
  }) => {
    await openChat(page, baseURL!, "스트림 빌드");
    await page.route("**/api/health", (r) => asBuild(r, OLD));
    await page.waitForTimeout(1000);
    await expect(banner(page)).toHaveCount(0); // nothing asked /api/health yet
    await composer(page).fill("/long 30");
    await composer(page).press("Enter");
    await expect(banner(page)).toBeVisible();
    // The reply goes on below the banner: the stream is not touched.
    const reply = page.getByTestId("assistant").last();
    await expect(reply).toContainText("단어30", { timeout: 15_000 });
    await expect(reply).toHaveAttribute("data-status", "complete");
  });

  test("the tab shown again (/api/health)", async ({ page, baseURL }) => {
    await openChat(page, baseURL!, "다시 보임");
    await page.route("**/api/health", (r) => asBuild(r, OLD));
    await page.waitForTimeout(500);
    await expect(banner(page)).toHaveCount(0);
    await tabShown(page);
    await expect(banner(page)).toBeVisible();
  });

  test("the reference download's own fetch", async ({ page, browser, baseURL }) => {
    const son = await newMember(browser, baseURL!, "build-refs", true);
    await signIn(page, baseURL!, son);
    await page.goto("/");
    await composer(page).fill("/cite conflict");
    await page.getByRole("button", { name: "보내기" }).click();
    await expect(page.getByTestId("source-note")).toHaveCount(1, { timeout: 15_000 });
    await page.route(/\/references\/download\?/, (r) => asBuild(r, OLD));
    await page.getByTestId("references-open").click();
    const dialog = page.getByRole("dialog", { name: "참고문헌 내보내기" });
    await expect(dialog.getByTestId("references-entry").first()).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
    await Promise.all([page.waitForEvent("download"), dialog.getByTestId("references-txt").click()]);
    await expect(banner(page)).toBeVisible();
  });
});

test.describe("what stays as it was", () => {
  test("server and /api/health both unreachable: no banner, no reload; back again, the screen recovers", async ({
    page,
    baseURL,
  }) => {
    const loads = countLoads(page);
    await openChat(page, baseURL!, "연결 끊김");
    await page.route("**/api/**", (r) => r.abort("connectionrefused"));
    await tabShown(page);
    await expect(page.getByText("서버에 연결하지 못했어요.").first()).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(1000);
    await expect(banner(page)).toHaveCount(0);
    expect(loads.count).toBe(1);
    await page.unroute("**/api/**");
    await tabShown(page);
    await expect(composer(page)).toBeVisible({ timeout: 10_000 });
    await expect(banner(page)).toHaveCount(0);
    expect(loads.count).toBe(1);
  });

  test("an app 401 re-checks the login (no reload, no banner)", async ({ page, baseURL }) => {
    const states: string[] = [];
    page.on("request", (r) => {
      if (new URL(r.url()).pathname === "/api/auth/state") states.push(r.url());
    });
    const loads = countLoads(page);
    await useAccount(page, SON);
    const c = await newConversation(page.request, baseURL!, `401 ${Date.now()}`);
    // The sidebar's first list read finds the session gone (as the server would answer it, its build named).
    // Only the first; the rest go on. Not `{ times: 1 }` (#325): Playwright then turns the interception off, and a
    // call leaving at that moment — the login check right after this 401 — can get no `request` event.
    let refused = 0;
    await page.route(/\/api\/conversations\?/, async (r) => {
      if (refused > 0) return r.fallback();
      refused++;
      const res = await r.fetch();
      await r.fulfill({
        status: 401,
        headers: { "content-type": "application/json", "x-app-build": res.headers()["x-app-build"] ?? "" },
        json: { error: "unauthenticated" },
      });
    });
    await page.goto(`/c/${c.id}`);
    await expect.poll(() => refused).toBe(1);
    // The login is asked again (it is still valid: the screen stays).
    await expect.poll(() => states.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    await expect(composer(page)).toBeVisible();
    await page.waitForTimeout(1000);
    await expect(banner(page)).toHaveCount(0);
    expect(loads.count).toBe(1);
  });

  test("an outer login running out still reloads once — and only once, from another build too", async ({
    page,
  }) => {
    await useAccount(page, SON);
    const loads = countLoads(page);
    // Only the first; the reload's own goes to the server (no `{ times: 1 }` — see above).
    let refused = false;
    await page.route("**/api/auth/state", (r) => {
      if (refused) return r.fallback();
      refused = true;
      return r.fulfill({
        status: 401,
        headers: { "content-type": "application/json", "x-app-build": OLD },
        json: { error: "access_denied" },
      });
    });
    await page.goto("/");
    await expect.poll(() => loads.count).toBe(2);
    await expect(composer(page)).toBeVisible();
    await page.waitForTimeout(1500);
    expect(loads.count).toBe(2);
    await expect(banner(page)).toHaveCount(0);
  });
});

/** A markdown artifact of MOM's (FakeRuntime `/artifact`), with `versions` versions. */
async function momArtifact(page: Page, baseURL: string, versions = 1) {
  await useAccount(page, MOM);
  const conv = await newConversation(page.request, baseURL, `배너 아티팩트 ${Date.now()}`);
  await runCommand(page.request, baseURL, conv.id, "/artifact markdown 배너 메모\n# 첫 메모");
  const list = (await (await page.request.get(`/api/conversations/${conv.id}/artifacts`)).json()) as {
    items: { id: string }[];
  };
  const id = list.items[0]!.id;
  for (let v = 2; v <= versions; v++)
    await runCommand(page.request, baseURL, conv.id, `/artifact-update ${id} content\n# 메모 ${v}`);
  return id;
}

test("an artifact revert's answer alone from another build: it says 'reload', not 'could not revert'", async ({
  page,
  baseURL,
}) => {
  const id = await momArtifact(page, baseURL!, 2);
  await page.goto(`/a/${id}?v=1`);
  await expect(page.getByTestId("artifact-text")).toHaveAttribute("data-version", "1");
  // Answered here (the artifact is not really reverted): a newer server's answer this page cannot read.
  let reverts = 0;
  await page.route(new RegExp(`/api/artifacts/${id}/revert$`), (route) => {
    reverts++;
    return route.fulfill({
      status: 200,
      headers: { "content-type": "application/json", "x-app-build": OLD },
      json: { id, kind: "hologram" },
    });
  });
  await page.getByRole("button", { name: "이 버전으로 되돌리기" }).click();
  await expect(page.getByRole("alert").filter({ hasText: STALE })).toBeVisible();
  await expect(page.getByText("되돌리지 못했어요.")).toHaveCount(0);
  await expect(banner(page)).toBeVisible();
  expect(reverts).toBe(1);
});

test("a document artifact's reference: a field this page does not know says why — never 'loading' for good", async ({
  page,
  baseURL,
}) => {
  const id = await momArtifact(page, baseURL!);
  // The artifact made to look like a `document` one (#49): its detail and its version answered from here.
  const REF = { fileId: "f_test", name: "보고서.docx", mimeType: "application/vnd.test+zip" };
  const answers: { ref: Record<string, unknown>; build?: string } = { ref: REF };
  await page.route(new RegExp(`/api/artifacts/${id}$`), async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as Record<string, unknown>;
    const headers: Record<string, string> = { ...res.headers() };
    delete headers["content-length"];
    await route.fulfill({ status: res.status(), headers, json: { ...body, kind: "document" } });
  });
  await page.route(new RegExp(`/api/artifacts/${id}/versions/1$`), async (route) => {
    const res = await route.fetch();
    const headers: Record<string, string> = { ...res.headers() };
    delete headers["content-length"];
    if (answers.build) headers["x-app-build"] = answers.build;
    await route.fulfill({
      status: 200,
      headers,
      json: { version: 1, kind: "document", content: JSON.stringify(answers.ref) },
    });
  });
  await page.goto(`/a/${id}`);
  await expect(page.getByTestId("document-download")).toContainText("보고서.docx 내려받기");

  // Same build, one field more: what was wrong.
  answers.ref = { ...REF, pages: 3 };
  await page.reload();
  await expect(page.getByText("서버 응답의 형식이 예상과 달라요.")).toBeVisible();
  await expect(page.getByText("문서를 불러오는 중이에요.")).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);

  // Another build: reload — and the banner.
  answers.build = OLD;
  await page.reload();
  await expect(page.getByText(STALE)).toBeVisible();
  await expect(page.getByText("문서를 불러오는 중이에요.")).toHaveCount(0);
  await expect(banner(page)).toBeVisible();
});

test.describe("review round 3: family sharing", () => {
  test("the family list unreadable: the picker says why instead of asking to pick someone", async ({
    page,
  }) => {
    await useAccount(page, SON);
    const answers: { build?: string } = {};
    await page.route("**/api/share-targets", async (route) => {
      const res = await route.fetch();
      const headers: Record<string, string> = { ...res.headers() };
      delete headers["content-length"];
      if (answers.build) headers["x-app-build"] = answers.build;
      await route.fulfill({ status: 200, headers, json: { items: "a newer shape" } });
    });
    await page.goto("/shared");
    // The page's share form says it (once on the page); its picker drops the prompt.
    const picker = page.getByRole("form", { name: "가족에게 공유" });
    await expect(picker.getByTestId("share-targets-error")).toHaveText("서버 응답의 형식이 예상과 달라요.", {
      timeout: 10_000,
    });
    await expect(picker.getByTestId("share-no-target")).toHaveCount(0);
    await expect(banner(page)).toHaveCount(0);

    answers.build = OLD;
    await page.reload();
    await expect(picker.getByTestId("share-targets-error")).toHaveText(STALE, { timeout: 10_000 });
    await expect(picker.getByTestId("share-no-target")).toHaveCount(0);
    await expect(banner(page)).toBeVisible();
  });

  test("the family list unreadable with an active share: the dialog says it once, no picker asks", async ({
    page,
    baseURL,
  }) => {
    const id = await momArtifact(page, baseURL!);
    const made = await page.request.post(`/api/artifacts/${id}/shares`, {
      data: { target: { audience: "family" }, mode: "live" },
      headers: csrf(baseURL!),
    });
    expect(made.ok()).toBe(true);
    await page.route("**/api/share-targets", async (route) => {
      const res = await route.fetch();
      const headers: Record<string, string> = { ...res.headers() };
      delete headers["content-length"];
      await route.fulfill({ status: 200, headers, json: { items: "a newer shape" } });
    });
    await page.goto(`/a/${id}`);
    await page.getByTestId("share-open").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByTestId("my-share")).toHaveCount(1);
    await expect(dialog.getByTestId("share-targets")).toHaveCount(2); // the share's picker and the new one
    await expect(dialog.getByTestId("share-targets-error")).toHaveCount(1, { timeout: 10_000 });
    await expect(dialog.getByText("서버 응답의 형식이 예상과 달라요.")).toHaveCount(1);
    await expect(dialog.getByTestId("share-no-target")).toHaveCount(0);
  });

  test("the share list and the family list both unreadable: the same sentence once, different causes each", async ({
    page,
    baseURL,
  }) => {
    const id = await momArtifact(page, baseURL!);
    const answers: { build?: string | undefined; targets: "misfit" | "refused" } = { targets: "misfit" };
    const misfit = async (route: Route) => {
      const res = await route.fetch();
      const headers: Record<string, string> = { ...res.headers() };
      delete headers["content-length"];
      if (answers.build) headers["x-app-build"] = answers.build;
      await route.fulfill({ status: 200, headers, json: { items: "a newer shape" } });
    };
    await page.route(new RegExp(`/api/artifacts/${id}/shares$`), (route) =>
      route.request().method() === "GET" ? misfit(route) : route.continue(),
    );
    await page.route("**/api/share-targets", (route) =>
      answers.targets === "misfit"
        ? misfit(route)
        : route.fulfill({ status: 500, contentType: "application/json", json: { error: "e2e_refused" } }),
    );
    const open = async () => {
      await page.goto(`/a/${id}`);
      await page.getByTestId("share-open").click();
      return page.getByRole("dialog");
    };
    /** Both failures are on screen: the list's (its status line) and the family's (no prompt to pick anyone). */
    const bothFailed = async (dialog: ReturnType<Page["getByRole"]>) => {
      await expect(dialog.getByTestId("share-status")).toHaveText(
        "공유 상태를 확인할 수 없어요. 잠시 뒤 다시 열어 보세요.",
        { timeout: 10_000 },
      );
      await expect(dialog.getByTestId("share-no-target")).toHaveCount(0, { timeout: 10_000 });
    };
    let dialog = await open();
    await bothFailed(dialog);
    await expect(dialog.getByText("서버 응답의 형식이 예상과 달라요.")).toHaveCount(1);

    answers.build = OLD;
    dialog = await open();
    await bothFailed(dialog);
    await expect(dialog.getByText(STALE)).toHaveCount(1);
    await expect(banner(page)).toBeVisible();

    answers.build = undefined;
    answers.targets = "refused";
    dialog = await open();
    await bothFailed(dialog);
    await expect(dialog.getByText("서버 응답의 형식이 예상과 달라요.")).toHaveCount(1, { timeout: 10_000 });
    await expect(dialog.getByTestId("share-targets-error")).toHaveText(
      "서버에서 문제가 생겼어요. 잠시 뒤 다시 확인해 주세요.",
      {
        timeout: 10_000,
      },
    );
  });

  test("the share list unreadable: the dialog says it once", async ({ page, baseURL }) => {
    const id = await momArtifact(page, baseURL!);
    await page.route(new RegExp(`/api/artifacts/${id}/shares$`), async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const res = await route.fetch();
      const headers: Record<string, string> = { ...res.headers() };
      delete headers["content-length"];
      await route.fulfill({ status: 200, headers, json: { items: "a newer shape" } });
    });
    await page.goto(`/a/${id}`);
    await page.getByTestId("share-open").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("서버 응답의 형식이 예상과 달라요.")).toHaveCount(1, { timeout: 10_000 });
    // The status line keeps its own words for a failed read.
    await expect(dialog.getByTestId("share-status")).toHaveText(
      "공유 상태를 확인할 수 없어요. 잠시 뒤 다시 열어 보세요.",
    );
  });
});

test("a document's refetch from another build while its link is cached: the banner says so (#262 replan: the cached link stays)", async ({
  page,
  baseURL,
}) => {
  const id = await momArtifact(page, baseURL!);
  const REF = { fileId: "f_test", name: "보고서.docx", mimeType: "application/vnd.test+zip" };
  const answers: { ref: Record<string, unknown>; build?: string } = { ref: REF };
  await page.route(new RegExp(`/api/artifacts/${id}$`), async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as Record<string, unknown>;
    const headers: Record<string, string> = { ...res.headers() };
    delete headers["content-length"];
    await route.fulfill({ status: res.status(), headers, json: { ...body, kind: "document" } });
  });
  let reads = 0;
  await page.route(new RegExp(`/api/artifacts/${id}/versions/1$`), async (route) => {
    reads++;
    const res = await route.fetch();
    const headers: Record<string, string> = { ...res.headers() };
    delete headers["content-length"];
    if (answers.build) headers["x-app-build"] = answers.build;
    await route.fulfill({
      status: 200,
      headers,
      json: { version: 1, kind: "document", content: JSON.stringify(answers.ref) },
    });
  });
  await page.goto(`/a/${id}`);
  await expect(page.getByTestId("document-download")).toBeVisible();
  const before = reads;
  // A release meanwhile: the next read of the same version (the tab shown again, past the 5 s stale time).
  answers.ref = { ...REF, pages: 3 };
  answers.build = OLD;
  await page.waitForTimeout(5_500);
  await tabShown(page);
  await expect.poll(() => reads, { timeout: 10_000 }).toBeGreaterThan(before);
  await expect(banner(page)).toBeVisible();
});
