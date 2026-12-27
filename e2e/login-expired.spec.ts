import { expect, test, type Page, type Route } from "@playwright/test";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";

/**
 * #499: the login in front of the app runs out while something typed in a conversation or a schedule is not sent or
 * saved. The page is not loaded again by itself: it says so, and the same account signed in again goes on where it was.
 * Every answer from in front is synthetic (`page.route`); the minutes pass on the page's clock.
 */
type Answer = (route: Route) => Promise<void>;
const json =
  (status: number, body: object): Answer =>
  (route) =>
    route.fulfill({ status, json: body });
const loginPage: Answer = (route) =>
  route.fulfill({ status: 401, contentType: "text/html", body: "<html>login</html>" });

const SAID = "로그인이 만료됐어요. 쓰던 글은 그대로 있어요. 새 창에서 로그인한 뒤 돌아오세요.";
const box = (page: Page) => page.getByLabel("메시지 입력");
const notice = (page: Page) => page.getByTestId("outer-login");
const lock = (page: Page) => page.getByTestId("auth-lock");
const queued = (page: Page) => page.getByTestId("queued-send");
const userMessages = (page: Page) => page.getByTestId("user-message");
const check = (page: Page) => notice(page).getByRole("button", { name: "다시 확인" });

/** What stands in front of the app: `over` (null: nothing, the app answers), and the sign-in reads, held on demand. */
async function front(page: Page) {
  const s = {
    over: null as Answer | null,
    /** Every sign-in read asked; while `hold`, each waits for its own `go`. */
    asked: [] as { go: () => void }[],
    hold: false,
    /** The app's own answer to a sign-in read, changed. */
    who: null as null | ((state: object) => object),
    loads: 0,
    writes: [] as { path: string; status: Promise<number | undefined> }[],
  };
  page.on("request", (r) => {
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) {
      s.loads++;
      s.over = null; // The page loaded again: the login in front is renewed on the way.
    } else if (r.method() !== "GET")
      s.writes.push({
        path: new URL(r.url()).pathname,
        status: r.response().then(
          (a) => a?.status(),
          () => undefined,
        ),
      });
  });
  await page.route("**/api/**", async (route) => {
    if (!route.request().url().endsWith("/api/auth/state")) return s.over ? s.over(route) : route.fallback();
    const over = s.over;
    let go = () => {};
    const held = s.hold ? new Promise<void>((r) => (go = r)) : null;
    s.asked.push({ go });
    await held;
    if (over && s.over) return over(route);
    if (!s.who) return route.fallback();
    const state = (await (await route.fetch()).json()) as object;
    return json(200, s.who(state))(route);
  });
  return s;
}
type Front = Awaited<ReturnType<typeof front>>;

/** Two frames on: what the page was last answered is on the screen. */
const drawn = (page: Page) =>
  page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
/** A minute on: what the page reads by itself is read again. */
const minute = async (page: Page) => {
  await page.clock.fastForward(61_000);
  await drawn(page);
};
/** Over, as the page finds out by itself. */
async function runsOut(page: Page, f: Front, answer = loginPage) {
  f.over = answer;
  // (Again, if its first reads were still on their way.)
  await expect(async () => {
    await minute(page);
    await expect(notice(page)).toBeVisible({ timeout: 300 });
  }).toPass({ timeout: 5_000 });
}
/** A minute on, with nothing held: the page is loaded again, once. */
async function loadedOnce(page: Page, f: Front) {
  await page.clock.fastForward(61_000);
  await expect.poll(() => f.loads).toBe(1);
}
/** The window left (another tab, minimized) or looked at again. */
const window_ = (page: Page, now: "hidden" | "visible") =>
  page.evaluate((now) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => now });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  }, now);
/** Another screen of the app, without a reload (on a phone too). */
const goInApp = (page: Page, path: string) =>
  page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);

/** From now on, how many times `text` was there with no lock over it: every change of the page and every frame. */
async function bare(page: Page, text: string) {
  await page.evaluate((text) => {
    const w = window as unknown as { bare: number };
    w.bare = 0;
    const look = () => {
      if (document.querySelector('[data-testid="auth-lock"]')) return;
      const typed = [...document.querySelectorAll("textarea")].some((x) => x.value.includes(text));
      if (typed || document.body.textContent!.includes(text)) w.bare++;
    };
    const frame = () => (look(), void requestAnimationFrame(frame));
    frame();
    new MutationObserver(look).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  }, text);
  return () => page.evaluate(() => (window as unknown as { bare: number }).bare);
}

