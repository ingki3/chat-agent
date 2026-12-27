import { expect, test, type Page, type Route } from "@playwright/test";
import { csrf, newConversation, newMember, signIn } from "./helpers.js";

/**
 * #499: a conversation or a schedule read again without success stays on screen with what is typed there, and says so.
 * Only the app's own "gone" (404) or "not yours" (403) closes it — then nothing of it shows before it is read again.
 * The failures are synthetic (`page.route`); the minutes pass on the page's clock.
 */
type Answer = (route: Route) => Promise<void>;
const json =
  (status: number, body: object): Answer =>
  (route) =>
    route.fulfill({ status, json: body });
const html =
  (status: number): Answer =>
  (route) =>
    route.fulfill({ status, contentType: "text/html", body: "<html>front</html>" });
/** Failures that say nothing of the conversation: the way, or something in front of the app. */
const FAILURES: [string, Answer][] = [
  ["a 502", html(502)],
  ["no answer", (route) => route.abort("connectionrefused")],
  ["a 404 page from in front", html(404)],
  ["a 403 JSON with none of the app's codes", json(403, { message: "blocked" })],
];
const REFUSALS = [
  [404, "not_found"],
  [403, "forbidden"],
] as const;

const box = (page: Page) => page.getByLabel("메시지 입력");
const failed = (page: Page) => page.getByTestId("read-failed");
const queued = (page: Page) => page.getByTestId("queued-send");
const tray = (page: Page) => page.getByTestId("send-tray");
const lock = (page: Page) => page.getByTestId("auth-lock");
const userMessages = (page: Page) => page.getByTestId("user-message");
const closedChat = (page: Page) => page.getByRole("heading", { name: "대화를 열 수 없어요" });

/** Two frames on: what the page was last answered is on the screen. */
const drawn = (page: Page) =>
  page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );

/** The conversation on screen has been read once: its runtime chip says so. */
const isRead = (page: Page) => expect(page.locator("#runtime-chip")).toContainText("Claude Code");

/** The page's own reads of `path` (a conversation or a schedule itself): answered with `answer` (null: as they are). */
async function reads(page: Page, path: string) {
  const s = { answer: null as Answer | null, late: null as Answer | null, held: Promise.resolve(), asked: 0 };
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    s.asked++;
    // `late`: the answer of the one read held next.
    const late = s.late;
    s.late = null;
    await s.held;
    const answer = late ?? s.answer;
    return answer ? answer(route) : route.fallback();
  });
  return s;
}
/** How many requests of `path` the page has the whole answer of. */
function finished(page: Page, path: string) {
  let n = 0;
  page.on("requestfinished", (r) => {
    if (r.url().endsWith(path)) n++;
  });
  return () => n;
}
type Reads = Awaited<ReturnType<typeof reads>>;
/** Holds the reads until the returned function is called. */
function hold(s: Reads) {
  let go!: () => void;
  s.held = new Promise<void>((r) => (go = r));
  return go;
}
/** Read again (a minute on; or looked at again after a while) — a failure once more by itself, a second later. */
async function readAgain(page: Page, s: Reads, o: { fails: boolean; look?: boolean }) {
  const before = s.asked;
  await page.clock.fastForward(o.look ? 6_000 : 61_000);
  if (o.look) await look(page);
  await expect.poll(() => s.asked).toBeGreaterThan(before);
  if (o.fails) {
    await drawn(page);
    await page.clock.fastForward(1_500);
    await expect.poll(() => s.asked).toBeGreaterThan(before + 1);
  }
  await drawn(page);
}
const look = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));

/** Another screen of the app, without a reload (on a phone too). */
const goInApp = (page: Page, path: string) =>
  page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);

