import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from "react-router";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, Run } from "@agentlee/shared";
import { ApiError, conversations, dictationApi, files, research, settings } from "../src/api.js";
import { OFFLINE_TEXT, Outbox, OUTBOX_LIMIT, OutboxContext } from "../src/chat/outbox.js";
import { NEXT_WAIT_MS, NextSteps, nextStepsOn, setNextStepsOn } from "../src/chat/next-steps.js";
import { NextSteps as Buttons } from "../src/chat/NextSteps.js";
import { ChatPage } from "../src/pages/ChatPage.js";
import { FakeElement, fakePage, stage } from "./helpers/fake-page.js";
import { fakeMic } from "./helpers/fake-mic.js";

/**
 * 이어서 할 일 (#668) on the page: its one state (`NextSteps`), then the real `ChatPage`, composer and `Outbox` — the API,
 * the microphone and the thread's machinery are fakes. What the server does: apps/server/test/next-steps.test.ts.
 */

const two = ["이 내용을 표로 정리해줘", "내일 아침 9시에 알림 예약해줘"];
const said = (id: string, role: "user" | "assistant", status = "complete", seq = 1) =>
  ({
    id,
    role,
    status,
    seq,
    conversationId: "CA",
    parts: [{ type: "text", text: id }],
    revision: 0,
    replaces: null,
  }) as unknown as Message;