/** A conversation of the member signed in, open on a clock of its own, and read. */
async function open(page: Page, baseURL: string, title: string) {
  const { id } = await newConversation(page.request, baseURL, title);
  await page.clock.install();
  const f = await front(page);
  await page.goto(`/c/${id}`);
  await expect(page.locator("#runtime-chip")).toContainText("Claude Code");
  f.loads = 0;
  return { id, f };
}
async function openSchedule(page: Page, baseURL: string) {
  const made = await page.request.post("/api/schedules", {
    data: { name: "예약", prompt: "y", timing: { type: "weekly", time: "08:00", weekdays: [1, 3] } },
    headers: csrf(baseURL),
  });
  const { id } = (await made.json()) as { id: string };
  await page.clock.install();
  const f = await front(page);
  await page.goto(`/schedules/${id}?edit=1`);
  await expect(page.getByLabel("이름")).toHaveValue("예약");
  f.loads = 0;
  return { id, f };
}

test.beforeEach(async ({ page, browser, baseURL }) => {
  await signIn(page, baseURL!, await newMember(browser, baseURL!, "loginover"));
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("typed: never loaded again, it says so, and only the sign-in read again ends it; over again, then cleared: loaded once (#499)", async ({
  page,
  baseURL,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 390, height: 740 });
  const { f } = await open(page, baseURL!, "만료");
  await box(page).fill("쓰던 글");
  await runsOut(page, f);
  for (let i = 0; i < 3; i++) await minute(page);
  expect(f.loads).toBe(0);
  await expect(notice(page).locator("span")).toHaveText(SAID);
  await expect(notice(page).getByRole("button", { name: "새로 고치기(쓰던 글은 사라져요)" })).toBeVisible();
  const way = notice(page).getByRole("link", { name: "새 창에서 로그인" });
  await expect(way).toHaveAttribute("href", "/");
  await expect(way).toHaveAttribute("target", "_blank");
  await expect(box(page)).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "보내기", exact: true })).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await expect(lock(page)).toHaveCount(0);

  // Signed in again: the other reads answered say nothing of who it is.
  f.over = null;
  await minute(page);
  await expect(page.getByTestId("read-failed")).toHaveCount(0);
  await expect(notice(page)).toBeVisible();
  f.hold = true;
  const before = f.asked.length;
  await check(page).click();
  await expect(lock(page)).toBeVisible();
  await expect(lock(page).getByRole("link", { name: "새 창에서 로그인" })).toBeVisible();
  await expect(lock(page).getByRole("button", { name: /^새로 고치기/ })).toBeVisible();
  expect(f.asked.length).toBe(before + 1);
  f.asked.at(-1)!.go();
  f.hold = false;
  await expect(lock(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("쓰던 글");

  await runsOut(page, f);
  await expect(box(page)).toHaveValue("쓰던 글");
  expect(f.loads).toBe(0);
  await box(page).fill("");
  await loadedOnce(page, f);
  await expect(page.locator("#runtime-chip")).toContainText("Claude Code");
  await expect(notice(page)).toHaveCount(0);
  expect(f.loads).toBe(1);
});

test("the button on the notice loads the page again (#499)", async ({ page }) => {
  await page.clock.install();
  const f = await front(page);
  await page.goto("/");
  await box(page).fill("새 대화에 쓰던 글");
  await runsOut(page, f);
  await expect(box(page)).toHaveValue("새 대화에 쓰던 글");
  f.loads = 0;
  await notice(page)
    .getByRole("button", { name: /^새로 고치기/ })
    .click();
  await expect.poll(() => f.loads).toBe(1);
  await expect(box(page)).toHaveValue("");
});

