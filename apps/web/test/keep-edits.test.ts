import { createElement as h, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultScheduler,
  notifyManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import type { DreamingAdmin as AdminView, InstructionDoc, MyDreaming } from "@agentlee/shared";
import { DreamingAdmin } from "../src/admin/DreamingAdmin.js";
import { InstructionsAdmin } from "../src/admin/InstructionsAdmin.js";
import {
  adminDreaming,
  adminInstructions,
  ApiError,
  conversations,
  dreaming,
  files,
  instructions,
  INSTRUCTIONS_KEY,
  memoryPrefs,
  settings,
  type DocApi,
} from "../src/api.js";
import { Outbox, OutboxContext } from "../src/chat/outbox.js";
import { sendEntry } from "../src/chat/send.js";
import { DreamingPanel } from "../src/instructions/DreamingPanel.js";
import { isOuterExpired, outerConfirmed, outerEra, outerExpired } from "../src/outer-login.js";
import { ChatPage } from "../src/pages/ChatPage.js";
import { InstructionsPage } from "../src/pages/InstructionsPage.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

/**
 * #570: an edit of a document (my own or the admin's), of the 기억 정리 prompt or of a sent message holds the page while
 * the login in front is over, held against one thing: what was stored last. Locked while it is being saved. A read that
 * fails leaves it, the app server's refusal drops it with what was read — on 내 지침, 관리자 → 지침 and 관리자 → 기억 정리
 * (and the conversation, #499); my own 기억 정리 (`DreamingPanel`) keeps the rule it had for its reads: only the hold is
 * new there. The real screens, the API answered by fakes.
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
vi.mock("../src/chat/scroll.js", async (orig) => {
  // The same functions at every render, as the real one's: a callback made anew each time would hide one out of date.
  const thread = {
    scroller: { current: null },
    content: { current: null },
    away: false,
    toBottom: () => {},
    release: () => {},
  };
  return { ...(await orig<object>()), useStickToBottom: () => thread };
});
vi.mock("../src/chat/first-display.js", async (orig) => ({
  ...(await orig<object>()),
  useFirstDisplay: () => true,
}));
vi.mock("../src/citations/ResearchToggle.js", () => ({ ResearchToggle: () => null }));
vi.mock("../src/citations/ReferencesExport.js", () => ({ ReferencesButton: () => null }));

const lost = new ApiError(502, "unknown");
const forbidden = new ApiError(403, "forbidden");
const gone = new ApiError(404, "not_found");
const wrong = new ApiError(400, "doc_too_long");

type Node = FakeElement & { kids: Node[]; nodeValue?: string };
type Props = {
  value: string;
  disabled?: boolean;
  readOnly?: boolean;
  className?: string;
  "aria-label"?: string;
  onChange: (e: object) => void;
  onClick: () => void;
  onKeyDown: (e: object) => void;
  onSubmit: (e: object) => void;
  onToggle: (e: object) => void;
};
let page: ReturnType<typeof stage> | undefined;
afterEach(() => {
  page?.unmount();
  page = undefined;
  vi.restoreAllMocks();
  notifyManager.setScheduler(defaultScheduler);
});

/** `view` on a page of its own, at `path`; its reads are tried again a millisecond later. */
async function show(view: ReactNode, path = "/") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1, staleTime: 5000 } } });
  const outbox = new Outbox("account");
  vi.spyOn(settings, "usableRuntimes").mockResolvedValue([] as never);
  vi.spyOn(memoryPrefs, "get").mockResolvedValue({ applyMode: "review", rev: 1 } as never);
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  // (React DOM looks through a select's options as it mounts.)
  Object.assign(FakeElement.prototype, {
    ...{ focus: () => {}, options: [] },
    contains(this: Node, n: Node) {
      return this === n || this.kids.some((x) => (x as Node & { contains(n: Node): boolean }).contains(n));
    },
  });
  let at = view;
  page = stage(() =>
    h(
      MemoryRouter,
      { initialEntries: [path] },
      h(QueryClientProvider, { client: qc }, h(OutboxContext.Provider, { value: outbox }, at)),
    ),
  );
  const doc = page.win.document as unknown as { createTextNode: unknown; getElementById: unknown };
  doc.createTextNode = (s: string) =>
    Object.assign(new FakeElement("span", page!.win.document as never), { nodeType: 3, nodeValue: s });
  const focused = vi.fn();
  doc.getElementById = (id: string) => (id === "composer-input" ? { focus: focused } : null);
  Object.assign(page.win, { location: { pathname: "/other" } });
  const tick = async () => {
    for (let i = 0; i < 6; i++) {
      await page!.caughtUp();
      await new Promise((r) => setTimeout(r, 4));
    }
  };
  const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
  const said = (n: Node) =>
    all(n)
      .map((x) => x.nodeValue ?? x.textContent)
      .join("");
  const nodes = () => all(page!.box as unknown as Node);
  const props = (n: Node) =>
    (n as unknown as Record<string, Props>)[Object.keys(n).find((x) => x.startsWith("__reactProps"))!]!;
  const button = (label: string, nth = 0) => {
    const el = nodes().filter((n) => n.nodeName === "BUTTON" && said(n) === label)[nth];
    return el && props(el);
  };
  const click = async (label: string, nth = 0) => {
    expect([label, button(label, nth)?.disabled ?? false]).toEqual([label, false]);
    button(label, nth)!.onClick();
    await tick();
  };
  /** The box so named (the first one of the screen). */
  const area = (label = "", nth = 0) => {
    const el = nodes().filter((n) => n.nodeName === "TEXTAREA" && props(n)["aria-label"]!.includes(label))[
      nth
    ];
    return el && props(el);
  };
  const type = async (value: string, label?: string, nth?: number) => {
    area(label, nth)!.onChange({ target: { value } });
    await tick();
  };
  const versions = async () => {
    props(nodes().find((n) => n.nodeName === "DETAILS")!).onToggle({ target: { open: true } });
    await tick();
  };
  const submit = async () => {
    props(nodes().find((n) => n.nodeName === "FORM")!).onSubmit({ preventDefault: () => {} });
    await tick();
  };
  /** Everything read again, as on a look back at the page. */
  const again = async () => {
    void qc.invalidateQueries();
    await tick();
  };
  /** Only what `queryKey` holds read again. */
  const read = async (queryKey: readonly unknown[]) => {
    void qc.invalidateQueries({ queryKey, exact: true });
    await tick();
  };
  /** Another screen in its place, and it once more. */
  const away = async () => {
    at = null;
    await tick();
  };
  const back = async () => {
    at = view;
    await tick();
  };
  const notes = () => nodes().filter((n) => n.attrs.get("data-testid") === "part-read-failed").length;
  /** What has the focus: the box so named, or something of another screen. */
  const focusOn = (label?: string) => {
    const el = label && nodes().find((n) => n.nodeName === "TEXTAREA" && props(n)["aria-label"] === label);
    Object.assign(page!.win.document, { activeElement: el || new FakeElement("input", page!.win.document) });
  };
  const errors = () =>
    nodes()
      .filter((n) => n.nodeName === "P" && /\berror\b/.test(props(n).className ?? ""))
      .map(said);
  const list = () => nodes().flatMap((n) => (n.nodeName === "LI" ? [said(n).split(" ")[0]] : []));
  const has = (id: string) => nodes().some((n) => n.attrs.get("data-testid") === id);
  /** What the page keeps of a document's versions. */
  const kept = () =>
    qc
      .getQueryCache()
      .getAll()
      .filter((q) => q.queryKey.includes("versions") && q.state.data !== undefined).length;
  const text = () => said(page!.box as unknown as Node);
  /** The messages shown as sent (not the ones being changed). */
  const bubbles = () =>
    nodes()
      .filter((n) => n.nodeName === "DIV" && props(n)?.className === "bubble")
      .map(said);
  await tick();
  return {
    ...{ tick, button, click, area, type, versions, submit, again, read, away, back },
    ...{ notes, errors, list, has, kept, text, bubbles, focused, focusOn, qc, outbox },
  };
}
const held = <T>() => {
  let yes!: (v: T) => void;
  let no!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => ((yes = r), (no = j)));
  return { promise, yes, no };
};
/** Whether the login in front, over now, leaves the page as it is. */
const holds = () => {
  const reload = outerExpired(outerEra());
  outerConfirmed(outerEra());
  expect(isOuterExpired()).toBe(false);
  return !reload;
};

