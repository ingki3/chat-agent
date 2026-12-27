import { expect, test, type Browser, type Page, type Route } from "@playwright/test";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";

/**
 * #515: the list of runtimes, or the defaults, could not be read. The chip, its popover and the schedule form say so —
 * not that there is none, nor "불러오는 중…" for ever — and "다시 시도" in the popover asks again for what failed, with
 * nothing of the user's lost. The server is the real one; its two answers are made up here, in the order a test says.
 */
test.use({ serviceWorkers: "block" });

const DEFAULTS = "**/api/settings/defaults";
const USABLE = "**/api/runtimes/usable";
const PREVIEW = "**/api/settings/preview";
const READING = "불러오는 중…";
const NO_LIST = "런타임 목록을 불러오지 못했어요. 다시 시도";
const NO_DEFAULTS = "기본값을 불러오지 못했어요. 다시 시도";
const LIST_LINE = "런타임 목록을 불러오지 못했어요 — 위의 런타임·모델을 눌러 다시 시도해 주세요.";
const DEFAULTS_LINE = "기본값을 불러오지 못했어요 — 런타임을 골라 주세요.";
const ASK_ADMIN = "쓸 수 있는 런타임이 없어요 — 관리자에게 문의하세요.";
const PICK_ONE = "기본값을 지금 쓸 수 없어요 — 런타임을 골라 주세요.";
const OPUS = "Claude Code · Opus 5.5";

const chip = (p: Page) => p.locator("#runtime-chip");
const pop = (p: Page) => p.getByRole("dialog", { name: "런타임·모델 선택" });
const says = (p: Page) => pop(p).getByRole("status");
const again = (p: Page) => pop(p).getByRole("button", { name: "다시 시도" });
const codex = (p: Page) => pop(p).getByRole("radio", { name: /Codex/ });
/** What was typed: the message, or the schedule's prompt. */
const text = (p: Page) => p.locator(".composer textarea, .sched-form textarea").first();
/** The line next to the schedule form's chip. */
const line = (p: Page) => p.locator(".sched-form .error.small");

type Answer = "ok" | "bad" | "null" | "empty" | "limited" | "shared";
/** The server's own answer to `route`, made into `a`. */
async function answered(route: Route, a: Answer) {
  if (a === "ok") return route.continue();
  if (a === "bad") return route.fulfill({ status: 503, json: { error: "unavailable" } });
  const body = (await (await route.fetch()).json()) as {
    start?: unknown;
    settings?: unknown;
    items?: { runtime: string }[];
  };
  // Nothing to start with: the defaults' `start`, a conversation's `settings`.
  if (a === "null") body["settings" in body ? "settings" : "start"] = null;
  if (a === "empty") body.items = [];
  if (a === "limited" || a === "shared") {
    const limits = a === "limited" ? [{ scope: "all", until: Date.now() + 3_600_000 }] : [];
    const scopes = a === "limited" ? ["personal"] : ["personal", "shared"];
    body.items = body.items!.map((o) => ({
      ...o,
      needsConnection: true,
      connections: scopes.map((scope) => ({
        id: `${o.runtime}-${scope}`,
        runtime: o.runtime,
        authType: "api_key",
        scope,
        ownerId: scope === "personal" ? "me" : null,
        label: scope,
        hint: null,
        accountEmail: null,
        status: "passed",
        lastTestAt: 1,
        lastTestCode: "ok",
        limits,
        registeredByAdmin: false,
        createdAt: 1,
      })),
    }));
  }
  return route.fulfill({ json: body });
}
/** Each ask of `url` waits for its `go`, unless `auto` answers it; `asks` counts them. */
async function wire(page: Page, url: string, auto: Answer | null = null) {
  const waiting: ((a: Answer) => void)[] = [];
  const w = {
    auto,
    asks: 0,
    /** Those whose answer the page has. */
    over: 0,
    /** Answers the ask waiting longest: done once the page has it, and has drawn again. */
    go: async (a: Answer) => {
      await expect.poll(() => waiting.length).toBeGreaterThan(0);
      const before = w.over;
      waiting.shift()!(a);
      await expect.poll(() => w.over).toBeGreaterThan(before);
      await drawn(page);
    },
    /** Failed for good: the ask, and the one the page makes again by itself. */
    lose: async () => {
      await w.go("bad");
      await w.go("bad");
    },
  };
  page.on("requestfinished", (q) => {
    if (q.method() === "GET" && new URL(q.url()).pathname === url.slice(2)) w.over++;
  });
  await page.route(url, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    w.asks++;
    await answered(route, w.auto ?? (await new Promise<Answer>((done) => waiting.push(done))));
  });
  return w;
}
/** The page looked at again after a while: what it has read is old by now, and read again. */
async function lookAgain(page: Page) {
  await page.clock.fastForward(6_000);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
}
/** Two frames on: what the page was last answered is on the screen. */
const drawn = (page: Page) =>
  page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
