import { expect, test, type Browser, type Page } from "@playwright/test";
import { ADMIN, csrf, newConversation, newMember, sendMessage, signIn, useAccount } from "./helpers.js";
import { dropOn, fileCount, filesTransfer } from "./file-drop-helpers.js";
import {
  citationPressedTwice,
  expectParagraphKept,
  followed,
  instrument,
  jumpButton,
  settled,
  still,
  wheelUp,
} from "./thread-follow-helpers.js";

/**
 * 회의록 모드 (#273 stages ②, ③ and ④) in desktop Chromium with a fake microphone (`--use-fake-device-for-media-stream`: a
 * beeping track) and the permission prompt answered (`--use-fake-ui-for-media-stream`). The e2e server
 * (FAKE_RUNTIME) transcribes with a scripted runner (no ffmpeg, no model — `apps/server/src/meetings/fixture.ts`)
 * and cuts pieces of 4 seconds; questions go to the FakeRuntime, whose `/meeting search|read` makes a real
 * `meeting_transcript` call to our MCP server; stage ④'s minutes request reads the whole transcript through it and makes
 * one markdown artifact (`{ minutes: true }`, apps/server/src/runtime/fake.ts). The switch is server-wide and so is the one recording a server allows: these tests run
 * one after another, in the desktop project only.
 */
test.describe.configure({ mode: "serial" });
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
  permissions: ["microphone"],
});
// eslint-disable-next-line no-empty-pattern -- Playwright fixtures are named by destructuring; none are needed here.
test.beforeEach(({}, info) => {
  test.skip(info.project.name !== "desktop", "a server-wide switch and one recording per server");
});

async function setSwitch(browser: Browser, baseURL: string, enabled: boolean) {
  const ctx = await browser.newContext({ baseURL });
  const p = await ctx.newPage();
  await useAccount(p, ADMIN);
  const r = await p.request.put("/api/admin/meetings", { data: { enabled }, headers: csrf(baseURL) });
  expect(r.status()).toBe(200);
  await ctx.close();
}
// Only where the tests ran: the other projects' (skipped) workers must not turn the switch off under a recording.
test.afterAll(async ({ browser, baseURL }, info) => {
  if (info.project.name !== "desktop") return;
  await setSwitch(browser, baseURL!, false);
});

async function member(page: Page, browser: Browser, baseURL: string, label: string) {
  const m = await newMember(browser, baseURL, label);
  await signIn(page, baseURL, m);
  return m;
}

test("switched off (the default): no entry on the new-conversation screen, the API refuses", async ({
  page,
  browser,
  baseURL,
}) => {
  await setSwitch(browser, baseURL!, false);
  await member(page, browser, baseURL!, "meeting-off");
  await page.goto("/");
  await expect(page.getByLabel("메시지 입력")).toBeVisible();
  await expect(page.getByRole("heading", { name: "무엇을 도와드릴까요?" })).toBeVisible();
  await expect(page.getByTestId("meeting-start")).toHaveCount(0);
  const r = await page.request.post("/api/meetings", { data: {}, headers: csrf(baseURL!) });
  expect([r.status(), (await r.json()).error]).toEqual([403, "meeting_disabled"]);
});

test("a browser that cannot record is told so, and no meeting is made", async ({
  page,
  browser,
  baseURL,
}) => {
  await setSwitch(browser, baseURL!, true);
  await member(page, browser, baseURL!, "meeting-old");
  await page.addInitScript(() => {
    Object.defineProperty(window, "MediaRecorder", { value: undefined, configurable: true });
  });
  await page.goto("/");
  const start = page.getByTestId("meeting-start");
  await expect(start.getByTestId("meeting-privacy")).toHaveText(
    "음성은 이 Mac에서만 받아쓰고, 받아쓴 글은 선택한 런타임에 전달돼요",
  );
  await start.getByRole("button", { name: "🎙️ 회의록 모드로 시작" }).click();
  await expect(start.getByTestId("meeting-start-notice")).toContainText("회의 녹음을 지원하지 않아요");
  await expect(page).toHaveURL(/\/$/);
  const st = await (await page.request.get("/api/meetings")).json();
  expect(st.open).toBeNull();
  const list = await (await page.request.get("/api/conversations")).json();
  expect(list.items).toEqual([]);
});

const PRIVACY = "음성은 이 Mac에서만 받아쓰고, 받아쓴 글은 선택한 런타임에 전달돼요";

