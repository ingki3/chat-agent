import { createElement as h, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { environmentManager, focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  ComposeJob,
  MemoryProposal,
  ResearchJob,
  Schedule,
  ScheduleRun,
  VideoJob,
} from "@agentlee/shared";
import {
  ApiError,
  composeJobs,
  conversations,
  files,
  memoryProposals,
  research,
  schedules,
  settings,
  videoJobs,
} from "../src/api.js";
import { BigUploads, BigUploadsContext } from "../src/chat/big-upload.js";
import { ComposeCard } from "../src/chat/ComposeCard.js";
import { Outbox, OutboxContext } from "../src/chat/outbox.js";
import { ResearchCard } from "../src/chat/ResearchCard.js";
import { VideoCard } from "../src/chat/VideoCard.js";
import { MemoryCard } from "../src/instructions/MemoryCard.js";
import { ChatPage } from "../src/pages/ChatPage.js";
import { ScheduleDetailPage, SchedulesPage } from "../src/pages/SchedulesPage.js";
import { ScheduleCard } from "../src/schedules/ScheduleCard.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

/**
 * #499 review: the screens themselves — the real pages and cards on the page's cache, the API answered by fakes. What
 * was read stays through a later failure, whichever piece failed, with what is typed there; a refusal takes it away.
 */
vi.mock("../src/Shell.js", () => ({ TopBar: () => null }));
vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["convs"], ConvMenu: () => null }));
vi.mock("../src/chat/RuntimeChip.js", () => ({ RuntimeChip: () => null }));
vi.mock("../src/meeting/Meeting.js", () => ({ MeetingStart: () => null, MeetingPanel: () => null }));
vi.mock("../src/meeting/MeetingCard.js", () => ({
  MeetingMenuItem: () => null,
  MeetingOpen: () => null,
  useNoMeeting: () => null,
  useStartHere: () => false,
}));
vi.mock("../src/chat/stream.js", async (orig) => ({
  ...(await orig<object>()),
  useRunStream: () => ({ live: null, reconnect: () => {} }),
}));
vi.mock("../src/chat/scroll.js", async (orig) => ({
  ...(await orig<object>()),
  useStickToBottom: () => ({
    scroller: { current: null },
    content: { current: null },
    away: false,
    toBottom: () => {},
    release: () => {},
  }),
}));
vi.mock("../src/chat/first-display.js", async (orig) => ({
  ...(await orig<object>()),
  useFirstDisplay: () => true,
}));
vi.mock("../src/citations/ResearchToggle.js", () => ({ ResearchToggle: () => null }));
vi.mock("../src/citations/ReferencesExport.js", () => ({ ReferencesButton: () => null }));
vi.mock("../src/schedules/ScheduleForm.js", () => ({ ScheduleForm: () => null }));

const broken = new ApiError(502, "unknown");
const refused = new ApiError(403, "forbidden");
type Node = FakeElement & { kids: Node[]; nodeValue?: string };
let page: ReturnType<typeof stage> | undefined;
let big: BigUploads | undefined;
afterEach(() => {
  page?.unmount();
  page = undefined;
  big?.close();
  vi.restoreAllMocks();
});

/** `view` on a page of its own, at `path`: its text, its fields, its queries (read again once a millisecond later). */
async function show(view: ReactNode, path = "/") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1, staleTime: 5000 } } });
  const outbox = new Outbox("account");
  big = new BigUploads("account", { window: undefined, cache: qc });
  vi.spyOn(settings, "usableRuntimes").mockResolvedValue([] as never);
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  (FakeElement.prototype as unknown as { focus: () => void }).focus = () => {};
  page = stage(() =>
    h(
      MemoryRouter,
      { initialEntries: [path] },
      h(
        QueryClientProvider,
        { client: qc },
        h(OutboxContext.Provider, { value: outbox }, h(BigUploadsContext.Provider, { value: big! }, view)),
      ),
    ),
  );
  const doc = page.win.document as unknown as { createTextNode: (s: string) => unknown };
  doc.createTextNode = (s: string) =>
    Object.assign(new FakeElement("span", page!.win.document as never), { nodeType: 3, nodeValue: s });
  Object.assign(page.win, { location: { pathname: "/other" } });
  const tick = async () => {
    for (let i = 0; i < 4; i++) {
      await page!.caughtUp();
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
  const nodes = () => all(page!.box as unknown as Node);
  const text = () =>
    nodes()
      .map((n) => n.nodeValue ?? n.textContent)
      .join(" ");
  const field = (tag: "INPUT" | "TEXTAREA") => {
    const el = nodes().find((x) => x.nodeName === tag);
    const k = el && Object.keys(el).find((x) => x.startsWith("__reactProps"));
    return k === undefined
      ? undefined
      : (el as unknown as Record<string, { value: string; onChange: (e: object) => void }>)[k];
  };
  const type = async (tag: "INPUT" | "TEXTAREA", value: string) => {
    field(tag)!.onChange({ target: { value } });
    await tick();
  };
  /** Everything read again, as on a look back at the page. */
  const again = async () => {
    void qc.invalidateQueries();
    await tick();
  };
  const has = (id: string) => nodes().some((n) => n.attrs.get("data-testid") === id);
  await tick();
  return { qc, tick, text, field, type, again, has };
}
const held = <T>() => {
  let yes!: (v: T) => void;
  let no!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => ((yes = r), (no = j)));
  return { promise, yes, no };
};

