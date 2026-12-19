import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { UploadedFile } from "@agentlee/shared";
import { ApiError } from "../src/api.js";
import type { BigEntry } from "../src/chat/big-upload.js";
import {
  goesOnWith,
  NewChatTarget,
  writeFilesList,
  type TargetDeps,
  type TargetRead,
} from "../src/chat/new-chat-target.js";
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

/** A target over fakes: `files`/`messages` answer each read in turn (a function may hold or throw). */
function target(o: {
  files: (() => Promise<readonly UploadedFile[]>)[];
  messages?: () => Promise<boolean>;
  mine?: string[];
  underWay?: () => string[];
  outgoing?: Outgoing[];
  qc?: QueryClient;
}) {
  const forgot = vi.fn();
  const written: (readonly UploadedFile[])[] = [];
  const deps: TargetDeps = {
    readFiles: async () => {
      const next = o.files.shift();
      if (!next) throw new Error("no more reads");
      return next();
    },
    readHasMessages: o.messages ?? (async () => false),
    uploads: {
      newChatUploads: () => new Set(o.mine ?? ["u1"]),
      list: () => (o.underWay?.() ?? []).map((uploadId) => ({ uploadId, state: "sending" }) as BigEntry),
      forgetNewChat: forgot,
    },
    outgoing: () => o.outgoing ?? [],
    isDeleted: () => false,
    closed: () => false,
    writeList: (id, list) => {
      written.push(list);
      if (o.qc) writeFilesList(o.qc, id, list);
    },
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
    void qc.fetchQuery({ queryKey: ["files", C], queryFn: page.read }).catch(() => {});
    // A newer read answers first (a file's, right before its upload): sent from another tab — this screen's own one.
    expect(await t.forUpload()).toBe("own");
    expect(t.state.kind).toBe("own");
    expect(qc.getQueryData(["files", C])).toEqual(sent);
    old.go();
    page.go();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.state.kind).toBe("own");
    expect(qc.getQueryData(["files", C])).toEqual(sent);
  });

  it("a read that ends after the screen is gone changes nothing (and gives nothing up)", async () => {
    const r = held<readonly UploadedFile[]>([]);
    const { t, forgot, written } = target({ files: [r.read] });
    t.open();
    t.close();
    r.go();
    await new Promise((x) => setTimeout(x, 20));
    expect(t.state.kind).toBe("reading");
    expect(forgot).not.toHaveBeenCalled();
    expect(written).toEqual([]);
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
      expect(t.fixed).toBe(false);
    }
  });

  it("one of two files of the send removed elsewhere, the other still there (it still goes on): nothing is sent — that one's chip is to go", async () => {
    const f1 = file({ uploadId: "u1" });
    const f2 = file({ uploadId: "u2", id: "f-u2" });
    const { t } = await opened({ files: [async () => [f1, f2], async () => [f2]], mine: ["u1", "u2"] });
    expect(await t.forSend([f1.id, f2.id], [f1.id, f2.id])).toEqual({ drop: [f1.id] });
    expect(t.state).toEqual({ kind: "goesOn", conversationId: C, list: [f2] });
    expect(t.fixed).toBe(false);
  });

  it("an unsent file there that the composer does not show: nothing is sent (no text alone while files are found)", async () => {
    const f1 = file({ uploadId: "u1" });
    const f2 = file({ uploadId: "u2", id: "f-other" });
    const { t } = await opened({ files: [async () => [f1], async () => [f1, f2]] });
    expect(await t.forSend([f1.id], [f1.id])).toEqual({ drop: [] });
    expect(t.state).toEqual({ kind: "goesOn", conversationId: C, list: [f1, f2] });
  });

  it("the pair holding: 'go', fixed from then on (no further reads)", async () => {
    const f1 = file({ uploadId: "u1" });
    const { t } = await opened({ files: [async () => [f1], async () => [f1]] });
    expect(await t.forSend([f1.id], [f1.id])).toBe("go");
    expect(t.fixed).toBe(true);
    expect(await t.forSend([f1.id], [f1.id])).toBe("go");
  });

  it("the first file: the same conversation if it still holds (fixed), its own if it changed", async () => {
    const f1 = file({ uploadId: "u1" });
    const same = await opened({ files: [async () => [f1], async () => [f1]] });
    expect(await same.t.forUpload()).toBe("goesOn");
    expect(same.t.fixed).toBe(true);
    const changed = await opened({ files: [async () => [f1], async () => [{ ...f1, messageId: "m1" }]] });
    expect(await changed.t.forUpload()).toBe("own");
    expect(changed.t.state.kind).toBe("own");
  });
});
