import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { csrf, newMember, signIn } from "./helpers.js";

/**
 * #510: the browser's session becomes another account's while a page still shows the last one's screens. The page says
 * whose screens a write comes from, so the server refuses it (409 `account_mismatch`) and nothing is saved for anyone;
 * then the new account's screens come. Ordinary saves go through as before.
 */

/** What `signIn` leaves as the password. */
const PASSWORD = "admin-e2e-password-1";
const TEXT = "- 합성 문장 살구나무";

type Member = Awaited<ReturnType<typeof newMember>>;
type Who = Member & { ctx: BrowserContext; page: Page };

/** A new member in a browser of their own: past the temporary password, or (`temporary`) still on it. */
async function member(browser: Browser, baseURL: string, label: string, temporary = false): Promise<Who> {
  const m = await newMember(browser, baseURL, label);
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  if (temporary) await login(page, baseURL, m.email, m.temporaryPassword);
  else await signIn(page, baseURL, m);
  return { ...m, ctx, page };
}
const login = async (page: Page, baseURL: string, email: string, password: string) =>
  expect(
    (
      await page.request.post("/api/auth/login", { data: { email, password }, headers: csrf(baseURL) })
    ).status(),
  ).toBe(200);

/** The browser's session becomes `w`'s, and its page has not heard. */
const become = async (ctx: BrowserContext, w: Who) => ctx.addCookies(await w.ctx.cookies());
/** The notice another tab of this browser gives when its sign-in changes. */
async function notice(ctx: BrowserContext) {
  const tab = await ctx.newPage();
  await tab.goto("/api/health");
  await tab.evaluate(() => new BroadcastChannel("agentlee-auth").postMessage("changed"));
  return tab;
}

test.afterEach(async ({ browser }) => {
  for (const ctx of browser.contexts()) await ctx.close();
});

/** Offline, and the page knows. */
async function goOffline(w: Who) {
  await w.ctx.setOffline(true);
  await expect.poll(() => w.page.evaluate(() => navigator.onLine)).toBe(false);
}

const whoami = (page: Page) => page.getByTestId("whoami");
const panel = (page: Page) => page.getByRole("tabpanel");
const doc = (page: Page, name = "USER.md") => page.getByLabel(`${name} 내용`);
async function openDoc(page: Page) {
  await page.goto("/settings/instructions");
  await page.getByRole("tab", { name: "USER.md" }).click();
  await expect(doc(page)).toBeEditable();
}
const pressSave = (page: Page) => panel(page).getByRole("button", { name: "저장" }).click();
/** Saves on the instructions page as it is — never a reload before it, which would forget the last account. */
async function saveHere(page: Page, text: string, name = "USER.md") {
  await page.getByRole("tab", { name }).click();
  await doc(page, name).fill(text);
  await pressSave(page);
  await expect(panel(page).getByRole("status")).toContainText("저장했어요");
}
/** Whether the server holds the text for `w`, read in `w`'s own browser. */
const holds = async (w: Who, text = TEXT) =>
  (await (await w.page.request.get("/api/instructions")).text()).includes(text.slice(2));

/** Every write of the page to `path`: the account it says, and its answer. */
function writes(page: Page, path: RegExp) {
  const seen: { account: string | undefined; status: number }[] = [];
  page.on("response", (r) => {
    if (r.request().method() === "GET" || !path.test(new URL(r.url()).pathname)) return;
    seen.push({ account: r.request().headers()["x-agentlee-account"], status: r.status() });
  });
  return seen;
}
const DOC = /^\/api\/instructions\//;

