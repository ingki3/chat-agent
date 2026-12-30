import { expect, test, type Browser, type Page, type Route } from "@playwright/test";
import { ARTIFACT_REDACTED_NOTICE } from "../packages/shared/src/artifacts.js";
import { SON, csrf, newMember, signIn, useAccount } from "./helpers.js";
import {
  BODY,
  TITLE,
  comeBack,
  composer,
  dialog,
  longest,
  menu,
  misfits,
  openDialog,
  openDocument,
  put,
  radio,
  realStyles,
  slidesRequest,
} from "./deck-style-dialog-helpers.js";

/**
 * "발표 자료" picks its style by a sample (#591 ②): a window with one made-up slide a style. What is picked goes with the
 * request into the conversation's composer; nothing is sent. The server's side: apps/server/test/deck-sample.test.ts.
 */

// Route hooks see every request only without the service worker in between.
test.use({ serviceWorkers: "block" });
test.beforeEach(async ({ page }, info) => {
  await page.setViewportSize(
    info.project.name === "mobile" ? { width: 390, height: 844 } : { width: 1280, height: 800 },
  );
});
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

const shut = async (page: Page) => expect(dialog(page)).toHaveCount(0);

test("B1 B2 B5: by the keys — a held Enter picks nothing, the arrows pick, Enter fills the composer in and sends nothing", async ({
  page,
  baseURL,
}) => {
  const h = await openDocument(page, baseURL!);
  await menu(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("artifact-slides")).toBeFocused();
  await page.keyboard.down("Enter");
  await expect(radio(page, "기본형")).toBeFocused();
  for (let i = 0; i < 5; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await h.here();
  await expect(radio(page, "기본형")).toBeChecked();

  const { styles } = await realStyles(page);
  await expect(dialog(page).locator("label strong")).toHaveText(styles.map((s) => s.name));
  await expect(dialog(page).locator("label > .muted")).toHaveText(styles.map((s) => s.description));
  // Nothing of the document in it, the samples too.
  const all = await dialog(page).evaluate((d) => d.outerHTML);
  for (const words of [TITLE, BODY, h.id]) expect(all).not.toContain(words);

  const stops: string[] = [];
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Tab");
    stops.push(await page.evaluate(() => document.activeElement!.tagName));
  }
  expect(stops).toContain("BUTTON");
  expect(stops).not.toContain("IFRAME");

  await radio(page, "기본형").focus();
  await page.keyboard.press("ArrowDown");
  await expect(radio(page, "결론 먼저 보고서형")).toBeChecked();
  // The Tab past the last stop left the page and came back to it: the document was read again (B4).
  await expect(put(page)).toHaveText("입력창에 넣기");
  await page.keyboard.press("Enter");
  const request = slidesRequest(h.id, 1, "결론 먼저 보고서형(conclusion)");
  await expect(composer(page)).toHaveValue(request);
  await expect(composer(page)).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`/c/${h.c.id}$`));
  await page.waitForTimeout(300);
  expect([h.writes, h.outside, h.errors]).toEqual([[], [], []]);
  // Back: the document's page, the window closed.
  await page.goBack();
  await expect(menu(page)).toBeVisible();
  await shut(page);
});

test("B1 B2 B7: a press on the sample picks it; Escape, a press outside and ✕ close it, and the focus goes back", async ({
  page,
  baseURL,
}) => {
  const h = await openDocument(page, baseURL!);
  await openDialog(page);
  const middle = async () => {
    const at = (await dialog(page).locator("iframe").nth(1).boundingBox())!;
    await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  };
  for (const close of [
    () => page.keyboard.press("Escape"),
    () => page.mouse.click(5, 5),
    () => dialog(page).getByLabel("닫기").click(),
  ]) {
    await middle();
    await expect(radio(page, "결론 먼저 보고서형")).toBeChecked();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("INPUT");
    await close();
    await shut(page);
    await expect(menu(page)).toBeFocused();
    await h.here();
    // What was picked last is not kept.
    await openDialog(page);
    await expect(radio(page, "기본형")).toBeChecked();
    await expect(radio(page, "기본형")).toBeFocused();
  }
  await put(page).click();
  await expect(composer(page)).toHaveValue(slidesRequest(h.id, 1, "기본형(basic)"));
  expect([h.writes, h.outside]).toEqual([[], []]);
});

