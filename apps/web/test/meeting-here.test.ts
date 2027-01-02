import { afterEach, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatSettings, Conversation } from "@agentlee/shared";
import type { Capture, Source, SourceMode } from "../src/meeting/capture.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

/**
 * #724: a meeting started in a used conversation — whose the opened sound is (the recorder's, from the press on), and
 * where its button stands. Each answer is held and let go by the test; fakes only, no browser and no device.
 */
vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: <T>(sub: (cb: () => void) => () => void, read: () => T, server?: () => T) =>
      actual.useSyncExternalStore(sub, read, server ?? read),
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.restoreAllMocks();
});

const track = (kind: "audio" | "video", settings = {}) => ({
  kind,
  readyState: "live",
  getSettings: () => settings,
  addEventListener() {},
  stop: vi.fn(),
});
const streamOf = (...tracks: ReturnType<typeof track>[]) => ({
  getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
  getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
  getTracks: () => tracks,
});
const later = <T>() => {
  let give!: (v: T) => void;
  const promise = new Promise<T>((r) => (give = r));
  return { promise, give };
};
const settle = () => new Promise((r) => setTimeout(r, 0));
/** A browser whose share and microphone answer when the test says. */
function browser(mode: SourceMode) {
  const surface = mode.startsWith("system") ? "monitor" : "browser";
  const video = track("video", { displaySurface: surface });
  const shared = track("audio");
  const voice = track("audio");
  const share = later<unknown>();
  const mic = later<unknown>();
  const context = vi.fn();
  return {
    env: {
      media: {
        getDisplayMedia: () => share.promise,
        getUserMedia: () => mic.promise,
        getSupportedConstraints: () => ({}),
      },
      AudioContext: context,
    } as never,
    give: { share: () => share.give(streamOf(video, shared)), mic: () => mic.give(streamOf(voice)) },
    stops: () => [video, shared, voice].map((t) => t.stop.mock.calls.length),
    context,
  };
}
const load = async () => ({
  ...(await import("../src/meeting/recorder.js")),
  ...(await import("../src/meeting/Meeting.js")),
  ...(await import("../src/meeting/capture.js")),
});
const sound = () => {
  const close = vi.fn();
  const stream = streamOf(track("audio"));
  const c = { mode: "tab", stream, mic: null, tab: track("audio"), levels: () => null, close };
  return { source: c as unknown as Capture, close };
};
const opts = (conversationId: string, account = "me") => ({
  conversationId,
  account,
  session: "s",
  pieceSeconds: 30,
  maxSeconds: 7200,
});
class Recorder {
  static isTypeSupported = () => true;
  state = "inactive";
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
  }
}

it.each(["tab_mic", "system_mic"] as const)(
  "%s: the account leaves while the microphone is asked for — the share closes then, a late microphone as it comes, nothing is asked of the server",
  async (mode) => {
    const { recorder, startMeeting, openSource } = await load();
    const b = browser(mode);
    const make = vi.fn(async () => "made");
    const hand = vi.fn();
    const start = recorder.press("me", "c1")!;
    const open = (m: SourceMode, _: unknown, signal?: AbortSignal) => openSource(m, b.env, signal);
    const done = startMeeting(mode, { make, hand, open, start }).catch((e: unknown) => e);
    b.give.share();
    await settle();
    expect(b.stops()).toEqual([1, 0, 0]); // (The video is never needed.)
    recorder.leave("another");
    expect(b.stops()).toEqual([1, 0, 0]);
    recorder.leave("me");
    expect(b.stops()).toEqual([1, 1, 0]);
    expect(recorder.starting()).toBeNull();
    b.give.mic();
    expect(await done).toBeInstanceOf(Error);
    expect(b.stops()).toEqual([1, 1, 1]);
    expect([make.mock.calls.length, hand.mock.calls.length, b.context.mock.calls.length]).toEqual([0, 0, 0]);
  },
);

it.each(["mic", "tab", "system", "tab_mic"] as const)(
  "%s: the account leaves while the sound is being chosen — what comes later is closed as it comes",
  async (mode) => {
    const { recorder, startMeeting, openSource } = await load();
    const b = browser(mode);
    const make = vi.fn(async () => "made");
    const start = recorder.press("me", null)!;
    const open = (m: SourceMode, _: unknown, signal?: AbortSignal) => openSource(m, b.env, signal);
    const done = startMeeting(mode, { make, hand: vi.fn(), open, start }).catch((e: unknown) => e);
    await settle();
    recorder.leave("me");
    b.give.share();
    b.give.mic();
    expect(await done).toBeInstanceOf(Error);
    expect(b.stops()).toEqual(mode === "mic" ? [0, 0, 1] : [1, 1, 0]);
    expect(make).not.toHaveBeenCalled();
  },
);