/** The first `[mm:ss]` of a meeting_transcript answer stored with the reply, and the time the reply quoted. */
async function quoted(page: Page, id: string) {
  const items = (
    (await (await page.request.get(`/api/conversations/${id}/messages`)).json()) as {
      items: { role: string; parts: { type: string; text?: string; output?: { content?: string } }[] }[];
    }
  ).items;
  const reply = items.filter((m) => m.role === "assistant").at(-1)!;
  const content = reply.parts.find((p) => p.type === "tool_result")?.output?.content ?? "";
  const text = reply.parts.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("");
  return {
    returned: /\[\d{2}:\d{2}\]/.exec(content)?.[0],
    said: /근거: (\[\d{2}:\d{2}\])/.exec(text)?.[1],
  };
}

test(
  "start → the live panel (SSE, never polled) → a question while recording → evicted and back → 회의 종료",
  { tag: "@slow" },
  async ({ page, browser, baseURL }) => {
    test.setTimeout(180_000);
    await setSwitch(browser, baseURL!, true);
    await member(page, browser, baseURL!, "meeting-rec");
    // Periodic meeting reads (stage ②'s polling) and the streams opened, counted from the page itself.
    const reads: string[] = [];
    const streams: string[] = [];
    page.on("request", (r) => {
      const p = new URL(r.url()).pathname;
      if (r.method() !== "GET") return;
      if (/^\/api\/meetings\/[^/]+(\/transcript)?$/.test(p)) reads.push(p);
      if (/^\/api\/meetings\/[^/]+\/events$/.test(p)) streams.push(p);
    });
    await page.goto("/");
    const start = page.getByTestId("meeting-start").getByRole("button", { name: "🎙️ 회의록 모드로 시작" });
    // A double click makes one meeting.
    await start.dblclick();
    await expect(page).toHaveURL(/\/c\/[^/?]+$/);
    const id = new URL(page.url()).pathname.split("/")[2]!;
    // The meeting's card in the conversation (#724), nothing beside it.
    const side = page.getByTestId("meeting-card");
    const panel = side.getByTestId("meeting-panel");
    await expect(side).toBeVisible();
    await expect(page.getByTestId("meeting-side")).toHaveCount(0);
    await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 중");
    await expect(panel.getByTestId("meeting-finish")).toBeVisible();
    await expect(page.getByTestId("meeting-composer-notice")).toHaveText(PRIVACY);
    // Pieces of 4 s, pushed by the stream: three of them transcribed (two sentences each), times and speakers.
    await expect
      .poll(async () => panel.getByTestId("meeting-line").count(), { timeout: 45_000 })
      .toBeGreaterThanOrEqual(6);
    await expect(panel.getByTestId("meeting-line").first()).toContainText("[00:00]");
    await expect(panel.getByTestId("meeting-line").first()).toContainText("가짜 받아쓰기");
    await expect(panel.locator(".meeting-speaker").first()).toContainText(/화자 \d/);
    await expect(panel.getByTestId("meeting-progress")).toContainText("까지 받아씀");
    await expect(panel).toContainText("화자 번호는 임시");
    // The microphone's level (the fake device's beeps).
    await expect
      .poll(async () => Number((await panel.getByTestId("meeting-level").getAttribute("data-level")) ?? 0), {
        timeout: 20_000,
      })
      .toBeGreaterThan(0);
    expect(streams).toHaveLength(1);
    expect(reads).toEqual([]);

    // A question while it records: the real tool call, and the reply quotes the time it returned.
    await sendMessage(page, "/meeting search 가짜 받아쓰기");
    const reply = page.getByTestId("assistant").last();
    await expect(reply).toContainText(/근거: \[\d{2}:\d{2}\]/, { timeout: 30_000 });
    const q = await quoted(page, id);
    expect(q.returned).toMatch(/^\[\d{2}:\d{2}\]$/);
    expect(q.said).toBe(q.returned);
    await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 중");

    // #361 C1 ⑧: a file dropped on the meeting panel goes to this conversation's composer — once, default prevented,
    // the server's list one longer. Soft checks, each on its own: a run without the drop's handling records every one of
    // them (the defaults, the chips, the server's list). The chip is taken out again (when there is one) only after the
    // server's list is checked: the rest of this test sends with an empty composer.
    {
      const chip = page.getByTestId("attachment");
      const server = await fileCount(page.request, id);
      const dropped = Date.now();
      const r = await dropOn(
        side,
        await filesTransfer(page, [{ name: "회의-패널.txt", text: "패널에 놓은 메모" }]),
      );
      expect.soft(r.over, "C1 ⑧ dragover default prevented").toBe(false);
      expect.soft(r.drop, "C1 ⑧ drop default prevented").toBe(false);
      await expect.soft(chip, "C1 ⑧ chips").toHaveCount(1, { timeout: 2_000 });
      await expect.soft(chip, "C1 ⑧ chip done").toHaveAttribute("data-status", "done", { timeout: 2_000 });
      await expect.soft(chip, "C1 ⑧ chip name").toContainText("회의-패널.txt", { timeout: 100 });
      expect.soft(Date.now() - dropped, "C1 ⑧ chip done within 2 s").toBeLessThanOrEqual(2_000);
      await expect.soft
        .poll(() => fileCount(page.request, id), { message: "C1 ⑧ server files", timeout: 2_000 })
        .toBe(server + 1);
      expect.soft(new URL(page.url()).pathname, "C1 ⑧ address").toBe(`/c/${id}`);
      if (await chip.count()) {
        await chip.getByRole("button", { name: /빼기/ }).click();
        await expect(chip).toHaveCount(0);
      }
    }

    // Four more pages of this meeting (another window): this one, the oldest, is let go — and does not come back.
    const other = await browser.newContext({ baseURL: baseURL! });
    await other.addCookies(await page.context().cookies());
    const otherPage = await other.newPage();
    await otherPage.goto("/");
    await otherPage.evaluate((u) => {
      for (let i = 0; i < 4; i++) new EventSource(u);
    }, `/api/meetings/${id}/events`);
    await expect(panel.getByTestId("meeting-evicted")).toContainText("다른 창에서 받아쓰기를 보고 있어요");
    await other.close();
    const before = streams.length;
    await page.waitForTimeout(2500);
    expect(streams.length).toBe(before);
    // 다시 보기: one new stream, the whole state again — no line twice.
    await panel.getByTestId("meeting-reopen").click();
    await expect(panel.getByTestId("meeting-evicted")).toHaveCount(0);
    await expect.poll(() => streams.length).toBe(before + 1);
    await expect
      .poll(async () => panel.getByTestId("meeting-line").count(), { timeout: 20_000 })
      .toBeGreaterThanOrEqual(8);
    const texts = await panel.getByTestId("meeting-line").allInnerTexts();
    expect(new Set(texts).size).toBe(texts.length);
    expect(reads).toEqual([]);

    // The narrow screen while it records: nothing wider than the window, the bar and the composer in view.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(panel).toBeVisible();
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(wide).toBeLessThanOrEqual(390);
    const box = (await panel.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    // The card is among the messages (#724): gone to by the bar that stands while it is out of sight.
    await panel.getByTestId("meeting-finish").scrollIntoViewIfNeeded();
    await expect(panel.getByTestId("meeting-finish")).toBeInViewport();
    await expect(page.getByLabel("메시지 입력")).toBeInViewport();
    await panel.getByTestId("meeting-fold").click();
    await expect(panel.getByTestId("meeting-transcript")).toHaveCount(0);
    await expect(panel.getByTestId("meeting-finish")).toBeInViewport();
    await panel.getByTestId("meeting-fold").click();
    await page.setViewportSize({ width: 1280, height: 800 });

    // 회의 종료 while a question is still being answered: neither stops the other. Stage ④, each step held where the e2e
    // server lets the page be seen (FAKE_MEETING_HOLD): the final speaker pass, the minutes waiting for that answer, the
    // minutes being written.
    const release = async (name: string) => {
      const c = await newConversation(page.request, baseURL!, `release ${name}`);
      const r = await page.request.post(`/api/conversations/${c.id}/messages`, {
        data: { text: `/release ${name}` },
        headers: csrf(baseURL!),
      });
      expect(r.status()).toBe(201);
    };
    const status = panel.getByTestId("meeting-status");
    const head = panel.getByTestId("meeting-transcript-head");
    const gate = `mtg-${Date.now()}`;
    await sendMessage(page, `/gate ${gate}`);
    // That answer itself, not "the last one" (the minutes' reply comes after it).
    const asked = page.getByTestId("assistant").filter({ hasText: "기다릴게요." });
    await expect(asked).toContainText("기다릴게요.");
    await panel.getByTestId("meeting-finish").click();
    await expect(status).toHaveText("화자 정리 중", { timeout: 30_000 });
    await expect(head).toContainText("화자 번호는 임시예요(회의가 끝난 뒤 다시 정리해요)");
    await expect(panel.getByTestId("meeting-finish")).toHaveCount(0);
    await release("meeting-final");
    await expect(status).toHaveText("회의록 작성 대기(진행 중인 답변이 끝나면 시작)", { timeout: 30_000 });
    await expect(head).toContainText("화자 구분을 마쳤어요(전체 녹음 기준)");
    // Another tab opened now reads the conversation before the minutes begin; its live state comes only once they are
    // done (a slow stream) — its first state is then `done`, and it must still show the minutes (review r2).
    const late = await page.context().newPage();
    let letGo!: () => void;
    const held = new Promise<void>((r) => (letGo = r));
    await late.route(`**/api/meetings/${id}/events`, async (route) => {
      await held;
      await route.continue();
    });
    await late.goto(`/c/${id}`);
    await expect(late.getByTestId("assistant").last()).toContainText("기다릴게요.");
    await release(gate);
    await expect(asked).toContainText("끝났어요.", { timeout: 20_000 });
    // The minutes run begins once that answer ended — held while it writes.
    await expect(status).toHaveText("회의록 작성 중", { timeout: 30_000 });
    await release("meeting-minutes");
    // Then the minutes: the server's request as a user bubble, the reply with its artifact card, the bar done.
    await expect(panel.getByTestId("meeting-status")).toHaveText("완료", { timeout: 30_000 });
    await expect(page.getByTestId("user-message").last()).toContainText(
      "회의가 끝났어요. 회의록을 작성해 주세요.",
    );
    const minutesReply = page.getByTestId("assistant").last();
    await expect(minutesReply).toContainText("회의록을 만들었어요.", { timeout: 20_000 });
    await expect(minutesReply.getByTestId("artifact-card")).toHaveCount(1);
    const v = await (await page.request.get(`/api/meetings/${id}`)).json();
    expect(v).toMatchObject({ status: "done", errorCode: null, finalPass: "final" });
    expect(v.minutes.artifactId).toEqual(expect.any(String));
    expect(v.expectedLastSeq).toBeGreaterThanOrEqual(3);
    expect(v.pieces.missing).toBe(0);
    // The question was answered before the minutes were asked for (the order of the conversation).
    const order = (
      (await (await page.request.get(`/api/conversations/${id}/messages`)).json()) as {
        items: { role: string; parts: { type: string; text?: string }[] }[];
      }
    ).items.map((m) => `${m.role}:${m.parts.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("")}`);
    const answeredAt = order.findIndex((x) => x.startsWith("assistant:") && x.includes("끝났어요."));
    const askedAt = order.findIndex((x) => x === "user:회의가 끝났어요. 회의록을 작성해 주세요.");
    expect(answeredAt).toBeGreaterThanOrEqual(0);
    expect(askedAt).toBeGreaterThan(answeredAt);
    // The late tab: its first live state is already `done` — the conversation is read again and the card shows.
    letGo();
    await expect(late.getByTestId("meeting-status")).toHaveText("완료", { timeout: 20_000 });
    await expect(late.getByTestId("assistant").last()).toContainText("회의록을 만들었어요.", {
      timeout: 20_000,
    });
    await expect(late.getByTestId("assistant").last().getByTestId("artifact-card")).toHaveCount(1);
    await late.close();
    // One notification of the minutes, at their reply (#724 C14).
    const minutesId = await minutesReply.getAttribute("id");
    expect(minutesId).toMatch(/^m-/);
    const inbox = (await (await page.request.get("/api/notifications")).json()) as {
      items: { kind: string; url: string; body: string }[];
    };
    const told = inbox.items.filter((x) => x.kind === "meeting_done");
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      url: `/c/${id}#${minutesId}`,
      body: "회의록이 완성됐어요. 눌러서 대화에서 보세요.",
    });
    // Done: the stream said so and closed — nothing opened or read again.
    const after = streams.length;
    await page.waitForTimeout(2500);
    expect(streams.length).toBe(after);
    expect(reads).toEqual([]);
    // #660: a speaker's name written now — its stream is opened again and every line of that speaker's has it.
    const who = panel.locator(".meeting-line .meeting-speaker");
    const speaker = await who.first().innerText();
    const named = await who.getByText(speaker, { exact: true }).count();
    await panel.getByRole("button", { name: "이름 고치기", exact: true }).click();
    const row = panel.getByTestId("meeting-names").getByRole("listitem").filter({ hasText: speaker });
    await row.getByRole("button", { name: "이름 적기" }).click();
    await panel.getByLabel(`${speaker}의 이름`).fill("홍길동");
    await panel.getByLabel(`${speaker}의 이름`).press("Enter");
    await expect(who.getByText("홍길동", { exact: true })).toHaveCount(named);
    expect(streams.length).toBe(after + 1);
    expect(reads).toEqual([]);
    await panel.getByRole("button", { name: "이름 고치기 닫기" }).click();
    // Never shared; another account is refused the stream as it is the transcript.
    const share = await page.request.post(`/api/conversations/${id}/shares`, {
      data: { target: { audience: "family" }, mode: "live" },
      headers: csrf(baseURL!),
    });
    expect([share.status(), (await share.json()).error]).toEqual([409, "meeting_private"]);
    const ctx = await browser.newContext({ baseURL: baseURL! });
    const stranger = await ctx.newPage();
    await member(stranger, browser, baseURL!, "meeting-other");
    for (const path of [`/api/meetings/${id}/events`, `/api/meetings/${id}/transcript`]) {
      const r = await stranger.request.get(path);
      expect([r.status(), (await r.json()).error]).toEqual([403, "forbidden"]);
    }
    await ctx.close();
    // The minutes' page: the six sections of meeting@2, the last page of the transcript quoted.
    await panel.getByTestId("meeting-minutes-link").click();
    await expect(page).toHaveURL(new RegExp(`/a/${v.minutes.artifactId}$`));
    for (const h of ["한 줄 요약", "참석자", "주요 논의", "결정 사항", "할 일", "미결 질문"])
      await expect(page.getByRole("heading", { name: h, exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("화자 번호는 전체 녹음 기준이에요.")).toBeVisible();
    // The minutes artifact alone may be shared (확정 사항 7).
    const shareMinutes = await page.request.post(`/api/artifacts/${v.minutes.artifactId}/shares`, {
      data: { target: { audience: "family" }, mode: "live" },
      headers: csrf(baseURL!),
    });
    expect(shareMinutes.status()).toBeLessThan(300);
    // The recording is over: the new-conversation screen offers a new one again.
    await page.goto("/");
    await expect(page.getByRole("button", { name: "🎙️ 회의록 모드로 시작" })).toBeEnabled();

    // Opened directly with nothing cached (its conversation answered late): the card only takes its message's place in
    // the conversation (#724) — the draft typed meanwhile stays, and the thread still follows a long reply to its end.
    const direct = await browser.newContext({ baseURL: baseURL! });
    await direct.addCookies(await page.context().cookies());
    const d = await direct.newPage();
    await d.route(`**/api/conversations/${id}`, async (route) => {
      await new Promise((r) => setTimeout(r, 800));
      await route.continue();
    });
    await instrument(d);
    await d.goto(`/c/${id}`);
    const box2 = d.getByLabel("메시지 입력");
    await box2.fill("초안 그대로");
    await expect(d.getByTestId("meeting-card").getByTestId("meeting-status")).toHaveText("완료");
    await expect(box2).toHaveValue("초안 그대로");
    // A question in the finished meeting is answered, then stopped. The minutes' card above and the answer are there to
    // see: the user scrolls up to the card with the wheel (#279: only the user's own moves stop the following) and comes
    // back down with "↓ 맨 아래로".
    await sendMessage(d, "/long 400");
    const long = d.getByTestId("assistant").last();
    await expect(long).toContainText("단어120", { timeout: 20_000 });
    const card = d.getByTestId("artifact-card").last();
    const cardShown = () =>
      card.evaluate((el) => {
        const t = document.querySelector('[data-testid="thread"]')!.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return r.bottom > t.top && r.top < t.bottom;
      });
    for (let i = 0; i < 20 && !(await cardShown()); i++) {
      await wheelUp(d, 300);
      await still(d);
    }
    await expect(card).toBeInViewport();
    // Scrolled away from the end (the card was not in view by itself): back down by the button.
    if (await jumpButton(d).isVisible()) await jumpButton(d).click();
    await expect(long).toBeInViewport();
    await d.getByRole("button", { name: "■ 중지" }).click();
    await expect(long).toHaveAttribute("data-status", "stopped");
    await settled(d, id);
    // A long answer to its end beside the panel (#279 spec v2 C2e): ①–④ on its own answer.
    await followed(
      d,
      () => id,
      async () => {
        await box2.fill("/long 150");
        await box2.press("Enter");
      },
      { ref: "send", text: "/long 150", words: [50, 100] },
    );
    // A paragraph without a source moved to, and a second press right after (#356 C2): it stays here too.
    await sendMessage(d, "/cite partial");
    await settled(d, id);
    expectParagraphKept(
      await citationPressedTwice(d, id, { entry: "next", second: "margin", mobile: false }),
    );
    await direct.close();

    // At 390 px from the start: the list of a meeting that is over folded (on any screen, #724), the bar, the notice and
    // the composer shown — and a question works.
    await page.setViewportSize({ width: 390, height: 844 });
    await instrument(page);
    await page.goto(`/c/${id}`);
    const narrow = page.getByTestId("meeting-panel");
    await expect(narrow.getByTestId("meeting-status")).toHaveText("완료");
    await narrow.getByTestId("meeting-minutes-link").scrollIntoViewIfNeeded();
    await expect(narrow.getByTestId("meeting-minutes-link")).toBeInViewport();
    await expect(narrow.getByTestId("meeting-fold")).toHaveText("받아쓰기 펼치기");
    await expect(narrow.getByTestId("meeting-transcript")).toHaveCount(0);
    await expect(page.getByTestId("meeting-composer-notice")).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await sendMessage(page, "/meeting read 0 60");
    await expect(page.getByTestId("assistant").last()).toContainText(/근거: \[00:0\d\]/, { timeout: 30_000 });
    const n = await quoted(page, id);
    expect(n.said).toBe(n.returned);
    await narrow.getByTestId("meeting-fold").click();
    await expect(narrow.getByTestId("meeting-line").first()).toContainText("[00:00]");
    // #660: the name written on the wide screen, still there.
    await expect(narrow.locator(".meeting-line .meeting-speaker").first()).toHaveText("홍길동");
    // A long answer to its end below the panel (#279 spec v2 C2e): ①–④ on its own answer.
    await settled(page, id);
    const box3 = page.getByLabel("메시지 입력");
    await followed(
      page,
      () => id,
      async () => {
        await box3.fill("/long 150");
        await box3.press("Enter");
      },
      { ref: "send", text: "/long 150", words: [50, 100] },
    );
    // A paragraph without a source moved to, and a second press right after (#356 C2): it stays here too.
    await sendMessage(page, "/cite partial");
    await settled(page, id);
    expectParagraphKept(
      await citationPressedTwice(page, id, { entry: "next", second: "margin", mobile: false }),
    );
  },
);

test("실시간 번역 (#287): chosen at the start, under each confirmed line, hidden by choice, changed while it records", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await setSwitch(browser, baseURL!, true);
  await member(page, browser, baseURL!, "meeting-translate");
  await page.goto("/");
  const start = page.getByTestId("meeting-start");
  // Off by default; the e2e server's Claude (FakeRuntime) has Haiku 5.5: on offer, with the notice.
  await expect(start.getByTestId("meeting-source-lang")).toHaveValue("ko");
  const target = start.getByTestId("meeting-target-lang");
  await expect(target).toHaveValue("");
  await expect(target).toBeEnabled();
  await expect(start.getByTestId("meeting-translation-notice")).toContainText(
    "번역을 켜면 대본과 받아쓰는 중인 문장이 지금 선택된 Claude 연결로 전송돼요",
  );
  await target.selectOption("en");
  await start.getByRole("button", { name: "🎙️ 회의록 모드로 시작" }).click();
  await expect(page).toHaveURL(/\/c\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/")[2]!;
  const panel = page.getByTestId("meeting-card").getByTestId("meeting-panel");
  await expect(panel.getByTestId("meeting-translation-target")).toHaveValue("en");
  // A confirmed line: its original as it was, its translation under it (the scripted runtime's `[en] …`).
  const done = panel.locator('[data-testid="meeting-translation"][data-state="done"]');
  await expect(done.first()).toContainText("[en] 가짜 받아쓰기", { timeout: 60_000 });
  const first = panel.getByTestId("meeting-line").first();
  const original = await first.getByTestId("meeting-line-text").innerText();
  expect(original).toMatch(/^가짜 받아쓰기 \d+의 첫 문장이에요\.$/);
  await expect(first.getByTestId("meeting-translation")).toHaveText(`[en] ${original}`);
  // The newest lines (their words still held back) say 번역 중.
  await expect(panel.locator('[data-testid="meeting-translation"][data-state="pending"]').first()).toHaveText(
    "번역 중",
  );
  // 번역 숨기기: this browser's choice, kept on reload.
  await panel.getByTestId("meeting-translation-hide").click();
  await expect(panel.getByTestId("meeting-translation")).toHaveCount(0);
  await expect(panel.getByTestId("meeting-translation-hide")).toHaveText("번역 보이기");
  await panel.getByTestId("meeting-translation-hide").click();
  await expect(done.first()).toBeVisible();
  // Off from the next line on: the lines translated keep theirs.
  await panel.getByTestId("meeting-translation-target").selectOption("");
  await expect(panel.getByTestId("meeting-translation-target")).toHaveValue("");
  const v = await (await page.request.get(`/api/meetings/${id}`)).json();
  expect(v.translation).toMatchObject({ sourceLang: "ko", targetLang: null, available: true });
  await expect(done.first()).toBeVisible();
  // The batches' usage is its own purpose; the question tool reads the original only.
  const tr = await (await page.request.get(`/api/meetings/${id}/transcript`)).json();
  expect(JSON.stringify(tr)).toContain("[en] ");
  // Stopped: nothing more is translated; the recording is over (one recording per server).
  const stop = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(stop.status()).toBe(200);
  await expect(panel.getByTestId("meeting-status")).toHaveText("멈춤", { timeout: 20_000 });
  await expect(panel.getByTestId("meeting-translation-target")).toHaveCount(0);
});

test("회의 환경 (#465): 보통 unless chosen, what each does under it on a phone's width, sent with the start, 보통 again on a new screen", async ({
  page,
  browser,
  baseURL,
}) => {
  await setSwitch(browser, baseURL!, true);
  await member(page, browser, baseURL!, "meeting-place");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const start = page.getByTestId("meeting-start");
  const group = start.getByTestId("meeting-place");
  const place = group.getByLabel("장소");
  const help = group.getByTestId("meeting-place-help");
  await expect(place).toHaveValue("usual");
  await expect(place.locator("option")).toHaveText(["보통", "에어컨 소리가 큰 방"]);
  await expect(help).toHaveText("대부분의 회의에 맞아요. 주변 소리보다 또렷한 목소리를 받아써요.");
  await place.selectOption({ label: "에어컨 소리가 큰 방" });
  await expect(help).toHaveText(
    "소음에 묻힌 목소리까지 받아써요. 하지 않은 말이 적힐 수 있으니 카페나 식당에서는 쓰지 마세요.",
  );
  // Nothing wider than the phone, the group between the sound source and the languages.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const boxes = await Promise.all(
    ["meeting-source", "meeting-place", "meeting-place-choice", "meeting-place-help", "meeting-langs"].map(
      async (id) => (await start.getByTestId(id).boundingBox())!,
    ),
  );
  for (const b of boxes) {
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(390);
  }
  expect(boxes[1]!.y).toBeGreaterThanOrEqual(boxes[0]!.y + boxes[0]!.height);
  expect(boxes[4]!.y).toBeGreaterThanOrEqual(boxes[1]!.y + boxes[1]!.height);
  const made = page.waitForRequest(
    (r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/meetings",
  );
  await start.getByRole("button", { name: "🎙️ 회의록 모드로 시작" }).click();
  expect((await made).postDataJSON()).toMatchObject({ place: "loud_room" });
  await expect(page).toHaveURL(/\/c\/[^/?]+$/);
  // Stopped (one recording per server); a new screen starts from 보통.
  const id = new URL(page.url()).pathname.split("/")[2]!;
  const stop = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(stop.status()).toBe(200);
  await expect(page.getByTestId("meeting-panel").getByTestId("meeting-status")).toHaveText("멈춤", {
    timeout: 20_000,
  });
  await page.goto("/");
  await expect(place).toHaveValue("usual");
});

/**
 * The microphone: a synthetic voice-like signal (a 220 Hz tone gated three times a second) made in the page — into a
 * stream only, never to the speakers — so the provisional tap's speech check passes (the fake device only beeps).
 */
async function voiceMic(page: Page) {
  await page.addInitScript(() => {
    const media = navigator.mediaDevices;
    const original = media.getUserMedia.bind(media);
    media.getUserMedia = async (c?: MediaStreamConstraints) => {
      if (!c?.audio || c.video) return original(c);
      const ctx = new AudioContext();
      await ctx.resume().catch(() => undefined);
      const tone = ctx.createOscillator();
      tone.frequency.value = 220;
      const amp = ctx.createGain();
      amp.gain.value = 0;
      const gate = ctx.createOscillator();
      gate.type = "square";
      gate.frequency.value = 3;
      const depth = ctx.createGain();
      depth.gain.value = 0.15;
      const bias = ctx.createConstantSource();
      bias.offset.value = 0.15;
      gate.connect(depth).connect(amp.gain);
      bias.connect(amp.gain);
      const out = ctx.createMediaStreamDestination();
      tone.connect(amp).connect(out);
      tone.start();
      gate.start();
      bias.start();
      return out.stream;
    };
  });
}

test("실시간 잠정 문장 (#286): dimmed '받아쓰는 중…' after the confirmed lines, then replaced by the confirmed ones", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await setSwitch(browser, baseURL!, true);
  await member(page, browser, baseURL!, "meeting-provisional");
  await voiceMic(page);
  await page.goto("/");
  await page.getByTestId("meeting-start").getByRole("button", { name: "🎙️ 회의록 모드로 시작" }).click();
  await expect(page).toHaveURL(/\/c\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/")[2]!;
  const panel = page.getByTestId("meeting-card").getByTestId("meeting-panel");
  await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 중");
  // The e2e server's provisional worker (FAKE_RUNTIME) answers `잠정 받아쓰기 <n>번`: shown dimmed at the end.
  const provisional = panel.getByTestId("meeting-provisional");
  await expect(provisional).toContainText("받아쓰는 중…", { timeout: 60_000 });
  await expect(provisional).toContainText(/잠정 받아쓰기 \d+/);
  // The server's one string, drawn as it is (replan 3, RT8: `pre-wrap`).
  const drawn = provisional.getByTestId("meeting-provisional-text");
  await expect(drawn).toHaveCSS("white-space", "pre-wrap");
  const said = (await drawn.innerText()).match(/잠정 받아쓰기 \d+/)![0];
  const confirmedBefore = await panel.getByTestId("meeting-line").count();
  // Its piece confirmed: that provisional line goes, confirmed lines take its place (pieces of 4 s here).
  await expect
    .poll(
      async () => {
        const lines = await panel.getByTestId("meeting-line").count();
        const shown = (await drawn.count()) ? await drawn.innerText() : "";
        return lines > confirmedBefore && !new RegExp(`${said}(?!\\d)`).test(shown);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  // Never stored, never a confirmed line, never in the plain reads.
  for (const text of await panel.getByTestId("meeting-line").allInnerTexts())
    expect(text).not.toContain("잠정 받아쓰기");
  const tr = await (await page.request.get(`/api/meetings/${id}/transcript`)).json();
  expect(JSON.stringify(tr)).not.toContain("잠정 받아쓰기");
  expect(JSON.stringify(tr)).toContain("가짜 받아쓰기");
  // Stopped (one recording per server): no provisional line is left.
  const stop = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(stop.status()).toBe(200);
  await expect(panel.getByTestId("meeting-status")).toHaveText("멈춤", { timeout: 20_000 });
  await expect(provisional).toHaveCount(0);
});

test("잠정 번역 (#300): an agreed provisional sentence translated under '받아쓰는 중…' as '(잠정)', then the confirmed lines' own translations — never stored or read", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  await setSwitch(browser, baseURL!, true);
  await member(page, browser, baseURL!, "meeting-live-translation");
  await voiceMic(page);
  await page.goto("/");
  const start = page.getByTestId("meeting-start");
  await start.getByTestId("meeting-target-lang").selectOption("en");
  await start.getByRole("button", { name: "🎙️ 회의록 모드로 시작" }).click();
  await expect(page).toHaveURL(/\/c\/[^/?]+$/);
  const id = new URL(page.url()).pathname.split("/")[2]!;
  const panel = page.getByTestId("meeting-card").getByTestId("meeting-panel");
  await expect(panel.getByTestId("meeting-status")).toHaveText("녹음 중");
  // The e2e run's 4-second pieces leave a provisional line a fraction of each piece: every provisional translation the
  // page draws is recorded as it appears (its text and how it is drawn), not looked for at one moment.
  await page.evaluate(() => {
    const seen: { text: string; label: string; whiteSpace: string }[] = [];
    (window as unknown as { __liveTr: typeof seen }).__liveTr = seen;
    const look = () => {
      for (const el of document.querySelectorAll('[data-testid="meeting-provisional-translation"]')) {
        const text = el.querySelector('[data-testid="meeting-provisional-translation-text"]');
        if (!text) continue;
        seen.push({
          text: text.textContent ?? "",
          label: el.textContent ?? "",
          whiteSpace: getComputedStyle(text).whiteSpace,
        });
      }
    };
    new MutationObserver(look).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  const seen = () =>
    page.evaluate(
      () =>
        (window as unknown as { __liveTr: { text: string; label: string; whiteSpace: string }[] }).__liveTr,
    );
  // The e2e server's provisional worker begins every answer with the same sentence (`회의 안건을 정리해요.`): two results
  // in a row agree on it — translated (the scripted runtime's `[en] …`), dimmed under the provisional text.
  await expect
    .poll(async () => (await seen()).map((x) => x.text), { timeout: 60_000 })
    .toContain("[en] 회의 안건을 정리해요.");
  const drawn = (await seen()).find((x) => x.text === "[en] 회의 안건을 정리해요.")!;
  expect(drawn.label).toContain("(잠정)");
  expect(drawn.whiteSpace).toBe("pre-wrap");
  // The confirmed lines come with their own translations (the provisional sentence is never one of them).
  const done = panel.locator('[data-testid="meeting-translation"][data-state="done"]');
  await expect(done.first()).toContainText("[en] 가짜 받아쓰기", { timeout: 60_000 });
  for (const text of await panel.getByTestId("meeting-line").allInnerTexts())
    expect(text).not.toContain("회의 안건을 정리해요");
  // Never stored, never in the plain reads.
  const tr = await (await page.request.get(`/api/meetings/${id}/transcript`)).json();
  expect(JSON.stringify(tr)).not.toContain("회의 안건을 정리해요");
  expect(JSON.stringify(tr)).toContain("[en] 가짜 받아쓰기");
  const view = await (await page.request.get(`/api/meetings/${id}`)).json();
  expect(JSON.stringify(view)).not.toContain("회의 안건을 정리해요");
  // Stopped (one recording per server): no provisional line, no provisional translation left.
  const stop = await page.request.post(`/api/meetings/${id}/stop`, {
    data: { reason: "user" },
    headers: csrf(baseURL!),
  });
  expect(stop.status()).toBe(200);
  await expect(panel.getByTestId("meeting-status")).toHaveText("멈춤", { timeout: 20_000 });
  await expect(panel.getByTestId("meeting-provisional")).toHaveCount(0);
  await expect(panel.getByTestId("meeting-provisional-translation")).toHaveCount(0);
});