for (const long of [false, true])
  test(`B7: from 320 to 1280 everything fits, the samples whole — ${long ? "the longest a file may say" : "the styles there are"}`, async ({
    page,
    baseURL,
  }, info) => {
    test.skip(info.project.name !== "desktop", "the widths are set here");
    await openDocument(page, baseURL!);
    if (long) await longest(page);
    await openDialog(page);
    const seen: Record<string, string[]> = {};
    for (const width of [1280, 1024, 801, 800, 600, 430, 412, 393, 390, 389, 375, 360, 359, 358, 340, 320]) {
      await page.setViewportSize({ width, height: 844 });
      seen[width] = await misfits(page);
    }
    expect(Object.entries(seen).filter(([, bad]) => bad.length)).toEqual([]);
  });

test("B4: read again, the window and what is picked stay; a press then does nothing, not later either; the next one fills in once", async ({
  page,
  baseURL,
}) => {
  const h = await openDocument(page, baseURL!);
  await openDialog(page);
  await radio(page, "결론 먼저 보고서형").check();
  await put(page).focus();
  h.s.holding = true;
  await comeBack(page);
  await expect.poll(() => h.held.length).toBeGreaterThan(0);
  await expect(put(page)).toHaveText("확인하는 중…");
  await expect(put(page)).toHaveAttribute("aria-disabled", "true");
  await expect(put(page)).toBeFocused();
  const at = (await put(page).boundingBox())!;
  await page.mouse.click(at.x + 10, at.y + 10);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await radio(page, "결론 먼저 보고서형").press("Enter");
  await put(page).focus();
  await h.release();
  await expect(put(page)).toHaveText("입력창에 넣기");
  await expect(put(page)).toBeFocused();
  await page.waitForTimeout(400);
  await h.here();
  await expect(radio(page, "결론 먼저 보고서형")).toBeChecked();
  const before = await page.evaluate(() => history.length);
  await put(page).dblclick();
  await expect(composer(page)).toHaveValue(slidesRequest(h.id, 1, "결론 먼저 보고서형(conclusion)"));
  expect(await page.evaluate(() => history.length)).toBe(before + 1);
  expect(h.writes).toEqual([]);
});

test("B4: closed as the read ends, before it or after it: nothing is filled in", async ({
  page,
  baseURL,
}) => {
  const h = await openDocument(page, baseURL!);
  for (const first of ["the key", "the answer"]) {
    await openDialog(page);
    h.s.holding = true;
    await comeBack(page);
    await expect.poll(() => h.held.length).toBeGreaterThan(0);
    await put(page).click({ force: true });
    const both =
      first === "the key"
        ? [page.keyboard.press("Escape"), h.release()]
        : [h.release(), page.keyboard.press("Escape")];
    await Promise.all(both);
    await shut(page);
    await page.waitForTimeout(400);
    await h.here();
    await expect(menu(page)).toBeFocused();
  }
  expect(h.writes).toEqual([]);
});

test("B3: another version meanwhile: the window closes and the menu says why; picked again, the request names that one", async ({
  page,
  baseURL,
}) => {
  const h = await openDocument(page, baseURL!);
  await openDialog(page);
  await radio(page, "결론 먼저 보고서형").check();
  h.s.holding = true;
  await comeBack(page);
  await expect.poll(() => h.held.length).toBeGreaterThan(0);
  await put(page).click({ force: true });
  await h.update(2);
  await h.release();
  await shut(page);
  const why = page.getByText("문서가 바뀌어 창을 닫았어요. 다시 골라 주세요.");
  await expect(why).toBeVisible();
  await expect(page.getByTestId("artifact-slides")).toBeFocused();
  await h.here();
  await page.keyboard.press("Enter");
  await expect(radio(page, "기본형")).toBeChecked();
  await expect(why).toHaveCount(0);
  await put(page).click();
  await expect(composer(page)).toHaveValue(slidesRequest(h.id, 2, "기본형(basic)"));
  expect(h.writes).toEqual([]);
});