/** From now on, how many times `text` was drawn with no lock over it — every change of the page is looked at. */
async function watch(page: Page, text: string) {
  await page.evaluate((text) => {
    const w = window as unknown as { drawnTimes: number };
    w.drawnTimes = 0;
    new MutationObserver(() => {
      const there =
        (document.querySelector("main")?.textContent ?? "").includes(text) ||
        [...document.querySelectorAll("textarea, input")].some((x) =>
          (x as HTMLInputElement).value.includes(text),
        );
      if (there && !document.querySelector('[data-testid="auth-lock"]')) w.drawnTimes++;
    }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  }, text);
  return () => page.evaluate(() => (window as unknown as { drawnTimes: number }).drawnTimes);
}

/**
 * How many times `text` was drawn with no lock over it — every change of the page and every frame — from the moment the
 * page has read the first answer of `status` on (undefined: none read yet).
 */
async function watchFrom(page: Page, status: number, text: string) {
  await page.evaluate(
    ([status, text]) => {
      const w = window as unknown as { bare?: number; fetch: typeof fetch };
      const look = () => {
        if (w.bare === undefined || document.querySelector('[data-testid="auth-lock"]')) return;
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
      const real = w.fetch.bind(window);
      w.fetch = async (...asked) => {
        const res = await real(...asked);
        if (res.status !== status) return res;
        const body = await res.text();
        const read = async () => ((w.bare ??= 0), body);
        return Object.assign(new Response(body, { status, headers: res.headers }), {
          text: read,
          json: async () => JSON.parse(await read()) as unknown,
        });
      };
    },
    [status, text] as const,
  );
  return () => page.evaluate(() => (window as unknown as { bare?: number }).bare);
}

function count(page: Page, conversationId: string) {
  const n = { sends: 0, loads: 0 };
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/api/conversations/${conversationId}/messages`)) n.sends++;
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) n.loads++;
  });
  return n;
}

/** A conversation with one message of `text`, its reply over. */
async function told(page: Page, baseURL: string, title: string, text: string) {
  const { id } = await newConversation(page.request, baseURL, title);
  await page.request.post(`/api/conversations/${id}/messages`, { data: { text }, headers: csrf(baseURL) });
  await expect
    .poll(async () => {
      const r = await page.request.get(`/api/conversations/${id}/messages`);
      return ((await r.json()) as { items: { status: string }[] }).items.map((m) => m.status);
    })
    .toEqual(["complete", "complete"]);
  return id;
}
async function newSchedule(page: Page, baseURL: string, name: string) {
  const made = await page.request.post("/api/schedules", {
    data: { name, prompt: "y", timing: { type: "daily", time: "08:00" } },
    headers: csrf(baseURL),
  });
  return ((await made.json()) as { id: string }).id;
}

test.beforeEach(async ({ page, browser, baseURL }) => {
  await signIn(page, baseURL!, await newMember(browser, baseURL!, "keepdraft"));
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

for (const [status, error] of REFUSALS) {
  test(`a conversation the app refuses (${status}) closes at once; no later failure, nor leaving and coming back, shows anything of it before it is read again (#499)`, async ({
    page,
    baseURL,
  }) => {
    const id = await told(page, baseURL!, "닫힌 제목", "닫힌 대화의 글");
    await page.clock.install();
    const read = await reads(page, `/api/conversations/${id}`);
    // Its messages, files and run are not to be read either while it is closed.
    let closed = false;
    await page.route(`**/api/conversations/${id}/**`, (route) =>
      closed ? html(502)(route) : route.fallback(),
    );
    await page.goto(`/c/${id}`);
    await expect(userMessages(page)).toHaveCount(1);
    await box(page).fill("쓰던 글");
    const close = async () => {
      closed = true;
      read.answer = json(status, { error });
      const before = read.asked;
      await readAgain(page, read, { fails: false });
      await expect(closedChat(page)).toBeVisible();
      // Not asked again by itself: the next answer may be a 502, which says nothing.
      await page.clock.fastForward(5_000);
      await drawn(page);
      expect(read.asked).toBe(before + 1);
      read.answer = html(502);
    };
    await close();
    const drawnTimes = await watch(page, "닫힌");
    for (let i = 0; i < 2; i++) {
      await readAgain(page, read, { fails: true });
      await expect(closedChat(page)).toBeVisible();
    }
    expect(await drawnTimes()).toBe(0);
    // Open again: all of it is read, by itself — not what was typed.
    closed = false;
    read.answer = null;
    await readAgain(page, read, { fails: false });
    await expect(userMessages(page)).toHaveCount(1);
    await expect(box(page)).toHaveValue("");
    // Closed again, left, and opened again while nothing can be read: as a first read that fails.
    await close();
    const drawnAfter = await watch(page, "닫힌");
    await goInApp(page, "/schedules");
    await expect(closedChat(page)).toHaveCount(0);
    await page.goBack();
    await drawn(page);
    await page.clock.fastForward(1_500);
    await expect(failed(page)).toContainText("대화를 열 수 없어요.");
    expect(await drawnAfter()).toBe(0);
    closed = false;
    read.answer = null;
    await readAgain(page, read, { fails: false });
    await expect(userMessages(page)).toHaveCount(1);
    await expect(failed(page)).toHaveCount(0);
  });

  test(`a schedule the app refuses (${status}): the same (#499)`, async ({ page, baseURL }) => {
    const id = await newSchedule(page, baseURL!, "닫힌 예약");
    const item = page.getByTestId("schedule-item");
    const refused = page.getByRole("alert").filter({ hasText: "예약을 불러오지 못했어요" });
    await page.clock.install();
    const read = await reads(page, `/api/schedules/${id}`);
    await page.goto(`/schedules/${id}?edit=1`);
    await expect(item).toBeVisible();
    read.answer = json(status, { error });
    await readAgain(page, read, { fails: false, look: true });
    await expect(refused).toBeVisible();
    const drawnTimes = await watch(page, "닫힌 예약");
    read.answer = html(502);
    await readAgain(page, read, { fails: true, look: true });
    await expect(refused).toBeVisible();
    await expect(item).toHaveCount(0);
    await goInApp(page, "/files");
    await expect(refused).toHaveCount(0);
    await page.goBack();
    await drawn(page);
    await page.clock.fastForward(1_500);
    await expect(refused).toBeVisible();
    expect(await drawnTimes()).toBe(0);
    read.answer = null;
    await readAgain(page, read, { fails: false, look: true });
    await expect(item).toBeVisible();
  });

  test(`refused (${status}) while its first read is waited for: the text typed goes, the message waiting — cancelled or not — is kept in the tray, never sent (#499)`, async ({
    page,
    baseURL,
  }) => {
    for (const cancelled of [false, true]) {
      const { id } = await newConversation(page.request, baseURL!, "기다림");
      const read = await reads(page, `/api/conversations/${id}`);
      const go = hold(read);
      read.answer = json(status, { error });
      const n = count(page, id);
      await page.goto(`/c/${id}`);
      await box(page).fill("기다리던 글");
      await box(page).press("Enter");
      await expect(queued(page)).toContainText("기다리던 글");
      if (cancelled) await queued(page).getByRole("button", { name: "취소" }).click();
      await box(page).fill("쓰던 글");
      go();
      await expect(closedChat(page)).toBeVisible();
      await tray(page).getByRole("button", { name: "보내지 못한 글 1개" }).click();
      await expect(tray(page).getByTestId("tray-item")).toContainText("기다리던 글");
      await expect(page.locator("body")).not.toContainText("쓰던 글");
      expect(n.sends).toBe(0);
    }
  });
}