/** The conversation page of C, its owner's or a reader's. */
function chat(owned: boolean) {
  const c = { id: "C", owned, title: "대화", runtime: "claude-code" } as never;
  const get = vi.spyOn(conversations, "get").mockResolvedValue(c);
  const messages = vi
    .spyOn(conversations, "messages")
    .mockResolvedValue({ items: [], nextBefore: null } as never);
  const active = vi.spyOn(conversations, "activeRun").mockResolvedValue(null as never);
  const list = vi.spyOn(files, "list").mockResolvedValue([]);
  const open = () => show(h(Routes, null, h(Route, { path: "/c/:id", element: h(ChatPage) })), "/c/C");
  return { c, get, messages, active, list, open };
}
const READ_FAILED = "메시지를 불러오지 못했어요.";

describe("the conversation (#499 review)", () => {
  it.each([true, false])(
    "a read refused late, after a newer one was read (owner: %s): what is typed stays, and one more read decides — refused: closed",
    async (owned) => {
      const { c, get, open } = chat(owned);
      const t = await open();
      const late = held<never>();
      get.mockImplementationOnce(() => late.promise);
      const read = () => void t.qc.invalidateQueries({ queryKey: ["conversation", "C"] });
      read();
      read();
      await t.tick();
      await t.type("TEXTAREA", "쓰던 글");
      const last = held<never>();
      get.mockImplementationOnce(() => last.promise);
      const before = get.mock.calls.length;
      late.no(refused);
      await t.tick();
      expect([t.field("TEXTAREA")?.value, get.mock.calls.length]).toEqual(["쓰던 글", before + 1]);
      last.yes(c);
      await t.tick();
      expect([t.field("TEXTAREA")?.value, get.mock.calls.length]).toEqual(["쓰던 글", before + 1]);
      get.mockRejectedValue(refused);
      read();
      await t.tick();
      expect([t.field("TEXTAREA"), t.text().includes("대화를 열 수 없어요")]).toEqual([undefined, true]);
    },
  );

  it("read at last while its messages' own last try is on its way, which then fails: they are read once more — no error left, the draft there", async () => {
    const { c, get, messages, open } = chat(true);
    get.mockRejectedValue(broken);
    const last = held<never>();
    messages.mockRejectedValueOnce(broken).mockImplementationOnce(() => last.promise);
    const t = await open();
    await t.type("TEXTAREA", "쓰던 글");
    expect(messages).toHaveBeenCalledTimes(2);
    get.mockResolvedValue(c);
    void t.qc.invalidateQueries({ queryKey: ["conversation", "C"] });
    await t.tick();
    expect(messages).toHaveBeenCalledTimes(2);
    last.no(broken);
    await t.tick();
    expect(messages).toHaveBeenCalledTimes(3);
    expect(t.text()).not.toContain(READ_FAILED);
    expect(t.field("TEXTAREA")?.value).toBe("쓰던 글");
  });

  it("…and the server fails them on: said so, not asked on and on; read whole at first: asked for once", async () => {
    const { c, get, messages, open } = chat(true);
    get.mockRejectedValueOnce(broken).mockRejectedValueOnce(broken).mockResolvedValue(c);
    messages.mockRejectedValue(broken);
    const t = await open();
    void t.qc.invalidateQueries({ queryKey: ["conversation", "C"] });
    await t.tick();
    await t.tick();
    expect(messages).toHaveBeenCalledTimes(4);
    expect(t.text()).toContain(READ_FAILED);
    page!.unmount();
    const whole = chat(true);
    whole.messages.mockClear();
    await whole.open();
    expect(whole.messages).toHaveBeenCalledTimes(1);
  });

  it("read at last: its reply on its way and its files, not read either, are read once more too", async () => {
    const { c, get, active, list, open } = chat(true);
    for (const read of [get, active, list]) read.mockRejectedValueOnce(broken).mockRejectedValueOnce(broken);
    const t = await open();
    const asked = () => [active.mock.calls.length, list.mock.calls.length];
    expect(asked()).toEqual([2, 2]);
    get.mockResolvedValue(c);
    void t.qc.invalidateQueries({ queryKey: ["conversation", "C"] });
    await t.tick();
    expect(asked()).toEqual([3, 3]);
  });
});

