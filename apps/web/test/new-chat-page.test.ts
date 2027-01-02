import { createElement as h, Fragment, useLayoutEffect } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { environmentManager, QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { UploadedFile } from "@agentlee/shared";
import { ChatPage, NewChatPage, TARGET_EDITED_TEXT } from "../src/pages/ChatPage.js";
import { Outbox, OutboxContext } from "../src/chat/outbox.js";
import { SendTray } from "../src/chat/SendTray.js";
import { BigUploads, BigUploadsContext } from "../src/chat/big-upload.js";
import { ChipChoice } from "../src/chat/chip.js";
import { SPEECH_NOTE } from "../src/chat/handover.js";
import { ApiError, conversations, files, research, settings, TOO_MANY_FILES_TEXT } from "../src/api.js";
import { markFilesSent } from "../src/chat/send.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

// #376 review 4: the new-chat screen as it is wired — the real `NewChatPage`, `Outbox`, `BigUploads` and
// `QueryClient`, the API answered by fakes. The reviewer's reproductions, each asserting what must happen (they
// failed on 20f3e57), with their controls.

vi.mock("../src/Shell.js", () => ({ TopBar: () => null }));
vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["convs"], ConvMenu: () => null }));
/** The chip as the page gives it (#480): what it shows, and a change made on it. */
const chipShown = vi.hoisted(() => ({ props: null as unknown }));
vi.mock("../src/chat/RuntimeChip.js", () => ({
  RuntimeChip: (props: unknown) => ((chipShown.props = props), null),
}));
vi.mock("../src/meeting/Meeting.js", () => ({ MeetingStart: () => null, MeetingPanel: () => null }));
vi.mock("../src/meeting/MeetingCard.js", () => ({
  MeetingMenuItem: () => null,
  MeetingOpen: () => null,
  useNoMeeting: () => null,
  useStartHere: () => false,
}));
// The conversation page's thread machinery (only `ChatPage` uses it): no stream (but where a test follows runs), no
// scrolling, the list shown at once.
const follows = vi.hoisted(() => ({ runs: false }));
vi.mock("../src/chat/stream.js", async (orig) => {
  const real = await orig<typeof import("../src/chat/stream.js")>();
  const none = { live: null, reconnect: () => {} };
  return {
    ...real,
    useRunStream: (...a: Parameters<typeof real.useRunStream>) =>
      follows.runs ? real.useRunStream(...a) : none,
  };
});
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

/** The new chat's big file, done and unsent in its conversation CA. */
const FA = {
  id: "FA",
  conversationId: "CA",
  uploadId: "UA",
  name: "a.m4a",
  bytes: 60 * 1024 * 1024,
  messageId: null,
  kind: "m4a",
  mediaType: "audio/mp4",
  createdAt: 1,
} as UploadedFile;
const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const twenty = () =>
  Array.from({ length: 20 }, (_, i) =>
    i ? { ...FA, id: `x${i}`, uploadId: `u${i}` } : FA,
  ) as UploadedFile[];
const bigFile = (name = "more.m4a") => {
  const f = new File(["a"], name);
  Object.defineProperty(f, "size", { value: 120 * 1024 * 1024 });
  return f;
};

type Node = FakeElement & { kids: Node[]; attrs: Map<string, string>; nodeValue?: string };
let page: ReturnType<typeof stage> | undefined;
/** The stage's document makes text nodes too. */
function withTexts({ win }: ReturnType<typeof stage>) {
  const doc = win.document as unknown as { createTextNode: (s: string) => unknown };
  doc.createTextNode = (s: string) =>
    Object.assign(new FakeElement("span", win.document as never), { nodeType: 3, nodeValue: s });
}
const opened: BigUploads[] = [];
afterEach(() => {
  page?.unmount();
  page = undefined;
  for (const b of opened.splice(0)) b.close();
  vi.restoreAllMocks();
});

/**
 * The screen, its conversation CA (one unsent file of the new chat's upload UA), the API's fakes. `own`: no CA to go on
 * with. `routes`: with the conversations' pages, the address as the router has it (`at`, `to`).
 */
async function scene(
  o: {
    strict?: boolean;
    first?: Promise<UploadedFile[]>;
    chat?: string;
    own?: boolean;
    routes?: boolean;
  } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 5000 } } });
  const outbox = new Outbox("account");
  // The account's uploads keep the account's lists in its cache (#376 U3): given as the page gives them.
  const deps = { window: undefined, cache: qc };
  const b = new BigUploads("account", deps);
  opened.push(b);
  if (!o.own) (b as unknown as { track(c: string, u: string): void }).track("CA", "UA");
  const db = { list: (o.own ? [] : [FA]) as UploadedFile[], used: false };
  vi.spyOn(settings, "defaults").mockResolvedValue({} as never);
  vi.spyOn(settings, "usableRuntimes").mockResolvedValue([] as never);
  vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as never);
  const list = vi.spyOn(files, "list").mockImplementation(async () => db.list);
  if (o.first) list.mockImplementationOnce(() => o.first!);
  const messages = vi
    .spyOn(conversations, "messages")
    .mockImplementation(async () => ({ items: db.used ? [{}] : [], nextBefore: null }) as never);
  const sent = vi.spyOn(conversations, "send").mockImplementation(() => new Promise(() => {}));
  const uploaded = vi
    .spyOn(files, "upload")
    .mockImplementation(
      async (id: string, _file: File, uploadId: string) =>
        ({ ...FA, id: "FB", conversationId: id, uploadId, name: "b.txt", kind: "txt" }) as UploadedFile,
    );
  const set = { runtime: "claude-code", model: "a", effort: "low", useShared: false };
  vi.spyOn(conversations, "create").mockResolvedValue({ id: "CB", settings: set } as never);
  // The conversation page (`chat`): its conversation, this account's, no run.
  vi.spyOn(conversations, "get").mockImplementation(
    async (id: string) =>
      ({ id, owned: true, title: "대화", runtime: "claude-code", settings: set }) as never,
  );
  vi.spyOn(conversations, "activeRun").mockResolvedValue(null as never);
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  (FakeElement.prototype as unknown as { focus: () => void }).focus = () => {};
  let show = true;
  let to!: (path: string) => void;
  const Address = () => {
    const { pathname } = useLocation();
    const navigate = useNavigate();
    useLayoutEffect(() => {
      to = (path) => void navigate(path);
    });
    useLayoutEffect(() => void Object.assign(page!.win, { location: { pathname } }), [pathname]);
    return null;
  };
  const chatRoute = h(Route, { path: "/c/:id", element: h(ChatPage) });
  page = stage(
    () =>
      !show
        ? null
        : h(
            MemoryRouter,
            o.chat ? { initialEntries: [`/c/${o.chat}`] } : null,
            h(
              QueryClientProvider,
              { client: qc },
              h(
                OutboxContext.Provider,
                { value: outbox },
                h(
                  BigUploadsContext.Provider,
                  { value: b },
                  o.routes
                    ? h(
                        Fragment,
                        null,
                        h(Address),
                        h(Routes, null, chatRoute, h(Route, { path: "*", element: h(NewChatPage) })),
                      )
                    : o.chat
                      ? h(Routes, null, chatRoute)
                      : h(NewChatPage),
                ),
              ),
            ),
          ),
    o.strict ?? false,
  );
  withTexts(page);
  Object.assign(page.win, { location: { pathname: "/other" } });
  const tick = async () => {
    for (let i = 0; i < 3; i++) {
      await page!.caughtUp();
      await wait();
    }
  };
  const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
  const props = (tag: string) => {
    const el = all(page!.box as unknown as Node).find((x) => x.nodeName === tag)!;
    return (el as unknown as Record<string, Record<string, (...a: unknown[]) => void> & { value?: string }>)[
      Object.keys(el).find((k) => k.startsWith("__reactProps"))!
    ]!;
  };
  const edit = async (value: string) => {
    props("TEXTAREA").onChange!({ target: { value } });
    await tick();
  };
  const pick = async (file: File = new File(["x"], "b.txt")) => {
    props("INPUT").onChange!({ target: { files: [file] } });
    await tick();
  };
  const enter = async () => {
    props("TEXTAREA").onKeyDown!({ key: "Enter", nativeEvent: {}, preventDefault() {} });
    await tick();
  };
  const chips = () =>
    all(page!.box as unknown as Node).filter((x) => x.attrs.get("data-testid") === "attachment");
  /** 🔬 깊이 조사. */
  const ask = async () => {
    const button = all(page!.box as unknown as Node).find(
      (x) => x.attrs.get("data-testid") === "research-start",
    )!;
    const key = Object.keys(button).find((k) => k.startsWith("__reactProps"))!;
    (button as unknown as Record<string, { onClick: () => void }>)[key]!.onClick();
    await tick();
  };
  /** ✕ on the last chip. */
  const removeLast = async () => {
    const button = all(chips().at(-1)!).find((x) => x.nodeName === "BUTTON")!;
    const key = Object.keys(button).find((k) => k.startsWith("__reactProps"))!;
    (button as unknown as Record<string, { onClick: () => void }>)[key]!.onClick();
    await tick();
  };
  const textOf = (n: Node): string => (n.nodeValue ?? n.textContent) + n.kids.map(textOf).join("");
  const text = () => textOf(page!.box as unknown as Node);
  const route = async (on: boolean) => {
    show = on;
    await tick();
  };
  await tick();
  return {
    qc,
    db,
    list,
    messages,
    sent,
    uploaded,
    edit,
    pick,
    enter,
    tick,
    props,
    chips,
    removeLast,
    ask,
    text,
    route,
    outbox,
    b,
    at: () => window.location.pathname,
    to: async (path: string) => {
      to(path);
      await tick();
    },
  };
}
const sentTo = (sent: { mock: { calls: unknown[][] } }) => sent.mock.calls.map((c) => [c[0], c[3]]);
const held = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => ((resolve = r), (reject = j)));
  return { promise, resolve, reject };
};