const store = new Map<string, string>();
const storage = (broken = false) => {
  const blocked = () => {
    throw new Error("blocked");
  };
  vi.stubGlobal(
    "localStorage",
    broken
      ? { getItem: blocked, setItem: blocked, removeItem: blocked }
      : {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => void store.set(k, v),
          removeItem: (k: string) => void store.delete(k),
        },
  );
};
beforeEach(() => {
  store.clear();
  storage();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("this browser's setting (C12)", () => {
  it("on at first; off and on again; not kept: said so, and read as on", () => {
    expect(nextStepsOn()).toBe(true);
    expect([setNextStepsOn(false), nextStepsOn()]).toEqual([true, false]);
    expect([setNextStepsOn(true), nextStepsOn()]).toEqual([true, true]);
    storage(true);
    expect([setNextStepsOn(false), nextStepsOn()]).toEqual([false, true]);
  });
});

describe("the one state (C1, C3, C5)", () => {
  const here = { last: "A", said: false, free: true };
  function make() {
    const asks: { id: string; signal: AbortSignal; ok: (v: string[]) => void; no: () => void }[] = [];
    const s = new NextSteps(
      (id, signal) => new Promise((ok, no) => void asks.push({ id, signal, ok, no: () => no(new Error()) })),
    );
    const end = (last = said("A", "assistant")) => {
      s.saw("R");
      s.ended("R", "A", last);
    };
    return { s, asks, end, phase: () => s.snapshot().phase };
  }
  const settled = () => new Promise((r) => setTimeout(r, 0));

  it("only an answer seen going, whole, and last", () => {
    const t = make();
    t.s.ended("R", "A", said("A", "assistant"));
    expect(t.phase()).toBe("none");
    for (const last of [
      said("A", "assistant", "stopped"),
      said("A", "assistant", "error"),
      said("B", "user"),
    ]) {
      t.end(last);
      expect(t.phase()).toBe("none");
    }
    t.s.saw("R");
    t.s.ended("R", "A", undefined);
    expect(t.phase()).toBe("none");
    t.end();
    expect(t.phase()).toBe("waiting");
    // Its end heard of twice: once.
    t.s.close();
    t.s.ended("R", "A", said("A", "assistant"));
    expect(t.phase()).toBe("none");
  });

  it("turned off as it ended: nothing, though turned on after", () => {
    const t = make();
    setNextStepsOn(false);
    t.end();
    setNextStepsOn(true);
    t.s.look(here);
    expect([t.phase(), t.asks.length]).toEqual(["none", 0]);
  });

  it("waits until the user is free, then asks once; shown, they stay while the user is not", async () => {
    const t = make();
    t.end();
    t.s.look({ ...here, free: false });
    expect([t.phase(), t.asks.length]).toEqual(["waiting", 0]);
    t.s.look(here);
    t.s.look({ ...here, free: false });
    t.s.look(here);
    expect([t.phase(), t.asks.map((a) => a.id)]).toEqual(["asking", ["A"]]);
    t.asks[0]!.ok(two);
    await settled();
    t.s.look({ ...here, free: false });
    t.s.look(here);
    expect([t.s.snapshot(), t.asks.length]).toEqual([{ phase: "shown", messageId: "A", items: two }, 1]);
  });

  it.each(["waiting", "asking", "shown"])(
    "%s: gone for good with the next thing said, or the screen",
    async (phase) => {
      for (const go of [
        (s: NextSteps) => s.look({ ...here, said: true }),
        (s: NextSteps) => s.look({ ...here, last: "B" }),
        (s: NextSteps) => s.close(),
      ]) {
        const t = make();
        t.end();
        if (phase !== "waiting") t.s.look(here);
        if (phase === "shown") t.asks[0]!.ok(two);
        await settled();
        expect(t.phase()).toBe(phase);
        go(t.s);
        expect(t.phase()).toBe("none");
        if (phase !== "waiting") expect(t.asks[0]!.signal.aborted).toBe(true);
        // Late: not shown. And never asked again.
        t.asks[0]?.ok(two);
        await settled();
        t.s.look(here);
        expect([t.phase(), t.asks.length]).toEqual(["none", phase === "waiting" ? 0 : 1]);
      }
    },
  );

  it("none given, a failure, 15 seconds: none, and not again", async () => {
    for (const how of ["empty", "failed", "late"]) {
      const t = make();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      t.end();
      t.s.look(here);
      if (how === "late") {
        vi.advanceTimersByTime(NEXT_WAIT_MS - 1);
        expect(t.phase()).toBe("asking");
        vi.advanceTimersByTime(1);
        expect([t.phase(), t.asks[0]!.signal.aborted]).toEqual(["none", true]);
      }
      vi.useRealTimers();
      if (how === "failed") t.asks[0]!.no();
      else t.asks[0]!.ok(how === "late" ? two : []);
      await settled();
      t.s.look(here);
      expect([t.phase(), t.asks.length], how).toEqual(["none", 1]);
    }
  });
});

it("the buttons are one named group; each the whole text (C6, C14)", () => {
  const html = renderToStaticMarkup(h(Buttons, { items: two, onPress: () => {} }));
  expect(html).toContain('role="group" aria-label="이어서 할 일"');
  for (const t of two) expect(html).toContain(`<button type="button">${t}</button>`);
  expect(html).not.toMatch(/autofocus|tabindex|role="(?:alert|status)"/i);
});

const stream = vi.hoisted(() => ({ end: (() => {}) as (last: unknown) => void }));
vi.mock("../src/Shell.js", () => ({ TopBar: () => null }));
vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["convs"], ConvMenu: () => null }));
vi.mock("../src/chat/RuntimeChip.js", () => ({ RuntimeChip: () => null }));
// The stream of the run the page follows, as the real one: live while that run is not over.
vi.mock("../src/chat/stream.js", async (orig) => ({
  ...(await orig<object>()),
  useRunStream: (r: Run | null | undefined, end: (last: unknown) => void) => {
    stream.end = end;
    const live =
      r?.endedAt === null ? { runId: r.id, messageId: r.assistantMessageId, parts: [], notices: [] } : null;
    return { live, reconnect: () => {} };
  },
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
vi.mock("../src/chat/Parts.js", async (orig) => ({ ...(await orig<object>()), Parts: () => null }));
vi.mock("../src/citations/ResearchToggle.js", () => ({ ResearchToggle: () => null }));
vi.mock("../src/citations/ReferencesExport.js", () => ({ ReferencesButton: () => null }));

type Node = FakeElement & { kids: Node[]; nodeValue?: string };
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const runOf = (id: string, answer: string) =>
  ({ id, conversationId: "CA", assistantMessageId: answer, endedAt: null, createdAt: 1 }) as unknown as Run;

describe("as the chat shows them", () => {
  let page: ReturnType<typeof stage> | undefined;
  let mic: ReturnType<typeof fakeMic>;
  beforeEach(() => {
    onlineManager.setOnline(true);
    fakePage();
    mic = fakeMic();
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
  });

  /** The chat with the answer A to Q being made (`kept`: how old, ms, what is known of its run is). */
  async function scene(kept?: number) {
    vi.clearAllMocks();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5000 } } });
    const outbox = new Outbox("me");
    let rows = [said("Q", "user", "complete", 1), said("A", "assistant", "streaming", 2)];
    let now: Run | null = runOf("R", "A");
    vi.spyOn(settings, "usableRuntimes").mockResolvedValue([] as never);
    vi.spyOn(files, "list").mockResolvedValue([]);
    vi.spyOn(conversations, "messages").mockImplementation(async () => ({ items: rows, nextBefore: null }));
    vi.spyOn(conversations, "get").mockImplementation(
      async (id: string) => ({ id, owned: true, title: "대화", runtime: "claude-code" }) as never,
    );
    vi.spyOn(conversations, "activeRun").mockImplementation(async () => now);
    vi.spyOn(dictationApi, "available").mockResolvedValue(true);
    vi.spyOn(dictationApi, "write").mockImplementation(() => new Promise(() => {}));
    const sends: { ok: (v: unknown) => void; no: (e: unknown) => void }[] = [];
    const sent = vi
      .spyOn(conversations, "send")
      .mockImplementation(() => new Promise((ok, no) => void sends.push({ ok: ok as never, no })));
    const asked = vi.spyOn(conversations, "nextSteps").mockResolvedValue(two);
    const used = vi.spyOn(conversations, "nextUsed").mockResolvedValue(undefined as never);
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    Object.assign(FakeElement.prototype, { focus: () => {}, setSelectionRange: () => {} });
    if (kept !== undefined) {
      // Kept from a screen before; over on the server by now.
      qc.setQueryData(["active-run", "CA"], now, { updatedAt: Date.now() - kept });
      qc.setQueryData(["messages", "CA"], {
        pages: [{ items: rows, nextBefore: null }],
        pageParams: [undefined],
      });
      now = null;
      rows = [rows[0]!, said("A", "assistant", "complete", 2)];
    }
    let go!: NavigateFunction;
    const Nav = () => ((go = useNavigate()), null);
    page = stage(() =>
      h(
        MemoryRouter,
        { initialEntries: ["/c/CA"] },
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
              h(Route, { path: "/c/:id", element: h(ChatPage) }),
              h(Route, { path: "*", element: null }),
            ),
          ),
        ),
      ),
    );
    const doc = page.win.document as unknown as { createTextNode: (s: string) => unknown };
    doc.createTextNode = (s) =>
      Object.assign(new FakeElement("span", page!.win.document as never), { nodeType: 3, nodeValue: s });
    Object.assign(page.win, { location: { pathname: "/other" }, isSecureContext: true, MediaRecorder });
    const tick = async () => {
      for (let i = 0; i < 4; i++) {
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
    const button = (name: string) =>
      nodes().find((n) => n.nodeName === "BUTTON" && (n.attrs.get("aria-label") ?? textOf(n)) === name)!;
    const box = () => propsOf(nodes().find((x) => x.nodeName === "TEXTAREA")!);
    const click = (name: string, e = {}) => (propsOf(button(name)).onClick as (e: object) => void)(e);
    const group = () => nodes().find((n) => n.attrs.get("data-testid") === "next-steps");
    await tick();
    return {
      qc,
      outbox,
      sent,
      sends,
      asked,
      used,
      tick,
      click,
      button,
      box,
      input: () => propsOf(nodes().find((x) => x.attrs.get("data-testid") === "file-input")!),
      says: () =>
        nodes()
          .map((n) => (n.kids.length ? "" : textOf(n)))
          .join(""),
      down: () => (propsOf(group()!).onPointerDown as () => void)(),
      /** Those shown. */
      shown: () => {
        const g = group();
        return g ? all(g).flatMap((n) => (n.nodeName === "BUTTON" ? [textOf(n)] : [])) : [];
      },
      type: async (value: string) => {
        (box().onChange as (e: unknown) => void)({ target: { value } });
        await tick();
      },
      /** The list and the run as the server has them from now on. */
      server: (r: Message[], run: Run | null = null) => {
        rows = r;
        now = run;
      },
      /** The answer ends. */
      end: async (status = "complete") => {
        rows = [rows[0]!, { ...rows[1]!, status: status as never }, ...rows.slice(2)];
        now = null;
        stream.end({ runId: "R", messageId: "A", notices: [] });
        await tick();
      },
      reread: async () => {
        await qc.invalidateQueries({ queryKey: ["messages", "CA"] });
        await tick();
      },
      nav: async (to: string) => {
        void go(to);
        await tick();
      },
    };
  }
  const hide = (hidden: boolean) => {
    Object.assign(page!.win.document, { hidden });
    page!.win.document.dispatchEvent(new Event("visibilitychange"));
  };
  const texts = (t: Awaited<ReturnType<typeof scene>>) => t.sent.mock.calls.map((c) => c[1]);

  it("the answer seen to its end: asked once, shown; only one: one (C1)", async () => {
    const t = await scene();
    expect(t.asked).not.toHaveBeenCalled();
    await t.end();
    expect(t.asked.mock.calls.map((c) => c.slice(0, 2))).toEqual([["CA", "A"]]);
    expect(t.shown()).toEqual(two);
    await t.reread();
    expect([t.shown(), t.asked.mock.calls.length]).toEqual([two, 1]);
    page!.unmount();
    const one = await scene();
    one.asked.mockResolvedValue([two[0]!]);
    await one.end();
    expect(one.shown()).toEqual([two[0]]);
  });

  it("the stream gone while the answer is still made: asked once it is over (C1)", async () => {
    const t = await scene();
    stream.end({ runId: "R", messageId: "A", notices: [] });
    await t.tick();
    expect(t.asked).not.toHaveBeenCalled();
    await t.end();
    expect([t.asked.mock.calls.length, t.shown()]).toEqual([1, two]);
  });

  it("left while they are written: that request is given up (C5)", async () => {
    const t = await scene();
    t.asked.mockImplementation(() => new Promise(() => {}));
    await t.end();
    const signal = t.asked.mock.calls[0]![2];
    expect(signal.aborted).toBe(false);
    await t.nav("/elsewhere");
    expect(signal.aborted).toBe(true);
  });

  it("stopped: not asked; an answer over before this screen: not asked, unless it was left within 5 s (C1)", async () => {
    const t = await scene();
    await t.end("stopped");
    expect(t.asked).not.toHaveBeenCalled();
    for (const [kept, times] of [
      [6000, 0],
      [1000, 1],
    ] as const) {
      page!.unmount();
      const u = await scene(kept);
      await u.end();
      expect(u.asked, String(kept)).toHaveBeenCalledTimes(times);
    }
  });

  it("text, a file, the talking panel, the window away: waits, then asks once; comes and goes with them (C1, C5)", async () => {
    const file = { name: "a.txt", size: 3, type: "text/plain", lastModified: 1 };
    const cases: [
      string,
      (t: Awaited<ReturnType<typeof scene>>) => unknown,
      (t: Awaited<ReturnType<typeof scene>>) => unknown,
    ][] = [
      ["text", (t) => t.type("쓰던 글"), (t) => t.type("")],
      [
        "a file",
        (t) => (t.input().onChange as (e: unknown) => void)({ target: { files: [file], value: "" } }),
        (t) => t.click("TXT 파일 빼기"),
      ],
      ["the talking panel", (t) => t.click("말하기"), (t) => t.click("✕ 말하기 끝내기")],
    ];
    for (const [name, busy, free] of cases) {
      const t = await scene();
      vi.spyOn(files, "upload").mockImplementation(() => new Promise(() => {}) as never);
      const early = name !== "the talking panel";
      if (early) {
        await busy(t);
        await t.tick();
        await t.end();
        expect([t.asked.mock.calls.length, t.shown()], name).toEqual([0, []]);
        await free(t);
        await t.tick();
      } else await t.end();
      expect([t.asked.mock.calls.length, t.shown()], name).toEqual([1, two]);
      await busy(t);
      await t.tick();
      expect(t.shown(), name).toEqual([]);
      await free(t);
      await t.tick();
      expect([t.asked.mock.calls.length, t.shown()], name).toEqual([1, two]);
      page!.unmount();
    }
    const t = await scene();
    hide(true);
    await t.end();
    expect(t.asked).not.toHaveBeenCalled();
    hide(false);
    await t.tick();
    expect(t.shown()).toEqual(two);
  });

  it("gone with the next thing said — here or elsewhere, edited, made again — and with the screen (C5)", async () => {
    const next = [said("Q2", "user", "complete", 3), said("A2", "assistant", "streaming", 4)];
    const q = said("Q", "user", "complete", 1);
    const a = said("A", "assistant", "complete", 2);
    for (const rows of [
      [q, a, ...next],
      [q, said("A'", "assistant", "streaming", 3)],
      // 깊이 조사: a question and its card, no run.
      [q, a, next[0]!, said("card", "assistant", "complete", 4)],
    ]) {
      const t = await scene();
      await t.end();
      expect(t.shown()).toEqual(two);
      t.server(rows);
      await t.reread();
      expect(t.shown()).toEqual([]);
      t.server([q, a]);
      await t.reread();
      expect([t.shown(), t.asked.mock.calls.length]).toEqual([[], 1]);
      page!.unmount();
    }
    const t = await scene();
    await t.end();
    await t.nav("/elsewhere");
    await t.nav("/c/CA");
    expect([t.shown(), t.asked.mock.calls.length]).toEqual([[], 1]);
  });

  it("pressed: its words, once, by the composer's own send; they go, and the press is counted (C6)", async () => {
    const t = await scene();
    await t.end();
    const press = t.click.bind(null, two[0]!);
    press();
    press();
    await t.tick();
    expect(texts(t)).toEqual([two[0]]);
    expect(t.outbox.snapshot()).toMatchObject([
      { text: two[0], input: two[0], target: "CA", state: "sending" },
    ]);
    expect([t.shown(), t.used.mock.calls]).toEqual([[], [["CA", "A"]]]);
    // No answer to it: as any send, never sent again by itself — and they do not come back.
    t.sends[0]!.no(new TypeError("network"));
    await t.tick();
    expect(t.outbox.snapshot()).toMatchObject([{ state: "unknown" }]);
    expect([texts(t), t.shown()]).toEqual([[two[0]], []]);
  });

  it("a tap begun elsewhere as they came is not one of theirs (보장 범위)", async () => {
    const t = await scene();
    await t.end();
    t.click(two[0]!, { detail: 1 });
    await t.tick();
    expect([texts(t), t.shown()]).toEqual([[], two]);
    t.down();
    t.click(two[0]!, { detail: 1 });
    await t.tick();
    expect(texts(t)).toEqual([two[0]]);
  });

  it("refused by the server: its words in the composer, never over what was typed since (C6)", async () => {
    for (const typed of ["", "새로 적은 글"]) {
      const t = await scene();
      await t.end();
      t.click(two[1]!);
      await t.tick();
      if (typed) await t.type(typed);
      t.sends[0]!.no(new ApiError(409, "run_in_progress"));
      await t.tick();
      expect([t.box().value, t.shown()]).toEqual([typed || two[1], []]);
      page!.unmount();
    }
  });

  it("kept out before it goes — offline, a full outbox, speech begun that moment: they stay, nothing is sent (C6)", async () => {
    const t = await scene();
    await t.end();
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    t.click(two[0]!);
    await t.tick();
    expect([texts(t), t.shown(), t.says().includes(OFFLINE_TEXT)]).toEqual([[], two, true]);
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    for (let i = 0; i < OUTBOX_LIMIT; i++)
      t.outbox.add({
        key: `k${i}`,
        target: "other",
        draft: null,
        text: "x",
        input: "x",
        fileIds: [],
        attachments: [],
      });
    await t.tick();
    t.click(two[0]!);
    await t.tick();
    expect([texts(t), t.shown(), t.used.mock.calls]).toEqual([[], two, []]);
    expect(t.says()).toContain("보내지 못한 메시지가 너무 많아요");
    for (let i = 0; i < OUTBOX_LIMIT; i++) t.outbox.remove(`k${i}`);
    // The very same moment: the button is still there as the microphone is asked for.
    const press = t.click.bind(null, two[0]!);
    t.click("음성으로 입력");
    press();
    await t.tick();
    expect([texts(t), mic.asked.length, t.shown()]).toEqual([[], 1, []]);
  });

  it("the account checked again, or another's: not pressed, not sent (보장 범위)", async () => {
    const t = await scene();
    await t.end();
    const press = t.click.bind(null, two[0]!);
    t.outbox.setLocked(true);
    press();
    await t.tick();
    expect([texts(t), t.shown(), t.outbox.snapshot()]).toEqual([[], [], []]);
  });

  it("깊이 조사 asked from the composer: hidden while it is asked, gone with its card (C5)", async () => {
    const t = await scene();
    const start = vi.spyOn(research, "start").mockImplementation(() => new Promise(() => {}));
    await t.end();
    await t.type("깊이 알아볼 질문");
    t.click("깊이 조사");
    await t.tick();
    expect([start.mock.calls.length, t.shown()]).toEqual([1, []]);
  });
});
