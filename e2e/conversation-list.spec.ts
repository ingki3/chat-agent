import { expect, test, type Locator, type Page } from "@playwright/test";
import { ADMIN, csrf, newConversation, newMember, ownAccount, useAccount } from "./helpers.js";

/**
 * #712: the sidebar shows every pinned conversation and the ten most recently used; all of them are on
 * `/conversations`, by date. The shortcuts stay at the sidebar's foot.
 */

const DAY = 86_400_000;
const LIST = /\/api\/conversations(\?|$)/;
const TEN = Array.from({ length: 10 }, (_, i) => i);

type Conv = { id: string; title: string; updatedAt: number; newResult?: boolean };

const side = (page: Page) => page.getByTestId("sidebar");
const sideTitles = (page: Page) => side(page).getByTestId("conv").locator(".t").allTextContents();
const rows = (page: Page) => page.getByTestId("all-conv");
const box = (page: Page) => page.getByLabel("메시지 입력");
const refocus = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
/** The sidebar, in view: a drawer on a narrow screen. */
async function openSide(page: Page, isMobile: boolean) {
  if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
  await expect(side(page)).toBeVisible();
}
/** `n` conversations, "대화 0" the newest. */
async function make(page: Page, baseURL: string, n: number, name = "대화") {
  const made: Conv[] = [];
  for (let i = n - 1; i >= 0; i--)
    made.unshift((await newConversation(page.request, baseURL, `${name} ${i}`)) as Conv);
  return made;
}
/** Offline or not, and the page knows. */
async function offline(page: Page, off: boolean) {
  await page.context().setOffline(off);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(!off);
}
const OFFLINE = "오프라인이에요. 목록을 새로 읽지 못했어요.";
/** One of `/conversations`'s ⋯ menu items, pressed. */
async function menu(page: Page, title: string, item: string) {
  await page
    .locator("main")
    .getByRole("button", { name: `${title} 메뉴`, exact: true })
    .click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}
/** The lists' answers, changed on their way. */
const changed = (page: Page, change: (c: Conv) => object) =>
  page.route(LIST, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const json = (await response.json()) as { items: Conv[] };
    await route.fulfill({
      response,
      json: { ...json, items: json.items.map((c) => ({ ...c, ...change(c) })) },
    });
  });

/** What the sharing tests share with, and one conversation with a question in it. */
async function toShare(page: Page, baseURL: string, label: string) {
  const family = await newMember(page.context().browser()!, baseURL, `${label}-family`);
  await ownAccount(page, baseURL, label);
  const [conv] = (await make(page, baseURL, 1, "나눌 대화")) as [Conv];
  const sent = await page.request.post(`/api/conversations/${conv.id}/messages`, {
    data: { text: "첫 질문" },
    headers: csrf(baseURL),
  });
  expect(sent.status()).toBe(201);
  return { family, conv };
}
/** The share window filled in — how far, and who — and not sent yet. */
async function fillShare(page: Page, name: string) {
  const dialog = page.getByTestId("share-dialog");
  await dialog.getByRole("radio", { name: "이 메시지까지" }).check();
  await dialog.getByLabel("경계 메시지").selectOption({ label: "나: 첫 질문" });
  await dialog.getByTestId("share-targets").getByLabel(name, { exact: true }).check();
}
/** What was filled in is still there; sent as it is, it is saved for that conversation. */
async function sendsIt(page: Page, { family, conv }: Awaited<ReturnType<typeof toShare>>) {
  const dialog = page.getByTestId("share-dialog");
  await expect(dialog).toContainText(conv.title);
  await expect(dialog.getByRole("radio", { name: "이 메시지까지" })).toBeChecked();
  await expect(dialog.getByLabel("경계 메시지").locator("option:checked")).toHaveText("나: 첫 질문");
  const who = dialog.getByTestId("share-targets").getByLabel(family.name, { exact: true });
  await expect(who).toBeChecked();
  await dialog.getByRole("button", { name: "공유하기" }).click();
  await expect(dialog.getByTestId("share-status")).toContainText(`공유 중 — ${family.name}`);
  const read = async (what: string) =>
    ((await (await page.request.get(`/api/conversations/${conv.id}/${what}`)).json()) as { items: unknown[] })
      .items;
  const [first] = (await read("messages")) as { id: string }[];
  expect(await read("shares")).toMatchObject([
    { mode: "snapshot", boundaryMessageId: first!.id, targets: [{ id: family.id }] },
  ]);
  await dialog.getByRole("button", { name: "닫기" }).click();
  await expect(dialog).toHaveCount(0);
}

