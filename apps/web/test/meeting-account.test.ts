import { createElement as h } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ACCOUNT_HEADER } from "@agentlee/shared";
import { App, applyAuth, AUTH_KEY, signedInAs } from "../src/App.js";
import { ApiError, auth as authApi, meetingsApi } from "../src/api.js";
import { Outbox, OutboxContext } from "../src/chat/outbox.js";
import { MeetingStart } from "../src/meeting/Meeting.js";
import { recorder } from "../src/meeting/recorder.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

/**
 * #301 (C9): a meeting is started only while this browser's sign-in is known to be this account's — the real start
 * screen, `Outbox` and sign-in `QueryClient`; the share, the recorder's handover and the API are fakes. Also (T3) a
 * meeting that was made though its answer was lost.
 */
const UNSURE = "로그인을 다시 확인하고 있어요. 잠시 뒤 다시 시작해 주세요.";
const user = (id: string) => ({ user: { id } }) as never;
const held = <T>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => ((resolve = r), (reject = j)));
  return { promise, resolve, reject };
};
const turns = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};
type Node = FakeElement & { kids: Node[] };
let page: ReturnType<typeof stage> | undefined;
beforeEach(() => {
  // React DOM reads a select's options.
  Object.defineProperty(FakeElement.prototype, "options", { get: () => [], configurable: true });
});
afterEach(() => {
  page?.unmount();
  page = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The sign-in as the page keeps it: read as account A; `answers`: what its next reads answer. */
async function signIn() {
  const auth = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const answers: Promise<unknown>[] = [];
  await auth.fetchQuery({
    queryKey: AUTH_KEY,
    queryFn: () => answers.shift() ?? Promise.resolve(user("A")),
  });
  return { auth, answers, outbox: new Outbox("A", Date.now, () => signedInAs(auth, "A")) };
}

it("sure: false from the change's notice until the same account is read again; an ordinary re-read never", async () => {
  const { auth, answers, outbox } = await signIn();
  expect(outbox.sure).toBe(true);
  // An ordinary re-read (the window shown again): still sure while it is on its way.
  let next = held<unknown>();
  answers.push(next.promise);
  let read = auth.refetchQueries({ queryKey: AUTH_KEY, type: "all" });
  await turns();
  expect(auth.getQueryState(AUTH_KEY)?.fetchStatus).toBe("fetching");
  expect(outbox.sure).toBe(true);
  next.resolve(user("A"));
  await read;
  expect(outbox.sure).toBe(true);
  // The notice: at once, and while the sign-in is read again — neither closed nor locked says so.
  next = held();
  answers.push(next.promise);
  read = auth.invalidateQueries({ queryKey: AUTH_KEY, refetchType: "all" });
  expect([outbox.sure, outbox.closed, outbox.locked]).toEqual([false, false, false]);
  await turns();
  expect(auth.getQueryState(AUTH_KEY)?.fetchStatus).toBe("fetching");
  expect(outbox.sure).toBe(false);
  // That read failing: not known yet. The same account read again: sure.
  next.reject(new TypeError("Failed to fetch"));
  await read;
  expect(outbox.sure).toBe(false);
  await auth.refetchQueries({ queryKey: AUTH_KEY, type: "all" });
  expect(outbox.sure).toBe(true);
  // Locked, closed, another account, signed out: never.
  outbox.setLocked(true);
  expect(outbox.sure).toBe(false);
  outbox.setLocked(false);
  expect(outbox.sure).toBe(true);
  for (const s of [user("B"), { user: null }]) {
    auth.setQueryData(AUTH_KEY, s);
    expect(outbox.sure).toBe(false);
  }
  auth.setQueryData(AUTH_KEY, user("A"));
  expect(outbox.sure).toBe(true);
  outbox.close();
  expect(outbox.sure).toBe(false);
});

const track = (kind: string, settings: object = {}) => ({
  kind,
  readyState: "live",
  getSettings: () => settings,
  addEventListener() {},
  stop: vi.fn(),
});
const streamOf = (...t: ReturnType<typeof track>[]) => ({
  getTracks: () => t,
  getAudioTracks: () => t.filter((x) => x.kind === "audio"),
  getVideoTracks: () => t.filter((x) => x.kind === "video"),
});

/** Every element of the page, and what React gave it. */
const nodes = () => {
  const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
  return all(page!.box as unknown as Node);
};
const props = (n: Node) =>
  (n as unknown as Record<string, Record<string, (e?: unknown) => void>>)[
    Object.keys(n).find((k) => k.startsWith("__reactProps"))!
  ]!;
const tick = async () => {
  await page!.caughtUp();
  await turns();
  await page!.caughtUp();
};
/** React DOM's text nodes, which the fake page does not make itself. */
const withText = () => {
  const doc = page!.win.document as unknown as { createTextNode: (s: string) => unknown };
  doc.createTextNode = (text: string) =>
    Object.assign(new FakeElement("span", page!.win.document as never), { nodeType: 3, nodeValue: text });
};

/** The start screen of account A, the system's sound chosen; `click()` starts. */
async function scene() {
  const s = await signIn();
  const shared = track("audio");
  const mix = track("audio");
  const closed = vi.fn(async () => {});
  const share = vi.fn(async () => streamOf(track("video", { displaySurface: "monitor" }), shared));
  const node = { connect: (x: unknown) => x, gain: { value: 0 } };
  page = stage(() =>
    h(
      MemoryRouter,
      null,
      h(
        QueryClientProvider,
        { client: qc },
        h(OutboxContext.Provider, { value: s.outbox }, h(MeetingStart, { settings })),
      ),
    ),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const settings = vi.fn(async () => undefined);
  const Recorder = Object.assign(class {}, { isTypeSupported: () => true });
  vi.stubGlobal("MediaRecorder", Recorder);
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: vi.fn(),
      getSupportedConstraints: () => ({}),
      getDisplayMedia: share,
    },
  });
  Object.assign(page.win, {
    isSecureContext: true,
    MediaRecorder: Recorder,
    AudioContext: class {
      state = "running";
      resume = async () => {};
      close = closed;
      createMediaStreamDestination = () => ({ ...node, stream: streamOf(mix) });
      createMediaStreamSource = () => node;
      createGain = () => node;
      createAnalyser = () => ({ ...node, fftSize: 0 });
    },
  });
  withText();
  const state = vi.spyOn(meetingsApi, "state").mockResolvedValue({
    enabled: true,
    open: null,
    pieceSeconds: 30,
    maxSeconds: 7200,
  } as never);
  const made = held<unknown>();
  const create = vi.spyOn(meetingsApi, "create").mockImplementation(() => made.promise as never);
  const begin = vi.spyOn(recorder, "begin").mockImplementation(() => {});
  const words = () =>
    nodes()
      .map((n) => n.textContent || (n as unknown as { nodeValue?: string }).nodeValue || "")
      .join("\n");
  await tick();
  await tick();
  props(nodes().find((n) => n.attrs.get("data-testid") === "meeting-source-system")!).onChange!();
  await tick();
  const click = async () => {
    props(nodes().find((n) => n.nodeName === "BUTTON")!).onClick!();
    await tick();
  };
  const closes = () => [shared.stop.mock.calls.length, mix.stop.mock.calls.length, closed.mock.calls.length];
  return { ...s, share, settings, state, made, create, begin, words, tick, click, closes };
}
const MADE = { conversation: { id: "c1" }, meeting: {}, recorderSession: "s" };