describe("the first send: the target and its files checked when it is actually sent (#376 review 4)", () => {
  it("control: restored, Enter — sent with its file", async () => {
    const t = await scene();
    expect(t.chips()).toHaveLength(1);
    await t.edit("hello");
    await t.enter();
    expect(sentTo(t.sent)).toEqual([["CA", ["FA"]]]);
  });

  it("a second file attached (the target fixed for files), then the first one removed elsewhere: Enter sends no removed id — it stops, then the next Enter sends the one left", async () => {
    const t = await scene();
    await t.pick();
    expect(t.chips()).toHaveLength(2);
    t.db.list = [(await t.uploaded.mock.results[0]!.value) as UploadedFile];
    await t.edit("hello");
    await t.enter();
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.props("TEXTAREA").value).toBe("hello");
    await t.enter();
    expect(sentTo(t.sent)).toEqual([["CA", ["FB"]]]);
  });

  it("a second file attached, then a text sent to that conversation from another tab: Enter never sends into it — it stops; the next Enter goes to a conversation of its own, with no file of that one", async () => {
    const t = await scene();
    await t.pick();
    t.db.list = [FA, (await t.uploaded.mock.results[0]!.value) as UploadedFile];
    t.db.used = true;
    await t.edit("hello");
    await t.enter();
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.chips()).toHaveLength(0);
    await t.enter();
    expect(sentTo(t.sent)).toEqual([["CB", []]]);
  });

  it("files picked while the first send is checked, on their way there when the check finds a text from another tab: their chips go with the screen's turn to its own conversation (their uploads go on there) — the next Enter sends none of them", async () => {
    const t = await scene();
    await t.pick(new File(["x"], "first.txt"));
    const first = (await t.uploaded.mock.results[0]!.value) as UploadedFile;
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    // Another tab writes there; this screen's check of its first send is on its way.
    t.db.used = true;
    await t.edit("hello");
    await t.enter();
    const upload = held<UploadedFile>();
    t.uploaded.mockImplementationOnce(() => upload.promise);
    await t.pick(new File(["y"], "second.txt"));
    await t.pick(bigFile());
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CA", "CA"]);
    expect(t.b.list().map((e) => e.conversationId)).toEqual(["CA"]);
    read.resolve([FA, first]);
    await t.tick();
    expect(t.chips()).toHaveLength(0);
    upload.resolve({ ...FA, id: "FC", uploadId: "UC", name: "c.txt", kind: "txt" } as UploadedFile);
    await t.tick();
    expect(t.chips()).toHaveLength(0);
    await t.enter();
    expect(sentTo(t.sent)).toEqual([["CB", []]]);
  });

  it("the text edited while the first send was checked (it stopped), then the file removed elsewhere: the next Enter is checked again — nothing removed is sent", async () => {
    const t = await scene();
    await t.edit("first");
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.enter();
    await t.edit("edited");
    read.resolve([FA]);
    await t.tick();
    expect(t.sent).not.toHaveBeenCalled();
    t.db.list = [];
    await t.enter();
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.props("TEXTAREA").value).toBe("edited");
  });

  it("a speech request put back here, all of it cleared and its very words typed again while the first send is checked: nothing is sent — the user's own text never comes back with the notice (#514)", async () => {
    const first = held<UploadedFile[]>();
    const t = await scene({ first: first.promise });
    vi.spyOn(conversations, "changeSettings").mockRejectedValue(new ApiError(403, "connection_limited"));
    t.qc.setQueryData(["settings", "defaults"], {
      start: { runtime: "claude-code", model: "a", effort: "low", useShared: false },
    });
    const text = "음성으로 만들어 줘";
    const entry = { key: "K", target: "CX", draft: null, text, input: text, speech: true };
    t.outbox.add({ ...entry, fileIds: [], attachments: [] });
    t.outbox.fail("K", "refused", "", null);
    await t.tick();
    // Put back from the tray while the list is read; then the new chat's file is on its chip.
    expect(await t.outbox.usableComposer()!.take(t.outbox.get("K")!)).toBe(true);
    first.resolve([FA]);
    await t.tick();
    expect([t.chips().length, t.text().includes(SPEECH_NOTE)]).toEqual([1, true]);
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.enter();
    await t.edit("");
    await t.edit(text);
    expect(t.text()).not.toContain(SPEECH_NOTE);
    read.resolve([FA]);
    await t.tick();
    expect([t.props("TEXTAREA").value, t.text().includes(SPEECH_NOTE)]).toEqual([text, false]);
    expect(t.text()).toContain(TARGET_EDITED_TEXT);
    expect(conversations.changeSettings).not.toHaveBeenCalled();
  });

  it("control: the file removed elsewhere with nothing else attached — the first send stops, the text stays", async () => {
    const t = await scene();
    await t.edit("hello");
    t.db.list = [];
    await t.enter();
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.props("TEXTAREA").value).toBe("hello");
    expect(t.chips()).toHaveLength(0);
  });
});

describe("files picked while the target or its list is not known (#376 review 4)", () => {
  it("a big file picked while the list is read survives leaving the screen: the account's uploads hold it from the pick, and it is back on return", async () => {
    const first = held<UploadedFile[]>();
    const t = await scene({ first: first.promise });
    await t.pick(bigFile());
    expect(t.b.list()).toHaveLength(1);
    await t.route(false);
    first.resolve([FA]);
    await wait();
    await t.route(true);
    expect(t.b.list()).toHaveLength(1);
    expect(t.chips().length).toBeGreaterThanOrEqual(2);
  });

  it("…and ✕ on it meanwhile: nothing more of it is sent — the account's uploads let it go, it is cancelled on the server", async () => {
    const first = held<UploadedFile[]>();
    const t = await scene({ first: first.promise });
    const cancel = vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined as never);
    await t.pick(bigFile());
    expect(t.b.list()).toHaveLength(1);
    await t.removeLast();
    expect(t.b.list()).toHaveLength(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    first.resolve([FA]);
    await t.tick();
    expect(t.chips()).toHaveLength(1);
  });

  it("another file picked while the list is read, the screen left meanwhile: uploaded all the same — where its own read decides", async () => {
    const first = held<UploadedFile[]>();
    const t = await scene({ first: first.promise });
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.pick();
    expect(t.uploaded).not.toHaveBeenCalled();
    await t.route(false);
    read.resolve([FA]);
    first.resolve([FA]);
    await t.tick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CA"]);
  });

  it("the restored conversation filled up to 20 since (1 when restored): a file then is counted on what it has now — no POST, the places' words", async () => {
    const t = await scene();
    t.db.list = twenty();
    await t.pick();
    expect(t.uploaded).not.toHaveBeenCalled();
    const last = t.chips().at(-1)!;
    expect([last.attrs.get("data-status"), last.attrs.get("title")]).toEqual(["failed", TOO_MANY_FILES_TEXT]);
  });

  it("the restored conversation full (20) and free since (another tab sent there — this screen's own conversation now): a big file is not refused on the old list — it is checked first and goes", async () => {
    const t = await scene();
    await t.route(false);
    t.db.list = twenty();
    await t.route(true);
    expect(t.chips()).toHaveLength(20);
    const reads = t.list.mock.calls.length;
    t.db.list = [];
    t.db.used = true;
    await t.pick(bigFile());
    expect(t.list.mock.calls.length).toBeGreaterThan(reads);
    expect(t.b.list()).toHaveLength(1);
  });

  it("left while its first file's target is read (another tab wrote there): the file goes to this screen's own conversation all the same, never by the old answer", async () => {
    const t = await scene();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    t.db.used = true;
    await t.pick();
    expect(t.uploaded).not.toHaveBeenCalled();
    await t.route(false);
    read.resolve([FA]);
    await t.tick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CB"]);
  });

  it("control: on the screen the same — its own conversation", async () => {
    const t = await scene();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    t.db.used = true;
    await t.pick();
    read.resolve([FA]);
    await t.tick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CB"]);
  });
});

describe("the first 🔬 question (#376 review 4)", () => {
  it("its answer lost (it may be asked there — a message there now): the next send goes to the same conversation, never elsewhere", async () => {
    const t = await scene();
    const asked = vi.spyOn(research, "start").mockImplementation(async () => {
      t.db.used = true;
      throw new TypeError("Failed to fetch");
    });
    await t.edit("조사해 줘");
    await t.ask();
    expect(asked.mock.calls.map((c) => c[0])).toEqual(["CA"]);
    await t.edit("그다음 질문");
    await t.enter();
    expect(t.sent.mock.calls.map((c) => c[0])).toEqual(["CA"]);
  });
});

describe("reads, lifetimes and a refused first send (#376 review 4, P2)", () => {
  it("a page read of the list started after the check's read and answered first: the check's older answer does not overwrite it", async () => {
    const t = await scene();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.edit("hello");
    await t.enter();
    t.db.list = [FA, { ...FA, id: "FC", uploadId: "UC" }];
    const key = ["files", "CA"];
    await t.qc.invalidateQueries({ queryKey: key });
    await t.tick();
    expect(t.qc.getQueryData(key)).toHaveLength(2);
    read.resolve([FA]);
    await t.tick();
    expect(t.qc.getQueryData(key)).toHaveLength(2);
  });

  it("left while the first send's read fails: it is not read again (nothing was stored to send)", async () => {
    const t = await scene();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.edit("hello");
    await t.enter();
    const before = t.list.mock.calls.length;
    await t.route(false);
    read.reject(new TypeError("network"));
    await wait(2200);
    expect(t.list.mock.calls.length).toBe(before);
    expect(t.sent).not.toHaveBeenCalled();
  });

  it("StrictMode (mounted, cleaned up, mounted again): its chip is restored and Enter sends", async () => {
    const t = await scene({ strict: true });
    expect(t.chips()).toHaveLength(1);
    await t.edit("hello");
    await t.enter();
    expect(sentTo(t.sent)).toEqual([["CA", ["FA"]]]);
  });

  it("a first send refused before its request (the chip's preview), the screen left and opened again: the next message is not blocked for ever", async () => {
    const t = await scene();
    vi.spyOn(ChipChoice.prototype, "settled").mockRejectedValueOnce(new ApiError(400, "invalid_request"));
    await t.edit("first");
    await t.enter();
    await t.tick();
    expect(t.outbox.snapshot()[0]!.state).toBe("refused");
    await t.route(false);
    await t.route(true);
    await t.edit("second");
    await t.enter();
    expect(t.sent).toHaveBeenCalledTimes(1);
    expect(t.sent.mock.calls[0]![0]).toBe("CA");
  });

  it("refused at the preview, then its file removed elsewhere: the next Enter is checked again — nothing removed is sent", async () => {
    const t = await scene();
    vi.spyOn(ChipChoice.prototype, "settled").mockRejectedValueOnce(new ApiError(400, "invalid_request"));
    await t.edit("first");
    await t.enter();
    await t.tick();
    expect(t.chips()).toHaveLength(1);
    t.db.list = [];
    await t.enter();
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.props("TEXTAREA").value).toBe("first");
  });

  it("control: refused at the preview, sent again at once without leaving — with its file", async () => {
    const t = await scene();
    vi.spyOn(ChipChoice.prototype, "settled").mockRejectedValueOnce(new ApiError(400, "invalid_request"));
    await t.edit("first");
    await t.enter();
    await t.tick();
    expect(t.chips()).toHaveLength(1);
    await t.enter();
    expect(sentTo(t.sent)).toEqual([["CA", ["FA"]]]);
  });
});

// ---- #376 U3 (screen state, units-7): the account holds the new chat's decision and its lists ----

const exe = () => new File(["x"], "x.exe");
const cacheOf = (t: { qc: QueryClient }, id = "CA") =>
  (t.qc.getQueryData(["files", id]) as UploadedFile[] | undefined) ?? [];

describe("U3 — the new chat's decision belongs to the account (I3-1·I3-2)", () => {
  it("U3 ① left before its files' target was decided, then back: the big file is on its chip at once, Enter sends nothing meanwhile — one decision read", async () => {
    const t = await scene();
    vi.spyOn(files, "startBig").mockImplementation(() => new Promise(() => {}));
    const decide = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => decide.promise);
    await t.pick(bigFile());
    expect(t.b.list()).toHaveLength(1);
    const reads = t.list.mock.calls.length;
    await t.route(false);
    await t.route(true);
    expect(t.chips().some((c) => c.attrs.get("data-status") === "uploading")).toBe(true);
    await t.edit("hello");
    await t.enter();
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.list.mock.calls.length).toBe(reads);
    decide.resolve([FA]);
    await t.tick();
    expect(t.b.list()[0]!.conversationId).toBe("CA");
  });

  it("U3 ① left before the conversation it makes was answered, then back: Enter waits for that same one — one create", async () => {
    const t = await scene();
    const made = held<{ id: string }>();
    const create = vi.spyOn(conversations, "create").mockImplementation(() => made.promise as never);
    // Another tab wrote there: this screen's own conversation, being made for its first file.
    t.db.used = true;
    await t.pick();
    expect(create).toHaveBeenCalledTimes(1);
    await t.route(false);
    await t.route(true);
    await t.edit("hello");
    await t.enter();
    made.resolve({ id: "CB" });
    await t.tick();
    expect(create).toHaveBeenCalledTimes(1);
    expect(t.sent.mock.calls.map((c) => c[0])).toEqual(["CB"]);
  });

  it("U3 ② the target's read stalled: ✕ on the big file waiting for it — the next file (another conversation) starts, and that read is cut", async () => {
    const t = await scene();
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined as never);
    const start = vi.spyOn(files, "startBig").mockImplementation(() => new Promise(() => {}));
    const decide = held<UploadedFile[]>();
    let cut: AbortSignal | undefined;
    t.list.mockImplementationOnce((_id: string, signal?: AbortSignal) => ((cut = signal), decide.promise));
    await t.pick(bigFile());
    await t.removeLast();
    t.b.add({ uploadId: "next", file: bigFile(), conversation: async () => "CZ", fromNewChat: false });
    await t.tick();
    expect(start.mock.calls.map((c) => c[0])).toEqual(["CZ"]);
    expect(cut?.aborted).toBe(true);
    const ca = () => t.list.mock.calls.filter((c) => c[0] === "CA").length;
    const before = ca();
    await wait(60);
    expect(ca()).toBe(before);
  });

  it("U3 ② control: another file still waits for that read — it is not cut, and that file goes there", async () => {
    const t = await scene();
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined as never);
    vi.spyOn(files, "startBig").mockImplementation(() => new Promise(() => {}));
    const decide = held<UploadedFile[]>();
    let cut: AbortSignal | undefined;
    t.list.mockImplementationOnce((_id: string, signal?: AbortSignal) => ((cut = signal), decide.promise));
    await t.pick();
    await t.pick(bigFile());
    await t.removeLast();
    expect(cut?.aborted ?? false).toBe(false);
    decide.resolve([FA]);
    await t.tick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CA"]);
  });

  it("U3 ③ only a file that cannot go picked: nothing is read, nothing decided — another tab then writes there: a text goes to this screen's own conversation", async () => {
    const t = await scene();
    const before = [t.list.mock.calls.length, t.messages.mock.calls.length];
    await t.pick(exe());
    expect([t.list.mock.calls.length, t.messages.mock.calls.length]).toEqual(before);
    t.db.used = true;
    await t.pick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CB"]);
  });

  it("U3 ⑫ decided, then every new-chat screen left; another tab sends there meanwhile; back: decided again — the next text goes to this screen's own conversation", async () => {
    const t = await scene();
    await t.pick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CA"]);
    await t.route(false);
    t.db.used = true;
    const reads = t.list.mock.calls.length;
    await t.route(true);
    expect(t.list.mock.calls.length).toBeGreaterThan(reads);
    await t.pick(new File(["y"], "c.txt"));
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CA", "CB"]);
  });
});

