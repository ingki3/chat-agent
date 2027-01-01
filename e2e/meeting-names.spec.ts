import { expect, test, type Page, type Route } from "@playwright/test";
import type { MeetingTranscript, MeetingView } from "../packages/shared/src/index.js";
import { newConversation, SON, useAccount } from "./helpers.js";

/**
 * #660: correcting a meeting's speaker names, in the page at 1280 and 390 px. The page is the real one; the meeting is
 * the test's — its stream and its two writes are answered here, in the order each test needs (the real server's own
 * answers: `apps/server/test/meetings-names.test.ts`, and one save in `meeting.spec.ts`). Every name is invented.
 */
type Line = [speaker: number, text: string];
type Stream = { url: string; closed: boolean; fire: (type: string, data: unknown) => void };
type Kept = { __streams: Stream[] };

const WORDS: Line[] = [
  [0, "소리 잘 들리시나요?"],
  [0, "안녕하세요. 저는 홍길동입니다."],
  [
    1,
    "네, 잘 들려요. 오늘은 이사 날짜와 짐을 옮기는 순서를 먼저 정하고, 그다음에 누가 무엇을 맡을지 이야기하면 좋겠습니다.",
  ],
  [2, "좋습니다. 시작하죠."],
  [1, "그럼 날짜부터 볼까요?"],
];
const FAILED = "저장됐는지 확인하지 못했어요. 다시 눌러 주세요.";

async function openMeeting(page: Page, baseURL: string, first: Partial<MeetingView> = {}) {
  await useAccount(page, SON);
  const { id } = await newConversation(page.request, baseURL, "이름 고치기");
  let view: MeetingView = {
    conversationId: id,
    status: "done",
    startedAt: Date.now() - 60_000,
    endedAt: Date.now(),
    recordingEndedAt: Date.now(),
    recordedSeconds: 60,
    lengthFinal: true,
    expectedLastSeq: 1,
    pieces: { received: 1, done: 1, failed: 0, missing: 0, pending: 0, waiting: 0 },
    transcribedUntilMs: 60_000,
    version: 5,
    errorCode: null,
    finalPass: "final",
    minutes: { runId: null, artifactId: null, attempt: 0 },
    names: [],
    ...first,
  };
  let words = WORDS;
  const transcript = (): MeetingTranscript => ({
    version: view.version,
    pieces: [
      {
        seq: 1,
        status: "done",
        errorCode: null,
        segments: words.map(([speaker, text], i) => ({
          startMs: i * 5000,
          endMs: i * 5000 + 4000,
          speaker,
          text,
        })),
      },
    ],
  });
  await page.addInitScript((path) => {
    const w = window as unknown as Kept;
    w.__streams = [];
    const Native = window.EventSource;
    window.EventSource = new Proxy(Native, {
      construct(target, args: [string | URL, EventSourceInit?]) {
        if (new URL(String(args[0]), location.href).pathname !== path) return new target(...args);
        const on: Record<string, ((e: { data: string }) => void)[]> = {};
        const stream = {
          url: String(args[0]),
          closed: false,
          onerror: null,
          addEventListener: (type: string, fn: (e: { data: string }) => void) =>
            void (on[type] ??= []).push(fn),
          close: () => void (stream.closed = true),
          // A closed stream too: what was on its way when the page closed it.
          fire: (type: string, data: unknown) =>
            on[type]?.forEach((fn) => fn({ data: JSON.stringify(data) })),
        };
        w.__streams.push(stream);
        return stream;
      },
    });
  }, `/api/meetings/${id}/events`);
  await page.route(`**/api/conversations/${id}`, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), kind: "meeting" } });
  });
  const asked: { url: string; body: unknown; route: Route }[] = [];
  await page.route(`**/api/meetings/${id}/*`, (route) => {
    const r = route.request();
    asked.push({ url: new URL(r.url()).pathname.split("/").at(-1)!, body: r.postDataJSON(), route });
  });
  const streams = () => page.evaluate(() => (window as unknown as Kept).__streams.length);
  const h = {
    asked,
    streams,
    /** The meeting's state (and its words) at the server from now on. */
    set: (o: Partial<MeetingView>, w?: Line[]) => {
      view = { ...view, ...o };
      if (w) words = w;
      return view;
    },
    /** The n-th stream (1: the first) sends the state as it is now — and its end, as a meeting that is over does. */
    send: async (n: number, end = true) => {
      await expect.poll(streams).toBeGreaterThanOrEqual(n);
      await page.evaluate(
        ([i, snap, last]) => {
          const s = (window as unknown as Kept).__streams[i]!;
          s.fire("meeting", snap);
          if (last) s.fire("end", {});
        },
        [n - 1, { view, transcript: transcript() }, end] as const,
      );
    },
    refuse: (route: Route, error: string) => route.fulfill({ status: 409, json: { error } }),
    /** Stores what the request says and answers as the server does. */
    store: async (route: Route) => {
      const { speaker, name } = route.request().postDataJSON() as { speaker: number; name: string };
      view = {
        ...view,
        names: [...(view.names ?? []).filter((n) => n.speaker !== speaker), { speaker, name }],
      };
      await route.fulfill({ status: 204 });
    },
    next: async (n: number) => {
      await expect.poll(() => asked.length).toBe(n);
      return asked[n - 1]!;
    },
  };
  await page.goto(`/c/${id}`);
  await expect(page.getByTestId("meeting-panel")).toBeVisible();
  return h;
}

