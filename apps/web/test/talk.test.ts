import { createElement as h } from "react";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DICTATION_LIMITS, MEETING_LIMITS } from "@agentlee/shared";
import { ChatPage, NewChatPage } from "../src/pages/ChatPage.js";
import { Outbox, OutboxContext } from "../src/chat/outbox.js";
import { Dictation, DICTATION_TEXT } from "../src/chat/dictation.js";
import type { LiveReply } from "../src/chat/stream.js";
import { ApiError, conversations, dictationApi, files, meetingsApi, research, settings } from "../src/api.js";
import { recorder } from "../src/meeting/recorder.js";
import { FakeElement, drop, fakePage, stage } from "./helpers/fake-page.js";
import { FileDropContext, FileDropLayer } from "../src/chat/FileDrop.js";
import { fakeMic } from "./helpers/fake-mic.js";

/**
 * 말하기 (#655) as it is wired: the real `ChatPage` and `NewChatPage`, composer, panel and `Outbox` — the API, the
 * microphone and the thread's machinery are fakes.
 */

const run = vi.hoisted(() => ({ live: null as unknown }));
/** The chip as the page gives it (#480): what it shows, and a change made on it. */
const chip = vi.hoisted(() => ({ props: null as unknown }));
/** The new chat's target, answered by hand. */
const gate = vi.hoisted(() => ({ on: false, answers: [] as ((v: unknown) => void)[] }));
vi.mock("../src/chat/new-chat-target.js", async (orig) => {
  const real = await orig<{ NewChatTarget: new (...a: never[]) => object }>();
  const state = { kind: "goesOn", conversationId: "CN" };
  return {
    ...real,
    NewChatTarget: class extends real.NewChatTarget {
      constructor(...a: never[]) {
        super(...a);
        if (!gate.on) return;
        Object.assign(this, {
          snapshot: () => state,
          open: () => {},
          forSend: () => new Promise((ok) => void gate.answers.push(ok)),
        });
      }
    },
  };
});
vi.mock("../src/Shell.js", () => ({ TopBar: () => null }));
vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["convs"], ConvMenu: () => null }));
vi.mock("../src/chat/RuntimeChip.js", () => ({
  RuntimeChip: (props: unknown) => ((chip.props = props), null),
}));
vi.mock("../src/chat/stream.js", async (orig) => ({
  ...(await orig<object>()),
  useRunStream: () => ({ live: run.live, reconnect: () => {} }),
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

type Node = FakeElement & { kids: Node[]; nodeValue?: string };
let page: ReturnType<typeof stage> | undefined;
let mic: ReturnType<typeof fakeMic>;
beforeEach(() => {
  onlineManager.setOnline(true);
  fakePage();
  mic = fakeMic();
  run.live = null;
  gate.on = false;
  gate.answers = [];
});
afterEach(() => {
  page?.unmount();
  page = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const hush = vi.hoisted(() => ({ tell: undefined as undefined | ((h: unknown) => void), stopped: 0 }));
vi.mock("../src/chat/quiet.js", () => ({
  watchQuiet: (_s: unknown, tell: (h: unknown) => void) => ((hush.tell = tell), () => void hush.stopped++),
}));
/** (On the clock of a test that has one of its own.) */
const wait = (ms = 5): Promise<unknown> =>
  vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(ms) : new Promise((r) => setTimeout(r, ms));

/** `runFails`: whether a reply is being made there cannot be read. */
async function scene(at: string | object = "/c/CA", o: { available?: boolean; runFails?: boolean } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const outbox = new Outbox("me");
  vi.spyOn(settings, "defaults").mockResolvedValue({} as never);
  vi.spyOn(settings, "usableRuntimes").mockResolvedValue([] as never);
  vi.spyOn(files, "list").mockResolvedValue([]);
  const rows: object[] = [];
  vi.spyOn(conversations, "messages").mockImplementation(
    async () => ({ items: [...rows], nextBefore: null }) as never,
  );
  vi.spyOn(conversations, "get").mockImplementation(
    async (id: string) => ({ id, owned: true, title: "대화", runtime: "claude-code" }) as never,
  );
  const runs = vi.spyOn(conversations, "activeRun");
  if (o.runFails) runs.mockRejectedValue(new ApiError(500, "x"));
  else runs.mockResolvedValue(null as never);
  const sent = vi.spyOn(conversations, "send").mockImplementation(() => new Promise(() => {}));
  const asked = vi.spyOn(research, "start").mockImplementation(() => new Promise(() => {}));
  vi.spyOn(meetingsApi, "state").mockResolvedValue({
    enabled: true,
    reason: null,
    pieceSeconds: MEETING_LIMITS.pieceSeconds,
    maxSeconds: MEETING_LIMITS.maxSeconds,
    open: null,
  });
  vi.spyOn(meetingsApi, "translationAccess").mockResolvedValue(null as never);
  vi.spyOn(dictationApi, "available").mockResolvedValue(o.available ?? true);
  const written: {
    account: unknown;
    signal: AbortSignal;
    ok: (s: string) => void;
    no: (e: unknown) => void;
  }[] = [];
  vi.spyOn(dictationApi, "write").mockImplementation(
    (_sound, account, signal) => new Promise((ok, no) => void written.push({ account, signal, ok, no })),
  );
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  (FakeElement.prototype as unknown as { focus: () => void }).focus = () => {};
  Object.assign(FakeElement.prototype, { setSelectionRange: () => {} });
  let go!: NavigateFunction;
  const Nav = () => {
    go = useNavigate();
    return null;
  };
  const registry = { current: null } as never;
  page = stage(() =>
    h(
      MemoryRouter,
      { initialEntries: [at as string] },
      h(Nav),
      h(
        QueryClientProvider,
        { client: qc },
        h(
          OutboxContext.Provider,
          { value: outbox },
          h(FileDropLayer, { registry }),
          h(
            FileDropContext.Provider,
            { value: registry },
            h(
              Routes,
              null,
              h(Route, { path: "/c/CM", element: null }),
              h(Route, { path: "/c/:id", element: h(ChatPage) }),
              h(Route, { path: "/", element: h(NewChatPage) }),
            ),
          ),
        ),
      ),
    ),
  );
  const doc = page.win.document as unknown as {
    createTextNode: (s: string) => unknown;
    createElement: (tag: string) => FakeElement;
  };
  // The meeting start's `<select>`s: React DOM reads their options.
  const create = doc.createElement.bind(doc);
  doc.createElement = (tag) => Object.assign(create(tag), tag === "select" ? { options: [] } : {});
  doc.createTextNode = (s: string) =>
    Object.assign(new FakeElement("span", page!.win.document as never), { nodeType: 3, nodeValue: s });
  Object.assign(page.win, { location: { pathname: "/other" }, isSecureContext: true, MediaRecorder });
  const tick = async () => {
    for (let i = 0; i < 3; i++) {
      await page!.caughtUp();
      await wait();
    }
  };
  const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
  const nodes = () => all(page!.box as unknown as Node);
  const textOf = (n: Node): string => (n.nodeValue ?? n.textContent) + n.kids.map(textOf).join("");
  const propsOf = (n: Node) =>
    (n as unknown as Record<string, Record<string, unknown>>)[
      Object.keys(n).find((k) => k.startsWith("__reactProps"))!
    ]!;
  const area = () => {
    const n = nodes().find((x) => x.nodeName === "TEXTAREA");
    return n ? propsOf(n) : undefined;
  };
  const button = (name: string) =>
    nodes().find((n) => n.nodeName === "BUTTON" && (n.attrs.get("aria-label") ?? textOf(n)) === name);
  const press = (name: string) => {
    const b = button(name);
    if (!b) throw new Error(`no button ${name}`);
    const p = propsOf(b);
    if (!p.disabled) (p.onClick as () => void)();
  };
  const enter = (repeat = false) =>
    (area()!.onKeyDown as (e: unknown) => void)({
      key: "Enter",
      repeat,
      nativeEvent: {},
      preventDefault() {},
    });
  const type = async (value: string) => {
    (area()!.onChange as (e: unknown) => void)({ target: { value } });
    await tick();
  };
  /** 🎤 to that stage. */
  const speak = async (stage: "asking" | "listening" | "closing" | "writing" = "writing") => {
    press("음성으로 입력");
    await tick();
    if (stage === "asking") return;
    mic.asked.at(-1)!.grant();
    await tick();
    if (stage === "listening") return;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2000);
    press("끝내기");
    clock.mockRestore();
    await tick();
    if (stage === "closing") return;
    mic.recorder().deliver();
    await tick();
  };
  const said = () =>
    nodes()
      .map((n) => (n.kids.length ? "" : textOf(n)))
      .join("");
  await tick();
  return {
    qc,
    /** What the conversation's list answers from now on. */
    rows,
    /** 📎's file input. */
    input: () => propsOf(nodes().find((x) => x.attrs.get("data-testid") === "file-input")!),
    outbox,
    sent,
    asked,
    written,
    tick,
    area,
    button,
    propsOf,
    press,
    enter,
    type,
    speak,
    /** A press, or a key, on the panel's box itself. */
    touch: (by: "onPointerDown" | "onKeyDown") =>
      (propsOf(nodes().find((n) => n.attrs.get("data-testid") === "talk")!)[by] as (e: unknown) => void)({
        key: "Shift",
      }),
    /** The panel's Esc. */
    esc: () =>
      (
        propsOf(nodes().find((n) => n.attrs.get("data-testid") === "talk")!).onKeyDown as (e: unknown) => void
      )({ key: "Escape" }),
    said,
    buttons: () =>
      nodes().flatMap((n) => (n.nodeName === "BUTTON" ? [n.attrs.get("aria-label") ?? textOf(n)] : [])),
    nav: async (to: string) => {
      void go(to);
      await tick();
    },
  };
}

type T = Awaited<ReturnType<typeof scene>>;
const LATER = 50;
const STAGES = ["asking", "listening", "closing", "writing", "shown"] as const;
type Stage = (typeof STAGES)[number];
/** From the stage before to that one. */
async function on(t: T, stage: Stage, words = "내일 날씨") {
  // (말하기 asks by itself: pressed again only where the panel was left.)
  if (stage === "asking" && t.button("눌러서 말하기")) t.press("눌러서 말하기");
  if (stage === "listening") mic.asked.at(-1)!.grant();
  if (stage === "closing") {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2000);
    t.press("다 말했어요");
    clock.mockRestore();
  }
  if (stage === "writing") mic.recorder().deliver();
  if (stage === "shown") t.written.at(-1)!.ok(words);
  await t.tick();
}
/** 말하기, then to that stage; `words`: heard. */
async function talk(t: T, stage: Stage, words = "내일 날씨") {
  if (t.button("말하기")) t.press("말하기");
  await t.tick();
  for (const s of STAGES.slice(0, STAGES.indexOf(stage) + 1)) await on(t, s, words);
}
/** The panel at its turn, the microphone off. */
async function turn(t: T) {
  t.press("말하기");
  await t.tick();
  t.press("취소");
  await t.tick();
}
const net = (up: boolean) => {
  Object.defineProperty(navigator, "onLine", { value: up, configurable: true });
  page!.win.dispatchEvent(new Event(up ? "online" : "offline"));
};
const hide = async (t: T, hidden = true) => {
  Object.assign(page!.win.document, { hidden });
  page!.win.document.dispatchEvent(new Event("visibilitychange"));
  await t.tick();
};
const texts = (t: T) => t.sent.mock.calls.map((c) => c[1]);
const taken = (t: T) => t.outbox.snapshot().map((e) => [e.text, e.state]);
/** Not sent, not queued, not held — and not later either; the words are in the composer. */
async function kept(t: T, words = "내일 날씨") {
  await wait(LATER);
  await t.tick();
  expect(t.sent).not.toHaveBeenCalled();
  expect(taken(t)).toEqual([]);
  expect(t.area()!.value).toBe(words);
}
const live = (status?: string) =>
  ({
    runId: "R",
    messageId: "M",
    parts: [],
    notices: [],
    ...(status ? { status } : {}),
  }) as unknown as LiveReply;

describe("the panel (#655)", () => {
  it("heard, shown, and left: nothing goes; 보내기 pressed twice: sent once", async () => {
    const t = await scene();
    await talk(t, "shown");
    expect([t.area(), t.said().includes("내일 날씨")]).toEqual([undefined, true]);
    expect(t.said()).toContain("확인하고 보내기를 누르세요.");
    await wait(2300);
    await t.tick();
    expect([texts(t), taken(t), !!t.button("고치기")]).toEqual([[], [], true]);
    const b = t.propsOf(t.button("보내기")!);
    (b.onClick as () => void)();
    (b.onClick as () => void)();
    await wait(LATER);
    await t.tick();
    expect(texts(t)).toEqual(["내일 날씨"]);
    expect(t.said()).toContain("답을 만드는 중");
  });
  it("고치기, ✕: kept", async () => {
    for (const name of ["고치기", "✕ 말하기 끝내기"]) {
      const t = await scene();
      await talk(t, "shown");
      t.press(name);
      await t.tick();
      await kept(t);
      page!.unmount();
    }
  });
  const redraw = async (t: T) => {
    t.qc.setQueryData(["conversation", "CA"], (c: object) => ({ ...c, title: `${Math.random()}` }));
    await t.tick();
  };
  it("a reply on its way here meanwhile: nothing goes as it ends; 보내기 pressed during it says so, the words kept", async () => {
    for (const pressed of [false, true]) {
      const t = await scene();
      await talk(t, "shown");
      run.live = live();
      await redraw(t);
      if (pressed) {
        t.press("보내기");
        await t.tick();
        expect(t.said()).toContain("답변이 끝난 뒤에 보낼 수 있어요.");
      }
      run.live = null;
      await redraw(t);
      await wait(LATER);
      expect([texts(t), taken(t)]).toEqual([[], []]);
      if (pressed) await kept(t);
      else expect([t.said().includes("내일 날씨"), !!t.button("보내기")]).toEqual([true, true]);
      page!.unmount();
    }
  });
  it("보내기 as the reply before is ending: once it is over, as the composer's own (#141) — once", async () => {
    const t = await scene();
    await talk(t, "shown");
    run.live = live("done");
    await redraw(t);
    t.press("보내기");
    await t.tick();
    expect(texts(t)).toEqual([]);
    run.live = null;
    await redraw(t);
    await wait(LATER);
    expect(texts(t)).toEqual(["내일 날씨"]);
  });
  it("whose conversation is not known yet: no 말하기; known to be mine: there; another's: never", async () => {
    for (const owned of [true, false]) {
      const got = vi.spyOn(conversations, "get");
      const t = await scene();
      expect(t.button("말하기")).toBeDefined();
      got.mockImplementation(() => new Promise(() => {}));
      await t.nav("/c/CB");
      expect(t.button("말하기")).toBeUndefined();
      t.qc.setQueryData(["conversation", "CB"], { id: "CB", owned, title: "x", runtime: "claude-code" });
      await t.tick();
      expect(!!t.button("말하기")).toBe(owned);
      page!.unmount();
    }
  });
  it("a new chat's first words: shown; 보내기: the composer's own send", async () => {
    gate.on = true;
    const t = await scene("/");
    const make = vi.spyOn(conversations, "create").mockImplementation(() => new Promise(() => {}));
    await talk(t, "shown");
    await wait(LATER);
    await t.tick();
    expect([gate.answers.length, taken(t).length, t.button("고치기") !== undefined]).toEqual([0, 0, true]);
    t.press("보내기");
    await t.tick();
    expect([gate.answers.length, taken(t).length, t.said().includes("보내는 중")]).toEqual([1, 0, true]);
    gate.answers[0]!("go");
    await t.tick();
    expect([taken(t), make.mock.calls.length]).toEqual([[["내일 날씨", "sending"]], 1]);
    expect(t.said()).toContain("답을 만드는 중");
  });
  it.each(["changed", "file"] as const)(
    "…not sent after all (%s): the panel goes, its words kept",
    async (how) => {
      gate.on = true;
      const t = await scene("/");
      vi.spyOn(conversations, "create").mockImplementation(() => new Promise(() => {}));
      await talk(t, "shown");
      t.press("보내기");
      await t.tick();
      if (how === "file") drop(page!.win, "a.exe");
      await t.tick();
      gate.answers[0]!(how === "changed" ? { drop: [] } : "go");
      await t.tick();
      expect(t.button("눌러서 말하기")).toBeUndefined();
      await kept(t);
    },
  );
  it("말하기 only over an empty composer: 보내기 with a text or a file in it", async () => {
    const t = await scene();
    expect([!!t.button("말하기"), !!t.button("보내기")]).toEqual([true, false]);
    await t.type("글");
    expect([!!t.button("말하기"), !!t.button("보내기")]).toEqual([false, true]);
    await t.type("");
    expect(!!t.button("말하기")).toBe(true);
    drop(page!.win, "a.exe");
    await t.tick();
    expect([!!t.button("말하기"), !!t.button("보내기")]).toEqual([false, true]);
  });
  it("not where the account or the browser cannot dictate; the permission gone meanwhile: said, no more of it", async () => {
    const t = await scene("/c/CA", { available: false });
    expect([!!t.button("말하기"), !!t.button("보내기")]).toEqual([false, true]);
    page!.unmount();
    const t2 = await scene();
    await talk(t2, "writing");
    vi.mocked(dictationApi.available).mockResolvedValue(false);
    t2.written[0]!.no(new ApiError(403, "dictation_not_allowed"));
    await t2.tick();
    expect(t2.said()).toContain("이제 이 계정에서는 음성 입력을 쓸 수 없어요");
    t2.press("눌러서 말하기");
    await t2.tick();
    expect(mic.asked.length).toBe(1);
    t2.press("✕ 말하기 끝내기");
    await t2.tick();
    expect([!!t2.button("말하기"), !!t2.button("보내기")]).toEqual([false, true]);
  });
  it("opened, the microphone is off; while a meeting is recorded it stays so, and why is said", async () => {
    const t = await scene();
    const recording = vi.spyOn(recorder, "active").mockReturnValue(true);
    t.press("말하기");
    await t.tick();
    t.press("눌러서 말하기");
    await t.tick();
    expect([mic.asked.length, t.said().includes(DICTATION_TEXT.meeting)]).toEqual([0, true]);
    recording.mockReturnValue(false);
    t.qc.setQueryData(["conversation", "CA"], (c: object) => ({ ...c, title: "둘" }));
    await t.tick();
    t.press("눌러서 말하기");
    await t.tick();
    expect(mic.asked.length).toBe(1);
  });
  /** From here on the clock is the test's: exactly so long goes by, and what came of it is drawn. */
  const passes = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await page!.caughtUp();
  };
  const clocked = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const BACK = 3000;
  /** The composer is there, 말하기 in it — or the panel still. */
  const back = (t: T) => {
    expect(!!t.button("말하기")).toBe(!!t.area());
    return !!t.area();
  };
  it("its turn and nothing pressed for 3 s: the composer, by itself; a press or a key in its box: counted anew (#707)", async () => {
    const t = await scene();
    clocked();
    await turn(t);
    expect(t.said()).toContain("가만히 두면 글 입력으로 바뀌어요.");
    run.live = live();
    await redraw(t);
    // Waiting for the reply: not counted.
    await passes(BACK * 2);
    expect([back(t), t.said().includes("답을 만드는 중")]).toEqual([false, true]);
    run.live = null;
    t.qc.setQueryData(["conversation", "CA"], (c: object) => ({ ...c, title: "끝" }));
    await passes(0);
    expect(t.button("눌러서 말하기")).toBeDefined();
    for (const by of ["onPointerDown", "onKeyDown"] as const) {
      await passes(BACK - 100);
      expect(back(t)).toBe(false);
      t.touch(by);
      await passes(0);
    }
    await passes(BACK - 1);
    expect(back(t)).toBe(false);
    await passes(1);
    expect([back(t), mic.asked.length]).toEqual([true, 1]);
    // Long after: still off. 말하기: at once.
    await passes(60_000);
    expect([mic.asked.length, mic.closed()]).toEqual([1, true]);
    t.press("말하기");
    await t.tick();
    mic.asked.at(-1)!.grant();
    await t.tick();
    expect([mic.asked.length, !!t.button("다 말했어요")]).toEqual([2, true]);
  });
  it.each(["complete", "stopped", "error"])("its reply over (%s): the same 3 s (#707)", async (status) => {
    const t = await unfinished();
    run.live = reply(1);
    expect(await shows(t)).toMatch(/^0:0\d$/);
    clocked();
    t.rows.splice(0, 9, ...pair(1, Date.now(), { status }));
    run.live = null;
    t.qc.setQueryData(["conversation", "CA"], (c: object) => ({ ...c, title: "끝" }));
    expect(await shows(t)).toBe("its turn");
    await passes(BACK - 200);
    expect(back(t)).toBe(false);
    await passes(200);
    expect([back(t), mic.closed()]).toEqual([true, true]);
  });
  it.each(["denied", "silent", "failed", "short", "hidden", "meeting", "shown"] as const)(
    "%s: it stays (#707)",
    async (why) => {
      const t = await scene();
      clocked();
      const meeting = vi.spyOn(recorder, "active").mockReturnValue(why === "meeting");
      t.press("말하기");
      await t.tick();
      if (why === "denied") mic.asked[0]!.deny();
      if (why === "short") {
        await on(t, "listening");
        t.press("다 말했어요");
      }
      if (why === "silent" || why === "failed" || why === "shown") {
        for (const s of STAGES.slice(1, 4)) await on(t, s);
        if (why === "failed") t.written[0]!.no(new ApiError(500, "dictation_failed"));
        else t.written[0]!.ok(why === "silent" ? "" : "내일 날씨");
      }
      if (why === "hidden") for (const on of [true, false]) await hide(t, on);
      await t.tick();
      await passes(60_000);
      expect([back(t), !!t.button(why === "shown" ? "보내기" : "눌러서 말하기")]).toEqual([false, true]);
      if (why !== "meeting") return;
      expect([mic.asked.length, t.said().includes(DICTATION_TEXT.meeting)]).toEqual([0, true]);
      // Recorded no more: counted from there.
      meeting.mockReturnValue(false);
      await passes(0);
      await passes(BACK - 1);
      expect(back(t)).toBe(false);
      await passes(1);
      expect([back(t), mic.asked.length]).toEqual([true, 0]);
    },
  );
  it("its turn shown, whether the run is over still being read: counted as it is shown (#707)", async () => {
    const t = await unfinished();
    clocked();
    expect(await shows(t)).toBe("waiting");
    ended(t);
    unanswered();
    await wait(2100);
    await t.tick();
    expect(now(t)).toBe("its turn");
    await passes(BACK);
    expect([back(t), mic.closed()]).toEqual([true, true]);
  });
  it("말하기, then 취소 before the microphone is allowed: a late yes opens nothing (#707)", async () => {
    const t = await scene();
    await turn(t);
    mic.asked[0]!.grant();
    await t.tick();
    expect([mic.closed(), !!t.button("눌러서 말하기")]).toEqual([true, true]);
  });
  it("말하기 while an answer is being made by the list: waited for, the microphone off (#707)", async () => {
    const t = await unfinished();
    expect(await shows(t)).toBe("waiting");
    const n = mic.asked.length;
    t.press("✕ 말하기 끝내기");
    await t.tick();
    t.press("말하기");
    await t.tick();
    expect([now(t), mic.asked.length]).toEqual(["waiting", n]);
    page!.unmount();
    // Whether one is being made cannot be read: not waited for, here either.
    const t2 = await unfinished({ runFails: true });
    expect(await shows(t2)).toBe("its turn");
    t2.press("✕ 말하기 끝내기");
    await t2.tick();
    t2.press("말하기");
    await t2.tick();
    expect([mic.asked.length, !!t2.button("잠시만요")]).toEqual([n + 2, true]);
  });
  /** No 말하기 to be pressed: 보내기 in its place, off — over an empty composer, as ever. */
  const noTalk = (t: T) => {
    expect([!!t.area(), t.area()!.value, t.button("말하기")]).toEqual([true, "", undefined]);
    expect(t.propsOf(t.button("보내기")!).disabled).toBe(true);
  };
  /** 말하기 is there, and one press of it listens. */
  const listens = async (t: T) => {
    const n = mic.asked.length;
    t.press("말하기");
    await t.tick();
    mic.asked.at(-1)!.grant();
    await t.tick();
    expect([mic.asked.length, !!t.button("다 말했어요")]).toEqual([n + 1, true]);
  };
  const F1 = { id: "F1", conversationId: "CA", messageId: null, name: "a.txt", kind: "txt", size: 1 };
  /** The files' list, answered by hand from now on. */
  const listing = () => {
    const answers: { ok: (v: unknown) => void; no: (e: unknown) => void }[] = [];
    vi.mocked(files.list).mockImplementation(
      () => new Promise((ok, no) => void answers.push({ ok: ok as (v: unknown) => void, no })),
    );
    return answers;
  };
  it.each(["there", "gone", "not read"] as const)(
    "its message refused for a file, the files looked at: no 말하기 to press until that is over — the file %s (#707)",
    async (how) => {
      const t = await scene();
      vi.spyOn(files, "upload").mockResolvedValue(F1 as never);
      (t.input().onChange as (e: object) => void)({ target: { files: [new File(["x"], "a.txt")] } });
      await t.type("되돌릴 글");
      const answers = listing();
      t.sent.mockRejectedValueOnce(new ApiError(409, "invalid_attachment"));
      t.press("보내기");
      await t.tick();
      expect([t.sent.mock.calls.length, answers.length]).toEqual([1, 1]);
      noTalk(t);
      if (how === "not read") answers[0]!.no(new ApiError(500, "x"));
      else answers[0]!.ok(how === "there" ? [F1] : []);
      await t.tick();
      expect([t.button("눌러서 말하기"), mic.asked.length]).toEqual([undefined, 0]);
      if (how === "not read") {
        // It waits beside the composer, and 말하기 is what it says.
        expect(t.button("입력창으로")).toBeDefined();
        await listens(t);
      } else {
        expect([t.area()!.value, t.button("말하기")]).toEqual(["되돌릴 글", undefined]);
        expect(t.propsOf(t.button("보내기")!).disabled).toBe(false);
      }
      expect(t.sent).toHaveBeenCalledTimes(1);
    },
  );
  /** A message refused for its file, for the tray to hand over. */
  const refused = (t: T) => {
    const attachments = [{ key: "a", name: "a.txt", status: "done", file: F1 } as never];
    const e = {
      target: "CA",
      draft: null,
      text: "되돌릴 글",
      input: "되돌릴 글",
      fileIds: ["F1"],
      attachments,
    };
    t.outbox.add({ key: "K1", ...e });
    t.outbox.fail("K1", "refused", "거절됐어요", "invalid_attachment");
  };
  it("…pressed in the very moment that begins, 말하기 still drawn: no panel, the message in (#707)", async () => {
    const t = await scene();
    refused(t);
    await t.tick();
    const answers = listing();
    const back = t.outbox.usableComposer()!.take(t.outbox.get("K1")!);
    t.press("말하기");
    await t.tick();
    noTalk(t);
    answers[0]!.ok([F1]);
    expect(await back).toBe(true);
    await t.tick();
    expect([t.area()!.value, mic.asked.length]).toEqual(["되돌릴 글", 0]);
  });
  it("…handed over while the panel is at its turn: 눌러서 말하기 is off until that is over (#707)", async () => {
    const t = await scene();
    await turn(t);
    refused(t);
    await t.tick();
    const answers = listing();
    const off = () => t.propsOf(t.button("눌러서 말하기")!).disabled;
    expect(off()).toBe(false);
    const back = t.outbox.usableComposer()!.take(t.outbox.get("K1")!);
    await t.tick();
    expect(off()).toBe(true);
    t.press("눌러서 말하기");
    await t.tick();
    expect([mic.asked.length, !!t.button("눌러서 말하기")]).toEqual([1, true]);
    answers[0]!.no(new ApiError(500, "x"));
    expect(await back).toBe(false);
    await t.tick();
    t.press("눌러서 말하기");
    await t.tick();
    expect(mic.asked.length).toBe(2);
  });
  it.each(["a new chat's target checked", "깊이 조사 asked", "sent", "locked"] as const)(
    "%s, the composer emptied: no 말하기 to press; over: one press listens (#707)",
    async (why) => {
      const checked = why.startsWith("a new");
      gate.on = checked;
      const t = await scene(checked ? "/" : undefined);
      let no!: (e: unknown) => void;
      const never = () => new Promise<never>((_ok, bad) => void (no = bad));
      if (why === "locked") t.outbox.setLocked(true);
      else {
        await t.type("보낼 글");
        t.asked.mockImplementation(never);
        t.sent.mockImplementation(never);
        t.press(why === "깊이 조사 asked" ? "깊이 조사" : "보내기");
        await t.tick();
        if (why !== "sent") await t.type("");
      }
      await t.tick();
      noTalk(t);
      if (why === "locked") t.outbox.setLocked(false);
      else if (checked) gate.answers[0]!("go");
      else no(new ApiError(400, "x"));
      await t.tick();
      if (t.area()!.value) await t.type("");
      await listens(t);
    },
  );
  it.each(["silent", "failed", "short"] as const)(
    "%s: nothing sent, why is said, and its turn again",
    async (how) => {
      const t = await scene();
      await talk(t, how === "short" ? "listening" : "writing");
      if (how === "short") {
        t.press("다 말했어요");
        mic.recorder().deliver();
      } else if (how === "silent") t.written[0]!.ok("");
      else t.written[0]!.no(new ApiError(500, "dictation_failed"));
      await t.tick();
      expect([t.said().includes(DICTATION_TEXT[how]), mic.closed()]).toEqual([true, true]);
      await wait(LATER);
      expect([texts(t), !!t.button("눌러서 말하기")]).toEqual([[], true]);
    },
  );
  it("Esc is 취소 while it listens, 고치기 once the words are shown", async () => {
    const t = await scene();
    await talk(t, "listening");
    t.esc();
    await t.tick();
    expect([mic.closed(), !!t.button("눌러서 말하기")]).toEqual([true, true]);
    await talk(t, "shown");
    t.esc();
    await t.tick();
    await kept(t);
  });
  /** A question and the reply written with it, as the list has them. */
  const pair = (n: number, at: number, o: object = {}, tag: string | null = null, conversationId = "CA") => {
    const row = {
      conversationId,
      runtime: null,
      model: null,
      effort: null,
      revision: 0,
      replaces: null,
    };
    return [
      {
        ...row,
        id: `Q${n}`,
        seq: n * 2,
        role: "user",
        status: "complete",
        parts: [],
        createdAt: at,
        sendTag: tag,
      },
      {
        ...row,
        id: `A${n}`,
        seq: n * 2 + 1,
        role: "assistant",
        status: "pending",
        parts: [],
        createdAt: at,
        ...o,
      },
    ];
  };
  const reply = (n: number) => ({ ...live(), runId: `R${n}`, messageId: `A${n}` });
  /** The panel as it is: the time it shows, "waiting" without one — no microphone in either — or "its turn". */
  const now = (t: T) => {
    const waits = /답을 만드는 중( \d+:\d\d)?/.exec(t.said());
    expect([!!t.button("눌러서 말하기"), !!t.button("답이 끝난 뒤에")]).toEqual([!waits, !!waits]);
    return waits ? (waits[1]?.trim() ?? "waiting") : "its turn";
  };
  /** …with the list read again. */
  const shows = async (t: T, id = "CA") => {
    await t.qc.refetchQueries({ queryKey: ["messages", id] });
    await t.tick();
    return now(t);
  };
  /** Whether a reply is being made there: asked from now on, not answered yet. */
  const unanswered = () => vi.mocked(conversations.activeRun).mockImplementation(() => new Promise(() => {}));
  it("the time shown is from the question that reply was written for; not known to be one's: no time", async () => {
    const t = await scene();
    await turn(t);
    const at = Date.now();
    // Its question not in the list yet, however long its run took to be read.
    run.live = reply(2);
    await redraw(t);
    t.rows.push(...pair(1, at - 600_000, { status: "complete" }));
    expect(await shows(t)).toBe("waiting");
    t.rows.push(...pair(2, at - 65_000));
    expect(await shows(t)).toMatch(/^1:0[5-7]$/);
    // Another one right after it, begun elsewhere: its own.
    run.live = reply(3);
    await redraw(t);
    expect(await shows(t)).toBe("waiting");
    t.rows.push(...pair(3, at - 5_000));
    expect(await shows(t)).toMatch(/^0:0[5-7]$/);
    // The one before made again, its first version not in the list any more: still from its own question.
    t.rows.splice(1, 1, { ...pair(1, at)[1], id: "A1b", status: "complete", replaces: "A1" });
    expect(await shows(t)).toMatch(/^0:0[5-7]$/);
    // Made again: no question was written for it.
    t.rows.splice(0, 9, ...pair(1, at - 600_000), { ...pair(2, at)[1], replaces: "A1" });
    run.live = reply(2);
    await redraw(t);
    expect(await shows(t)).toBe("waiting");
  });
  it("sent from the panel: timed once its message and the reply are in the list, whichever came first", async () => {
    for (const first of ["list", "run"]) {
      const t = await scene();
      await talk(t, "shown");
      unanswered();
      t.press("보내기");
      await t.tick();
      expect(await shows(t)).toBe("waiting");
      // As the server lists it: with the tag of this very send, its answer not here yet.
      const tag = t.outbox.snapshot()[0]!.tag!;
      expect(tag).toMatch(/^.{16,}$/);
      const list = () => t.rows.push(...pair(1, Date.now() - 2_000, {}, tag));
      const began = async () => {
        run.live = reply(1);
        await redraw(t);
      };
      if (first === "list") list();
      else await began();
      // The list ended its entry; which answer is being made is not known yet: waited for all the same.
      expect(await shows(t)).toBe("waiting");
      if (first === "list") {
        expect(taken(t)).toEqual([]);
        await wait(1100);
        expect(now(t)).toBe("waiting");
        await began();
      } else list();
      expect(await shows(t)).toMatch(/^0:0[2-5]$/);
      // The list it is in ended its entry: the time needs nothing of the outbox.
      expect(taken(t)).toEqual([]);
      page!.unmount();
      run.live = null;
    }
  });
  /** The panel open, over a list whose last answer is not finished. */
  const unfinished = async (o: Parameters<typeof scene>[1] = {}) => {
    const t = await scene("/c/CA", o);
    await turn(t);
    t.rows.push(...pair(1, Date.now() - 2_000));
    return t;
  };
  const ended = (t: T) => t.rows.splice(0, 9, ...pair(1, Date.now(), { status: "complete" }));
  it("no run, the list from before its end: its turn again by itself, as the list is read after it", async () => {
    const t = await unfinished();
    let read!: () => void;
    const before = [...t.rows];
    vi.mocked(conversations.messages)
      .mockResolvedValueOnce({ items: before, nextBefore: null } as never)
      .mockImplementationOnce(
        () => new Promise((ok) => (read = () => ok({ items: [...t.rows], nextBefore: null } as never))),
      );
    expect(await shows(t)).toBe("waiting");
    // Ended meanwhile (stopped in another tab, say). Nothing here reads the list but the page itself.
    ended(t);
    read();
    await t.tick();
    expect(now(t)).toBe("its turn");
  });
  it("…still unfinished in that read: read again two seconds later", async () => {
    const t = await unfinished();
    expect(await shows(t)).toBe("waiting");
    ended(t);
    await wait(2100);
    await t.tick();
    expect(now(t)).toBe("its turn");
  });
  it("…or whether it runs not read while that is checked: waited for until the next check", async () => {
    const t = await unfinished();
    const runs = vi.mocked(conversations.activeRun);
    runs.mockClear();
    runs.mockRejectedValueOnce(new ApiError(500, "x"));
    expect(await shows(t)).toBe("waiting");
    expect(runs).toHaveBeenCalledTimes(1);
    await expect(runs.mock.results[0]!.value).rejects.toThrow();
    expect(now(t)).toBe("waiting");
    ended(t);
    await wait(2100);
    await t.tick();
    expect(now(t)).toBe("its turn");
  });
  it("whether one is being made cannot be read, or the list any more: not waited for", async () => {
    const t = await unfinished({ runFails: true });
    expect(await shows(t)).toBe("its turn");
    page!.unmount();
    const t2 = await unfinished();
    expect(await shows(t2)).toBe("waiting");
    vi.mocked(conversations.messages).mockRejectedValue(new ApiError(500, "x"));
    expect(await shows(t2)).toBe("its turn");
  });
  it("its stream given up on: its turn, the answer unfinished in the list as it is", async () => {
    const t = await unfinished();
    run.live = reply(1);
    expect(await shows(t)).toMatch(/^0:0\d$/);
    run.live = { ...reply(1), lost: true };
    await redraw(t);
    expect(now(t)).toBe("its turn");
  });
  it("only the panel waits: closed, what is typed goes as ever", async () => {
    const t = await unfinished();
    unanswered();
    expect(await shows(t)).toBe("waiting");
    t.press("✕ 말하기 끝내기");
    await t.tick();
    expect(t.button("말하기")).toBeDefined();
    await t.type("손으로");
    t.enter();
    await wait(LATER);
    expect(texts(t)).toEqual(["손으로"]);
  });
  it.each([...STAGES, "turn"] as const)(
    "a file its list brings back while %s: the panel and the recording go",
    async (st) => {
      vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as never);
      const t = await scene();
      if (st === "turn") await turn(t);
      else await talk(t, st);
      const file = {
        id: "F9",
        conversationId: "CA",
        name: "b.txt",
        messageId: null,
        uploadId: null,
        bytes: 1,
      };
      t.qc.setQueryData(["files", "CA"], [file]);
      await t.tick();
      if (st === "asking") mic.asked[0]!.grant();
      await t.tick();
      expect([!!t.area(), mic.closed(), t.said().includes("b.txt")]).toEqual([true, true, true]);
      t.written[0]?.ok("늦은 글");
      await t.tick();
      await kept(t, st === "shown" ? "내일 날씨" : "");
    },
  );
  it("a message come back: into the panel's empty composer, the panel gone; over words shown it waits in the tray", async () => {
    for (const st of ["turn", "shown"] as const) {
      const t = await scene();
      if (st === "turn") await turn(t);
      else await talk(t, st);
      await t.tick();
      const slot = t.outbox.usableComposer();
      expect(!!slot).toBe(st === "turn");
      const e = { target: "CA", draft: null, fileIds: [], attachments: [] };
      t.outbox.add({ key: "K1", text: "돌아온 글", input: "돌아온 글", ...e });
      t.outbox.fail("K1", "refused", "거절됐어요", null);
      if (st === "turn") expect(await slot!.take(t.outbox.get("K1")!)).toBe(true);
      await t.tick();
      if (st === "turn") {
        expect([t.area()!.value, t.button("눌러서 말하기")]).toEqual(["돌아온 글", undefined]);
        await wait(LATER);
      } else {
        expect(t.outbox.get("K1")!.restoredTo).toBeNull();
        t.press("고치기");
        await t.tick();
        expect(t.area()!.value).toBe("내일 날씨");
      }
      expect(t.sent).not.toHaveBeenCalled();
      page!.unmount();
    }
  });
  it.each(["hidden", "취소", "Esc", "a file", "✕ 말하기 끝내기"])(
    "waiting for another recording's end, then %s: not asked again, nothing comes",
    async (how) => {
      const t = await scene();
      await talk(t, "writing");
      t.written[0]!.no(new ApiError(409, "dictation_busy"));
      await t.tick();
      expect(t.said()).toContain("다른 받아쓰기와 겹쳤어요");
      if (how === "hidden") {
        await hide(t);
        await hide(t, false);
      } else if (how === "Esc") t.esc();
      else if (how === "a file") drop(page!.win, "a.exe");
      else t.press(how);
      await t.tick();
      await wait(DICTATION_LIMITS.busyEveryMs + 100);
      await t.tick();
      expect([t.written.length, texts(t), taken(t)]).toEqual([1, [], []]);
      expect(!!t.area()).toBe(how === "a file" || how.startsWith("✕"));
    },
  );
  it("a file in, and out again: the turn does not come back", async () => {
    const t = await scene();
    await talk(t, "shown");
    drop(page!.win, "a.exe");
    await t.tick();
    expect(t.area()).toBeDefined();
    const out = t.buttons().find((n) => /빼기|제거|삭제/.test(n));
    expect(out).toBeDefined();
    t.press(out!);
    await t.tick();
    expect(t.buttons()).not.toContain(out);
    await kept(t);
  });
  it.each(["asking", "listening", "closing", "writing", "shown"] as const)("hidden while %s", async (st) => {
    const t = await scene();
    await talk(t, st);
    await hide(t);
    await hide(t, false);
    if (st === "asking") mic.asked[0]!.grant();
    t.written[0]?.ok("늦은 글");
    await wait(LATER);
    await t.tick();
    expect([texts(t), taken(t), mic.closed()]).toEqual([[], [], true]);
    // Words already shown: nothing was stopped, they wait for 보내기 still.
    expect(t.said().includes("화면을 떠나서 멈췄어요")).toBe(st !== "shown");
    if (st === "shown") expect([t.said().includes("내일 날씨"), !!t.button("보내기")]).toEqual([true, true]);
    else expect(t.button("눌러서 말하기")).toBeDefined();
  });
  it("another conversation while shown: not sent, nothing there", async () => {
    const t = await scene();
    await talk(t, "shown");
    await t.nav("/c/CB");
    await wait(LATER);
    expect([texts(t), t.area()!.value]).toEqual([[], ""]);
  });
  it.each(["listening", "writing", "shown"] as const)(
    "the network gone and back while %s: the words wait in the panel; 보내기: once",
    async (st) => {
      const t = await scene();
      await talk(t, st);
      for (const up of [false, true]) {
        net(up);
        await t.tick();
      }
      for (const s of STAGES.slice(STAGES.indexOf(st) + 1)) await on(t, s);
      await wait(LATER);
      expect([texts(t), taken(t), t.said().includes("내일 날씨")]).toEqual([[], [], true]);
      t.press("보내기");
      await wait(LATER);
      expect(texts(t)).toEqual(["내일 날씨"]);
    },
  );
  it("보내기 while offline: said as ever, its words in the composer; back online nothing goes", async () => {
    const t = await scene();
    await talk(t, "shown");
    net(false);
    await t.tick();
    t.press("보내기");
    await t.tick();
    expect(t.said()).toContain("오프라인이에요");
    net(true);
    await kept(t);
  });
  it("a run not read yet (#478): asked again as Enter does, its words kept", async () => {
    const t = await scene(
      { pathname: "/c/CB", state: { handover: { text: "", chips: [], ask: "slides" } } },
      { runFails: true },
    );
    await talk(t, "shown");
    const before = vi.mocked(conversations.activeRun).mock.calls.length;
    t.press("보내기");
    await t.tick();
    expect(vi.mocked(conversations.activeRun).mock.calls.length).toBe(before + 1);
    await kept(t);
  });
  it("refused by the server: back in the composer, the panel gone, not sent again", async () => {
    const t = await scene();
    t.sent.mockRejectedValue(new ApiError(409, "run_in_progress"));
    await talk(t, "shown");
    t.press("보내기");
    await t.tick();
    await wait(LATER);
    await t.tick();
    expect([t.sent.mock.calls.length, t.area()?.value]).toEqual([1, "내일 날씨"]);
  });
  it("cut at two minutes: in the composer, not sent", async () => {
    const t = await scene();
    const late = vi.spyOn(globalThis, "setTimeout");
    await talk(t, "listening");
    const cap = late.mock.calls.find((c) => c[1] === 120_000)![0] as () => void;
    late.mockRestore();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
    cap();
    clock.mockRestore();
    await t.tick();
    mic.recorder().deliver();
    await t.tick();
    t.written[0]!.ok("긴 말");
    await t.tick();
    expect(t.said()).toContain("2분까지");
    await kept(t, "긴 말");
  });
  it("locked while shown: kept", async () => {
    const t = await scene();
    await talk(t, "shown");
    t.outbox.setLocked(true);
    await t.tick();
    t.outbox.setLocked(false);
    await kept(t);
  });
  it.each(["asking", "listening", "closing", "writing"] as const)(
    "a file in while %s: the recording goes with the panel, the microphone off",
    async (st) => {
      const t = await scene();
      await talk(t, st);
      drop(page!.win, "a.exe");
      await t.tick();
      if (st === "asking") mic.asked[0]!.grant();
      await t.tick();
      expect([t.area() !== undefined, t.button("눌러서 말하기"), mic.closed()]).toEqual([
        true,
        undefined,
        true,
      ]);
      expect(t.button("끝내기")).toBeUndefined();
      t.written[0]?.ok("늦은 글");
      await t.tick();
      await kept(t, "");
    },
  );
  it("🎤 as ever: another recording being worked on ends it at once", async () => {
    const t = await scene();
    await t.speak();
    t.written[0]!.no(new ApiError(409, "dictation_busy"));
    await t.tick();
    expect([t.said().includes(DICTATION_TEXT.busy), !!t.button("음성으로 입력")]).toEqual([true, true]);
  });
  it("🎤 as ever: by hand only", async () => {
    const t = await scene();
    await t.speak();
    t.written[0]!.ok("손으로");
    await t.tick();
    await kept(t, "손으로");
  });
  it.each([
    ["its run known with the list, then refused", false],
    ["listed first, its run known later", true],
  ])(
    "a new chat: the panel goes along, the time once question and reply are known — %s",
    async (_, first) => {
      const t = await scene("/");
      const start = { runtime: "claude-code", model: "m", effort: null, useShared: false };
      t.qc.setQueryData(["settings", "defaults"], { start });
      await t.tick();
      vi.spyOn(conversations, "create").mockResolvedValue({
        id: "CN",
        owned: true,
        title: "x",
        settings: { runtime: "claude-code", model: "m", effort: null, useShared: false },
      } as never);
      Object.assign(page!.win, { location: { pathname: "/" } });
      await talk(t, "shown");
      expect(t.sent).not.toHaveBeenCalled();
      let refuse!: (e: unknown) => void;
      t.sent.mockImplementation(() => new Promise((_, no) => (refuse = no)));
      t.press("보내기");
      for (let i = 0; i < 6; i++) await t.tick();
      expect(t.sent.mock.calls.map((c) => c.slice(0, 2))).toEqual([["CN", "내일 날씨"]]);
      expect([t.area(), await shows(t, "CN")]).toEqual([undefined, "waiting"]);
      if (first) {
        unanswered();
        t.rows.push(...pair(1, Date.now() - 7_000, {}, t.outbox.snapshot()[0]!.tag!, "CN"));
        // The list ended its entry; which answer is being made is not known yet.
        expect([await shows(t, "CN"), taken(t)]).toEqual(["waiting", []]);
        await wait(1100);
        expect(now(t)).toBe("waiting");
        run.live = reply(1);
        t.qc.setQueryData(["conversation", "CN"], (c: object) => ({ ...c, title: "둘" }));
        expect(await shows(t, "CN")).toMatch(/^0:(?:0[89]|1[0-2])$/);
        expect([taken(t), t.sent.mock.calls.length]).toEqual([[], 1]);
        return;
      }
      t.rows.push(...pair(1, Date.now() - 7_000, {}, null, "CN"));
      run.live = reply(1);
      t.qc.setQueryData(["conversation", "CN"], (c: object) => ({ ...c, title: "둘" }));
      expect(await shows(t, "CN")).toMatch(/^0:0[7-9]$/);
      run.live = null;
      t.rows.length = 0;
      // Refused there, the composer it was sent from gone: it stays in the outbox as ever, and nothing sends it again.
      refuse(new ApiError(409, "run_in_progress"));
      for (let i = 0; i < 3; i++) await t.tick();
      await wait(LATER);
      expect([taken(t), t.sent.mock.calls.length]).toEqual([[["내일 날씨", "refused"]], 1]);
      expect(await shows(t, "CN")).toBe("its turn");
    },
  );
  it("whatever comes, in any order: nothing is sent unless 보내기 was pressed — then once", async () => {
    // A generator of its own: the same orders every time.
    let seed = 20270101;
    const next = () => ((seed = (seed * 48271) % 2147483647) - 1) / 2147483646;
    let went = 0;
    for (let i = 0; i < 30; i++) {
      const t = await scene();
      t.press("말하기");
      await t.tick();
      const order: string[] = [];
      for (const st of STAGES) {
        if (st === "asking" && !t.button("잠시만요")) break;
        if (st === "closing" && !t.button("다 말했어요")) break;
        if (order.some((o) => o !== "offline" && o !== "reply")) break;
        await on(t, st);
        if (next() > 0.35) continue;
        const what = ["offline", "hidden", "locked", "file", "left", "reply"][Math.floor(next() * 6)]!;
        order.push(what);
        if (what === "offline") for (const up of [false, true]) net(up);
        if (what === "hidden") for (const on of [true, false]) await hide(t, on);
        if (what === "locked") for (const on of [true, false]) t.outbox.setLocked(on);
        if (what === "file") drop(page!.win, "a.exe");
        if (what === "left") await t.nav("/c/CB");
        if (what === "reply")
          for (const l of [live(), live("done"), null]) {
            run.live = l;
            await redraw(t);
          }
        await t.tick();
      }
      // Whatever comes late.
      for (const w of t.written) w.ok("늦은 글");
      await wait(LATER);
      await t.tick();
      expect([order, texts(t), taken(t)]).toEqual([order, [], []]);
      if (t.button("고치기")) {
        t.press("보내기");
        await wait(LATER);
        expect([order, texts(t)]).toEqual([order, ["내일 날씨"]]);
        went++;
      }
      page!.unmount();
      page = undefined;
      vi.restoreAllMocks();
      mic = fakeMic();
    }
    expect(went).toBeGreaterThan(5);
  }, 20_000);
});

describe("C3: another recording being worked on (#655)", () => {
  const busy = () => new ApiError(409, "dictation_busy");
  async function writing(again = true) {
    vi.useFakeTimers();
    const sent: { no: (e: unknown) => void; ok: (s: string) => void; signal: AbortSignal }[] = [];
    const typed: string[] = [];
    const voice = new Dictation({
      send: (_s, _a, signal) => new Promise((ok, no) => void sent.push({ ok, no, signal })),
      put: (w) => void typed.push(w),
      locked: () => false,
    });
    const turn = () => vi.advanceTimersByTimeAsync(0);
    voice.start("me", again);
    mic.asked.at(-1)!.grant();
    await turn();
    await vi.advanceTimersByTimeAsync(1000);
    voice.finish();
    mic.recorder().deliver();
    await turn();
    return { voice, sent, typed, turn };
  }
  afterEach(() => vi.useRealTimers());
  it("another recording worked on: the same one again, until it is taken", async () => {
    const t = await writing();
    for (let i = 0; i < 2; i++) {
      t.sent[i]!.no(busy());
      await vi.advanceTimersByTimeAsync(DICTATION_LIMITS.busyEveryMs);
    }
    expect(t.sent.length).toBe(3);
    t.sent[2]!.ok("말");
    await t.turn();
    expect([t.typed, t.voice.busy()]).toEqual([["말"], false]);
  });
  it("ten seconds from the first: no new request, said", async () => {
    const t = await writing();
    const from = Date.now();
    let last = 0;
    for (let i = 0; t.voice.busy() && i < 30; i++) {
      if (t.sent.length > i) {
        last = Date.now() - from;
        t.sent[i]!.no(busy());
      }
      await vi.advanceTimersByTimeAsync(DICTATION_LIMITS.busyEveryMs);
    }
    expect([last < 10_000, t.sent.length]).toEqual([true, 10]);
    expect(t.voice.snapshot().note!.text).toBe(DICTATION_TEXT.busy);
  });
  it("given up on while it waits: nothing more is asked", async () => {
    const t = await writing();
    t.sent[0]!.no(busy());
    await t.turn();
    t.voice.cancel();
    await vi.advanceTimersByTimeAsync(20_000);
    expect([t.sent.length, t.typed]).toEqual([1, []]);
  });
  it.each([
    [true, new ApiError(409, "account_mismatch"), DICTATION_TEXT.failed],
    [false, busy(), DICTATION_TEXT.busy],
  ])("another 409, or 🎤 (%s): said at once", async (again, e, text) => {
    const t = await writing(again);
    t.sent[0]!.no(e);
    await t.turn();
    expect([t.voice.busy(), t.voice.snapshot().note!.text]).toEqual([false, text]);
  });
});

describe("quiet ends it (#655)", () => {
  const later = (ms: number, then: () => void) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + ms);
    then();
    clock.mockRestore();
  };
  /** A hint a screen reader does not say. */
  const silent = (words: string) => {
    const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
    const textOf = (n: Node): string => (n.nodeValue ?? n.textContent) + n.kids.map(textOf).join("");
    return all(page!.box as unknown as Node).some(
      (n) => n.attrs.get("aria-hidden") === "true" && textOf(n).includes(words),
    );
  };
  beforeEach(() => {
    hush.tell = undefined;
    hush.stopped = 0;
  });
  it("counted, a sound again, then over: written and shown, for 보내기 — the microphone and the meter off", async () => {
    const t = await scene();
    await talk(t, "listening");
    expect(t.said()).toContain("말을 멈추면 3초 뒤에 끝나요");
    hush.tell!(2);
    await t.tick();
    expect([t.said().includes("2"), t.said().includes("초 뒤에 끝내요")]).toEqual([true, true]);
    // What stood there stays for a screen reader: coming back, it would be read anew.
    expect([silent("초 뒤에 끝내요"), silent("말을 멈추면"), !!t.button("다 말했어요")]).toEqual([
      true,
      false,
      true,
    ]);
    expect(t.said()).toContain("말을 멈추면 3초 뒤에 끝나요");
    hush.tell!(null);
    await t.tick();
    expect(t.said()).not.toContain("초 뒤에 끝내요");
    later(5000, () => hush.tell!(0));
    await t.tick();
    expect([mic.closed(), hush.stopped > 0, t.said().includes("글로 바꾸는 중")]).toEqual([true, true, true]);
    await on(t, "writing");
    await on(t, "shown");
    expect(t.said()).toContain("확인하고 보내기를 누르세요.");
    await wait(LATER);
    expect(texts(t)).toEqual([]);
    t.press("보내기");
    await t.tick();
    expect(texts(t)).toEqual(["내일 날씨"]);
  });
  it.each([
    ["unheard", "말소리가 잘 들리지 않아요"],
    ["blind", "여기서는 저절로 끝나지 않아요"],
  ])("%s: said, and 다 말했어요 ends it", async (how, words) => {
    const t = await scene();
    await talk(t, "listening");
    hush.tell!(how);
    await t.tick();
    expect([t.said().includes(words), silent(words), mic.closed()]).toEqual([true, false, false]);
    await on(t, "closing");
    await on(t, "writing");
    await on(t, "shown");
    expect(t.said()).toContain("내일 날씨");
  });
  it.each(["silent", "failed"] as const)(
    "over by itself, %s: nothing sent, said, its turn again",
    async (how) => {
      const t = await scene();
      await talk(t, "listening");
      later(5000, () => hush.tell!(0));
      await on(t, "writing");
      if (how === "silent") t.written[0]!.ok("");
      else t.written[0]!.no(new ApiError(500, "dictation_failed"));
      await t.tick();
      expect([t.said().includes(DICTATION_TEXT[how]), !!t.button("눌러서 말하기"), texts(t)]).toEqual([
        true,
        true,
        [],
      ]);
    },
  );
  it("취소, and its late word: nothing more; the meter off", async () => {
    const t = await scene();
    await talk(t, "listening");
    t.press("취소");
    later(5000, () => hush.tell!(0));
    await t.tick();
    expect([hush.stopped > 0, mic.closed(), t.written.length, !!t.button("눌러서 말하기")]).toEqual([
      true,
      true,
      0,
      true,
    ]);
  });
  it("another conversation opened while it is counted: the microphone and the meter off, nothing of it there", async () => {
    const t = await scene();
    await talk(t, "listening");
    hush.tell!(1);
    await t.nav("/c/CB");
    expect([hush.stopped > 0, mic.closed()]).toEqual([true, true]);
    later(5000, () => hush.tell!(0));
    await t.tick();
    expect([t.written.length, texts(t), t.area()!.value]).toEqual([0, [], ""]);
  });
  it.each(["two minutes", "the microphone lost"])(
    "%s: the meter off, a late word does nothing",
    async (how) => {
      vi.useFakeTimers();
      try {
        const put = vi.fn();
        const voice = new Dictation({ send: async () => "말", put, locked: () => false });
        voice.start("me", true);
        const track = mic.asked.at(-1)!.grant();
        await vi.advanceTimersByTimeAsync(1000);
        hush.tell!("unheard");
        expect([voice.snapshot().hush, hush.stopped]).toEqual(["unheard", 0]);
        if (how === "two minutes") await vi.advanceTimersByTimeAsync(DICTATION_LIMITS.maxSeconds * 1000);
        else track.dispatchEvent(new Event("ended"));
        expect([hush.stopped > 0, mic.closed(), voice.snapshot().hush]).toEqual([true, true, null]);
        const phase = voice.snapshot().phase;
        for (const h of [1, 0]) hush.tell!(h);
        expect([voice.snapshot().phase, voice.snapshot().hush]).toEqual([phase, null]);
        if (how !== "two minutes") return;
        mic.recorder().deliver();
        await vi.advanceTimersByTimeAsync(0);
        // Cut at two minutes: into the composer, as ever.
        expect(put.mock.calls).toEqual([["말", true]]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("🎤 as ever: not watched", async () => {
    const t = await scene();
    await t.speak("listening");
    expect(hush.tell).toBeUndefined();
  });
});
