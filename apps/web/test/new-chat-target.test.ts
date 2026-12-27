import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { UploadedFile } from "@agentlee/shared";
import { ApiError } from "../src/api.js";
import { FileLists, type BigEntry } from "../src/chat/big-upload.js";
import { goesOnWith, NewChatTarget, type TargetDeps, type TargetRead } from "../src/chat/new-chat-target.js";
import type { Outgoing } from "../src/chat/outbox.js";

// #376 review 3: one owner of a new chat's pair — what it goes on with, and what of it the composer sends.

const C = "conv-new";
const file = (o: Partial<UploadedFile> & { uploadId: string | null }): UploadedFile => ({
  id: `f-${o.uploadId ?? "x"}`,
  conversationId: C,
  messageId: null,
  name: "녹음.m4a",
  kind: "m4a",
  mediaType: "audio/mp4",
  bytes: 60 * 1024 * 1024,
  createdAt: 1,
  ...o,
});
const read = (list: UploadedFile[], hasMessages = false): TargetRead => ({ gone: false, list, hasMessages });
const sending = (state: Outgoing["state"], target = C) => ({ target, state }) as Outgoing;

describe("the rule: files of this new chat left, and no message at all (spec ⑤)", () => {
  const base = { conversationId: C, mine: new Set(["u1"]), underWay: new Set<string>(), outgoing: [] };

  it("its unsent file there: yes; sent, removed, or another upload's: no", () => {
    expect(goesOnWith({ ...base, read: read([file({ uploadId: "u1" })]) })).toBe(true);
    expect(goesOnWith({ ...base, read: read([file({ uploadId: "u1", messageId: "m1" })]) })).toBe(false);
    expect(goesOnWith({ ...base, read: read([]) })).toBe(false);
    expect(goesOnWith({ ...base, read: read([file({ uploadId: "u9" })]) })).toBe(false);
    expect(goesOnWith({ ...base, read: { gone: true } })).toBe(false);
  });

  it("one under way (when asked or now): yes — unless the conversation has a message: a text sent from another tab while it uploads (it was taken)", () => {
    expect(goesOnWith({ ...base, underWay: new Set(["u1"]), read: read([]) })).toBe(true);
    expect(goesOnWith({ ...base, underWay: new Set(["u1"]), read: read([], true) })).toBe(false);
    // Another upload under way is not this new chat's.
    expect(goesOnWith({ ...base, underWay: new Set(["u9"]), read: read([]) })).toBe(false);
  });

  it("this account's messages on their way there count — sending, answered, unknown, held; one definitely refused does not (its text and files came back to be sent again)", () => {
    const one = read([file({ uploadId: "u1" })]);
    for (const state of ["sending", "unknown", "held"] as const)
      expect([state, goesOnWith({ ...base, read: one, outgoing: [sending(state)] })]).toEqual([state, false]);
    expect(goesOnWith({ ...base, read: one, outgoing: [sending("refused")] })).toBe(true);
    expect(goesOnWith({ ...base, read: one, outgoing: [sending("sending", "other")] })).toBe(true);
  });
});

/** The account's lists of the last target made (#376 U3 I3-4: its reads go there; the cache is theirs). */
let lists: FileLists;
/** A target over fakes: `files`/`messages` answer each read in turn (a function may hold or throw). */
function target(o: {
  files: (() => Promise<readonly UploadedFile[]>)[];
  messages?: () => Promise<boolean>;
  mine?: string[];
  underWay?: () => string[];
  outgoing?: Outgoing[];
  held?: string[];
  qc?: QueryClient;
}) {
  const forgot = vi.fn();
  const written: (readonly UploadedFile[])[] = [];
  lists = new FileLists({
    read: async () => {
      const next = o.files.shift();
      if (!next) throw new Error("no more reads");
      return next();
    },
    write: (id, list) => {
      written.push(list);
      o.qc?.setQueryData(["files", id], list);
    },
  });
  const deps: TargetDeps = {
    lists,
    readHasMessages: o.messages ?? (async () => false),
    uploads: {
      newChatUploads: () => new Set(o.mine ?? ["u1"]),
      list: () => (o.underWay?.() ?? []).map((uploadId) => ({ uploadId, state: "sending" }) as BigEntry),
      forgetNewChat: forgot,
    },
    outgoing: () => o.outgoing ?? [],
    held: () => new Set(o.held ?? []),
    isDeleted: () => false,
    closed: () => false,
    retryMs: 5,
  };
  return { t: new NewChatTarget(C, deps), forgot, written };
}
const until = async (ok: () => boolean) => vi.waitFor(() => expect(ok()).toBe(true), { timeout: 2000 });
function held<T>(value: T) {
  let go!: () => void;
  const gate = new Promise<void>((r) => (go = r));
  return { read: async () => (await gate, value), go };
}

