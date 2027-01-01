import { createElement as h } from "react";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MEETING_LIMITS, type UploadedFile } from "@agentlee/shared";
import { ChatPage, NewChatPage } from "../src/pages/ChatPage.js";
import { Outbox, OutboxContext } from "../src/chat/outbox.js";
import { DICTATION_TEXT } from "../src/chat/dictation.js";
import type { LiveReply } from "../src/chat/stream.js";
import { ApiError, conversations, dictationApi, files, meetingsApi, research, settings } from "../src/api.js";
import { recorder } from "../src/meeting/recorder.js";
import { FakeElement, fakePage, stage } from "./helpers/fake-page.js";
import { fakeMic } from "./helpers/fake-mic.js";

/**
 * Speech into the composer (#477) as it is wired: the real `ChatPage` and `NewChatPage`, composer, `Outbox`, meeting
 * start and recorders — the API, the microphone and the thread's machinery are fakes.
 */

const run = vi.hoisted(() => ({ live: null as unknown }));
/** The chip as the page gives it (#480): what it shows, and a change made on it. */
const chip = vi.hoisted(() => ({ props: null as unknown }));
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
  fakePage();
  mic = fakeMic();
  run.live = null;
});
afterEach(() => {
  page?.unmount();
  page = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));

async function scene(at = "/c/CA", o: { available?: boolean } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const outbox = new Outbox("me");
  vi.spyOn(settings, "defaults").mockResolvedValue({} as never);
  vi.spyOn(settings, "usableRuntimes").mockResolvedValue([] as never);
  vi.spyOn(files, "list").mockResolvedValue([]);
  vi.spyOn(conversations, "messages").mockResolvedValue({ items: [], nextBefore: null } as never);
  vi.spyOn(conversations, "get").mockImplementation(
    async (id: string) => ({ id, owned: true, title: "대화", runtime: "claude-code" }) as never,
  );
  vi.spyOn(conversations, "activeRun").mockResolvedValue(null as never);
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
  let go!: NavigateFunction;
  const Nav = () => {
    go = useNavigate();
    return null;
  };
  page = stage(() =>
    h(
      MemoryRouter,
      { initialEntries: [at] },
      h(Nav),
      h(
        QueryClientProvider,
        { client: qc },
        h(
          OutboxContext.Provider,
          { value: outbox },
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
    said,
    nav: async (to: string) => {
      void go(to);
      await tick();
    },
  };
}
const STAGES = ["asking", "listening", "closing", "writing"] as const;
const MIC = "음성으로 입력";

describe("C1: into the composer, after what is typed (#477)", () => {
  it("typed, said, corrected, sent by hand — never by itself; under the account it began with", async () => {
    const t = await scene();
    await t.type("내일 서울");
    await t.speak();
    expect(t.written.map((w) => w.account)).toEqual(["me"]);
    t.written[0]!.ok("날씨 알려 줘");
    await t.tick();
    expect(t.area()).toMatchObject({ value: "내일 서울 날씨 알려 줘", readOnly: false });
    expect(t.said()).toContain(DICTATION_TEXT.done);
    expect(t.sent).not.toHaveBeenCalled();
    expect(mic.closed()).toBe(true);
    await t.type("내일 서울 날씨 알려 줘!");
    expect(t.said()).not.toContain(DICTATION_TEXT.done);
    t.enter();
    await t.tick();
    expect(t.sent.mock.calls.map((c) => c[1])).toEqual(["내일 서울 날씨 알려 줘!"]);
  });

  it("no button where it is not available, or this browser cannot record a WebM", async () => {
    expect((await scene("/c/CA", { available: false })).button(MIC)).toBeUndefined();
    page!.unmount();
    vi.mocked(dictationApi.available).mockClear();
    vi.stubGlobal("MediaRecorder", undefined);
    expect((await scene()).button(MIC)).toBeUndefined();
    expect(dictationApi.available).not.toHaveBeenCalled();
  });
});

describe("C6: refused for the account's permission (#477)", () => {
  it("taken away meanwhile: said once, 🎤 gone, the text kept", async () => {
    const t = await scene();
    await t.type("쓰던 글");
    await t.speak();
    // The server says no from now on.
    vi.mocked(dictationApi.available).mockResolvedValue(false);
    t.written[0]!.no(new ApiError(403, "dictation_not_allowed"));
    await t.tick();
    expect(t.button(MIC)).toBeUndefined();
    expect(t.said()).toContain(DICTATION_TEXT.denied);
    expect(t.area()).toMatchObject({ value: "쓰던 글", readOnly: false });
    await t.type("쓰던 글!");
    expect(t.said()).not.toContain(DICTATION_TEXT.denied);
    expect(t.button(MIC)).toBeUndefined();
  });

  it("gone at once, before the server is asked again; back if it says yes by then", async () => {
    const t = await scene();
    await t.speak();
    let answer!: (yes: boolean) => void;
    vi.mocked(dictationApi.available).mockImplementation(() => new Promise((r) => (answer = r)));
    t.written[0]!.no(new ApiError(403, "dictation_not_allowed"));
    await t.tick();
    expect(t.button(MIC)).toBeUndefined();
    answer(true);
    await t.tick();
    expect(t.button(MIC)).toBeDefined();
  });

  it.each([
    new ApiError(500, "dictation_failed"),
    new ApiError(503, "dictation_unavailable"),
    new ApiError(409, "dictation_busy"),
    new ApiError(403, "access_denied"),
    new ApiError(403, "unknown"),
    new TypeError("Failed to fetch"),
  ])("any other failure keeps 🎤 (%s)", async (e) => {
    const t = await scene();
    await t.speak();
    t.written[0]!.no(e);
    await t.tick();
    expect(t.button(MIC)).toBeDefined();
    expect(dictationApi.available).toHaveBeenCalledTimes(1);
  });
});

describe("T2: nothing is sent while it is busy (#477, C2)", () => {
  it.each(STAGES)(
    "%s: Enter, 보내기 and 깊이 조사 send nothing and say why; the text cannot be changed",
    async (stage) => {
      const t = await scene();
      await t.type("보내지 마");
      await t.speak(stage);
      t.enter();
      t.press("보내기");
      t.press("깊이 조사");
      await t.tick();
      expect([t.sent.mock.calls, t.asked.mock.calls]).toEqual([[], []]);
      expect(t.said()).toContain(DICTATION_TEXT.held);
      expect(t.area()).toMatchObject({ value: "보내지 마", readOnly: true });
      // Cancelled: as it was, and free again.
      t.press("취소");
      await t.tick();
      expect(mic.closed()).toBe(true);
      expect(t.area()).toMatchObject({ value: "보내지 마", readOnly: false });
      t.enter();
      await t.tick();
      expect(t.sent).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["Enter", "보내기", "깊이 조사"])("%s alone says why, and starts nothing", async (way) => {
    const t = await scene();
    await t.type("보내지 마");
    await t.speak("listening");
    expect(t.said()).not.toContain(DICTATION_TEXT.held);
    if (way === "Enter") t.enter();
    else t.press(way);
    await t.tick();
    expect(t.said()).toContain(DICTATION_TEXT.held);
    expect([t.sent.mock.calls, t.asked.mock.calls]).toEqual([[], []]);
  });

  it("an Enter held down while the words come in sends nothing", async () => {
    const t = await scene();
    await t.speak();
    t.enter();
    t.written[0]!.ok("내일 날씨");
    for (let i = 0; i < 20; i++) {
      t.enter(true);
      await Promise.resolve();
    }
    await t.tick();
    t.enter(true);
    await t.tick();
    expect(t.area()!.value).toBe("내일 날씨");
    expect(t.sent).not.toHaveBeenCalled();
  });

  it("■ 중지, the one that only says why and 보내기 are three elements: no press goes from one to the next", async () => {
    const reply = (runId: string): LiveReply => ({
      runId,
      messageId: `M${runId}`,
      parts: [],
      notices: [],
      reconnecting: false,
      status: "streaming",
    });
    run.live = reply("R");
    const t = await scene();
    await t.type("쓰던 글");
    await t.speak();
    const stop = t.button("■ 중지")!;
    expect(t.button("보내기")).toBeUndefined();
    // The reply is over first, then the words are in.
    run.live = null;
    await t.tick();
    const held = t.button("보내기")!;
    expect(t.propsOf(held)["aria-disabled"]).toBe(true);
    t.written[0]!.ok("내일 날씨");
    await t.tick();
    const send = t.button("보내기")!;
    expect(new Set([stop, held, send]).size).toBe(3);
    // Another reply, over with nothing said.
    run.live = reply("R2");
    await t.tick();
    const again = t.button("■ 중지")!;
    run.live = null;
    await t.tick();
    expect(t.button("보내기")).toBeDefined();
    expect(t.button("보내기")).not.toBe(again);
    expect([t.sent.mock.calls, t.asked.mock.calls]).toEqual([[], []]);
  });

  describe.each(["보내기", "깊이 조사"])(
    "%s while it is busy is another button, that sends nothing",
    (name) => {
      it.each(["the words", "a failure", "취소"])("until %s: the one that sends is new", async (end) => {
        const t = await scene();
        await t.type("쓰던 글");
        const before = t.button(name)!;
        await t.speak();
        const held = t.button(name)!;
        expect(held).not.toBe(before);
        expect(t.propsOf(held)).toMatchObject({ "aria-disabled": true, disabled: false });
        const press = t.propsOf(held).onClick as () => void;
        if (end === "the words") t.written[0]!.ok("내일 날씨");
        else if (end === "a failure") t.written[0]!.no(new ApiError(500, "dictation_failed"));
        else t.press("취소");
        await t.tick();
        const after = t.button(name)!;
        expect(after).not.toBe(held);
        expect(t.propsOf(after)["aria-disabled"]).toBeUndefined();
        // The one that is gone, pressed after all: nothing.
        press();
        await t.tick();
        expect([t.sent.mock.calls, t.asked.mock.calls]).toEqual([[], []]);
        t.press(name);
        await t.tick();
        expect(t.sent.mock.calls.length + t.asked.mock.calls.length).toBe(1);
      });
    },
  );

  it.each(["before the run ended", "the send's timer already set"])(
    "a queued Enter is dropped by 🎤 — %s",
    async (when) => {
      run.live = {
        runId: "R",
        messageId: "M",
        parts: [],
        notices: [],
        reconnecting: false,
        status: "complete",
      } satisfies LiveReply;
      const t = await scene();
      await t.type("줄 선 글");
      t.enter();
      await t.tick();
      expect(t.said()).toContain("끝나면 바로 보낼게요");
      expect(t.sent).not.toHaveBeenCalled();
      if (when === "before the run ended") {
        t.press(MIC);
        await t.tick();
        run.live = null;
      } else {
        // The run ended: the send is due in a task of its own — 🎤 comes in this one.
        run.live = null;
        await page!.caughtUp();
        t.press(MIC);
      }
      await t.tick();
      expect(mic.getUserMedia).toHaveBeenCalledTimes(1);
      t.press("취소");
      await t.tick();
      await wait(20);
      expect(t.sent).not.toHaveBeenCalled();
      expect(t.area()!.value).toBe("줄 선 글");
    },
  );

  it("🎤 while a refused message is being put back (its files looked at): it does not start; the text comes back", async () => {
    const t = await scene();
    let list!: (files: UploadedFile[]) => void;
    const key = "K1";
    const file = { id: "F1", conversationId: "CA", name: "a.txt", messageId: null } as UploadedFile;
    t.outbox.add({
      key,
      target: "CA",
      draft: null,
      text: "되돌릴 글",
      input: "되돌릴 글",
      fileIds: ["F1"],
      attachments: [{ key: "a", name: "a.txt", status: "done", file } as never],
    });
    t.outbox.fail(key, "refused", "거절됐어요", "invalid_attachment");
    await t.tick();
    vi.mocked(files.list).mockImplementationOnce(() => new Promise((resolve) => (list = resolve)));
    const slot = t.outbox.usableComposer()!;
    const back = slot.take(t.outbox.get(key)!);
    t.press(MIC);
    await t.tick();
    expect(mic.getUserMedia).not.toHaveBeenCalled();
    list([file]);
    expect(await back).toBe(true);
    await t.tick();
    expect(t.area()!.value).toBe("되돌릴 글");
  });

  it("a message refused while it listens stays in the tray — not put into the composer", async () => {
    const t = await scene();
    const slot = t.outbox.usableComposer()!;
    await t.speak("listening");
    t.outbox.add({
      key: "K2",
      target: "CA",
      draft: null,
      text: "돌아온 글",
      input: "돌아온 글",
      fileIds: [],
      attachments: [],
    });
    t.outbox.fail("K2", "refused", "거절됐어요", null);
    await t.tick();
    expect(t.outbox.usableComposer()).toBeUndefined();
    expect(await slot.take(t.outbox.get("K2")!)).toBe(false);
    await t.tick();
    expect(t.area()!.value).toBe("");
    expect(t.outbox.get("K2")!.restoredTo).toBeNull();
    t.press("취소");
    await t.tick();
    expect(t.outbox.get("K2")).toBeDefined();
  });
});

describe("T4: the account (#477)", () => {
  it.each(STAGES)("%s: locked — given up on, and unlocking does not bring it back", async (stage) => {
    const t = await scene();
    await t.type("쓰던 글");
    await t.speak(stage);
    t.outbox.setLocked(true);
    if (stage === "asking") mic.asked[0]!.grant();
    await t.tick();
    expect(mic.closed()).toBe(true);
    expect(t.written.every((w) => w.signal.aborted)).toBe(true);
    t.outbox.setLocked(false);
    for (const w of t.written) w.ok("늦은 말");
    await t.tick();
    expect(t.area()).toMatchObject({ value: "쓰던 글", readOnly: false });
    expect(t.button(MIC)).toBeDefined();
  });

  it("the server found another account's session: locked, nothing comes in", async () => {
    const t = await scene();
    await t.type("쓰던 글");
    await t.speak();
    t.outbox.mismatch();
    t.written[0]!.no(new ApiError(409, "account_mismatch"));
    await t.tick();
    expect(t.area()!.value).toBe("쓰던 글");
    t.press(MIC);
    await t.tick();
    expect(mic.getUserMedia).toHaveBeenCalledTimes(1);
  });
});

describe("T5: moving away and meetings (#477)", () => {
  it.each(STAGES)("%s: A → B → A — closed, and the old answer comes into neither", async (stage) => {
    const t = await scene("/c/CA");
    await t.speak(stage);
    await t.nav("/c/CB");
    if (stage === "asking") mic.asked[0]!.grant();
    await t.tick();
    expect(mic.closed()).toBe(true);
    expect(t.written.every((w) => w.signal.aborted)).toBe(true);
    await t.nav("/c/CA");
    for (const w of t.written) w.ok("옛 말");
    await t.tick();
    expect(t.area()).toMatchObject({ value: "", readOnly: false });
    expect(t.button(MIC)).toBeDefined();
  });

  it("the new-chat screen: said into it, and left", async () => {
    const t = await scene("/");
    await t.speak();
    t.written[0]!.ok("새 대화의 말");
    await t.tick();
    expect(t.area()!.value).toBe("새 대화의 말");
    await t.speak("listening");
    await t.nav("/c/CB");
    expect(mic.closed()).toBe(true);
    expect(t.area()!.value).toBe("");
  });

  it.each(["listening", "writing"] as const)(
    "a meeting begun while %s: the meeting wins, its microphone is its own",
    async (stage) => {
      const t = await scene("/");
      await t.speak(stage);
      vi.spyOn(meetingsApi, "create").mockResolvedValue({
        conversation: { id: "CM" },
        meeting: {},
        recorderSession: "s",
      } as never);
      vi.spyOn(meetingsApi, "stop").mockResolvedValue(undefined as never);
      t.press("🎙️ 회의록 모드로 시작");
      await t.tick();
      const track = mic.asked[1]!.grant();
      await t.tick();
      expect(t.area()).toBeUndefined();
      expect(mic.tracks[0]!.stopped).toBe(true);
      expect(track.stopped).toBe(false);
      expect(recorder.active()).toBe(true);
      // While this tab records a meeting: off, and it says why.
      await t.nav("/c/CA");
      const off = t.button(`${MIC} — ${DICTATION_TEXT.meeting}`)!;
      expect(t.propsOf(off).disabled).toBe(true);
      // The meeting's recording ends (its microphone gone): on again.
      vi.spyOn(meetingsApi, "finish").mockResolvedValue({} as never);
      vi.spyOn(meetingsApi, "upload").mockResolvedValue({} as never);
      track.dispatchEvent(new Event("ended"));
      mic.recorder().deliver();
      await vi.waitFor(() => expect(recorder.active()).toBe(false));
      await t.tick();
      expect(t.button(MIC)).toBeDefined();
    },
  );

  it.each(["listening", "writing"] as const)(
    "a meeting that could not begin while %s: it goes on, the same request's words come in",
    async (stage) => {
      const t = await scene("/");
      await t.speak(stage);
      vi.spyOn(meetingsApi, "create").mockRejectedValue(new ApiError(503, "meeting_unavailable"));
      t.press("🎙️ 회의록 모드로 시작");
      await t.tick();
      const track = mic.asked[1]!.grant();
      await t.tick();
      expect(track.stopped).toBe(true);
      if (stage === "listening") {
        expect(mic.tracks[0]!.stopped).toBe(false);
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValueOnce(now + 2000);
        t.press("끝내기");
        mic.recorder().deliver();
        await t.tick();
      }
      expect(t.written).toHaveLength(1);
      expect(t.written[0]!.signal.aborted).toBe(false);
      t.written[0]!.ok("이어진 말");
      await t.tick();
      expect(t.area()!.value).toBe("이어진 말");
      expect(mic.closed()).toBe(true);
    },
  );
});

describe("#480: the new chat's defaults come with nothing to start on", () => {
  const NOTE = "기본 런타임을 지금 쓸 수 없어요";
  const nothing = async (t: Awaited<ReturnType<typeof scene>>, start: unknown = null) => {
    t.qc.setQueryData(["settings", "defaults"], { start });
    await t.tick();
  };
  const said = (t: Awaited<ReturnType<typeof scene>>) => t.said().split(NOTE).length - 1;

  it("control: nothing put in — the screen says so, no composer", async () => {
    const t = await scene("/");
    await nothing(t);
    expect(t.area()).toBeUndefined();
  });

  it.each([
    ["the permission asked for", "asking", () => {}],
    ["listening", "listening", () => {}],
    ["given up while it was asked for", "asking", (t) => t.press("취소")],
    ["given up while listening", "listening", (t) => t.press("취소")],
    ["the permission refused", "asking", () => mic.asked[0]!.deny()],
    ["the transcription failed", "writing", (t) => t.written[0]!.no(new ApiError(500, "dictation_failed"))],
  ] as [string, (typeof STAGES)[number], (t: Awaited<ReturnType<typeof scene>>) => void][])(
    "nothing typed, 🎤 pressed — %s: the composer stays, nothing is sent",
    async (_name, stage, then) => {
      const t = await scene("/");
      const make = vi.spyOn(conversations, "create");
      await t.speak(stage);
      then(t);
      await t.tick();
      await nothing(t);
      expect(t.area()).toBeDefined();
      expect(said(t)).toBe(1);
      t.enter();
      await t.tick();
      // The one line says why — not 받아쓰기 as well.
      expect(t.said()).not.toContain(DICTATION_TEXT.held);
      expect([make.mock.calls.length, t.sent.mock.calls.length]).toEqual([0, 0]);
    },
  );

  it("said into it before: the words stay, the buttons that send are off", async () => {
    const t = await scene("/");
    await t.speak();
    t.written[0]!.ok("받아쓴 글");
    await t.tick();
    await nothing(t);
    expect(t.area()!.value).toBe("받아쓴 글");
    const send = t.propsOf(t.button("보내기")!);
    expect([send.disabled, String(send.title).startsWith(NOTE)]).toEqual([true, true]);
  });

  it("a meeting started while blocked: no microphone, nothing made; the reason said once, and gone with the block", async () => {
    const t = await scene("/");
    const make = vi.spyOn(meetingsApi, "create");
    await t.type("글");
    await nothing(t);
    t.press("🎙️ 회의록 모드로 시작");
    await t.tick();
    expect([mic.getUserMedia.mock.calls.length, make.mock.calls.length, said(t)]).toEqual([0, 0, 1]);
    await nothing(t, { runtime: "claude-code", model: "m", effort: null, useShared: false });
    expect([said(t), t.area()!.value]).toEqual([0, "글"]);
  });

  it("…blocked while its microphone was asked for: closed, nothing made, said once, and gone with the block", async () => {
    const t = await scene("/");
    const make = vi.spyOn(meetingsApi, "create");
    await t.type("글");
    t.press("🎙️ 회의록 모드로 시작");
    await t.tick();
    await nothing(t);
    const track = mic.asked[0]!.grant();
    await t.tick();
    expect([track.stopped, make.mock.calls.length, said(t)]).toEqual([true, 0, 1]);
    await nothing(t, { runtime: "claude-code", model: "m", effort: null, useShared: false });
    expect(said(t)).toBe(0);
  });

  it("the chip changed before the conversation is made (the account being checked): made and sent as it was at the Enter", async () => {
    const [a, b] = (["claude-code", "codex"] as const).map((runtime) => ({
      runtime,
      model: runtime,
      effort: null,
      useShared: false,
    }));
    vi.spyOn(settings, "preview").mockResolvedValue(b as never);
    const t = await scene("/");
    await nothing(t, a);
    const make = vi.spyOn(conversations, "create").mockResolvedValue({ id: "CN", settings: a } as never);
    const put = vi.spyOn(conversations, "changeSettings");
    let checked!: (v: boolean) => void;
    vi.spyOn(t.outbox, "ready").mockReturnValueOnce(new Promise((ok) => (checked = ok)));
    await t.type("글");
    t.enter();
    await t.tick();
    const shown = () => chip.props as { settings: unknown; onChange: (c: object) => Promise<void> };
    await shown().onChange({ runtime: "codex" });
    await t.tick();
    expect([shown().settings, make.mock.calls.length]).toEqual([b, 0]);
    checked(true);
    await t.tick();
    // Nothing chosen as it was sent: the server's own start, which the chip said.
    expect(make.mock.calls.map((c) => c[0])).toEqual([undefined]);
    expect([put.mock.calls.length, t.sent.mock.calls.map((c) => c[0])]).toEqual([0, ["CN"]]);
  });

  it("a send stopped for it with something typed since: its reason is not said beside the line, nor left after it", async () => {
    const t = await scene("/");
    let answer!: (c: unknown) => void;
    vi.spyOn(conversations, "create").mockReturnValue(new Promise((r) => (answer = r)) as never);
    await t.type("먼저 보낸 글");
    t.enter();
    await t.tick();
    await t.type("새로 쓰는 글");
    answer({ id: "CN", settings: null });
    await t.tick();
    expect(said(t)).toBe(1);
    await nothing(t);
    expect(said(t)).toBe(1);
    expect(t.said()).toContain("보내지 못했어요");
    await nothing(t, { runtime: "claude-code", model: "m", effort: null, useShared: false });
    expect(said(t)).toBe(0);
    await t.type("");
    t.press("입력창으로");
    await t.tick();
    expect([t.area()!.value, said(t), t.sent.mock.calls.length]).toEqual(["먼저 보낸 글", 0, 0]);
  });

  // The order a send's steps and the chip's changes come in: every answer is held and let go as the test says.
  const [A, B] = (["claude-code", "codex"] as const).map((runtime) => ({
    runtime,
    model: runtime,
    effort: null,
    useShared: false,
  }));
  const CHANGED = "런타임이 바뀌어 보내지 않았어요";
  const later = <T>() => {
    let ok!: (v: T) => void;
    let no!: (e: unknown) => void;
    const p = new Promise<T>((r, j) => ((ok = r), (no = j)));
    return { p, ok, no };
  };
  const shownChip = () => (chip.props as { settings: { runtime: string } | null }).settings?.runtime;
  const pickB = () =>
    (chip.props as { onChange: (c: object) => Promise<void> }).onChange({ runtime: "codex" });
  /** A text sent on A, its account being checked (`checked`). */
  const checking = async () => {
    const preview = vi.spyOn(settings, "preview").mockResolvedValue(B as never);
    const t = await scene("/");
    await nothing(t, A);
    const make = vi
      .spyOn(conversations, "create")
      .mockImplementation(async (c) => ({ id: "CN", settings: c ?? A }) as never);
    const checked = later<boolean>();
    vi.spyOn(t.outbox, "ready").mockReturnValueOnce(checked.p);
    await t.type("글");
    t.enter();
    await t.tick();
    return { t, make, checked, preview };
  };

  it("nothing to start on while the account is checked: no conversation is made, the text is back", async () => {
    const { t, make, checked } = await checking();
    await nothing(t);
    checked.ok(true);
    await t.tick();
    expect([make.mock.calls.length, t.sent.mock.calls.length]).toEqual([0, 0]);
    expect([t.area()!.value, said(t)]).toEqual(["글", 1]);
  });

  it("…and a file put in meanwhile: it goes up, in a conversation of its own", async () => {
    const { t, make, checked } = await checking();
    const up = vi.spyOn(files, "upload").mockImplementation(() => new Promise(() => {}));
    await nothing(t);
    const input = t.input();
    (input.onChange as (e: unknown) => void)({ target: { files: [new File(["x"], "b.txt")] } });
    await t.tick();
    checked.ok(true);
    await t.tick();
    expect([make.mock.calls.length, up.mock.calls.map((c) => c[0]), t.sent.mock.calls.length]).toEqual([
      1,
      ["CN"],
      0,
    ]);
  });

  it.each([
    ["picked", false],
    ["its pick refused", true],
  ])("nothing to start on, then another %s: that send stops all the same, and says so", async (_n, no) => {
    const { t, make, checked, preview } = await checking();
    if (no) preview.mockRejectedValue(new ApiError(403, "runtime_not_allowed"));
    await nothing(t);
    await pickB().catch(() => {});
    await t.tick();
    checked.ok(true);
    await t.tick();
    expect([make.mock.calls.length, t.sent.mock.calls.length, t.area()!.value]).toEqual([0, 0, "글"]);
    expect([said(t), t.said().includes(CHANGED)]).toEqual([0, true]);
  });

  it.each([
    ["another default", [B], false],
    ["nothing, then the same again", [null, A], true],
    ["nothing, then another", [null, B], false],
  ])(
    "the default changed while the account is checked — %s: sent only on the one at the Enter",
    async (_n, steps, goes) => {
      const { t, make, checked } = await checking();
      for (const start of steps) await nothing(t, start && { ...start });
      make.mockResolvedValue({ id: "CN", settings: steps.at(-1) } as never);
      vi.mocked(settings.defaults).mockResolvedValue({ start: steps.at(-1) } as never);
      checked.ok(true);
      await t.tick();
      expect(make.mock.calls.map((c) => c[0])).toEqual([undefined]);
      expect(t.sent.mock.calls.map((c) => c[0])).toEqual(goes ? ["CN"] : []);
      expect([t.area()?.value, t.said().includes(CHANGED)]).toEqual([goes ? "" : "글", !goes]);
    },
  );

  // Its conversation being made (its answer held), the default another or a pick approved: it goes only on the
  // runtime it was to go with; stopped, its text is back with one reason, and the next one goes with the chip.
  const HOW = ["Enter", "깊이 조사"] as const;
  it.each(
    HOW.flatMap((how) =>
      (
        [
          ["on A, the default B read since", A, "default", B],
          ["on A, the default B not read", A, "", B],
          ["on A, nothing to start on any more, not read", A, "", null],
          ["nothing read, made on none, the default read since", null, "default", null],
          ["nothing read, made on none, a pick approved since", null, "pick", null],
          ["nothing read, made on A, the default B read since", null, "default", A],
        ] as const
      ).map((c) => [how, ...c] as const),
    ),
  )("%s %s: not sent, told to send again; then it goes with the chip", async (how, _n, at, then, made) => {
    vi.spyOn(settings, "preview").mockResolvedValue(B as never);
    const t = await scene("/");
    if (at) await nothing(t, at);
    const answer = later<unknown>();
    const make = vi.spyOn(conversations, "create").mockReturnValue(answer.p as never);
    const went: string[] = [];
    vi.spyOn(conversations, "changeSettings").mockImplementation(async (id, c) => {
      went.push(`put ${c.runtime}`);
      return { id, settings: { ...B, ...c } } as never;
    });
    t.sent.mockImplementation(async () => (went.push("send"), new Promise(() => {})));
    vi.spyOn(research, "start").mockImplementation(async () => (went.push("send"), new Promise(() => {})));
    await t.type("글");
    if (how === "Enter") t.enter();
    else t.press("깊이 조사");
    await t.tick();
    if (then === "default") await nothing(t, B);
    if (then === "pick") await pickB();
    await t.tick();
    // What the server has now is read again by the page.
    vi.mocked(settings.defaults).mockResolvedValue({ start: B } as never);
    answer.ok({ id: "CN", settings: made });
    await t.tick();
    expect([went, make.mock.calls.map((c) => c[0]), t.area()!.value]).toEqual([[], [undefined], "글"]);
    expect([said(t), t.said().split(CHANGED).length - 1, shownChip()]).toEqual([0, 1, "codex"]);
    t.enter();
    await t.tick();
    expect([went, make.mock.calls.length]).toEqual([["put codex", "send"], 1]);
  });

  it("stopped, and nothing to start on is read after it: the page's one line says why, alone", async () => {
    const t = await scene("/");
    await nothing(t, A);
    vi.spyOn(conversations, "create").mockResolvedValue({ id: "CN", settings: null } as never);
    vi.mocked(settings.defaults).mockResolvedValue({ start: null } as never);
    await t.type("글");
    t.enter();
    await t.tick();
    expect([t.area()!.value, said(t), t.said().includes(CHANGED)]).toEqual(["글", 1, false]);
    expect(t.sent).not.toHaveBeenCalled();
  });

  it.each([
    ["approved", false],
    ["refused", true],
  ])(
    "another picked over a default, then nothing to start on: not blocked while it is computed — %s",
    async (_n, no) => {
      const answer = later<never>();
      vi.spyOn(settings, "preview").mockReturnValueOnce(answer.p);
      const t = await scene("/");
      await nothing(t, A);
      const make = vi
        .spyOn(conversations, "create")
        .mockImplementation(async (c) => ({ id: "CN", settings: c }) as never);
      const picking = pickB().catch(() => {});
      await t.tick();
      expect(shownChip()).toBe("claude-code");
      await nothing(t);
      // Nothing typed yet: the screen waits for the pick as well.
      expect([t.area() !== undefined, said(t), shownChip()]).toEqual([true, 0, "codex"]);
      await t.type("글");
      expect(t.propsOf(t.button("보내기")!).disabled).toBe(false);
      t.enter();
      await t.tick();
      expect(make).not.toHaveBeenCalled();
      if (no) answer.no(new ApiError(403, "runtime_not_allowed"));
      else answer.ok(B as never);
      await picking;
      await t.tick();
      expect(make.mock.calls.map((c) => c[0]?.runtime)).toEqual(no ? [] : ["codex"]);
      expect([t.sent.mock.calls.length, t.area()?.value, said(t)]).toEqual(no ? [0, "글", 1] : [1, "", 0]);
      expect(t.said().includes("허용되지 않은 런타임")).toBe(no);
    },
  );

  it("…refused with nothing typed: the screen stays, for its failure to be seen", async () => {
    const answer = later<never>();
    vi.spyOn(settings, "preview").mockReturnValueOnce(answer.p);
    const t = await scene("/");
    await nothing(t, A);
    const picking = pickB().catch(() => {});
    await nothing(t);
    answer.no(new ApiError(403, "runtime_not_allowed"));
    await picking;
    await t.tick();
    expect(t.area()).toBeDefined();
  });

  it.each([
    ["a runtime picked", () => pickB()],
    ["the default read", (t) => nothing(t, A)],
  ] as [string, (t: Awaited<ReturnType<typeof scene>>) => Promise<void>][])(
    "stopped for it before the defaults came, then %s: told to send again instead",
    async (_n, then) => {
      vi.spyOn(settings, "preview").mockResolvedValue(B as never);
      const t = await scene("/");
      vi.spyOn(conversations, "create").mockResolvedValue({ id: "CN", settings: null } as never);
      await t.type("글");
      t.enter();
      await t.tick();
      expect([t.area()!.value, said(t)]).toEqual(["글", 1]);
      await then(t);
      await t.tick();
      expect([t.area()!.value, said(t), t.said().includes(CHANGED)]).toEqual(["글", 0, true]);
    },
  );
});

describe("#688: 깊이 조사 stopped as 보내기 is", () => {
  const LOCKED = "로그인을 확인하는 중이에요. 잠시 뒤에 보내 주세요.";
  const OFFLINE = "오프라인이에요. 연결되면 다시 보내 주세요.";
  it.each([
    ["깊이 조사", "offline", OFFLINE],
    ["보내기", "offline", OFFLINE],
    ["깊이 조사", "locked", LOCKED],
    ["보내기", "locked", LOCKED],
  ] as const)(
    "%s, %s: nothing is asked, said, its text and file stay; then it goes",
    async (how, why, says) => {
      const t = await scene();
      const file = { id: "F", conversationId: "CA", messageId: null, name: "a.txt", kind: "txt", size: 1 };
      vi.spyOn(files, "upload").mockResolvedValue(file as never);
      (t.input().onChange as (e: object) => void)({ target: { files: [new File(["x"], "a.txt")] } });
      await t.type("알아볼 질문");
      t.asked.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      if (why === "offline") Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
      else t.outbox.setLocked(true);
      await t.tick();
      expect(t.propsOf(t.button(how)!).disabled).toBe(false);
      t.press(how);
      await t.tick();
      expect([t.asked.mock.calls.length, t.sent.mock.calls.length]).toEqual([0, 0]);
      expect(t.said()).toContain(says);
      expect(t.said()).toContain("a.txt");
      expect(t.area()!.value).toBe("알아볼 질문");
      Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
      t.outbox.setLocked(false);
      await t.tick();
      expect([t.asked.mock.calls.length, t.sent.mock.calls.length]).toEqual([0, 0]);
      t.asked.mockReset().mockImplementation(() => new Promise(() => {}));
      t.press(how);
      await t.tick();
      const calls = (how === "보내기" ? t.sent : t.asked).mock.calls as unknown[][];
      expect(calls.map((c) => [c[0], c[1], c[how === "보내기" ? 3 : 2]])).toEqual([
        ["CA", "알아볼 질문", ["F"]],
      ]);
    },
  );
});