test.describe("the session is another account's, and the page does not know", () => {
  test("saving a document: refused, saved for neither, then the new account's screens", async ({
    browser,
    baseURL,
  }) => {
    const [a, b] = [await member(browser, baseURL!, "pa-a"), await member(browser, baseURL!, "pa-b")];
    // The same person's page in another browser: what A holds is read there once this one is B's.
    const other = await browser.newContext({ baseURL: baseURL! });
    await other.addCookies(await a.ctx.cookies());
    const seen = writes(a.page, DOC);
    await openDoc(a.page);
    await doc(a.page).fill(TEXT);
    await become(a.ctx, b);
    await pressSave(a.page);
    await expect(whoami(a.page)).toHaveText(b.name);
    expect(seen).toEqual([{ account: a.id, status: 409 }]);
    await expect(a.page.getByTestId("auth-lock")).toHaveCount(0);
    await expect(a.page).toHaveURL(/\/settings\/instructions\?doc=user$/);
    await expect(a.page.getByText(TEXT.slice(2))).toHaveCount(0);
    expect(await holds(b)).toBe(false);
    expect(await (await other.request.get("/api/instructions")).text()).not.toContain(TEXT.slice(2));
    // And the new account's own save goes through on this page.
    await saveHere(a.page, TEXT);
    expect(seen.at(-1)).toEqual({ account: b.id, status: 200 });
    expect(await holds(b)).toBe(true);
  });

  test("adding a personal connection: refused, added for neither", async ({ browser, baseURL }) => {
    const [a, b] = [await member(browser, baseURL!, "pa-c"), await member(browser, baseURL!, "pa-d")];
    const other = await browser.newContext({ baseURL: baseURL! });
    await other.addCookies(await a.ctx.cookies());
    const seen = writes(a.page, /^\/api\/connections$/);
    await a.page.goto("/settings");
    const section = a.page.locator("#connections");
    await section.getByLabel("API 키", { exact: true }).fill(`sk-ant-e2e${"synthetic".repeat(4)}`);
    await become(a.ctx, b);
    await section.getByRole("button", { name: "연결 추가" }).click();
    await expect(whoami(a.page)).toHaveText(b.name);
    expect(seen).toEqual([{ account: a.id, status: 409 }]);
    for (const request of [b.page.request, other.request])
      expect(((await (await request.get("/api/connections")).json()) as { items: unknown[] }).items).toEqual(
        [],
      );
  });

  test("back to the first account before the check: unlocked, the text still there, and saved", async ({
    browser,
    baseURL,
  }) => {
    const [a, b] = [await member(browser, baseURL!, "pa-e"), await member(browser, baseURL!, "pa-f")];
    const own = await a.ctx.cookies();
    const seen = writes(a.page, DOC);
    await openDoc(a.page);
    await doc(a.page).fill(TEXT);
    let hold = true;
    await a.page.route("**/api/auth/state", (route) => (hold ? route.abort() : route.fallback()));
    await become(a.ctx, b);
    await pressSave(a.page);
    const lock = a.page.getByTestId("auth-lock");
    await expect(lock).toBeVisible();
    await a.ctx.addCookies(own);
    hold = false;
    await lock.getByRole("button", { name: "다시 확인" }).click();
    await expect(lock).toHaveCount(0);
    await expect(doc(a.page)).toHaveValue(TEXT);
    await pressSave(a.page);
    await expect(panel(a.page).getByRole("status")).toContainText("저장했어요");
    expect(seen).toEqual([
      { account: a.id, status: 409 },
      { account: a.id, status: 200 },
    ]);
    expect([await holds(a), await holds(b)]).toEqual([true, false]);
  });

  test("pressed offline: checked once back online, saved for neither", async ({ browser, baseURL }) => {
    const [a, b] = [await member(browser, baseURL!, "pa-g"), await member(browser, baseURL!, "pa-h")];
    const seen = writes(a.page, DOC);
    await openDoc(a.page);
    await doc(a.page).fill(TEXT);
    await goOffline(a);
    await pressSave(a.page);
    expect(seen).toEqual([]);
    await become(a.ctx, b);
    await a.ctx.setOffline(false);
    await expect(whoami(a.page)).toHaveText(b.name);
    expect(seen).toEqual([{ account: a.id, status: 409 }]);
    expect(await holds(b)).toBe(false);
  });
});