for (const [name, answer] of FAILURES) {
  test(`${name}: the conversation, the schedule being edited and what is typed there stay, and say so until read again (#499)`, async ({
    page,
    baseURL,
  }) => {
    const { id } = await newConversation(page.request, baseURL!, "재시작");
    const scheduleId = await newSchedule(page, baseURL!, "예약");
    await page.clock.install();
    const read = await reads(page, `/api/conversations/${id}`);
    const n = count(page, id);
    await page.goto(`/c/${id}`);
    await isRead(page);
    await box(page).fill("쓰던 글");
    read.answer = answer;
    for (let i = 0; i < 3; i++) await readAgain(page, read, { fails: true });
    await expect(failed(page)).toHaveText("최신 내용을 읽지 못했어요.");
    await expect(box(page)).toHaveValue("쓰던 글");
    read.answer = null;
    await readAgain(page, read, { fails: false });
    await expect(failed(page)).toHaveCount(0);
    await expect(box(page)).toHaveValue("쓰던 글");

    const one = await reads(page, `/api/schedules/${scheduleId}`);
    await goInApp(page, `/schedules/${scheduleId}?edit=1`);
    const typed = page.locator("form input").first();
    await expect(typed).toHaveValue("예약");
    await typed.fill("고치던 이름");
    one.answer = answer;
    await readAgain(page, one, { fails: true, look: true });
    await expect(failed(page)).toHaveText("최신 내용을 읽지 못했어요.");
    await expect(typed).toHaveValue("고치던 이름");
    one.answer = null;
    await readAgain(page, one, { fails: false, look: true });
    await expect(failed(page)).toHaveCount(0);
    await expect(typed).toHaveValue("고치던 이름");
    expect(n.loads).toBe(1);
  });
}

test("refused late, after a newer read of it answered (a reply's end reads it again): what is typed stays, and it is read once more (#499)", async ({
  page,
  baseURL,
}) => {
  const { id } = await newConversation(page.request, baseURL!, "늦은 거절");
  await page.clock.install();
  const read = await reads(page, `/api/conversations/${id}`);
  const answered = finished(page, `/api/conversations/${id}`);
  await page.goto(`/c/${id}`);
  await isRead(page);
  // Read as the minute passes: that one waits, to be refused.
  const go = hold(read);
  read.late = json(403, { error: "forbidden" });
  await page.clock.fastForward(61_000);
  await expect.poll(() => read.asked).toBe(2);
  read.held = Promise.resolve();
  await box(page).fill("보낸 글");
  await box(page).press("Enter");
  await expect(page.getByTestId("assistant")).toHaveAttribute("data-status", "complete");
  await expect.poll(answered).toBeGreaterThan(1);
  await drawn(page);
  await box(page).fill("쓰던 글");
  const before = read.asked;
  go();
  await expect.poll(() => read.asked).toBeGreaterThan(before);
  await drawn(page);
  await expect(box(page)).toHaveValue("쓰던 글");
  await expect(userMessages(page)).toHaveCount(1);
  // Refused from now on: closed.
  read.answer = json(403, { error: "forbidden" });
  await readAgain(page, read, { fails: false });
  await expect(closedChat(page)).toBeVisible();
});