const ui = (page: Page) => {
  const panel = page.getByTestId("meeting-panel");
  const button = (name: string) => panel.getByRole("button", { name, exact: true });
  return {
    panel,
    open: button("이름 고치기"),
    shut: button("이름 고치기 닫기"),
    save: button("저장"),
    clear: button("이름 지우기"),
    fold: panel.getByTestId("meeting-fold"),
    retry: panel.getByTestId("meeting-retry"),
    remaking: panel.getByRole("status").filter({ hasText: "회의록을 다시 만들고 있어요" }),
    state: panel.getByTestId("meeting-status"),
    box: panel.getByRole("textbox"),
    alert: panel.getByRole("alert"),
    why: panel.getByText("이름 고치기를 닫으면 다시 만들 수 있어요."),
    names: panel.getByTestId("meeting-names"),
    row: (text: string) => panel.getByTestId("meeting-names").getByRole("listitem").filter({ hasText: text }),
    said: () => panel.locator(".meeting-line .meeting-speaker").allInnerTexts(),
  };
};
/** On a phone's width the list starts folded. */
const unfold = async (page: Page) => {
  const { fold } = ui(page);
  if ((await fold.getAttribute("aria-expanded")) === "false") await fold.click();
};
/** Nothing of the names is wider than the panel, and no two parts of a row are drawn over each other. */
async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  const over = await ui(page).names.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const parts = [...el.querySelectorAll("li, button, input, .meeting-first, .meeting-speaker, p")];
    const out = parts.filter((x) => {
      const r = x.getBoundingClientRect();
      return r.left < box.left - 1 || r.right > box.right + 1;
    });
    const leaves = parts.filter((x) => x.matches("button, input, .meeting-first, .meeting-speaker"));
    const hit = leaves.filter((a, i) =>
      leaves.slice(i + 1).some((b) => {
        const [r, s] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
        return (
          Math.min(r.right, s.right) - Math.max(r.left, s.left) > 1 &&
          Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top) > 1
        );
      }),
    );
    return [...out, ...hit].map((x) => x.textContent);
  });
  expect(over).toEqual([]);
}

/** The minutes are being made again: told in the button's place, inside the panel — no button, nothing of the failure. */
async function remakes(page: Page) {
  const u = ui(page);
  await expect(u.remaking).toBeVisible();
  await expect(u.retry).toHaveCount(0);
  await expect(u.panel).not.toContainText("회의록 실패");
  await expect(u.alert).toHaveCount(0);
  await expect(u.why).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  const [box, said] = [(await u.panel.boundingBox())!, (await u.remaking.boundingBox())!];
  expect(said.x).toBeGreaterThanOrEqual(box.x);
  expect(said.x + said.width).toBeLessThanOrEqual(box.x + box.width);
}

test.beforeEach(async ({ page }, info) => {
  await page.setViewportSize(
    info.project.name === "desktop" ? { width: 1280, height: 860 } : { width: 390, height: 844 },
  );
});