describe("U3 — the new chat's slot is let go once nothing of it is under way (I3-1)", () => {
  it("U3 ⑫ a conversation made for its first file, the screen left after it was made, then back: the next text makes a new one (the old one is not this screen's)", async () => {
    const t = await scene();
    const create = vi
      .spyOn(conversations, "create")
      .mockResolvedValueOnce({ id: "CB" } as never)
      .mockResolvedValueOnce({ id: "CC", settings: {} } as never);
    t.db.used = true;
    await t.pick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CB"]);
    await t.route(false);
    await t.route(true);
    await t.edit("hello");
    await t.enter();
    expect(create).toHaveBeenCalledTimes(2);
    expect(t.sent.mock.calls.map((c) => c[0])).toEqual(["CC"]);
  });
});

describe("U3 — one list of the conversation, its newest (I3-3·I3-4)", () => {
  it("U3 ④ the conversation's 20 unsent files on chips, one removed elsewhere: a text goes — counted on the list as it is now (19), not on the chips", async () => {
    const t = await scene();
    await t.route(false);
    t.db.list = twenty();
    await t.route(true);
    expect(t.chips()).toHaveLength(20);
    t.db.list = twenty().filter((f) => f.id !== "x5");
    await t.pick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CA"]);
  });

  it("U3 ⑦ the first send's read answered after a newer page read that shows its file removed: nothing removed is sent", async () => {
    const t = await scene();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.edit("hello");
    await t.enter();
    t.db.list = [];
    await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    await t.tick();
    read.resolve([FA]);
    await t.tick();
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.props("TEXTAREA").value).toBe("hello");
  });

  it("U3 ⑪ the first send's read answered after a newer page read that shows its file sent from another tab: it is not sent again", async () => {
    const t = await scene();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.edit("hello");
    await t.enter();
    t.db.list = [{ ...FA, messageId: "m-other" }];
    await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    await t.tick();
    read.resolve([FA]);
    await t.tick();
    expect(t.sent).not.toHaveBeenCalled();
  });

  it("U3 ⑧ left while its first file's target is read, the conversation full (20) by then: counted on that read — refused, never uploaded", async () => {
    const t = await scene();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.pick();
    await t.route(false);
    read.resolve(twenty());
    await t.tick();
    expect(t.uploaded).not.toHaveBeenCalled();
  });

  it("U3 ⑮ a send's confirmation (its file sent) while an older read is on its way: that read brings nothing back — no second send, the list keeps it sent", async () => {
    const t = await scene();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.edit("hello");
    await t.enter();
    // Sent (this account's other send of it): the server has it so, and the confirmation comes.
    t.db.list = [{ ...FA, messageId: "M1" }];
    markFilesSent(t.qc, "CA", ["FA"], "M1");
    read.resolve([FA]);
    await t.tick();
    expect(t.sent).not.toHaveBeenCalled();
    expect(cacheOf(t).find((f) => f.id === "FA")?.messageId).toBe("M1");
  });

  it("U3 ⑮ a 🔬 first question answered: its file is sent in the list — a list read from before it, answered after, does not bring it back unsent", async () => {
    const t = await scene();
    vi.spyOn(research, "start").mockImplementation(async () => {
      t.db.list = [{ ...FA, messageId: "MQ" }];
      return { job: {}, message: { id: "MQ" }, assistant: {} };
    });
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    void t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    await t.tick();
    await t.edit("조사해 줘");
    await t.ask();
    expect(research.start).toHaveBeenCalledTimes(1);
    read.resolve([FA]);
    await t.tick();
    expect(cacheOf(t).find((f) => f.id === "FA")?.messageId).toBe("MQ");
  });
});

describe("U3 ⑮ a conversation's own 🔬 question (not a new chat's)", () => {
  it("U3 ⑮ a 🔬 question answered on the conversation's page: its file is sent in the list — a list read from before it, answered after, does not bring it back unsent", async () => {
    const t = await scene({ chat: "CA" });
    vi.spyOn(research, "start").mockImplementation(async () => {
      t.db.list = [{ ...FA, messageId: "MQ" }];
      return { job: {}, message: { id: "MQ" }, assistant: {} } as never;
    });
    expect(t.chips().map((c) => c.attrs.get("title"))).toEqual(["a.m4a"]);
    const read = held<UploadedFile[]>();
    // The page's read again after the answer is still on its way (it never comes here): the older one lands first.
    t.list.mockImplementationOnce(() => read.promise).mockImplementationOnce(() => new Promise(() => {}));
    void t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    await t.tick();
    await t.edit("조사해 줘");
    await t.ask();
    expect(research.start).toHaveBeenCalledTimes(1);
    read.resolve([FA]);
    await t.tick();
    expect(cacheOf(t).find((f) => f.id === "FA")?.messageId).toBe("MQ");
  });
});