test.describe("the sidebar", () => {
  test("a share being written stays when its conversation is no longer one of the ten (C3)", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    const it = await toShare(page, baseURL!, "list-share");
    await page.goto("/settings");
    await openSide(page, isMobile);
    await side(page).getByRole("button", { name: "나눌 대화 0 메뉴" }).click();
    await side(page).getByRole("menuitem", { name: "가족에게 공유" }).click();
    await fillShare(page, it.family.name);
    await make(page, baseURL!, 10);
    await page.waitForTimeout(5_500);
    await refocus(page);
    await expect.poll(() => sideTitles(page)).toEqual(TEN.map((i) => `대화 ${i}`));
    // By keyboard, still in the window after every Tab, on to its last button — in no more than it has places to stop.
    const dialog = page.getByTestId("share-dialog");
    const stops = await dialog.locator("button:enabled, input:enabled, select:enabled, a[href]").count();
    const last = dialog.locator("button:enabled").last();
    const there = () => last.evaluate((el) => el === document.activeElement);
    for (let i = 1; i <= stops && !(await there()); i++) {
      await page.keyboard.press("Tab");
      const inside = await dialog.evaluate((el) => el.contains(document.activeElement));
      expect(inside, `in the window after Tab ${i} of ${stops}`).toBe(true);
    }
    await expect(last).toBeFocused();
    await sendsIt(page, it);
    // Its row is gone: on from there, still in the sidebar (on a phone: the open drawer).
    await page.keyboard.press("Tab");
    await expect(side(page).getByRole("link", { name: "👪 공유받은 항목" })).toBeFocused();
  });

  test("ten of forty; an old one shows while on screen, and comes up once written to (C1, C2, C5)", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await ownAccount(page, baseURL!, "list-ten");
    const all = await make(page, baseURL!, 40);
    const ten = TEN.map((i) => `대화 ${i}`);
    let asked = 0;
    page.on("request", (r) => {
      if (r.method() === "GET" && LIST.test(r.url())) asked++;
    });
    await page.goto("/settings");
    await expect.poll(() => sideTitles(page)).toEqual(ten);
    await expect(side(page).getByRole("button", { name: "더 보기" })).toHaveCount(0);
    expect(asked, "one read").toBe(1);
    // An old one, from 모든 대화: on screen, it is in the sidebar too — gone again with the next one.
    await openSide(page, isMobile);
    await side(page).getByRole("link", { name: "모든 대화 보기" }).click();
    await expect(rows(page)).toHaveCount(40);
    await rows(page).getByRole("link", { name: "대화 30", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/c/${all[30]!.id}$`));
    await expect.poll(() => sideTitles(page)).toEqual([...ten, "대화 30"]);
    await expect(side(page).locator(".conv.on")).toHaveText(/대화 30/);
    await openSide(page, isMobile);
    await side(page)
      .getByTestId("conv")
      .filter({ hasText: /^대화 4$/ })
      .click();
    await expect.poll(() => sideTitles(page)).toEqual(ten);
    // Written to: first, though what its own page read of it is still the old one.
    await page.goBack();
    await expect.poll(() => sideTitles(page)).toEqual([...ten, "대화 30"]);
    await page.route(`**/api/conversations/${all[30]!.id}`, (route) =>
      route.request().method() === "GET" ? undefined : route.fallback(),
    );
    await box(page).fill("안녕");
    await box(page).press("Enter");
    await expect.poll(() => sideTitles(page)).toEqual(["대화 30", ...ten.slice(0, 9)]);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("an unopened result further down shows until it is seen (C2)", async ({ page, baseURL }) => {
    await ownAccount(page, baseURL!, "list-result");
    await make(page, baseURL!, 20);
    let unseen = true;
    await changed(page, (c) => ({ newResult: unseen && c.title === "대화 15" }));
    await page.goto("/settings");
    await expect.poll(() => sideTitles(page)).toEqual([...TEN, 15].map((i) => `대화 ${i}`));
    await expect(side(page).getByTestId("new-result")).toHaveCount(1);
    unseen = false;
    await page.waitForTimeout(5_500);
    await refocus(page);
    await expect.poll(() => sideTitles(page)).toEqual(TEN.map((i) => `대화 ${i}`));
  });

  test("more than fifty pinned: all of them and ten recent ones; the next page failing keeps what was read (C1)", async ({
    page,
    baseURL,
  }) => {
    await ownAccount(page, baseURL!, "list-pinned");
    await make(page, baseURL!, 15);
    for (const c of await make(page, baseURL!, 60, "고정"))
      await page.request.patch(`/api/conversations/${c.id}`, {
        data: { pinned: true },
        headers: csrf(baseURL!),
      });
    let fail = true;
    let more = 0;
    await page.route(LIST, async (route) => {
      if (!route.request().url().includes("cursor=")) return route.fallback();
      more++;
      await (fail ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.fallback());
    });
    await page.goto("/settings");
    await expect(side(page).locator(".error")).toHaveCount(1);
    await expect(side(page).getByTestId("conv")).toHaveCount(50);
    await page.waitForTimeout(1_500);
    expect(more, "asked once, and once again").toBe(2);
    fail = false;
    await page.waitForTimeout(4_000);
    await refocus(page);
    await expect(side(page).getByTestId("conv")).toHaveCount(70);
    expect((await sideTitles(page)).slice(60)).toEqual(TEN.map((i) => `대화 ${i}`));
    await expect(side(page).locator(".error")).toHaveCount(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("drawn again while the conversation on screen is read again after a failure: that read goes on", async ({
    page,
    baseURL,
  }) => {
    await ownAccount(page, baseURL!, "list-reread");
    const [c] = await make(page, baseURL!, 1);
    let failed!: () => void;
    const after = new Promise<void>((r) => (failed = r));
    let reads = 0;
    await page.route(`**/api/conversations/${c!.id}`, async (route) => {
      if (reads++) return route.fallback();
      await route.fulfill({ status: 503, json: { error: "unavailable" } });
      failed();
    });
    // The list comes, and draws the sidebar, between the two (a second apart) — the page itself drawn before it.
    await page.route(LIST, async (route) => {
      await after;
      await page.waitForTimeout(400);
      await route.fallback();
    });
    await page.goto(`/c/${c!.id}`);
    await expect(page.locator(".topbar .title")).toHaveText(c!.title);
    expect(reads).toBe(2);
    await expect.poll(() => sideTitles(page)).toEqual([c!.title]);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("offline while the list is read again: it says so, keeps what was read and waits with that read (C1)", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await ownAccount(page, baseURL!, "list-off");
    for (const c of await make(page, baseURL!, 52, "고정"))
      await page.request.patch(`/api/conversations/${c.id}`, {
        data: { pinned: true },
        headers: csrf(baseURL!),
      });
    // The first page stays alone: its next one is never answered, then the network goes.
    const asked: string[] = [];
    let gone = false;
    await page.route(LIST, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const which = route.request().url().includes("cursor=") ? "next" : "first";
      asked.push(which);
      if (gone || (which === "first" && asked.length === 1)) return route.fallback();
      if (which === "next") return;
      await offline(page, true);
      await route.abort("internetdisconnected").catch(() => undefined);
    });
    await page.goto("/settings");
    await expect(side(page).getByTestId("conv")).toHaveCount(50);
    await expect.poll(() => asked).toEqual(["first", "next"]);
    // Renamed: the list is read again from its first page, and the network goes meanwhile.
    await openSide(page, isMobile);
    page.once("dialog", (d) => void d.accept("새 이름"));
    await side(page).getByRole("button", { name: "고정 0 메뉴", exact: true }).click();
    await page.getByRole("menuitem", { name: "이름 변경" }).click();
    await expect(side(page).getByText(OFFLINE)).toBeVisible();
    await expect(side(page).getByTestId("conv")).toHaveCount(50);
    await page.waitForTimeout(1_000);
    expect(asked).toEqual(["first", "next", "first"]);
    // Back: that read goes on, not one of the next page put in its place.
    gone = true;
    await offline(page, false);
    await expect(side(page).getByTestId("conv")).toHaveCount(52);
    expect(asked[3]).toBe("first");
    await expect(side(page).getByText("새 이름", { exact: true })).toHaveCount(1);
    await expect(side(page).getByText(OFFLINE)).toHaveCount(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("the list cannot be read at all: my conversation on screen shows, and nothing says there is none (C2)", async ({
    page,
    baseURL,
  }) => {
    await ownAccount(page, baseURL!, "list-none");
    const [c] = await make(page, baseURL!, 1);
    await page.route(LIST, (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }));
    await page.goto(`/c/${c!.id}`);
    await expect(side(page).locator(".error")).toHaveCount(1);
    await expect.poll(() => sideTitles(page)).toEqual([c!.title]);
    await page.goto("/settings");
    await expect(side(page).locator(".error")).toHaveCount(1);
    await expect(side(page).getByTestId("conv")).toHaveCount(0);
    await expect(side(page).getByText("아직 대화가 없어요.")).toHaveCount(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("a search for a word another screen keeps its list under is a search all the same (C4)", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await ownAccount(page, baseURL!, "list-word");
    await make(page, baseURL!, 2, "share-picker");
    await page.goto("/shared");
    await expect(page.getByLabel("공유할 대화").getByRole("option")).toHaveCount(3);
    await openSide(page, isMobile);
    await side(page).getByLabel("내 대화 검색").fill("share-picker");
    await expect(side(page).getByText("검색 결과")).toBeVisible();
    await expect.poll(() => sideTitles(page)).toEqual(["share-picker 0", "share-picker 1"]);
    // Offline: another search says why it finds nothing.
    await offline(page, true);
    await side(page).getByLabel("내 대화 검색").fill("다른 글");
    await expect(side(page).getByText(OFFLINE)).toBeVisible();
    await offline(page, false);
  });

  test("its search finds the hidden ones, by their text too, and goes on with 더 보기 (C4)", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await ownAccount(page, baseURL!, "list-search");
    const old = await newConversation(page.request, baseURL!, "옛 글");
    await page.request.post(`/api/conversations/${old.id}/messages`, {
      data: { text: "무화과나무 물 주기" },
      headers: csrf(baseURL!),
    });
    await make(page, baseURL!, 55);
    await page.goto("/conversations");
    await openSide(page, isMobile);
    await expect(side(page).getByTestId("conv")).toHaveCount(10);
    const search = side(page).getByLabel("내 대화 검색");
    await search.fill("무화과나무");
    await expect.poll(() => sideTitles(page)).toEqual(["옛 글"]);
    await search.fill("대화 ");
    await expect(side(page).getByTestId("conv")).toHaveCount(50);
    await side(page).getByRole("button", { name: "더 보기" }).click();
    await expect(side(page).getByTestId("conv")).toHaveCount(55);
    if (isMobile) await page.keyboard.press("Escape");
    // The same on 모든 대화.
    await page.getByLabel("모든 대화에서 찾기").fill("무화과나무");
    await expect(rows(page)).toHaveText([/옛 글/]);
    await page.getByLabel("모든 대화에서 찾기").fill("없는 낱말");
    await expect(page.getByText("찾는 대화가 없어요.")).toBeVisible();
  });
});

test.describe("모든 대화", () => {
  test("by date, each bundle a named list; renamed, pinned, shared and deleted there (C3, C10)", async ({
    page,
    browser,
    baseURL,
  }) => {
    const family = await newMember(browser, baseURL!, "list-family");
    await ownAccount(page, baseURL!, "list-all");
    await make(page, baseURL!, 7);
    // Days ago, by the number in the title: whole days at noon, so no run is near a midnight.
    const noon = new Date().setHours(12, 0, 0, 0);
    const ago = [0, 1, 7, 8, 30, 31, 400];
    const at = (c: Conv) => noon - ago[Number(c.title.split(" ")[1])]! * DAY;
    await changed(page, (c) => (c.title.startsWith("대화 ") ? { updatedAt: at(c) } : { updatedAt: noon }));
    const month = (n: number) =>
      new Intl.DateTimeFormat("ko-KR", { year: "numeric", month: "long" }).format(noon - n * DAY);
    const bundles = () =>
      page
        .locator("main")
        .getByRole("list")
        .evaluateAll((lists) => lists.map((l) => [l.getAttribute("aria-label"), l.children.length]));
    await page.goto("/conversations");
    await expect.poll(bundles).toEqual([
      ["오늘", 1],
      ["지난 7일", 2],
      ["지난 30일", 2],
      [month(31), 1],
      [month(400), 1],
    ]);
    await expect(page.locator("main").getByRole("heading", { level: 2 })).toHaveCount(5);
    expect(
      await page.locator("main .page").evaluate((p) => p.scrollWidth - p.clientWidth),
      "nothing sideways",
    ).toBe(0);

    await menu(page, "대화 6", "고정");
    await expect(page.getByRole("list", { name: "고정" }).getByTestId("all-conv")).toHaveText([/대화 6/]);
    page.once("dialog", (d) => void d.accept("새 이름"));
    await menu(page, "대화 0", "이름 변경");
    await expect(rows(page).getByText("새 이름", { exact: true })).toBeVisible();
    await menu(page, "대화 1", "가족에게 공유");
    const dialog = page.getByTestId("share-dialog");
    await expect(dialog.getByTestId("share-targets").getByLabel(family.name, { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "닫기" }).first().click();
    await expect(dialog).toHaveCount(0);
    await expect(rows(page).getByRole("button", { name: "대화 1 메뉴" })).toBeFocused();

    // Deleting: thought better of, done, and done with its answer lost.
    page.once("dialog", (d) => void d.dismiss());
    await menu(page, "대화 2", "삭제");
    await expect(page.getByRole("menuitem")).toHaveCount(0);
    await expect(rows(page)).toHaveCount(7);
    page.once("dialog", (d) => void d.accept());
    await menu(page, "대화 2", "삭제");
    await expect(rows(page)).toHaveCount(6);
    await expect(page).toHaveURL(/\/conversations$/);
    const said: string[] = [];
    page.on("dialog", (d) => {
      said.push(d.type());
      void d.accept();
    });
    await page.route(/\/api\/conversations\/[^/]+$/, async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      await route.fetch();
      await route.abort("connectionreset");
    });
    await menu(page, "대화 3", "삭제");
    await expect(rows(page)).toHaveCount(5);
    expect(said).toEqual(["confirm", "alert"]);
    await expect(page).toHaveURL(/\/conversations$/);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("fifty at a time; a read that fails says so and leaves what was read (C3)", async ({
    page,
    baseURL,
  }) => {
    await ownAccount(page, baseURL!, "list-pages");
    await make(page, baseURL!, 55);
    await page.goto("/conversations");
    await expect(rows(page)).toHaveCount(50);
    let fail = true;
    await page.route(LIST, (route) => (fail ? route.abort("connectionreset") : route.fallback()));
    const more = page.locator("main").getByRole("button", { name: "더 보기" });
    const why = page.locator("main").getByRole("alert");
    await more.click();
    await expect(why).toContainText("목록을 불러오지 못했어요.");
    await expect(rows(page)).toHaveCount(50);
    fail = false;
    await more.click();
    await expect(rows(page)).toHaveCount(55);
    await expect(more).toHaveCount(0);
    await expect(why).toHaveCount(0);
    fail = true;
    await page.waitForTimeout(5_500);
    await refocus(page);
    await expect(why).toBeVisible();
    await expect(rows(page)).toHaveCount(55);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("offline: it says so at the first read and at the next ones, and keeps what was read (C3)", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await ownAccount(page, baseURL!, "list-offline");
    await make(page, baseURL!, 55);
    const why = page.locator("main").getByRole("alert");
    const more = page.locator("main").getByRole("button", { name: "더 보기" });
    await page.goto("/settings");
    await expect(side(page).getByTestId("conv")).toHaveCount(10);
    await offline(page, true);
    await openSide(page, isMobile);
    await side(page).getByRole("link", { name: "모든 대화 보기" }).click();
    await expect(why).toHaveText(OFFLINE);
    await expect(page.getByText("불러오는 중…")).toHaveCount(0);
    await offline(page, false);
    await expect(rows(page)).toHaveCount(50);
    await expect(why).toHaveCount(0);
    // Again, with a page read.
    await offline(page, true);
    await more.click();
    await expect(why).toHaveText(OFFLINE);
    await expect(rows(page)).toHaveCount(50);
    await expect(more).toHaveAttribute("aria-disabled", "true");
  });

  test("더 보기 waits while the list is read again, and keeps the focus (C3)", async ({ page, baseURL }) => {
    await ownAccount(page, baseURL!, "list-busy");
    await make(page, baseURL!, 55);
    await page.goto("/conversations");
    await expect(rows(page)).toHaveCount(50);
    let go!: () => void;
    const held = new Promise<void>((r) => (go = r));
    let next = 0;
    await page.route(LIST, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      if (route.request().url().includes("cursor=")) next++;
      else await held;
      await route.fallback();
    });
    page.once("dialog", (d) => void d.accept("새 이름"));
    await menu(page, "대화 0", "이름 변경");
    const more = page.locator("main").getByRole("button", { name: "더 보기" });
    await expect(more).toHaveAttribute("aria-disabled", "true");
    await more.focus();
    await page.keyboard.press("Enter");
    await more.click({ force: true });
    await page.waitForTimeout(300);
    expect(next).toBe(0);
    await expect(more).toBeFocused();
    go();
    await expect(rows(page).getByText("새 이름", { exact: true })).toBeVisible();
    await expect(more).not.toHaveAttribute("aria-disabled");
    await expect(more).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(rows(page)).toHaveCount(55);
    expect(next).toBe(1);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("left open past midnight: under its new date within a minute, nothing read (C3)", async ({
    page,
    baseURL,
  }) => {
    await ownAccount(page, baseURL!, "list-midnight");
    await make(page, baseURL!, 1);
    const late = new Date().setHours(23, 50, 0, 0);
    await page.clock.install({ time: late });
    await changed(page, () => ({ updatedAt: late - 60_000 }));
    await page.goto("/conversations");
    const today = page.getByRole("list", { name: "오늘" });
    await expect(today.getByTestId("all-conv")).toHaveCount(1);
    await expect(today.locator("time")).toHaveText("오후 11:49");
    // From here on no list is read.
    await page.route(LIST, (route) => route.abort());
    await page.clock.runFor(9 * 60_000);
    await expect(today.getByTestId("all-conv")).toHaveCount(1);
    await page.clock.runFor(2 * 60_000);
    await expect(today).toHaveCount(0);
    const week = page.getByRole("list", { name: "지난 7일" });
    await expect(week.getByTestId("all-conv")).toHaveCount(1);
    await expect(week.locator("time")).not.toContainText("오후");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("a share being written stays when midnight moves its conversation to another date (C3)", async ({
    page,
    baseURL,
  }) => {
    const it = await toShare(page, baseURL!, "list-night");
    const late = new Date().setHours(23, 50, 0, 0);
    await page.clock.install({ time: late });
    await changed(page, () => ({ updatedAt: late - 60_000 }));
    await page.goto("/conversations");
    await expect(page.getByRole("list", { name: "오늘" }).getByTestId("all-conv")).toHaveCount(1);
    await menu(page, "나눌 대화 0", "가족에게 공유");
    await fillShare(page, it.family.name);
    await page.clock.runFor(11 * 60_000);
    // (Under the window nothing is reached by its role.)
    await expect(page.locator("main .things h2")).toHaveText("지난 7일");
    await sendsIt(page, it);
    await page.keyboard.press("Tab");
    await expect(rows(page).getByRole("link", { name: it.conv.title })).toBeFocused();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });
});

test.describe("the shortcuts at the sidebar's foot (C6, C10)", () => {
  const SHORTCUTS = ["⏰ 예약", "🧩 아티팩트", "⚙️ 설정"];
  const foot = (page: Page, names: string[]) => [
    ...names.map((name) => side(page).getByRole("link", { name, exact: true })),
    side(page).getByTestId("whoami"),
    side(page).getByRole("button", { name: "로그아웃" }),
  ];
  const inView = async (items: Locator[]) => {
    for (const item of items) await expect(item).toBeInViewport({ ratio: 1 });
  };
  const scrolls = (page: Page, css: string) =>
    page.locator(css).evaluate((el) => el.scrollHeight > el.clientHeight + 1);

  for (const [width, height] of [
    [1280, 800],
    [1280, 600],
    [390, 844],
  ] as const)
    test(`${width}x${height}: in view whatever the lists' length, only the lists move`, async ({
      page,
      baseURL,
    }) => {
      await ownAccount(page, baseURL!, "list-foot");
      await page.setViewportSize({ width, height });
      for (const c of (await make(page, baseURL!, 30)).slice(0, 15))
        await page.request.patch(`/api/conversations/${c.id}`, {
          data: { pinned: true },
          headers: csrf(baseURL!),
        });
      await page.goto("/settings");
      await openSide(page, width < 900);
      await expect(side(page).getByTestId("conv")).toHaveCount(25);
      await inView(foot(page, SHORTCUTS));
      const top = async () => (await side(page).getByRole("link", { name: "⏰ 예약" }).boundingBox())!.y;
      const before = await top();
      expect([await scrolls(page, ".side"), await scrolls(page, ".side-list")]).toEqual([false, true]);
      await side(page).getByTestId("conv").last().scrollIntoViewIfNeeded();
      await expect(side(page).getByTestId("conv").last()).toBeInViewport();
      expect(await top()).toBe(before);
      await inView(foot(page, SHORTCUTS));
    });

  for (const [what, name] of [
    ["letters", "W".repeat(40)],
    ["한글", "가".repeat(40)],
  ] as const)
    test(`an account's name of forty ${what} is cut short, never 로그아웃`, async ({ page, baseURL }) => {
      await ownAccount(page, baseURL!, "list-name");
      await page.route("**/api/auth/state", async (route) => {
        const response = await route.fetch();
        const json = (await response.json()) as { user: object };
        await route.fulfill({ response, json: { ...json, user: { ...json.user, name } } });
      });
      const out = side(page).getByRole("button", { name: "로그아웃" });
      for (const [width, height] of [
        [1280, 800],
        [1280, 500],
        [390, 844],
        [390, 500],
      ] as const) {
        await page.setViewportSize({ width, height });
        await page.goto("/settings");
        await openSide(page, width < 900);
        await expect(side(page).getByTestId("whoami")).toHaveText(name);
        // As it is drawn: nothing scrolled sideways to find the button.
        const fits = await out.evaluate((el) => {
          const [b, s] = [el.getBoundingClientRect(), el.closest(".side")!.getBoundingClientRect()];
          const who = el.closest(".me")!.querySelector("[data-testid=whoami]")!;
          const line = parseFloat(getComputedStyle(who).lineHeight);
          return [b.right <= s.right && b.left >= s.left, who.getBoundingClientRect().height < line * 1.5];
        });
        expect(fits, `${width}x${height}: the button whole, the name on one line`).toEqual([true, true]);
        await out.click({ trial: true });
      }
      await page.unrouteAll({ behavior: "ignoreErrors" });
    });

  test("the admin's four at the lowest window they stay in: the last row's whole menu shows with them", async ({
    page,
  }) => {
    await useAccount(page, ADMIN);
    // The account is shared with other tests: the list is this test's.
    const one = (i: number) => ({
      id: `00000000-0000-4000-8000-0000000000${10 + i}`,
      title: `대화 ${i}`,
      pinned: false,
      kind: "normal",
      lastRuntime: null,
      forkedFrom: null,
      revision: 0,
      researchMode: false,
      settings: null,
      fallbackNotice: null,
      newResult: false,
      owned: true,
      createdAt: 1,
      updatedAt: 1_000 - i,
    });
    await page.route(LIST, (route) =>
      route.fulfill({ json: { items: Array.from({ length: 12 }, (_, i) => one(i)), nextCursor: null } }),
    );
    await page.setViewportSize({ width: 1280, height: 540 });
    await page.goto("/settings");
    await expect(side(page).getByTestId("conv")).toHaveCount(10);
    const names = [...SHORTCUTS, "🛠 관리자"];
    await side(page).getByRole("button", { name: "대화 9 메뉴" }).click();
    await expect(side(page).getByRole("menuitem")).toHaveCount(4);
    await inView([...(await side(page).getByRole("menuitem").all()), ...foot(page, names)]);
    // One pixel lower: the sidebar moves as one, as it did.
    await side(page).getByRole("button", { name: "대화 9 메뉴" }).click();
    await page.setViewportSize({ width: 1280, height: 539 });
    expect([await scrolls(page, ".side"), await scrolls(page, ".side-list")]).toEqual([true, false]);
    await side(page).getByRole("button", { name: "로그아웃" }).scrollIntoViewIfNeeded();
    await inView(foot(page, names));
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("by keyboard: the top, the lists, the shortcuts, the account — and round again in the drawer", async ({
    page,
    baseURL,
    isMobile,
  }) => {
    await ownAccount(page, baseURL!, "list-keys");
    await make(page, baseURL!, 2);
    await page.goto("/settings");
    await openSide(page, isMobile);
    await expect(side(page).getByTestId("conv")).toHaveCount(2);
    const focused = () =>
      page.evaluate(() => {
        const el = document.activeElement!;
        return el.getAttribute("aria-label") ?? el.textContent!.trim();
      });
    await side(page).getByRole("link", { name: "알림함" }).focus();
    const order = [await focused()];
    for (let i = 0; i < 20 && order.at(-1) !== "로그아웃"; i++) {
      await page.keyboard.press("Tab");
      order.push(await focused());
    }
    const drawerOnly = isMobile ? ["메뉴 닫기"] : [];
    expect(order.map((o) => (o.startsWith("이번 달") ? "이번 달" : o))).toEqual([
      "알림함",
      ...drawerOnly,
      "✏️ 새 대화",
      "내 대화 검색",
      "모든 대화 보기",
      "대화 0",
      "대화 0 메뉴",
      "대화 1",
      "대화 1 메뉴",
      "👪 공유받은 항목",
      ...SHORTCUTS,
      "이번 달",
      "로그아웃",
    ]);
    if (!isMobile) return;
    await page.keyboard.press("Tab");
    expect(await focused()).toBe("알림함");
    await page.keyboard.press("Shift+Tab");
    expect(await focused()).toBe("로그아웃");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "메뉴 열기" })).toBeFocused();
  });
});