test("written, corrected, cleared: one request a save; the last translation before its answer takes nothing away (C9–C12)", async ({
  page,
  baseURL,
}) => {
  const h = await openMeeting(page, baseURL!, { names: [{ speaker: 0, name: "홍길동" }] });
  await h.send(1, false);
  await unfold(page);
  const u = ui(page);
  await expect(u.names).toContainText("홍길동 · 화자 1 [00:00]");
  expect(await u.said()).toEqual(["홍길동", "홍길동", "화자 2", "화자 3", "화자 2"]);
  await fits(page);
  await u.open.click();
  await expect(u.names.getByRole("listitem")).toHaveCount(3);
  await expect(u.row("화자 2")).toContainText("네, 잘 들려요.");
  await fits(page);
  await u.row("화자 2").getByRole("button", { name: "이름 적기" }).click();
  await fits(page);
  // Not a name: said so, nothing sent.
  await u.box.fill("가".repeat(31));
  await u.save.click();
  await expect(u.alert).toHaveText("이름은 30자까지, 글자와 숫자, 띄어쓰기, . - ' · 만 쓸 수 있어요.");
  await fits(page);
  expect(h.asked).toEqual([]);
  // Pressed twice: one request; the list cannot be folded, nor the place closed, until it is answered.
  // (Sent as it is stored: the run of spaces is one.)
  await u.box.fill(`김${" ".repeat(300)}서연`);
  await u.save.dblclick();
  const one = await h.next(1);
  expect([one.url, one.body]).toEqual(["names", { speaker: 1, name: "김 서연", version: 5 }]);
  await expect(u.fold).toBeDisabled();
  await expect(u.shut).toBeDisabled();
  // The last translation comes, and the stream's end, before the save is answered.
  h.set({ version: 6 });
  await h.send(1);
  await h.store(one.route);
  await expect(u.box).toHaveCount(0);
  await expect(u.shut).toBeEnabled();
  expect(await u.said()).toEqual(["홍길동", "홍길동", "화자 2", "화자 3", "화자 2"]);
  // Its answer is not shown: a stream of its own brings the state and the words; the earlier one's late state is dropped.
  await h.send(2);
  await expect.poll(u.said).toEqual(["홍길동", "홍길동", "김 서연", "화자 3", "김 서연"]);
  const names = h.set({}).names!;
  h.set({ names: [] });
  await h.send(1);
  h.set({ names });
  expect(await u.said()).toContain("김 서연");
  expect(h.asked).toHaveLength(1);
  // That stream has ended: the next save opens another, at the same version. A name written before is cleared.
  await u.row("홍길동").getByRole("button", { name: "고치기" }).click();
  await expect(u.box).toHaveValue("홍길동");
  await u.clear.click();
  const two = await h.next(2);
  expect(two.body).toEqual({ speaker: 0, name: "", version: 6 });
  await h.store(two.route);
  await h.send(3);
  await expect.poll(u.said).toEqual(["화자 1", "화자 1", "김 서연", "화자 3", "김 서연"]);
  await u.shut.click();
  await expect(u.names).toContainText("김 서연 · 화자 2 [00:10]");
  await expect(u.names).not.toContainText("화자 1");
  // Read again from the start: the same.
  await page.reload();
  await h.send(1);
  await unfold(page);
  await expect.poll(u.said).toEqual(["화자 1", "화자 1", "김 서연", "화자 3", "김 서연"]);
});

test("found names: (추정) on every line and in the list, at the line each is in; written over or cleared, no longer (C1, C6)", async ({
  page,
  baseURL,
}, info) => {
  const h = await openMeeting(page, baseURL!);
  h.set(
    {
      names: [
        { speaker: 0, name: "관장", foundMs: 5_000 },
        { speaker: 1, name: "김팀장", foundMs: 0 },
        { speaker: 2, name: "홍길동" },
      ],
    },
    [
      [
        0,
        "김팀장님, 안녕하세요? 오늘은 전시를 마친 뒤에 무엇부터 내릴지 정하고 차가 오는 시각을 맞추려고 합니다.",
      ],
      [1, "네, 잘 지내시죠 관장님."],
      [2, "저는 벽에 건 것부터 내리겠습니다."],
      [3, "차는 뒷문으로 옵니다."],
      [0, "좋습니다. 시작하죠."],
    ],
  );
  await h.send(1);
  await unfold(page);
  const u = ui(page);
  expect(await u.said()).toEqual(["관장(추정)", "김팀장(추정)", "홍길동", "화자 4", "관장(추정)"]);
  await expect(u.names).toContainText("관장(추정) · 화자 1 [00:05]");
  await expect(u.names).toContainText("김팀장(추정) · 화자 2 [00:00]");
  await expect(u.names).toContainText("홍길동 · 화자 3 [00:10]");
  await expect(u.names).toContainText("(추정)은 대화에서 찾은 이름이에요.");
  await fits(page);
  await u.panel.screenshot({ path: info.outputPath("found.png") });
  await u.open.click();
  await fits(page);
  await u.panel.screenshot({ path: info.outputPath("found-open.png") });
  // Kept as it is, it is the owner's from now on.
  await u.row("김팀장").getByRole("button", { name: "고치기" }).click();
  await expect(u.box).toHaveValue("김팀장");
  await fits(page);
  await u.save.click();
  const one = await h.next(1);
  expect(one.body).toEqual({ speaker: 1, name: "김팀장", version: 5 });
  await h.store(one.route);
  await h.send(2);
  await expect.poll(u.said).toEqual(["관장(추정)", "김팀장", "홍길동", "화자 4", "관장(추정)"]);
  await u.row("관장").getByRole("button", { name: "고치기" }).click();
  await u.clear.click();
  await h.store((await h.next(2)).route);
  await h.send(3);
  await expect.poll(u.said).toEqual(["화자 1", "김팀장", "홍길동", "화자 4", "화자 1"]);
  await expect(u.names).not.toContainText("추정");
});