const doc = (content: string, version: number, o: Partial<InstructionDoc> = {}): InstructionDoc => ({
  kind: "soul",
  ref: null,
  content,
  version,
  editable: true,
  source: "own",
  limit: null,
  updatedAt: null,
  items: null,
  ...o,
});
const version = (v: number) => ({
  version: v,
  createdAt: 1,
  author: "user" as const,
  restoredFrom: null,
  chars: 1,
});

/** 내 지침, on SOUL.md: what the server holds (every version of it), and its answers — changed or held by a test. */
function mine() {
  const s = { all: ["", "A"] };
  const now = () => doc(s.all.at(-1)!, s.all.length - 1);
  const write = (content: string) => (s.all.push(content), now());
  const list = vi.spyOn(instructions, "list").mockImplementation(async () => [now()]);
  const save = vi.fn((async (content) => write(content)) as DocApi["save"]);
  const restore = vi.fn((async (v) => write(s.all[v]!)) as DocApi["restore"]);
  const versions = vi.fn(async () => s.all.map((_, v) => version(v)).slice(1));
  const one = vi.fn(async (v: number) => ({ ...version(v), content: s.all[v]!, items: [] }));
  vi.spyOn(instructions, "doc").mockReturnValue({ save, restore, versions, version: one } as never);
  const open = () => show(h(InstructionsPage));
  return { s, now, write, list, save, restore, versions, one, open };
}
type Mine = Awaited<ReturnType<ReturnType<typeof mine>["open"]>>;
const state = (t: Mine) => [t.area()?.value, holds(), t.button("취소")?.disabled];
const kept = (text: string) => [text, true, false];
const still = (text: string) => [text, false, true];

describe("a document of 내 지침 (#570)", () => {
  it("held while it is not what is stored: turned back, cancelled or left for another screen, it is not", async () => {
    const t = await mine().open();
    expect(state(t)).toEqual(still("A"));
    await t.type("쓰던 글");
    expect(state(t)).toEqual(kept("쓰던 글"));
    await t.type("A");
    expect(state(t)).toEqual(still("A"));
    await t.type("쓰던 글");
    await t.click("취소");
    expect(state(t)).toEqual(still("A"));
    await t.type("쓰던 글");
    await t.away();
    expect(holds()).toBe(false);
  });

  it.each([true, false])(
    "saved B, restored A, B typed again: held — A is what is stored (the document read again: %s)",
    async (reads) => {
      const m = mine();
      const t = await m.open();
      await t.type("B");
      if (!reads) m.list.mockRejectedValue(lost);
      await t.click("저장");
      expect([state(t), t.notes()]).toEqual([still("B"), reads ? 0 : 1]);
      // Changed again before anything else: against the save's answer, read again or not.
      await t.type("A");
      expect(state(t)).toEqual(kept("A"));
      await t.click("취소");
      expect(state(t)).toEqual(still("B"));
      await t.versions();
      await t.click("v1");
      await t.click("v1으로 되돌리기");
      expect(m.restore.mock.calls).toEqual([[1, 2]]);
      expect(state(t)).toEqual(still("A"));
      await t.type("B");
      expect(state(t)).toEqual(kept("B"));
      await t.click("저장");
      expect(m.save.mock.calls).toEqual([
        ["B", 1],
        ["B", 3],
      ]);
      await t.type("C");
      await t.click("취소");
      expect(state(t)).toEqual(still("B"));
      // Changed elsewhere since: nothing is being edited, so it follows.
      m.write("다른 곳");
      m.list.mockImplementation(async () => [m.now()]);
      await t.again();
      expect(state(t)).toEqual(still("다른 곳"));
    },
  );

  it("changed elsewhere: an edit stays with the version it began on; no edit follows; 취소 gives the new one", async () => {
    const m = mine();
    const t = await m.open();
    m.write("다른 곳");
    await t.again();
    expect(state(t)).toEqual(still("다른 곳"));
    await t.type("내 글");
    m.write("또 다른 곳");
    await t.again();
    expect(state(t)).toEqual(kept("내 글"));
    m.save.mockRejectedValueOnce(new ApiError(409, "doc_changed"));
    await t.click("저장");
    expect([m.save.mock.calls, state(t)]).toEqual([[["내 글", 2]], kept("내 글")]);
    await t.click("취소");
    expect(state(t)).toEqual(still("또 다른 곳"));
  });

  it("a save with no answer: held; read to be stored after all: not held", async () => {
    const m = mine();
    const t = await m.open();
    await t.type("B");
    m.save.mockImplementationOnce(async (content) => (m.write(content), Promise.reject(lost)));
    await t.click("저장");
    expect(state(t)).toEqual(kept("B"));
    await t.again();
    expect(state(t)).toEqual(still("B"));
    // Gone on with from there: the next save is of the version read.
    await t.type("B 이어서");
    await t.click("저장");
    expect(m.save.mock.calls).toEqual([
      ["B", 1],
      ["B 이어서", 2],
    ]);
    expect(state(t)).toEqual(still("B 이어서"));
  });

  it("a newer one of elsewhere read before the save's answer: that one is what is stored", async () => {
    const m = mine();
    const t = await m.open();
    await t.type("B");
    const answer = held<InstructionDoc>();
    m.save.mockImplementationOnce((content) => (m.write(content), answer.promise));
    await t.click("저장");
    m.write("다른 곳");
    await t.again();
    answer.yes(doc("B", 2));
    await t.tick();
    expect(state(t)).toEqual(still("다른 곳"));
  });

  it.each(["저장", "v1으로 되돌리기"])(
    "%s: locked until its answer — refused, lost or taken — and held until it is taken",
    async (what) => {
      const m = mine();
      m.write("지금");
      const t = await m.open();
      await t.versions();
      await t.click("v1");
      await t.type("쓰던 글");
      const locked = () => [
        t.area()!.readOnly,
        ...["취소", "저장", "v1으로 되돌리기"].map((b) => t.button(b)!.disabled),
      ];
      for (const e of [wrong, lost, null]) {
        const answer = held<InstructionDoc>();
        (what === "저장" ? m.save : m.restore).mockImplementationOnce(() => answer.promise);
        const reads = m.list.mock.calls.length;
        await t.click(what);
        expect([locked(), holds()]).toEqual([[true, true, true, true], true]);
        // (The document stays there while nothing of it can be read.)
        m.list.mockRejectedValueOnce(lost).mockRejectedValueOnce(lost);
        await t.again();
        expect([t.area()!.value, locked()[0], holds()]).toEqual(["쓰던 글", true, true]);
        if (e) {
          answer.no(e);
          await t.tick();
          expect([locked(), state(t)]).toEqual([[false, false, false, false], kept("쓰던 글")]);
          expect(t.errors()).toHaveLength(1);
          expect(m.list.mock.calls.length).toBe(reads + 2);
        } else {
          // Let go as soon as it is answered: the document's own read fails on.
          m.list.mockRejectedValue(lost);
          answer.yes(doc("저장된 글", 3));
          await t.tick();
          expect([t.area()!.readOnly, state(t)]).toEqual([false, still("저장된 글")]);
        }
      }
    },
  );
});