/** Every conversation or schedule asked to be made or changed. */
function writes(page: Page) {
  const out: string[] = [];
  page.on("request", (r) => {
    if (
      r.method() !== "GET" &&
      /^\/api\/(conversations|schedules)(?!\/preview)/.test(new URL(r.url()).pathname)
    )
      out.push(`${r.method()} ${r.url()}`);
  });
  return out;
}
/** What the chip shows, and what a screen reader reads. */
async function named(page: Page, shown: string, read = shown) {
  await expect(chip(page).locator(".rt-name")).toHaveText(shown, { timeout: 10_000 });
  await expect(chip(page)).toHaveAccessibleName(`런타임·모델: ${read}`);
}
const reading = async (page: Page) => {
  await expect(says(page)).toHaveText(READING);
  await expect(again(page)).toHaveCount(0);
};

const NEW = ["newChat", "newSchedule"] as const;
const SCREENS = [...NEW, "chat", "edit"] as const;
type Screen = (typeof SCREENS)[number];
/** Signed in as someone new: where each screen with a chip is. */
async function screens(page: Page, browser: Browser, baseURL: string): Promise<Record<Screen, string>> {
  await signIn(page, baseURL, await newMember(browser, baseURL, "chipfail"));
  const { id } = await newConversation(page.request, baseURL, "칩");
  const made = await page.request.post("/api/schedules", {
    data: { name: "고칠 예약", prompt: "y", timing: { type: "daily", time: "08:00" } },
    headers: csrf(baseURL),
  });
  const schedule = ((await made.json()) as { id: string }).id;
  return {
    newChat: "/",
    newSchedule: "/schedules/new",
    chat: `/c/${id}`,
    edit: `/schedules/${schedule}?edit=1`,
  };
}
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

for (const name of SCREENS) {
  const isNew = name === "newChat" || name === "newSchedule";
  const form = name === "newSchedule" || name === "edit";

  test(`${name}: the list not read — never, then after it had been: said, asked again, the choice kept`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const at = await screens(page, browser, baseURL!);
    await page.clock.install();
    const [list, defaults] = [await wire(page, USABLE, "bad"), await wire(page, DEFAULTS, "ok")];
    await page.goto(at[name]);
    await chip(page).click();
    await expect(says(page)).toHaveText(NO_LIST, { timeout: 10_000 });
    await expect(pop(page).getByRole("radio")).toHaveCount(0);
    await expect(chip(page)).toContainText("Claude Code");
    if (form) await expect(line(page)).toHaveText(LIST_LINE);
    list.auto = "ok";
    let before = [list.asks, defaults.asks];
    await again(page).click();
    await expect(codex(page)).toBeVisible();
    await expect(says(page)).toHaveText("");
    if (form) await expect(line(page)).toHaveCount(0);
    expect([list.asks, defaults.asks]).toEqual([before[0]! + 1, before[1]]);

    await pop(page).getByText("Codex", { exact: true }).click();
    await expect(chip(page)).toContainText("Codex · ");
    const picked = await chip(page).innerText();
    // Read again and failed, both: the list and the choice stay. The defaults are asked for again where they are used.
    list.auto = defaults.auto = "bad";
    const over = defaults.over;
    await lookAgain(page);
    await expect(says(page)).toHaveText(NO_LIST, { timeout: 10_000 });
    await expect(codex(page)).toBeChecked();
    if (form) await expect(line(page)).toHaveText(LIST_LINE);
    // Over for the defaults too, where they are read: asked twice, and the second answer drawn.
    if (name !== "chat") await expect.poll(() => defaults.over).toBe(over + 2);
    await drawn(page);
    list.auto = defaults.auto = "ok";
    before = [list.asks, defaults.asks];
    await again(page).click();
    await expect(says(page)).toHaveText("");
    await expect(chip(page)).toHaveText(picked);
    await expect(codex(page)).toBeChecked();
    expect([list.asks, defaults.asks]).toEqual([before[0]! + 1, before[1]! + (isNew ? 1 : 0)]);
  });
}