test("a save that failed keeps what was written: no answer, words since changed, minutes being made elsewhere (C9, C12)", async ({
  page,
  baseURL,
}) => {
  const h = await openMeeting(page, baseURL!, { status: "failed", errorCode: "meeting_minutes_failed" });
  await h.send(1);
  await unfold(page);
  const u = ui(page);
  await u.open.click();
  await u.row("화자 2").getByRole("button", { name: "이름 적기" }).click();
  await u.box.fill("김서연");
  await u.save.click();
  await (await h.next(1)).route.abort();
  await expect(u.names.getByRole("alert")).toHaveText(FAILED);
  await expect(u.box).toHaveValue("김서연");
  await expect(u.fold).toBeEnabled();
  expect(await h.streams()).toBe(1);
  // Being made again in another window: said so, nothing read again, what was written stays.
  // (With little room, as with a phone's keyboard: the refusal is scrolled to.)
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 480 });
  await u.save.click();
  const second = await h.next(2);
  await u.box.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await h.refuse(second.route, "meeting_names_closed");
  await expect(u.names.getByRole("alert")).toHaveText("회의록을 다시 만드는 중이라 저장하지 못했어요.");
  // (All of it, but for a part of a pixel the scroll is rounded by.)
  await expect(u.names.getByRole("alert")).toBeInViewport({ ratio: 0.98 });
  await expect(u.box).toHaveValue("김서연");
  expect(await h.streams()).toBe(1);
  // The words changed since: the new ones come by themselves, and the same name is saved for them.
  await u.save.click();
  h.set({ version: 7 }, [WORDS[0]!, WORDS[1]!, [2, "바뀐 말입니다."], [1, "저도 좋아요."]]);
  await h.refuse((await h.next(3)).route, "meeting_names_stale");
  await expect(u.names.getByRole("alert")).toHaveText(
    "그사이 대본이 바뀌었어요. 누가 한 말인지 다시 보고 저장해 주세요.",
  );
  await h.send(2);
  await expect(u.panel).toContainText("바뀐 말입니다.");
  await expect(u.box).toHaveValue("김서연");
  await u.save.click();
  const last = await h.next(4);
  expect(last.body).toEqual({ speaker: 1, name: "김서연", version: 7 });
  await h.store(last.route);
  await h.send(3);
  await expect.poll(u.said).toEqual(["화자 1", "화자 1", "화자 3", "김서연"]);
});

test("a save never answered is given up on after 15 s (C12)", async ({ page, baseURL }) => {
  await page.clock.install();
  const h = await openMeeting(page, baseURL!);
  await h.send(1);
  await unfold(page);
  const u = ui(page);
  await u.open.click();
  await u.row("화자 2").getByRole("button", { name: "이름 적기" }).click();
  await u.box.fill("김서연");
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
  await u.save.click();
  await h.next(1);
  await page.clock.runFor(14_999);
  await expect(u.panel.getByRole("button", { name: "저장 중…" })).toBeDisabled();
  await expect(u.fold).toBeDisabled();
  await expect(u.alert).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(u.alert).toHaveText(FAILED);
  await expect(u.box).toHaveValue("김서연");
  await expect(u.fold).toBeEnabled();
  await expect(u.save).toBeEnabled();
  expect(h.asked).toHaveLength(1);
});