/** What the page says once the window has gone: its own words for it. */
const GONE: [string, (r: Route) => Promise<void>, (page: Page) => Promise<void>][] = [
  [
    "a failed read",
    (r) => r.fulfill({ status: 500, json: { error: "synthetic" } }),
    (page) => expect(page.getByText("불러오지 못했어요.")).toBeVisible(),
  ],
  [
    "not allowed any more",
    (r) => r.fulfill({ status: 403, json: { error: "forbidden" } }),
    (page) => expect(page.getByText("이 아티팩트를 볼 권한이 없어요.")).toBeVisible(),
  ],
  [
    "hidden",
    async (r) => {
      const res = await r.fetch();
      const d = (await res.json()) as { versions: object[] };
      const versions = d.versions.map((v) => ({ ...v, redacted: true }));
      await r.fulfill({ response: res, json: { ...d, versions } });
    },
    (page) => expect(page.getByTestId("artifact-redacted")).toHaveText(ARTIFACT_REDACTED_NOTICE),
  ],
  [
    "no longer said to be theirs",
    async (r) => {
      const d = (await (await r.fetch()).json()) as object;
      await r.fulfill({ json: { ...d, mine: undefined } });
    },
    (page) => expect(page.getByTestId("artifact-title")).toContainText(TITLE),
  ],
];
for (const [name, answer, said] of GONE)
  test(`B3: ${name}: the window closes, the page says so, nothing is filled in`, async ({
    page,
    baseURL,
  }) => {
    const h = await openDocument(page, baseURL!);
    await openDialog(page);
    await page.route(`**/api/artifacts/${h.id}`, answer);
    await comeBack(page);
    await shut(page);
    await said(page);
    await expect(menu(page)).toHaveCount(0);
    await h.here();
    expect(h.writes).toEqual([]);
  });

test("B3: no longer said to be theirs, with speech still there: the menu stays, without the window or what opens it", async ({
  page,
  baseURL,
}) => {
  const h = await openDocument(page, baseURL!);
  let mine = true;
  await page.route(`**/api/artifacts/${h.id}`, async (r) => {
    const d = (await (await r.fetch()).json()) as object;
    await r.fulfill({ json: { ...d, speech: true, mine: mine || undefined } });
  });
  await comeBack(page);
  await openDialog(page);
  mine = false;
  await comeBack(page);
  await shut(page);
  await menu(page).click();
  await expect(page.getByTestId("artifact-speech")).toBeVisible();
  await expect(page.getByTestId("artifact-slides")).toHaveCount(0);
  // Said again: the window does not come back by itself.
  mine = true;
  await comeBack(page);
  await menu(page).click();
  await expect(page.getByTestId("artifact-slides")).toBeVisible();
  await shut(page);
  await h.here();
  expect(h.writes).toEqual([]);
});

test("B1: put back to an older version, the menu stays while the document is read again", async ({
  page,
  baseURL,
}) => {
  const h = await openDocument(page, baseURL!);
  await h.update(2);
  await comeBack(page);
  await expect(page.getByTestId("artifact-version")).toHaveValue("2");
  await page.getByTestId("artifact-version").selectOption("1");
  await expect(page.getByTestId("artifact-revert")).toBeVisible();
  h.s.holding = true;
  await page.getByTestId("artifact-revert").click();
  await expect(page.getByTestId("artifact-version")).toHaveValue("3");
  await expect.poll(() => h.held.length).toBeGreaterThan(0);
  await expect(menu(page)).toBeVisible();
  await h.release();
  await openDialog(page);
  await put(page).click();
  await expect(composer(page)).toHaveValue(slidesRequest(h.id, 3, "기본형(basic)"));
});

/** A new member, and their cookies. */
async function member(browser: Browser, baseURL: string) {
  const who = await newMember(browser, baseURL, "style");
  const ctx = await browser.newContext({ baseURL });
  await signIn(await ctx.newPage(), baseURL, who);
  const cookies = await ctx.cookies();
  await ctx.close();
  return { ...who, use: (page: Page) => page.context().addCookies(cookies) };
}
const lock = (page: Page) => page.getByTestId("auth-lock");
for (const [name, shared, back] of [
  ["1", true, false],
  ["2", false, false],
  ["3", true, true],
] as const)
  test(`B3: only an answer confirmed for the account that opened the window is used (${name})`, async ({
    page,
    baseURL,
    browser,
  }, info) => {
    test.skip(info.project.name !== "desktop", "nothing of it is a phone's own");
    const h = await openDocument(page, baseURL!);
    const other = await member(browser, baseURL!);
    if (shared) {
      const r = await page.request.post(`/api/artifacts/${h.id}/shares`, {
        data: { target: { audience: "users", userIds: [other.id] }, mode: "live" },
        headers: csrf(baseURL!),
      });
      expect(r.status()).toBe(201);
    }
    const statuses: number[] = [];
    page.on("response", (r) => {
      if (new URL(r.url()).pathname === `/api/artifacts/${h.id}`) statuses.push(r.status());
    });
    const auth: Route[] = [];
    let hold = true;
    await page.route("**/api/auth/state", (r) => (hold ? void auth.push(r) : r.continue()));
    const letGo = async () => {
      hold = false;
      for (const r of auth.splice(0)) await r.continue();
      await expect(lock(page)).toHaveCount(0);
    };
    await openDialog(page);
    await radio(page, "결론 먼저 보고서형").check();
    await other.use(page);
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 6_000; // what was read last is old by now
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await comeBack(page);
    await expect.poll(() => statuses.at(-1)).toBe(409);
    await expect(lock(page)).toBeVisible();
    await shut(page);
    await expect.poll(() => auth.length).toBeGreaterThan(0);
    await h.here();
    if (back) {
      await useAccount(page, SON);
      await letGo();
      await shut(page);
      await comeBack(page);
      await expect(menu(page)).toBeVisible();
    } else {
      await letGo();
      await expect(page.getByTestId("whoami")).toHaveText(other.name);
      if (shared) await expect(page.getByTestId("artifact-title")).toContainText(TITLE);
      else await expect(page.getByText("이 아티팩트를 볼 권한이 없어요.")).toBeVisible();
      await expect(menu(page)).toHaveCount(0);
    }
    await shut(page);
    await h.here();
    expect(h.writes).toEqual([]);
  });

