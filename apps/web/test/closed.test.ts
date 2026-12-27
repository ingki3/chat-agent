import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_LIMITS, type UploadedFile } from "@agentlee/shared";
import {
  ApiError,
  connections,
  conversations,
  dictationApi,
  errorText,
  references,
  setAccountMismatchHandler,
  setPageAccount,
  setUnauthenticatedHandler,
} from "../src/api.js";
import { BIG_TIMING, BigUploads, listsOf, type BigDeps } from "../src/chat/big-upload.js";
import { Outbox, restorable, trayOf, type Outgoing } from "../src/chat/outbox.js";
import { isClosed, readOpen, retryUnlessClosed } from "../src/closed.js";

/**
 * #499: a read that fails leaves the screen with what is typed there; only the app's own "gone" (404) or "not yours"
 * (403) closes it — and what was read of it before is dropped, wherever it is kept.
 */
const C = "C";
const file = (id: string): UploadedFile => ({
  id,
  conversationId: C,
  messageId: null,
  uploadId: null,
  name: `${id}.pdf`,
  kind: "pdf",
  mediaType: "application/pdf",
  bytes: 1,
  createdAt: 1,
});
const refusals = [
  ["404", new ApiError(404, "not_found")],
  ["403", new ApiError(403, "forbidden")],
] as const;

/** An account's cache and file lists, C read whole; `read` reads C as its screen does. */
async function opened() {
  const cache = new QueryClient();
  const big = new BigUploads("me", {
    cache,
    window: undefined,
    api: { list: () => new Promise<never>(() => {}) } as unknown as BigDeps["api"],
  });
  const lists = listsOf(cache)!;
  await lists.read(C, undefined, async () => [file("F1")]);
  for (const key of ["conversation", "messages", "active-run"]) cache.setQueryData([key, C], { of: key });
  cache.setQueryData(["conversation", "D"], { of: "D" });
  await lists.read("D", undefined, async () => []);
  const read = (answer: () => Promise<unknown>) =>
    cache.fetchQuery({
      queryKey: ["conversation", C],
      queryFn: () => readOpen(cache, ["conversation", C], C, answer),
      retry: retryUnlessClosed,
      retryDelay: 1,
    });
  const kept = () => [
    ...["conversation", "messages", "active-run", "files"].map((key) => cache.getQueryData([key, C])),
    lists.latest(C),
  ];
  return { cache, big, lists, read, kept };
}
const NOTHING = [undefined, undefined, undefined, undefined, undefined];