test.describe("ordinary saves go through", () => {
  test("one tab: a login, a logout, another account past its temporary password, the first one again", async ({
    browser,
    baseURL,
    isMobile,
  }) => {
    const [a, b] = [await member(browser, baseURL!, "pa-i"), await newMember(browser, baseURL!, "pa-j")];
    const page = await (await browser.newContext({ baseURL: baseURL! })).newPage();
    const seen = writes(page, DOC);
    const enter = async (email: string, password: string) => {
      await page.getByLabel("이메일").fill(email);
      await page.getByLabel("비밀번호").fill(password);
      await page.getByRole("button", { name: "로그인" }).click();
    };
    const leave = async () => {
      if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
      await page.getByRole("button", { name: "로그아웃" }).click();
    };
    await page.goto("/settings/instructions");
    await enter(a.email, PASSWORD);
    await saveHere(page, "- 하나");
    await leave();
    await enter(b.email, b.temporaryPassword);
    await page.getByLabel("현재 비밀번호").fill(b.temporaryPassword);
    await page.getByLabel(/^새 비밀번호 \(/).fill(PASSWORD);
    await page.getByLabel("새 비밀번호 확인").fill(PASSWORD);
    await page.getByRole("button", { name: "변경", exact: true }).click();
    await expect(whoami(page)).toHaveText(b.name);
    await saveHere(page, "- 둘");
    await leave();
    await enter(a.email, PASSWORD);
    await expect(whoami(page)).toHaveText(a.name);
    await saveHere(page, "- 셋");
    expect(seen).toEqual([a.id, b.id, a.id].map((account) => ({ account, status: 200 })));
  });

  test("two tabs: both save after one of them signed in as someone else", async ({ browser, baseURL }) => {
    const [a, b] = [await member(browser, baseURL!, "pa-k"), await member(browser, baseURL!, "pa-l")];
    const second = await a.ctx.newPage();
    const seen = [writes(a.page, DOC), writes(second, DOC)];
    // A document each: a tab that has not read the other's newer version may not save over it.
    for (const page of [a.page, second]) await page.goto("/settings/instructions");
    await saveHere(second, "- 하나", "SOUL.md");
    await saveHere(a.page, "- 둘");
    await become(a.ctx, b);
    await notice(a.ctx);
    for (const page of [a.page, second]) await expect(whoami(page)).toHaveText(b.name);
    await saveHere(a.page, "- 셋");
    await saveHere(second, "- 넷", "SOUL.md");
    expect(seen).toEqual([1, 2].map(() => [a.id, b.id].map((account) => ({ account, status: 200 }))));
  });

  test("pressed offline by the same account: saved once back online", async ({ browser, baseURL }) => {
    const a = await member(browser, baseURL!, "pa-m");
    const seen = writes(a.page, DOC);
    await openDoc(a.page);
    await doc(a.page).fill(TEXT);
    await goOffline(a);
    await pressSave(a.page);
    expect(seen).toEqual([]);
    await a.ctx.setOffline(false);
    await expect(panel(a.page).getByRole("status")).toContainText("저장했어요");
    expect(seen).toEqual([{ account: a.id, status: 200 }]);
    expect(await holds(a)).toBe(true);
  });

  test("with the service worker in charge of the page: saved, and it passes the account on", async ({
    browser,
    baseURL,
  }) => {
    const a = await member(browser, baseURL!, "pa-n");
    const seen = writes(a.page, DOC);
    await a.page.goto("/");
    await a.page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await openDoc(a.page);
    await expect.poll(() => a.page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await doc(a.page).fill(TEXT);
    await pressSave(a.page);
    await expect(panel(a.page).getByRole("status")).toContainText("저장했어요");
    expect(seen).toEqual([{ account: a.id, status: 200 }]);
  });
});

test.describe("the temporary password's form", () => {
  const fields = (page: Page) => [
    page.getByLabel("현재 비밀번호"),
    page.getByLabel(/^새 비밀번호 \(/),
    page.getByLabel("새 비밀번호 확인"),
  ];
  const change = (page: Page) => page.getByRole("button", { name: "변경", exact: true });
  async function type(page: Page, ...values: [string, string, string]) {
    for (const [i, field] of fields(page).entries()) await field.fill(values[i]!);
  }

  /** What A's form shows when the session becomes B's (who has a temporary password too). */
  const LEFT: Record<string, (page: Page) => Promise<void>> = {
    "typed text": (page) => type(page, "synthetic-one-1", "synthetic-two-2", "synthetic-two-2"),
    "the server's refusal": async (page) => {
      await type(page, "synthetic-one-1", "synthetic-two-2", "synthetic-two-2");
      await change(page).click();
      await expect(page.getByRole("alert")).toBeVisible();
    },
    "two new passwords that differ": async (page) => {
      await type(page, "synthetic-one-1", "synthetic-two-2", "synthetic-two-3");
      await change(page).click();
      await expect(page.getByText("새 비밀번호가 서로 달라요.")).toBeVisible();
    },
    "a change under way": async (page) => {
      await page.route("**/api/auth/password", () => undefined);
      await type(page, "synthetic-one-1", "synthetic-two-2", "synthetic-two-2");
      await change(page).click();
      await expect(change(page)).toBeDisabled();
    },
  };
  for (const [left, make] of Object.entries(LEFT))
    test(`${left}: gone once the session is another account's`, async ({ browser, baseURL }) => {
      const a = await member(browser, baseURL!, "pa-o", true);
      const b = await member(browser, baseURL!, "pa-p", true);
      await a.page.goto("/");
      await make(a.page);
      await become(a.ctx, b);
      await notice(a.ctx);
      for (const field of fields(a.page)) await expect(field).toHaveValue("");
      await expect(a.page.getByRole("alert")).toHaveCount(0);
      await expect(change(a.page)).toBeEnabled();
    });

  test("the same account read again: the typed text stays", async ({ browser, baseURL }) => {
    const a = await member(browser, baseURL!, "pa-q", true);
    await a.page.goto("/");
    await type(a.page, "synthetic-one-1", "synthetic-two-2", "synthetic-two-3");
    await change(a.page).click();
    const again = a.page.waitForResponse("**/api/auth/state");
    await notice(a.ctx);
    await (await again).finished();
    await a.page.waitForTimeout(300);
    for (const [i, value] of ["synthetic-one-1", "synthetic-two-2", "synthetic-two-3"].entries())
      await expect(fields(a.page)[i]!).toHaveValue(value);
    await expect(a.page.getByText("새 비밀번호가 서로 달라요.")).toBeVisible();
  });
});