test("correcting names and making the minutes again wait for each other, and say so (C12)", async ({
  page,
  baseURL,
}) => {
  const h = await openMeeting(page, baseURL!, {
    status: "failed",
    errorCode: "meeting_minutes_failed",
    names: [{ speaker: 0, name: "홍길동" }],
  });
  await h.send(1);
  await unfold(page);
  const u = ui(page);
  await expect(u.retry).toBeEnabled();
  await expect(u.why).toHaveCount(0);
  // Open, nothing typed or sent yet: the minutes wait.
  await u.open.click();
  await expect(u.retry).toBeDisabled();
  await expect(u.why).toBeVisible();
  await fits(page);
  await u.shut.click();
  await expect(u.retry).toBeEnabled();
  // Folded away: closed too.
  await u.open.click();
  await u.fold.click();
  await expect(u.retry).toBeEnabled();
  await u.fold.click();
  await expect(u.open).toBeEnabled();
  // Asked for again: names wait — open again after a refusal (the meeting read anew), gone once the minutes are made.
  const wait = u.names.getByText("회의록을 다시 만드는 동안에는 고칠 수 없어요.");
  await u.retry.click();
  const one = await h.next(1);
  expect(one.url).toBe("minutes");
  await expect(u.open).toBeDisabled();
  await expect(wait).toBeVisible();
  await remakes(page);
  await fits(page);
  await h.refuse(one.route, "meeting_minutes_conflict");
  await expect(u.open).toBeEnabled();
  await expect(wait).toHaveCount(0);
  await expect(u.retry).toBeEnabled();
  await expect(u.remaking).toHaveCount(0);
  await expect(u.state).toHaveText("회의록 실패");
  await expect.poll(h.streams).toBe(2);
  await h.send(2, false);
  await u.retry.click();
  const two = await h.next(2);
  await expect(u.open).toBeDisabled();
  // The same attempt's failure comes once more, then the answer: older than it or not, the page cannot tell — locked
  // on, until the new connection tells of the next attempt.
  await h.send(2);
  const again = h.set({
    status: "finalizing",
    errorCode: null,
    minutes: { runId: null, artifactId: null, attempt: 1 },
  });
  await two.route.fulfill({ json: again });
  await expect.poll(h.streams).toBe(3);
  await remakes(page);
  await expect(u.open).toBeDisabled();
  await expect(wait).toBeVisible();
  await h.send(3, false);
  await expect(u.state).toHaveText("회의록 작성 대기(진행 중인 답변이 끝나면 시작)");
  await expect(u.remaking).toHaveCount(0);
  await expect(u.open).toHaveCount(0);
  await expect(u.retry).toHaveCount(0);
  await expect(u.names).toContainText("홍길동 · 화자 1");
  // That attempt failed too: both are there again.
  h.set({ status: "failed", errorCode: "meeting_minutes_failed" });
  await h.send(3);
  await expect(u.open).toBeEnabled();
  await expect(u.retry).toBeEnabled();
  // Nothing in between: the answer is the next attempt itself.
  await u.retry.click();
  const three = await h.next(3);
  expect(three.body).toEqual({ attempt: 1 });
  const last = h.set({
    status: "finalizing",
    errorCode: null,
    minutes: { runId: null, artifactId: null, attempt: 2 },
  });
  await three.route.fulfill({ json: last });
  await expect(u.open).toHaveCount(0);
  await expect(u.retry).toHaveCount(0);
});

test("the minutes made again with the list folded: told where the button was until the next attempt is shown (C12)", async ({
  page,
  baseURL,
}) => {
  const failed = { status: "failed", errorCode: "meeting_minutes_failed" } as const;
  const minutes = (attempt: number) => ({ runId: null, artifactId: null, attempt });
  const h = await openMeeting(page, baseURL!, failed);
  await h.send(1, false);
  const u = ui(page);
  if ((await u.fold.getAttribute("aria-expanded")) === "true") await u.fold.click();
  await expect(u.state).toHaveText("회의록 실패");
  await expect(u.alert).toHaveCount(1);
  await expect(u.remaking).toHaveCount(0);
  await u.retry.click();
  const one = await h.next(1);
  await remakes(page);
  // The same attempt's failure once more, before the answer.
  await h.send(1);
  const again = h.set({ status: "finalizing", errorCode: null, minutes: minutes(1) });
  await one.route.fulfill({ json: again });
  await expect.poll(h.streams).toBe(2);
  await remakes(page);
  await h.send(2, false);
  await expect(u.state).toHaveText("회의록 작성 대기(진행 중인 답변이 끝나면 시작)");
  await expect(u.remaking).toHaveCount(0);
  // That attempt failed too; asked again, and the stream tells of the next one and its failure before any answer.
  h.set(failed);
  await h.send(2, false);
  await u.retry.click();
  const two = await h.next(2);
  h.set({ minutes: minutes(2) });
  await h.send(2, false);
  await u.retry.click();
  const three = await h.next(3);
  expect([two.body, three.body]).toEqual([{ attempt: 1 }, { attempt: 2 }]);
  // The earlier request fails late: nothing of the one under way changes.
  const late = page.waitForResponse((r) => r.request() === two.route.request());
  await h.refuse(two.route, "meeting_minutes_conflict");
  await (await late).finished();
  await page.evaluate(() => new Promise((done) => setTimeout(done, 100)));
  await remakes(page);
  // Its own refusal: the button and the failure are back, and why.
  await h.refuse(three.route, "meeting_minutes_conflict");
  await expect(u.retry).toBeEnabled();
  await expect(u.remaking).toHaveCount(0);
  await expect(u.state).toHaveText("회의록 실패");
  await expect(u.alert).toHaveCount(2);
});