// #376 U3 review (r10): the reviewer's reproductions — the account's list and the decision's lifetime are the one
// owner of what a new chat's screen decides (they failed on 605ccfb).
describe("U3 review — the new chat decides on the account's newest list, from its decision through its making", () => {
  it("U3r P1-3 a newer list (the last file removed there) lands while the decision waits for the messages: the file goes to this screen's own conversation", async () => {
    const t = await scene();
    const slow = held<never>();
    t.messages.mockImplementationOnce(() => slow.promise);
    await t.pick();
    t.db.list = [];
    await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    await t.tick();
    expect(cacheOf(t)).toEqual([]);
    slow.resolve({ items: [] } as never);
    await t.tick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CB"]);
  });
  it("U3r P1-4 the last ✕ while the decision waits for the messages: that decision is cut — the next file decides afresh (a message there now: its own conversation)", async () => {
    const t = await scene();
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined);
    const slow = held<never>();
    t.messages.mockImplementationOnce(() => slow.promise);
    await t.pick(bigFile());
    await t.removeLast();
    t.db.used = true;
    await t.pick();
    slow.resolve({ items: [] } as never);
    await t.tick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CB"]);
  });
  it("U3r P1-5 decided (its own) while every screen is away, its conversation being made: a screen back joins it — one create", async () => {
    const t = await scene();
    const slow = held<never>(),
      made = held<never>();
    const create = vi.mocked(conversations.create).mockImplementation(() => made.promise);
    vi.spyOn(files, "startBig").mockImplementation(() => new Promise(() => {}));
    t.messages.mockImplementationOnce(() => slow.promise);
    await t.pick(bigFile());
    await t.route(false);
    t.db.used = true;
    slow.resolve({ items: [{}] } as never);
    await t.tick();
    expect(create).toHaveBeenCalledTimes(1);
    await t.route(true);
    await t.pick();
    made.resolve({ id: "CB" } as never);
    await t.tick();
    expect(create).toHaveBeenCalledTimes(1);
  });
  it("U3r P1-1 (S4) the conversation made here, its list read again with the name masked since: the chip and the cache show the masked name", async () => {
    const t = await scene();
    t.db.used = true;
    await t.pick();
    const uid = t.uploaded.mock.calls[0]![2];
    t.db.list = [
      {
        ...FA,
        id: "FB",
        uploadId: uid,
        conversationId: "CB",
        name: "masked.txt",
        kind: "txt",
        bytes: 1,
      },
    ];
    vi.spyOn(files, "startBig").mockImplementation(() => new Promise(() => {}));
    await t.pick(bigFile());
    expect(cacheOf(t, "CB")[0]?.name).toBe("masked.txt");
    expect(t.chips()[0]?.attrs.get("title")).toBe("masked.txt");
  });
  it("U3r P1-2 the conversation made here holds 20 by its list: the next text is refused — no POST", async () => {
    const t = await scene();
    t.db.used = true;
    await t.pick();
    const uid = t.uploaded.mock.calls[0]![2];
    t.db.list = twenty().map((f, i) => ({
      ...f,
      conversationId: "CB",
      ...(i ? {} : { id: "FB", uploadId: uid, kind: "txt", name: "b.txt", bytes: 1 }),
    })) as UploadedFile[];
    vi.spyOn(files, "startBig").mockImplementation(() => new Promise(() => {}));
    await t.pick(bigFile());
    expect(cacheOf(t, "CB")).toHaveLength(20);
    await t.pick();
    expect(t.uploaded).toHaveBeenCalledTimes(1);
  });
  it("U3r P1-2 back while the conversation its first file makes is answered (its slot joined): once made, this screen counts on that conversation's list — 20 there: refused, no POST", async () => {
    const t = await scene();
    t.db.used = true;
    const made = held<never>();
    const create = vi.mocked(conversations.create).mockImplementation(() => made.promise);
    await t.pick();
    expect(create).toHaveBeenCalledTimes(1);
    await t.route(false);
    await t.route(true);
    // 19 there once made (#376 U3 review 2: the first text waits for the conversation itself, then is counted on its
    // list — the 20th place is its own); the server's list has it then: the next one finds 20.
    const nineteen = twenty()
      .slice(0, 19)
      .map((f) => ({ ...f, conversationId: "CB" }));
    t.db.list = nineteen;
    made.resolve({ id: "CB" } as never);
    await t.tick();
    t.db.list = [...nineteen, (await t.uploaded.mock.results[0]!.value) as UploadedFile];
    await t.qc.invalidateQueries({ queryKey: ["files", "CB"] });
    await t.tick();
    await t.pick();
    expect([create.mock.calls.length, t.uploaded.mock.calls.map((c) => c[0])]).toEqual([1, ["CB"]]);
  });

  it("U3r P1-7 a text's file sent from another tab, the list saying so before its upload's answer: no chip for it — the list keeps it sent", async () => {
    const t = await scene();
    const slow = held<never>();
    t.uploaded.mockImplementationOnce(() => slow.promise);
    await t.pick();
    const u = t.uploaded.mock.calls[0]![2];
    const f = {
      ...FA,
      id: "FB",
      uploadId: u,
      kind: "txt",
      bytes: 1,
      name: "b.txt",
    } as UploadedFile;
    t.db.list = [FA, { ...f, messageId: "M" }];
    await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    await t.tick();
    slow.resolve(f as never);
    await t.tick();
    expect(cacheOf(t).find((r) => r.id === "FB")?.messageId).toBe("M");
    expect(t.chips().map((c) => c.attrs.get("title"))).toEqual(["a.m4a"]);
  });
  it("U3r P1-6 ✕ before its file id is known, its cancel done, then a list read from before answers with it: it is not in the list", async () => {
    const t = await scene();
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined);
    const slow = held<never>(),
      read = held<UploadedFile[]>();
    t.uploaded.mockImplementationOnce(() => slow.promise);
    await t.pick();
    const u = t.uploaded.mock.calls[0]![2];
    t.list.mockImplementationOnce(() => read.promise);
    const p = t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    await t.tick();
    await t.removeLast();
    expect(t.b.lists.isCancelled(u)).toBe(true);
    read.resolve([FA, { ...FA, id: "FB", uploadId: u, kind: "txt", bytes: 1, name: "b.txt" }]);
    await p;
    await t.tick();
    expect(cacheOf(t).map((f) => f.id)).toEqual(["FA"]);
  });
  it("U3r P2-1 back while the decision is read, then its last ✕ cuts it: the screen reads for itself — Enter sends", async () => {
    const first = held<UploadedFile[]>();
    const t = await scene({ first: first.promise });
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined);
    t.list.mockImplementationOnce(
      (_id, signal) =>
        new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("cut")))),
    );
    await t.pick(bigFile());
    await t.route(false);
    await t.route(true);
    await t.removeLast();
    first.resolve([FA]);
    await t.tick();
    await t.edit("hello");
    await t.enter();
    expect(sentTo(t.sent)).toEqual([["CA", ["FA"]]]);
  });

  it("U3r P1-1 (S4) a big file's finish answered with the old name after the list of the conversation made here masked it: the masked name stays", async () => {
    const t = await scene();
    t.db.used = true;
    t.db.list = [];
    const finish = held<UploadedFile>();
    const start = vi.spyOn(files, "startBig").mockImplementation(async () => ({
      boot: "1",
      pieceBytes: 8 * 1024 * 1024,
      pieces: 15,
      received: 0,
    }));
    vi.spyOn(files, "putPiece").mockImplementation(async (_c, _u, i) => ({
      received: i * 8 * 1024 * 1024,
    }));
    vi.spyOn(files, "finishBig")
      .mockImplementationOnce(() => finish.promise)
      .mockImplementation(() => new Promise(() => {}));
    await t.pick(bigFile());
    // Its 15 pieces are hashed off the main thread, however long that takes: waited for, not counted in ticks (#571).
    await vi.waitFor(() => expect(files.finishBig).toHaveBeenCalledTimes(1));
    const file = {
      ...FA,
      id: "FB",
      uploadId: start.mock.calls[0]![1].uploadId,
      conversationId: "CB",
      name: "before.m4a",
      bytes: 120 * 1024 * 1024,
    };
    t.db.list = [{ ...file, name: "masked.m4a" }];
    await t.pick(bigFile());
    expect(cacheOf(t, "CB")[0]?.name).toBe("masked.m4a");
    finish.resolve(file);
    await t.tick();
    expect(cacheOf(t, "CB")[0]?.name).toBe("masked.m4a");
    expect(t.chips()[0]?.attrs.get("title")).toBe("masked.m4a");
  });
});
describe("U3 review 2 — one decision, one target, one name (decision A)", () => {
  it("U3r2 P1-3 a text alone picked, every screen away before its decision (its own), back while its conversation is made: one create", async () => {
    const t = await scene();
    const slow = held<never>(),
      made = held<never>();
    const create = vi.mocked(conversations.create).mockImplementation(() => made.promise);
    t.messages.mockImplementationOnce(() => slow.promise);
    await t.pick();
    await t.route(false);
    t.db.used = true;
    slow.resolve({ items: [{}] } as never);
    await t.tick();
    expect(create).toHaveBeenCalledTimes(1);
    await t.route(true);
    await t.pick();
    made.resolve({ id: "CB" } as never);
    await t.tick();
    expect(create).toHaveBeenCalledTimes(1);
  });
  it("U3r2 P2-3 the first send's check turns the screen to its own conversation: the next text is counted there, not on the old one's 20", async () => {
    const t = await scene();
    await t.pick();
    const fb = (await t.uploaded.mock.results[0]!.value) as UploadedFile;
    t.db.list = [
      FA,
      fb,
      ...twenty()
        .slice(2)
        .map((x) => ({ ...x, messageId: "M" })),
    ];
    t.db.used = true;
    await t.edit("hello");
    await t.enter();
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.chips()).toHaveLength(0);
    t.db.list = [];
    await t.pick();
    expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CA", "CB"]);
  });
  it("U3r2 P2-2 19 there and a text of this new chat under way, away and back: the next text is refused — no second POST", async () => {
    const t = await scene();
    t.db.list = twenty().slice(0, 19);
    t.uploaded.mockImplementation(() => new Promise(() => {}));
    await t.pick();
    expect(t.uploaded).toHaveBeenCalledTimes(1);
    await t.route(false);
    await t.route(true);
    expect(t.chips()).toHaveLength(19);
    await t.pick();
    expect(t.uploaded).toHaveBeenCalledTimes(1);
  });
  it("U3r2 P1-1 (S4) a name masked again, then its file gone from the list: the chip never shows the old name", async () => {
    const { KnownSecrets } = await import("../../server/src/secrets/known.js");
    const { scrubName } = await import("../../server/src/files/store.js");
    const { syntheticSecret } = await import("../../server/test/helpers/stored-name.js");
    const s = syntheticSecret();
    const registry = new KnownSecrets();
    const raw = s + ".m4a";
    const row = { ...FA, name: scrubName(raw, { registry }) };
    const t = await scene({ chat: "CA", first: Promise.resolve([row]) });
    const shown = () => t.chips().some((x) => x.attrs.get("title")?.includes(s));
    expect(shown()).toBe(true);
    registry.add(s);
    t.db.list = [{ ...row, name: scrubName(raw, { registry }) }];
    await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    await t.tick();
    expect(shown()).toBe(false);
    t.db.list = [];
    await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    await t.tick();
    expect(shown()).toBe(false);
  });
  it("U3r2 P1-4 a big file decided (its own) while every screen is away, back while its conversation is made: the old one is not read again, none of its chips", async () => {
    const t = await scene();
    const slow = held<never>(),
      made = held<never>();
    vi.mocked(conversations.create).mockImplementation(() => made.promise);
    vi.spyOn(files, "startBig").mockImplementation(() => new Promise(() => {}));
    t.messages.mockImplementationOnce(() => slow.promise);
    await t.pick(bigFile());
    await t.route(false);
    t.db.used = true;
    slow.resolve({ items: [{}] } as never);
    await t.tick();
    const n = t.messages.mock.calls.length;
    t.messages.mockImplementationOnce(() => new Promise(() => {}));
    await t.route(true);
    const count = t.messages.mock.calls.length - n;
    const titles = t.chips().map((c) => c.attrs.get("title"));
    made.resolve({ id: "CB" } as never);
    await t.tick();
    expect([titles.includes("a.m4a"), count]).toEqual([false, 0]);
  });
  it("U3r2 P1-2 (S4) a send refused for its files after the name was masked again: the missing file is never named by the old name", async () => {
    const { KnownSecrets } = await import("../../server/src/secrets/known.js");
    const { scrubName } = await import("../../server/src/files/store.js");
    const { syntheticSecret } = await import("../../server/test/helpers/stored-name.js");
    const s = syntheticSecret();
    const registry = new KnownSecrets();
    const raw = s + ".m4a";
    const row = { ...FA, name: scrubName(raw, { registry }) };
    const t = await scene({ chat: "CA", first: Promise.resolve([row]) });
    expect(t.chips().length).toBe(1);
    const send = held<never>();
    t.sent.mockImplementation(() => send.promise);
    await t.edit("hello");
    await t.enter();
    expect(t.sent).toHaveBeenCalledTimes(1);
    registry.add(s);
    t.db.list = [{ ...row, messageId: "M", name: scrubName(raw, { registry }) }];
    send.reject(new ApiError(400, "invalid_attachment"));
    await t.tick();
    const nodes = (n: Node): Node[] => [n, ...n.kids.flatMap(nodes)];
    const alerts = nodes(page!.box as unknown as Node).filter((x) => x.attrs.get("role") === "alert");
    expect(alerts.some((x) => x.textContent.includes("빠진 파일"))).toBe(true);
    expect(alerts.some((x) => x.textContent.includes(s))).toBe(false);
  });
  it("U3r2 P2-4 turned to its own conversation, a read of the old one from before lands late: none of its files comes back, none is sent", async () => {
    const t = await scene();
    await t.pick();
    const fb = (await t.uploaded.mock.results[0]!.value) as UploadedFile;
    t.db.list = [FA, fb];
    const gate = held<never>();
    t.messages.mockImplementationOnce(() => gate.promise);
    await t.edit("hello");
    await t.enter();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    vi.spyOn(files, "startBig").mockImplementation(() => new Promise(() => {}));
    await t.pick(bigFile());
    expect(t.b.list()[0]?.conversationId).toBe("CA");
    gate.resolve({ items: [{}] } as never);
    await t.tick();
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.chips()).toHaveLength(0);
    read.resolve([FA, fb, { ...FA, id: "f-other", uploadId: "u-other", name: "other.m4a" }]);
    await t.tick();
    t.db.list = [];
    await t.enter();
    expect(sentTo(t.sent)).toEqual([["CB", []]]);
  });
});

// #376 U3 review 3. Only synthetic values are checked, always by boolean.
async function reviewName(ext = ".m4a") {
  const { KnownSecrets } = await import("../../server/src/secrets/known.js");
  const { scrubName } = await import("../../server/src/files/store.js");
  const { syntheticSecret } = await import("../../server/test/helpers/stored-name.js");
  const registry = new KnownSecrets();
  const s = syntheticSecret();
  const raw = s + ext;
  const before = scrubName(raw, { registry });
  expect(before.includes(s)).toBe(true);
  return {
    s,
    before,
    mask: () => {
      registry.add(s);
      const name = scrubName(raw, { registry });
      expect(name.includes(s)).toBe(false);
      return name;
    },
  };
}
function reviewNodes(n: Node): Node[] {
  return [n, ...n.kids.flatMap(reviewNodes)];
}
const reviewShown = (test: string, secret: string) =>
  reviewNodes(page!.box as unknown as Node)
    .filter((n) => n.attrs.get("data-testid") === test || n.attrs.get("role") === test)
    .some((n) =>
      reviewNodes(n).some((k) =>
        [k.textContent, (k as unknown as { nodeValue?: string }).nodeValue].some((x) => x?.includes(secret)),
      ),
    );