describe("closed: what was read is dropped (#499)", () => {
  it.each(refusals)(
    "%s: gone from the cache and the account's lists at the first answer (never asked again by itself); an upload ended late or a name heard brings nothing back; other conversations stay",
    async (_name, refusal) => {
      const { cache, big, lists, read, kept } = await opened();
      expect(kept()).not.toContain(undefined);
      const answer = vi.fn(() => Promise.reject(refusal));
      await expect(read(answer)).rejects.toBe(refusal);
      expect(answer).toHaveBeenCalledTimes(1);
      expect(kept()).toEqual(NOTHING);
      lists.saved([file("F3")]);
      lists.heardIn("F1", "other.pdf", C);
      expect(kept()).toEqual(NOTHING);
      expect([cache.getQueryData(["conversation", "D"]), lists.latest("D")]).toEqual([{ of: "D" }, []]);
      big.close();
    },
  );

  it.each(refusals)(
    "%s: a list read asked for before it — neither kept nor given to who waits for it; one asked for after it is",
    async (_name, refusal) => {
      const { big, lists, read, kept } = await opened();
      let come!: (list: UploadedFile[]) => void;
      const waiting = lists.read(C, undefined, () => new Promise((r) => (come = r)));
      const given = waiting.then(
        (list) => list.map((f) => f.id),
        () => "nothing",
      );
      await expect(read(() => Promise.reject(refusal))).rejects.toBe(refusal);
      come([file("F1"), file("F2")]);
      expect(await given).toBe("nothing");
      expect(kept()).toEqual(NOTHING);
      expect(lists.nameOf("F2")).toBeUndefined();
      await lists.read(C, undefined, async () => [file("F9")]);
      expect(lists.latest(C)!.map((f) => f.id)).toEqual(["F9"]);
      big.close();
    },
  );

  it("a big file waiting to start on such a read: never decided by that list — asked again, the server's answer decides", async () => {
    let come!: (list: UploadedFile[]) => void;
    const first = new Promise<UploadedFile[]>((r) => (come = r));
    let closed = false;
    const api = {
      list: vi.fn(() => (closed ? Promise.reject(refusals[1][1]) : first)),
      startBig: vi.fn(),
    };
    const big = new BigUploads("me", {
      window: undefined,
      api: api as unknown as BigDeps["api"],
      timing: { ...BIG_TIMING, retryMs: 1 },
    });
    big.add({
      uploadId: "u1",
      file: new File(["x"], "녹음.m4a"),
      conversation: async () => C,
      fromNewChat: false,
    });
    await vi.waitFor(() => expect(big.list()[0]?.state).toBe("sending"));
    await vi.waitFor(() => expect(api.list).toHaveBeenCalled());
    closed = true;
    big.lists.drop(C);
    // Full: by this list there would be no room for it.
    come(Array.from({ length: FILE_LIMITS.perConversation }, (_, i) => file(`F${i}`)));
    await vi.waitFor(() => expect(big.list()[0]?.state).toBe("failed"));
    expect([big.list()[0]?.error, api.startBig.mock.calls]).toEqual([errorText(refusals[1][1]), []]);
    big.close();
  });

  it("open again before the late one comes: who waits for that one is given the new list", async () => {
    const { big, lists, read } = await opened();
    let come!: (list: UploadedFile[]) => void;
    const waiting = lists.read(C, undefined, () => new Promise((r) => (come = r)));
    await expect(read(() => Promise.reject(refusals[1][1]))).rejects.toBeInstanceOf(ApiError);
    await lists.read(C, undefined, async () => [file("F9")]);
    come([file("F1")]);
    expect((await waiting).map((f) => f.id)).toEqual(["F9"]);
    big.close();
  });

  it("any other failure is asked again once, and drops nothing", async () => {
    for (const e of [
      new ApiError(502, "unknown"),
      new ApiError(404, "unknown"),
      new ApiError(403, "unknown"),
      new TypeError("Failed to fetch"),
    ]) {
      const { big, read, kept } = await opened();
      const answer = vi.fn(() => Promise.reject(e));
      await expect(read(answer)).rejects.toBe(e);
      expect([isClosed(e), answer.mock.calls.length]).toEqual([false, 2]);
      expect(kept()).not.toContain(undefined);
      big.close();
    }
  });
});

it("the cache is not looked through again for every piece it holds: read or refused (#499 review 2)", async () => {
  for (const answer of [async () => ({}), () => Promise.reject(refusals[1][1])]) {
    const { cache, big, read } = await opened();
    for (let i = 0; i < 300; i++) cache.setQueryData(["other", i], {});
    const looks = [vi.spyOn(cache.getQueryCache(), "find"), vi.spyOn(cache.getQueryCache(), "getAll")];
    await read(answer).catch(() => {});
    expect(looks.reduce((n, l) => n + l.mock.calls.length, 0)).toBeLessThan(20);
    big.close();
  }
});

/**
 * C on screen, read twice: the second read asked for before the first is answered (as a reply's end does). Each
 * request waits for its answer — `answer(n, …)` — in any order.
 */
async function readTwice() {
  const o = await opened();
  const asked: { yes: (v: unknown) => void; no: (e: unknown) => void }[] = [];
  const key = ["conversation", C];
  const screen = new QueryObserver<unknown>(o.cache, {
    queryKey: key,
    queryFn: () =>
      readOpen(
        o.cache,
        key,
        C,
        () => new Promise((yes, no) => asked.push({ yes, no: (e) => no(e as Error) })),
      ),
    retry: retryUnlessClosed,
    retryDelay: 1,
  });
  const leave = screen.subscribe(() => {});
  const again = () => void o.cache.invalidateQueries({ queryKey: key, exact: true });
  again();
  expect(asked).toHaveLength(2);
  const settled = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 2));
  };
  const answer = async (n: number, with_: unknown) => {
    if (with_ instanceof Error) asked[n - 1]!.no(with_);
    else asked[n - 1]!.yes(with_);
    await settled();
  };
  const files = () => o.lists.latest(C)?.map((f) => f.id);
  const state = () => ({
    conversation: o.cache.getQueryData(key),
    closed: isClosed(screen.getCurrentResult().error),
    files: files(),
    asked: asked.length,
  });
  return { ...o, answer, again, leave, state };
}
const OLD = { of: "conversation" };
const NEW = { of: "read 2" };
const shut = (asked: number) => ({ conversation: undefined, closed: true, files: undefined, asked });
const open = (conversation: unknown, asked: number) => ({
  conversation,
  closed: false,
  files: ["F1"],
  asked,
});