test("chat: the conversation not read either: the popover tells of the list alone, and asks for it alone", async ({
  page,
  browser,
  baseURL,
}) => {
  const at = (await screens(page, browser, baseURL!)).chat;
  const log = writes(page);
  const [list, conv] = [
    await wire(page, USABLE),
    await wire(page, `**${at.replace("/c/", "/api/conversations/")}`),
  ];
  await page.goto(at);
  await named(page, READING);
  await text(page).fill("쓰던 글");
  await chip(page).click();
  await reading(page);
  // The list is over first, then the conversation: the chip waits for it all the while (#499).
  await list.lose();
  await expect(says(page)).toHaveText(NO_LIST);
  await named(page, READING);
  await conv.lose();
  await expect(page.getByTestId("read-failed")).toContainText("대화를 열 수 없어요");
  await expect(says(page)).toHaveText(NO_LIST);
  await named(page, READING);
  const before = [list.asks, conv.asks];
  await again(page).click();
  await reading(page);
  await expect(pop(page)).toBeFocused();
  await list.go("ok");
  await expect(says(page)).toHaveText("");
  await expect(codex(page)).toBeEnabled();
  await named(page, READING);
  expect([list.asks, conv.asks]).toEqual([before[0]! + 1, before[1]]);
  await expect(text(page)).toHaveValue("쓰던 글");
  expect(log).toEqual([]);
});

// Every end of the two reads: the popover says what the list is, whatever the conversation is.
for (const c of ["bad", "null"] as const)
  test(`chat: the conversation ${c === "bad" ? "not read" : "read, with no runtime"}: the popover says how the list ended, each way`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const at = (await screens(page, browser, baseURL!)).chat;
    const shown = c === "bad" ? READING : "쓸 수 있는 런타임 없음";
    const list = await wire(page, USABLE);
    await wire(page, `**${at.replace("/c/", "/api/conversations/")}`, c);
    for (const [l, said] of [
      ["ok", ""],
      ["limited", ""],
      ["empty", ""],
      ["bad", NO_LIST],
    ] as const) {
      await page.goto(at);
      if (c === "bad") await expect(page.getByTestId("read-failed")).toBeVisible();
      await named(page, shown);
      await chip(page).click();
      await reading(page);
      if (l === "bad") await list.lose();
      else await list.go(l);
      await expect(says(page)).toHaveText(said);
      await expect(again(page)).toHaveCount(l === "bad" ? 1 : 0);
      if (l === "empty") await expect(pop(page)).toHaveText(ASK_ADMIN);
      if (l === "ok") await expect(codex(page)).toBeEnabled();
      if (l === "limited") await expect(codex(page)).toBeDisabled();
      await named(page, shown);
    }
  });