it("control: sure all along — made for this account, handed over once, nothing closed", async () => {
  const t = await scene();
  await t.click();
  expect(t.create.mock.calls).toEqual([
    [undefined, { sourceLang: "ko", targetLang: null, place: "usual" }, "A"],
  ]);
  t.made.resolve(MADE);
  await t.tick();
  expect(t.begin).toHaveBeenCalledTimes(1);
  expect(t.closes()).toEqual([0, 0, 0]);
  expect(t.words()).not.toContain(UNSURE);
});

it("the notice before the meeting is asked for: nothing made, the share closed once, in its own words", async () => {
  const t = await scene();
  // It comes while the chip's settings are waited for: the last moment before the request.
  t.settings.mockImplementationOnce(async () => {
    await turns(1);
    void t.auth.invalidateQueries({ queryKey: AUTH_KEY });
    return undefined;
  });
  await t.click();
  await t.tick();
  expect(t.create).not.toHaveBeenCalled();
  expect(t.begin).not.toHaveBeenCalled();
  expect(t.closes()).toEqual([1, 1, 1]);
  expect(t.words()).toContain(UNSURE);
});

it("the notice while the meeting is being made: never handed over, the share closed once, in its own words", async () => {
  const t = await scene();
  await t.click();
  expect(t.create).toHaveBeenCalledTimes(1);
  void t.auth.invalidateQueries({ queryKey: AUTH_KEY });
  expect(t.closes()).toEqual([0, 0, 0]);
  t.made.resolve(MADE);
  await t.tick();
  expect(t.begin).not.toHaveBeenCalled();
  expect(t.closes()).toEqual([1, 1, 1]);
  expect(t.words()).toContain(UNSURE);
});