for (const what of ["text", "a file"] as const)
  test(`a new chat with nothing to start on once signed in again: ${what} put in stays, and still holds the page (#499, #480)`, async ({
    page,
  }) => {
    await page.clock.install();
    const f = await front(page);
    let nothing = false;
    await page.route("**/api/settings/defaults", async (route) => {
      if (!nothing || f.over || route.request().method() !== "GET") return route.fallback();
      const now = (await (await route.fetch()).json()) as object;
      return json(200, { ...now, start: null })(route);
    });
    const note = page.getByTestId("no-start-note");
    const chip = page.locator('[data-testid="attachment"][data-status="done"]');
    const there = async () => {
      if (what === "text") await expect(box(page)).toHaveValue("새 대화에 쓰던 글");
      else await expect(chip).toHaveCount(1);
      expect(f.loads).toBe(0);
    };
    /** Signed in again, and back on the window: the defaults are read again. */
    const back = async (blocked: boolean) => {
      nothing = blocked;
      f.over = null;
      await expect(async () => {
        await window_(page, "hidden");
        await page.clock.fastForward(6_000);
        await window_(page, "visible");
        await expect(note).toHaveCount(blocked ? 1 : 0, { timeout: 500 });
      }).toPass({ timeout: 5_000 });
      await expect(lock(page)).toHaveCount(0);
      await expect(notice(page)).toHaveCount(0);
      await there();
    };
    await page.goto("/");
    await expect(page.locator("#runtime-chip")).toContainText("Claude Code");
    if (what === "text") await box(page).fill("새 대화에 쓰던 글");
    else
      await page
        .getByTestId("file-input")
        .setInputFiles({ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
    if (what === "a file") await expect(chip).toHaveCount(1);
    f.loads = 0;
    await runsOut(page, f);
    await there();
    await back(true);
    await expect(page.getByRole("button", { name: "보내기", exact: true })).toBeDisabled();
    // Over again while nothing can be sent: held all the same.
    await runsOut(page, f);
    await there();
    await back(false);
    // Taken out: nothing is held any more.
    if (what === "text") await box(page).fill("");
    else await chip.getByRole("button", { name: /빼기$/ }).click();
    f.over = loginPage;
    // (A minute on, again if what it read on coming back was still on its way: that minute's reads are skipped then.)
    await expect(async () => {
      if (!f.loads) await page.clock.fastForward(61_000);
      await expect.poll(() => f.loads, { timeout: 300 }).toBe(1);
    }).toPass({ timeout: 5_000 });
  });

test("a file alone, on its way up or there, holds the page; taken out, it does not (#499)", async ({
  page,
  baseURL,
}) => {
  const { id, f } = await open(page, baseURL!, "파일");
  let up!: () => void;
  const held = new Promise<void>((r) => (up = r));
  await page.route(`**/api/conversations/${id}/files**`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await held;
    return route.continue();
  });
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
  const chip = page.getByRole("list", { name: "첨부 파일" }).getByRole("listitem");
  await expect(chip).toContainText("올리는 중");
  await runsOut(page, f);
  await expect(chip).toContainText("올리는 중");
  up();
  await expect(chip).not.toContainText("올리는 중");
  await minute(page);
  await expect(chip).toBeVisible();
  expect(f.loads).toBe(0);
  await chip.getByRole("button", { name: /빼기$/ }).click();
  await expect(chip).toHaveCount(0);
  await loadedOnce(page, f);
});

test("a file refused before it went up is nothing to lose: loaded again once; one that is there beside it holds the page (#499)", async ({
  page,
  baseURL,
}) => {
  const { f } = await open(page, baseURL!, "실패한 파일");
  const file = (name: string, text: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
  const chips = page.getByTestId("attachment");
  const put = async (...files: ReturnType<typeof file>[]) => {
    await page.locator('input[type="file"]').first().setInputFiles(files);
    await expect(chips).toHaveCount(files.length);
    await expect(chips.first()).toContainText("빈 파일이에요.");
  };
  await put(file("a.txt", ""));
  f.over = loginPage;
  await loadedOnce(page, f);
  await expect(page.locator("#runtime-chip")).toContainText("Claude Code");
  await expect(notice(page)).toHaveCount(0);
  await put(file("a.txt", ""), file("b.txt", "x"));
  await expect(chips.nth(1)).toHaveAttribute("data-status", "done");
  f.loads = 0;
  await runsOut(page, f);
  await minute(page);
  expect(f.loads).toBe(0);
  await chips.nth(1).getByRole("button", { name: /빼기$/ }).click();
  await expect(chips).toHaveCount(1);
  await loadedOnce(page, f);
});

test("speech alone holds the page; cancelled, it does not (#499)", async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () =>
      Promise.resolve(new AudioContext().createMediaStreamDestination().stream);
  });
  await page.route("**/api/dictation", json(200, { available: true }));
  const { f } = await open(page, baseURL!, "말");
  await page.getByRole("button", { name: "음성으로 입력", exact: true }).click();
  await expect(page.getByTestId("voice")).toContainText("듣는 중");
  await runsOut(page, f);
  expect(f.loads).toBe(0);
  await page.getByRole("button", { name: "취소", exact: true }).click();
  await loadedOnce(page, f);
});