test("a state newer than the words shown: no written name on them and nothing to write until the new words come (C9)", async ({
  page,
  baseURL,
}) => {
  const h = await openMeeting(page, baseURL!, {
    status: "recording",
    endedAt: null,
    recordingEndedAt: null,
    finalPass: null,
    version: 3,
  });
  await h.send(1, false);
  await unfold(page);
  const u = ui(page);
  await expect(u.panel.getByTestId("meeting-line")).toHaveCount(5);
  await expect(u.open).toHaveCount(0);
  // Another window ended it and wrote a name; this one's 녹음 중단 is answered with that state, beside its older words.
  const over = h.set({
    status: "done",
    endedAt: Date.now(),
    recordingEndedAt: Date.now(),
    finalPass: "final",
    version: 5,
    names: [{ speaker: 1, name: "김서연" }],
  });
  await u.panel.getByTestId("meeting-stop").click();
  await (await h.next(1)).route.fulfill({ json: over });
  await expect(u.panel.getByTestId("meeting-status")).toHaveText("완료");
  expect(await u.said()).toEqual(["화자 1", "화자 1", "화자 2", "화자 3", "화자 2"]);
  await expect(u.open).toHaveCount(0);
  h.set({}, [WORDS[0]!, WORDS[1]!, [2, WORDS[2]![1]], [1, WORDS[3]![1]], [2, WORDS[4]![1]]]);
  await h.send(1);
  await expect.poll(u.said).toEqual(["화자 1", "화자 1", "화자 3", "김서연", "화자 3"]);
  await expect(u.open).toBeVisible();
});

test("the stop's and the translation's answers come last, after a name was saved: dropped, the name stays (C9, C10)", async ({
  page,
  baseURL,
}) => {
  const translation = {
    available: true,
    reason: null,
    sourceLang: "ko",
    targetLang: null,
    active: false,
    halted: null,
  } as const;
  const h = await openMeeting(page, baseURL!, {
    status: "recording",
    endedAt: null,
    recordingEndedAt: null,
    finalPass: null,
    translation,
  });
  await h.send(1, false);
  await unfold(page);
  const u = ui(page);
  await u.panel.getByTestId("meeting-translation-target").selectOption("en");
  const first = await h.next(1);
  const recording = h.set({});
  await u.panel.getByTestId("meeting-stop").click();
  const second = await h.next(2);
  expect([first.url, second.url]).toEqual(["translation", "stop"]);
  // The stream tells of the stop (and ends) before either is answered; then a name is saved and read again.
  const stopped = h.set({ status: "stopped", endedAt: Date.now(), recordingEndedAt: Date.now() });
  await h.send(1);
  await u.open.click();
  await u.row("화자 2").getByRole("button", { name: "이름 적기" }).click();
  await u.box.fill("김서연");
  await u.save.click();
  await h.store((await h.next(3)).route);
  await h.send(2);
  const names = ["화자 1", "화자 1", "김서연", "화자 3", "김서연"];
  await expect.poll(u.said).toEqual(names);
  for (const [late, json] of [
    [second, stopped],
    [first, recording],
  ] as const) {
    const answered = page.waitForResponse((r) => r.url().endsWith(`/${late.url}`));
    await late.route.fulfill({ json });
    await (await answered).finished();
    // (Long enough for the page to have taken it in.)
    await page.evaluate(() => new Promise((ok) => setTimeout(ok, 300)));
    expect(await u.said()).toEqual(names);
    await expect(u.panel.getByTestId("meeting-status")).toHaveText("멈춤");
  }
});