it("review r1: an older account's late answer (a changed password) after the notice confirms nothing — never handed over", async () => {
  const t = await scene();
  await t.click();
  const next = held<unknown>();
  t.answers.push(next.promise);
  const read = t.auth.invalidateQueries({ queryKey: AUTH_KEY, refetchType: "all" });
  await turns();
  applyAuth(t.auth, user("A"));
  expect(t.outbox.sure).toBe(false);
  t.made.resolve(MADE);
  await t.tick();
  expect(t.begin).not.toHaveBeenCalled();
  expect(t.closes()).toEqual([1, 1, 1]);
  expect(t.words()).toContain(UNSURE);
  next.resolve(user("B"));
  await read;
  expect(t.outbox.sure).toBe(false);
});

it("review r1: such an answer with no notice before it is taken as it is: sure at once, nothing read again", async () => {
  const { auth, outbox } = await signIn();
  const again = vi.spyOn(auth, "invalidateQueries");
  applyAuth(auth, { user: { id: "A", name: "new" } } as never);
  expect(outbox.sure).toBe(true);
  expect(auth.getQueryData(AUTH_KEY)).toEqual({ user: { id: "A", name: "new" } });
  expect(again).not.toHaveBeenCalled();
});

it("review r1: the page's own password form — its answer after the notice has the sign-in read again, once", async () => {
  const me = { user: { id: "A", mustChangePassword: true } } as never;
  const state = vi.spyOn(authApi, "state").mockResolvedValue(me);
  const changed = held<never>();
  vi.spyOn(authApi, "changePassword").mockImplementation(() => changed.promise);
  page = stage(() => h(App));
  withText();
  const location = { pathname: "/", search: "", hash: "", origin: "http://x", href: "http://x/" };
  Object.assign(page.win, { location, history: { state: null, replaceState() {}, pushState() {} } });
  await tick();
  await tick();
  expect(state).toHaveBeenCalledTimes(1);
  props(nodes().find((n) => n.nodeName === "FORM")!).onSubmit!({ preventDefault() {} });
  await tick();
  // The notice, as another tab sends it; its read stays on its way.
  state.mockImplementation(() => new Promise(() => {}));
  const other = new BroadcastChannel("agentlee-auth");
  other.postMessage("changed");
  await vi.waitFor(() => expect(state).toHaveBeenCalledTimes(2));
  changed.resolve(me);
  await tick();
  expect(state).toHaveBeenCalledTimes(3);
  other.close();
});

it("review r1: the share cancelled — said, the button free again on the same screen, and the next click starts", async () => {
  const t = await scene();
  t.share.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
  await t.click();
  expect(t.words()).toContain("화면 및 시스템 오디오 녹음");
  expect([t.create.mock.calls.length, t.begin.mock.calls.length]).toEqual([0, 0]);
  expect(props(nodes().find((n) => n.nodeName === "BUTTON")!).disabled).toBe(false);
  await t.click();
  t.made.resolve(MADE);
  await t.tick();
  expect(t.share).toHaveBeenCalledTimes(2);
  expect(t.create).toHaveBeenCalledTimes(1);
  expect(t.begin).toHaveBeenCalledTimes(1);
  expect(t.closes()).toEqual([0, 0, 0]);
});

it("T3: the meeting made but its answer lost — closed, the failure said, and the way to that meeting shown", async () => {
  const t = await scene();
  await t.click();
  t.state.mockResolvedValue({
    enabled: true,
    open: { conversationId: "c1" },
    pieceSeconds: 30,
    maxSeconds: 7200,
  } as never);
  t.made.reject(new TypeError("Failed to fetch"));
  await t.tick();
  await t.tick();
  expect(t.closes()).toEqual([1, 1, 1]);
  expect(t.begin).not.toHaveBeenCalled();
  expect(t.words()).toContain("서버에 연결하지 못했어요.");
  expect(t.words()).toContain("녹음 중인 회의로 가기");
});

it("the request says the account it is started for (none known: no header)", async () => {
  const fetched = vi.fn(async (...a: unknown[]) => {
    void a;
    return Response.json({ error: "account_mismatch" }, { status: 409 });
  });
  vi.stubGlobal("fetch", fetched);
  for (const account of ["A", undefined])
    await expect(meetingsApi.create(undefined, {}, account)).rejects.toBeInstanceOf(ApiError);
  const sent = fetched.mock.calls.map((c) => new Headers((c[1] as RequestInit).headers).get(ACCOUNT_HEADER));
  expect(sent).toEqual(["A", null]);
});

it("another account's session at the request (409): nothing handed over, closed", async () => {
  const t = await scene();
  await t.click();
  t.made.reject(new ApiError(409, "account_mismatch"));
  await t.tick();
  expect(t.begin).not.toHaveBeenCalled();
  expect(t.closes()).toEqual([1, 1, 1]);
  expect(t.words()).toContain("로그인 계정이 바뀌었어요");
});
