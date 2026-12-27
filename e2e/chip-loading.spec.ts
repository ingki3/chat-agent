import { expect, test, type Browser, type Page, type Route } from "@playwright/test";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";

/**
 * #326: while what the runtime chip shows is being read, it says so — not that there is no runtime — on the
 * new-conversation screen, in a conversation and on a new schedule; and the chip's popover on the schedule form opens
 * inside the form.
 */
const LOADING = "불러오는 중…";
const NONE = "쓸 수 있는 런타임 없음";
const FAILED = "불러오지 못함";
const OPUS = "Claude Code · Opus 5.5";
const DEFAULTS = "**/api/settings/defaults";
const PREVIEW = "**/api/settings/preview";

const chip = (page: Page) => page.locator("#runtime-chip");
const popover = (page: Page) => page.getByRole("dialog", { name: "런타임·모델 선택" });
/** What the chip shows, and what a screen reader reads: each on its own. */
async function says(page: Page, text: string) {
  const name = chip(page).locator(".rt-name");
  await expect(name).toHaveText(text, { timeout: 10_000 });
  await expect(name).toBeVisible();
  await expect(chip(page)).toHaveAccessibleName(`런타임·모델: ${text === FAILED ? "기본값을 " : ""}${text}`);
}
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}
const unavailable = (route: Route) => route.fulfill({ status: 503, json: { error: "unavailable" } });
/** The server's own answer, some of its fields changed. */
async function changed(route: Route, fields: Record<string, unknown>) {
  const res = await route.fetch();
  const headers: Record<string, string> = { ...res.headers() };
  delete headers["content-length"];
  const body = (await res.json()) as Record<string, unknown>;
  await route.fulfill({ status: res.status(), headers, json: { ...body, ...fields } });
}
/** The page looked at again after a while: what it has read is old by now, and read again. */
async function lookAgain(page: Page) {
  await page.clock.fastForward(6_000);
  await look(page);
}
const look = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
/** Two frames on: what the page was last answered is on the screen. */
const drawn = (page: Page) =>
  page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
async function member(page: Page, browser: Browser, baseURL: string, label: string) {
  await signIn(page, baseURL, await newMember(browser, baseURL, label));
}
/** The screens whose chip waits for a read, each with the read it waits for. */
async function screensOf(page: Page, baseURL: string) {
  const { id } = await newConversation(page.request, baseURL, "칩");
  return {
    newChat: { url: "/", read: DEFAULTS },
    chat: { url: `/c/${id}`, read: `**/api/conversations/${id}` },
    newSchedule: { url: "/schedules/new", read: DEFAULTS },
  };
}
async function editedSchedule(page: Page, baseURL: string) {
  const made = await page.request.post("/api/schedules", {
    data: { name: "고칠 예약", prompt: "y", timing: { type: "daily", time: "08:00" } },
    headers: csrf(baseURL),
  });
  return `/schedules/${((await made.json()) as { id: string }).id}?edit=1`;
}

for (const name of ["newChat", "chat", "newSchedule"] as const) {
  test(`${name}: the chip says 불러오는 중… while its first read — and that read made again by itself — is on its way (#326)`, async ({
    page,
    browser,
    baseURL,
  }) => {
    await member(page, browser, baseURL!, "chipread");
    const { url, read } = (await screensOf(page, baseURL!))[name];
    const held = gate();
    await page.route(read, async (route) => {
      await held.p;
      await route.continue();
    });
    await page.goto(url);
    await says(page, LOADING);
    held.open();
    await says(page, OPUS);
    await page.unroute(read);

    // The first read fails; the one made again by itself is held.
    const [first, second] = [gate(), gate()];
    let asked = 0;
    await page.route(read, async (route) => {
      if (++asked === 1) {
        await first.p;
        return unavailable(route);
      }
      await second.p;
      return route.continue();
    });
    await page.goto(url);
    await says(page, LOADING);
    const failed = page.waitForResponse((r) => r.status() === 503);
    first.open();
    await (await failed).finished();
    await says(page, LOADING);
    await expect.poll(() => asked).toBe(2);
    await says(page, LOADING);
    second.open();
    await says(page, OPUS);
  });
}

test("nothing to show once read, or the defaults not read: the chip says which; a conversation not read: it waits, and says it is not read until it is (#326, #499, #515)", async ({
  page,
  browser,
  baseURL,
}) => {
  await member(page, browser, baseURL!, "chipnone");
  const { newChat, chat, newSchedule } = await screensOf(page, baseURL!);
  await page.route(DEFAULTS, unavailable);
  for (const { url } of [newChat, newSchedule]) {
    await page.goto(url);
    await says(page, FAILED);
  }
  await page.unroute(DEFAULTS);
  await page.route(DEFAULTS, (route) => changed(route, { start: null }));
  await page.goto(newSchedule.url);
  await says(page, NONE);
  await page.goto(newChat.url);
  await expect(page.getByTestId("no-runtime")).toBeVisible();
  await page.unroute(DEFAULTS);
  await page.route(chat.read, (route) => changed(route, { settings: null }));
  await page.goto(chat.url);
  await says(page, NONE);
  await page.unroute(chat.read);
  await page.route(chat.read, unavailable);
  await page.goto(chat.url);
  await expect(page.getByTestId("read-failed")).toContainText("대화를 열 수 없어요", { timeout: 10_000 });
  await says(page, LOADING);
  await page.unroute(chat.read);
  await look(page);
  await expect(page.getByTestId("read-failed")).toHaveCount(0);
  await says(page, OPUS);
});