const schedule = {
  id: "S",
  name: "아침 예약",
  prompt: "할 일",
  timing: { type: "daily", time: "08:00" },
  timeZone: "Asia/Seoul",
  paused: false,
  notify: true,
  nextRunAt: null,
  settings: { runtime: "claude-code", model: "m", useShared: false },
  skills: [],
  conversationId: null,
  updatedAt: 1,
} as unknown as Schedule;
const run = {
  id: "R",
  scheduledAt: 1,
  trigger: "manual",
  status: "succeeded",
  errorCode: null,
  attempts: 1,
  costUsd: null,
  resultSavedAt: null,
} as unknown as ScheduleRun;
const job = {
  id: "J",
  conversationId: "C",
  messageId: "M",
  status: "clarifying",
  question: "질문",
  clarify: { question: "어느 쪽이에요?" },
  plan: null,
  questions: [],
  owned: true,
  version: 1,
} as unknown as ResearchJob;
const proposal = {
  id: "P",
  name: "제안한 예약",
  version: "1",
  status: "proposed",
  timing: { type: "daily", time: "08:00" },
  timeZone: "Asia/Seoul",
  next: [1],
  settings: null,
  prompt: "할 일",
  skills: [],
  notify: true,
} as unknown as ScheduleProposal;
type ScheduleProposal = Awaited<ReturnType<typeof schedules.proposal>>;
const video = {
  id: "V",
  status: "awaiting_approval",
  version: 1,
  prompt: "영상 설명",
  model: "m",
  durationSec: 5,
  askedSec: null,
  lengths: [],
  resolution: "720p",
  aspectRatio: null,
  audio: false,
  costUsd: null,
  estimateUsd: 1,
} as unknown as VideoJob;
const compose = {
  id: "K",
  status: "failed",
  version: 1,
  width: 0,
  height: 0,
  clips: 7,
  subtitles: false,
  errorCode: null,
} as unknown as ComposeJob;
const memory = {
  id: "G",
  origin: "chat",
  decisions: [],
} as unknown as MemoryProposal;

/** Each piece read on its own: its screen, its read, what it shows, what it says when it is refused. */
const PIECES = {
  "a schedule's runs": {
    view: h(Routes, null, h(Route, { path: "/schedules/:id", element: h(ScheduleDetailPage) })),
    path: "/schedules/S",
    api: () => (
      vi.spyOn(schedules, "get").mockResolvedValue(schedule),
      vi.spyOn(schedules, "runs").mockResolvedValue([run])
    ),
    shown: "schedule-run",
  },
  "the list of schedules": {
    view: h(SchedulesPage),
    path: "/schedules",
    api: () => vi.spyOn(schedules, "list").mockResolvedValue([schedule]),
    shown: "schedule-item",
  },
  "a 깊이 조사 card": {
    view: h(ResearchCard, { jobId: "J" }),
    path: "/",
    api: () => vi.spyOn(research, "get").mockResolvedValue(job),
    shown: "research-cancel",
  },
  "a schedule's card": {
    view: h(ScheduleCard, { id: "P" }),
    path: "/",
    api: () => vi.spyOn(schedules, "proposal").mockResolvedValue(proposal),
    shown: "schedule-card-timing",
  },
  "a video's card": {
    view: h(VideoCard, { jobId: "V" }),
    path: "/",
    api: () => vi.spyOn(videoJobs, "get").mockResolvedValue(video),
    shown: "video-card-status",
  },
  "a composed video's card": {
    view: h(ComposeCard, { jobId: "K" }),
    path: "/",
    api: () => vi.spyOn(composeJobs, "get").mockResolvedValue(compose),
    shown: "compose-card-status",
  },
  "a memory's card": {
    view: h(MemoryCard, { id: "G" }),
    path: "/",
    api: () => vi.spyOn(memoryProposals, "get").mockResolvedValue(memory),
    shown: "memory-card",
  },
};