it("review3 pending follows masked list", async () => {
  const n = await reviewName();
  const row = { ...FA, name: n.before };
  const t = await scene({ chat: "CA", first: Promise.resolve([row]) });
  await t.edit("hello");
  await t.enter();
  expect(t.sent).toHaveBeenCalledTimes(1);
  expect(reviewShown("pending-file", n.s)).toBe(true);
  t.db.list = [{ ...row, name: n.mask() }];
  await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
  await t.tick();
  expect(t.b.lists.nameOf("FA")?.includes(n.s)).toBe(false);
  expect(reviewShown("pending-file", n.s)).toBe(false);
});
it("review3 missing alert follows masked list", async () => {
  const n = await reviewName();
  const row = { ...FA, name: n.before };
  const t = await scene({ chat: "CA", first: Promise.resolve([row]) });
  const send = held<never>();
  t.sent.mockImplementation(() => send.promise);
  await t.edit("hello");
  await t.enter();
  t.db.list = [{ ...row, messageId: "M" }];
  send.reject(new ApiError(400, "invalid_attachment"));
  await t.tick();
  expect(reviewShown("alert", n.s)).toBe(true);
  t.db.list = [{ ...row, messageId: "M", name: n.mask() }];
  await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
  await t.tick();
  expect(t.b.lists.nameOf("FA")?.includes(n.s)).toBe(false);
  expect(reviewShown("alert", n.s)).toBe(false);
});
it("review3 masked then missing then old upload reply", async () => {
  const n = await reviewName(".txt");
  const t = await scene({ chat: "CA" });
  const up = held<UploadedFile>();
  t.uploaded.mockImplementation(() => up.promise);
  await t.pick();
  const f = {
    ...FA,
    id: "FB",
    kind: "txt" as const,
    bytes: 1,
    uploadId: t.uploaded.mock.calls[0]![2],
    name: n.before,
  };
  t.db.list = [FA, { ...f, name: n.mask() }];
  await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
  await t.tick();
  t.db.list = [FA];
  await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
  await t.tick();
  const next = held<UploadedFile[]>();
  t.list.mockImplementationOnce(() => next.promise);
  up.resolve(f);
  await t.tick();
  // The answer's name (its request started before the lists that named it masked) proves nothing by time (#376 U3
  // review 6): by its kind until the list read again (held here) settles it.
  expect(t.b.lists.nameOf("FB")).toBeUndefined();
  expect([
    t.chips().some((c) => c.attrs.get("title")?.includes(n.s)),
    t.b.lists.latest("CA")?.some((x) => x.name.includes(n.s)),
  ]).toEqual([false, false]);
});
it("review3 back with twenty on first read", async () => {
  const t = await scene();
  t.db.used = true;
  const made = held<never>();
  const create = vi.mocked(conversations.create).mockImplementation(() => made.promise);
  await t.pick();
  await t.route(false);
  await t.route(true);
  t.db.list = twenty().map((f) => ({ ...f, conversationId: "CB" }));
  made.resolve({ id: "CB" } as never);
  await t.tick();
  await t.pick();
  expect([create.mock.calls.length, t.uploaded.mock.calls.length]).toEqual([1, 0]);
});
// Hold one of the list reads. The first is for the decision, then the text and the big upload each read.
for (const delay of [0, 1, 2])
  it("review3 mixed TXT first new chat delayed read " + delay, async () => {
    const t = await scene();
    t.db.list = twenty().slice(0, 19);
    const start = vi.spyOn(files, "startBig").mockImplementation(() => new Promise(() => {}));
    t.uploaded.mockImplementation(() => new Promise(() => {}));
    const hold = held<UploadedFile[]>();
    let calls = 0;
    t.list.mockImplementation(async () => (++calls === delay + 1 ? hold.promise : t.db.list));
    t.props("INPUT").onChange!({ target: { files: [new File(["x"], "b.txt"), bigFile()] } });
    await t.tick();
    hold.resolve(t.db.list);
    await t.tick();
    expect([t.uploaded.mock.calls.length, start.mock.calls.length]).toEqual([1, 0]);
  });
it("review3 newest name lands after the empty list", async () => {
  const n = await reviewName();
  const row = { ...FA, name: n.before };
  const t = await scene({ chat: "CA", first: Promise.resolve([row]) });
  const slow = held<UploadedFile[]>();
  const masked = { ...row, name: n.mask() };
  const read = t.b.lists.read("CA", undefined, () => slow.promise);
  t.db.list = [];
  await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
  await t.tick();
  slow.resolve([masked]);
  await read;
  await t.tick();
  expect(t.b.lists.nameOf("FA")?.includes(n.s)).toBe(false);
  expect(t.chips().some((c) => c.attrs.get("title")?.includes(n.s))).toBe(false);
});
it("review3 new chat fresh check masks before send", async () => {
  const n = await reviewName();
  const row = { ...FA, name: n.before };
  const t = await scene({ first: Promise.resolve([row]) });
  expect(t.chips().some((c) => c.attrs.get("title")?.includes(n.s))).toBe(true);
  await t.edit("hello");
  t.db.list = [{ ...row, name: n.mask() }];
  const block = held<never>();
  vi.spyOn(ChipChoice.prototype, "settled").mockImplementation(() => block.promise);
  await t.enter();
  expect(t.b.lists.nameOf("FA")?.includes(n.s)).toBe(false);
  expect(
    reviewNodes(page!.box as unknown as Node).some((n) => n.attrs.get("data-testid") === "pending-file"),
  ).toBe(true);
  expect(reviewShown("pending-file", n.s)).toBe(false);
});

// #376 U3 review 4. A user's file chip after the answer, before and after the message list catches up.
// Keep the real FileRef. The response and list are snapshots made before the name was masked.
for (const phase of ["confirmed", "listed"])
  it("review4 user file after send: " + phase, async () => {
    const n = await reviewName();
    const row = { ...FA, name: n.before };
    const t = await scene({ chat: "CA", first: Promise.resolve([row]) });
    const msg = {
      id: "M",
      conversationId: "CA",
      role: "user",
      seq: 1,
      revision: 0,
      replaces: null,
      createdAt: 1,
      runtime: null,
      model: null,
      effort: null,
      status: "complete",
      parts: [
        { type: "text", text: "hello" },
        { type: "file_ref", fileId: "FA", name: row.name },
      ],
    };
    const answer = held<never>();
    t.sent.mockImplementation(() => answer.promise);
    await t.edit("hello");
    await t.enter();
    expect(t.sent).toHaveBeenCalledTimes(1);
    const read = held<never>();
    t.messages.mockImplementation(() => read.promise);
    const current = held<UploadedFile[]>();
    t.list.mockImplementation(() => current.promise);
    answer.resolve({
      message: msg,
      revision: 0,
      assistant: { ...msg, id: "MA", role: "assistant", seq: 2, parts: [], status: "pending" },
      run: {
        id: "R",
        endedAt: null,
        conversationId: "CA",
        assistantMessageId: "MA",
        status: "running",
        errorCode: null,
        runtime: "claude-code",
        model: "fake",
        effort: null,
        connectionId: null,
        createdAt: 1,
      },
    } as never);
    await t.tick();
    if (phase === "listed") {
      read.resolve({ items: [msg], nextBefore: null } as never);
      await t.tick();
    }
    expect(t.outbox.snapshot().some((e) => e.confirmed?.id === "M")).toBe(phase === "confirmed");
    expect(reviewShown("file-ref", n.s)).toBe(true);
    const masked = n.mask();
    current.resolve([{ ...row, messageId: "M", name: masked }]);
    await t.tick();
    expect(t.b.lists.nameOf("FA") === masked).toBe(true);
    const label = reviewNodes(page!.box as unknown as Node).some((node) =>
      node.attrs.get("aria-label")?.includes(n.s),
    );
    expect([reviewShown("file-ref", n.s), label]).toEqual([false, false]);
  });

it("review4 masked finish retry after a list from before registration", { timeout: 10000 }, async () => {
  const n = await reviewName();
  const t = await scene({ chat: "CA" });
  const start = vi.spyOn(files, "startBig").mockResolvedValue({
    boot: "1",
    pieceBytes: 8 * 1024 * 1024,
    pieces: 15,
    received: 0,
  });
  vi.spyOn(files, "putPiece").mockImplementation(async (_c, _u, i) => ({
    received: i * 8 * 1024 * 1024,
  }));
  const first = held<UploadedFile>();
  const retry = held<UploadedFile>();
  const finish = vi
    .spyOn(files, "finishBig")
    .mockImplementationOnce(() => first.promise)
    .mockImplementation(() => retry.promise);
  await t.pick(bigFile(n.before));
  // As in S4: called once its pieces are hashed (#571).
  await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1));
  const row = {
    ...FA,
    id: "FB",
    name: n.before,
    bytes: 120 * 1024 * 1024,
    uploadId: start.mock.calls[0]![1].uploadId,
  };
  t.db.list = [FA, row];
  await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
  await t.tick();
  expect(t.b.lists.nameOf("FB") === n.before).toBe(true);
  first.reject(new TypeError("failed to fetch"));
  const masked = { ...row, name: n.mask() };
  const next = held<UploadedFile[]>();
  t.list.mockImplementation(() => next.promise);
  await vi.waitFor(() => expect(finish.mock.calls.length).toBe(2), { timeout: 7000 });
  retry.resolve(masked);
  await t.tick();
  expect(t.chips().filter((c) => c.attrs.get("data-status") === "done")).toHaveLength(2);
  const visible = () => [
    reviewShown("attachment", n.s),
    t.chips().some((c) => c.attrs.get("title")?.includes(n.s)),
    cacheOf(t, "CA").some((f) => f.name.includes(n.s)),
  ];
  const afterFinish = visible();
  next.resolve([FA, masked]);
  await t.tick();
  expect(visible()).toEqual([false, false, false]);
  expect(afterFinish).toEqual([false, false, false]);
});

// #376 U3 review 5. Adjacent registered values are one range for the server.
// Only synthetic values, and only boolean assertions about their presence.
for (const order of ["joining", "pending list", "reordered reads"]) {
  it("review5 chip, title and query cache after " + order, async () => {
    const { KnownSecrets } = await import("../../server/src/secrets/known.js");
    const { scrubName } = await import("../../server/src/files/store.js");
    const { syntheticSecret } = await import("../../server/test/helpers/stored-name.js");
    const registry = new KnownSecrets();
    const left = syntheticSecret(),
      s = syntheticSecret(),
      right = order === "joining" ? syntheticSecret() : "";
    const raw = left + s + right + ".m4a";
    const row = () => ({ ...FA, name: scrubName(raw, { registry }) });
    registry.add(left);
    if (right) registry.add(right);
    const before = row();
    expect(before.name.includes(s)).toBe(true);
    const t = await scene({
      chat: "CA",
      first: Promise.resolve([order === "joining" ? before : { ...FA, name: raw }]),
    });
    const shown = () => [
      reviewShown("attachment", s),
      t.chips().some((c) => c.attrs.get("title")?.includes(s)),
      cacheOf(t).some((f) => f.name.includes(s)),
    ];
    expect(shown()).toEqual([true, true, true]);
    const heldList = held<UploadedFile[]>();
    const earlier = order === "joining" ? undefined : t.b.lists.read("CA", undefined, () => heldList.promise);
    if (order === "reordered reads") await t.b.lists.read("CA", undefined, async () => [before]);
    registry.add(s);
    const after = row();
    expect(after.name.includes(s)).toBe(false);
    if (order === "joining") {
      t.db.list = [after];
      await t.qc.invalidateQueries({ queryKey: ["files", "CA"] });
    } else {
      if (order === "pending list") {
        t.b.lists.saved([after]);
        await t.tick();
        expect(shown()).toEqual([false, false, false]);
      }
      heldList.resolve([order === "pending list" ? before : after]);
      await earlier;
    }
    await t.tick();
    expect(t.chips()).toHaveLength(1);
    expect(shown()).toEqual([false, false, false]);
  });
}

// #376 U3 review 6. The chain in #297 ㉯, with the server's range merging.
// The same stored row is read twice before the background rewrite reaches it.
async function review6Names(suffix = "") {
  const { KnownSecrets, KNOWN_PLACEHOLDER: r } = await import("../../server/src/secrets/known.js");
  const { scrubName } = await import("../../server/src/files/store.js");
  const { syntheticSecret } = await import("../../server/test/helpers/stored-name.js");
  const registry = new KnownSecrets();
  const a = syntheticSecret();
  const raw = "Kc" + a + "Rd" + suffix + ".m4a";
  const row = () => ({ ...FA, name: scrubName(raw, { registry }) });
  const initial = row();
  registry.add(a);
  registry.add("Kc" + r + "Rd");
  const first = row();
  registry.add(a + "Rd" + suffix);
  const second = row();
  expect([first.name === r + suffix + ".m4a", second.name === "Kc" + r + ".m4a"]).toEqual([true, true]);
  return { initial, first, second };
}
it("review6 a chain followed by a merged range does not make the first label newer", async () => {
  // `masksFurther` is gone (decision A): two names whose time proves nothing — overlapping, or one of a time not
  // known — in either order, never the first by what it says; the list is read again.
  const { hearName, shownName } = await import("../src/chat/big-upload.js");
  const { first, second } = await review6Names();
  for (const [a, b] of [
    [first.name, second.name],
    [second.name, first.name],
  ])
    for (const from of [2, 0]) {
      const got = hearName(hearName(undefined, { name: a!, from: 1, to: 4 }).state, {
        name: b!,
        from,
        to: 3,
      });
      expect([shownName(got.state) === first.name, got.recheck]).toEqual([false, true]);
    }
});
for (const reverse of [false, true])
  it("review6 overlapping lists must not pick the earlier label, reverse=" + reverse, async () => {
    const { initial, first, second } = await review6Names();
    const t = await scene({ chat: "CA", first: Promise.resolve([initial]) });
    const lists = t.b.lists;
    const read = (file: UploadedFile) => {
      const gate = held<UploadedFile[]>();
      const p = lists.read("CA", undefined, () => gate.promise);
      return async () => {
        gate.resolve([file]);
        await p;
        await t.tick();
      };
    };
    const old = read(first),
      current = read(second);
    await (reverse ? current : old)();
    await (reverse ? old : current)();
    expect(t.chips()).toHaveLength(1);
    const shown = (name: string) => [
      lists.nameOf("FA") === name,
      t.chips().some((c) => c.attrs.get("title") === name),
      cacheOf(t).some((f) => f.name === name),
    ];
    expect.soft(shown(first.name)).toEqual([false, false, false]);
    await lists.read("CA", undefined, async () => [second]);
    await t.tick();
    expect(shown(second.name)).toEqual([true, true, true]);
  });