test("typed during the first read, which finds it over: it stays, and the conversation is read once signed in again (#499)", async ({
  page,
  baseURL,
}) => {
  const { id } = await newConversation(page.request, baseURL!, "첫 읽기 만료");
  await page.clock.install();
  const f = await front(page);
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  let first = true;
  await page.route(`**/api/conversations/${id}`, async (route) => {
    if (first) await held;
    first = false;
    return route.fallback();
  });
  await page.goto(`/c/${id}`);
  await box(page).fill("첫 읽기 중에 쓴 글");
  f.loads = 0;
  f.over = loginPage;
  answer();
  await expect(notice(page)).toBeVisible();
  await expect(box(page)).toHaveValue("첫 읽기 중에 쓴 글");
  f.over = null;
  await check(page).click();
  await expect(notice(page)).toHaveCount(0);
  await minute(page);
  await expect(page.locator(".topbar .title")).toHaveText("첫 읽기 만료");
  await expect(box(page)).toHaveValue("첫 읽기 중에 쓴 글");
  expect(f.loads).toBe(0);
});

test("a schedule being edited: a changed tick alone holds the page and is there after; turned back, it does not (#499)", async ({
  page,
  baseURL,
}) => {
  const { f } = await openSchedule(page, baseURL!);
  const tell = page.getByLabel("실행이 끝나면 알림 받기");
  const monday = page.getByRole("checkbox", { name: "월요일" });
  await tell.uncheck();
  await runsOut(page, f);
  f.over = null;
  await check(page).click();
  await expect(notice(page)).toHaveCount(0);
  await expect(tell).not.toBeChecked();
  expect(f.loads).toBe(0);
  await tell.check();
  await monday.click({ force: true });
  await monday.click({ force: true });
  await expect(monday).toBeChecked();
  f.over = loginPage;
  await loadedOnce(page, f);
});

for (const [how, end] of [
  ["cancelled", "취소"],
  ["saved", "저장"],
] as const)
  test(`a schedule's edit ${how}: the page is held no more (#499)`, async ({ page, baseURL }) => {
    const { f } = await openSchedule(page, baseURL!);
    await page.getByLabel("이름").fill("고치던 이름");
    if (how === "cancelled") await runsOut(page, f);
    await page.locator("form").getByRole("button", { name: end, exact: true }).click();
    await expect(page.locator("form")).toHaveCount(0);
    expect(f.loads).toBe(0);
    f.over = loginPage;
    await loadedOnce(page, f);
  });

for (const [who, change] of [
  ["the same account", (s: object) => s],
  [
    "another account",
    (s: object) => ({ ...s, user: { ...(s as { user: object }).user, id: "someone-else" } }),
  ],
  ["nobody", (s: object) => ({ ...s, user: null })],
  ["another email in front", (s: object) => ({ ...s, user: null, accessEmail: "other@example.com" })],
] as const)
  test(`the window left while it is over: covered from then until it is known who it is — ${who} (#499)`, async ({
    page,
    baseURL,
  }) => {
    const { f } = await open(page, baseURL!, "떠남");
    const text = "떠날 때 가려질 글";
    await box(page).fill(text);
    await runsOut(page, f);
    await window_(page, "hidden");
    await expect(lock(page)).toBeVisible();
    const seen = await bare(page, text);
    // Back without signing in: asked, and covered all the same.
    await window_(page, "visible");
    await page.clock.fastForward(1_500);
    await drawn(page);
    await expect(lock(page)).toContainText(SAID);
    // Signed in, and back.
    await window_(page, "hidden");
    f.over = null;
    f.who = change;
    f.hold = true;
    f.writes.length = 0;
    const before = f.asked.length;
    await window_(page, "visible");
    await expect.poll(() => f.asked.length).toBe(before + 1);
    await minute(page);
    await expect(lock(page)).toHaveCount(1);
    expect(await seen()).toBe(0);
    expect([f.asked.length, f.writes]).toEqual([before + 1, []]);
    // (No Access here to sign in through by itself.)
    if (who === "another email in front") await page.route("**/api/access/**", () => {});
    f.asked.at(-1)!.go();
    f.hold = false;
    await expect(lock(page)).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    if (who === "the same account") return expect(box(page)).toHaveValue(text);
    await expect(page.locator("body")).not.toContainText(text);
    if (who === "another account") await expect(box(page)).toHaveValue("");
    else await expect(box(page)).toHaveCount(0);
    expect(await seen()).toBe(0);
  });