it("the account leaves while the server is asked: the sound closes before the answer, and the answer starts nothing", async () => {
  const { recorder, startMeeting } = await load();
  const a = sound();
  const answer = later<string>();
  const hand = vi.fn((source: Source) => recorder.begin(source, opts("c1")));
  const start = recorder.press("me", "c1")!;
  const done = startMeeting("tab", {
    open: async () => a.source,
    make: () => answer.promise,
    hand,
    start,
  }).catch((e: unknown) => e);
  await settle();
  expect(a.close).not.toHaveBeenCalled();
  recorder.leave("me");
  expect(a.close).toHaveBeenCalledTimes(1);
  answer.give("made");
  expect(await done).toBeInstanceOf(Error);
  expect(hand).not.toHaveBeenCalled();
  expect([recorder.snapshot(), recorder.starting(), recorder.active()]).toEqual([null, null, false]);
  // Its late failure says nothing to who came after.
  recorder.end(start, { code: "x", text: "x" });
  expect(recorder.starting()).toBeNull();
});

it("a start refused while another conversation is recorded: its own sound closes, that recording goes on; then its account leaves", async () => {
  vi.stubGlobal("MediaRecorder", Recorder);
  const { recorder, startMeeting } = await load();
  const a = sound();
  recorder.begin(a.source, opts("c1"));
  const b = sound();
  const start = recorder.press("me", "c2")!;
  // One at a time: a second press is not taken.
  expect(recorder.press("me", "c3")).toBeNull();
  await expect(
    startMeeting("tab", {
      open: async () => b.source,
      make: () => Promise.reject(new Error("meeting_open")),
      hand: vi.fn(),
      start,
    }),
  ).rejects.toThrow("meeting_open");
  recorder.end(start, { code: "meeting_open", text: "녹음 중인 회의가 있어요." });
  expect([a.close.mock.calls.length, b.close.mock.calls.length]).toEqual([0, 1]);
  expect(recorder.snapshot()).toMatchObject({ conversationId: "c1", phase: "recording" });
  expect(recorder.starting()).toMatchObject({ conversationId: "c2", failed: { code: "meeting_open" } });
  recorder.leave("another");
  expect(a.close).not.toHaveBeenCalled();
  recorder.leave("me");
  expect(a.close).toHaveBeenCalledTimes(1);
  expect([recorder.snapshot(), recorder.starting()]).toEqual([null, null]);
});

it("🎙️ 회의 stands only where the switch is on and the account may use it; the panel, once open, can always be left", async () => {
  const { MEETINGS_KEY } = await load();
  const { MeetingOpen, StartHere } = await import("../src/meeting/MeetingCard.js");
  const drawn = (
    state: unknown,
    what: ReactElement = createElement(MeetingOpen, { onOpen: () => {}, no: null }),
  ) => {
    const client = new QueryClient();
    if (state) client.setQueryData(MEETINGS_KEY, state);
    return renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, what)),
    );
  };
  const state = { enabled: true, open: null, pieceSeconds: 30, maxSeconds: 7200 };
  const off = { ...state, enabled: false };
  expect(drawn(state)).toContain("회의");
  expect(drawn(off)).toBe("");
  expect(drawn(undefined)).toBe("");
  const c = { id: "c1", kind: "normal" } as Conversation;
  const panel = createElement(StartHere, { c, selection: null, onClose: () => {} });
  for (const s of [state, off]) expect(drawn(s, panel)).toContain("취소");
});