it("review6 a delayed message must not replace a later list with the earlier label", async () => {
  const { first, second } = await review6Names();
  const t = await scene({ chat: "CA", first: Promise.resolve([second]) });
  const l = t.b.lists;
  expect.soft(l.nameWith("FA", first.name) === first.name).toBe(false);
  l.heardIn("FA", first.name);
  expect(l.nameOf("FA") === first.name).toBe(false);
});
it("review6 an old duplicate after the list that resolved a conflict", async () => {
  const { initial, first, second } = await review6Names("-1");
  const t = await scene({ chat: "CA", first: Promise.resolve([initial]) });
  const l = t.b.lists;
  const old = held<UploadedFile[]>(),
    current = held<UploadedFile[]>();
  const p = l.read("CA", undefined, () => old.promise);
  const q = l.read("CA", undefined, () => current.promise);
  await l.read("CA", undefined, async () => [first]);
  // Decision A: the conflict asks for the list again (held here, to see the kind meanwhile).
  const again = held<UploadedFile[]>();
  t.list.mockImplementationOnce(() => again.promise);
  current.resolve([second]);
  await q;
  await t.tick();
  expect(l.nameOf("FA")).toBeUndefined();
  again.resolve([second]);
  await t.tick();
  t.db.list = [second];
  await l.read("CA", undefined, async () => [second]);
  await t.tick();
  const check = () => [
    reviewShown("attachment", "Kc"),
    t.chips().some((c) => c.attrs.get("title") === second.name),
    cacheOf(t).some((f) => f.name === second.name),
  ];
  expect(check()).toEqual([true, true, true]);
  old.resolve([first]);
  await p;
  await t.tick();
  expect(check()).toEqual([true, true, true]);
});

for (const gap of [1, 2, 3]) {
  it("review7 a first-seen candidate arrives as the recheck finishes, gap=" + gap, async () => {
    const { initial, first, second } = await review6Names("-1");
    const t = await scene({ chat: "CA", first: Promise.resolve([initial]) });
    const l = t.b.lists;
    const old = held<UploadedFile[]>(),
      current = held<UploadedFile[]>(),
      query = held<UploadedFile[]>();
    const p = l.read("CA", undefined, () => old.promise);
    const q = l.read("CA", undefined, () => current.promise);
    await l.read("CA", undefined, async () => [initial]);
    const n = t.list.mock.calls.length;
    t.db.list = [second];
    t.list.mockImplementationOnce(() => query.promise);
    current.resolve([second]);
    await q;
    await t.tick();
    expect([t.list.mock.calls.length - n, l.nameOf("FA")]).toEqual([1, undefined]);
    query.resolve([second]);
    for (let i = 0; i < gap; i++) await Promise.resolve();
    old.resolve([first]);
    await p;
    await t.tick();
    expect([
      t.list.mock.calls.length - n,
      l.nameOf("FA") === second.name,
      t.chips().some((ch) => ch.attrs.get("title") === second.name),
      cacheOf(t).some((f) => f.name === second.name),
      reviewShown("attachment", "M4A 파일"),
    ]).toEqual([2, true, true, true, false]);
  });
}

it("review7 a recheck in flight cannot repopulate a closed account", async () => {
  const { first, second } = await review6Names();
  const t = await scene({ chat: "CA", first: Promise.resolve([first]) });
  const l = t.b.lists;
  const gate = held<UploadedFile[]>();
  const count = t.list.mock.calls.length;
  t.list.mockImplementationOnce(() => gate.promise);
  l.heardIn("FA", second.name, "CA");
  await t.tick();
  expect(t.list.mock.calls.length - count).toBe(1);
  await t.route(false);
  t.b.close();
  t.qc.clear();
  gate.resolve([second]);
  await t.tick();
  expect([!!l.latest("CA"), !!l.nameOf("FA"), cacheOf(t).length]).toEqual([false, false, 0]);
});

it("review7 two conflicts in one list before the recheck starts require only one read", async () => {
  const { first, second } = await review6Names();
  const pair = (row: UploadedFile) => [row, { ...row, id: "FB", uploadId: "UB" }];
  const t = await scene({ chat: "CA", first: Promise.resolve(pair(first)) });
  const l = t.b.lists;
  const gate = held<UploadedFile[]>();
  const p = l.read("CA", undefined, () => gate.promise);
  await l.read("CA", undefined, async () => pair(first));
  const count = t.list.mock.calls.length;
  t.db.list = pair(second);
  gate.resolve(pair(second));
  await p;
  await t.tick();
  expect([
    t.list.mock.calls.length - count,
    l.nameOf("FA") === second.name,
    l.nameOf("FB") === second.name,
  ]).toEqual([1, true, true]);
});

describe("#480: going on with a new chat's conversation, set to the chip before every send", () => {
  const A = { runtime: "claude-code", model: "a", effort: "low", useShared: false };
  const chip = async (t: Awaited<ReturnType<typeof scene>>, start: unknown) => {
    t.qc.setQueryData(["settings", "defaults"], { start });
    await t.tick();
  };

  it("nothing to start on comes while the first send is checked: nothing is sent, its text stays", async () => {
    const t = await scene();
    const put = vi.spyOn(conversations, "changeSettings");
    await chip(t, A);
    await t.edit("hello");
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.enter();
    await chip(t, null);
    read.resolve([FA]);
    await t.tick();
    expect([t.sent.mock.calls.length, put.mock.calls.length]).toEqual([0, 0]);
    expect(t.props("TEXTAREA").value).toBe("hello");
    expect(t.chips()).toHaveLength(1);
  });

  it("set to the chip, then sent; refused: not sent, and set again by the next send", async () => {
    const t = await scene();
    const order: string[] = [];
    const put = vi.spyOn(conversations, "changeSettings").mockImplementation(async (id, change) => {
      order.push(`put ${id} ${change.model}`);
      if (order.length === 1) throw new ApiError(403, "connection_limited");
      return { id, settings: change } as never;
    });
    t.sent.mockImplementation(async (id: string) => (order.push(`send ${id}`), new Promise(() => {})));
    await chip(t, A);
    await t.edit("hello");
    await t.enter();
    expect(t.sent).not.toHaveBeenCalled();
    expect([t.props("TEXTAREA").value, t.chips().length]).toEqual(["hello", 1]);
    await t.enter();
    expect(order).toEqual(["put CA a", "put CA a", "send CA"]);
    expect(put.mock.calls[0]![1]).toEqual(A);
  });

  // One send, step by step: what it goes with is fixed at its Enter, and nothing goes once the screen has nothing to
  // start on. Every answer is held and let go in the order the test says.
  const B = { runtime: "codex", model: "b", effort: "low", useShared: false };
  type Scene = Awaited<ReturnType<typeof scene>>;
  const press = {
    Enter: (t: Scene) => t.enter(),
    "깊이 조사": (t: Scene) => t.ask(),
  };
  const HOW = ["Enter", "깊이 조사"] as const;
  /** The chip on A, a text typed; `went`: what reached the server, in order. */
  const typed = async () => {
    const preview = vi.spyOn(settings, "preview").mockResolvedValue(B as never);
    const t = await scene();
    const went: string[] = [];
    vi.spyOn(conversations, "changeSettings").mockImplementation(async (id, change) => {
      went.push(`put ${id} ${change.model}`);
      return { id, settings: change } as never;
    });
    t.sent.mockImplementation(async (id: string) => (went.push(`send ${id}`), new Promise(() => {})));
    vi.spyOn(research, "start").mockImplementation(
      async (id: string) => (went.push(`ask ${id}`), new Promise(() => {})),
    );
    await chip(t, A);
    await t.edit("hello");
    return { t, went, preview };
  };
  const pickB = () =>
    (chipShown.props as { onChange: (c: object) => Promise<void> }).onChange({ runtime: "codex" });

  it.each(HOW)("%s, nothing to start on comes while its settings are set: nothing is sent", async (how) => {
    const { t, went } = await typed();
    const set = held<never>();
    vi.mocked(conversations.changeSettings).mockImplementationOnce(() => set.promise);
    await press[how](t);
    await chip(t, null);
    set.resolve({ id: "CA", settings: A } as never);
    await t.tick();
    expect(went).toEqual([]);
    expect([t.props("TEXTAREA").value, t.chips().length]).toEqual(["hello", 1]);
  });

  it.each(HOW)(
    "%s, another runtime picked while its target is checked: the one at the press",
    async (how) => {
      const { t, went } = await typed();
      const read = held<UploadedFile[]>();
      t.list.mockImplementationOnce(() => read.promise);
      await press[how](t);
      await pickB();
      await t.tick();
      expect((chipShown.props as { settings: unknown }).settings).toEqual(B);
      read.resolve([FA]);
      await t.tick();
      expect(went).toEqual(["put CA a", how === "Enter" ? "send CA" : "ask CA"]);
    },
  );

  it("the default another while its target is checked: the one at the Enter", async () => {
    const { t, went } = await typed();
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.enter();
    await chip(t, B);
    read.resolve([FA]);
    await t.tick();
    expect(went).toEqual(["put CA a", "send CA"]);
  });

  it.each(HOW)("%s, its conversation set to another than asked: nothing is sent", async (how) => {
    const { t, went } = await typed();
    vi.mocked(conversations.changeSettings).mockResolvedValueOnce({ id: "CA", settings: B } as never);
    await press[how](t);
    expect(went).toEqual([]);
    expect([t.props("TEXTAREA").value, t.chips().length]).toEqual(["hello", 1]);
  });

  // Nothing on the chip at the Enter: never set to a default read since; its own settings are looked at.
  it.each([
    ["set to A, nothing read since", A, undefined, ["send CA"]],
    ["set to A, the default A read since", A, A, ["send CA"]],
    ["set to A, the default B read since", A, B, []],
    ["set to none, the default B read since", null, B, []],
    ["set to none, nothing read since", null, undefined, []],
  ] as const)("nothing on the chip at the Enter, its conversation %s", async (_n, now, since, all) => {
    const { t, went } = await typed();
    t.qc.setQueryData(["settings", "defaults"], {});
    await t.tick();
    vi.mocked(conversations.get).mockResolvedValue({ id: "CA", settings: now } as never);
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.enter();
    if (since) await chip(t, since);
    read.resolve([FA]);
    await t.tick();
    expect([went, t.props("TEXTAREA").value]).toEqual([all, all.length ? "" : "hello"]);
  });

  it("a pick refused, another refused while the first send is checked: each is told by a send of its own", async () => {
    const { t, went, preview } = await typed();
    const said = () => t.text();
    const [first, second] = ["허용되지 않은 런타임이에요", "허용되지 않은 모델이에요"];
    preview.mockRejectedValueOnce(new ApiError(403, "runtime_not_allowed"));
    await pickB().catch(() => {});
    const read = held<UploadedFile[]>();
    t.list.mockImplementationOnce(() => read.promise);
    await t.enter();
    preview.mockRejectedValueOnce(new ApiError(403, "model_not_allowed"));
    await pickB().catch(() => {});
    await chip(t, null);
    read.resolve([FA]);
    await t.tick();
    expect([said().includes(first), said().includes(second)]).toEqual([true, false]);
    await t.enter();
    expect([said().includes(first), said().includes(second)]).toEqual([false, true]);
    // Both told: blocked from here.
    expect((chipShown.props as { none?: string }).none).toBe("런타임 고르기");
    expect([went, t.props("TEXTAREA").value]).toEqual([[], "hello"]);
  });

  it.each([
    ["approved", ["put CA b", "send CA"], "", false],
    ["refused", [], "hello", true],
  ] as const)(
    "a pick being computed at the Enter, then %s while its target is checked: waited for",
    async (_how, all, left, no) => {
      const { t, went, preview } = await typed();
      const answer = held<never>();
      preview.mockReturnValueOnce(answer.promise);
      const read = held<UploadedFile[]>();
      t.list.mockImplementationOnce(() => read.promise);
      const picking = pickB().catch(() => {});
      await t.enter();
      if (no) answer.reject(new ApiError(403, "runtime_not_allowed"));
      else answer.resolve(B as never);
      await picking;
      read.resolve([FA]);
      await t.tick();
      expect([went, t.props("TEXTAREA").value]).toEqual([all, left]);
    },
  );
});