describe("the versions of a document (#570)", () => {
  it.each(["saved here", "changed elsewhere"])(
    "%s, and the list not read since: the one read before stays, and it says so; read: the new one",
    async (how) => {
      const m = mine();
      const t = await m.open();
      await t.versions();
      expect([t.list(), t.notes()]).toEqual([["v1"], 0]);
      m.versions.mockClear();
      m.versions.mockRejectedValue(lost);
      if (how === "saved here") {
        await t.type("B");
        await t.click("저장");
      } else {
        // (Only the document is read again by itself: its versions were read a moment ago.)
        m.write("B");
        await t.read(INSTRUCTIONS_KEY);
      }
      expect([t.area()!.value, t.text().includes("버전 (2)")]).toEqual(["B", true]);
      // (Asked for, and once more after its failure.)
      expect([t.list(), t.notes(), t.errors(), m.versions.mock.calls.length]).toEqual([["v1"], 1, [], 2]);
      m.versions.mockImplementation(async () => [version(1), version(2)]);
      await t.again();
      expect([t.list(), t.notes()]).toEqual([["v1", "v2"], 0]);
    },
  );

  it("saved while the list is first read: read again from then on, that late one is not taken", async () => {
    const m = mine();
    const t = await m.open();
    const first = held<ReturnType<typeof version>[]>();
    m.versions.mockImplementationOnce(() => first.promise);
    await t.versions();
    await t.type("B");
    await t.click("저장");
    first.yes([version(1)]);
    await t.tick();
    expect([t.list(), t.notes(), t.errors(), m.versions.mock.calls.length]).toEqual([["v1", "v2"], 0, [], 2]);
  });

  it("saved while the one chosen is read: that read goes on, asked for once", async () => {
    const m = mine();
    const t = await m.open();
    await t.versions();
    const one = held<Awaited<ReturnType<typeof m.one>>>();
    m.one.mockImplementationOnce(() => one.promise);
    await t.click("v1");
    await t.type("B");
    await t.click("저장");
    expect([t.list(), t.has("version-diff")]).toEqual([["v1", "v2"], false]);
    one.yes({ ...version(1), content: "A", items: [] });
    await t.tick();
    expect([t.has("version-diff"), m.one.mock.calls]).toEqual([true, [[1]]]);
  });

  it("the list and the one chosen, not read again: they stay, and it says so; one never read: why", async () => {
    const m = mine();
    const t = await m.open();
    await t.versions();
    m.one.mockRejectedValue(lost);
    await t.click("v1");
    expect([t.notes(), t.errors().length, t.has("version-diff")]).toEqual([0, 1, false]);
    m.one.mockImplementation(async (v) => ({ ...version(v), content: "앞", items: [] }));
    await t.again();
    expect([t.notes(), t.errors().length, t.has("version-diff")]).toEqual([0, 0, true]);
    m.one.mockRejectedValue(lost);
    m.versions.mockRejectedValue(lost);
    await t.again();
    expect([t.notes(), t.errors().length, t.has("version-diff"), t.list()]).toEqual([2, 0, true, ["v1"]]);
  });
});

/** 관리자 → 지침: the family's AGENT.md first. */
function admins() {
  const whole = {
    commonAgent: doc("공통 지침", 2, { kind: "agent", ref: "common-agent" }),
    defaultSoul: doc("", 0, { ref: "default-soul" }),
    accounts: [],
  };
  const get = vi.spyOn(adminInstructions, "get").mockResolvedValue(whole);
  const save = vi.fn();
  const restore = vi.fn();
  vi.spyOn(adminInstructions, "doc").mockReturnValue({
    save,
    restore,
    versions: async () => [version(1), version(2)],
    version: async (v: number) => ({ ...version(v), content: "앞 지침" }),
  } as never);
  return { read: get, save, restore, open: () => show(h(InstructionsAdmin)), stored: "공통 지침" };
}
const SCREENS = {
  "내 지침": () => {
    const m = mine();
    m.write("지금 지침");
    return { read: m.list, save: m.save, restore: m.restore, open: m.open, stored: "지금 지침" };
  },
  "관리자 → 지침": admins,
};

describe.each(Object.entries(SCREENS))("%s refused by the app server (#570)", (_name, screen) => {
  it("another failure leaves what was read and typed, and it says so; the refusal drops both", async () => {
    const { read, save, open, stored } = screen();
    const t = await open();
    await t.versions();
    await t.click("v1");
    await t.type("쓰던 글");
    expect(t.kept()).toBe(2);
    const answer = read.getMockImplementation()!;
    read.mockRejectedValue(lost as never);
    await t.again();
    expect([t.area()?.value, t.notes(), holds()]).toEqual(["쓰던 글", 1, true]);
    const put = held<never>();
    save.mockImplementationOnce(() => put.promise);
    await t.click("저장");
    const nothing = () => {
      const left = [stored, "쓰던 글", "v1"].filter((x) => t.text().includes(x));
      expect([t.area(), t.kept(), left, holds()]).toEqual([undefined, 0, [], false]);
    };
    read.mockRejectedValue(forbidden as never);
    await t.again();
    nothing();
    expect(t.errors()).toHaveLength(1);
    read.mockRejectedValue(lost as never);
    await t.again();
    nothing();
    await t.away();
    await t.back();
    nothing();
    put.yes(doc("쓰던 글", 3) as never);
    await t.tick();
    nothing();
    read.mockImplementation(answer as never);
    await t.again();
    expect([t.area()?.value, t.errors()]).toEqual([stored, []]);
  });

  it.each([
    ["저장", forbidden],
    ["저장", gone],
    ["v1으로 되돌리기", forbidden],
    ["v1으로 되돌리기", gone],
  ])(
    "%s refused (%s): it says why; what was read and typed goes with the document's own refusal",
    async (what, no) => {
      const { read, save, restore, open } = screen();
      const t = await open();
      await t.versions();
      await t.click("v1");
      await t.type("쓰던 글");
      for (const f of [save, restore]) f.mockRejectedValue(no);
      const n = read.mock.calls.length;
      await t.click(what);
      expect([read.mock.calls.length, t.area()?.value, t.errors().length]).toEqual([n + 1, "쓰던 글", 1]);
      read.mockRejectedValue(forbidden as never);
      await t.click(what);
      expect([read.mock.calls.length, t.area(), t.kept()]).toEqual([n + 2, undefined, 0]);
    },
  );
});

it("a save taken while a document dropped is read again: read once more, that one is from before it (#570)", async () => {
  const m = mine();
  const t = await m.open();
  await t.type("B");
  const put = held<InstructionDoc>();
  m.save.mockImplementationOnce(() => put.promise);
  await t.click("저장");
  m.list.mockRejectedValueOnce(forbidden);
  await t.again();
  expect(t.area()).toBeUndefined();
  const before = held<InstructionDoc[]>();
  m.list.mockImplementationOnce(() => before.promise);
  await t.again();
  put.yes(m.write("B"));
  await t.tick();
  before.yes([doc("A", 1)]);
  await t.tick();
  expect(state(t)).toEqual(still("B"));
});

const FAKE = { runtime: "claude-code" as const, connectionId: null, model: "fake" };