it("with translation, no start on a connection other than the one shown until the panel is opened again; without it, there is", async () => {
  const { MEETINGS_KEY, translationAccessKey, recorder } = await load();
  const { StartHere } = await import("../src/meeting/MeetingCard.js");
  const { Outbox, OutboxContext } = await import("../src/chat/outbox.js");
  const own = { runtime: "claude-code", model: "m", effort: null, useShared: false } as ChatSettings;
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const can = { available: true, reason: null };
  client.setQueryData(MEETINGS_KEY, {
    ...{ enabled: true, open: null, pieceSeconds: 30, maxSeconds: 7200, translation: can },
  });
  const ALL = [own, { ...own, useShared: true }, { ...own, model: "n" }, { ...own, runtime: "codex" }];
  for (const s of ALL as ChatSettings[]) client.setQueryData(translationAccessKey(s), can);
  // (React DOM looks through a select's options as it mounts.)
  Object.assign(FakeElement.prototype, { options: [], focus: () => {} });
  let now = own;
  let opened = 0;
  const c = { id: "c1", kind: "normal" } as Conversation;
  const outbox = new Outbox("me");
  const page = stage(() => {
    const panel = createElement(StartHere, { key: opened, c, selection: now, onClose: () => opened++ });
    const inside = createElement(OutboxContext.Provider, { value: outbox }, panel);
    return createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, inside));
  });
  const doc = page.win.document as unknown as { createTextNode: (s: string) => unknown };
  doc.createTextNode = (s) =>
    Object.assign(new FakeElement("span", page.win.document), { nodeType: 3, nodeValue: s });
  type Props = { disabled?: boolean; children?: unknown; onClick(): void; onChange(e: object): void };
  const all = (n: FakeElement): FakeElement[] => [n, ...n.kids.flatMap(all)];
  const props = (is: (n: FakeElement) => boolean) => {
    const n = all(page.box).find(is) as unknown as Record<string, Props> | undefined;
    return n && n[Object.keys(n).find((k) => k.startsWith("__reactProps"))!]!;
  };
  const named = (id: string) => props((n) => n.attrs.get("data-testid") === id);
  const button = (text: string) => props((n) => n.nodeName === "BUTTON" && n.textContent === text)!;
  const said = () => (named("meeting-start-notice")?.children ?? null) as string | null;
  const shows = async () => (await page.caughtUp(), [button("녹음 시작").disabled, said()]);
  const to = async (lang: string) => {
    named("meeting-target-lang")!.onChange({ target: { value: lang } });
    return shows();
  };
  const again = async () => {
    button("취소").onClick();
    return shows();
  };
  const CAN = [false, null];
  const NOT = [true, expect.stringContaining("다시 열어 주세요")];
  await shows();
  expect(await to("en")).toEqual(CAN);
  // Another model of the same connection is no other choice.
  now = ALL[2] as ChatSettings;
  expect(await shows()).toEqual(CAN);
  for (const other of [ALL[1], ALL[3]] as ChatSettings[]) {
    now = other;
    expect(await shows()).toEqual(NOT);
    expect(await to("")).toEqual(CAN);
    expect(await to("en")).toEqual(NOT);
    now = own;
    await again();
    expect(await to("en")).toEqual(CAN);
  }
  recorder.end(recorder.press("me", "c1")!, { code: "meeting_connection_changed", text: "다시 열어 주세요" });
  expect(await shows()).toEqual(NOT);
  await again();
  expect(await to("en")).toEqual(CAN);
  page.unmount();
});

it("a start that failed: the server's word is said, whatever its status; only an answer that could not be read is lost", async () => {
  const { hereFailure, START_LOST } = await load();
  const { ApiError } = await import("../src/api.js");
  for (const [e, code, says] of [
    [new ApiError(507, "meeting_disk_full"), "meeting_disk_full", "저장 공간이 부족해요"],
    [new ApiError(503, "meeting_unavailable"), "meeting_unavailable", "받아쓰기를 할 수 없어요"],
    [new ApiError(503, "shutting_down"), "shutting_down", ""],
    [new ApiError(409, "meeting_busy"), "meeting_busy", "다른 회의가 녹음 중"],
    [new ApiError(403, "access_denied"), "access_denied", ""],
    [new ApiError(0, "account_unsure"), "account_unsure", "로그인을 다시 확인하고"],
  ] as const) {
    const f = hereFailure(e);
    expect(f.code).toBe(code);
    expect(f.text).toContain(says);
  }
  for (const e of [
    new TypeError("Failed to fetch"),
    new ApiError(502, "unknown"),
    new ApiError(500, "internal_error"),
    new ApiError(503, "toString"),
  ])
    expect(hereFailure(e).code).toBe(START_LOST);
});

it("one answer for the button and the menu: why no meeting can be started, or that one can", async () => {
  const { recorder } = await load();
  const { useNoMeeting } = await import("../src/meeting/MeetingCard.js");
  const says = (spoken: boolean, sending: boolean) => {
    const Say = () => useNoMeeting({ spoken, sending }) ?? "-";
    return renderToStaticMarkup(createElement(Say));
  };
  expect(says(false, false)).toBe("-");
  expect(says(true, false)).toContain("음성 입력을 끝낸 뒤에");
  expect(says(false, true)).toContain("보내는 중이에요");
  // A sound being chosen counts as a recording; one that failed does not.
  const start = recorder.press("me", "c1")!;
  expect(says(false, false)).toBe("녹음 중인 회의가 있어요");
  recorder.end(start, { code: "x", text: "x" });
  expect(says(false, false)).toBe("-");
});
