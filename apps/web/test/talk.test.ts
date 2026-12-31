import { createElement as h } from "react";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DICTATION_LIMITS, MEETING_LIMITS } from "@agentlee/shared";
import { ChatPage, NewChatPage } from "../src/pages/ChatPage.js";
import { Outbox, OutboxContext } from "../src/chat/outbox.js";
import { Dictation, DICTATION_TEXT } from "../src/chat/dictation.js";
import { Talk } from "../src/chat/talk.js";
import type { LiveReply } from "../src/chat/stream.js";
import { ApiError, conversations, dictationApi, files, meetingsApi, research, settings } from "../src/api.js";
import { recorder } from "../src/meeting/recorder.js";
import { FakeElement, drop, fakePage, stage } from "./helpers/fake-page.js";
import { FileDropContext, FileDropLayer } from "../src/chat/FileDrop.js";
import { fakeMic } from "./helpers/fake-mic.js";

/**
 * 말하기 (#655) as it is wired: the real `ChatPage` and `NewChatPage`, composer, panel and `Outbox` — the API, the
 * microphone and the thread's machinery are fakes, and the two seconds the words are shown are 0.15 (`SHOW_MS`).
 */

const run = vi.hoisted(() => ({ live: null as unknown }));
/** The chip as the page gives it (#480): what it shows, and a change made on it. */
const chip = vi.hoisted(() => ({ props: null as unknown }));
/** The new chat's target, answered by hand. */
const gate = vi.hoisted(() => ({ on: false, answers: [] as ((v: unknown) => void)[] }));
vi.mock("../src/chat/talk.js", async (orig) => ({ ...(await orig<object>()), SHOW_MS: 150 }));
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** `runFails`: whether a reply is being made there cannot be read. */
async function scene(at: string | object = "/c/CA", o: { available?: boolean; runFails?: boolean } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const outbox = new Outbox("me");
  vi.spyOn(settings, "defaults").mockResolvedValue({} as never);
  vi.spyOn(settings, "usableRuntimes").mockResolvedValue([] as never);
  vi.spyOn(files, "list").mockResolvedValue([]);
  vi.spyOn(conversations, "messages").mockResolvedValue({ items: [], nextBefore: null } as never);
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
const SHOWN = 260;
const STAGES = ["asking", "listening", "closing", "writing", "shown"] as const;
type Stage = (typeof STAGES)[number];
/** From the stage before to that one. */
async function on(t: T, stage: Stage, words = "내일 날씨") {
  if (stage === "asking") t.press("눌러서 말하기");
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
  await wait(SHOWN);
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
  it("heard, shown, sent once; then the turn again", async () => {
    const t = await scene();
    await talk(t, "shown");
    expect(t.sent).not.toHaveBeenCalled();
    expect([t.area(), t.said().includes("내일 날씨")]).toEqual([undefined, true]);
    await wait(SHOWN);
    await t.tick();
    expect(texts(t)).toEqual(["내일 날씨"]);
    expect(t.said()).toContain("답을 만드는 중");
    await wait(SHOWN);
    expect(t.sent).toHaveBeenCalledTimes(1);
  });
  it("지금 보내기, twice, and the time over: once", async () => {
    const t = await scene();
    await talk(t, "shown");
    const b = t.propsOf(t.button("지금 보내기")!);
    (b.onClick as () => void)();
    (b.onClick as () => void)();
    await wait(SHOWN);
    await t.tick();
    expect(t.sent).toHaveBeenCalledTimes(1);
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
  it.each([undefined, "done"])(
    "a reply on its way here meanwhile (%s): kept, and not sent once it is over",
    async (st) => {
      const t = await scene();
      await talk(t, "shown");
      run.live = live(st);
      t.qc.setQueryData(["conversation", "CA"], (c: object) => ({ ...c, title: "둘" }));
      await t.tick();
      await wait(SHOWN);
      await t.tick();
      expect(t.said()).toContain("답변이 끝난 뒤에 보낼 수 있어요.");
      run.live = null;
      t.qc.setQueryData(["conversation", "CA"], (c: object) => ({ ...c, title: "셋" }));
      await t.tick();
      await kept(t);
    },
  );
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
  it("a new chat's first words: shown, never by themselves; 보내기: the composer's own send", async () => {
    gate.on = true;
    const t = await scene("/");
    const make = vi.spyOn(conversations, "create").mockImplementation(() => new Promise(() => {}));
    await talk(t, "shown");
    await wait(SHOWN * 2);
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
      await wait(SHOWN);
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
  it("a reply begun elsewhere later on is not timed from its own last one", async () => {
    const t = await scene();
    await talk(t, "shown");
    await wait(SHOWN);
    await t.tick();
    expect(t.said()).toMatch(/답을 만드는 중 0:0\d/);
    // Its reply over.
    for (const e of t.outbox.snapshot()) t.outbox.remove(e.key);
    await t.tick();
    expect(t.button("눌러서 말하기")).toBeDefined();
    await wait(1100);
    await t.tick();
    run.live = live();
    t.qc.setQueryData(["conversation", "CA"], (c: object) => ({ ...c, title: "셋" }));
    await t.tick();
    expect(t.said()).toContain("답을 만드는 중");
    expect(t.said()).not.toMatch(/답을 만드는 중 \d/);
  });
  it.each([...STAGES, "turn"] as const)(
    "a file its list brings back while %s: the panel and the recording go",
    async (st) => {
      vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as never);
      const t = await scene();
      if (st === "turn") t.press("말하기");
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
      if (st === "turn") t.press("말하기");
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
        await wait(SHOWN);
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
    await wait(SHOWN);
    await t.tick();
    expect([texts(t), taken(t), mic.closed()]).toEqual([[], [], true]);
    expect(t.said()).toContain("화면을 떠나서 멈췄어요");
    if (st === "shown") expect(t.area()!.value).toBe("내일 날씨");
    else expect(t.button("눌러서 말하기")).toBeDefined();
  });
  it("another conversation while shown: not sent, nothing there", async () => {
    const t = await scene();
    await talk(t, "shown");
    await t.nav("/c/CB");
    await wait(SHOWN);
    expect([texts(t), t.area()!.value]).toEqual([[], ""]);
  });
  it.each(["asking", "listening", "closing", "writing", "busy", "shown"] as const)(
    "the network gone and back while %s: its words in the panel, by hand only — once",
    async (st) => {
      const t = await scene();
      await talk(t, st === "busy" ? "writing" : st);
      if (st === "busy") {
        t.written[0]!.no(new ApiError(409, "dictation_busy"));
        await t.tick();
      }
      net(false);
      await t.tick();
      net(true);
      await t.tick();
      if (st === "asking") await on(t, "listening");
      if (st === "asking" || st === "listening") await on(t, "closing");
      if (st !== "writing" && st !== "busy" && st !== "shown") await on(t, "writing");
      if (st === "busy") await wait(DICTATION_LIMITS.busyEveryMs + 50);
      if (st !== "shown") t.written.at(-1)!.ok("내일 날씨");
      await t.tick();
      await wait(SHOWN * 2);
      await t.tick();
      expect([texts(t), taken(t), t.said().includes("내일 날씨")]).toEqual([[], [], true]);
      t.press("보내기");
      await t.tick();
      await wait(SHOWN);
      expect(texts(t)).toEqual(["내일 날씨"]);
      expect(t.said()).toContain("답을 만드는 중");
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
    await wait(SHOWN);
    await t.tick();
    expect(vi.mocked(conversations.activeRun).mock.calls.length).toBe(before + 1);
    await kept(t);
  });
  it("refused by the server: back in the composer, the panel gone, not sent again", async () => {
    const t = await scene();
    t.sent.mockRejectedValue(new ApiError(409, "run_in_progress"));
    await talk(t, "shown");
    await wait(SHOWN);
    await t.tick();
    await wait(SHOWN);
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
  it("its time over long after (asleep): kept", async () => {
    const t = await scene();
    await talk(t, "shown");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    await wait(SHOWN);
    clock.mockRestore();
    await t.tick();
    expect(t.said()).toContain("화면을 떠나서");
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
  it("a new chat: the panel goes along to its conversation", async () => {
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
    await wait(SHOWN);
    expect(t.sent).not.toHaveBeenCalled();
    let refuse!: (e: unknown) => void;
    t.sent.mockImplementation(() => new Promise((_, no) => (refuse = no)));
    t.press("보내기");
    for (let i = 0; i < 6; i++) await t.tick();
    expect(t.sent.mock.calls.map((c) => c.slice(0, 2))).toEqual([["CN", "내일 날씨"]]);
    expect([t.area(), t.said().includes("답을 만드는 중")]).toEqual([undefined, true]);
    // Refused there, the composer it was sent from gone: it stays in the outbox as ever, and nothing sends it again.
    refuse(new ApiError(409, "run_in_progress"));
    for (let i = 0; i < 3; i++) await t.tick();
    await wait(SHOWN);
    expect([taken(t), t.sent.mock.calls.length]).toEqual([[["내일 날씨", "refused"]], 1]);
    expect(t.button("눌러서 말하기")).toBeDefined();
  });
  /** A generator of its own: the same orders every time. */
  const dice = (seed: number) => () => ((seed = (seed * 48271) % 2147483647) - 1) / 2147483646;
  it("in any order: a turn that may not go by itself any more never does", () => {
    const next = dice(655);
    let byItself = 0;
    for (let i = 0; i < 20_000; i++) {
      const talk = new Talk();
      const lost = new Set<object>();
      const went = new Set<object>();
      for (let k = 0; k < 14; k++) {
        const turn = talk.snapshot().turn;
        const what = Math.floor(next() * 9);
        if (what === 0) talk.open();
        if (what === 1) talk.begin(next() < 0.8);
        if (what === 2 || what === 3) talk.hear("말");
        if (what === 4) talk.byHand();
        if (what === 5) talk.stopped("멈춤");
        if (what === 6) talk.close();
        if (what === 7) talk.sent();
        // An old turn's time too.
        for (const t of [...lost, ...(turn ? [turn] : [])] as never[])
          if (what === 8 && talk.go(t, true)) {
            expect([lost.has(t), went.has(t)]).toEqual([false, false]);
            went.add(t);
            byItself++;
          }
        if (turn && !turn.auto) lost.add(turn);
        if (turn && what >= 4 && what <= 7) lost.add(turn);
        for (const t of lost) expect((t as { auto: boolean }).auto).toBe(false);
      }
    }
    expect(byItself).toBeGreaterThan(100);
  });
  it("in any order, on the screen: once stopped, it never goes by itself", async () => {
    const next = dice(20270101);
    let alone = 0;
    for (let i = 0; i < 40; i++) {
      const t = await scene();
      t.press("말하기");
      await t.tick();
      let stopped = false;
      const order: string[] = [];
      for (const st of STAGES) {
        const ready =
          st === "asking" ? t.button("눌러서 말하기") : st === "closing" ? t.button("다 말했어요") : true;
        if (!ready) break;
        if (stopped && order.some((o) => o !== "offline")) break;
        await on(t, st);
        if (next() > 0.25) continue;
        const what = ["offline", "hidden", "locked", "file", "left"][Math.floor(next() * 5)]!;
        order.push(what);
        stopped = true;
        if (what === "offline") {
          net(false);
          if (next() < 0.5) await t.tick();
          net(true);
        }
        if (what === "hidden") {
          await hide(t);
          await hide(t, false);
        }
        if (what === "locked") for (const on of [true, false]) t.outbox.setLocked(on);
        if (what === "file") drop(page!.win, "a.exe");
        if (what === "left") await t.nav("/c/CB");
        await t.tick();
      }
      // Whatever comes late.
      for (const w of t.written) w.ok("늦은 글");
      await wait(SHOWN);
      await t.tick();
      if (!stopped) alone++;
      expect([order, texts(t).length, taken(t).length]).toEqual([order, stopped ? 0 : 1, stopped ? 0 : 1]);
      page!.unmount();
      page = undefined;
      vi.restoreAllMocks();
      mic = fakeMic();
    }
    expect(alone).toBeGreaterThan(3);
  }, 60_000);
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