describe("NewChatTarget — one read decides; breaks are read again; only the newest read lands", () => {
  it("a read failing for a break (the network, 503, 429) is read again — never 'no'; then its unsent file: goes on", async () => {
    let n = 0;
    const { t } = target({
      files: [
        async () => {
          n++;
          throw new TypeError("Failed to fetch");
        },
        async () => {
          n++;
          throw new ApiError(503, "unknown");
        },
        async () => {
          n++;
          throw new ApiError(429, "rate_limited");
        },
        async () => (n++, [file({ uploadId: "u1" })]),
      ],
    });
    expect(t.state.kind).toBe("reading");
    t.open();
    await until(() => t.state.kind === "goesOn");
    expect(n).toBe(4);
  });

  it("gone (404) or refused (400): its own conversation, and no new chat goes on with that one any more", async () => {
    for (const e of [new ApiError(404, "not_found"), new ApiError(400, "invalid_request")]) {
      const { t, forgot } = target({
        files: [
          async () => {
            throw e;
          },
        ],
      });
      t.open();
      await until(() => t.state.kind === "own");
      expect(forgot).toHaveBeenCalledWith(C);
    }
  });

  it("an upload under way when the read was asked for that finished before it came (its file not in the list yet): still goes on", async () => {
    let underWay = ["u1"];
    const { t } = target({
      files: [
        async () => {
          underWay = [];
          return [];
        },
      ],
      underWay: () => underWay,
    });
    t.open();
    await until(() => t.state.kind !== "reading");
    expect(t.state.kind).toBe("goesOn");
  });

  it("a first read answered after a newer one (a real QueryClient): it changes neither the state nor the cache — and a list read of the page on its way from before never lands after the newer list", async () => {
    const qc = new QueryClient();
    const old = held<readonly UploadedFile[]>([file({ uploadId: "u1" })]);
    const sent = [file({ uploadId: "u1", messageId: "m1" })];
    const { t } = target({ files: [old.read, async () => sent], qc });
    t.open();
    // The page's own read of the list, started before (it would bring the old list).
    const page = held<readonly UploadedFile[]>([file({ uploadId: "u1" })]);
    void qc
      .fetchQuery({ queryKey: ["files", C], queryFn: ({ signal }) => lists.read(C, signal, page.read) })
      .catch(() => {});
    // A newer read answers first (a file's, right before its upload): sent from another tab — this screen's own one.
    expect(await t.forFiles()).toEqual({ goesOn: false });
    expect(t.state.kind).toBe("own");
    expect(qc.getQueryData(["files", C])).toEqual(sent);
    old.go();
    page.go();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.state.kind).toBe("own");
    expect(qc.getQueryData(["files", C])).toEqual(sent);
  });

  it("a first read answered after a newer one went on with the conversation (a real QueryClient): neither its list nor its verdict lands", async () => {
    const qc = new QueryClient();
    const f1 = file({ uploadId: "u1" });
    const f2 = file({ uploadId: "u2", id: "f-u2" });
    const old = held<readonly UploadedFile[]>([f1]);
    const { t } = target({ files: [old.read, async () => [f1, f2]], mine: ["u1", "u2"], qc });
    t.open();
    expect(await t.forFiles()).toEqual({ goesOn: true, list: [f1, f2] });
    old.go();
    await new Promise((r) => setTimeout(r, 20));
    expect([t.state, lists.latest(C)]).toEqual([{ kind: "goesOn", conversationId: C }, [f1, f2]]);
    expect(qc.getQueryData(["files", C])).toEqual([f1, f2]);
  });

  it("a send's read answered after the screen is gone (it was not cut): the view and the new chat stay as they were — the account's list takes the newer read", async () => {
    const f1 = file({ uploadId: "u1" });
    const r = held<readonly UploadedFile[]>([{ ...f1, messageId: "m1" }]);
    const { t, forgot, written } = target({ files: [async () => [f1], r.read] });
    t.open();
    await until(() => t.state.kind === "goesOn");
    const send = t.forSend([f1.id], [f1.id]);
    t.close();
    r.go();
    expect(await send).toEqual({ drop: [f1.id] });
    expect([t.state.kind, written.length]).toEqual(["goesOn", 2]);
    expect(forgot).not.toHaveBeenCalled();
  });

  it("a read that ends after the screen is gone changes nothing of the view (and gives nothing up) — the account's list takes it", async () => {
    const r = held<readonly UploadedFile[]>([]);
    const { t, forgot, written } = target({ files: [r.read] });
    t.open();
    t.close();
    r.go();
    await new Promise((x) => setTimeout(x, 20));
    expect(t.state.kind).toBe("reading");
    expect(forgot).not.toHaveBeenCalled();
    expect(written).toEqual([[]]);
  });
});