test("a schedule's runs read before stay when neither they nor the schedule can be read again, and say so until then; refused, they go (#499)", async ({
  page,
  baseURL,
}) => {
  const id = await newSchedule(page, baseURL!, "이력");
  await page.request.post(`/api/schedules/${id}/run`, { headers: csrf(baseURL!) });
  const run = page.getByTestId("schedule-run");
  const stale = page.getByTestId("part-read-failed");
  await expect
    .poll(async () => {
      const r = await page.request.get(`/api/schedules/${id}/runs`);
      const { runs } = (await r.json()) as { runs: { status: string; resultSavedAt: number | null }[] };
      return runs.map((x) => [x.status, x.resultSavedAt !== null]);
    })
    .toEqual([["succeeded", true]]);
  await page.clock.install();
  const one = await reads(page, `/api/schedules/${id}`);
  const runs = await reads(page, `/api/schedules/${id}/runs`);
  // A run with its result saved has the schedule read once more as the screen opens: over before anything fails.
  const answered = finished(page, `/api/schedules/${id}`);
  await page.goto(`/schedules/${id}`);
  await expect(run).toHaveCount(1);
  await expect.poll(answered).toBe(2);
  await drawn(page);
  one.answer = runs.answer = html(502);
  await readAgain(page, runs, { fails: true, look: true });
  await expect(failed(page)).toHaveText("최신 내용을 읽지 못했어요.");
  await expect(stale).toHaveText("최신 내용을 읽지 못했어요.");
  await expect(run).toHaveCount(1);
  one.answer = runs.answer = null;
  await readAgain(page, runs, { fails: false, look: true });
  await expect(failed(page)).toHaveCount(0);
  await expect(stale).toHaveCount(0);
  await expect(run).toHaveCount(1);
  runs.answer = json(403, { error: "forbidden" });
  await readAgain(page, runs, { fails: false, look: true });
  await expect(run).toHaveCount(0);
  runs.answer = html(502);
  await readAgain(page, runs, { fails: true, look: true });
  await expect(run).toHaveCount(0);
});

test("a 403 page from in front (its sign-in is over): the page is loaded again, once, as before (#499)", async ({
  page,
  baseURL,
}) => {
  const { id } = await newConversation(page.request, baseURL!, "앞단");
  await page.clock.install();
  const read = await reads(page, `/api/conversations/${id}`);
  const n = count(page, id);
  await page.goto(`/c/${id}`);
  await isRead(page);
  read.answer = html(403);
  page.on("framenavigated", () => (read.answer = null));
  await page.clock.fastForward(61_000);
  await expect.poll(() => n.loads).toBe(2);
  await isRead(page);
  expect(n.loads).toBe(2);
});

for (const [name, answer] of FAILURES.filter(([name]) => !name.includes("404")))
  test(`typed while the first read is waited for, which then fails (${name}): it stays; the message waiting goes once, when it is read (#499)`, async ({
    page,
    baseURL,
  }) => {
    const { id } = await newConversation(page.request, baseURL!, "첫 읽기");
    await page.clock.install();
    const read = await reads(page, `/api/conversations/${id}`);
    const go = hold(read);
    read.answer = answer;
    const n = count(page, id);
    await page.goto(`/c/${id}`);
    await box(page).fill("먼저 쓴 글");
    go();
    await expect.poll(() => read.asked).toBe(1);
    await drawn(page);
    await page.clock.fastForward(1_500);
    await expect(failed(page)).toContainText("대화를 열 수 없어요.");
    await expect(page.locator("#runtime-chip")).toContainText("불러오는 중…");
    await expect(box(page)).toHaveValue("먼저 쓴 글");
    await box(page).press("Enter");
    await expect(queued(page)).toContainText("먼저 쓴 글");
    await box(page).fill("다음에 쓰던 글");
    await readAgain(page, read, { fails: true });
    await expect(queued(page)).toBeVisible();
    expect(n.sends).toBe(0);
    read.answer = null;
    await readAgain(page, read, { fails: false });
    await expect(userMessages(page)).toHaveCount(1);
    await expect(failed(page)).toHaveCount(0);
    await expect(box(page)).toHaveValue("다음에 쓰던 글");
    expect(n.sends).toBe(1);
  });

