import { createElement as h, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  MemoryDecision,
  MemoryDecisionStatus,
  MemoryProposal,
  MyDreaming,
  ScheduleProposal,
  VideoJob,
} from "@agentlee/shared";
import {
  ApiError,
  dreaming,
  memoryProposalKey,
  memoryProposals,
  ResponseReadError,
  schedules,
  videoJobs,
} from "../src/api.js";
import { VideoCard } from "../src/chat/VideoCard.js";
import { DreamingPanel } from "../src/instructions/DreamingPanel.js";
import { MemoryCard } from "../src/instructions/MemoryCard.js";
import { proposalKey, ScheduleCard } from "../src/schedules/ScheduleCard.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

/**
 * What was pressed on a card and did not end well (#725 K2): refused, its answer lost, pressed again — the card shows
 * what it is now. The real cards on the page's cache, the API answered by fakes.
 */
type Node = FakeElement & { kids: Node[]; nodeValue?: string };
let page: ReturnType<typeof stage> | undefined;
afterEach(() => {
  page?.unmount();
  page = undefined;
  vi.restoreAllMocks();
});

const newCache = () =>
  new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1, staleTime: 5000 } } });
/** `view` on a page of its own: its text, a button pressed by its words, everything read again. */
async function show(view: ReactNode, qc = newCache()) {
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  const mine = (page = stage(() => h(MemoryRouter, null, h(QueryClientProvider, { client: qc }, view))));
  const doc = mine.win.document as unknown as { createTextNode: (s: string) => unknown };
  doc.createTextNode = (s: string) =>
    Object.assign(new FakeElement("span", mine.win.document as never), { nodeType: 3, nodeValue: s });
  Object.assign(mine.win, { location: { pathname: "/other" } });
  const tick = async () => {
    for (let i = 0; i < 4; i++) {
      await mine.caughtUp();
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
  const nodes = () => all(mine.box as unknown as Node);
  const words = (n: Node) =>
    all(n)
      .map((x) => x.nodeValue ?? x.textContent)
      .join("");
  const text = () => words(mine.box as unknown as Node);
  /** A button by its words, or a choice of the page's one list by its own. */
  const press = async (name: string) => {
    const choice = nodes().find((x) => x.nodeName === "OPTION" && words(x) === name);
    const el = nodes().find(
      (x) => x.nodeName === (choice ? "SELECT" : "BUTTON") && (choice || words(x) === name),
    );
    const propsOf = (n: Node | undefined) => {
      const k = n && Object.keys(n).find((x) => x.startsWith("__reactProps"));
      if (!k) throw new Error(`no button: ${name}`);
      return (n as unknown as Record<string, Record<string, unknown>>)[k]!;
    };
    const props = propsOf(el);
    if (props.disabled) throw new Error(`locked: ${name}`);
    if (choice)
      (props.onChange as (e: unknown) => void)({ target: { value: String(propsOf(choice).value) } });
    else (props.onClick as () => void)();
    await tick();
  };
  /** The page's one picture: loaded, or not (`onLoad`, `onError`). */
  const image = async (event: "onLoad" | "onError") => {
    const el = nodes().find((x) => x.nodeName === "IMG")!;
    const k = Object.keys(el).find((x) => x.startsWith("__reactProps"))!;
    (el as unknown as Record<string, Record<string, () => void>>)[k]![event]!();
    await tick();
  };
  const again = async () => {
    void qc.invalidateQueries();
    await tick();
  };
  const has = (id: string) => nodes().some((n) => n.attrs.get("data-testid") === id);
  await tick();
  return { qc, tick, text, press, image, again, has };
}
const held = <T>() => {
  let yes!: (v: T) => void;
  let no!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => ((yes = r), (no = j)));
  return { promise, yes, no };
};

const proposal = (over: Partial<ScheduleProposal> = {}): ScheduleProposal => ({
  id: "P",
  status: "proposed",
  name: "제안한 예약",
  prompt: "할 일",
  timing: { type: "daily", time: "08:00" },
  timeZone: "Asia/Seoul",
  skills: [],
  notify: true,
  settings: null,
  next: [1],
  scheduleId: null,
  createdAt: 1,
  version: "v1",
  ...over,
});
const decision = (index: number, status: MemoryDecisionStatus): MemoryDecision => ({
  index,
  doc: "memory",
  action: "add",
  text: `기억할 글 ${index}`,
  before: null,
  sensitive: false,
  status,
});
const memory = (statuses: MemoryDecisionStatus[], over: Partial<MemoryProposal> = {}): MemoryProposal => ({
  id: "G",
  conversationId: "C",
  origin: "tool",
  mode: "review",
  forced: null,
  decisions: statuses.map((s, i) => decision(i, s)),
  canUndo: statuses.includes("applied"),
  createdAt: 1,
  ...over,
});
const video = (over: Partial<VideoJob> = {}): VideoJob => ({
  id: "V",
  conversationId: "C",
  messageId: "M",
  status: "awaiting_approval",
  model: "m",
  prompt: "영상 설명",
  durationSec: 5,
  askedSec: null,
  lengths: [],
  resolution: "720p",
  aspectRatio: null,
  audio: false,
  firstFrameFileId: null,
  estimateUsd: 1,
  costUsd: null,
  progress: null,
  errorCode: null,
  file: null,
  version: 1,
  createdAt: 1,
  approvedAt: null,
  deadlineAt: null,
  endedAt: null,
  expiresAt: 2,
  ...over,
});

/** What a press is, on which card: the card before it and after it was done, as the server says it. */
interface Press {
  view: ReactNode;
  key: readonly unknown[];
  button: string;
  read: () => { mockResolvedValue: (v: never) => unknown };
  act: () => { mockResolvedValue: (v: never) => unknown };
  /** The act's own answer to a card. */
  answer?: (card: unknown) => unknown;
  before: unknown;
  after: unknown;
  /** Words on the card only then. */
  was: string;
  now: string;
  /** What is always on the card (gone with it). */
  words: string;
  /** A refusal that brings the card as it is now, and one that does not. */
  withCard: ApiError;
  noCard: ApiError;
  error: string;
}
const SCHEDULE = {
  view: h(ScheduleCard, { id: "P" }),
  key: proposalKey("P"),
  read: () => vi.spyOn(schedules, "proposal"),
  before: proposal(),
  was: "확인 필요",
  words: "할 일",
  error: "schedule-card-error",
};
const MEMORY = {
  view: h(MemoryCard, { id: "G" }),
  key: memoryProposalKey("G"),
  read: () => vi.spyOn(memoryProposals, "get"),
  before: memory(["pending"]),
  was: "확인 필요",
  words: "기억할 글 0",
  error: "memory-card-error",
  noCard: new ApiError(400, "invalid_request"),
};
const VIDEO = {
  view: h(VideoCard, { jobId: "V" }),
  key: ["video-job", "V"],
  read: () => vi.spyOn(videoJobs, "get"),
  before: video(),
  was: "승인을 기다려요",
  words: "영상 설명",
  error: "video-card-error",
  withCard: new ApiError(409, "video_job_expired", {
    error: "video_job_expired",
    job: video({ status: "expired", version: 2 }),
  }),
  noCard: new ApiError(503, "video_key_unavailable", { error: "video_key_unavailable" }),
};
/** A card with lengths to choose from (#772): 4 s were asked for. */
const LENGTHS = {
  askedSec: 4,
  estimateUsd: 5,
  lengths: [5, 8].map((n) => ({ durationSec: n, estimateUsd: n })),
};
const costs = (n: number) => `예상 최대 비용최대 $${n}.00`;
const closedWith = (card: MemoryProposal) =>
  new ApiError(409, "proposal_closed", { error: "proposal_closed", proposal: card });
const MADE = proposal({ status: "confirmed", scheduleId: "S" });
const PRESSES: Record<string, Press> = {
  "예약 만들기": {
    ...SCHEDULE,
    button: "예약 만들기",
    act: () => vi.spyOn(schedules, "confirm"),
    answer: (p) => ({ proposal: p, schedule: {} }),
    after: MADE,
    now: "만들었어요",
    withCard: new ApiError(409, "proposal_changed", {
      error: "proposal_changed",
      proposal: proposal({ version: "v2" }),
    }),
    noCard: new ApiError(409, "proposal_gone", { error: "proposal_gone" }),
  },
  "예약 취소": {
    ...SCHEDULE,
    button: "취소",
    act: () => vi.spyOn(schedules, "dismiss"),
    after: proposal({ status: "dismissed" }),
    now: "취소함",
    // (Its refusals never bring the card.)
    withCard: new ApiError(409, "proposal_confirmed"),
    noCard: new ApiError(409, "proposal_confirmed", { error: "proposal_confirmed" }),
  },
  "기억 반영": {
    ...MEMORY,
    button: "반영",
    act: () => vi.spyOn(memoryProposals, "accept"),
    after: memory(["accepted"]),
    now: "반영됨",
    withCard: closedWith(memory(["rejected"])),
  },
  "기억 거절": {
    ...MEMORY,
    button: "거절",
    act: () => vi.spyOn(memoryProposals, "reject"),
    after: memory(["rejected"]),
    now: "거절됨",
    withCard: closedWith(memory(["accepted"])),
  },
  "기억 모두 반영": {
    ...MEMORY,
    button: "모두 반영",
    before: memory(["pending", "pending"]),
    act: () => vi.spyOn(memoryProposals, "accept"),
    after: memory(["accepted", "accepted"]),
    now: "반영됨",
    withCard: closedWith(memory(["rejected", "rejected"])),
  },
  "기억 되돌리기": {
    ...MEMORY,
    button: "되돌리기",
    before: memory(["applied"]),
    was: "되돌리기",
    act: () => vi.spyOn(memoryProposals, "undo"),
    after: memory(["undone"]),
    now: "되돌림",
    withCard: new ApiError(409, "undo_unavailable", {
      error: "undo_unavailable",
      proposal: memory(["applied"], { canUndo: false }),
    }),
  },
  "영상 승인": {
    ...VIDEO,
    button: "승인하고 만들기",
    act: () => vi.spyOn(videoJobs, "approve"),
    after: video({ status: "pending", version: 2 }),
    now: "차례를 기다리는 중이에요",
  },
  "영상 닫기": {
    ...VIDEO,
    button: "닫기",
    act: () => vi.spyOn(videoJobs, "dismiss"),
    after: video({ status: "dismissed", version: 2 }),
    now: "닫았어요",
  },
  "영상 길이": {
    ...VIDEO,
    button: "8초 · 최대 $8.00",
    before: video(LENGTHS),
    was: costs(5),
    act: () => vi.spyOn(videoJobs, "setLength"),
    after: video({ ...LENGTHS, askedSec: null, durationSec: 8, estimateUsd: 8, version: 2 }),
    now: costs(8),
  },
};
// React DOM reads a <select>'s options; the fake page's have none.
Object.assign(FakeElement.prototype, { options: [] });
const LOST = "서버에 연결하지 못했어요.";
const STALE = "part-read-failed";
const DELETED = "지워져";
const lost = () => new TypeError("Failed to fetch");
/** The server's own word that the card is not there, or not for this account (`isClosed`). */
const CLOSED = [new ApiError(403, "forbidden"), new ApiError(404, "not_found")] as const;

/** The card of a press before it, its read and its act as fakes to answer. */
async function opened(p: Press, qc?: QueryClient) {
  const read = p.read() as unknown as ReturnType<typeof vi.fn>;
  const act = p.act() as unknown as ReturnType<typeof vi.fn>;
  read.mockResolvedValue(p.before);
  const t = await show(p.view, qc);
  expect(t.text()).toContain(p.was);
  read.mockClear();
  const answer = (card: unknown) => (p.answer ? p.answer(card) : card);
  /** Read again, held until it is let go. */
  const readHeld = () => {
    const r = held<unknown>();
    read.mockImplementationOnce(() => r.promise);
    return r;
  };
  return { ...t, read, act, answer, readHeld };
}

describe("a press on a card that did not end well (#725)", () => {
  it.each(Object.entries(PRESSES))(
    "%s: done, its answer lost — read again, the card shows it done and nothing of the connection",
    async (_name, p) => {
      const t = await opened(p);
      t.act.mockRejectedValue(lost());
      t.read.mockResolvedValue(p.after);
      await t.press(p.button);
      expect(t.read).toHaveBeenCalledTimes(1);
      expect(t.text()).toContain(p.now);
      expect([t.text().includes(LOST), t.has(p.error)]).toEqual([false, false]);
    },
  );

  it.each(Object.entries(PRESSES))(
    "%s: its answer lost and the card as it was — said so until a read shows it done",
    async (_name, p) => {
      const t = await opened(p);
      t.act.mockRejectedValue(lost());
      await t.press(p.button);
      expect([t.text().includes(p.was), t.text().includes(LOST)]).toEqual([true, true]);
      await t.again();
      expect(t.text()).toContain(LOST);
      t.read.mockResolvedValue(p.after);
      await t.again();
      expect([t.text().includes(p.now), t.text().includes(LOST)]).toEqual([true, false]);
    },
  );

  it.each(Object.entries(PRESSES))(
    "%s: its answer lost and not read again either — the card stays, both are said, and pressed again it is done",
    async (_name, p) => {
      const t = await opened(p);
      t.act.mockRejectedValueOnce(lost());
      t.read.mockRejectedValue(new ApiError(502, "unknown"));
      await t.press(p.button);
      expect([t.text().includes(p.was), t.text().includes(LOST), t.has(STALE)]).toEqual([true, true, true]);
      t.act.mockResolvedValueOnce(t.answer(p.after));
      await t.press(p.button);
      expect([t.text().includes(p.now), t.text().includes(LOST), t.has(STALE)]).toEqual([true, false, false]);
    },
  );

  it.each([
    ["no answer", lost()],
    ["one that cannot be read", new ResponseReadError("json", "unknown")],
    ["a page of something in front of the server", new ApiError(504, "unknown", {})],
    ["an error the server did not expect", new ApiError(500, "internal_error")],
  ])("lost: %s — gone from the card once it changed, on every one of them", async (_name, e) => {
    for (const p of Object.values(PRESSES)) {
      const t = await opened(p);
      t.act.mockRejectedValue(e);
      await t.press(p.button);
      expect(t.has(p.error)).toBe(true);
      t.read.mockResolvedValue(p.after);
      await t.again();
      expect([t.text().includes(p.now), t.has(p.error)]).toEqual([true, false]);
      page!.unmount();
      vi.restoreAllMocks();
    }
  });

  it.each(Object.entries(PRESSES))(
    "%s: refused without the card — read again once, the reason there until the next press though the card changed",
    async (_name, p) => {
      const t = await opened(p);
      t.act.mockRejectedValueOnce(p.noCard);
      await t.press(p.button);
      expect(t.read).toHaveBeenCalledTimes(1);
      expect([t.text().includes(p.was), t.has(p.error)]).toEqual([true, true]);
      t.act.mockImplementationOnce(() => new Promise(() => {}));
      await t.press(p.button);
      expect(t.has(p.error)).toBe(false);
      page!.unmount();
      const u = await opened(p);
      u.act.mockRejectedValueOnce(p.noCard);
      u.read.mockResolvedValue(p.after);
      await u.press(p.button);
      await u.again();
      expect([u.text().includes(p.now), u.has(p.error)]).toEqual([true, true]);
    },
  );

  it.each(Object.entries(PRESSES).filter(([, p]) => p.withCard.body))(
    "%s: refused with the card as it is now — that card, not one more read",
    async (_name, p) => {
      const t = await opened(p);
      t.act.mockRejectedValueOnce(p.withCard);
      await t.press(p.button);
      expect(t.read).not.toHaveBeenCalled();
      const body = p.withCard.body as { proposal?: unknown; job?: unknown };
      expect(t.qc.getQueryData(p.key)).toEqual(body.proposal ?? body.job);
    },
  );

  it.each(Object.entries(PRESSES))(
    "%s: a read begun before the press answers after it, with the card as it was — what the press said stays",
    async (_name, p) => {
      const t = await opened(p);
      const late = t.readHeld();
      await t.again();
      t.act.mockResolvedValueOnce(t.answer(p.after));
      await t.press(p.button);
      late.yes(p.before);
      await t.tick();
      expect(t.text()).toContain(p.now);
      expect(t.qc.getQueryData(p.key)).toEqual(p.after);
    },
  );

  it.each(Object.entries(PRESSES))(
    "%s: pressed again while it is read again — that read's late answer does not cover the new one",
    async (_name, p) => {
      const t = await opened(p);
      const late = t.readHeld();
      t.act.mockRejectedValueOnce(lost()).mockResolvedValueOnce(t.answer(p.after));
      await t.press(p.button);
      await t.press(p.button);
      late.yes(p.before);
      await t.tick();
      expect([t.text().includes(p.now), t.text().includes(LOST)]).toEqual([true, false]);
      expect(t.qc.getQueryData(p.key)).toEqual(p.after);
    },
  );

  it.each(Object.entries(PRESSES).flatMap(([name, p]) => CLOSED.map((e) => [name, e.status, p, e] as const)))(
    "%s: its answer lost, and read again it is closed (%i) — its words go",
    async (_name, _status, p, e) => {
      const t = await opened(p);
      t.act.mockRejectedValue(lost());
      t.read.mockRejectedValue(e);
      await t.press(p.button);
      expect([t.text().includes(p.words), t.text().includes(LOST)]).toEqual([false, false]);
      expect(t.qc.getQueryData(p.key)).toBeUndefined();
    },
  );

  it.each(
    Object.entries(PRESSES).flatMap(([name, p]) =>
      [404, 403, 502, 504].map((status) => [name, status, p] as const),
    ),
  )(
    "%s: answered by something in front of the server (%i), its read too — the card stays, never said to be deleted",
    async (_name, status, p) => {
      const t = await opened(p);
      const e = new ApiError(status, "unknown", {});
      t.act.mockRejectedValue(e);
      t.read.mockRejectedValue(e);
      await t.press(p.button);
      expect(t.read).toHaveBeenCalled();
      expect([t.text().includes(p.words), t.text().includes(p.was), t.text().includes(DELETED)]).toEqual([
        true,
        true,
        false,
      ]);
      expect([t.has(p.error), t.has(STALE)]).toEqual([true, true]);
      t.read.mockResolvedValue(p.after);
      await t.again();
      expect([t.text().includes(p.now), t.has(p.error), t.has(STALE)]).toEqual([true, false, false]);
    },
  );

  it.each(Object.entries(PRESSES).flatMap(([name, p]) => CLOSED.map((e) => [name, e.status, p, e] as const)))(
    "%s: refused as closed (%i) — the card is closed at once",
    async (_name, _status, p, e) => {
      const t = await opened(p);
      t.act.mockRejectedValue(e);
      t.read.mockRejectedValue(new ApiError(502, "unknown"));
      await t.press(p.button);
      const gone = () => [t.text().includes(p.words), t.text().includes(p.was), t.qc.getQueryData(p.key)];
      expect(t.read).not.toHaveBeenCalled();
      expect(gone()).toEqual([false, false, undefined]);
      await t.again();
      expect(t.read).toHaveBeenCalled();
      expect(gone()).toEqual([false, false, undefined]);
    },
  );

  it.each(Object.entries(PRESSES))(
    "%s: refused as closed while it is read — the card is closed",
    async (_name, p) => {
      const t = await opened(p);
      const answer = held<never>();
      t.act.mockImplementationOnce(() => answer.promise);
      await t.press(p.button);
      const late = t.readHeld();
      await t.again();
      expect(t.read).toHaveBeenCalledTimes(1);
      answer.no(CLOSED[1]);
      await t.tick();
      late.yes(p.before);
      await t.tick();
      expect([t.text().includes(p.words), t.qc.getQueryData(p.key)]).toEqual([false, undefined]);
    },
  );

  it.each(Object.entries(PRESSES))(
    "%s: left before its answer, which is lost — come back to, the card is read anew and says nothing of before",
    async (_name, p) => {
      const t = await opened(p);
      const answer = held<never>();
      t.act.mockImplementationOnce(() => answer.promise);
      await t.press(p.button);
      page!.unmount();
      answer.no(lost());
      await new Promise((r) => setTimeout(r, 10));
      expect(t.read).not.toHaveBeenCalled();
      t.read.mockResolvedValue(p.after);
      const back = await show(p.view, t.qc);
      expect(t.read).toHaveBeenCalledTimes(1);
      expect([back.text().includes(p.now), back.text().includes(LOST)]).toEqual([true, false]);
    },
  );
});

describe("…each card's own (#725)", () => {
  it("예약: made on another screen, 취소 here is refused — the card shows it made", async () => {
    const p = PRESSES["예약 취소"]!;
    const t = await opened(p);
    t.read.mockResolvedValue(MADE);
    t.act.mockRejectedValue(p.noCard);
    await t.press(p.button);
    expect(t.text()).toContain("만들었어요");
    expect(t.text()).toContain("이미 만든 예약이에요.");
    expect(t.text()).not.toContain("확인 필요");
  });

  it("예약, 영상: the same status under another number is another card — the lost answer is not said of it", async () => {
    for (const [name, next] of [
      ["예약 만들기", proposal({ version: "v2" })],
      ["예약 취소", proposal({ version: "v2" })],
      ["영상 승인", video({ version: 2 })],
      ["영상 닫기", video({ version: 2 })],
    ] as const) {
      const p = PRESSES[name]!;
      const t = await opened(p);
      t.act.mockRejectedValue(lost());
      await t.press(p.button);
      expect(t.text(), name).toContain(LOST);
      t.read.mockResolvedValue(next);
      await t.again();
      expect([t.text().includes(p.was), t.text().includes(LOST)], name).toEqual([true, false]);
      page!.unmount();
      vi.restoreAllMocks();
    }
  });

  it("영상: another length chosen — its bound shows at once, 승인 and 닫기 wait until it is saved; then the next version goes", async () => {
    const p = PRESSES["영상 길이"]!;
    const t = await opened(p);
    const ASKED = "4초를 부탁했지만";
    expect(t.text()).toContain(ASKED);
    const answer = held<unknown>();
    t.act.mockImplementationOnce(() => answer.promise);
    await t.press(p.button);
    expect([t.text().includes(p.now), t.text().includes(p.was)]).toEqual([true, false]);
    for (const b of ["승인하고 만들기", "닫기"]) await expect(t.press(b)).rejects.toThrow("locked");
    await t.press("5초 · 최대 $5.00");
    expect(t.act.mock.calls).toEqual([["V", 1, 8]]);
    answer.yes(p.after);
    await t.tick();
    expect([t.text().includes(p.now), t.text().includes(ASKED)]).toEqual([true, false]);
    const approve = vi.spyOn(videoJobs, "approve").mockImplementation(() => new Promise(() => {}));
    await t.press("승인하고 만들기");
    expect(approve.mock.calls).toEqual([["V", p.after]]);
    // (Nor can it be changed while an approval is under way.)
    await expect(t.press(p.button)).rejects.toThrow("locked");
  });

  it("영상: no choice on a card without lengths or one that no longer waits; what was asked is said only while it waits", async () => {
    for (const before of [video(), video({ ...LENGTHS, status: "expired" })]) {
      const t = await opened({ ...PRESSES["영상 승인"]!, was: "길이5초해상도", before });
      expect([t.has("video-card-length"), t.has("video-card-asked")]).toEqual([false, false]);
      page!.unmount();
      vi.restoreAllMocks();
    }
  });

  it("영상: asked again with a list that has the length asked for by now: what it says is of when the card was made", async () => {
    const again = video({ ...LENGTHS, lengths: [4, 5].map((n) => ({ durationSec: n, estimateUsd: n })) });
    const t = await opened({ ...PRESSES["영상 승인"]!, was: "5초 · 최대 $5.00", before: again });
    expect(t.text()).toContain("4초 · 최대 $4.00");
    expect(t.text()).toContain(
      "4초를 부탁했지만 카드를 만들 때 이 모델로 만들 수 없는 길이여서 5초로 맞췄어요.",
    );
  });

  it("영상 with a picture: 승인 waits until the picture is on show, and says why; 닫기 does not wait", async () => {
    const before = video({ firstFrameFileId: "F" });
    const p = { ...PRESSES["영상 승인"]!, before };
    const t = await opened(p);
    t.act.mockResolvedValue(video({ status: "pending", version: 2, firstFrameFileId: "F" }));
    expect(t.text()).toContain("그림이 보이면 승인할 수 있어요.");
    await expect(t.press(p.button)).rejects.toThrow("locked");
    await t.image("onError");
    expect(t.text()).toContain("그림을 불러오지 못했어요. 그림이 보여야 승인할 수 있어요.");
    await expect(t.press(p.button)).rejects.toThrow("locked");
    const dismiss = vi
      .spyOn(videoJobs, "dismiss")
      .mockRejectedValue(new ApiError(503, "video_recovering", {}));
    await t.press("닫기");
    expect(dismiss).toHaveBeenCalledWith("V", 1);
    await t.press("다시 불러오기");
    await expect(t.press(p.button)).rejects.toThrow("locked");
    await t.image("onLoad");
    expect(t.text()).toContain("이 그림에서 시작해요. 승인하면 그림도 영상 모델에 보내요.");
    await t.press(p.button);
    // The card as pressed: its version and its picture.
    expect(t.act.mock.calls).toEqual([["V", before]]);
    expect(t.text()).toContain(p.now);
  });

  it("영상 with a picture, done: the picture gone — one line in its place, nothing of an approval", async () => {
    const t = await opened({
      ...PRESSES["영상 승인"]!,
      was: "완성됐어요",
      before: video({ status: "done", firstFrameFileId: "F" }),
    });
    await t.image("onError");
    expect(t.text()).toContain("그림을 불러오지 못했어요.");
    expect(t.text()).not.toContain("승인할 수 있어요");
  });

  it("영상: its model's choices changed — only a card with a picture speaks of the picture", async () => {
    const ended = { status: "expired", errorCode: "video_options_changed" } as const;
    for (const [firstFrameFileId, words] of [
      [null, "모델이 이 길이·해상도·화면비를 더 지원하지 않거나"],
      ["F", "모델이 이 길이·해상도·화면비나 첫 장면 그림을 더 지원하지 않거나"],
    ] as const) {
      const before = video({ ...ended, firstFrameFileId });
      const t = await opened({ ...PRESSES["영상 승인"]!, was: "비용은 나가지 않았어요.", before });
      expect(t.text()).toContain(`${words} 비용 상한을 정할 수 없게 돼 카드가 만료됐어요.`);
      page!.unmount();
      vi.restoreAllMocks();
    }
  });

  it("영상: what an approval sends — the version, and the picture of a card that has one", async () => {
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json(video());
    });
    try {
      await videoJobs.approve("V", video({ version: 3 }));
      await videoJobs.approve("V", video({ version: 4, firstFrameFileId: "F" }));
      await videoJobs.setLength("V", 5, 8);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent).toEqual([
      { version: 3 },
      { version: 4, firstFrameFileId: "F" },
      { version: 5, durationSec: 8 },
    ]);
  });

  it("영상 with a picture: refused with the card in the answer — the reason is said, the card stays", async () => {
    const before = video({ firstFrameFileId: "F" });
    const p = { ...PRESSES["영상 승인"]!, before };
    for (const [code, words] of [
      ["video_frame_unseen", "첫 장면 그림이 보이는 화면에서만 승인할 수 있어요."],
      ["video_frame_recheck", "다시 승인해 주세요(아직 보내지 않았어요)."],
    ] as const) {
      const t = await opened(p);
      await t.image("onLoad");
      t.act.mockRejectedValue(new ApiError(409, code, { error: code, job: before }));
      await t.press(p.button);
      expect([t.text().includes(words), t.text().includes(p.was)], code).toEqual([true, true]);
      page!.unmount();
      vi.restoreAllMocks();
    }
  });

  it("영상: another status, whatever its number — the lost answer is not said of it", async () => {
    const p = PRESSES["영상 승인"]!;
    const t = await opened(p);
    t.act.mockRejectedValue(lost());
    t.read.mockResolvedValue(video({ status: "expired" }));
    await t.press(p.button);
    expect([t.text().includes("만료됐어요"), t.text().includes(LOST)]).toEqual([true, false]);
  });

  it("기억: only another change of the card was decided — still said of the one pressed; that one too: gone", async () => {
    const p = { ...PRESSES["기억 반영"]!, before: memory(["pending", "pending"]) };
    const t = await opened(p);
    t.act.mockRejectedValue(lost());
    t.read.mockResolvedValue(memory(["pending", "rejected"]));
    await t.press(p.button);
    expect([t.text().includes("거절됨"), t.text().includes(LOST)]).toEqual([true, true]);
    t.read.mockResolvedValue(memory(["accepted", "rejected"]));
    await t.again();
    expect(t.text()).not.toContain(LOST);
  });

  it.each([
    ["it cannot be taken back any more", memory(["applied", "pending"], { canUndo: false })],
    ["another change of the card was decided", memory(["applied", "rejected"])],
  ])("기억: 되돌리기 lost, and only this changed: %s — not said", async (_name, next) => {
    const p = { ...PRESSES["기억 되돌리기"]!, before: memory(["applied", "pending"]) };
    const t = await opened(p);
    t.act.mockRejectedValue(lost());
    await t.press(p.button);
    expect(t.text()).toContain(LOST);
    t.read.mockResolvedValue(next);
    await t.again();
    expect(t.text()).not.toContain(LOST);
  });

  it("기억: its source was deleted (404) — the card says so at once, as before", async () => {
    const p = PRESSES["기억 반영"]!;
    const t = await opened(p);
    // (The press's own answer is enough: no read refuses it here.)
    t.act.mockRejectedValue(new ApiError(404, "not_found"));
    await t.press(p.button);
    expect(t.text()).toContain("출처 메시지가 지워져 이 기억 제안도 지웠어요.");
    expect(t.text()).not.toContain("기억할 글");
  });

  it("기억: first read — deleted only by the server's own word, not by a 404 of something in front of it", async () => {
    for (const [code, deleted] of [
      ["unknown", false],
      ["not_found", true],
    ] as const) {
      vi.spyOn(memoryProposals, "get").mockRejectedValue(new ApiError(404, code, {}));
      const t = await show(MEMORY.view);
      expect([t.text().includes(DELETED), t.text().includes("불러오지 못했어요")], code).toEqual([
        deleted,
        !deleted,
      ]);
      page!.unmount();
      vi.restoreAllMocks();
    }
  });

  it("기억, in 설정's 기억 정리: its answer lost, the card there shows it done", async () => {
    const card = memory(["pending"], { conversationId: null, origin: "dreaming" });
    vi.spyOn(dreaming, "mine").mockResolvedValue({
      settings: { enabled: false, time: "03:00", runtime: null, connectionId: null, model: null },
      prompt: { content: "", custom: false, defaultContent: "", fixedRules: "", updatedAt: null },
      choices: [],
      canEdit: true,
      proposals: [card],
      runs: [],
      problem: null,
      enabled: false,
      time: null,
      rev: 1,
    } satisfies MyDreaming);
    const p = { ...PRESSES["기억 반영"]!, view: h(DreamingPanel), before: card };
    const t = await opened(p);
    t.act.mockRejectedValue(lost());
    await t.press(p.button);
    expect(t.text()).toContain(LOST);
    t.read.mockResolvedValue({ ...card, decisions: [decision(0, "accepted")] });
    await t.press(p.button);
    expect([t.text().includes("반영됨"), t.text().includes(LOST)]).toEqual([true, false]);
  });
});