describe("the 기억 정리 prompt (#570)", () => {
  /** 내 지침 → 기억 정리: the prompt the server holds. */
  function mineToo() {
    const s = { prompt: null as string | null, rev: 1 };
    const now = () =>
      ({
        rev: s.rev,
        enabled: true,
        time: "03:00",
        settings: { enabled: true, time: "03:00", ...FAKE },
        canEdit: true,
        problem: null,
        choices: [],
        prompt: {
          content: s.prompt ?? "기본",
          custom: s.prompt !== null,
          defaultContent: "기본",
          fixedRules: "규칙",
          updatedAt: 1,
        },
        runs: [],
        proposals: [],
      }) as unknown as MyDreaming;
    const write = (prompt: string | null) => ((s.prompt = prompt), s.rev++, now());
    const read = vi.spyOn(dreaming, "mine").mockImplementation(async () => now());
    const save = vi.spyOn(dreaming, "savePrompt").mockImplementation(async (c) => write(c));
    return { write, read, save, open: () => show(h(DreamingPanel)) };
  }

  it("mine: saved B, back to the default, B typed again: held; turned back or left, it is not", async () => {
    const m = mineToo();
    const t = await m.open();
    const now = () => [t.area("정리 프롬프트")!.value, holds()];
    expect(now()).toEqual(["기본", false]);
    await t.type("B", "정리 프롬프트");
    expect(now()).toEqual(["B", true]);
    // Not known to be stored: held, though nothing can be read either.
    m.save.mockRejectedValueOnce(lost);
    m.read.mockRejectedValue(lost);
    await t.click("프롬프트 저장");
    expect(now()).toEqual(["B", true]);
    await t.click("프롬프트 저장");
    expect(now()).toEqual(["B", false]);
    await t.click("기본값으로 되돌리기");
    expect(now()).toEqual(["기본", false]);
    await t.type("B", "정리 프롬프트");
    expect(now()).toEqual(["B", true]);
    await t.type("기본", "정리 프롬프트");
    expect(now()).toEqual(["기본", false]);
    await t.type("B", "정리 프롬프트");
    await t.away();
    expect(holds()).toBe(false);
  });

  it("mine, changed elsewhere: the edit stays, held against the new one", async () => {
    const m = mineToo();
    const t = await m.open();
    await t.type("내 글", "정리 프롬프트");
    m.write("다른 곳");
    await t.again();
    expect([t.area("정리 프롬프트")!.value, holds()]).toEqual(["내 글", true]);
    m.write("내 글");
    await t.again();
    expect([t.area("정리 프롬프트")!.value, holds()]).toEqual(["내 글", false]);
  });

  /** 관리자 → 기억 정리, with a youth's account. */
  function admins() {
    const youth = {
      userId: "Y",
      name: "아이",
      active: true,
      youth: true,
      enabled: true,
      problem: null,
      time: "03:00",
      customPrompt: true,
      applyMode: "review",
      applyModeRev: 1,
      rev: 1,
      settings: { enabled: true, time: "03:00", ...FAKE },
      today: null,
      last: null,
    };
    const view = {
      config: { enabled: true, tokenCap: 100_000, allowed: [] },
      configRev: 1,
      unavailable: [],
      candidates: [],
      users: [youth],
      manualRuns: false,
    } as unknown as AdminView;
    const read = vi.spyOn(adminDreaming, "get").mockResolvedValue(view);
    const config = vi.spyOn(adminDreaming, "save");
    const setYouth = vi.spyOn(adminDreaming, "setUser");
    return { view, youth, read, config, setYouth, open: () => show(h(DreamingAdmin)) };
  }

  it("a youth's: held while anything but blanks is typed, locked while saved, let go once it is", async () => {
    const m = admins();
    const t = await m.open();
    const now = () => [t.area("새로 쓰기")!.value, holds()];
    expect(now()).toEqual(["", false]);
    await t.type("  ", "새로 쓰기");
    expect(now()).toEqual(["  ", false]);
    await t.type("B", "새로 쓰기");
    expect(now()).toEqual(["B", true]);
    for (const e of [wrong, lost, null]) {
      const answer = held<never>();
      m.setYouth.mockReturnValueOnce(answer.promise);
      const reads = m.read.mock.calls.length;
      await t.click("프롬프트 저장");
      expect([t.area("새로 쓰기")!.disabled, holds()]).toEqual([true, true]);
      if (e) answer.no(e);
      else answer.yes({ ...m.youth, rev: 2 } as never);
      await t.tick();
      expect(t.area("새로 쓰기")!.disabled).toBe(false);
      expect(now()).toEqual(e ? ["B", true] : ["", false]);
      expect(m.read.mock.calls.length).toBe(e ? reads : reads + 1);
    }
    // Back to the default: what is typed is not that one's.
    await t.type("C", "새로 쓰기");
    m.setYouth.mockResolvedValueOnce({ ...m.youth, customPrompt: false, rev: 3 } as never);
    await t.click("기본값으로 되돌리기");
    expect(now()).toEqual(["C", true]);
    await t.away();
    expect(holds()).toBe(false);
  });

  it("the admin's screen: another failure leaves what was read and typed, and it says so; the app server's refusal drops both", async () => {
    const m = admins();
    const t = await m.open();
    await t.type("쓰던 글", "새로 쓰기");
    m.read.mockRejectedValue(lost);
    await t.again();
    expect([t.area("새로 쓰기")?.value, t.notes(), holds()]).toEqual(["쓰던 글", 1, true]);
    const [config, youth] = [held<never>(), held<never>()];
    m.config.mockReturnValueOnce(config.promise);
    m.setYouth.mockReturnValueOnce(youth.promise);
    await t.submit();
    await t.click("프롬프트 저장");
    const nothing = () =>
      expect([t.area(), t.text().includes("아이"), t.text().includes("토큰 상한"), holds()]).toEqual([
        undefined,
        false,
        false,
        false,
      ]);
    m.read.mockRejectedValue(forbidden);
    await t.again();
    nothing();
    m.read.mockRejectedValue(lost);
    await t.again();
    nothing();
    const next = held<never>();
    m.read.mockImplementation(() => next.promise);
    config.yes({ ...m.view, configRev: 2 } as never);
    youth.yes({ ...m.youth, rev: 2 } as never);
    await t.tick();
    nothing();
    next.yes(m.view as never);
    await t.tick();
    expect(t.area("새로 쓰기")?.value).toBe("");
  });

  it.each([
    ["the settings", forbidden],
    ["the settings", gone],
    ["a youth's prompt", forbidden],
    ["a youth's prompt", gone],
  ])(
    "the admin's save of %s refused (%s): it says why; what was read and typed goes with the screen's own refusal",
    async (what, no) => {
      const m = admins();
      const t = await m.open();
      await t.type("쓰던 글", "새로 쓰기");
      m.config.mockRejectedValue(no);
      m.setYouth.mockRejectedValue(no);
      const go = () => (what === "the settings" ? t.submit() : t.click("프롬프트 저장"));
      const n = m.read.mock.calls.length;
      await go();
      expect([m.read.mock.calls.length, t.area("새로 쓰기")?.value, t.errors().length]).toEqual([
        n + 1,
        "쓰던 글",
        1,
      ]);
      m.read.mockRejectedValue(forbidden);
      await go();
      expect([m.read.mock.calls.length, t.area(), t.text().includes("아이")]).toEqual([
        n + 2,
        undefined,
        false,
      ]);
    },
  );
});