test("the message waiting for the first read cancelled: never sent, back in the composer once it is read (#499)", async ({
  page,
  baseURL,
}) => {
  const { id } = await newConversation(page.request, baseURL!, "취소");
  const read = await reads(page, `/api/conversations/${id}`);
  const go = hold(read);
  const n = count(page, id);
  await page.goto(`/c/${id}`);
  await box(page).fill("취소한 글");
  await box(page).press("Enter");
  await queued(page).getByRole("button", { name: "취소" }).click();
  await expect(queued(page)).toHaveCount(0);
  go();
  await expect(box(page)).toHaveValue("취소한 글");
  await tray(page).getByRole("button", { name: "보내지 못한 글 1개" }).click();
  await expect(tray(page).getByTestId("tray-item")).toContainText("입력창에 있음");
  expect(n.sends).toBe(0);
});

test("a message waiting, its screen left: kept waiting through a 403 with none of the app's codes and sent once after; the app's own 403 refuses it (#499)", async ({
  page,
  baseURL,
}) => {
  for (const refused of [false, true]) {
    const { id } = await newConversation(page.request, baseURL!, "보류");
    const read = await reads(page, `/api/conversations/${id}`);
    const go = hold(read);
    read.answer = json(403, { message: "blocked" });
    const n = count(page, id);
    await page.goto(`/c/${id}`);
    await box(page).fill("보류된 글");
    await box(page).press("Enter");
    await expect(queued(page)).toBeVisible();
    await goInApp(page, "/schedules");
    go();
    await tray(page).getByRole("button", { name: "보내지 못한 글 1개" }).click();
    const item = tray(page).getByTestId("tray-item");
    await expect(item).toContainText("대화를 확인하지 못했어요.");
    await expect(item).toContainText("대화 확인을 기다리는 중이에요.");
    expect(n.sends).toBe(0);
    // Held until pressed: the tray looks again by itself too (the list of conversations read), and the row may go.
    const looked = hold(read);
    await item.getByRole("button", { name: "다시 확인" }).click();
    read.answer = refused ? json(403, { error: "forbidden" }) : null;
    looked();
    if (refused) {
      await expect(item).toContainText("권한이 없어요.");
      expect(n.sends).toBe(0);
    } else {
      await expect(tray(page)).toHaveCount(0);
      await expect.poll(() => n.sends).toBe(1);
    }
  }
});

for (const [status, error] of [
  [401, "unauthenticated"],
  [403, "access_email_mismatch"],
] as const)
  test(`${status} ${error}: covered at once until the sign-in is read; then nothing is left (#499)`, async ({
    page,
    baseURL,
  }) => {
    const id = await told(page, baseURL!, "앞 사람의 대화", "앞 사람의 말");
    await page.clock.install();
    await page.goto(`/c/${id}`);
    await expect(userMessages(page)).toHaveCount(1);
    await box(page).fill("앞 사람의 글");
    let go!: () => void;
    const held = new Promise<void>((r) => (go = r));
    await page.route("**/api/**", async (route) => {
      if (!route.request().url().endsWith("/api/auth/state")) return json(status, { error })(route);
      const state = (await (await route.fetch()).json()) as object;
      await held;
      return json(200, { ...state, user: null })(route);
    });
    const drawnTimes = await watchFrom(page, status, "앞 사람의");
    await page.clock.fastForward(61_000);
    await expect(lock(page)).toBeVisible();
    await page.clock.fastForward(5_000);
    await drawn(page);
    await expect(lock(page)).toBeVisible();
    go();
    await expect(lock(page)).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("앞 사람의");
    expect(await drawnTimes()).toBe(0);
  });

test("the sign-in read again is the same account's: covered until then, and what was typed is there (#499)", async ({
  page,
  baseURL,
}) => {
  const { id } = await newConversation(page.request, baseURL!, "같은 계정");
  await page.clock.install();
  const read = await reads(page, `/api/conversations/${id}`);
  await page.goto(`/c/${id}`);
  await isRead(page);
  await box(page).fill("쓰던 글");
  const state = await reads(page, "/api/auth/state");
  const go = hold(state);
  read.answer = json(403, { error: "access_email_mismatch" });
  await page.clock.fastForward(61_000);
  await expect(lock(page)).toBeVisible();
  read.answer = null;
  go();
  await expect(lock(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("쓰던 글");
});