describe.each(refusals)(
  "closed: two reads under way, one refused (%s) — by when they were asked for (#499)",
  (_n, no) => {
    const broken = new ApiError(502, "unknown");
    it("1st refused, then 2nd read: closed until the 2nd, then open by itself", async () => {
      const t = await readTwice();
      await t.answer(1, no);
      expect(t.state()).toEqual(shut(2));
      await t.answer(2, NEW);
      expect(t.state()).toEqual({ ...open(NEW, 2), files: undefined });
    });
    it("2nd read, then 1st refused: nothing dropped — asked once more; read: open", async () => {
      const t = await readTwice();
      await t.answer(2, NEW);
      await t.answer(1, no);
      expect(t.state()).toEqual(open(NEW, 3));
      await t.answer(3, { of: "read 3" });
      expect(t.state()).toEqual(open({ of: "read 3" }, 3));
    });
    it("2nd read, then 1st refused, and the one asked once more refused too: closed, dropped", async () => {
      const t = await readTwice();
      await t.answer(2, NEW);
      await t.answer(1, no);
      await t.answer(3, no);
      expect(t.state()).toEqual(shut(3));
    });
    it("2nd read, then 1st refused, and the one asked once more not answered: as any failure — and not asked on and on", async () => {
      const t = await readTwice();
      await t.answer(2, NEW);
      await t.answer(1, no);
      await t.answer(3, broken);
      await t.answer(4, broken);
      expect(t.state()).toEqual(open(NEW, 4));
    });
    it("2nd read, a 3rd under way, then 1st refused: the 3rd asked again; the 3rd refused after all: closed", async () => {
      const t = await readTwice();
      await t.answer(2, NEW);
      t.again();
      await t.answer(1, no);
      expect(t.state()).toEqual(open(NEW, 4));
      await t.answer(3, no);
      expect(t.state()).toEqual(shut(4));
    });
    it("3rd read, then 1st read, then 2nd refused: still older than the newest — nothing dropped, asked once more", async () => {
      const t = await readTwice();
      t.again();
      await t.answer(3, NEW);
      await t.answer(1, { of: "read 1" });
      await t.answer(2, no);
      expect(t.state()).toEqual(open(NEW, 4));
    });
    it("1st read, then 2nd refused: closed", async () => {
      const t = await readTwice();
      await t.answer(1, { of: "read 1" });
      expect(t.state()).toEqual(open(OLD, 2));
      await t.answer(2, no);
      expect(t.state()).toEqual(shut(2));
    });
    it("2nd refused, then 1st read: closed all the same", async () => {
      const t = await readTwice();
      await t.answer(2, no);
      await t.answer(1, { of: "read 1" });
      expect(t.state()).toEqual(shut(2));
    });
    it.each([
      [1, 2],
      [2, 1],
    ])("both refused (%i, then %i): closed, not asked again", async (first, second) => {
      const t = await readTwice();
      await t.answer(first, no);
      await t.answer(second, no);
      expect(t.state()).toEqual(shut(2));
    });
    it("2nd read, 3rd refused, then 1st refused: closed, not asked again", async () => {
      const t = await readTwice();
      await t.answer(2, NEW);
      t.again();
      await t.answer(3, no);
      await t.answer(1, no);
      expect(t.state()).toEqual(shut(3));
    });
    it("2nd not answered (502, twice), then 1st refused: closed — a failure is no newer word", async () => {
      const t = await readTwice();
      await t.answer(2, broken);
      await t.answer(3, broken);
      expect(t.state()).toEqual(open(OLD, 3));
      await t.answer(1, no);
      expect(t.state()).toEqual(shut(3));
    });
    it("the screen left, then refused: dropped — a newer one read before it or not", async () => {
      for (const newer of [false, true]) {
        const t = await readTwice();
        if (newer) await t.answer(2, NEW);
        t.leave();
        await t.answer(newer ? 1 : 2, no);
        expect([t.kept(), t.state().asked]).toEqual([NOTHING, 2]);
      }
    });
  },
);