/**
 * Before the page is opened: `await heard()` once the page itself has taken the answer that the caller owns the document
 * (it closes that stream as it does, `useAccessWatch`) and has had two frames since to draw in.
 */
async function hearOwner(page: Page, id: string) {
  await page.addInitScript((path) => {
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        if (new URL(this.url).pathname !== path) return;
        let owner = false;
        this.addEventListener("owner", () => (owner = true));
        this.close = () => {
          super.close();
          const drawn = () => (document.documentElement.dataset.heardOwner = "1");
          if (owner) requestAnimationFrame(() => requestAnimationFrame(drawn));
        };
      }
    };
  }, `/api/artifacts/${id}/access`);
  return () => expect(page.locator("html[data-heard-owner]")).toHaveCount(1);
}

test("B3: the window opens only by an answer confirmed for the page's account", async ({
  page,
  baseURL,
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "nothing of it is a phone's own");
  const h = await openDocument(page, baseURL!);
  const other = await member(browser, baseURL!);
  const share = await page.request.post(`/api/artifacts/${h.id}/shares`, {
    data: { target: { audience: "users", userIds: [other.id] }, mode: "live" },
    headers: csrf(baseURL!),
  });
  expect(share.status()).toBe(201);
  const access: Route[] = [];
  await page.route(`**/api/artifacts/${h.id}/access**`, (r) => void access.push(r));
  await other.use(page);
  const heard = await hearOwner(page, h.id);
  await page.goto(`/a/${h.id}`);
  await expect(page.getByTestId("whoami")).toHaveText(other.name);
  await expect(page.getByTestId("artifact-title")).toContainText(TITLE);
  await expect.poll(() => access.length).toBeGreaterThan(0);
  await expect(menu(page)).toHaveCount(0);

  await useAccount(page, SON);
  await page.unroute(`**/api/artifacts/${h.id}/access**`);
  for (const r of access) await r.continue().catch(() => {}); // one may have been given up
  // The page has heard it and had two frames to draw in: none of the owner's buttons (#646).
  await heard();
  await expect(page.getByTestId("whoami")).toHaveText(other.name);
  await expect(menu(page)).toHaveCount(0);
  await expect(page.getByTestId("share-open")).toHaveCount(0);
  await expect(page.getByTestId("public-link-open")).toHaveCount(0);
  await shut(page);
  await h.here();
  expect(h.writes).toEqual([]);
});

test("B9: the list cannot be read: why, and 다시 시도 in the window, until it can", async ({
  page,
  baseURL,
}) => {
  await openDocument(page, baseURL!);
  const real = await realStyles(page);
  let how: "fail" | "hold" = "fail";
  let gets = 0;
  const held: Route[] = [];
  await page.route("**/api/deck-styles", (r) => {
    gets++;
    if (how === "hold") return void held.push(r);
    return r.fulfill({ status: 500, json: { error: "internal_error" } });
  });
  await openDialog(page, 0);
  const again = dialog(page).getByRole("button", { name: "다시 시도" });
  await expect(again).toBeFocused();
  await expect(dialog(page).getByRole("alert")).toContainText("스타일을 불러오지 못했어요.");
  await expect(put(page)).toBeDisabled();
  expect(gets).toBe(2); // once more by itself
  expect(await misfits(page)).toEqual([]);
  await again.click();
  await expect.poll(() => gets).toBe(4);
  await expect(again).toBeFocused();
  how = "hold";
  await again.click();
  await expect(dialog(page).getByText("불러오는 중…")).toBeVisible();
  await expect(again).toHaveCount(0);
  await expect(put(page)).toBeDisabled();
  await held[0]!.fulfill({ json: real });
  await expect(radio(page, "기본형")).toBeFocused();
  await expect(put(page)).toBeEnabled();
});

