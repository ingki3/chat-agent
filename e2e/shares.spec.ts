import crypto from "node:crypto";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { csrf, newConversation, newMember, ownAccount, signIn } from "./helpers.js";

/**
 * Family sharing (#29, PRD FR-14, 수용 기준 6): the owner shares a conversation with one family account from the
 * minimal `/shared` screen, the viewer opens it read-only, the owner turns it off — the viewer's open screen closes
 * at once (its share stream ends) and every URL is 403. Fresh accounts per test (and so per project): desktop and
 * mobile never share an owner, a viewer or a share.
 */

async function sayAndWait(request: APIRequestContext, baseURL: string, conversationId: string, text: string) {
  const r = await request.post(`/api/conversations/${conversationId}/messages`, {
    data: { text },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  const { run, assistant } = (await r.json()) as { run: { id: string }; assistant: { id: string } };
  await expect
    .poll(
      async () => ((await (await request.get(`/api/runs/${run.id}`)).json()) as { endedAt: unknown }).endedAt,
      {
        timeout: 15_000,
      },
    )
    .not.toBeNull();
  return assistant.id;
}

test("share from /shared, view read-only, revoke closes the viewer's screen at once", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "share-owner");
  const viewer = await newMember(browser, baseURL!, "share-viewer");
  await signIn(page, baseURL!, owner);
  const title = `공유 ${crypto.randomUUID().slice(0, 6)}`;
  const conv = await newConversation(page.request, baseURL!, title);
  await sayAndWait(page.request, baseURL!, conv.id, "공유할 첫 질문");

  // Owner: share it live with the viewer only.
  await page.goto("/shared");
  const form = page.getByRole("form", { name: "가족에게 공유" });
  await form.getByLabel("공유할 대화").selectOption({ label: title });
  await form.getByTestId("share-targets").getByLabel(viewer.name).check();
  await form.getByRole("button", { name: "공유하기" }).click();
  await expect(form.getByText("공유했어요.")).toBeVisible();
  const mine = page.getByTestId("my-share");
  await expect(mine).toHaveCount(1);
  await expect(mine).toContainText(viewer.name);
  await expect(mine).toContainText("이미 내려받은 파일");

  // Viewer: in a separate browser context.
  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto("/shared");
  await vpage.getByTestId("incoming-share").getByRole("link", { name: title }).click();
  const view = vpage.getByTestId("shared-view");
  await expect(view).toBeVisible();
  await expect(view.getByTestId("shared-message").first()).toContainText("공유할 첫 질문");
  await expect(view).toContainText("읽기 전용");
  // Read-only: the viewer's write is refused by the server.
  const write = await vpage.request.post(`/api/conversations/${conv.id}/messages`, {
    data: { text: "끼어들기" },
    headers: csrf(baseURL!),
  });
  expect(write.status()).toBe(403);
  expect((await vpage.request.get(`/api/conversations/${conv.id}/messages`)).status()).toBe(200);

  // Owner turns it off: the viewer's open screen closes without a reload, and the URLs are 403.
  await mine.getByRole("button", { name: "공유 끄기" }).click();
  await expect(page.getByTestId("share-revoked-notice")).toBeVisible();
  await expect(vpage.getByTestId("share-closed")).toBeVisible({ timeout: 10_000 });
  expect((await vpage.request.get(`/api/conversations/${conv.id}/messages`)).status()).toBe(403);
  expect((await vpage.request.get(`/api/conversations/${conv.id}`)).status()).toBe(403);
  await ctx.close();
});