describe("NewChatTarget — the first send and the first file read it again", () => {
  const opened = async (o: Parameters<typeof target>[0]) => {
    const made = target(o);
    made.t.open();
    await until(() => made.t.state.kind !== "reading");
    return made;
  };

  it("the send's file sent elsewhere, or removed: nothing is sent — that file's chip is to go; never another target", async () => {
    const f1 = file({ uploadId: "u1" });
    for (const [what, list, messages] of [
      ["sent", [{ ...f1, messageId: "m1" }], true],
      ["removed", [], false],
    ] as const) {
      const { t } = await opened({
        files: [async () => [f1], async () => list],
        messages: (() => {
          let k = 0;
          return async () => k++ > 0 && messages;
        })(),
      });
      expect(t.state.kind).toBe("goesOn");
      expect([what, await t.forSend([f1.id], [f1.id])]).toEqual([what, { drop: [f1.id] }]);
    }
  });

  it("one of two files of the send removed elsewhere, the other still there (it still goes on): nothing is sent — that one's chip is to go", async () => {
    const f1 = file({ uploadId: "u1" });
    const f2 = file({ uploadId: "u2", id: "f-u2" });
    const { t } = await opened({ files: [async () => [f1, f2], async () => [f2]], mine: ["u1", "u2"] });
    expect(await t.forSend([f1.id, f2.id], [f1.id, f2.id])).toEqual({ drop: [f1.id] });
    expect([t.state, lists.latest(C)]).toEqual([{ kind: "goesOn", conversationId: C }, [f2]]);
  });

  it("an unsent file there that the composer does not show: nothing is sent (no text alone while files are found)", async () => {
    const f1 = file({ uploadId: "u1" });
    const f2 = file({ uploadId: "u2", id: "f-other" });
    const { t } = await opened({ files: [async () => [f1], async () => [f1, f2]] });
    expect(await t.forSend([f1.id], [f1.id])).toEqual({ drop: [] });
    expect([t.state, lists.latest(C)]).toEqual([{ kind: "goesOn", conversationId: C }, [f1, f2]]);
  });

  it("the pair holding: 'go' — read again at every send until one is queued (`sent`), then fixed (no further reads); refused before its request, read again", async () => {
    const f1 = file({ uploadId: "u1" });
    let reads = 0;
    const { t } = await opened({
      files: Array.from({ length: 4 }, () => async () => (reads++, [f1])),
    });
    reads = 0;
    // Not queued (an edit meanwhile): the next send reads again.
    expect(await t.forSend([f1.id], [f1.id])).toBe("go");
    expect(await t.forSend([f1.id], [f1.id])).toBe("go");
    expect(reads).toBe(2);
    t.sent();
    expect(await t.forSend([f1.id], [f1.id])).toBe("go");
    expect(await t.forFiles()).toEqual({ goesOn: true, list: [f1] });
    expect(reads).toBe(2);
    t.sendRefused();
    expect(await t.forSend([f1.id], [f1.id])).toBe("go");
    expect(reads).toBe(3);
  });

  it("files of a message on its way (a refused one in the tray) are not missing from a send — and never sent by it", async () => {
    const f1 = file({ uploadId: "u1" });
    const { t } = await opened({
      files: [async () => [f1], async () => [f1], async () => []],
      held: [f1.id],
    });
    expect(await t.forSend([], [])).toBe("go");
    // Removed elsewhere meanwhile: it is not sent (it is no longer unsent there) — a send that has it stops.
    expect(await t.forSend([f1.id], [])).toEqual({ drop: [f1.id] });
  });

  it("the first file: the same conversation if it still holds (decided: no further reads), its own if it changed", async () => {
    const f1 = file({ uploadId: "u1" });
    const same = await opened({ files: [async () => [f1], async () => [f1]] });
    expect(same.t.unsettled).toBe(true);
    expect(await same.t.forFiles()).toEqual({ goesOn: true, list: [f1] });
    expect(same.t.unsettled).toBe(false);
    expect(await same.t.forFiles()).toEqual({ goesOn: true, list: [f1] });
    const changed = await opened({ files: [async () => [f1], async () => [{ ...f1, messageId: "m1" }]] });
    expect(await changed.t.forFiles()).toEqual({ goesOn: false });
    expect(changed.t.state.kind).toBe("own");
  });
});