test("B9: closed before the list came and opened again: the first read is given up, the second one's answer shows", async ({
  page,
  baseURL,
}) => {
  await openDocument(page, baseURL!);
  const held: Route[] = [];
  const ended: string[] = [];
  let hold = true;
  page.on("requestfailed", (r) => ended.push(new URL(r.url()).pathname));
  await page.route("**/api/deck-styles", (r) => (hold ? void held.push(r) : r.continue()));
  await openDialog(page, 0);
  await expect.poll(() => held.length).toBe(1);
  await expect(dialog(page).getByText("불러오는 중…")).toBeVisible();
  await expect(put(page)).toBeDisabled();
  await page.keyboard.press("Escape");
  await shut(page);
  await expect.poll(() => ended).toContain("/api/deck-styles");
  hold = false;
  await openDialog(page);
  await expect(put(page)).toBeEnabled();
  expect(held).toHaveLength(1);
});

test("B6: a style whose file is wrong is left out in one line; without the default none is picked; without any, only the line and ✕", async ({
  page,
  baseURL,
}) => {
  await openDocument(page, baseURL!);
  const { styles } = await realStyles(page);
  let list: object = {};
  await page.route("**/api/deck-styles", (r) => r.fulfill({ json: list }));
  const line = page.getByTestId("deck-styles-broken");

  list = { styles: styles.slice(0, 1), broken: ["conclusion"] };
  await openDialog(page, 1);
  await expect(line).toHaveText("스타일 파일이 잘못되어 1개를 뺐어요: conclusion");
  await expect(put(page)).toBeEnabled();
  await page.keyboard.press("Escape");

  list = { styles: styles.slice(1), broken: ["basic"] };
  await openDialog(page, 3);
  await expect(line).toHaveText("스타일 파일이 잘못되어 1개를 뺐어요: basic");
  await expect(radio(page, "결론 먼저 보고서형")).not.toBeChecked();
  await expect(put(page)).toBeDisabled();
  await radio(page, "결론 먼저 보고서형").check();
  await expect(put(page)).toBeEnabled();
  await page.keyboard.press("Escape");

  list = { styles: [], broken: ["basic", "conclusion"] };
  await openDialog(page, 0);
  await expect(line).toHaveText("스타일 파일이 잘못되어 2개를 뺐어요: basic, conclusion");
  await expect(dialog(page).getByRole("button")).toHaveCount(1);
  await expect(put(page)).toHaveCount(0);
  await expect(dialog(page)).not.toContainText("지어낸");
  await dialog(page).getByLabel("닫기").click();
  await shut(page);
});

test("C9: four styles by the arrow keys alone, the window scrolling to each; the put button in sight all along", async ({
  page,
  baseURL,
}) => {
  const h = await openDocument(page, baseURL!);
  const names = ["기본형", "결론 먼저 보고서형", "주장과 그림 하나형", "큰 글자 한마디형"] as const;
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
    [320, 640],
  ] as const) {
    await page.setViewportSize({ width, height });
    await openDialog(page);
    expect(await misfits(page)).toEqual([]);
    await expect(put(page)).toBeInViewport({ ratio: 1 });
    const scrolled = () => dialog(page).evaluate((d) => d.scrollTop);
    expect(await scrolled()).toBe(0);
    for (const name of names.slice(1)) {
      await page.keyboard.press("ArrowDown");
      await expect(radio(page, name)).toBeChecked();
      await expect(radio(page, name)).toBeFocused();
      await expect(radio(page, name)).toBeInViewport({ ratio: 1 });
      await expect(put(page)).toBeInViewport({ ratio: 1 });
      // Not under the button that stays at the bottom.
      const [r, b] = [(await radio(page, name).boundingBox())!, (await put(page).boundingBox())!];
      const over = r.y + r.height > b.y && r.x + r.width > b.x;
      expect(over, `${name} at ${width}`).toBe(false);
    }
    expect((await scrolled()) > 0).toBe(width !== 1280);
    await page.keyboard.press("Escape");
  }
  await openDialog(page);
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(composer(page)).toHaveValue(slidesRequest(h.id, 1, "큰 글자 한마디형(bigword)"));
});