describe("closed: a message waiting for its conversation goes to the tray (#499)", () => {
  /** C on screen, not read yet, a message waiting there for it. */
  const waiting = () => {
    const o = new Outbox("me", Date.now, () => true);
    o.view(C, true);
    o.setComposer("K", { target: C, empty: false, writable: false, take: async () => true });
    const e = { key: "k", target: C, draft: null, text: "글", input: "글", fileIds: [], attachments: [] };
    o.add({ ...e, composer: "K" } as unknown as Outgoing, true);
    const leave = () => (o.view(C, false), o.setComposer("K", null));
    const tray = () => trayOf(o, o.snapshot()).map((x) => [x.input, x.state]);
    return { o, leave, tray };
  };
  it.each(refusals)("%s: cancelled before it or not, kept there and never sent", (_name, refusal) => {
    for (const cancelled of [false, true]) {
      const { o, leave, tray } = waiting();
      if (cancelled) o.fail("k", "refused", "", null);
      if (refusal.status === 404) o.targetGone(C);
      else o.refuseHeld(C, "", "forbidden");
      leave();
      expect(tray()).toEqual([["글", "refused"]]);
    }
  });
  it("cancelled, then the conversation read and its composer empty: offered to the composer, not the tray", () => {
    const { o, tray } = waiting();
    o.fail("k", "refused", "", null);
    expect(tray()).toHaveLength(1);
    o.setComposer("K", { target: C, empty: true, writable: true, take: async () => true });
    expect([tray(), restorable(o.get("k"))]).toEqual([[], true]);
  });
});

describe("who is signed in is not known any more (#499)", () => {
  const lock = vi.fn();
  const login = vi.fn();
  beforeEach(() => {
    lock.mockClear();
    login.mockClear();
    setAccountMismatchHandler(lock);
    setUnauthenticatedHandler(login);
  });
  afterEach(() => {
    setAccountMismatchHandler(() => {});
    setUnauthenticatedHandler(() => {});
    vi.unstubAllGlobals();
  });
  const asked = {
    "one request": () => conversations.get(C),
    another: () => references.download(C, "apa", false, "txt"),
    "speech into the composer": () => dictationApi.available(),
  };
  for (const [name, ask] of Object.entries(asked)) {
    it.each([
      [401, "unauthenticated"],
      [403, "access_email_mismatch"],
    ])(
      `${name} answered %s %s: the screens lock and the sign-in is read again, once each`,
      async (status, error) => {
        vi.stubGlobal("fetch", async () => Response.json({ error }, { status }));
        await expect(ask()).rejects.toMatchObject({ status, code: error });
        expect([lock.mock.calls, login.mock.calls]).toEqual([[[undefined]], [[]]]);
      },
    );
    it(`${name} refused for anything else: neither`, async () => {
      for (const [status, error] of [
        [403, "forbidden"],
        [404, "not_found"],
        [403, undefined],
      ] as const) {
        vi.stubGlobal("fetch", async () => Response.json({ error }, { status }));
        await expect(ask()).rejects.toMatchObject({ status });
      }
      expect([lock.mock.calls, login.mock.calls]).toEqual([[], []]);
    });
  }
  // #510: a write says the page's account itself.
  it.each([
    [409, "account_mismatch", "user-a"],
    [401, "unauthenticated", undefined],
    [403, "access_email_mismatch", undefined],
  ])("a write that says its account, answered %i %s: once each too", async (status, error, claimed) => {
    setPageAccount("user-a");
    vi.stubGlobal("fetch", async () => Response.json({ error }, { status }));
    await expect(connections.remove("c1")).rejects.toMatchObject({ status, code: error });
    expect([lock.mock.calls, login.mock.calls]).toEqual([[[claimed]], [[]]]);
  });
});