describe("#687: the first 🔬 question goes the way of a first send", () => {
  /** Asked (with its file), the answer on its way: `answer` lets it come. `put`: how its text got there, no file. */
  const asked = async (put?: (t: Awaited<ReturnType<typeof scene>>) => Promise<void>) => {
    const t = await scene({ routes: true, own: !!put });
    const answer = held<void>();
    const start = vi.spyOn(research, "start").mockImplementation(async () => {
      await answer.promise;
      t.db.list = t.db.list.map((f) => (f.id === "FA" ? { ...f, messageId: "MQ" } : f));
      return { job: {}, message: { id: "MQ" }, assistant: {} } as never;
    });
    await (put ? put(t) : t.edit("조사해 줘"));
    await t.ask();
    expect(start.mock.calls).toEqual([put ? ["CB", "조사해 줘", []] : ["CA", "조사해 줘", ["FA"]]]);
    return {
      t,
      start,
      answer: async () => {
        answer.resolve();
        await t.tick();
      },
    };
  };

  it.each([
    ["another conversation opened", ["/c/CX"], "/c/CX"],
    ["another conversation opened, then a new chat again", ["/c/CX", "/"], "/"],
  ] as const)(
    "C1 %s before its answer: stays there, asked once, the list read again",
    async (_how, path, at) => {
      const { t, start, answer } = await asked();
      const listed = vi.fn(async () => []);
      const stop = new QueryObserver(t.qc, { queryKey: ["convs"], queryFn: listed }).subscribe(() => {});
      for (const p of path) await t.to(p);
      if (at === "/") await t.edit("다른 질문");
      const before = listed.mock.calls.length;
      await answer();
      stop();
      expect([t.at(), start.mock.calls.length, listed.mock.calls.length - before]).toEqual([at, 1, 1]);
      if (at === "/") expect(t.props("TEXTAREA").value).toBe("다른 질문");
    },
  );

  it("C1 a link clicked, its screen not drawn yet as the answer comes: the link wins", async () => {
    const { t, answer } = await asked();
    Object.assign(page!.win, { location: { pathname: "/c/CX" } });
    await answer();
    expect(t.at()).toBe("/c/CX");
  });

  it("C2 still there: it moves to the conversation, with nothing of the question in the composer", async () => {
    const { t, answer } = await asked();
    await answer();
    expect([t.at(), t.props("TEXTAREA").value, t.chips().length]).toEqual(["/c/CA", "", 0]);
  });

  it("C2 a text written and a file put in meanwhile: they are in the composer it moves to, the question's are not", async () => {
    const { t, answer } = await asked();
    await t.edit("그다음 질문");
    await t.pick();
    await answer();
    expect([t.at(), t.props("TEXTAREA").value]).toEqual(["/c/CA", "그다음 질문"]);
    expect(t.chips().map((c) => c.attrs.get("title"))).toEqual(["b.txt"]);
  });

  it.each([
    ["the same words written again", ["", "조사해 줘"], "조사해 줘"],
    ["written again with a line break after", ["", "조사해 줘\n"], "조사해 줘\n"],
    ["spaces put before it", ["  조사해 줘"], "  조사해 줘"],
    ["emptied", ["다른 글", ""], ""],
    ["a file alone put in", [], ""],
  ] as const)(
    "C2 %s meanwhile: what was written since is there, to the letter",
    async (_how, texts, left) => {
      const { t, answer } = await asked();
      for (const text of texts) await t.edit(text);
      if (!texts.length) await t.pick();
      await answer();
      expect([t.at(), t.props("TEXTAREA").value]).toEqual(["/c/CA", left]);
      expect(t.chips()).toHaveLength(texts.length ? 0 : 1);
    },
  );

  it("C2 asked with a message put back from the tray: it is done with, not put back again there", async () => {
    const { t, answer } = await asked(async (t) => {
      const text = "조사해 줘";
      t.outbox.add({
        key: "K",
        target: "CX",
        draft: null,
        text,
        input: text,
        fileIds: [],
        attachments: [],
      });
      t.outbox.fail("K", "refused", "", null);
      await t.tick();
      expect(await t.outbox.usableComposer()!.take(t.outbox.get("K")!)).toBe(true);
      await t.tick();
    });
    await answer();
    expect([t.at(), t.props("TEXTAREA").value, t.outbox.get("K")]).toEqual(["/c/CB", "", undefined]);
  });

  it.each(["its settings are looked at", "it is asked"] as const)(
    "C3 the conversation its file made, deleted in another tab, found as %s: said, and the next press starts a new one — without that file",
    async (when) => {
      const t = await scene({ own: true });
      const make = vi.mocked(conversations.create);
      const start = vi.spyOn(research, "start").mockImplementation(() => new Promise(() => {}));
      await t.pick();
      const file = (await t.uploaded.mock.results[0]!.value) as UploadedFile;
      t.db.list = [file];
      await t.edit("조사해 줘");
      expect([make.mock.calls.length, t.chips().length]).toEqual([1, 1]);
      const gone = new ApiError(404, "not_found");
      if (when === "it is asked") start.mockRejectedValueOnce(gone);
      else {
        const get = vi.mocked(conversations.get);
        const was = get.getMockImplementation()!;
        get.mockImplementation(async (id) => (id === "CB" ? Promise.reject(gone) : was(id)));
      }
      await t.ask();
      expect(t.text()).toContain("찾을 수 없어요. (다시 붙일 수 없는 파일");
      expect([t.props("TEXTAREA").value, t.chips().length]).toEqual(["조사해 줘", 0]);
      start.mockClear();
      make.mockResolvedValue({
        id: "CC",
        settings: { runtime: "claude-code", model: "a", effort: "low", useShared: false },
      } as never);
      await t.ask();
      expect(make).toHaveBeenCalledTimes(2);
      expect(start.mock.calls).toEqual([["CC", "조사해 줘", []]]);
    },
  );

  it.each(["its settings are looked at", "it is asked"] as const)(
    "C3 the same for the conversation of a big upload it goes on with, found as %s: its file goes, named, and the next press starts a new one",
    async (when) => {
      const t = await scene();
      const start = vi.spyOn(research, "start").mockImplementation(() => new Promise(() => {}));
      const gone = new ApiError(404, "not_found");
      if (when === "it is asked") start.mockRejectedValueOnce(gone);
      else vi.mocked(conversations.get).mockRejectedValueOnce(gone);
      await t.edit("조사해 줘");
      await t.ask();
      expect(t.text()).toContain("찾을 수 없어요. (다시 붙일 수 없는 파일: a.m4a)");
      expect([t.props("TEXTAREA").value, t.chips().length]).toEqual(["조사해 줘", 0]);
      start.mockClear();
      t.list.mockRejectedValue(gone);
      await t.ask();
      expect(start.mock.calls).toEqual([["CB", "조사해 줘", []]]);
    },
  );

  it.each([
    "before the press",
    "while the chip's choice is waited for",
    "while it is waited for, another file put in",
  ] as const)(
    "C3 the conversation its file made, deleted from this tab's menu %s: nothing is asked, its file goes, named — the next press starts a new one without it",
    async (when) => {
      const choice = held<never>();
      vi.spyOn(settings, "preview").mockReturnValue(choice.promise);
      const t = await scene({ own: true });
      const make = vi.mocked(conversations.create);
      const start = vi.spyOn(research, "start").mockImplementation(() => new Promise(() => {}));
      const set = { runtime: "claude-code", model: "a", effort: "low", useShared: false };
      vi.spyOn(conversations, "changeSettings").mockResolvedValue({ id: "CC", settings: set } as never);
      await t.pick();
      make.mockResolvedValue({ id: "CC", settings: set } as never);
      await t.edit("조사해 줘");
      if (when !== "before the press") {
        void (chipShown.props as { onChange: (c: object) => Promise<void> }).onChange(set);
        await t.ask();
      }
      // What the menu's 삭제 does once the server has done it.
      t.outbox.targetGone("CB");
      await t.tick();
      const more = when === "while it is waited for, another file put in" ? ["FC"] : [];
      if (more.length) {
        const c = { ...FA, id: "FC", conversationId: "CC", uploadId: "UC", name: "c.txt", kind: "txt" };
        t.uploaded.mockResolvedValueOnce(c as UploadedFile);
        await t.pick();
      }
      if (when === "before the press") await t.ask();
      else choice.resolve(set as never);
      await t.tick();
      expect(start).not.toHaveBeenCalled();
      expect(t.text()).toContain("찾을 수 없어요. (다시 붙일 수 없는 파일: b.txt)");
      expect([t.props("TEXTAREA").value, t.chips().length]).toEqual(["조사해 줘", more.length]);
      await t.ask();
      expect(start.mock.calls).toEqual([["CC", "조사해 줘", more]]);
      expect(make).toHaveBeenCalledTimes(2);
    },
  );

  it("control: a first send belongs to its conversation before its settings are looked at; deleted — it waits apart, and the next one starts a new one", async () => {
    const t = await scene({ own: true });
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined as never);
    await t.pick();
    await t.removeLast();
    const look = held<never>();
    vi.mocked(conversations.get).mockImplementationOnce(() => look.promise);
    await t.edit("hello");
    await t.enter();
    expect(t.outbox.snapshot().map((e) => [e.target, e.state, e.gone])).toEqual([["CB", "sending", false]]);
    look.reject(new ApiError(404, "not_found"));
    await t.tick();
    expect(t.outbox.snapshot().map((e) => [e.target, e.state, e.gone])).toEqual([["CB", "refused", true]]);
    await t.edit("hello again");
    await t.enter();
    expect(conversations.create).toHaveBeenCalledTimes(2);
  });

  describe.each(["asked", "sent"] as const)("its target being checked, %s", (how) => {
    it.each([
      ["the same words written again", ["", "조사해 줘"], "조사해 줘"],
      ["a letter put in and taken out", ["조사해 줘!", "조사해 줘"], "조사해 줘"],
      ["other words", ["다른 글"], "다른 글"],
      ["a file put in and taken out", [], "조사해 줘"],
    ] as const)(
      "C2 %s: nothing goes, said, all of it stays — the next press goes, once",
      async (_n, texts, left) => {
        const t = await scene();
        vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined as never);
        const start = vi.spyOn(research, "start").mockImplementation(() => new Promise(() => {}));
        const press = how === "asked" ? t.ask : t.enter;
        await t.edit("조사해 줘");
        const read = held<UploadedFile[]>();
        t.list.mockImplementationOnce(() => read.promise);
        await press();
        for (const text of texts) await t.edit(text);
        if (!texts.length) {
          await t.pick();
          await t.removeLast();
        }
        read.resolve([FA]);
        await t.tick();
        expect([start.mock.calls.length, t.sent.mock.calls.length]).toEqual([0, 0]);
        expect(t.text()).toContain(TARGET_EDITED_TEXT);
        expect([t.props("TEXTAREA").value, t.chips().length]).toEqual([left, 1]);
        expect(t.outbox.snapshot()).toEqual([]);
        await press();
        expect(start.mock.calls).toEqual(how === "asked" ? [["CA", left, ["FA"]]] : []);
        expect(t.sent.mock.calls.map((c) => [c[0], c[1], c[3]])).toEqual(
          how === "sent" ? [["CA", left, ["FA"]]] : [],
        );
      },
    );
  });

  /** A file put in (its conversation CB made for it), a text; the next conversation made is CC, its file FC. */
  const filed = async () => {
    const t = await scene({ own: true });
    const make = vi.mocked(conversations.create);
    await t.pick();
    const set = { runtime: "claude-code", model: "a", effort: "low", useShared: false };
    make.mockResolvedValue({ id: "CC", settings: set } as never);
    vi.spyOn(conversations, "changeSettings").mockResolvedValue({ id: "CC", settings: set } as never);
    await t.edit("hello");
    return {
      t,
      make,
      set,
      another: async () => {
        const c = { ...FA, id: "FC", conversationId: "CC", uploadId: "UC", name: "c.txt", kind: "txt" };
        t.uploaded.mockResolvedValueOnce(c as UploadedFile);
        await t.pick();
        expect(t.uploaded.mock.calls.map((c) => c[0])).toEqual(["CB", "CC"]);
      },
    };
  };
  const names = (t: Awaited<ReturnType<typeof scene>>) => t.chips().map((c) => c.attrs.get("title"));

  it.each(["before the Enter", "while the chip's choice is waited for"] as const)(
    "C3 a first send, the conversation its file made deleted from this tab's menu %s: nothing is made or sent, it waits apart — put back without that file, it goes to a new one",
    async (when) => {
      const choice = held<never>();
      vi.spyOn(settings, "preview").mockReturnValue(choice.promise);
      const { t, make, set } = await filed();
      if (when !== "before the Enter") {
        void (chipShown.props as { onChange: (c: object) => Promise<void> }).onChange(set);
        await t.enter();
      }
      t.outbox.targetGone("CB");
      await t.tick();
      if (when === "before the Enter") await t.enter();
      else choice.resolve(set as never);
      await t.tick();
      expect([make.mock.calls.length, t.sent.mock.calls.length]).toEqual([1, 0]);
      const [e] = t.outbox.snapshot();
      expect([e!.target, e!.state, e!.gone, e!.input]).toEqual(["CB", "refused", true, "hello"]);
      expect(await t.outbox.usableComposer()!.take(e!)).toBe(true);
      await t.tick();
      expect(t.text()).toContain("다시 붙일 수 없는 파일: b.txt");
      expect([t.props("TEXTAREA").value, t.chips().length]).toEqual(["hello", 0]);
      await t.enter();
      expect(sentTo(t.sent)).toEqual([["CC", []]]);
    },
  );

  it("C3 asked, its conversation deleted here, another file put in (a new one made for it), then the answer that the old one is gone: only the old one's file goes — the next press is asked in the new one, with its file", async () => {
    const { t, make, another } = await filed();
    const answer = held<never>();
    const start = vi.spyOn(research, "start").mockReturnValueOnce(answer.promise);
    await t.ask();
    expect(start.mock.calls).toEqual([["CB", "hello", ["FB"]]]);
    t.outbox.targetGone("CB");
    await another();
    answer.reject(new ApiError(404, "not_found"));
    await t.tick();
    expect(t.text()).toContain("찾을 수 없어요. (다시 붙일 수 없는 파일: b.txt)");
    expect([t.props("TEXTAREA").value, names(t)]).toEqual(["hello", ["c.txt"]]);
    start.mockImplementation(() => new Promise(() => {}));
    await t.ask();
    expect([start.mock.calls.at(-1), make.mock.calls.length]).toEqual([["CC", "hello", ["FC"]], 2]);
  });

  it.each(["found by its answer", "from this tab's menu before the press"] as const)(
    "C3 asked, its conversation — full — deleted, %s: a file put in then is counted for a new one",
    async (how) => {
      const { t, another } = await filed();
      t.db.list = twenty().map((f) => ({ ...f, conversationId: "CB" }));
      await t.qc.invalidateQueries({ queryKey: ["files", "CB"] });
      await t.tick();
      expect(t.chips()).toHaveLength(21);
      const start = vi.spyOn(research, "start").mockRejectedValueOnce(new ApiError(404, "not_found"));
      const menu = how !== "found by its answer";
      if (menu) t.outbox.targetGone("CB");
      await t.tick();
      await t.ask();
      expect([start.mock.calls.length, t.chips().length]).toEqual([menu ? 0 : 1, 0]);
      await another();
      expect([names(t), t.text().includes(TOO_MANY_FILES_TEXT)]).toEqual([["c.txt"], false]);
    },
  );

  it.each(["gone", "its settings, read before"] as const)(
    "C3 the same for a first send, answered %s: the next one goes to the new one, with its file",
    async (how) => {
      const { t, make, set, another } = await filed();
      const look = held<never>();
      vi.mocked(conversations.get).mockImplementationOnce(() => look.promise);
      await t.enter();
      t.outbox.targetGone("CB");
      await another();
      if (how === "gone") look.reject(new ApiError(404, "not_found"));
      else look.resolve({ id: "CB", settings: set } as never);
      await t.tick();
      expect(t.outbox.snapshot().map((e) => [e.target, e.state, e.gone])).toEqual([["CB", "refused", true]]);
      expect(names(t)).toEqual(["c.txt"]);
      await t.edit("again");
      await t.enter();
      expect([sentTo(t.sent), make.mock.calls.length]).toEqual([[["CC", ["FC"]]], 2]);
    },
  );
});

