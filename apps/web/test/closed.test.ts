import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_LIMITS, type UploadedFile } from "@agentlee/shared";
import {
  ApiError,
  conversations,
  errorText,
  references,
  setAccountMismatchHandler,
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
});