for (const name of NEW) {
  test(`${name}: the defaults not read: the chip says so, and the popover; read again, they are there`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const at = await screens(page, browser, baseURL!);
    const [list, defaults] = [await wire(page, USABLE, "ok"), await wire(page, DEFAULTS)];
    await page.goto(at[name]);
    await named(page, READING);
    await chip(page).click();
    await reading(page);
    await expect(codex(page)).toBeEnabled();
    await defaults.lose();
    await named(page, "불러오지 못함", "기본값을 불러오지 못함");
    await expect(says(page)).toHaveText(NO_DEFAULTS);
    if (name === "newSchedule") await expect(line(page)).toHaveText(DEFAULTS_LINE);
    const asked = list.asks;
    await again(page).click();
    await reading(page);
    await named(page, READING);
    await expect(line(page)).toHaveCount(0);
    await defaults.go("ok");
    await named(page, OPUS);
    await expect(says(page)).toHaveText("");
    expect(list.asks).toBe(asked);
  });

  for (const first of ["list", "defaults"] as const)
    test(`${name}: both asked again, the ${first} over first: nothing to press until both are; then only what failed is asked for`, async ({
      page,
      browser,
      baseURL,
    }) => {
      const at = await screens(page, browser, baseURL!);
      const log = writes(page);
      const [list, defaults] = [await wire(page, USABLE), await wire(page, DEFAULTS)];
      const [one, other] = first === "list" ? [list, defaults] : [defaults, list];
      await page.goto(at[name]);
      await Promise.all([list.lose(), defaults.lose()]);
      await text(page).fill("쓰던 글");
      // Whole: a button that sent the form would save it.
      if (name === "newSchedule") await page.getByLabel("이름").fill("저장 안 할 예약");
      await chip(page).click();
      await expect(says(page)).toHaveText(NO_LIST);

      // By the keyboard, which stays in the popover. The first over fails.
      await again(page).focus();
      await page.keyboard.press("Enter");
      await reading(page);
      await expect(pop(page)).toBeFocused();
      await one.lose();
      await reading(page);
      await expect(line(page)).toHaveCount(0);
      await other.go("ok");
      await expect(says(page)).toHaveText(first === "list" ? NO_LIST : NO_DEFAULTS);
      let before = [one.asks, other.asks];
      await again(page).click();
      await one.go("ok");
      await expect(says(page)).toHaveText("");
      expect([one.asks, other.asks]).toEqual([before[0]! + 1, before[1]]);
      await expect(chip(page)).toContainText("Claude Code");

      // The first over is there, the other fails.
      await page.goto(at[name]);
      await Promise.all([list.lose(), defaults.lose()]);
      await text(page).fill("쓰던 글");
      await chip(page).click();
      await again(page).click();
      await one.go("ok");
      await reading(page);
      await other.lose();
      await expect(says(page)).toHaveText(first === "list" ? NO_DEFAULTS : NO_LIST);
      before = [one.asks, other.asks];
      await again(page).click();
      await other.go("ok");
      await expect(says(page)).toHaveText("");
      expect([one.asks, other.asks]).toEqual([before[0], before[1]! + 1]);
      await expect(chip(page)).toContainText("Claude Code");
      await expect(text(page)).toHaveValue("쓰던 글");
      expect(log).toEqual([]);
    });

  test(`${name}: a runtime, a model and 공용으로 쓰기 picked: kept while the list is read again, fails and is asked for again`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const at = await screens(page, browser, baseURL!);
    await page.clock.install();
    const list = await wire(page, USABLE, "shared");
    // The made-up connections are not the server's: the change is taken as it is.
    await page.route(PREVIEW, async (route) => {
      const { base, change } = route.request().postDataJSON() as { base: object | null; change: object };
      await route.fulfill({ json: { ...base, ...change } });
    });
    await page.goto(at[name]);
    await expect(chip(page)).toContainText("Claude Code");
    await chip(page).click();
    const model = pop(page).getByLabel("모델", { exact: true });
    const shared = pop(page).getByRole("checkbox", { name: "공용으로 쓰기" });
    const other = await model.locator("option:not(:checked)").first().getAttribute("value");
    await model.selectOption(other);
    await expect(model).toBeEnabled();
    await expect(model).toHaveValue(other!);
    const was = await shared.isChecked();
    // Ticked once the server has said so.
    await shared.click();
    await expect(shared).toBeChecked({ checked: !was });
    await expect(shared).toBeEnabled();
    const now = async () => [
      await chip(page).innerText(),
      await model.inputValue(),
      await shared.isChecked(),
      await pop(page)
        .getByRole("radio", { name: /Claude Code/ })
        .isChecked(),
    ];
    const picked = await now();
    expect(picked[1]).toBe(other);
    list.auto = "bad";
    await lookAgain(page);
    await expect(says(page)).toHaveText(NO_LIST, { timeout: 10_000 });
    expect(await now()).toEqual(picked);
    list.auto = "shared";
    await again(page).click();
    await expect(says(page)).toHaveText("");
    expect(await now()).toEqual(picked);
  });

  test(`${name}: on a phone the popover and its button are on the screen, the chip's words whole from 340 px`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const at = await screens(page, browser, baseURL!);
    await wire(page, USABLE, "ok");
    await wire(page, DEFAULTS, "bad");
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(at[name]);
    await named(page, "불러오지 못함", "기본값을 불러오지 못함");
    await chip(page).click();
    await expect(again(page)).toBeVisible();
    // At 320 px the words may end in "…": the spoken name is whole anyway.
    for (const width of [320, 340, 360, 390]) {
      await page.setViewportSize({ width, height: 800 });
      const got = await pop(page).evaluate((el) => {
        const edges = (e: Element) => {
          const r = e.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth;
        };
        const name = document.querySelector("#runtime-chip .rt-name")!;
        return {
          pop: edges(el),
          button: edges(el.querySelector("[role=status] button")!),
          sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          cut: name.scrollWidth > name.clientWidth,
        };
      });
      expect({ width, ...got, cut: width >= 340 && got.cut }).toEqual({
        width,
        pop: true,
        button: true,
        sideways: 0,
        cut: false,
      });
    }
  });
}