describe("a piece read on its own (#499 review)", () => {
  it.each(Object.entries(PIECES))(
    "%s: stays through a later failure and says so until read again; its first read's failure or a refusal stands in its place, and no later failure brings it back",
    async (_name, { view, path, api, shown }) => {
      const read = api();
      const STALE = "part-read-failed";
      const t = await show(view, path);
      // (A memory's card names itself the same when it has nothing to show: told by its section, `mem-card-…`.)
      const there = () => t.has(shown) && !t.text().includes("불러오지 못했어요");
      expect([there(), t.has(STALE)]).toEqual([true, false]);
      const answer = read.getMockImplementation()!;
      read.mockRejectedValue(broken);
      await t.again();
      expect([there(), t.has(STALE)]).toEqual([true, true]);
      read.mockImplementation(answer as never);
      await t.again();
      expect([there(), t.has(STALE)]).toEqual([true, false]);
      for (const e of [refused, broken]) {
        read.mockRejectedValue(e);
        await t.again();
        expect([there(), t.has(STALE)]).toEqual([false, false]);
      }
      read.mockImplementation(answer as never);
      await t.again();
      expect([there(), t.has(STALE)]).toEqual([true, false]);
      page!.unmount();
      read.mockRejectedValue(broken);
      const first = await show(view, path);
      expect([first.has(shown) && !first.text().includes("불러오지 못했어요"), first.has(STALE)]).toEqual([
        false,
        false,
      ]);
    },
  );

  it("an answer being typed in a 깊이 조사 card stays through a failure of the card's read", async () => {
    const read = PIECES["a 깊이 조사 card"].api();
    const t = await show(PIECES["a 깊이 조사 card"].view);
    await t.type("INPUT", "쓰던 답");
    read.mockRejectedValue(broken);
    await t.again();
    expect(t.field("INPUT")?.value).toBe("쓰던 답");
  });
});

describe("a schedule's runs go by their own reads (#499 review 2)", () => {
  const { view, path, api, shown } = PIECES["a schedule's runs"];
  /** The page of a schedule; `one()`: the schedule read again, answered at once. */
  const opened = async (runs: ReturnType<typeof api>) => {
    const t = await show(view, path);
    const one = async () => {
      void t.qc.invalidateQueries({ queryKey: ["schedules", "one", "S"] });
      await t.tick();
    };
    runs.mockClear();
    return { ...t, one };
  };

  it.each(
    [refused, new ApiError(404, "not_found")].flatMap((no) => [
      [no.status, "first", no] as const,
      [no.status, "last", no] as const,
    ]),
  )("refused (%i), answered %s of the two: gone, asked for once", async (_status, when, no) => {
    const runs = api();
    const t = await opened(runs);
    const answers = [held<Schedule>(), held<ScheduleRun[]>()] as const;
    vi.mocked(schedules.get).mockImplementationOnce(() => answers[0].promise);
    runs.mockImplementationOnce(() => answers[1].promise);
    await t.again();
    const answer = [() => answers[0].yes(schedule), () => answers[1].no(no)];
    for (const come of when === "first" ? answer.reverse() : answer) {
      come();
      await t.tick();
    }
    expect([runs.mock.calls.length, t.has(shown), t.text().includes("아침 예약")]).toEqual([1, false, true]);
  });

  it("not read again: they stay and say so — the schedule read meanwhile asks for nothing more; read again: whole", async () => {
    const runs = api();
    const t = await opened(runs);
    runs.mockRejectedValue(broken);
    await t.again();
    await t.one();
    expect([runs.mock.calls.length, t.has(shown), t.has("part-read-failed")]).toEqual([2, true, true]);
    runs.mockResolvedValue([run]);
    await t.again();
    expect([runs.mock.calls.length, t.has(shown), t.has("part-read-failed")]).toEqual([3, true, false]);
  });

  it("never read: said so in their place, the schedule read meanwhile asks for nothing more; a look back at the page reads them", async () => {
    const runs = api().mockRejectedValue(broken);
    const t = await show(view, path);
    void t.qc.invalidateQueries({ queryKey: ["schedules", "one", "S"] });
    await t.tick();
    expect([runs.mock.calls.length, t.has(shown)]).toEqual([2, false]);
    runs.mockResolvedValue([run]);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await t.tick();
    focusManager.setFocused(undefined);
    expect([runs.mock.calls.length, t.has(shown)]).toEqual([3, true]);
  });

  it("not read again while a run is going: asked again by themselves 2 s later", async () => {
    // (Node is a server to the query library: it would set no timer.)
    environmentManager.setIsServer(() => false);
    onTestFinished(() => environmentManager.setIsServer(() => true));
    const runs = api().mockResolvedValue([{ ...run, status: "running" }]);
    const t = await opened(runs);
    runs.mockRejectedValueOnce(broken).mockRejectedValueOnce(broken).mockResolvedValue([run]);
    await t.again();
    expect([runs.mock.calls.length, t.has("part-read-failed")]).toEqual([2, true]);
    await vi.waitFor(() => expect(t.has("part-read-failed")).toBe(false), { timeout: 4000 });
    expect([runs.mock.calls.length, t.has(shown)]).toEqual([3, true]);
  });
});