test("what was read stays on the chip while it is read again and when that fails; a conversation then says so beside it, until read again (#326, #499)", async ({
  page,
  browser,
  baseURL,
}) => {
  await member(page, browser, baseURL!, "chipagain");
  const { newChat, chat, newSchedule } = await screensOf(page, baseURL!);
  await page.clock.install();
  for (const { url, read } of [newChat, newSchedule, chat]) {
    await page.goto(url);
    await says(page, OPUS);
    const held = gate();
    await page.route(read, async (route) => {
      await held.p;
      await unavailable(route);
    });
    let failures = 0;
    const givenUp = page.waitForResponse((r) => r.status() === 503 && ++failures === 2);
    const asked = page.waitForRequest(read);
    await lookAgain(page);
    await asked;
    await says(page, OPUS);
    held.open();
    // Read again once by itself, then given up: looked at once the page has taken the second failure and drawn again —
    // the name is the same before and after.
    await (await givenUp).finished();
    await drawn(page);
    if (url === chat.url) {
      await expect(page.getByTestId("read-failed")).toHaveText("최신 내용을 읽지 못했어요.");
      await says(page, OPUS);
      await page.unroute(read);
      await look(page);
      await expect(page.getByTestId("read-failed")).toHaveCount(0);
    }
    await says(page, OPUS);
    await page.unroute(read);
  }
});

for (const name of ["newChat", "newSchedule"] as const) {
  test(`${name}: a runtime picked first and refused — the chip says what the defaults are: 불러오는 중…, then none (#326)`, async ({
    page,
    browser,
    baseURL,
  }) => {
    await member(page, browser, baseURL!, "chiprefused");
    const { url } = (await screensOf(page, baseURL!))[name];
    const [defaults, preview] = [gate(), gate()];
    await page.route(DEFAULTS, async (route) => {
      await defaults.p;
      await changed(route, { start: null });
    });
    await page.route(PREVIEW, async (route) => {
      await preview.p;
      await route.fulfill({ status: 403, json: { error: "runtime_not_allowed" } });
    });
    await page.goto(url);
    await chip(page).click();
    await popover(page).getByText("Codex", { exact: true }).click();
    await says(page, "Codex");
    preview.open();
    await expect(popover(page).getByRole("alert")).toHaveText("허용되지 않은 런타임이에요.");
    await says(page, LOADING);
    defaults.open();
    await says(page, NONE);
    await expect(page.getByTestId("no-runtime")).toHaveCount(0);
  });
}

test("the schedule form's chip opens its popover inside the form, on narrow and wide screens (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  await member(page, browser, baseURL!, "chipform");
  const edit = await editedSchedule(page, baseURL!);
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const url of ["/schedules/new", edit]) {
      await page.goto(url);
      await says(page, OPUS);
      await chip(page).click();
      await expect(popover(page).getByRole("radio", { name: /Codex/ })).toBeVisible();
      const at = await popover(page).evaluate((pop) => {
        const form = pop.closest(".sched-form")!;
        const [p, f] = [pop.getBoundingClientRect(), form.getBoundingClientRect()];
        let sideways = 0;
        for (let e: Element | null = form; e; e = e.parentElement)
          sideways = Math.max(sideways, e.scrollWidth - e.clientWidth);
        return { left: p.left - f.left, right: f.right - p.right, sideways };
      });
      const where = `${url} at ${width}px`;
      expect(at.left, `${where}: left edge`).toBeGreaterThanOrEqual(0);
      expect(at.right, `${where}: right edge`).toBeGreaterThanOrEqual(0);
      expect(at.sideways, `${where}: scrolls sideways`).toBe(0);
    }
  }
});

test("beside a composer the popover is wholly on a phone's screen, at the end of the buttons' row — on a wider one at the chip's right edge — and 불러오는 중… cuts no more of it off than the longer words did (#326)", async ({
  page,
  browser,
  baseURL,
}) => {
  await member(page, browser, baseURL!, "chipcut");
  const { newChat, chat } = await screensOf(page, baseURL!);
  for (const { url, read } of [newChat, chat]) {
    await page.route(read, () => {});
    for (const width of [320, 360, 390, 600, 700, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(url);
      await says(page, LOADING);
      await chip(page).click();
      await expect(popover(page).getByRole("radio", { name: /Codex/ })).toBeVisible();
      // The same screen with the words it had before, for its own measure: fonts differ from machine to machine.
      const at = await popover(page).evaluate((pop, before) => {
        const button = document.getElementById("runtime-chip")!;
        const name = button.querySelector(".rt-name")!;
        // Up to 600 px it hangs on the buttons' row (#477), on a wider screen on the chip.
        const holder = innerWidth <= 600 ? button.closest(".bar")! : button;
        const measure = () => {
          const p = pop.getBoundingClientRect();
          return {
            cut: Math.max(0, -p.left),
            beyond: Math.max(0, p.right - innerWidth),
            off: Math.abs(p.right - holder.getBoundingClientRect().right),
          };
        };
        const now = measure();
        const [text, className] = [name.firstChild!.nodeValue, name.className];
        name.firstChild!.nodeValue = before;
        name.className = "rt-name";
        const then = measure();
        name.firstChild!.nodeValue = text;
        name.className = className;
        return { now, then };
      }, NONE);
      const where = `${url} at ${width}px`;
      expect(at.now.cut, `${where}: cut off on the left`).toBeLessThanOrEqual(at.then.cut + 0.5);
      expect(at.now.off, `${where}: right edges apart`).toBeLessThanOrEqual(0.5);
      if (width <= 600) expect([at.now.cut, at.now.beyond], `${where}: off the screen`).toEqual([0, 0]);
    }
    await page.unroute(read);
  }
});