test("newSchedule: an older list, both read again on coming back, the defaults failing first: 불러오는 중… until the list is over too", async ({
  page,
  browser,
  baseURL,
}) => {
  const at = await screens(page, browser, baseURL!);
  await page.clock.install();
  const [list, defaults] = [await wire(page, USABLE, "ok"), await wire(page, DEFAULTS, "null")];
  await page.goto(at.newSchedule);
  await named(page, "쓸 수 있는 런타임 없음");
  await expect(line(page)).toHaveText(PICK_ONE);
  await chip(page).click();
  await expect(says(page)).toHaveText("");
  await expect(codex(page)).toBeVisible();
  list.auto = defaults.auto = null;
  await lookAgain(page);
  await reading(page);
  await defaults.lose();
  await named(page, "불러오지 못함", "기본값을 불러오지 못함");
  await reading(page);
  await expect(codex(page)).toBeEnabled();
  await expect(line(page)).toHaveCount(0);
  await list.go("ok");
  await expect(says(page)).toHaveText(NO_DEFAULTS);
  await expect(line(page)).toHaveText(DEFAULTS_LINE);
});

test("newChat: nothing to start on after 다시 시도: what was typed stays, the popover open; an untouched screen changes", async ({
  page,
  browser,
  baseURL,
}) => {
  const at = await screens(page, browser, baseURL!);
  const defaults = await wire(page, DEFAULTS);
  await page.goto(at.newChat);
  await defaults.lose();
  await text(page).fill("쓰던 글");
  await chip(page).click();
  await again(page).click();
  await reading(page);
  await defaults.go("null");
  await named(page, "런타임 고르기");
  await expect(says(page)).toHaveText("");
  await expect(codex(page)).toBeEnabled();
  await expect(text(page)).toHaveValue("쓰던 글");
  await expect(page.getByTestId("no-start-note")).toBeVisible();

  await page.goto(at.newChat);
  await defaults.lose();
  await chip(page).click();
  await again(page).click();
  await defaults.go("null");
  await expect(page.getByTestId("no-runtime")).toBeVisible();
});

test("newChat: sent though the defaults were not read: it goes, with the default", async ({
  page,
  browser,
  baseURL,
}) => {
  const at = await screens(page, browser, baseURL!);
  await wire(page, DEFAULTS, "bad");
  await page.goto(at.newChat);
  await named(page, "불러오지 못함", "기본값을 불러오지 못함");
  await text(page).fill("보낼 글");
  await text(page).press("Enter");
  await page.waitForURL(/\/c\/[^/]+$/);
  await named(page, OPUS);
});

test("newSchedule: nothing to pick is said before the defaults' failure, with nothing to press", async ({
  page,
  browser,
  baseURL,
}) => {
  const at = await screens(page, browser, baseURL!);
  await wire(page, DEFAULTS, "bad");
  const list = await wire(page, USABLE);
  for (const none of ["empty", "limited"] as const) {
    list.auto = none;
    await page.goto(at.newSchedule);
    await named(page, "불러오지 못함", "기본값을 불러오지 못함");
    await expect(line(page)).toHaveText(ASK_ADMIN);
    await chip(page).click();
    await expect(says(page)).toHaveText("");
    await expect(again(page)).toHaveCount(0);
    if (none === "empty") await expect(pop(page)).toHaveText(ASK_ADMIN);
    else await expect(codex(page)).toBeDisabled();
  }
});

test("newSchedule: a save refused (409): said in both places while and after the defaults are read again, until a runtime is picked", async ({
  page,
  browser,
  baseURL,
}) => {
  const at = await screens(page, browser, baseURL!);
  const defaults = await wire(page, DEFAULTS);
  await page.route("**/api/schedules", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 409, json: { error: "no_usable_runtime" } })
      : route.fallback(),
  );
  await page.goto(at.newSchedule);
  await defaults.lose();
  await expect(line(page)).toHaveText(DEFAULTS_LINE);
  await page.getByLabel("이름").fill("x");
  await text(page).fill("y");
  await page.getByRole("button", { name: "예약 만들기" }).click();
  const refused = async () => {
    await expect(line(page)).toHaveText(PICK_ONE);
    await expect(page.getByRole("alert")).toHaveText(PICK_ONE);
  };
  await refused();
  await chip(page).click();
  await again(page).click();
  await reading(page);
  await refused();
  await defaults.go("ok");
  await named(page, OPUS);
  await refused();
  await pop(page).getByText("Codex", { exact: true }).click();
  await expect(chip(page)).toContainText("Codex · ");
  await expect(line(page)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});