describe("#688: the first 깊이 조사 stopped as the first send is", () => {
  const LOCKED = "로그인을 확인하는 중이에요. 잠시 뒤에 보내 주세요.";
  const OFFLINE = "오프라인이에요. 연결되면 다시 보내 주세요.";
  it.each(["offline", "locked"] as const)("%s at the press: nothing is made nor asked", async (why) => {
    const t = await scene({ own: true });
    const start = vi.spyOn(research, "start").mockImplementation(() => new Promise(() => {}));
    await t.edit("조사해 줘");
    if (why === "offline") {
      Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
      vi.mocked(conversations.create).mockRejectedValue(new TypeError("Failed to fetch"));
    } else t.outbox.setLocked(true);
    await t.ask();
    expect([vi.mocked(conversations.create).mock.calls.length, start.mock.calls.length]).toEqual([0, 0]);
    expect(t.text()).toContain(why === "offline" ? OFFLINE : LOCKED);
    t.outbox.setLocked(false);
    await t.tick();
    expect(start).not.toHaveBeenCalled();
    expect(t.props("TEXTAREA").value).toBe("조사해 줘");
  });

  it("offline at the press, going on with a big upload's conversation: said at once, its files not read", async () => {
    const t = await scene();
    const start = vi.spyOn(research, "start").mockImplementation(() => new Promise(() => {}));
    await t.edit("조사해 줘");
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    t.list.mockClear();
    t.list.mockRejectedValue(new TypeError("Failed to fetch"));
    await t.ask();
    expect(t.text()).toContain(OFFLINE);
    expect([t.list.mock.calls.length, start.mock.calls.length, t.chips().length]).toEqual([0, 0, 1]);
    expect(t.props("TEXTAREA").value).toBe("조사해 줘");
  });
});

describe("#717: 실시간 연결 기능이 아예 없는 환경의 대화 화면", () => {
  it("깊이 조사가 도는 동안 일반 답변을 받아도 화면이 남고, 카드는 3초마다 다시 읽는다", async () => {
    // (Node is a server to the query library: it would set no timer. It has no `EventSource` either.)
    environmentManager.setIsServer(() => false);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    follows.runs = true;
    onTestFinished(() => {
      follows.runs = false;
      vi.useRealTimers();
      environmentManager.setIsServer(() => true);
    });
    expect(typeof EventSource).toBe("undefined");
    const message = (id: string, seq: number, role: string, parts: object[], status = "complete") => ({
      ...{ id, seq, role, parts, status, conversationId: "CA", createdAt: 1 },
      ...{ runtime: null, model: null, effort: null },
    });
    const asked = [
      message("M1", 1, "user", [{ type: "text", text: "조사해 줘" }]),
      message("M2", 2, "assistant", [{ type: "research", jobId: "J" }]),
    ];
    const read = vi.spyOn(research, "get").mockImplementation(
      async () =>
        ({
          ...{ kind: "research", id: "J", conversationId: "CA", messageId: "M2", status: "researching" },
          ...{ question: "조사해 줘", clarify: null, stage: "research", round: 0, sources: 0, elapsedMs: 0 },
          plan: { title: "조사 계획", subQuestions: [], estimateMinutes: 5, backend: "claude" },
          questions: [
            {
              ...{ id: "q1", question: `${read.mock.calls.length}번째로 읽은 줄`, scope: "web", round: 0 },
              ...{ status: "running", sources: 0, notes: 0, dropped: 0 },
            },
          ],
          ...{
            files: 0,
            result: null,
            errorCode: null,
            createdAt: 0,
            approvedAt: 1000,
            deadlineAt: 1_801_000,
          },
          ...{ endedAt: null, version: 3 + read.mock.calls.length, owned: true },
        }) as never,
    );
    const t = await scene({ chat: "CA", own: true });
    t.messages.mockResolvedValue({ items: asked, nextBefore: null } as never);
    await t.qc.invalidateQueries({ queryKey: ["messages", "CA"] });
    await t.tick();
    expect(t.text()).toContain("1번째로 읽은 줄");

    const run = { id: "R", conversationId: "CA", assistantMessageId: "M4", status: "running", endedAt: null };
    const said = message("M3", 3, "user", [{ type: "text", text: "안녕" }]);
    const reply = message("M4", 4, "assistant", [], "pending");
    vi.mocked(conversations.activeRun).mockResolvedValue(run as never);
    t.messages.mockResolvedValue({ items: [...asked, said, reply], nextBefore: null } as never);
    t.sent.mockResolvedValue({ message: said, revision: 0, assistant: reply, run } as never);
    await t.edit("안녕");
    await t.enter();
    expect(t.text()).toContain("연결이 끊겨 응답을 더 받아오지 못했어요.");
    for (const n of [2, 3]) {
      vi.advanceTimersByTime(3000);
      await t.tick();
      expect(t.text()).toContain(`${n}번째로 읽은 줄`);
    }
    expect(t.text()).toContain("연결이 끊겨 응답을 더 받아오지 못했어요.");
  });
});

describe("#712: a conversation read as the page's account, and refused (409 account_mismatch)", () => {
  const refused = () => new ApiError(409, "account_mismatch");

  it("the new chat's look at its conversation: nothing is sent, the text stays", async () => {
    const t = await scene();
    const get = vi.spyOn(conversations, "get").mockRejectedValue(refused());
    await t.edit("hello");
    await t.enter();
    expect(get.mock.calls).toEqual([["CA"]]);
    expect(t.sent).not.toHaveBeenCalled();
    expect(t.props("TEXTAREA").value).toBe("hello");
  });

  it.each([true, false])("the tray's look for a held message (refused: %s)", async (no) => {
    const outbox = new Outbox("account");
    const entry = { key: "k1", target: "c1", draft: null, text: "글", input: "글", fileIds: [] };
    outbox.add({ ...entry, attachments: [] }, true);
    const get = vi.spyOn(conversations, "get").mockImplementation(async () => {
      if (no) throw refused();
      return { id: "c1", owned: true } as never;
    });
    const sent = vi.spyOn(conversations, "send").mockImplementation(() => new Promise(() => {}));
    page = stage(
      () =>
        h(
          QueryClientProvider,
          { client: new QueryClient() },
          h(OutboxContext.Provider, { value: outbox }, h(SendTray)),
        ),
      false,
    );
    withTexts(page);
    for (let i = 0; i < 3; i++) await wait().then(() => page!.caughtUp());
    expect(get).toHaveBeenCalledWith("c1");
    expect(sent).toHaveBeenCalledTimes(no ? 0 : 1);
    expect(outbox.get("k1")?.state).toBe(no ? "held" : "sending");
  });
});