test("a snapshot share shows the messages up to the boundary only", async ({ page, browser, baseURL }) => {
  const owner = await newMember(browser, baseURL!, "snap-owner");
  const viewer = await newMember(browser, baseURL!, "snap-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `스냅샷 ${crypto.randomUUID().slice(0, 6)}`);
  const boundary = await sayAndWait(page.request, baseURL!, conv.id, "경계 안 질문");
  await sayAndWait(page.request, baseURL!, conv.id, "경계 뒤 질문");
  const r = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: {
      target: { audience: "users", userIds: [viewer.id] },
      mode: "snapshot",
      boundaryMessageId: boundary,
    },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(201);
  const { id } = (await r.json()) as { id: string };
  // An email is never a target.
  const email = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.email] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(email.status()).toBe(400);

  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/shared/${id}`);
  const view = vpage.getByTestId("shared-view");
  await expect(view.getByTestId("shared-message")).toHaveCount(2);
  await expect(view).toContainText("경계 안 질문");
  await expect(view).not.toContainText("경계 뒤 질문");
  await ctx.close();
});

/** An owner, a viewer (fresh accounts), and a conversation of the owner with one HTML artifact made by a reply. */
async function withArtifact(page: Page, browser: Browser, baseURL: string, label: string) {
  const owner = await newMember(browser, baseURL, `${label}-owner`);
  const viewer = await newMember(browser, baseURL, `${label}-viewer`);
  await signIn(page, baseURL, owner);
  const conv = await newConversation(page.request, baseURL, `${label} ${crypto.randomUUID().slice(0, 6)}`);
  await sayAndWait(page.request, baseURL, conv.id, "/artifact html 공유 표\n<p>공유된 내용</p>");
  const list = (await (await page.request.get(`/api/conversations/${conv.id}/artifacts`)).json()) as {
    items: { id: string }[];
  };
  const artifactId = list.items[0]!.id;
  const r = await page.request.post(`/api/conversations/${conv.id}/shares`, {
    data: { target: { audience: "users", userIds: [viewer.id] }, mode: "live" },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(201);
  const shareId = ((await r.json()) as { id: string }).id;
  const ctx = await browser.newContext({ baseURL });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL, viewer);
  const revoke = async () =>
    expect((await page.request.delete(`/api/shares/${shareId}`, { headers: csrf(baseURL) })).status()).toBe(
      200,
    );
  return { conv, artifactId, shareId, ctx, vpage, revoke, viewer };
}

test("a shared artifact opened from /shared closes on /a/:id when the share is turned off", async ({
  page,
  browser,
  baseURL,
}) => {
  const w = await withArtifact(page, browser, baseURL!, "art-open");
  await w.vpage.goto(`/shared/${w.shareId}`);
  // The artifact card in the shared message opens the artifact's own page, which leads back to the shared view.
  await w.vpage.getByTestId("shared-view").getByTestId("artifact-card").first().click();
  await expect(w.vpage).toHaveURL(new RegExp(`/a/${w.artifactId}$`));
  await expect(w.vpage.getByTestId("artifact-frame")).toBeVisible();
  await expect(w.vpage.getByTestId("artifact-back")).toHaveText("← 공유 화면으로 돌아가기");
  await w.revoke();
  await expect(w.vpage.getByTestId("artifact-revoked")).toBeVisible({ timeout: 10_000 });
  await expect(w.vpage.getByTestId("artifact-revoked")).toContainText("이미 내려받은 파일");
  await expect(w.vpage.getByTestId("artifact-frame")).toHaveCount(0);
  await w.ctx.close();
});

test("a shared artifact opened straight in a new tab closes when the share is turned off", async ({
  page,
  browser,
  baseURL,
}) => {
  const w = await withArtifact(page, browser, baseURL!, "art-tab");
  const tab = await w.ctx.newPage();
  await tab.goto(`/a/${w.artifactId}`);
  await expect(tab.getByTestId("artifact-frame")).toBeVisible();
  await w.revoke();
  await expect(tab.getByTestId("artifact-revoked")).toBeVisible({ timeout: 10_000 });
  await expect(tab.getByTestId("artifact-frame")).toHaveCount(0);
  expect((await tab.request.get(`/a/${w.artifactId}/v/1/raw`)).status()).toBe(403);
  await w.ctx.close();
});

test("unticking the last person never widens a share to the whole family", async ({
  page,
  browser,
  baseURL,
}) => {
  const w = await withArtifact(page, browser, baseURL!, "narrow");
  await page.goto("/shared");
  const mine = page.getByTestId("my-share");
  await expect(mine).toHaveCount(1);
  const picker = mine.getByTestId("share-targets");
  await picker.getByLabel(w.viewer.name, { exact: true }).uncheck(); // the only chosen person
  await expect(picker.getByLabel("가족 전체")).not.toBeChecked();
  await expect(mine.getByTestId("share-no-target")).toBeVisible();
  await expect(mine.getByRole("button", { name: "대상 바꾸기" })).toBeDisabled();
  // The new-share form starts with no one, too: "가족 전체" only when picked.
  const form = page.getByRole("form", { name: "가족에게 공유" });
  await expect(form.getByLabel("가족 전체")).not.toBeChecked();
  await expect(form.getByRole("button", { name: "공유하기" })).toBeDisabled();
  // And the server refuses an empty list whatever a client sends.
  const r = await page.request.patch(`/api/shares/${w.shareId}`, {
    data: { target: { audience: "users", userIds: [] } },
    headers: csrf(baseURL!),
  });
  expect(r.status()).toBe(400);
  const s = (await (await page.request.get(`/api/shares/${w.shareId}`)).json()) as { audience: string };
  expect(s.audience).toBe("users");
  await w.ctx.close();
});

test("one of several shares turned off: the open artifact drops the version it no longer shows", async ({
  page,
  browser,
  baseURL,
}) => {
  const owner = await newMember(browser, baseURL!, "narrow-owner");
  const viewer = await newMember(browser, baseURL!, "narrow-viewer");
  await signIn(page, baseURL!, owner);
  const conv = await newConversation(page.request, baseURL!, `좁힘 ${crypto.randomUUID().slice(0, 6)}`);
  await sayAndWait(page.request, baseURL!, conv.id, "/artifact html 표\n<p>첫 버전</p>");
  const list = (await (await page.request.get(`/api/conversations/${conv.id}/artifacts`)).json()) as {
    items: { id: string }[];
  };
  const id = list.items[0]!.id;
  const share = async (mode: string) => {
    const r = await page.request.post(`/api/artifacts/${id}/shares`, {
      data: { target: { audience: "users", userIds: [viewer.id] }, mode },
      headers: csrf(baseURL!),
    });
    expect(r.status()).toBe(201);
    return ((await r.json()) as { id: string }).id;
  };
  await share("snapshot"); // v1 only
  await sayAndWait(page.request, baseURL!, conv.id, `/artifact-update ${id} content\n<p>둘째 버전</p>`);
  const live = await share("live"); // v1 and v2

  const ctx = await browser.newContext({ baseURL: baseURL! });
  const vpage = await ctx.newPage();
  await signIn(vpage, baseURL!, viewer);
  await vpage.goto(`/a/${id}`);
  const frame = vpage.getByTestId("artifact-frame");
  await expect(frame).toHaveAttribute("data-version", "2");
  // The live share goes; the snapshot still shows v1: the screen drops v2 and shows v1, not a revoke.
  expect((await page.request.delete(`/api/shares/${live}`, { headers: csrf(baseURL!) })).status()).toBe(200);
  await expect(frame).toHaveAttribute("data-version", "1", { timeout: 10_000 });
  await expect(vpage.getByTestId("artifact-revoked")).toHaveCount(0);
  expect((await vpage.request.get(`/a/${id}/v/2/raw`)).status()).toBe(403);
  await ctx.close();
});

/** The two lists of `/shared`, to their ends (#738): where a conversation is picked, and everything I shared. */
test.describe("the lists of /shared, to their ends (#738)", () => {
  const LIST = /\/api\/conversations(\?|$)/;
  const MINE = /\/api\/shared-by-me(\?|$)/;
  const PICK = "고르세요";
  const NONE = "아직 공유한 것이 없어요.";
  const NO_CONV = "아직 대화가 없어요.";
  const READING = "불러오는 중…";
  const UNREACHED = /못했어요/;
  const form = (page: Page) => page.locator('form[aria-label="가족에게 공유"]');
  const mine = (page: Page) => page.locator('section[aria-label="내가 공유한 것"]');
  const picker = (page: Page) => form(page).getByLabel("공유할 대화");
  const options = (page: Page) => picker(page).locator("option");
  const more = (at: ReturnType<typeof form>) => at.locator("button.more");
  const things = (page: Page) => mine(page).locator("h3");

  /** With one account of its own: a share with the whole family would be in every other test's sidebar. */
  const share = async (page: Page, baseURL: string, to: { id: string }, of: string) => {
    const r = await page.request.post(`/api/${of}/shares`, {
      data: { target: { audience: "users", userIds: [to.id] }, mode: "live" },
      headers: csrf(baseURL),
    });
    expect(r.status()).toBe(201);
    return ((await r.json()) as { id: string }).id;
  };
  const sharesOf = async (page: Page, id: string) =>
    ((await (await page.request.get(`/api/conversations/${id}/shares`)).json()) as { items: unknown[] })
      .items;
  /** Holds the GETs of `url`: the answer is taken from the server at once and comes when let go (or is lost). */
  const hold = async (page: Page, url: RegExp, only = () => true) => {
    let end!: (lost: boolean) => void;
    const ended = new Promise<boolean>((r) => (end = r));
    let held = 0;
    await page.route(url, async (route) => {
      if (route.request().method() !== "GET" || !only()) return route.fallback();
      held++;
      const response = await route.fetch();
      if (await ended) return route.abort("connectionreset");
      await route.fulfill({ response });
    });
    return { go: () => end(false), lose: () => end(true), held: () => held };
  };
  /** Holds the first of them only. */
  const first = (page: Page, url: RegExp) => {
    let n = 0;
    return hold(page, url, () => n++ === 0);
  };
  /** In the sidebar's ⋯ menu of a conversation; on a narrow screen the sidebar is opened for it, and closed. */
  const act = async (
    page: Page,
    isMobile: boolean,
    title: string,
    item: "이름 변경" | "삭제",
    answer = "",
  ) => {
    if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
    const side = page.getByTestId("sidebar");
    await side.getByRole("button", { name: `${title} 메뉴`, exact: true }).click();
    page.once("dialog", (d) => void d.accept(answer));
    await side.getByRole("menuitem", { name: item, exact: true }).click();
    await expect(side.getByRole("button", { name: `${title} 메뉴`, exact: true })).toHaveCount(0);
    if (isMobile) await page.keyboard.press("Escape");
  };
  /** Away to another screen of the app, and back — nothing is loaded anew. */
  const away = (page: Page) =>
    page.evaluate(
      () => (history.pushState({}, "", "/settings"), dispatchEvent(new PopStateEvent("popstate"))),
    );
  const back = (page: Page) => page.goBack();

  test("a conversation is picked from all of them, found by its title or its text, and stays picked (C1–C3)", async ({
    page,
    browser,
    baseURL,
  }) => {
    const family = await newMember(browser, baseURL!, "pick-family");
    await ownAccount(page, baseURL!, "pick");
    const old = await newConversation(page.request, baseURL!, "맨 처음 이야기");
    await sayAndWait(page.request, baseURL!, old.id, "바나나는 노랗다");
    await Promise.all(
      Array.from({ length: 52 }, (_, i) => newConversation(page.request, baseURL!, `대화 ${i}`)),
    );
    await page.goto("/shared");
    await expect(options(page)).toHaveCount(51);
    await expect(options(page).filter({ hasText: old.title })).toHaveCount(0);
    // The next page does not come: what was read stays, and it says why.
    const lost = await hold(page, LIST);
    await more(form(page)).click();
    await expect(more(form(page))).toHaveText(READING);
    lost.lose();
    await expect(form(page).getByRole("alert")).toHaveText(UNREACHED);
    await expect(options(page)).toHaveCount(51);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await more(form(page)).click();
    await expect(options(page)).toHaveCount(54);
    await expect(more(form(page))).toHaveCount(0);
    await expect(form(page).getByRole("alert")).toHaveCount(0);

    // Found by a title, more than a page of them; then by what was said in it.
    const search = form(page).getByLabel("대화 찾기");
    await search.fill("대화");
    await expect(options(page)).toHaveCount(51);
    await more(form(page)).click();
    await expect(options(page)).toHaveCount(53);
    await search.fill("바나나");
    await expect(options(page)).toHaveText([PICK, old.title]);
    await picker(page).selectOption({ label: old.title });
    // Something else is searched for: it stays picked, under its name.
    await search.fill("대화 51");
    await expect(options(page)).toHaveText([PICK, old.title, "대화 51"]);
    await search.fill("없는 글");
    await expect(form(page)).toContainText("찾는 대화가 없어요.");
    await expect(options(page)).toHaveText([PICK, old.title]);
    await expect(picker(page)).toHaveValue(old.id);

    // Enter in the search never shares, with everything ready to be.
    await form(page).getByTestId("share-targets").getByLabel(family.name).check();
    const send = form(page).getByRole("button", { name: "공유하기" });
    await expect(send).toBeEnabled();
    await search.press("Enter");
    await page.waitForTimeout(500);
    expect(await sharesOf(page, old.id)).toHaveLength(0);
    await send.click();
    await expect(form(page)).toContainText("공유했어요.");
    expect(await sharesOf(page, old.id)).toHaveLength(1);
    await expect(things(page)).toHaveText([old.title]);
  });

  test("everything I shared, newest first, each thing once — artifacts and what was turned off too (C4, C5)", async ({
    page,
    browser,
    baseURL,
  }) => {
    const to = await newMember(browser, baseURL!, "mine-to");
    await ownAccount(page, baseURL!, "mine");
    const a = await newConversation(page.request, baseURL!, "같은 이름");
    const b = await newConversation(page.request, baseURL!, "같은 이름");
    const many = await newConversation(page.request, baseURL!, "많이 나눈 대화");
    await sayAndWait(page.request, baseURL!, many.id, "/artifact html 표\n<p>내용</p>");
    const made = (await (await page.request.get(`/api/conversations/${many.id}/artifacts`)).json()) as {
      items: { id: string }[];
    };
    await share(page, baseURL!, to, `conversations/${a.id}`);
    await share(page, baseURL!, to, `conversations/${b.id}`);
    await share(page, baseURL!, to, `artifacts/${made.items[0]!.id}`);
    const off = await share(page, baseURL!, to, `conversations/${many.id}`);
    await Promise.all(
      Array.from({ length: 47 }, () => share(page, baseURL!, to, `conversations/${many.id}`)),
    );
    await share(page, baseURL!, to, `conversations/${a.id}`);
    expect((await page.request.delete(`/api/shares/${off}`, { headers: csrf(baseURL!) })).status()).toBe(200);

    // As many accounts as a family has: each of the 50 shares lists them, and here every other test's are among them.
    await page.route("**/api/share-targets", (route) =>
      route.fulfill({ json: { items: [{ id: to.id, name: to.name }] } }),
    );
    await page.goto("/shared");
    const all = mine(page).getByTestId("my-share");
    await expect(all).toHaveCount(50);
    await expect(things(page)).toHaveText(["같은 이름", "많이 나눈 대화", "🧩 표"]);
    await expect(mine(page).getByTestId("share-revoked-notice")).toHaveCount(1);
    const lost = await hold(page, MINE);
    await more(mine(page)).click();
    lost.lose();
    await expect(mine(page).getByRole("alert")).toHaveText(UNREACHED);
    await expect(all).toHaveCount(50);
    await page.unroute(MINE);
    await more(mine(page)).click();
    await expect(all).toHaveCount(52);
    await expect(more(mine(page))).toHaveCount(0);
    await expect(mine(page).getByRole("alert")).toHaveCount(0);
    // The first one's share of the next page is under it; the other of that name stays on its own.
    await expect(things(page)).toHaveText(["같은 이름", "많이 나눈 대화", "🧩 표", "같은 이름"]);
    await expect(
      mine(page)
        .locator("div", { has: page.locator("h3") })
        .first()
        .getByTestId("my-share"),
    ).toHaveCount(2);
  });

  test("being read, or not read, is never 'none'; each visit reads again (C7)", async ({
    page,
    browser,
    baseURL,
  }) => {
    const to = await newMember(browser, baseURL!, "states-to");
    await ownAccount(page, baseURL!, "states");
    const both = [
      { at: form(page), none: NO_CONV },
      { at: mine(page), none: NONE },
    ];
    const says = async (what: "reading" | "lost" | "none") => {
      for (const { at, none } of both) {
        if (what === "lost") await expect(at.getByRole("alert")).toHaveText(UNREACHED);
        else await expect(at.getByRole("alert")).toHaveCount(0);
        if (what === "reading") await expect(at.getByText(READING)).toBeVisible();
        else await expect(at.getByText(READING)).toHaveCount(0);
        await expect(at.getByText(none)).toHaveCount(what === "none" ? 1 : 0);
      }
    };
    const held = async () => [await hold(page, LIST), await hold(page, MINE)];
    // The first read.
    let reads = await held();
    await page.goto("/shared");
    await says("reading");
    for (const r of reads) r.lose();
    await says("lost");
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.reload();
    await says("none");
    // Away and back at once: read again, with nothing in the lists before.
    await away(page);
    await expect(page.getByTestId("shares-page")).toHaveCount(0);
    reads = await held();
    await back(page);
    await says("reading");
    for (const r of reads) r.lose();
    await says("lost");
    await page.unrouteAll({ behavior: "ignoreErrors" });
    // What was made meanwhile is there.
    await away(page);
    await expect(page.getByTestId("shares-page")).toHaveCount(0);
    const c = await newConversation(page.request, baseURL!, "그사이 만든 대화");
    await share(page, baseURL!, to, `conversations/${c.id}`);
    await back(page);
    await expect(things(page)).toHaveText([c.title]);
    await expect(options(page)).toHaveText([PICK, c.title]);
  });

  test("back while the read of the visit before is on its way: read again, and that one changes nothing (C7)", async ({
    page,
    browser,
    baseURL,
  }) => {
    const to = await newMember(browser, baseURL!, "again-to");
    await ownAccount(page, baseURL!, "again");
    const held = async () => [await hold(page, LIST), await hold(page, MINE)] as const;
    const before = await held();
    await page.goto("/shared");
    // The sidebar reads conversations too.
    await expect.poll(() => before.map((r) => r.held())).toEqual([2, 1]);
    await away(page);
    await expect(page.getByTestId("shares-page")).toHaveCount(0);
    const c = await newConversation(page.request, baseURL!, "그사이 만든 대화");
    await share(page, baseURL!, to, `conversations/${c.id}`);
    const after = await held();
    await back(page);
    await expect.poll(() => after.map((r) => r.held())).toEqual([1, 1]);
    // The read given up is neither a failure nor an empty list.
    for (const [at, none] of [
      [form(page), NO_CONV],
      [mine(page), NONE],
    ] as const) {
      await expect(at.getByText(READING)).toBeVisible();
      await expect(at.getByRole("alert")).toHaveCount(0);
      await expect(at.getByText(none)).toHaveCount(0);
    }
    for (const r of after) r.go();
    const read = async () => {
      await expect(things(page)).toHaveText([c.title]);
      await expect(options(page)).toHaveText([PICK, c.title]);
    };
    await read();
    for (const r of before) r.go();
    await page.waitForTimeout(300);
    await read();
  });

  test("shared, and turned off, in the sidebar's window while the list is first read: it follows (C4, C7)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    const to = await newMember(browser, baseURL!, "window-to");
    await ownAccount(page, baseURL!, "window");
    const c = await newConversation(page.request, baseURL!, "창에서 나눌 대화");
    const dialog = page.getByTestId("share-dialog");
    const openWindow = async () => {
      if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
      const side = page.getByTestId("sidebar");
      await side.getByRole("button", { name: `${c.title} 메뉴`, exact: true }).click();
      await side.getByRole("menuitem", { name: "가족에게 공유" }).click();
    };
    const made = mine(page).getByTestId("my-share");
    const off = mine(page).getByTestId("share-revoked-notice");

    const none = await first(page, MINE);
    await page.goto("/shared");
    await expect.poll(none.held).toBe(1);
    await openWindow();
    await dialog.getByTestId("share-targets").getByLabel(to.name).check();
    await dialog.getByRole("button", { name: "공유하기" }).click();
    await expect(dialog).toContainText("공유했어요.");
    await expect(things(page)).toHaveText([c.title]);
    none.go();
    await page.waitForTimeout(300);
    await expect(made).toHaveCount(1);

    const live = await first(page, MINE);
    await page.reload();
    await expect.poll(live.held).toBe(1);
    await openWindow();
    await dialog.getByRole("button", { name: "공유 끄기" }).click();
    await expect(dialog.getByTestId("share-revoked-notice")).toBeVisible();
    await expect(off).toHaveCount(1);
    live.go();
    await page.waitForTimeout(300);
    await expect(off).toHaveCount(1);
  });

  test("a copy made of a share is in the sidebar, its first read still on its way", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    const reader = await newMember(browser, baseURL!, "copy-reader");
    await ownAccount(page, baseURL!, "copy");
    const c = await newConversation(page.request, baseURL!, "복사할 대화");
    const id = await share(page, baseURL!, reader, `conversations/${c.id}`);
    await page.context().clearCookies();
    await signIn(page, baseURL!, reader);
    const none = await first(page, LIST);
    await page.goto(`/shared/${id}`);
    await expect.poll(none.held).toBe(1);
    await page.getByTestId("fork").click();
    await expect(page).toHaveURL(/\/c\/[0-9a-f-]+$/);
    none.go();
    // Off its own page, where the sidebar would have it anyway.
    await away(page);
    if (isMobile) await page.getByRole("button", { name: "메뉴 열기" }).click();
    await expect(
      page.getByTestId("sidebar").getByRole("button", { name: /^복사할 대화.* 메뉴$/ }),
    ).toBeVisible();
  });

  test("a thing whose shares have two titles goes by its most recent one (C4)", async ({
    page,
    browser,
    baseURL,
  }) => {
    const to = await newMember(browser, baseURL!, "title-to");
    await ownAccount(page, baseURL!, "title");
    const c = await newConversation(page.request, baseURL!, "표를 만든 대화");
    await sayAndWait(page.request, baseURL!, c.id, "/artifact html 새 표\n<p>내용</p>");
    const made = (await (await page.request.get(`/api/conversations/${c.id}/artifacts`)).json()) as {
      items: { id: string }[];
    };
    const old = await share(page, baseURL!, to, `artifacts/${made.items[0]!.id}`);
    await share(page, baseURL!, to, `artifacts/${made.items[0]!.id}`);
    // As a snapshot from before it was renamed is answered (shares.test.ts): no reply of the test runtime renames one.
    await page.route(MINE, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { items: { id: string; title: string }[] };
      const items = body.items.map((s) => (s.id === old ? { ...s, title: "옛 표" } : s));
      await route.fulfill({ response, json: { ...body, items } });
    });
    await page.goto("/shared");
    await expect(mine(page).getByTestId("my-share")).toHaveCount(2);
    await expect(things(page)).toHaveText(["🧩 새 표"]);
  });

  test("renamed or deleted in the sidebar: both lists follow, and the one picked, searched away or not (C3, C10)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    const to = await newMember(browser, baseURL!, "follow-to");
    await ownAccount(page, baseURL!, "follow");
    const c = await newConversation(page.request, baseURL!, "첫 이름");
    const other = await newConversation(page.request, baseURL!, "다른 대화");
    await share(page, baseURL!, to, `conversations/${c.id}`);
    await share(page, baseURL!, to, `conversations/${other.id}`);
    await page.goto("/shared");
    await picker(page).selectOption({ label: "첫 이름" });
    await act(page, isMobile, "첫 이름", "이름 변경", "다음 이름");
    await expect(things(page)).toHaveText(["다른 대화", "다음 이름"]);
    await expect(picker(page).locator("option:checked")).toHaveText("다음 이름");
    // Not among what is found now.
    await form(page).getByLabel("대화 찾기").fill("다른");
    await expect(options(page)).toHaveText([PICK, "다음 이름", "다른 대화"]);
    await act(page, isMobile, "다음 이름", "이름 변경", "바뀐 이름");
    await expect(options(page)).toHaveText([PICK, "바뀐 이름", "다른 대화"]);
    await expect(picker(page)).toHaveValue(c.id);
    // It cannot be read for another reason: it stays picked, and it says why.
    await page.route(new RegExp(`/api/conversations/${c.id}$`), (route) =>
      route.request().method() === "GET" ? route.abort("connectionreset") : route.fallback(),
    );
    await act(page, isMobile, "바뀐 이름", "이름 변경", "끝 이름");
    await expect(form(page).getByRole("alert")).toContainText("고른 대화의 이름을 읽지 못했어요.");
    await expect(picker(page)).toHaveValue(c.id);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await act(page, isMobile, "끝 이름", "삭제");
    await expect(options(page)).toHaveText([PICK, "다른 대화"]);
    await expect(picker(page)).toHaveValue("");
    await expect(things(page)).toHaveText(["다른 대화"]);
  });

  test("renamed or deleted while the first read of the one picked, or of the list, is on its way (C3, C10)", async ({
    page,
    browser,
    baseURL,
    isMobile,
  }) => {
    const to = await newMember(browser, baseURL!, "late-to");
    await ownAccount(page, baseURL!, "late");
    const c = await newConversation(page.request, baseURL!, "첫 이름");
    const gone = await newConversation(page.request, baseURL!, "지울 대화");
    await share(page, baseURL!, to, `conversations/${c.id}`);
    // Only the first answer of each is held: it has the old name.
    const list = await first(page, MINE);
    const one = await first(page, new RegExp(`/api/conversations/${c.id}$`));
    await page.goto("/shared");
    await picker(page).selectOption({ label: "첫 이름" });
    await expect.poll(() => [list.held(), one.held()]).toEqual([1, 1]);
    await form(page).getByLabel("대화 찾기").fill("지울");
    await act(page, isMobile, "첫 이름", "이름 변경", "새 이름");
    await expect(options(page)).toHaveText([PICK, "새 이름", "지울 대화"]);
    await expect(things(page)).toHaveText(["새 이름"]);
    list.go();
    one.go();
    await page.waitForTimeout(300);
    await expect(options(page)).toHaveText([PICK, "새 이름", "지울 대화"]);
    await expect(things(page)).toHaveText(["새 이름"]);

    const last = await first(page, new RegExp(`/api/conversations/${gone.id}$`));
    await picker(page).selectOption({ label: "지울 대화" });
    await expect.poll(last.held).toBe(1);
    await act(page, isMobile, "지울 대화", "삭제");
    await expect(picker(page)).toHaveValue("");
    last.go();
    await page.waitForTimeout(300);
    await expect(options(page)).toHaveText([PICK]);
  });
});
