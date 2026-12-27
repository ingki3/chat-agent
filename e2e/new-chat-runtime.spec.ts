import { expect, test, type Browser, type Page, type Route } from "@playwright/test";
import { ADMIN, csrf, newMember, signIn, useAccount } from "./helpers.js";

/**
 * A new chat and the runtime it goes with (#480): what was put into it stays when there is nothing to start on by
 * default, nothing is sent until a runtime is picked (or the default is back), and what the chip says is what answers —
 * also when a file made the conversation before. The server is the real one; `start: null` and refusals are made up here
 * where a test says so. Fresh accounts per test.
 */
test.use({ serviceWorkers: "block" });

const DEFAULTS = "**/api/settings/defaults";
const PREVIEW = "**/api/settings/preview";
const SETTINGS = /\/api\/conversations\/[^/]+\/settings$/;
const CREATE = /\/api\/conversations$/;
const WHY = "기본 런타임을 지금 쓸 수 없어요";
const CHANGED = "기다리는 동안 런타임이 바뀌어 보내지 않았어요. 다시 보내 주세요.";
const REFUSED = "허용되지 않은 런타임이에요.";
const FILE = { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a") };

const box = (p: Page) => p.getByLabel("메시지 입력");
const chip = (p: Page) => p.locator("#runtime-chip");
const pop = (p: Page) => p.getByRole("dialog", { name: "런타임·모델 선택" });
const note = (p: Page) => p.getByTestId("no-start-note");
const send = (p: Page) => p.getByRole("button", { name: "보내기", exact: true });
const research = (p: Page) => p.getByTestId("research-start");
const alert = (p: Page, text: string) =>
  p.getByTestId("composer").getByRole("alert").filter({ hasText: text });
const saidTimes = (p: Page, n: number) => expect(p.getByText(WHY)).toHaveCount(n);
const uploaded = (p: Page) =>
  expect(p.locator('[data-testid="attachment"][data-status="done"]')).toHaveCount(1);
const attach = async (p: Page) => {
  await p.getByTestId("file-input").setInputFiles([FILE]);
  await uploaded(p);
};
const inChat = (p: Page) => p.waitForURL(/\/c\/[^/]+$/);

const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};
/** The server's own answer with some fields changed. */
async function changed(route: Route, fields: Record<string, unknown>) {
  const res = await route.fetch();
  const headers: Record<string, string> = { ...res.headers() };
  delete headers["content-length"];
  await route.fulfill({
    status: res.status(),
    headers,
    json: { ...((await res.json()) as object), ...fields },
  });
}
const nullStart = (r: Route) => (r.request().method() === "GET" ? changed(r, { start: null }) : r.fallback());
const refuse = (code: string) => (r: Route) => r.fulfill({ status: 403, json: { error: code } });

/** Back on the window more than 5 s after the last read: the defaults are read again. */
async function lookAgain(page: Page) {
  await expect(chip(page)).not.toContainText("불러오는 중…");
  await page.clock.fastForward(6_000);
  const read = page.waitForResponse((r) => r.url().endsWith("/api/settings/defaults"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
  await (await read).finished();
}
const nothingToStart = async (page: Page) => {
  await page.route(DEFAULTS, nullStart);
  await lookAgain(page);
};
/** Every write of a conversation, as it is asked. */
function writes(page: Page) {
  const out: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname.replace(/[0-9a-f-]{36}/g, ":id");
    if (r.method() !== "GET" && /^\/api\/(conversations|meetings)/.test(path))
      out.push(`${r.method()} ${path}`);
  });
  return out;
}
const PUT = "PUT /api/conversations/:id/settings";
const MADE = "POST /api/conversations";
const messagesOf = (log: string[]) => log.filter((l) => /\/(messages|research)$/.test(l));