describe("NewChatTarget — each state's lifetime (#376 review 4)", () => {
  it("files picked together: one read decides for all of them", async () => {
    const f1 = file({ uploadId: "u1" });
    let reads = 0;
    const r = held<readonly UploadedFile[]>([f1]);
    const { t } = target({ files: [async () => [f1], async () => (reads++, r.read())] });
    t.open();
    await until(() => t.state.kind === "goesOn");
    const all = [t.forFiles(), t.forFiles(), t.forFiles()];
    r.go();
    expect(await Promise.all(all)).toEqual(Array(3).fill({ goesOn: true, list: [f1] }));
    expect(reads).toBe(1);
  });

  it("pinned (this screen's file went there): the first send still reads — goes on without anything else of the new chat left, but never after a message from another tab", async () => {
    const f1 = file({ uploadId: "u1" });
    const mine = file({ uploadId: "mine", id: "f-mine" });
    const { t } = await (async () => {
      const made = target({
        files: [async () => [f1], async () => [f1], async () => [mine], async () => [mine]],
        messages: (() => {
          let k = 0;
          return async () => k++ >= 3;
        })(),
      });
      made.t.open();
      await until(() => made.t.state.kind !== "reading");
      return made;
    })();
    expect(await t.forFiles()).toEqual({ goesOn: true, list: [f1] });
    // Its big upload's file removed elsewhere, nothing else of the new chat left: still this screen's conversation.
    expect(await t.forSend([mine.id], [mine.id])).toBe("go");
    // A text sent there from another tab: its own conversation — nothing of that one is sent.
    expect(await t.forSend([mine.id], [mine.id])).toEqual({ drop: [] });
    expect(t.state.kind).toBe("own");
    expect(await t.forFiles()).toEqual({ goesOn: false });
  });

  it("a file's read answered after the screen is gone: decided by that read (another tab wrote there: its own) — never by the view as it was; the state is that decision (#376 U3 review 2: a screen back starts from it)", async () => {
    const f1 = file({ uploadId: "u1" });
    const r = held<readonly UploadedFile[]>([f1]);
    const { t } = target({
      files: [async () => [f1], r.read],
      messages: (() => {
        let k = 0;
        return async () => k++ > 0;
      })(),
    });
    t.open();
    await until(() => t.state.kind === "goesOn");
    const where = t.forFiles();
    t.close();
    r.go();
    expect(await where).toEqual({ goesOn: false });
    expect(t.state.kind).toBe("own");
  });

  it.each([
    ["refused", false, "own"],
    ["refused", true, "own"],
    ["open again", false, "goesOn"],
    ["open again", true, "goesOn"],
  ] as const)(
    "the conversation closed to this account while its messages are read (#499): the files listed before that decide nothing — read again, %s (an upload under way: %s): %s",
    async (then, underWay, decided) => {
      const m = held(false);
      const again = vi.fn(async () => {
        if (then === "refused") throw new ApiError(403, "forbidden");
        return [file({ id: "F9", uploadId: "u1" })];
      });
      const { t } = target({
        files: [async () => [file({ uploadId: "u1" })], again],
        messages: m.read,
        underWay: () => (underWay ? ["u1"] : []),
      });
      t.open();
      await until(() => lists.latest(C) !== undefined);
      lists.drop(C);
      m.go();
      await until(() => t.state.kind !== "reading");
      expect([again.mock.calls.length, t.state.kind]).toEqual([1, decided]);
      if (decided === "goesOn") expect(lists.latest(C)!.map((f) => f.id)).toEqual(["F9"]);
    },
  );

  it("a file's read answered after a newer one applied (a send's check: a message there now): the newer view decides — its own", async () => {
    const f1 = file({ uploadId: "u1" });
    const r = held<readonly UploadedFile[]>([f1]);
    let k = 0;
    const { t } = target({
      files: [async () => [f1], r.read, async () => [f1]],
      messages: async () => k++ >= 2,
    });
    t.open();
    await until(() => t.state.kind === "goesOn");
    const where = t.forFiles();
    expect(await t.forSend([f1.id], [f1.id])).toEqual({ drop: [] });
    expect(t.state.kind).toBe("own");
    r.go();
    expect(await where).toEqual({ goesOn: false });
  });

  it("a send's read failing for a break after the screen is gone is not read again (nothing was stored); a file's goes on", async () => {
    const f1 = file({ uploadId: "u1" });
    let reads = 0;
    const fail = async (): Promise<readonly UploadedFile[]> => {
      reads++;
      throw new TypeError("Failed to fetch");
    };
    const { t } = target({ files: [async () => [f1], fail, fail, async () => (reads++, [f1])] });
    t.open();
    await until(() => t.state.kind === "goesOn");
    const send = t.forSend([f1.id], [f1.id]);
    t.close();
    expect(await send).toEqual({ drop: [] });
    expect(reads).toBe(1);
    expect(await t.forFiles()).toEqual({ goesOn: true, list: [f1] });
    expect(reads).toBe(3);
  });

  it("closed and opened again (React's StrictMode): the new lifetime's read is applied", async () => {
    const f1 = file({ uploadId: "u1" });
    const first = held<readonly UploadedFile[]>([]);
    const { t } = target({ files: [first.read, async () => [f1]] });
    t.open();
    t.close();
    t.open();
    await until(() => t.state.kind === "goesOn");
    first.go();
    await new Promise((x) => setTimeout(x, 20));
    expect([t.state, lists.latest(C)]).toEqual([{ kind: "goesOn", conversationId: C }, [f1]]);
  });

  it("the page's read started after the target's and answered first stays in the cache (a real QueryClient)", async () => {
    const qc = new QueryClient();
    const f1 = file({ uploadId: "u1" });
    const f2 = file({ uploadId: "u2", id: "f-u2" });
    const older = held<readonly UploadedFile[]>([f1]);
    const { t } = target({ files: [async () => [f1], older.read, async () => [f1, f2]], qc });
    t.open();
    await until(() => t.state.kind === "goesOn");
    const send = t.forSend([f1.id], [f1.id]);
    await qc.fetchQuery({ queryKey: ["files", C], queryFn: ({ signal }) => lists.read(C, signal) });
    expect(qc.getQueryData(["files", C])).toEqual([f1, f2]);
    older.go();
    await send;
    expect(qc.getQueryData(["files", C])).toEqual([f1, f2]);
  });
});

describe("U3 — the newest list decides (#376 U3 I3-4)", () => {
  it("U3 ⑦ a send's read answered after a newer page read that shows its file removed: decided on the newer list — that file is dropped, nothing goes", async () => {
    const f1 = file({ uploadId: "u1" });
    const old = held<readonly UploadedFile[]>([f1]);
    const { t } = target({ files: [async () => [f1], old.read, async () => []] });
    t.open();
    await until(() => t.state.kind === "goesOn");
    const send = t.forSend([f1.id], [f1.id]);
    await lists.read(C);
    old.go();
    expect(await send).toEqual({ drop: [f1.id] });
  });
});