test("back while a sign-in read from before is on its way: a new one is asked, and only that one ends it (#499)", async ({
  page,
  baseURL,
}) => {
  const { f } = await open(page, baseURL!, "복귀");
  await box(page).fill("쓰던 글");
  f.hold = true;
  const n = f.asked.length;
  await window_(page, "visible");
  await expect.poll(() => f.asked.length).toBe(n + 1);
  await runsOut(page, f);
  f.over = null;
  await window_(page, "hidden");
  await window_(page, "visible");
  await expect.poll(() => f.asked.length).toBe(n + 2);
  f.asked[n]!.go();
  await minute(page);
  await expect(lock(page)).toBeVisible();
  // Left again before it is answered: that answer ends nothing either.
  await window_(page, "hidden");
  f.asked[n + 1]!.go();
  await minute(page);
  await expect(lock(page)).toBeVisible();
  await window_(page, "visible");
  await expect.poll(() => f.asked.length).toBe(n + 3);
  await expect(lock(page)).toBeVisible();
  f.asked[n + 2]!.go();
  await expect(lock(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("쓰던 글");
});

test("a sign-in read from before, answered while it is over: it stays said (#499)", async ({
  page,
  baseURL,
}) => {
  const { f } = await open(page, baseURL!, "늦은 답");
  await box(page).fill("쓰던 글");
  // (Nothing is over yet: a window left is not covered.)
  await window_(page, "hidden");
  await drawn(page);
  await expect(lock(page)).toHaveCount(0);
  f.hold = true;
  const n = f.asked.length;
  await window_(page, "visible");
  await expect.poll(() => f.asked.length).toBe(n + 1);
  await runsOut(page, f);
  f.over = null;
  f.asked[n]!.go();
  await expect(lock(page)).toHaveCount(0);
  await drawn(page);
  await expect(notice(page)).toBeVisible();
  await expect(box(page)).toHaveValue("쓰던 글");
});

test("no answers, and the look at the login takes 12 seconds: what is typed stays, then it is said (#499)", async ({
  page,
  baseURL,
}) => {
  const { f } = await open(page, baseURL!, "늦음");
  await box(page).fill("쓰던 글");
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  f.over = async (route) => {
    if (!route.request().url().endsWith("/api/health")) return route.abort("failed");
    await held;
    return loginPage(route);
  };
  await minute(page);
  await page.clock.fastForward(12_000);
  await drawn(page);
  await expect(box(page)).toHaveValue("쓰던 글");
  await expect(notice(page)).toHaveCount(0);
  answer();
  await expect(notice(page)).toBeVisible();
  await expect(box(page)).toHaveValue("쓰던 글");
  expect(f.loads).toBe(0);
});

test("sent while it is over: not known whether it arrived, it goes again as the same one; refused, it is back in the composer (#499)", async ({
  page,
  baseURL,
}) => {
  const { f } = await open(page, baseURL!, "전송");
  const thread = page.getByTestId("thread");
  f.over = loginPage;
  await box(page).fill("보내던 글");
  await box(page).press("Enter");
  await expect(notice(page)).toBeVisible();
  await expect(thread).toContainText("전송 여부를 확인하지 못했어요");
  // It alone holds the page.
  await expect(box(page)).toHaveValue("");
  await minute(page);
  expect(f.loads).toBe(0);
  f.over = null;
  await check(page).click();
  await expect(notice(page)).toHaveCount(0);
  await thread.getByRole("button", { name: "다시 보내기" }).click();
  await expect(thread).not.toContainText("전송 여부를 확인하지 못했어요");
  await expect(userMessages(page)).toHaveCount(1);
  await expect(thread.getByRole("button", { name: "↻ 다시 생성" })).toBeVisible();

  await box(page).fill("거절될 글");
  f.over = json(401, { error: "gate_required" });
  await box(page).press("Enter");
  await expect(notice(page)).toBeVisible();
  await expect(box(page)).toHaveValue("거절될 글");
  await expect(userMessages(page)).toHaveCount(1);
  // A new chat's: its conversation is not made, nothing was sent.
  await box(page).fill("");
  await goInApp(page, "/");
  await box(page).fill("새 대화의 글");
  f.over = loginPage;
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("새 대화의 글");
  expect(f.loads).toBe(0);
});

test("sent and stored just before it is over: nothing is lost, so the page is loaded again, once (#499)", async ({
  page,
  baseURL,
}) => {
  const { id, f } = await open(page, baseURL!, "저장됨");
  await page.route(`**/api/conversations/${id}/messages`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    f.over = loginPage;
    return route.fulfill({ response });
  });
  await box(page).fill("저장된 글");
  await box(page).press("Enter");
  await expect(async () => {
    await page.clock.fastForward(61_000);
    expect(f.loads).toBe(1);
  }).toPass({ timeout: 5_000 });
  await expect(userMessages(page)).toHaveCount(1);
  await expect(box(page)).toHaveValue("");
  expect(f.loads).toBe(1);
});

test("sent and stored, and the list not read since: nothing is lost either, so the page is loaded again, once (#499)", async ({
  page,
  baseURL,
}) => {
  const { id, f } = await open(page, baseURL!, "저장되고 목록 실패");
  let stored = false;
  let refused = 0;
  await page.route(`**/api/conversations/${id}/messages**`, async (route) => {
    if (route.request().method() === "POST") {
      const response = await route.fetch();
      stored = true;
      return route.fulfill({ response });
    }
    // (Until the page is loaded again.)
    if (!stored || f.loads) return route.fallback();
    refused++;
    return json(502, { error: "internal" })(route);
  });
  await box(page).fill("저장된 글");
  await box(page).press("Enter");
  await expect(userMessages(page)).toHaveCount(1);
  await expect(page.getByTestId("thread")).not.toContainText("보내는 중");
  // The list is asked for, and refused each time: the answer is all this page has of it.
  const failed = page.getByText("메시지를 불러오지 못했어요.");
  await expect(async () => {
    await minute(page);
    await expect(failed).toBeVisible({ timeout: 300 });
  }).toPass({ timeout: 5_000 });
  expect(refused).toBeGreaterThan(0);
  await expect(userMessages(page)).toHaveCount(1);
  expect(f.loads).toBe(0);
  f.over = loginPage;
  await expect(async () => {
    await page.clock.fastForward(61_000);
    expect(f.loads).toBe(1);
  }).toPass({ timeout: 5_000 });
  await expect(failed).toHaveCount(0);
  await expect(userMessages(page)).toHaveCount(1);
  expect(f.loads).toBe(1);
});

test("a message waiting for the first read: kept while it is over, sent once the account is known — cancelled, never (#499)", async ({
  page,
  baseURL,
}) => {
  const f = await front(page);
  for (const cancelled of [false, true]) {
    const { id } = await newConversation(page.request, baseURL!, "보류");
    await page.goto("/");
    await expect(box(page)).toBeVisible();
    f.loads = 0;
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    await page.route(`**/api/conversations/${id}`, async (route) => (await held, route.fallback()));
    await goInApp(page, `/c/${id}`);
    await box(page).fill("기다리던 글");
    await box(page).press("Enter");
    await expect(queued(page)).toContainText("기다리던 글");
    f.over = loginPage;
    answer();
    await expect(notice(page)).toBeVisible();
    if (cancelled) await queued(page).getByRole("button", { name: "취소" }).click();
    await window_(page, "hidden");
    f.over = null;
    f.hold = true;
    f.writes.length = 0;
    const before = f.asked.length;
    await window_(page, "visible");
    await expect.poll(() => f.asked.length).toBeGreaterThan(before);
    await page.waitForTimeout(500);
    expect(f.writes).toEqual([]);
    f.hold = false;
    for (const a of f.asked) a.go();
    await expect(lock(page)).toHaveCount(0);
    await expect(page.locator(".topbar .title")).toHaveText("보류");
    if (cancelled) await expect(box(page)).toHaveValue("기다리던 글");
    else await expect(userMessages(page)).toHaveCount(1);
    await page.waitForTimeout(300);
    expect(f.writes.filter((w) => w.path.endsWith("/messages"))).toHaveLength(cancelled ? 0 : 1);
    expect(f.loads).toBe(0);
  }
});

test("the app refuses the sign-in while it is over: one lock, and the same account goes on (#499)", async ({
  page,
  baseURL,
}) => {
  const { id, f } = await open(page, baseURL!, "겹침");
  await box(page).fill("쓰던 글");
  await runsOut(page, f);
  f.over = null;
  f.hold = true;
  let refuse = true;
  await page.route(`**/api/conversations/${id}`, (route) =>
    refuse ? json(403, { error: "access_email_mismatch" })(route) : route.fallback(),
  );
  const before = f.asked.length;
  await minute(page);
  await expect(lock(page)).toHaveCount(1);
  refuse = false;
  // The page's own read and the lock's (#308): each once.
  await expect.poll(() => f.asked.length).toBe(before + 2);
  const [one, other] = f.asked.slice(before);
  one!.go();
  await drawn(page);
  await expect(lock(page)).toHaveCount(1);
  f.hold = false;
  other!.go();
  await expect(lock(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("쓰던 글");
  expect(f.loads).toBe(0);
});

test("the session is another account's by then: whatever is saved from these screens is refused, for both (#499)", async ({
  page,
  browser,
  baseURL,
}) => {
  const own = await page.context().cookies();
  const them = await browser.newContext({ baseURL: baseURL! });
  const theirs = await them.newPage();
  await signIn(theirs, baseURL!, await newMember(browser, baseURL!, "loginother"));
  const { id, f } = await open(page, baseURL!, "다른 계정");
  const made = await page.request.post("/api/schedules", {
    data: { name: "예약", prompt: "y", timing: { type: "daily", time: "08:00" } },
    headers: csrf(baseURL!),
  });
  const s = ((await made.json()) as { id: string }).id;
  const mine = await browser.newContext({ baseURL: baseURL! });
  await mine.addCookies(own);
  const fill = (field: string) => async () => page.getByLabel(field).fill("앞 사람의 글");
  const press = (name: string) => () => page.getByRole("button", { name, exact: true }).click();
  for (const [path, type, save] of [
    [`/c/${id}`, fill("메시지 입력"), press("보내기")],
    ["/", fill("메시지 입력"), press("보내기")],
    ["/schedules/new", () => fill("이름")().then(fill("실행할 프롬프트")), press("예약 만들기")],
    [`/schedules/${s}?edit=1`, fill("이름"), press("저장")],
  ] as const) {
    await page.context().addCookies(own);
    await page.goto(path);
    await type();
    await runsOut(page, f);
    // Signed in again as someone else, and this page has not heard.
    await page.context().addCookies(await them.cookies());
    f.over = null;
    f.writes.length = 0;
    await save();
    await expect(page.locator("body")).not.toContainText("앞 사람의 글");
    await expect(notice(page)).toHaveCount(0);
    // (The form's look at the next runs saves nothing.)
    const saves = f.writes.filter((w) => !w.path.endsWith("/preview"));
    expect(await Promise.all(saves.map((w) => w.status)), path).toEqual([409]);
  }
  for (const [request, talks, plans] of [
    [mine.request, 1, ["예약"]],
    [them.request, 0, []],
  ] as const) {
    const list = (await (await request.get("/api/conversations")).json()) as { items: unknown[] };
    expect(list.items).toHaveLength(talks);
    const all = (await (await request.get("/api/schedules")).json()) as { schedules: { name: string }[] };
    expect(all.schedules.map((x) => x.name)).toEqual(plans);
  }
  const messages = (await (await mine.request.get(`/api/conversations/${id}/messages`)).json()) as {
    items: unknown[];
  };
  expect(messages.items).toEqual([]);
  await Promise.all([mine.close(), them.close()]);
});

/** 내 지침 → SOUL.md, saved once as `A`. */
async function openSoul(page: Page, baseURL: string) {
  const saved = await page.request.put("/api/instructions/soul", {
    data: { content: "A", baseVersion: 0 },
    headers: csrf(baseURL),
  });
  expect(saved.ok()).toBe(true);
  await page.clock.install();
  const f = await front(page);
  await page.goto("/settings/instructions");
  const panel = page.getByRole("tabpanel");
  const text = panel.getByLabel("SOUL.md 내용");
  await expect(text).toHaveValue("A");
  f.loads = 0;
  return {
    f,
    panel,
    text,
    press: (name: string) => panel.getByRole("button", { name, exact: true }).click(),
  };
}

test("a document of 내 지침 being changed: it stays, is gone on with and saved once signed in again; saved, it holds no more (#570)", async ({
  page,
  baseURL,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 390, height: 740 });
  const { f, panel, text, press } = await openSoul(page, baseURL!);
  await text.fill("고치던 지침");
  await runsOut(page, f);
  for (let i = 0; i < 3; i++) await minute(page);
  await expect(notice(page).locator("span")).toHaveText(SAID);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  // Not saved while it is over: it says so, and the text is there.
  await press("저장");
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(text).toHaveValue("고치던 지침");
  await expect(text).toBeEditable();
  f.over = null;
  await check(page).click();
  await expect(notice(page)).toHaveCount(0);
  await expect(lock(page)).toHaveCount(0);
  await text.press("End");
  await text.pressSequentially(" 이어서");
  await runsOut(page, f);
  await expect(text).toHaveValue("고치던 지침 이어서");
  expect(f.loads).toBe(0);
  f.over = null;
  await check(page).click();
  await expect(notice(page)).toHaveCount(0);
  await press("저장");
  await expect(panel.getByRole("status")).toContainText("저장했어요");
  f.over = loginPage;
  await loadedOnce(page, f);
  await expect(text).toHaveValue("고치던 지침 이어서");
});

test("saved B, restored A, B typed again: it stays; taken back to A, the page is loaded again once (#570)", async ({
  page,
  baseURL,
}) => {
  const { f, panel, text, press } = await openSoul(page, baseURL!);
  await text.fill("B");
  await press("저장");
  await expect(panel.getByRole("status")).toContainText("저장했어요");
  await panel.getByText("버전 (2)").click();
  await press("v1");
  await press("v1으로 되돌리기");
  await expect(panel.getByRole("status")).toContainText("되돌렸어요");
  await expect(text).toHaveValue("A");
  await expect(panel.getByText("버전 (3)")).toBeVisible();
  await text.fill("B");
  await runsOut(page, f);
  await minute(page);
  await expect(text).toHaveValue("B");
  expect(f.loads).toBe(0);
  await press("취소");
  await expect(text).toHaveValue("A");
  await loadedOnce(page, f);
});

/** A conversation with a message of it being changed to `고친 말`. */
async function openEdit(page: Page, baseURL: string) {
  const { id, f } = await open(page, baseURL, "수정");
  const thread = page.getByTestId("thread");
  await box(page).fill("보낸 말");
  await box(page).press("Enter");
  await expect(thread.getByRole("button", { name: "↻ 다시 생성" })).toBeVisible();
  await userMessages(page).getByRole("button", { name: "✎ 수정" }).click();
  const text = page.getByLabel("메시지 수정");
  await text.fill("고친 말");
  return { id, f, text };
}

test("a sent message being changed: it stays, is gone on with and sent once signed in again; cancelled, it holds no more (#570)", async ({
  page,
  baseURL,
}) => {
  const { f, text } = await openEdit(page, baseURL!);
  await runsOut(page, f);
  for (let i = 0; i < 3; i++) await minute(page);
  await expect(text).toHaveValue("고친 말");
  expect(f.loads).toBe(0);
  f.over = null;
  await check(page).click();
  await expect(notice(page)).toHaveCount(0);
  await text.press("End");
  await text.pressSequentially(" 이어서");
  await text.press("Enter");
  await expect(text).toHaveCount(0);
  await expect(userMessages(page)).toHaveText(/고친 말 이어서/);
  const again = userMessages(page).getByRole("button", { name: "✎ 수정" });
  await again.click();
  await text.fill("또 고친 말");
  await runsOut(page, f);
  await expect(text).toHaveValue("또 고친 말");
  expect(f.loads).toBe(0);
  await page.locator(".editbox").getByRole("button", { name: "취소" }).click();
  await loadedOnce(page, f);
});

for (const what of ["a document", "a sent message"] as const)
  test(`${what} being changed, the window left while it is over: covered and nothing saved until it is known who it is — another account: gone (#570)`, async ({
    page,
    baseURL,
  }) => {
    const { f, text } = await (what === "a document" ? openSoul : openEdit)(page, baseURL!);
    const typed = "떠날 때 가려질 글";
    await text.fill(typed);
    await runsOut(page, f);
    for (const who of ["the same account", "another account"]) {
      await window_(page, "hidden");
      await expect(lock(page)).toBeVisible();
      const seen = await bare(page, typed);
      f.over = null;
      if (who === "another account")
        f.who = (s) => ({ ...s, user: { ...(s as { user: object }).user, id: "someone-else" } });
      f.hold = true;
      f.writes.length = 0;
      const before = f.asked.length;
      await window_(page, "visible");
      await expect.poll(() => f.asked.length).toBe(before + 1);
      await minute(page);
      await expect(lock(page)).toHaveCount(1);
      expect([await seen(), f.writes]).toEqual([0, []]);
      f.hold = false;
      f.asked.at(-1)!.go();
      await expect(lock(page)).toHaveCount(0);
      if (who === "the same account") {
        await expect(text).toHaveValue(typed);
        await runsOut(page, f);
      } else {
        await drawn(page);
        expect(await seen()).toBe(0);
      }
    }
    expect(f.loads).toBe(0);
  });