async function answeredBy(page: Page, runtime: string) {
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  await expect
    .poll(async () => {
      const r = await page.request.get(`/api/conversations/${id}/messages`);
      const { items } = (await r.json()) as { items: { role: string; runtime: string | null }[] };
      return items.findLast((m) => m.role === "assistant")?.runtime;
    })
    .toBe(runtime);
}
const setDefault = async (page: Page, baseURL: string, runtime: string) => {
  const r = await page.request.put("/api/settings/defaults", {
    data: { defaults: { runtime, models: {} } },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(200);
};
/** The admin's own switch for this account. */
async function policy(browser: Browser, baseURL: string, items: object[]) {
  const ctx = await browser.newContext({ baseURL });
  const admin = await ctx.newPage();
  await useAccount(admin, ADMIN);
  const r = await admin.request.put(`/api/admin/users/${me.id}/runtime-policies`, {
    data: {
      items: items.map((i) => ({
        models: "all",
        efforts: "all",
        allowPersonal: true,
        allowShared: true,
        ...i,
      })),
    },
    headers: csrf(baseURL),
  });
  expect(r.status()).toBe(200);
  await ctx.close();
}
const allow = (browser: Browser, baseURL: string, allowed: boolean) =>
  policy(
    browser,
    baseURL,
    ["claude-code", "codex"].map((runtime) => ({ runtime, allowed })),
  );
const pick = async (page: Page, name: string) => {
  await chip(page).click();
  await pop(page).getByText(name, { exact: true }).click();
};
const picked = async (page: Page, name: string) => {
  await pick(page, name);
  await expect(chip(page)).toContainText(name);
  await page.keyboard.press("Escape");
};
/** Nothing can be sent, and the screen says why, once. */
async function blocked(page: Page, text: string, says = "런타임 고르기") {
  await expect(note(page)).toBeVisible();
  await saidTimes(page, 1);
  await expect(chip(page)).toHaveAccessibleName(`런타임·모델: ${says}`);
  await expect(send(page)).toBeDisabled();
  await expect(send(page)).toHaveAttribute("title", new RegExp(`^${WHY}`));
  await expect(research(page)).toBeDisabled();
  await box(page).press("Enter");
  await page.waitForTimeout(300);
  await expect(box(page)).toHaveValue(text);
}

let me: Awaited<ReturnType<typeof newMember>>;
test.beforeEach(async ({ page, browser, baseURL }) => {
  me = await newMember(browser, baseURL!, "newchat");
  await signIn(page, baseURL!, me);
  await page.clock.install();
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test.describe("nothing to start on by default: what was put in stays, nothing goes until a runtime is picked", () => {
  test("typed, then nothing: kept, also once erased; picked, it goes with the pick — an untouched screen changes as before", async ({
    page,
  }) => {
    await page.goto("/");
    const log = writes(page);
    await box(page).fill("글");
    await nothingToStart(page);
    await blocked(page, "글");
    expect(log).toEqual([]);
    await box(page).fill("");
    await expect(box(page)).toBeVisible();
    await box(page).fill("다시 쓴 글");
    await picked(page, "Codex");
    await saidTimes(page, 0);
    await box(page).press("Enter");
    await inChat(page);
    await answeredBy(page, "codex");
    await page.goto("/");
    await expect(page.getByTestId("no-runtime")).toBeVisible();
  });

  test("the admin takes every runtime away: nothing is made; given back, it goes", async ({
    page,
    browser,
    baseURL,
  }) => {
    await page.goto("/");
    const log = writes(page);
    await box(page).fill("보낼 글");
    await allow(browser, baseURL!, false);
    await lookAgain(page);
    await blocked(page, "보낼 글");
    expect(log).toEqual([]);
    await chip(page).click();
    await expect(pop(page)).toContainText("관리자에게 문의하세요");
    await page.keyboard.press("Escape");
    await allow(browser, baseURL!, true);
    await lookAgain(page);
    await saidTimes(page, 0);
    await send(page).click();
    await inChat(page);
    await answeredBy(page, "claude-code");
  });

  test("read again and failed: still blocked", async ({ page }) => {
    await page.goto("/");
    const log = writes(page);
    await box(page).fill("글");
    await nothingToStart(page);
    await blocked(page, "글");
    await page.unroute(DEFAULTS);
    await page.route(DEFAULTS, (r) => r.fulfill({ status: 503, json: { error: "unavailable" } }));
    await lookAgain(page);
    await page.clock.fastForward(3_000);
    // The chip says it of the last read (#515); why nothing goes stays.
    await blocked(page, "글", "기본값을 불러오지 못함");
    expect(log).toEqual([]);
  });

  test("a file only, put in before the first answer: kept, and it goes with the pick", async ({ page }) => {
    const go = gate();
    await page.route(DEFAULTS, async (r) => (await go.p, nullStart(r)));
    await page.goto("/");
    await attach(page);
    go.open();
    await expect(note(page)).toBeVisible();
    await uploaded(page);
    await picked(page, "Codex");
    await box(page).fill("파일과 글");
    await send(page).click();
    await inChat(page);
    await answeredBy(page, "codex");
  });

  test("a file on its way, then failed, then taken out: the composer stays", async ({ page }) => {
    const go = gate();
    await page.route(/\/api\/conversations\/[^/]+\/files$/, async (r) => {
      if (r.request().method() !== "POST") return r.fallback();
      await go.p;
      await r.fulfill({ status: 500, json: { error: "internal" } });
    });
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    await page.getByTestId("file-input").setInputFiles([FILE]);
    await nothingToStart(page);
    await expect(note(page)).toBeVisible();
    await expect(page.locator('[data-testid="attachment"][data-status="uploading"]')).toHaveCount(1);
    go.open();
    await expect(page.locator('[data-testid="attachment"][data-status="failed"]')).toHaveCount(1);
    await page.getByTestId("attachment").getByRole("button").first().click();
    await expect(page.getByTestId("attachment")).toHaveCount(0);
    await expect(box(page)).toBeVisible();
    await saidTimes(page, 1);
  });

  test("a pick refused: told once by the first send, then blocked", async ({ page }) => {
    await page.goto("/");
    const log = writes(page);
    await box(page).fill("글");
    await page.route(PREVIEW, refuse("runtime_not_allowed"));
    await nothingToStart(page);
    await pick(page, "Codex");
    await expect(pop(page).getByRole("alert")).toHaveText(REFUSED);
    await page.keyboard.press("Escape");
    await saidTimes(page, 0);
    await send(page).click();
    await expect(alert(page, REFUSED)).toBeVisible();
    await blocked(page, "글");
    expect(log).toEqual([]);
  });

  test("a pick refused, then a file: the file goes up; the first send still tells it, then blocked", async ({
    page,
  }) => {
    await page.goto("/");
    const log = writes(page);
    await box(page).fill("글");
    await page.route(PREVIEW, refuse("runtime_not_allowed"));
    await nothingToStart(page);
    await pick(page, "Codex");
    await expect(pop(page).getByRole("alert")).toHaveText(REFUSED);
    await page.keyboard.press("Escape");
    await attach(page);
    await send(page).click();
    await expect(alert(page, REFUSED)).toBeVisible();
    await uploaded(page);
    await blocked(page, "글");
    expect([messagesOf(log), log.filter((l) => l === PUT)]).toEqual([[], []]);
  });

  test("sent before the defaults came, the server having nothing: stopped each time, one conversation; then blocked, then free", async ({
    page,
    browser,
    baseURL,
  }) => {
    await allow(browser, baseURL!, false);
    const go = gate();
    await page.route(DEFAULTS, async (r) => (await go.p, r.continue()));
    await page.goto("/");
    const log = writes(page);
    for (const text of ["일찍 쓴 글", "또 쓴 글"]) {
      await box(page).fill(text);
      await expect(send(page)).toBeEnabled();
      await box(page).press("Enter");
      await expect(alert(page, WHY)).toBeVisible();
      await expect(box(page)).toHaveValue(text);
      await expect(note(page)).toHaveCount(0);
    }
    go.open();
    await blocked(page, "또 쓴 글");
    expect(log).toEqual([MADE]);
    await allow(browser, baseURL!, true);
    await lookAgain(page);
    await saidTimes(page, 0);
    await send(page).click();
    await inChat(page);
    await answeredBy(page, "claude-code");
  });

  test("nothing to start on comes while the conversation is being made: nothing is sent, said once", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    const log = writes(page);
    const go = gate();
    await page.route(CREATE, async (r) => {
      if (r.request().method() === "POST") await go.p;
      await r.continue();
    });
    await box(page).fill("보내는 중인 글");
    const making = page.waitForRequest((r) => r.method() === "POST" && CREATE.test(r.url()));
    await box(page).press("Enter");
    await making;
    await nothingToStart(page);
    await expect(note(page)).toBeVisible();
    go.open();
    await expect(box(page)).toHaveValue("보내는 중인 글");
    await blocked(page, "보내는 중인 글");
    expect(log).toEqual([MADE]);
  });

  test("a meeting: neither the microphone nor a share is asked for, nothing is made", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { asked: number };
      w.asked = 0;
      const no = async () => {
        w.asked++;
        throw new DOMException("no", "NotAllowedError");
      };
      navigator.mediaDevices.getUserMedia = no;
      navigator.mediaDevices.getDisplayMedia = no;
    });
    await page.route("**/api/meetings", (r) =>
      r.request().method() === "GET" ? changed(r, { enabled: true, open: null }) : r.fallback(),
    );
    await page.goto("/");
    const start = page.getByRole("button", { name: "🎙️ 회의록 모드로 시작" });
    await expect(start).toBeVisible();
    const log = writes(page);
    await box(page).fill("글");
    await nothingToStart(page);
    await expect(note(page)).toBeVisible();
    await start.click();
    await blocked(page, "글");
    expect(await page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(0);
    expect(log).toEqual([]);
    await page.unroute(DEFAULTS);
    await lookAgain(page);
    await saidTimes(page, 0);
  });

  /** Claude's personal connection at its limit until `until`, with or without a shared one that is free. */
  async function limited(page: Page, until: number, shared: boolean) {
    const conn = (scope: string, limits: object[]) => ({
      id: `c-${scope}`,
      runtime: "claude-code",
      scope,
      ownerId: scope === "personal" ? me.id : null,
      authType: "api_key",
      label: scope,
      hint: null,
      accountEmail: null,
      status: "passed",
      lastTestAt: 1,
      lastTestCode: "ok",
      registeredByAdmin: false,
      createdAt: 1,
      limits,
    });
    const connections = [
      conn("personal", [{ scope: "all", until }]),
      ...(shared ? [conn("shared", [])] : []),
    ];
    await page.route("**/api/runtimes/usable", async (r) => {
      const { items } = (await (await r.fetch()).json()) as { items: { runtime: string }[] };
      const claude = items.filter((o) => o.runtime === "claude-code");
      await r.fulfill({ json: { items: claude.map((o) => ({ ...o, needsConnection: true, connections })) } });
    });
  }

  test("only the shared connection free: the pick asks for it", async ({ page }) => {
    await limited(page, Date.now() + 600_000, true);
    await page.goto("/");
    await box(page).fill("글");
    await nothingToStart(page);
    await expect(note(page)).toBeVisible();
    const asked = page.waitForRequest(PREVIEW);
    await chip(page).click();
    await pop(page).getByRole("radio").first().click();
    expect((await asked).postDataJSON()).toEqual({
      base: null,
      change: { runtime: "claude-code", useShared: true },
    });
  });

  test("a limit that ends while on view: the chip opened again, it can be picked", async ({ page }) => {
    await limited(page, Date.now() + 600_000, false);
    await page.goto("/");
    await box(page).fill("글");
    await nothingToStart(page);
    await expect(note(page)).toBeVisible();
    await chip(page).click();
    await expect(pop(page).getByTestId("chip-limited")).toBeVisible();
    await expect(pop(page).getByRole("radio").first()).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.clock.fastForward(601_000);
    await chip(page).click();
    await expect(pop(page).getByRole("radio").first()).toBeEnabled();
  });

  test("narrow screens: from 340 px nothing scrolls sideways and the line is whole; from 360 px the chip's name too", async ({
    page,
  }) => {
    await page.goto("/");
    await box(page).fill("글");
    await nothingToStart(page);
    await expect(note(page)).toBeVisible();
    // Below 360 px any chip's name may end in "…" (#477: it gives way to the buttons beside it), as the font has it.
    for (const [width, looked] of [
      [340, "html, [data-testid=no-start-note]"],
      [360, "html, [data-testid=no-start-note], #runtime-chip .rt-name"],
      [390, "html, [data-testid=no-start-note], #runtime-chip .rt-name"],
    ] as const) {
      await page.setViewportSize({ width, height: 800 });
      const over = await page
        .locator(looked)
        .evaluateAll((all) => all.map((e) => e.scrollWidth - e.clientWidth));
      expect(over).toEqual(looked.split(",").map(() => 0));
    }
  });
});

test.describe("what the chip says is what answers", () => {
  test("a file made the conversation on one runtime, the default is another now: the message goes with that one", async ({
    page,
    baseURL,
  }) => {
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    const log = writes(page);
    await attach(page);
    await setDefault(page, baseURL!, "codex");
    await lookAgain(page);
    await expect(chip(page)).toContainText("Codex");
    await box(page).fill("파일과 글");
    await send(page).click();
    await inChat(page);
    await answeredBy(page, "codex");
    expect(log.filter((l) => l === PUT)).toHaveLength(1);
  });

  test("…through nothing to start on, and 깊이 조사: the question goes with that one", async ({
    page,
    baseURL,
  }) => {
    await setDefault(page, baseURL!, "codex");
    await page.goto("/");
    await expect(chip(page)).toContainText("Codex");
    await attach(page);
    await setDefault(page, baseURL!, "claude-code");
    await nothingToStart(page);
    await expect(note(page)).toBeVisible();
    await page.unroute(DEFAULTS);
    await lookAgain(page);
    await expect(chip(page)).toContainText("Claude Code");
    await box(page).fill("조사할 글");
    const put = page.waitForRequest((r) => r.method() === "PUT" && SETTINGS.test(r.url()));
    await research(page).click();
    expect((await put).postDataJSON()).toMatchObject({ runtime: "claude-code" });
    await inChat(page);
  });

  test("set once more even when nothing changed; a text alone is made with it, nothing more asked", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    const log = writes(page);
    await attach(page);
    await box(page).fill("그대로");
    await send(page).click();
    await inChat(page);
    expect(log.filter((l) => l === PUT)).toHaveLength(1);
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    log.length = 0;
    await box(page).fill("글만");
    await send(page).click();
    await inChat(page);
    expect(log.filter((l) => l === PUT)).toEqual([]);
  });

  test("setting it refused: not sent, the text and the file stay", async ({ page }) => {
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    const log = writes(page);
    await attach(page);
    await page.route(SETTINGS, refuse("connection_limited"));
    await box(page).fill("파일과 글");
    await send(page).click();
    await expect(page.getByTestId("composer").getByRole("alert")).toBeVisible();
    await expect(box(page)).toHaveValue("파일과 글");
    await uploaded(page);
    expect(messagesOf(log)).toEqual([]);
  });

  test("its answer lost, then the first runtime picked again: that one answers", async ({ page }) => {
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    const log = writes(page);
    await attach(page);
    await picked(page, "Codex");
    await page.route(SETTINGS, async (r) => {
      await r.fetch();
      await r.abort("connectionreset");
    });
    await box(page).fill("다시 보낼 글");
    await send(page).click();
    await expect(page.getByTestId("composer").getByRole("alert")).toBeVisible();
    await expect(box(page)).toHaveValue("다시 보낼 글");
    await uploaded(page);
    expect(messagesOf(log)).toEqual([]);
    await page.unroute(SETTINGS);
    await picked(page, "Claude Code");
    await send(page).click();
    await inChat(page);
    await answeredBy(page, "claude-code");
  });

  test("깊이 조사 refused twice, then another runtime: set every time, that one answers", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    const sent: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "PUT" && SETTINGS.test(r.url()))
        sent.push((r.postDataJSON() as { runtime: string }).runtime);
    });
    await attach(page);
    await page.route("**/research", (r) =>
      r.request().method() === "POST"
        ? r.fulfill({ status: 409, json: { error: "research_busy" } })
        : r.fallback(),
    );
    await box(page).fill("조사할 글");
    for (const n of [1, 2]) {
      const no = page.waitForResponse((r) => r.status() === 409);
      await research(page).click();
      await no;
      await expect(research(page)).toBeEnabled();
      expect(sent).toHaveLength(n);
      await expect(box(page)).toHaveValue("조사할 글");
    }
    await picked(page, "Codex");
    await send(page).click();
    await inChat(page);
    await answeredBy(page, "codex");
    expect(sent).toEqual(["claude-code", "claude-code", "codex"]);
  });

  test("a pick refused with a default there, then a file: the first send stops, the next goes with the chip", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    const log = writes(page);
    await page.route(PREVIEW, refuse("runtime_not_allowed"));
    await box(page).fill("글");
    await pick(page, "Codex");
    await expect(pop(page).getByRole("alert")).toBeVisible();
    await page.keyboard.press("Escape");
    await attach(page);
    await send(page).click();
    await expect(alert(page, REFUSED)).toBeVisible();
    await expect(box(page)).toHaveValue("글");
    expect(messagesOf(log)).toEqual([]);
    await send(page).click();
    await inChat(page);
    await answeredBy(page, "claude-code");
  });

  test("the chip changed while the message is on its way: it goes with what the chip said as it was sent", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    const go = gate();
    await page.route(CREATE, async (r) => {
      if (r.request().method() === "POST") await go.p;
      await r.continue();
    });
    await box(page).fill("먼저 보낸 글");
    const making = page.waitForRequest((r) => r.method() === "POST" && CREATE.test(r.url()));
    await box(page).press("Enter");
    await making;
    await picked(page, "Codex");
    go.open();
    await inChat(page);
    await answeredBy(page, "claude-code");
    await expect(chip(page)).toContainText("Claude Code");
  });

  test("the runtime taken away since the screen read it: nothing is sent, the page says why", async ({
    page,
    browser,
    baseURL,
  }) => {
    await page.goto("/");
    await expect(chip(page)).toContainText("Claude Code");
    const log = writes(page);
    await allow(browser, baseURL!, false);
    await box(page).fill("보낼 글");
    await send(page).click();
    await blocked(page, "보낼 글");
    await expect(page.getByText(CHANGED)).toHaveCount(0);
    expect(log).toEqual([MADE]);
  });

  /** Its conversation made on the server, the answer held: `fields` changed in it. */
  async function making(page: Page, start: () => Promise<void>, fields?: Record<string, unknown>) {
    const made = gate();
    const go = gate();
    await page.route(CREATE, async (r) => {
      if (r.request().method() !== "POST") return r.fallback();
      const res = await r.fetch();
      const c = (await res.json()) as object;
      made.open();
      await go.p;
      await r.fulfill({ status: res.status(), json: { ...c, ...fields } });
    });
    await start();
    await made.p;
    return go.open;
  }
  /** Stopped: its text back, one reason, nothing but the conversation written; then it goes with the chip. */
  async function stopped(page: Page, log: string[], runtime: string) {
    await expect(alert(page, CHANGED)).toBeVisible();
    await expect(page.getByText(CHANGED)).toHaveCount(1);
    await saidTimes(page, 0);
    await expect(box(page)).toHaveValue("첫 글");
    expect(log).toEqual([MADE]);
    await box(page).press("Enter");
    await inChat(page);
    await answeredBy(page, runtime);
    expect(log.filter((l) => l === PUT)).toHaveLength(1);
  }

  for (const how of ["Enter", "깊이 조사"] as const)
    test(`${how}, another default before its conversation is made, read here before its answer: not sent; the next one goes with that default`, async ({
      page,
      baseURL,
    }) => {
      await page.goto("/");
      await expect(chip(page)).toContainText("Claude Code");
      const log = writes(page);
      await box(page).fill("첫 글");
      await setDefault(page, baseURL!, "codex");
      const answer = await making(page, () =>
        how === "Enter" ? box(page).press("Enter") : research(page).click(),
      );
      await lookAgain(page);
      await expect(chip(page)).toContainText("Codex");
      answer();
      await stopped(page, log, "codex");
    });

  for (const [since, runtime] of [
    ["the default read", "claude-code"],
    ["a pick approved", "codex"],
  ] as const)
    test(`nothing on the chip, made on none, ${since} before its answer: not sent, and says so`, async ({
      page,
    }) => {
      const read = gate();
      await page.route(DEFAULTS, async (r) => (await read.p, r.continue()));
      await page.goto("/");
      const log = writes(page);
      await box(page).fill("첫 글");
      const answer = await making(page, () => box(page).press("Enter"), { settings: null });
      if (runtime === "codex") await picked(page, "Codex");
      else {
        read.open();
        await expect(chip(page)).toContainText("Claude Code");
      }
      answer();
      await stopped(page, log, runtime);
      read.open();
    });

  test("started by a fallback, a file first: the notice is still said, once", async ({
    page,
    browser,
    baseURL,
  }) => {
    await policy(browser, baseURL!, [{ runtime: "claude-code", allowed: true, models: ["fake-large"] }]);
    await page.goto("/");
    await expect(chip(page)).toContainText("Fake Large");
    await attach(page);
    await box(page).fill("대체");
    await send(page).click();
    await inChat(page);
    await expect(page.getByTestId("fallback-notice")).toHaveText(
      "기본값을 쓸 수 없어 Claude Code · Fake Large로 시작했어요",
    );
  });
});