describe("a sent message being changed (#570)", () => {
  const sent = (id: string, seq: number, text: string) => ({
    ...{ id, seq, role: "user", createdAt: 1, parts: [{ type: "text", text }] },
  });
  const answered = (id: string, seq: number, text: string, o: object = {}) => ({
    ...{ ...sent(id, seq, text), role: "assistant", status: "complete", runtime: "claude-code", model: "m" },
    ...o,
  });
  const divider = (id: string, seq: number) => ({
    ...sent(id, seq, ""),
    role: "system",
    parts: [
      { type: "divider", kind: "runtime_switch", label: "여기부터 Codex", runtime: "codex", model: "m" },
    ],
  });
  const talk = [sent("Q1", 1, "질문1"), answered("A1", 2, "답변1")];
  const talk2 = [...talk, sent("Q2", 3, "질문2"), answered("A2", 4, "답변2")];
  /** The answer to a change: the message in the changed one's place, and its run (over already). */
  const taken = (id: string, seq: number, text: string) =>
    ({ run: { id: "R", endedAt: 1 }, message: sent(id, seq, text) }) as never;
  async function open(
    items: object[] = [sent("M", 1, "보낸 말"), sent("N", 2, "다음 말")],
    get: () => Promise<unknown> = () =>
      Promise.resolve({ id: "C", owned: true, title: "대화", runtime: "claude-code" }),
  ) {
    vi.spyOn(conversations, "get").mockImplementation(get as never);
    const list = vi.spyOn(conversations, "messages").mockResolvedValue({
      items,
      nextBefore: null,
    } as never);
    vi.spyOn(conversations, "activeRun").mockResolvedValue(null as never);
    vi.spyOn(files, "list").mockResolvedValue([]);
    const send = vi.spyOn(conversations, "edit");
    const t = await show(h(Routes, null, h(Route, { path: "/c/:id", element: h(ChatPage) })), "/c/C");
    if (items.some((m) => (m as { id: string }).id === "M")) await t.click("✎ 수정");
    return { t, send, list, box: (nth = 0) => t.area("메시지 수정", nth) };
  }

  it("held while it is not what was sent; turned back, cancelled or left, it is not", async () => {
    const { t, box } = await open();
    expect([box()!.value, holds()]).toEqual(["보낸 말", false]);
    await t.type("고친 말", "메시지 수정");
    expect(holds()).toBe(true);
    await t.type("보낸 말", "메시지 수정");
    expect(holds()).toBe(false);
    await t.type("고친 말", "메시지 수정");
    await t.click("취소");
    expect([box(), holds()]).toEqual([undefined, false]);
    await t.click("✎ 수정");
    await t.type("고친 말", "메시지 수정");
    await t.away();
    expect(holds()).toBe(false);
  });

  it("nothing to change before the conversation is known (#724): late or failing; then, read again or not, it stays", async () => {
    let way: () => Promise<unknown> = () => new Promise(() => {});
    const c = { id: "C", owned: true, title: "대화", runtime: "claude-code" };
    const { t } = await open([sent("N", 1, "앞 말"), sent("P", 3, "뒷말")], () => way());
    const edits = () => [t.button("✎ 수정"), t.button("✎ 수정", 1)].filter(Boolean).length;
    expect([t.text().includes("앞 말"), edits()]).toEqual([true, 0]);
    way = () => Promise.reject(lost);
    void t.qc.resetQueries({ queryKey: ["conversation", "C"] });
    await t.tick();
    expect([t.qc.getQueryState(["conversation", "C"])?.status, edits()]).toEqual(["error", 0]);
    way = () => Promise.resolve(c);
    await t.read(["conversation", "C"]);
    expect(edits()).toBe(2);
    for (const next of [() => new Promise(() => {}), () => Promise.reject(lost)]) {
      way = next;
      await t.qc.cancelQueries();
      await t.read(["conversation", "C"]);
      expect(edits()).toBe(2);
    }
    // A meeting's card stands between the two.
    way = () => Promise.resolve({ ...c, kind: "meeting", meetingCardId: "K", meetingCardSeq: 2 });
    await t.read(["conversation", "C"]);
    expect(edits()).toBe(1);
  });

  it("locked until its answer — neither 취소 nor Esc; taken, it closes at once, the list read again or not", async () => {
    const { t, send, list, box } = await open();
    await t.type("고친 말", "메시지 수정");
    const locked = () => [box()!.readOnly, t.button("취소")!.disabled, t.button("다시 보내기")!.disabled];
    const esc = async () => {
      box()!.onKeyDown({ key: "Escape" });
      await t.tick();
    };
    for (const e of [wrong, lost]) {
      const answer = held<never>();
      send.mockReturnValueOnce(answer.promise);
      await t.click("다시 보내기");
      await esc();
      expect([box()!.value, locked(), holds()]).toEqual(["고친 말", [true, true, true], true]);
      answer.no(e);
      await t.tick();
      expect([box()!.value, locked(), holds()]).toEqual(["고친 말", [false, false, false], true]);
    }
    // Taken: closed at once, with the message the answer brought in its place and nothing after it.
    const read = held<never>();
    list.mockImplementation(() => read.promise);
    const answer = held<never>();
    send.mockReturnValueOnce(answer.promise);
    await t.click("다시 보내기");
    // (The screen hears of the list's change a while after it: the old text is not shown until then.)
    notifyManager.setScheduler((tell) => setTimeout(tell, 20));
    answer.yes(taken("M2", 3, "고친 말"));
    const seen = new Set<string>();
    for (let i = 0; i < 2000 && !t.bubbles().includes("고친 말"); i++) {
      await new Promise((r) => setTimeout(r, 0));
      seen.add(t.bubbles().join());
    }
    notifyManager.setScheduler(defaultScheduler);
    expect([...seen].filter((x) => x.includes("보낸 말"))).toEqual([]);
    await t.tick();
    const after = () => [box(), t.bubbles(), holds(), t.focused.mock.calls.length];
    expect(after()).toEqual([undefined, ["고친 말"], false, 1]);
    read.no(lost);
    await t.tick();
    expect(after()).toEqual([undefined, ["고친 말"], false, 1]);
    // The list not read since: what is changed next is the message the answer brought.
    await t.click("✎ 수정");
    await t.type("또 고친 말", "메시지 수정");
    expect([box()!.readOnly, holds()]).toEqual([false, true]);
    send.mockResolvedValueOnce(taken("M3", 4, "또 고친 말"));
    await t.click("다시 보내기");
    expect(send.mock.calls.map((c) => c[1])).toEqual(["M", "M", "M", "M2"]);
    expect([box(), t.bubbles(), holds()]).toEqual([undefined, ["또 고친 말"], false]);
  });

  it.each(["read", "not read"])(
    "another one being changed as it is taken: it stays, open to typing, and is held — the list %s",
    async (how) => {
      const { t, send, list, box } = await open();
      await t.click("✎ 수정");
      await t.type("다음 고친 말", "메시지 수정", 1);
      const read = held<never>();
      list.mockImplementationOnce(() => read.promise).mockRejectedValue(lost);
      send.mockResolvedValueOnce(taken("N2", 3, "다음 고친 말"));
      await t.click("다시 보내기", 1);
      await t.type("쓰던 글", "메시지 수정");
      const now = () => [
        ...[box()!.value, box()!.readOnly, box(1), t.bubbles(), holds()],
        t.focused.mock.calls.length,
      ];
      const kept = ["쓰던 글", false, undefined, ["다음 고친 말"], true, 1];
      expect(now()).toEqual(kept);
      if (how === "read")
        read.yes({
          items: [sent("M", 1, "보낸 말"), sent("N2", 3, "다음 고친 말")],
          nextBefore: null,
        } as never);
      else read.no(lost);
      await t.tick();
      // (The composer takes the focus once, as it is taken: never from the box typed into since.)
      expect(now()).toEqual(kept);
    },
  );

  const again = "↻ 다시 생성";

  it("the second question changed, its run over, the list not read: the first answer is not to be made again", async () => {
    const { t, send, list } = await open(talk2);
    const regenerate = vi.spyOn(conversations, "regenerate");
    expect([t.button(again) !== undefined, t.button(again, 1)]).toEqual([true, undefined]);
    const read = held<never>();
    list.mockImplementation(() => read.promise);
    const answer = held<never>();
    send.mockReturnValueOnce(answer.promise);
    await t.click("✎ 수정", 1);
    await t.type("고친 질문2", "메시지 수정");
    await t.click("다시 보내기");
    // On its way: nothing is made again meanwhile, the last answer neither.
    expect([t.text().includes("답변2"), t.button(again)]).toEqual([true, undefined]);
    answer.yes(taken("Q3", 5, "고친 질문2"));
    await t.tick();
    const now = () => [t.bubbles(), t.text().includes("답변1"), t.button(again)];
    expect(now()).toEqual([["질문1", "고친 질문2"], true, undefined]);
    read.no(lost);
    await t.tick();
    // (Not busy any more: the message can be changed once more.)
    expect([t.button("✎ 수정", 1) !== undefined, ...now()]).toEqual([
      ...[true, ["질문1", "고친 질문2"], true, undefined],
    ]);
    // Read at last: the answer to the changed question is the one to make again.
    list.mockResolvedValue({
      items: [...talk, sent("Q3", 5, "고친 질문2"), answered("A3", 6, "답변3")],
      nextBefore: null,
    } as never);
    await t.again();
    expect([t.text().includes("답변3"), t.button(again, 1)]).toEqual([true, undefined]);
    regenerate.mockRejectedValue(wrong);
    await t.click(again);
    expect(regenerate.mock.calls.map((c) => c[1])).toEqual(["A3"]);
  });

  it.each([
    ["the last answer", talk2, "A2"],
    ["a divider after it", [...talk2, divider("D", 5)], "A2"],
    [
      "an answer that failed",
      [...talk, sent("Q2", 3, "질문2"), answered("A2", 4, "", { status: "error" })],
      "A2",
    ],
    ["two answers in a row (a schedule's result)", [...talk, answered("A2", 3, "결과")], "A2"],
    ["a question alone at the end (a copy without its answer)", [...talk, sent("Q2", 3, "질문2")], undefined],
  ])("made again: %s", async (_, items, id) => {
    const { t } = await open(items);
    const regenerate = vi.spyOn(conversations, "regenerate").mockRejectedValue(wrong);
    expect([t.button(again) !== undefined, t.button(again, 1)]).toEqual([id !== undefined, undefined]);
    if (id) await t.click(again);
    expect(regenerate.mock.calls.map((c) => c[1])).toEqual(id ? [id] : []);
  });

  describe("an answer something was said after (#600)", () => {
    const LATER = "이 답변 뒤에 새 메시지가 있어 다시 생성하지 않았어요. 화면을 새로 고치면 보여요.";
    /** The conversation as the server has it (`talk` first), read by the screen; what is sent there is answered at once. */
    async function served() {
      const all = [...talk];
      const t = await open([...all]);
      const add = (text: string) => {
        const n = all.length;
        all.push(sent(`Q${n / 2 + 1}`, n + 1, text), answered(`A${n / 2 + 1}`, n + 2, `${text}의 답`));
        return { run: { id: `R${n}`, conversationId: "C", endedAt: 1 }, message: all.at(-2) } as never;
      };
      const reads = (ok: boolean) =>
        ok
          ? t.list.mockImplementation(async () => ({ items: [...all], nextBefore: null }) as never)
          : t.list.mockRejectedValue(lost);
      reads(true);
      const regenerate = vi.spyOn(conversations, "regenerate");
      regenerate.mockRejectedValue(new ApiError(409, "later_message"));
      const post = vi.spyOn(conversations, "send").mockImplementation(async (_, text) => add(text));
      const { outbox, qc, tick } = t.t;
      const send = async (key: string, text: string) => {
        const files = { attachments: [], fileIds: [] };
        outbox.add({ key, target: "C", draft: null, text, input: text, ...files } as never);
        await sendEntry(qc, outbox, key);
        await tick();
      };
      /** The messages shown and the answer "다시 생성" is under (pressed: which one the server is asked for). */
      const now = async () => {
        const shown = t.t.button(again) !== undefined;
        expect(t.t.button(again, 1)).toBeUndefined();
        if (shown) await t.t.click(again);
        return [t.t.bubbles(), shown ? regenerate.mock.lastCall![1] : undefined];
      };
      return { ...t.t, list: t.list, add, reads, regenerate, post, send, now };
    }

    it("sent and answered, the list not read: not under the answer before; read, under the new one", async () => {
      const t = await served();
      t.reads(false);
      await t.send("k1", "질문2");
      expect(t.outbox.snapshot().map((e) => !!e.confirmed)).toEqual([true]);
      expect(await t.now()).toEqual([["질문1", "질문2"], undefined]);
      t.reads(true);
      await t.again();
      expect(await t.now()).toEqual([["질문1", "질문2"], "A2"]);
    });

    it("one not known to have arrived does not hide it; sent again with its key and taken, it does", async () => {
      const t = await served();
      t.reads(false);
      t.post.mockImplementationOnce(async (_, text) => (t.add(text), Promise.reject(lost)));
      await t.send("k1", "질문2");
      expect(t.outbox.snapshot().map((e) => [e.state, !!e.confirmed])).toEqual([["unknown", false]]);
      expect(await t.now()).toEqual([["질문1", "질문2"], "A1"]);
      const run = { id: "R", conversationId: "C", endedAt: 1 };
      t.post.mockResolvedValueOnce({ run, message: sent("Q2", 3, "질문2") } as never);
      await t.click("다시 보내기");
      expect(t.post.mock.calls.map((c) => c.includes("k1" as never))).toEqual([true, true]);
      expect(await t.now()).toEqual([["질문1", "질문2"], undefined]);
      t.reads(true);
      await t.again();
      expect(await t.now()).toEqual([["질문1", "질문2"], "A2"]);
    });

    it("one that never arrived stays under the next question's answer: that one can be made again", async () => {
      const t = await served();
      t.post.mockRejectedValueOnce(lost);
      await t.send("k1", "못 간 말");
      await t.send("k2", "질문2");
      expect(t.outbox.snapshot().map((e) => [e.key, e.state])).toEqual([["k1", "unknown"]]);
      expect(await t.now()).toEqual([["질문1", "질문2", "못 간 말"], "A2"]);
    });

    it("refused, twice: it says why, reads nothing and keeps what is being typed", async () => {
      const t = await served();
      await t.click("✎ 수정");
      await t.type("고치던 글", "메시지 수정");
      t.add("다른 창에서 보낸 말");
      const reads = t.list.mock.calls.length;
      for (let i = 1; i <= 2; i++) {
        await t.click(again);
        expect(t.regenerate.mock.calls.map((c) => c[1])).toEqual(Array(i).fill("A1"));
        expect(t.text().split(LATER)).toHaveLength(2);
        expect([t.area("메시지 수정")!.value, holds(), t.bubbles()]).toEqual(["고치던 글", true, []]);
        expect(t.list.mock.calls.length).toBe(reads);
      }
      await t.click("취소");
      expect([t.bubbles(), t.list.mock.calls.length]).toEqual([["질문1"], reads]);
    });

    it("refused while the list cannot be read: both are said, and 다시 시도 brings the message", async () => {
      const t = await served();
      t.add("다른 창에서 보낸 말");
      t.reads(false);
      await t.again();
      await t.click(again);
      const failed = "메시지를 불러오지 못했어요";
      expect([t.text().includes(LATER), t.text().includes(failed)]).toEqual([true, true]);
      t.reads(true);
      await t.click("다시 시도");
      expect([t.bubbles(), t.text().includes(failed)]).toEqual([["질문1", "다른 창에서 보낸 말"], false]);
    });
  });

  describe("a message the server took, the list not read since (#645)", () => {
    /** 질문2 sent and taken; the read after it is on its way, held. */
    async function going(o: { cut?: boolean; offline?: boolean } = {}) {
      const t = await open([...talk]);
      const all: object[] = [...talk];
      const first = held<never>();
      t.list.mockImplementationOnce(() => first.promise);
      if (o.cut) t.list.mockRejectedValue(lost);
      const run = { id: "R", conversationId: "C", assistantMessageId: "A2", endedAt: null };
      vi.spyOn(conversations, "send").mockImplementation(async () => {
        all.push(sent("Q2", 3, "질문2"), answered("A2", 4, "답변2"));
        if (o.offline) onlineManager.setOnline(false);
        return { run, message: { ...sent("Q2", 3, "질문2"), revision: 0, replaces: null } } as never;
      });
      const { outbox, qc, tick } = t.t;
      const files = { attachments: [], fileIds: [] };
      outbox.add({ key: "k", target: "C", draft: null, text: "질문2", input: "질문2", ...files } as never);
      const done = sendEntry(qc, outbox, "k");
      await tick();
      const reads = (items: object[]) => t.list.mockResolvedValue({ items, nextBefore: null } as never);
      return { ...t.t, list: t.list, all, first, done, reads };
    }

    it("its read cut off by the one after the answer's end, which fails: the message stays; read, it is there once", async () => {
      const t = await going({ cut: true });
      expect(t.bubbles()).toEqual(["질문1", "질문2"]);
      expect(t.list.mock.calls.length).toBe(2);
      await t.read(["active-run", "C"]);
      expect(t.bubbles()).toEqual(["질문1", "질문2"]);
      // The answer's own read (and its second try): the send asks for no other.
      expect(t.list.mock.calls.length).toBe(4);
      t.reads(t.all);
      await t.again();
      expect([t.bubbles(), t.text().includes("답변2"), t.outbox.snapshot()]).toEqual([
        ["질문1", "질문2"],
        true,
        [],
      ]);
    });

    it("cut off, and changed in another window meanwhile: only the changed one, once that is read", async () => {
      const t = await going({ cut: true });
      await t.read(["active-run", "C"]);
      expect(t.bubbles()).toEqual(["질문1", "질문2"]);
      t.reads([...talk, { ...sent("Q3", 5, "고친 질문2"), revision: 1, replaces: "Q2" }]);
      await t.again();
      expect([t.bubbles(), t.outbox.snapshot()]).toEqual([["질문1", "고친 질문2"], []]);
    });

    it("cut off, and an earlier message changed in another window: neither old one comes back", async () => {
      const t = await going({ cut: true });
      await t.read(["active-run", "C"]);
      t.reads([{ ...sent("Q9", 5, "고친 질문1"), revision: 1, replaces: "Q1" }]);
      await t.again();
      expect([t.bubbles(), t.outbox.snapshot()]).toEqual([["고친 질문1"], []]);
    });

    /** What is shown, what waits for the list, and how often the list was asked for. */
    const now = (t: Awaited<ReturnType<typeof going>>) => [
      ...[t.bubbles(), t.outbox.snapshot().map((e) => e.key)],
      t.list.mock.calls.length,
    ];
    afterEach(() => onlineManager.setOnline(true));

    it("offline as it is taken: it stays; online again, it is there once, by the read put off — no other", async () => {
      const t = await going({ offline: true });
      expect(now(t)).toEqual([["질문1", "질문2"], ["k"], 1]);
      t.list.mockReset();
      t.reads(t.all);
      onlineManager.setOnline(true);
      await t.tick();
      expect(now(t)).toEqual([["질문1", "질문2"], [], 1]);
    });

    it("offline, and so much said elsewhere since that it is on an older page: not under the newest answer; that page read, there once", async () => {
      const t = await going({ offline: true });
      t.list.mockReset();
      const newest = [sent("Q60", 119, "질문60"), answered("A60", 120, "답변60")];
      t.list.mockImplementation(
        async (_, before) =>
          (before ? { items: t.all, nextBefore: null } : { items: newest, nextBefore: 119 }) as never,
      );
      onlineManager.setOnline(true);
      await t.tick();
      expect(now(t)).toEqual([["질문60"], [], 1]);
      expect(t.button(again)).toBeDefined();
      await t.click("이전 메시지 보기");
      expect(now(t)).toEqual([["질문1", "질문2", "질문60"], [], 2]);
    });

    it("read as it was before the send: it stays until a list goes on past it", async () => {
      const t = await going({ offline: true });
      t.list.mockReset();
      t.reads(talk);
      onlineManager.setOnline(true);
      await t.tick();
      expect(now(t)).toEqual([["질문1", "질문2"], ["k"], 1]);
      t.reads(t.all);
      await t.read(["messages", "C"]);
      expect(now(t)).toEqual([["질문1", "질문2"], [], 2]);
    });

    it("read, and it is not there: not shown again", async () => {
      const t = await going();
      t.first.yes({ items: talk, nextBefore: null } as never);
      await t.done;
      await t.tick();
      expect([t.bubbles(), t.outbox.snapshot()]).toEqual([["질문1"], []]);
    });
  });

  describe("a message changed where a later one is not known (#606)", () => {
    const UNSEEN =
      "이 메시지 뒤에 새 메시지가 있어 고치지 않았어요. 화면을 새로 고치면 보여요. 고치던 글과 입력창의 글은 없어지니 먼저 복사해 두세요.";
    it("refused, twice: says why in the box, reads nothing, keeps the text; read since: taken with what is shown", async () => {
      const { t, send, list, box } = await open(talk);
      send.mockRejectedValue(new ApiError(409, "unseen_message"));
      await t.click("✎ 수정");
      await t.type("고친 말", "메시지 수정");
      const reads = list.mock.calls.length;
      for (let i = 1; i <= 2; i++) {
        await t.click("다시 보내기");
        expect(t.text().split(UNSEEN)).toHaveLength(2);
        expect([box()!.value, box()!.readOnly, holds(), t.bubbles()]).toEqual(["고친 말", false, true, []]);
        expect([list.mock.calls.length, send.mock.lastCall]).toEqual([reads, ["C", "Q1", "고친 말", 2]]);
      }
      list.mockResolvedValue({ items: [...talk2, divider("D", 5)], nextBefore: null } as never);
      await t.again();
      expect([box()!.value, t.bubbles()]).toEqual(["고친 말", ["질문2"]]);
      send.mockResolvedValueOnce(taken("Q3", 6, "고친 말"));
      list.mockRejectedValue(lost);
      await t.click("다시 보내기");
      expect(send.mock.lastCall).toEqual(["C", "Q1", "고친 말", 5]);
      expect([box(), t.bubbles()]).toEqual([undefined, ["고친 말"]]);
    });

    it("refused, cancelled, opened again: nothing is said of it", async () => {
      const { t, send } = await open(talk);
      send.mockRejectedValue(new ApiError(409, "unseen_message"));
      await t.click("✎ 수정");
      await t.type("고친 말", "메시지 수정");
      await t.click("다시 보내기");
      expect(t.text()).toContain(UNSEEN);
      await t.click("취소");
      await t.click("✎ 수정");
      expect([t.area("메시지 수정")!.value, t.text().includes(UNSEEN)]).toEqual(["질문1", false]);
    });

    it.each([
      ["unseen_message", "the list read again as it was", false, true],
      ["unseen_message", "the new message shown", true, false],
      ["run_in_progress", "the new message shown", true, true],
    ])("refused (%s), then %s: the text stays, and what was said: %#", async (code, _, grown, said) => {
      const { t, send, list, box } = await open(talk);
      const words = code === "unseen_message" ? UNSEEN : "아직 답하는 중이에요.";
      send.mockRejectedValue(new ApiError(409, code));
      await t.click("✎ 수정");
      await t.type("고친 말", "메시지 수정");
      await t.click("다시 보내기");
      expect(t.text()).toContain(words);
      if (grown) list.mockResolvedValue({ items: talk2, nextBefore: null } as never);
      await t.again();
      expect(t.bubbles()).toEqual(grown ? ["질문2"] : []);
      expect([box()!.value, holds(), t.text().includes(words)]).toEqual(["고친 말", true, said]);
      // Refused once more, for one later still: said again.
      await t.click("다시 보내기");
      expect(send.mock.lastCall).toEqual(["C", "Q1", "고친 말", grown ? 4 : 2]);
      expect(t.text()).toContain(words);
    });

    it("refused after the new message came to be shown: nothing left to say", async () => {
      const { t, send, list, box } = await open(talk);
      await t.click("✎ 수정");
      await t.type("고친 말", "메시지 수정");
      const answer = held<never>();
      send.mockReturnValueOnce(answer.promise);
      await t.click("다시 보내기");
      list.mockResolvedValue({ items: talk2, nextBefore: null } as never);
      await t.again();
      expect(t.bubbles()).toEqual(["질문2"]);
      answer.no(new ApiError(409, "unseen_message"));
      await t.tick();
      expect([box()!.value, box()!.readOnly, t.text().includes(UNSEEN)]).toEqual(["고친 말", false, false]);
    });

    it("the page is from before an update (`stale_build`): the words it has for that, in the box", async () => {
      const { t, send, box } = await open(talk);
      send.mockRejectedValue(new ApiError(409, "stale_build"));
      await t.click("✎ 수정");
      await t.type("고친 말", "메시지 수정");
      await t.click("다시 보내기");
      expect([box()!.value, holds()]).toEqual(["고친 말", true]);
      expect(t.text()).toContain("화면이 최신이 아니에요. 새로고침해 주세요");
    });

    it("a question of an older page, changed, the list not read; changed again: with the number of what is shown", async () => {
      const { t, send, list } = await open([sent("Q2", 3, "질문2"), answered("A2", 4, "답변2")]);
      list.mockImplementation(
        async (_, before) =>
          (before
            ? { items: talk, nextBefore: null }
            : { items: [sent("Q2", 3, "질문2"), answered("A2", 4, "답변2")], nextBefore: 3 }) as never,
      );
      await t.again();
      await t.click("이전 메시지 보기");
      expect(t.bubbles()).toEqual(["질문1", "질문2"]);
      list.mockRejectedValue(lost);
      for (const [text, id, seq] of [
        ["고친 말", "Q3", 5],
        ["또 고친 말", "Q4", 7],
      ] as const) {
        await t.click("✎ 수정");
        await t.type(text, "메시지 수정");
        send.mockResolvedValueOnce(taken(id, seq, text));
        await t.click("다시 보내기");
        expect(t.bubbles()).toEqual([text]);
      }
      expect(send.mock.calls.map((c) => c.slice(1))).toEqual([
        ["Q1", "고친 말", 4],
        ["Q3", "또 고친 말", 5],
      ]);
    });

    it("a newer list read, not drawn yet: the number of the one drawn", async () => {
      const { t, send, list } = await open(talk);
      await t.click("✎ 수정");
      await t.type("고친 말", "메시지 수정");
      list.mockResolvedValue({ items: talk2, nextBefore: null } as never);
      const tell: (() => void)[] = [];
      notifyManager.setScheduler((f) => void tell.push(f));
      await t.qc.refetchQueries({ queryKey: ["messages", "C"] });
      const read = t.qc.getQueryData<{ pages: { items: unknown[] }[] }>(["messages", "C"])!;
      expect([read.pages[0]!.items.length, t.bubbles()]).toEqual([4, []]);
      send.mockRejectedValue(new ApiError(409, "unseen_message"));
      t.button("다시 보내기")!.onClick();
      expect(send.mock.lastCall).toEqual(["C", "Q1", "고친 말", 2]);
      notifyManager.setScheduler(defaultScheduler);
      for (const f of tell) f();
      await t.tick();
      expect([t.area("메시지 수정")!.value, t.bubbles()]).toEqual(["고친 말", ["질문2"]]);
      await t.click("다시 보내기");
      expect(send.mock.lastCall!.at(-1)).toBe(4);
    });

    it("Enter while the button is locked (a message on its way): nothing is asked; after it, with the new end", async () => {
      const { t, send, list, box } = await open(talk);
      await t.click("✎ 수정");
      await t.type("고친 말", "메시지 수정");
      const answer = held<never>();
      vi.spyOn(conversations, "send").mockReturnValueOnce(answer.promise);
      const files = { attachments: [], fileIds: [] };
      t.outbox.add({ key: "k", target: "C", draft: null, text: "질문2", input: "질문2", ...files } as never);
      const going = sendEntry(t.qc, t.outbox, "k");
      await t.tick();
      const enter = async () => {
        const e = { key: "Enter", shiftKey: false, nativeEvent: {}, preventDefault: () => {} };
        box()!.onKeyDown(e);
        await t.tick();
      };
      expect(t.button("다시 보내기")!.disabled).toBe(true);
      await enter();
      expect([send.mock.calls.length, box()!.value, box()!.readOnly]).toEqual([0, "고친 말", false]);
      list.mockResolvedValue({ items: talk2, nextBefore: null } as never);
      answer.yes({
        run: { id: "R2", conversationId: "C", endedAt: 1 },
        message: sent("Q2", 3, "질문2"),
      } as never);
      await going;
      await t.tick();
      send.mockResolvedValueOnce(taken("Q3", 5, "고친 말"));
      await enter();
      expect(send.mock.lastCall).toEqual(["C", "Q1", "고친 말", 4]);
    });
  });

  it.each([
    ["still in the box", 1],
    ["nowhere", 1],
    ["in another box", 0],
    ["on another screen", 0],
  ])("taken with the focus %s: the composer takes it %i times", async (where, times) => {
    const { t, send, list, box } = await open();
    await t.type("고친 말", "메시지 수정");
    list.mockRejectedValue(lost);
    const answer = held<never>();
    send.mockReturnValueOnce(answer.promise);
    t.focusOn("메시지 수정");
    await t.click("다시 보내기");
    if (where === "nowhere") Object.assign(document, { activeElement: document.body });
    if (where === "in another box") t.focusOn();
    // (Gone, with the focus left nowhere.)
    if (where === "on another screen") {
      await t.away();
      Object.assign(document, { activeElement: document.body });
    }
    answer.yes(taken("M2", 3, "고친 말"));
    await t.tick();
    expect([box(), t.focused.mock.calls.length]).toEqual([undefined, times]);
  });
});
