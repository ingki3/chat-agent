import { createElement as h, useLayoutEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_LIMITS, type BigUploadState, type FileExtract, type UploadedFile } from "@agentlee/shared";
import {
  ApiError,
  BIG_EXPIRED_TEXT,
  BIG_QUEUED_TEXT,
  BIG_RESTARTED_TEXT,
  BIG_WAITING_TEXT,
  errorText,
  files,
  ResponseReadError,
  TOO_MANY_FILES_TEXT,
} from "../src/api.js";
import { AttachmentChips, chipName, useAttachments, type Attachment } from "../src/chat/Attachments.js";
import {
  BIG_TIMING,
  BigUploads,
  BigUploadsContext,
  FileLists,
  isBreak,
  hearName,
  progressOf,
  shownName,
  type BigDeps,
} from "../src/chat/big-upload.js";
import { FakeWindow, stage } from "./helpers/fake-page.js";

/**
 * Big uploads in the page (#376 spec v2 C3·C4·C5·C7): the account's uploads send a file over 50 MB in pieces, one file
 * at a time; a break is sent again (at once when the browser is online again, else after a while) from where the
 * server is; a refusal is not; the chip follows its upload, in a composer mounted again too (Q5 A). The server is a
 * fake whose answers the test scripts; its piece size is the test's.
 */

type Call = {
  what: "start" | "piece" | "finish";
  uploadId: string;
  seq?: number;
  account?: string | undefined;
};

/** A scripted server: `fail` says what the next calls of a kind do instead; `hold` and `holdNext` keep a piece until opened. */
function fakeServer(o: { boot?: string; piece?: number } = {}) {
  const piece = o.piece ?? 10;
  const calls: Call[] = [];
  const held = new Map<string, number>();
  const totals = new Map<string, number>();
  const fail: Partial<Record<Call["what"], (() => unknown)[]>> = {};
  const gates: Record<string, Promise<void>> = {};
  /** What `holdNext` holds of the next upload to start. */
  let next: { seq: number; gate: Promise<void> } | undefined;
  /** The conversations' files as the server lists them (`list`, read right before a big upload starts). */
  const listed = new Map<string, UploadedFile[]>();
  let lists = 0;
  const failing = (what: Call["what"]) => fail[what]?.shift();
  const aborted = (signal: AbortSignal | undefined) =>
    new Promise<never>((_, reject) =>
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
        once: true,
      }),
    );
  const api: BigDeps["api"] = {
    list: async (conversationId) => {
      lists++;
      return listed.get(conversationId) ?? [];
    },
    startBig: async (_c, body, account) => {
      calls.push({ what: "start", uploadId: body.uploadId, account });
      const f = failing("start");
      if (f) throw f();
      totals.set(body.uploadId, body.bytes);
      if (next) gates[`${body.uploadId}:${next.seq}`] = next.gate;
      next = undefined;
      const state: BigUploadState = {
        pieceBytes: piece,
        pieces: Math.ceil(body.bytes / piece),
        received: held.get(body.uploadId) ?? 0,
        boot: o.boot ?? "boot-1",
      };
      return state;
    },
    putPiece: async (_c, uploadId, seq, _blob, _sha, account, signal) => {
      calls.push({ what: "piece", uploadId, seq, account });
      const gate = gates[`${uploadId}:${seq}`];
      if (gate) await Promise.race([gate, aborted(signal)]);
      const f = failing("piece");
      if (f) throw f();
      // In order, as the server takes them: all it holds is up to this piece's end.
      held.set(uploadId, Math.max(held.get(uploadId) ?? 0, Math.min(seq * piece, totals.get(uploadId)!)));
      return { received: held.get(uploadId)! };
    },
    finishBig: async (conversationId, uploadId, account) => {
      calls.push({ what: "finish", uploadId, account });
      const f = failing("finish");
      if (f) throw f();
      return {
        id: `file-${uploadId.slice(0, 8)}`,
        conversationId,
        messageId: null,
        uploadId,
        name: "서버가 정한 이름.m4a",
        kind: "m4a",
        mediaType: "audio/mp4",
        bytes: held.get(uploadId) ?? 0,
        createdAt: 1,
      } satisfies UploadedFile;
    },
  };
  /** Holds piece `seq` of `uploadId` until the returned function is called. */
  const hold = (uploadId: string, seq: number) => {
    let open!: () => void;
    gates[`${uploadId}:${seq}`] = new Promise<void>((r) => (open = r));
    return () => open();
  };
  /** The same for the next upload to start: asked before its file is added, so the piece cannot have gone by. */
  const holdNext = (seq: number) => {
    let open!: () => void;
    next = { seq, gate: new Promise<void>((r) => (open = r)) };
    return () => open();
  };
  return { api, calls, fail, hold, holdNext, listed, lists: () => lists };
}

const audio = (bytes: number, name = "녹음.m4a") =>
  new File([new Uint8Array(bytes)], name, { type: "audio/mp4" });
const clock = { t: 1_000_000 };
const QUICK = { ...BIG_TIMING, retryMs: 20 };
function uploads(server: { api: BigDeps["api"] }, o: { win?: FakeWindow; timing?: typeof BIG_TIMING } = {}) {
  const win = o.win ?? new FakeWindow();
  const b = new BigUploads("user-1", {
    api: server.api,
    window: win as unknown as BigDeps["window"],
    now: () => clock.t,
    timing: o.timing ?? QUICK,
  });
  return { b, win };
}
const until = (fn: () => boolean) =>
  vi.waitFor(() => expect(fn()).toBe(true), { timeout: 5000, interval: 5 });
const entry = (b: BigUploads, id: string) => b.list().find((e) => e.uploadId === id);
const B = async () => "B";
const seqs = (server: ReturnType<typeof fakeServer>, uploadId: string) =>
  server.calls.filter((c) => c.what === "piece" && c.uploadId === uploadId).map((c) => c.seq);

describe("the uploads of an account (#376)", () => {
  it("one file at a time, in order, every piece once; the server's count is the progress; the account on every request", async () => {
    const server = fakeServer();
    const { b } = uploads(server);
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    b.add({ uploadId: "u2", file: audio(15), conversation: B, fromNewChat: false });
    expect(entry(b, "u2")?.state).toBe("queued");
    await until(() => entry(b, "u2")?.state === "done");
    expect(server.calls.map((c) => `${c.uploadId}:${c.what}${c.seq ?? ""}`)).toEqual([
      "u1:start",
      "u1:piece1",
      "u1:piece2",
      "u1:piece3",
      "u1:finish",
      "u2:start",
      "u2:piece1",
      "u2:piece2",
      "u2:finish",
    ]);
    expect(new Set(server.calls.map((c) => c.account))).toEqual(new Set(["user-1"]));
    expect(entry(b, "u1")).toMatchObject({
      state: "done",
      received: 25,
      file: { name: "서버가 정한 이름.m4a" },
    });
  });

  it("a break: waiting, then sent again at once when the browser is online — the same piece, none skipped", async () => {
    const server = fakeServer();
    server.fail.piece = [() => new TypeError("Failed to fetch")];
    // Retries a minute apart: only `online` can send it again within the test.
    const { b, win } = uploads(server, { timing: { ...BIG_TIMING, retryMs: 60_000 } });
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    await until(() => entry(b, "u1")?.waiting === true);
    win.dispatchEvent(new Event("online"));
    await until(() => entry(b, "u1")?.state === "done");
    expect(seqs(server, "u1")).toEqual([1, 1, 2, 3]);
  });

  it("offline cuts the request under way; it goes on from where the server is", async () => {
    const server = fakeServer();
    const open = server.hold("u1", 2);
    const { b, win } = uploads(server);
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    await until(() => seqs(server, "u1").includes(2));
    win.dispatchEvent(new Event("offline"));
    await until(() => entry(b, "u1")?.waiting === true);
    open();
    win.dispatchEvent(new Event("online"));
    await until(() => entry(b, "u1")?.state === "done");
    expect(entry(b, "u1")?.received).toBe(25);
    expect(seqs(server, "u1").filter((s) => s === 1)).toHaveLength(1);
  });

  it("the start's answer lost, a proxy's 502, the server stopping: sent again", async () => {
    const server = fakeServer();
    server.fail.start = [() => new TypeError("Failed to fetch")];
    server.fail.finish = [() => new ApiError(502, "unknown"), () => new ApiError(503, "shutting_down")];
    const { b } = uploads(server);
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    await until(() => entry(b, "u1")?.state === "done");
    expect(server.calls.map((c) => c.what).filter((w) => w !== "piece")).toEqual([
      "start",
      "start",
      "finish",
      "finish",
      "finish",
    ]);
  });

  it("a refusal is final — the server's room, its own failure, a size, too many: the chip says why, no second try", async () => {
    for (const refusal of [
      new ApiError(507, "upload_disk_full", { error: "upload_disk_full" }),
      new ApiError(500, "upload_failed", { error: "upload_failed" }),
      new ApiError(413, "file_too_large", { error: "file_too_large" }),
      new ApiError(429, "too_many_uploads", { error: "too_many_uploads" }),
    ]) {
      const server = fakeServer();
      server.fail.piece = [() => refusal];
      const { b } = uploads(server);
      b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
      await until(() => entry(b, "u1")?.state === "failed");
      expect(entry(b, "u1")?.error).toBe(errorText(refusal));
      expect(seqs(server, "u1")).toEqual([1]);
    }
  });

  it("an unknown upload: the same server — its time ran out; another server — it restarted", async () => {
    for (const [boot, words] of [
      ["boot-1", BIG_EXPIRED_TEXT],
      ["boot-2", BIG_RESTARTED_TEXT],
    ] as const) {
      const server = fakeServer({ boot: "boot-1" });
      server.fail.piece = [() => new ApiError(404, "upload_not_found", { error: "upload_not_found", boot })];
      const { b } = uploads(server);
      b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
      await until(() => entry(b, "u1")?.state === "failed");
      expect(entry(b, "u1")?.error).toBe(words);
    }
  });

  it("a piece's breaks that never end: asked for past the hour (the server may have it), failed after two, with the time's words", async () => {
    const server = fakeServer();
    server.fail.piece = Array.from({ length: 10_000 }, () => () => new TypeError("Failed to fetch"));
    const { b } = uploads(server);
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    await until(() => entry(b, "u1")?.waiting === true);
    clock.t += BIG_TIMING.keepMs * 2;
    const asked = seqs(server, "u1").length;
    await until(() => seqs(server, "u1").length > asked + 1 || entry(b, "u1")?.state === "failed");
    expect(entry(b, "u1")).toMatchObject({ state: "sending", waiting: true });
    clock.t += 1;
    await until(() => entry(b, "u1")?.state === "failed");
    expect(entry(b, "u1")?.error).toBe(BIG_EXPIRED_TEXT);
  });

  it("✕ (cancel): the request under way is cut, nothing more of it is sent, the next one goes; close stops all", async () => {
    const server = fakeServer();
    const open = server.hold("u1", 2);
    const hold2 = server.hold("u2", 2);
    const { b } = uploads(server);
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    b.add({ uploadId: "u2", file: audio(25), conversation: B, fromNewChat: false });
    await until(() => seqs(server, "u1").includes(2));
    b.cancel("u1");
    expect(entry(b, "u1")).toBeUndefined();
    open();
    await until(() => seqs(server, "u2").includes(2));
    b.close();
    hold2();
    await new Promise((r) => setTimeout(r, 50));
    expect(seqs(server, "u1")).toEqual([1, 2]);
    expect(seqs(server, "u2")).toEqual([1, 2]);
    expect(server.calls.filter((c) => c.what === "finish")).toEqual([]);
    expect(b.list()).toEqual([]);
  });

  it("leaving the page while an upload is under way: the browser asks — only then", async () => {
    const server = fakeServer();
    const win = new FakeWindow();
    const added = vi.spyOn(win, "addEventListener");
    const removed = vi.spyOn(win, "removeEventListener");
    const leaves = (calls: unknown[][]) => calls.filter((c) => c[0] === "beforeunload").length;
    const { b } = uploads(server, { win });
    expect(leaves(added.mock.calls)).toBe(0);
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    expect(leaves(added.mock.calls)).toBe(1);
    const leave = new Event("beforeunload", { cancelable: true });
    win.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    await until(() => entry(b, "u1")?.state === "done");
    expect(leaves(removed.mock.calls)).toBe(1);
    const after = new Event("beforeunload", { cancelable: true });
    win.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  it("started on a new-chat screen: its conversation is known at once and offered to the next new-chat screen until a send", async () => {
    const server = fakeServer();
    const open = server.hold("u0", 1);
    const { b } = uploads(server);
    b.add({ uploadId: "u0", file: audio(25), conversation: async () => "OTHER", fromNewChat: false });
    // Waiting its turn behind u0 — its conversation is known all the same.
    b.add({ uploadId: "u1", file: audio(5), conversation: async () => "NEW", fromNewChat: true });
    await until(() => b.newChatConversation() === "NEW");
    expect(entry(b, "u1")).toMatchObject({ conversationId: "NEW", state: "queued" });
    b.forgetNewChat("OTHER");
    expect(b.newChatConversation()).toBe("NEW");
    b.forgetNewChat("NEW");
    expect(b.newChatConversation()).toBeUndefined();
    open();
    b.close();
  });

  it("a new chat goes on with that conversation only while one of its big uploads is under way or unsent: not after the last ✕, a failure, a removal or a send", async () => {
    const server = fakeServer();
    server.fail.piece = [() => new ApiError(507, "upload_disk_full", { error: "upload_disk_full" })];
    const { b } = uploads(server);
    const NEW = async () => "NEW";
    // A failure: nothing of it was stored.
    b.add({ uploadId: "f1", file: audio(25), conversation: NEW, fromNewChat: true });
    await until(() => entry(b, "f1")?.state === "failed");
    expect(b.newChatConversation()).toBeUndefined();
    // Two under way, both taken out (✕): the last one ends it.
    const open = server.hold("c1", 1);
    b.add({ uploadId: "c1", file: audio(25), conversation: NEW, fromNewChat: true });
    b.add({ uploadId: "c2", file: audio(25), conversation: NEW, fromNewChat: true });
    await until(() => b.newChatConversation() === "NEW");
    b.cancel("c1");
    expect(b.newChatConversation()).toBe("NEW");
    b.cancel("c2");
    expect(b.newChatConversation()).toBeUndefined();
    open();
    // Done, its chip taken by the composer: still unsent there — until its chip's ✕ (removal) …
    b.add({ uploadId: "d1", file: audio(25), conversation: NEW, fromNewChat: true });
    await until(() => entry(b, "d1")?.state === "done");
    b.take("d1");
    expect(b.newChatConversation()).toBe("NEW");
    b.discard("d1");
    expect(b.newChatConversation()).toBeUndefined();
    // … or a send to it.
    b.add({ uploadId: "s1", file: audio(25), conversation: NEW, fromNewChat: true });
    await until(() => entry(b, "s1")?.state === "done");
    expect(b.newChatConversation()).toBe("NEW");
    b.forgetNewChat("NEW");
    expect(b.newChatConversation()).toBeUndefined();
    // Not a new chat's upload: never.
    b.add({ uploadId: "o1", file: audio(25), conversation: NEW, fromNewChat: false });
    await until(() => entry(b, "o1")?.state === "done");
    expect(b.newChatConversation()).toBeUndefined();
  });

  it("progress is whole percents, rounded down, multiplied before divided: 232 MB of 400 MB is 58 (never 57.99…)", () => {
    const MB = 1024 * 1024;
    expect(progressOf(29 * 8 * MB, 400 * MB)).toBe(58);
    expect(((29 * 8 * MB) / (400 * MB)) * 100).toBeLessThan(58);
    // Every whole percent of a 400 MB file is that percent; a byte less is one less; the whole file is 100.
    for (let pct = 1; pct <= 100; pct++) {
      const at = (400 * MB * pct) / 100;
      expect(progressOf(at, 400 * MB)).toBe(pct);
      expect(progressOf(at - 1, 400 * MB)).toBe(pct - 1);
    }
    expect(progressOf(0, 400 * MB)).toBe(0);
    expect(progressOf(0, 0)).toBe(0);
  });

  it("closed, then opened again (React's StrictMode runs an effect's cleanup once first): it works as new", async () => {
    const server = fakeServer();
    server.fail.piece = [() => new TypeError("Failed to fetch")];
    const { b, win } = uploads(server, { timing: { ...BIG_TIMING, retryMs: 60_000 } });
    b.close();
    b.add({ uploadId: "u0", file: audio(5), conversation: B, fromNewChat: false });
    expect(b.list()).toEqual([]);
    b.open();
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    await until(() => entry(b, "u1")?.waiting === true);
    // Its window is heard again: online sends it at once.
    win.dispatchEvent(new Event("online"));
    await until(() => entry(b, "u1")?.state === "done");
    expect(server.calls.filter((c) => c.uploadId === "u0")).toEqual([]);
  });

  it("what is a break: no answer, our deadline, a proxy's page, the server stopping — never a refusal", () => {
    expect(isBreak(new TypeError("Failed to fetch"))).toBe(true);
    expect(isBreak(new DOMException("aborted", "AbortError"))).toBe(true);
    expect(isBreak(new ApiError(502, "unknown"))).toBe(true);
    expect(isBreak(new ApiError(524, "unknown"))).toBe(true);
    expect(isBreak(new ApiError(503, "shutting_down"))).toBe(true);
    expect(isBreak(new ResponseReadError("json", "match"))).toBe(true);
    expect(isBreak(new ResponseReadError("schema", "mismatch"))).toBe(false);
    for (const [status, code] of [
      [500, "upload_failed"],
      [507, "upload_disk_full"],
      [413, "file_too_large"],
      [409, "upload_cancelled"],
      [404, "upload_not_found"],
      [410, "upload_expired"],
      [401, "unauthenticated"],
      [409, "account_mismatch"],
    ] as const)
      expect(isBreak(new ApiError(status, code))).toBe(false);
  });
});

// ---- the composer's chips (Q5 A) ----

/** Over 50 MB: two pieces of the fake server's 32 MiB. */
const BIG = FILE_LIMITS.bytes + 1024;
const PIECE32 = 32 * 1024 * 1024;
const now: {
  items: Attachment[];
  add: (p: Iterable<File>, folders?: number) => void;
  remove: (k: string) => void;
  drop: (ids: readonly string[]) => void;
  settled: () => boolean;
  restore: (back: readonly Attachment[]) => void;
  reconcile: () => Promise<void>;
  /** The file ids a send would carry. */
  ready: readonly string[];
} = {
  items: [],
  add: () => {},
  remove: () => {},
  drop: () => {},
  settled: () => false,
  restore: () => {},
  reconcile: async () => {},
  ready: [],
};
/** The composer's list: undefined while not read yet (#376 review 3). */
let listed: UploadedFile[] | undefined = [];
/** The conversation the composer shows (a new chat that stops going on with it: undefined). */
let shown: string | undefined = "B";
/**
 * The new chat's conversation still to be decided (#376 review 4): files wait for `conversation` and a fresh read of
 * its list — none: the list given counts.
 */
let undecided: (() => boolean) | undefined;
/** The page's list of B read again — as the page reads it, through the account's lists (#376 U3 I3-4). */
async function reread(b: BigUploads, list: UploadedFile[]) {
  listed = list;
  await b.lists.read("B", undefined, async () => list);
}
function Composer() {
  const a = useAttachments(B, listed, undefined, undefined, { conversationId: shown, undecided });
  useLayoutEffect(() => {
    now.items = a.items;
    now.add = a.add;
    now.remove = a.remove;
    now.drop = a.drop;
    now.settled = a.settled;
    now.restore = a.restore;
    now.reconcile = a.reconcile;
    now.ready = a.ready;
  });
  return null;
}
let page: ReturnType<typeof stage> | undefined;
/** The composer on a page of its own, with the account's uploads `b` — once it has rendered. */
async function open(b: BigUploads) {
  const client = new QueryClient();
  page = stage(() =>
    h(QueryClientProvider, { client }, h(BigUploadsContext.Provider, { value: b }, h(Composer))),
  );
  await settle();
}
/** Until the composer holds still. */
async function settle() {
  let before = "";
  for (let i = 0; i < 40; i++) {
    await page!.caughtUp();
    const state = JSON.stringify(now.items.map((x) => [x.status, x.phase, x.progress, x.file?.id]));
    if (state === before) return;
    before = state;
  }
}
const html = () => renderToStaticMarkup(h(AttachmentChips, { items: now.items, onRemove: () => {} }));
/** Until the composer's first chip is like this, and holds still. */
const chipIs = async (fn: (a: Attachment | undefined) => boolean) => {
  await until(() => fn(now.items[0]));
  await settle();
};

describe("the composer's chip follows its big upload (#376 Q5 A)", () => {
  beforeEach(() => {
    listed = [];
    shown = "B";
    Object.assign(now, { items: [], add: () => {}, remove: () => {}, drop: () => {}, settled: () => false });
    vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as unknown as FileExtract);
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined);
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });

  it("over 50 MB: '나눠 보내는 중 n%' as the server takes its pieces, then the server's name — never the name as picked", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    await open(b);
    const secret = `sk-ant-WEBNAMESECRET-${"q".repeat(24)}`;
    const go = server.holdNext(2);
    now.add([audio(BIG, `회의-${secret}.m4a`)]);
    await settle();
    const uploadId = now.items[0]!.uploadId!;
    await until(() => seqs(server, uploadId).includes(2));
    await chipIs((a) => a?.progress === 63);
    expect(now.items).toHaveLength(1);
    expect(now.items[0]).toMatchObject({ status: "uploading", big: true, phase: "sending" });
    expect(html()).toContain("나눠 보내는 중 63%");
    expect(html()).not.toContain(secret);
    expect(chipName(now.items[0]!)).toBe("M4A 파일");
    go();
    await chipIs((a) => a?.status === "done");
    expect(now.items).toHaveLength(1);
    expect(now.items[0]!.file?.name).toBe("서버가 정한 이름.m4a");
    expect(html()).not.toContain(secret);
    expect(b.list()).toEqual([]);
  });

  it("50 MB and less: one request, as before — not the account's uploads", async () => {
    const server = fakeServer();
    const { b } = uploads(server);
    const upload = vi.spyOn(files, "upload").mockImplementation(async (_c, picked, uploadId) => ({
      id: "small",
      conversationId: "B",
      messageId: null,
      uploadId,
      name: picked.name,
      kind: "m4a",
      mediaType: "audio/mp4",
      bytes: picked.size,
      createdAt: 1,
    }));
    await open(b);
    now.add([audio(FILE_LIMITS.bytes)]);
    await chipIs((a) => a?.status === "done");
    expect(upload).toHaveBeenCalledTimes(1);
    expect(server.calls).toEqual([]);
  });

  it("mounted again while it goes (another screen and back): its chip and progress are back, then one done chip", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    await open(b);
    const go = server.holdNext(2);
    now.add([audio(BIG)]);
    await settle();
    const uploadId = now.items[0]!.uploadId!;
    await until(() => seqs(server, uploadId).includes(2));
    page!.unmount();
    now.items = [];
    await open(b);
    await chipIs((a) => a?.progress === 63);
    expect(now.items).toHaveLength(1);
    expect(now.items[0]).toMatchObject({ status: "uploading", uploadId, big: true });
    go();
    await chipIs((a) => a?.status === "done");
    // The list read afterwards holds the stored file: still one chip.
    listed = [{ ...now.items[0]!.file! }];
    await settle();
    expect(now.items).toHaveLength(1);
  });

  it("finished while no composer was there: back as a done chip, also when the list holds it already", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    b.add({ uploadId: "u-away", file: audio(BIG), conversation: B, fromNewChat: false });
    await until(() => entry(b, "u-away")?.state === "done");
    listed = [{ ...entry(b, "u-away")!.file! }];
    await open(b);
    await settle();
    expect(now.items.map((a) => [a.status, a.file?.uploadId])).toEqual([["done", "u-away"]]);
    expect(b.list()).toEqual([]);
  });

  it("finished while no composer was there and sent meanwhile from another tab: no chip — the list says it went (now, or when read again)", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    for (const when of ["now", "read again"] as const) {
      const uploadId = `u-${when}`;
      b.add({ uploadId, file: audio(BIG), conversation: B, fromNewChat: true });
      await until(() => entry(b, uploadId)?.state === "done");
      const sentThere = { ...entry(b, uploadId)!.file!, messageId: "m-other-tab" };
      // The list as this composer has it when it mounts: already read again (now), or from before the send.
      if (when === "now") await reread(b, [sentThere]);
      else listed = [];
      await open(b);
      if (when === "read again") {
        await reread(b, [sentThere]);
        await settle();
      }
      expect([when, now.items]).toEqual([when, []]);
      expect(b.list()).toEqual([]);
      // Nor does a new chat go on with that conversation for it.
      expect(b.newChatConversation()).toBeUndefined();
      page!.unmount();
      page = undefined;
    }
  });

  it("waiting its turn, and waiting after a break: said on the chips", async () => {
    const server = fakeServer({ piece: PIECE32 });
    server.fail.piece = [() => new TypeError("Failed to fetch")];
    const { b } = uploads(server, { timing: { ...BIG_TIMING, retryMs: 60_000 } });
    await open(b);
    now.add([audio(BIG), audio(BIG)]);
    await until(() => b.list().some((e) => e.waiting));
    await settle();
    expect(now.items.map((a) => a.phase)).toEqual(["waiting", "queued"]);
    expect(html()).toContain(BIG_WAITING_TEXT);
    expect(html()).toContain(BIG_QUEUED_TEXT);
    b.close();
  });

  it("✕ on it: the account's upload stops and the server is told by its upload id", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    await open(b);
    const go = server.holdNext(2);
    now.add([audio(BIG)]);
    await settle();
    const uploadId = now.items[0]!.uploadId!;
    await until(() => seqs(server, uploadId).includes(2));
    now.remove(now.items[0]!.key);
    await settle();
    expect(now.items).toEqual([]);
    // By its upload id, saying the account that started it (#308: another session's is refused).
    expect(files.cancelUpload).toHaveBeenCalledWith(uploadId, "user-1");
    go();
    await new Promise((r) => setTimeout(r, 50));
    expect(server.calls.filter((c) => c.what === "finish")).toEqual([]);
    expect(b.list()).toEqual([]);
  });

  it("refused: a failed chip with the server's words, no second try", async () => {
    const server = fakeServer({ piece: PIECE32 });
    server.fail.piece = [() => new ApiError(507, "upload_disk_full", { error: "upload_disk_full" })];
    const { b } = uploads(server);
    await open(b);
    now.add([audio(BIG)]);
    await chipIs((a) => a?.status === "failed");
    expect(now.items[0]!.error).toBe(errorText(new ApiError(507, "upload_disk_full")));
    expect(server.calls.filter((c) => c.what === "piece")).toHaveLength(1);
    expect(b.list()).toEqual([]);
  });
});

// ---- Review 2 of #376: restoring a new chat's conversation — one rule (`goesOn`), and chips matched by upload.

const row = (o: Partial<UploadedFile> & { uploadId: string | null }): UploadedFile => ({
  id: `f-${o.uploadId ?? "x"}`,
  conversationId: "NEW",
  messageId: null,
  name: "녹음.m4a",
  kind: "m4a",
  mediaType: "audio/mp4",
  bytes: BIG,
  createdAt: 1,
  ...o,
});

describe("restored chips are matched by their upload (#376 review 2)", () => {
  beforeEach(() => {
    listed = [];
    shown = "B";
    Object.assign(now, { items: [], add: () => {}, remove: () => {}, drop: () => {}, settled: () => false });
    vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as unknown as FileExtract);
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });

  it("a big file restored from an unsent list (no `big` on its chip), then sent from another tab: its chip goes and a new chat no longer goes on for it", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    b.add({ uploadId: "r1", file: audio(BIG), conversation: B, fromNewChat: true });
    await until(() => entry(b, "r1")?.state === "done");
    const stored = { ...entry(b, "r1")!.file! };
    // Taken by a composer before (its chip went with it): only the list brings it back now.
    b.take("r1");
    expect(b.newChatConversation()).toBe("B");
    listed = [stored];
    await open(b);
    expect(now.items.map((a) => [a.status, a.file?.uploadId, a.big])).toEqual([["done", "r1", undefined]]);
    await reread(b, [{ ...stored, messageId: "m-other-tab" }]);
    await settle();
    expect(now.items).toEqual([]);
    expect(b.newChatConversation()).toBeUndefined();
  });

  it("a new chat that stops going on with its conversation: the files restored from that conversation's list go from its composer too", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    // An unsent file of conversation B, restored from its list.
    listed = [row({ uploadId: "z1", id: "f-z1", conversationId: "B" })];
    await open(b);
    expect(now.items.map((a) => [a.status, a.file?.id])).toEqual([["done", "f-z1"]]);
    // The screen stops going on with B: neither its list nor its conversation any more.
    listed = [];
    shown = undefined;
    await settle();
    expect(now.items).toEqual([]);
  });

  it("a failed big upload brought in for a conversation the composer no longer shows: its chip goes too", async () => {
    const server = fakeServer({ piece: PIECE32 });
    server.fail.start = [() => new ApiError(507, "upload_disk_full")];
    const { b } = uploads(server);
    b.add({ uploadId: "f1", file: audio(BIG), conversation: B, fromNewChat: true });
    await until(() => entry(b, "f1")?.state === "failed");
    await open(b);
    expect(now.items.map((a) => [a.status, a.file])).toEqual([["failed", undefined]]);
    shown = undefined;
    await settle();
    expect(now.items).toEqual([]);
  });

  it("chips brought in for a conversation the composer no longer shows (a new chat that does not go on): gone from it, their upload goes on", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    b.add({ uploadId: "w1", file: audio(BIG), conversation: B, fromNewChat: true });
    const go = server.hold("w1", 2);
    await until(() => seqs(server, "w1").includes(2));
    await open(b);
    expect(now.items.map((a) => a.uploadId)).toEqual(["w1"]);
    shown = undefined;
    await settle();
    expect(now.items).toEqual([]);
    expect(entry(b, "w1")?.state).toBe("sending");
    go();
    await until(() => entry(b, "w1")?.state === "done");
  });
});

// ---- Review 3 of #376: places counted on a list that is read; the start reads them again ----

/** `n` files of conversation B (sent or not, they hold places). */
const many = (n: number): UploadedFile[] =>
  Array.from({ length: n }, (_, k) =>
    row({ uploadId: `x${k}`, id: `f-x${k}`, conversationId: "B", messageId: "m" }),
  );

describe("places: counted on a list that is read, and again right before a big upload starts (#376 review 3)", () => {
  beforeEach(() => {
    listed = [];
    shown = "B";
    Object.assign(now, { items: [], add: () => {}, remove: () => {}, drop: () => {}, settled: () => false });
    vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as unknown as FileExtract);
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });

  it("a big upload that waited its turn while the places filled: read right before its start — none left: it fails with the places' text, nothing of it is sent", async () => {
    const server = fakeServer({ piece: PIECE32 });
    server.listed.set("B", many(20));
    const { b } = uploads(server);
    b.add({ uploadId: "s1", file: audio(BIG), conversation: B, fromNewChat: false });
    await until(() => entry(b, "s1")?.state === "failed");
    expect(entry(b, "s1")?.error).toBe(TOO_MANY_FILES_TEXT);
    expect(server.calls.filter((c) => c.what === "start")).toEqual([]);
    // One place left: it is this one's (counted once).
    server.listed.set("B", many(19));
    b.add({ uploadId: "s2", file: audio(BIG), conversation: B, fromNewChat: false });
    await until(() => entry(b, "s2")?.state === "done");
    expect(server.calls.filter((c) => c.what === "start").map((c) => c.uploadId)).toEqual(["s2"]);
    b.close();
  });

  it("a big file waiting its turn (another under way there) in a conversation with no place left: refused at once — the places' words, nothing of it sent (#376 review 4)", async () => {
    const server = fakeServer({ piece: PIECE32 });
    server.listed.set("B", many(19));
    const { b } = uploads(server);
    b.add({ uploadId: "w1", file: audio(BIG), conversation: B, fromNewChat: false });
    const go = server.hold("w1", 2);
    await until(() => seqs(server, "w1").includes(2));
    b.add({ uploadId: "w2", file: audio(BIG), conversation: B, fromNewChat: false });
    await until(() => entry(b, "w2")?.state === "failed");
    expect([entry(b, "w2")?.error, entry(b, "w1")?.state]).toEqual([TOO_MANY_FILES_TEXT, "sending"]);
    go();
    await until(() => entry(b, "w1")?.state === "done");
    expect(server.calls.filter((c) => c.what === "start").map((c) => c.uploadId)).toEqual(["w1"]);
    b.close();
  });

  it("control: one place left for it — it waits its turn and goes", async () => {
    const server = fakeServer({ piece: PIECE32 });
    server.listed.set("B", many(18));
    const { b } = uploads(server);
    b.add({ uploadId: "w1", file: audio(BIG), conversation: B, fromNewChat: false });
    const go = server.hold("w1", 2);
    await until(() => seqs(server, "w1").includes(2));
    b.add({ uploadId: "w2", file: audio(BIG), conversation: B, fromNewChat: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(entry(b, "w2")?.state).toBe("queued");
    go();
    await until(() => entry(b, "w2")?.state === "done");
    b.close();
  });

  it("a big file picked before the list is read: the account's uploads hold it from the pick (#376 review 4) — its places counted right before its start: full, the places' text, nothing of it sent", async () => {
    const server = fakeServer({ piece: PIECE32 });
    server.listed.set("B", many(20));
    const { b } = uploads(server);
    listed = undefined;
    await open(b);
    expect(now.settled()).toBe(false);
    now.add([audio(BIG)]);
    expect(b.list()).toHaveLength(1);
    await until(() => now.items[0]?.status === "failed");
    await settle();
    expect(now.items.map((a) => [a.status, a.error])).toEqual([["failed", TOO_MANY_FILES_TEXT]]);
    expect(server.calls.filter((c) => c.what === "start")).toEqual([]);
    b.close();
  });

  it("a big file picked before the list is read, room there: it goes as any big upload does — whatever the list then says", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    listed = undefined;
    await open(b);
    now.add([audio(BIG)]);
    await until(() => now.items[0]?.status === "done");
    expect(server.calls.filter((c) => c.what === "start")).toHaveLength(1);
    b.close();
  });

  it("another file picked before the list is read waits for a read of it (a waiting chip, no upload; leaving the page meanwhile, the browser does not ask — #376 U3 ⑥) — counted on it: full, the places' text (#376 review 4)", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    let give!: (v: UploadedFile[]) => void;
    const read = vi.spyOn(files, "list").mockReturnValue(new Promise((r) => (give = r)));
    const upload = vi.spyOn(files, "upload");
    listed = undefined;
    await open(b);
    now.add([new File(["x"], "a.txt")]);
    await settle();
    expect(now.items.map((a) => a.status)).toEqual(["uploading"]);
    const leave = new Event("beforeunload", { cancelable: true });
    page!.win.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(false);
    give(many(20));
    await until(() => now.items[0]?.status === "failed");
    expect(now.items.map((a) => [a.status, a.error])).toEqual([["failed", TOO_MANY_FILES_TEXT]]);
    expect(read.mock.calls).toEqual([["B"]]);
    expect(upload).not.toHaveBeenCalled();
    const after = new Event("beforeunload", { cancelable: true });
    page!.win.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
    b.close();
  });

  it("the new chat's conversation still to be decided: a file is counted on its fresh read (one read for it); a folder dropped alone reads nothing", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    const read = vi.spyOn(files, "list").mockImplementation(async () => many(20));
    undecided = () => true;
    const upload = vi.spyOn(files, "upload");
    try {
      await open(b);
      now.add([], 1);
      await settle();
      expect([read.mock.calls.length, now.items.map((a) => a.status)]).toEqual([0, ["failed"]]);
      now.add([new File(["x"], "a.txt")]);
      await until(() => now.items.length === 2 && now.items[1]!.status === "failed");
      expect([read.mock.calls.length, now.items[1]!.error]).toEqual([1, TOO_MANY_FILES_TEXT]);
      expect(upload).not.toHaveBeenCalled();
    } finally {
      undecided = undefined;
      b.close();
    }
  });

  it("…taken out (✕) while it waits: never uploaded", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    let give!: (v: UploadedFile[]) => void;
    vi.spyOn(files, "list").mockReturnValue(new Promise((r) => (give = r)));
    const upload = vi.spyOn(files, "upload");
    listed = undefined;
    await open(b);
    now.add([new File(["x"], "a.txt")]);
    await settle();
    now.remove(now.items[0]!.key);
    await settle();
    give([]);
    await new Promise((r) => setTimeout(r, 50));
    expect(upload).not.toHaveBeenCalled();
    expect(now.items).toEqual([]);
    b.close();
  });

  it("…room there: it is uploaded — the composer gone meanwhile or not (#376 review 4)", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    let give!: (v: UploadedFile[]) => void;
    vi.spyOn(files, "list").mockReturnValue(new Promise((r) => (give = r)));
    const upload = vi
      .spyOn(files, "upload")
      .mockImplementation(async (id: string, _f: File, uploadId: string) =>
        row({ uploadId, id: "f-small", conversationId: id, name: "a.txt", kind: "txt" }),
      );
    listed = undefined;
    await open(b);
    now.add([new File(["x"], "a.txt")]);
    await settle();
    page!.unmount();
    give([]);
    await until(() => upload.mock.calls.length === 1);
    expect(upload.mock.calls[0]![0]).toBe("B");
    b.close();
  });

  it("`drop`: the chips of files no longer unsent in their conversation go, and their uploads no longer keep a new chat going", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    b.add({ uploadId: "d1", file: audio(BIG), conversation: B, fromNewChat: true });
    await until(() => entry(b, "d1")?.state === "done");
    const stored = { ...entry(b, "d1")!.file! };
    b.take("d1");
    listed = [stored];
    await open(b);
    expect(now.items.map((a) => a.file?.id)).toEqual([stored.id]);
    expect(b.newChatConversation()).toBe("B");
    now.drop([stored.id]);
    await settle();
    expect(now.items).toEqual([]);
    expect(b.newChatConversation()).toBeUndefined();
    b.close();
  });
});

// ---- Review 4 of #376: the start's own read of the list, and the start's refusals as the page says them ----

describe("a big upload's start (#376 review 4)", () => {
  /**
   * The read of the list right before a start (the one given a signal) that never answers, whatever its signal says
   * (#376 review 4) — the first one only; every other read answers at once.
   */
  const stalledList = () => {
    let stalled = false;
    return vi.fn<(conversationId: string, signal?: AbortSignal) => Promise<UploadedFile[]>>((...args) => {
      if (!args[1] || stalled) return Promise.resolve([]);
      stalled = true;
      return new Promise(() => {});
    });
  };
  const signalOf = (list: ReturnType<typeof stalledList>) =>
    list.mock.calls.find((c) => c[1] instanceof AbortSignal)?.[1];

  it("its read of the conversation's list stalled: its deadline cuts it (waiting to send again)", async () => {
    const list = stalledList();
    const api = { list, startBig: vi.fn(() => new Promise<never>(() => {})) } as unknown as BigDeps["api"];
    const b = new BigUploads("account", {
      api,
      window: undefined,
      timing: { ...BIG_TIMING, retryMs: 60_000, callMs: 20, pieceMs: 60_000, keepMs: 60 * 60_000 },
    });
    b.add({ uploadId: "one", file: audio(BIG), conversation: async () => "CA", fromNewChat: false });
    await until(() => entry(b, "one")?.waiting === true);
    b.close();
  });

  it("…offline cuts it (its signal too), and ✕ then lets the next file go at once", async () => {
    const list = stalledList();
    const startBig = vi.fn(() => new Promise<never>(() => {}));
    const api = { list, startBig } as unknown as BigDeps["api"];
    const win = new FakeWindow();
    const b = new BigUploads("account", {
      api,
      window: win as unknown as BigDeps["window"],
      timing: { ...BIG_TIMING, retryMs: 60_000, callMs: 60_000, pieceMs: 60_000, keepMs: 60 * 60_000 },
    });
    for (const uploadId of ["one", "two"])
      b.add({ uploadId, file: audio(BIG), conversation: async () => "CA", fromNewChat: false });
    await until(() => signalOf(list) !== undefined);
    win.dispatchEvent(new Event("offline"));
    await until(() => entry(b, "one")?.waiting === true);
    expect(signalOf(list)?.aborted).toBe(true);
    b.cancel("one");
    await until(() => startBig.mock.calls.length === 1);
    expect((startBig.mock.calls[0] as unknown[])[1]).toMatchObject({ uploadId: "two" });
    b.close();
  });

  it("refused at its start: each refusal in its own words, never sent again — three at a time, too many lately, the disk", async () => {
    for (const [status, code, words] of [
      [
        429,
        "too_many_uploads",
        "큰 파일은 한 번에 3개까지 올릴 수 있어요. 앞의 올리기가 끝난 뒤 다시 해 주세요.",
      ],
      [
        429,
        "too_many_recent_uploads",
        "큰 파일 올리기를 짧은 시간에 너무 많이 시작했어요. 몇 시간 뒤에 다시 올려 주세요.",
      ],
      [507, "upload_disk_full", "서버 저장 공간이 모자라 올리지 못했어요. 관리자에게 알려 주세요."],
    ] as const) {
      const startBig = vi.fn().mockRejectedValue(new ApiError(status, code, { error: code }));
      const api = { list: async () => [], startBig } as unknown as BigDeps["api"];
      const b = new BigUploads("account", { api, window: undefined });
      b.add({ uploadId: "s", file: audio(BIG), conversation: async () => "CA", fromNewChat: false });
      await until(() => entry(b, "s")?.state === "failed");
      expect([code, entry(b, "s")?.error, startBig.mock.calls.length]).toEqual([code, words, 1]);
      b.close();
    }
  });
});

// ---- #376 U3 (screen state, units-7): places, late answers, names, the account's cancel ----

const txt = (name = "a.txt") => new File(["x"], name);
const zipFile = () => new File(["PK"], "묶음.zip");
const stored = (id: string, uploadId: string, name = "a.txt") =>
  row({ id, uploadId, conversationId: "B", name, kind: "txt", mediaType: "text/plain", bytes: 1 });
function gate<T>() {
  let open!: (v: T) => void;
  const p = new Promise<T>((r) => (open = r));
  return { p, open };
}

describe("U3 — places counted once, by file id and by what is under way (I3-3)", () => {
  beforeEach(() => {
    listed = [];
    shown = "B";
    Object.assign(now, { items: [], add: () => {}, remove: () => {}, drop: () => {}, settled: () => false });
    vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as unknown as FileExtract);
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined);
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });

  it("U3 ⑤ the first file stored (its row in the list of 19) while its finish is answered: the next big file goes — counted once", async () => {
    const server = fakeServer({ piece: PIECE32 });
    server.listed.set("B", many(18));
    const fin = gate<void>();
    const finish = server.api.finishBig;
    server.api.finishBig = async (...a) => (await fin.p, finish(...a));
    const { b } = uploads(server);
    b.add({ uploadId: "s1", file: audio(BIG), conversation: B, fromNewChat: false });
    await until(() => entry(b, "s1")?.state === "finishing");
    server.listed.set("B", [...many(18), row({ uploadId: "s1", id: "file-s1", conversationId: "B" })]);
    b.add({ uploadId: "s2", file: audio(BIG), conversation: B, fromNewChat: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(entry(b, "s2")?.state).toBe("queued");
    fin.open();
    await until(() => entry(b, "s2")?.state === "done");
    b.close();
  });

  it("U3 ⑨ the list read (19), then a file stored from here: the next is refused with the places' words — no POST", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    const upload = vi
      .spyOn(files, "upload")
      .mockImplementation(async (_c: string, _f: File, uploadId: string) => stored("f-new", uploadId));
    listed = many(19);
    await open(b);
    now.add([txt()]);
    await until(() => now.items[0]?.status === "done");
    now.add([txt("b.txt")]);
    await settle();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(now.items.map((a) => a.error)).toEqual([undefined, TOO_MANY_FILES_TEXT]);
    b.close();
  });

  it("U3 ⑩ rows counted by file id: a file the agent made (no upload id) and each entry of a zip are one place each", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    const upload = vi
      .spyOn(files, "upload")
      .mockImplementation(async (_c: string, _f: File, uploadId: string) => stored("f-new", uploadId));
    listed = [
      ...many(16),
      stored("f-made", null as unknown as string),
      stored("f-z1", "z1:1"),
      stored("f-z2", "z1:2"),
    ];
    await open(b);
    now.add([txt()]);
    await until(() => now.items.some((a) => a.status === "done" && a.file?.id === "f-new"));
    now.add([txt("b.txt")]);
    await settle();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(now.items.at(-1)?.error).toBe(TOO_MANY_FILES_TEXT);
    b.close();
  });

  for (const what of ["zip", "text"] as const)
    it(`U3 ⑬ list 19, a ${what} of the same conversation under way (no row yet) from a composer left meanwhile: a big file picked in another is refused — the places' words, no start`, async () => {
      const server = fakeServer({ piece: PIECE32 });
      const { b } = uploads(server);
      const hold = gate<never>();
      vi.spyOn(files, "uploadZip").mockImplementation(() => hold.p);
      vi.spyOn(files, "upload").mockImplementation(() => hold.p);
      listed = many(19);
      await open(b);
      now.add([what === "zip" ? zipFile() : txt()]);
      await settle();
      expect(now.items.map((a) => a.status)).toEqual(["uploading"]);
      page!.unmount();
      await open(b);
      now.add([audio(BIG)]);
      await new Promise((r) => setTimeout(r, 50));
      await settle();
      expect(server.calls.filter((c) => c.what === "start")).toEqual([]);
      expect(now.items.map((a) => a.error)).toEqual([TOO_MANY_FILES_TEXT]);
      b.close();
    });
});

describe("U3 — a big file's wait for where it goes ends on ✕ (I3-2)", () => {
  it("U3 ② its conversation never told (a wait that does not stop by itself): ✕ ends it at once — the next file goes", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    b.add({ uploadId: "h1", file: audio(BIG), conversation: () => new Promise(() => {}), fromNewChat: true });
    b.add({ uploadId: "h2", file: audio(BIG), conversation: B, fromNewChat: false });
    await new Promise((r) => setTimeout(r, 30));
    expect(entry(b, "h2")?.state).toBe("queued");
    b.cancel("h1");
    await until(() => entry(b, "h2")?.state === "done");
    b.close();
  });
});

/** A second composer of conversation B on the same page (its own chips), beside `Composer`. */
const other: { items: Attachment[]; remove: (k: string) => void } = { items: [], remove: () => {} };
function Other() {
  const a = useAttachments(B, listed, undefined, undefined, { conversationId: shown });
  useLayoutEffect(() => {
    other.items = a.items;
    other.remove = a.remove;
  });
  return null;
}

describe("U3 — a cancelled upload's late answer is never taken (I3-3, the account's record)", () => {
  it("U3 ⑭ cancelled from another composer (its file restored there from a list) before its answer came: the composer that sent it shows no chip for it", async () => {
    vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as unknown as FileExtract);
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined);
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    const answer = gate<void>();
    vi.spyOn(files, "upload").mockImplementation(
      async (_c, _f, uploadId) => (await answer.p, stored("f-x", uploadId)),
    );
    listed = [];
    shown = "B";
    const client = new QueryClient();
    page = stage(() =>
      h(QueryClientProvider, { client }, h(BigUploadsContext.Provider, { value: b }, h(Composer), h(Other))),
    );
    await settle();
    now.add([txt()]);
    await settle();
    const uploadId = now.items[0]!.uploadId!;
    // Stored before its answer: another composer's list has it — restored there, and taken out (✕) there.
    listed = [stored("f-x", uploadId)];
    await settle();
    expect(other.items.map((a) => a.file?.id)).toEqual(["f-x"]);
    other.remove(other.items[0]!.key);
    await new Promise((r) => setTimeout(r, 10));
    listed = [];
    answer.open();
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    expect(now.items).toEqual([]);
    expect(other.items).toEqual([]);
    page?.unmount();
    page = undefined;
    b.close();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    listed = [];
    shown = "B";
    Object.assign(now, { items: [], add: () => {}, remove: () => {}, drop: () => {}, settled: () => false });
    vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as unknown as FileExtract);
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });

  for (const c of [
    { what: "text", first: "cancel", away: false },
    { what: "text", first: "answer", away: false },
    { what: "zip", first: "cancel", away: false },
    { what: "zip", first: "answer", away: false },
    { what: "text", first: "cancel", away: true },
    { what: "zip", first: "cancel", away: true },
  ] as const)
    it(`U3 ⑭ ${c.what} ✕, its cancel done, its stored answer late (${c.first} first${c.away ? ", the screen left and back" : ""}): no chip, its place free — the next file is sent`, async () => {
      const server = fakeServer({ piece: PIECE32 });
      const { b } = uploads(server);
      const answer = gate<void>();
      const cancel = gate<void>();
      vi.spyOn(files, "cancelUpload").mockImplementation(() => cancel.p);
      const zipped = vi.spyOn(files, "uploadZip").mockImplementation(async (_c, _f, uploadId) => {
        await answer.p;
        return { files: [stored("f-z", `${uploadId}:1`, "e.txt")], skipped: [] } as never;
      });
      const upload = vi.spyOn(files, "upload").mockImplementation(async (_c, _f, uploadId) => {
        await answer.p;
        return stored(`f-${upload.mock.calls.length}`, uploadId);
      });
      listed = many(19);
      await open(b);
      now.add([c.what === "zip" ? zipFile() : txt()]);
      await settle();
      now.remove(now.items[0]!.key);
      await settle();
      if (c.away) page!.unmount();
      if (c.first === "cancel") {
        cancel.open();
        await new Promise((r) => setTimeout(r, 10));
        answer.open();
      } else {
        answer.open();
        await new Promise((r) => setTimeout(r, 10));
        cancel.open();
      }
      await new Promise((r) => setTimeout(r, 20));
      if (c.away) await open(b);
      await settle();
      expect(now.items).toEqual([]);
      now.add([txt("next.txt")]);
      await until(() => upload.mock.calls.length === (c.what === "zip" ? 1 : 2));
      expect(zipped.mock.calls.length).toBe(c.what === "zip" ? 1 : 0);
      b.close();
    });
});

describe("U3 — names follow the newest list; the server's answers on the chips (I3-4, ⑰, ⑱)", () => {
  beforeEach(() => {
    listed = [];
    shown = "B";
    Object.assign(now, { items: [], add: () => {}, remove: () => {}, drop: () => {}, settled: () => false });
    vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as unknown as FileExtract);
    vi.spyOn(files, "cancelUpload").mockResolvedValue(undefined);
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });

  // The names as the server masks them: B masks what A does and more, C more again — not what decides (#376 U3 review
  // 6: time alone); the lists are read as the page reads them, through the account's lists, the server's list the same.
  it("U3 ⑯ a text: stored as A, the newer list names it B (masked since) → B; the list first (B), the stored answer late (A) → still B", async () => {
    const [A, B, C] = ["기록-원래-값.txt", "기록-[숨김]-값.txt", "기록-[숨김].txt"];
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    const answer = gate<void>();
    vi.spyOn(files, "upload").mockImplementation(
      async (_c, _f, uploadId) => (await answer.p, stored("f-n", uploadId, A)),
    );
    await open(b);
    now.add([txt()]);
    await settle();
    const uploadId = now.items[0]!.uploadId!;
    // The list read meanwhile holds it (the server stores before it answers), masked since: B.
    server.listed.set("B", [stored("f-n", uploadId, B)]);
    await reread(b, [stored("f-n", uploadId, B)]);
    await settle();
    // The answer (its request started before that list) names it A: not sure — the list read again says B.
    const asked = server.lists();
    answer.open();
    await until(() => now.items[0]?.status === "done");
    await settle();
    await until(() => server.lists() > asked);
    await settle();
    expect(now.items.map(chipName)).toEqual([B]);
    // …and the other way round: answered A, then a newer list names it C.
    server.listed.set("B", [stored("f-n", uploadId, C)]);
    await reread(b, [stored("f-n", uploadId, C)]);
    await settle();
    expect(now.items.map(chipName)).toEqual([C]);
    b.close();
  });

  it("U3 ⑯ a zip's entry, a big file, and chips given back after a refusal: the newest list's name for the same id", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    vi.spyOn(files, "uploadZip").mockImplementation(
      async (_c, _f, uploadId) =>
        ({ files: [stored("f-z", `${uploadId}:1`, "A1.txt")], skipped: [] }) as never,
    );
    await open(b);
    now.add([zipFile(), audio(BIG)]);
    await until(() => now.items.length === 2 && now.items.every((a) => a.status === "done"));
    const big = now.items.find((a) => a.big)!.file!;
    await reread(b, [stored("f-z", "z:1", "B1.txt"), { ...big, name: "B2.m4a" }]);
    await settle();
    expect(now.items.map(chipName).sort()).toEqual(["B1.txt", "B2.m4a"]);
    now.restore([
      { key: "back-1", name: "A3.txt", bytes: 1, status: "done", file: stored("f-back", "u-back", "A3.txt") },
    ]);
    await reread(b, [...listed!, stored("f-back", "u-back", "B3.txt")]);
    await settle();
    expect(now.items.map(chipName).sort()).toEqual(["B1.txt", "B2.m4a", "B3.txt"]);
    b.close();
  });

  it("U3 ⑰ a big file's row restored from the list (audio over 50 MB, its name without an extension): ✕ cancels it with the account", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const { b } = uploads(server);
    listed = [
      row({ uploadId: "ub", id: "f-ub", conversationId: "B", name: "녹음", kind: "m4a", bytes: BIG }),
    ];
    await open(b);
    expect(now.items.map((a) => a.file?.id)).toEqual(["f-ub"]);
    now.remove(now.items[0]!.key);
    await settle();
    expect(vi.mocked(files.cancelUpload).mock.calls).toEqual([["ub", "user-1"]]);
    b.close();
  });

  it("U3 ⑱ a piece answered 410 (sent again after its keep time, or a first piece over it): the chip says '오래 멈춰서…', it is not sent again, the next file goes", async () => {
    const server = fakeServer({ piece: PIECE32 });
    server.fail.piece = [() => new ApiError(410, "upload_expired")];
    const { b } = uploads(server);
    b.add({ uploadId: "e1", file: audio(BIG), conversation: B, fromNewChat: false });
    b.add({ uploadId: "e2", file: audio(BIG), conversation: B, fromNewChat: false });
    await until(() => entry(b, "e2")?.state === "done");
    expect([entry(b, "e1")?.state, entry(b, "e1")?.error]).toEqual(["failed", BIG_EXPIRED_TEXT]);
    expect(seqs(server, "e1")).toEqual([1]);
    b.close();
  });

  it("U3 ⑱ ✕, then its piece answered 409 upload_cancelled: no failed chip, no words — the next file goes", async () => {
    const server = fakeServer({ piece: PIECE32 });
    const late = gate<void>();
    const put = server.api.putPiece;
    server.api.putPiece = async (c, u, seq, blob, sha, account, signal) => {
      if (u !== "c1") return put(c, u, seq, blob, sha, account, signal);
      await late.p;
      throw new ApiError(409, "upload_cancelled");
    };
    const { b } = uploads(server);
    b.add({ uploadId: "c1", file: audio(BIG), conversation: B, fromNewChat: false });
    b.add({ uploadId: "c2", file: audio(BIG), conversation: B, fromNewChat: false });
    await until(() => server.calls.some((c) => c.what === "start" && c.uploadId === "c1"));
    await new Promise((r) => setTimeout(r, 10));
    b.cancel("c1");
    late.open();
    await until(() => entry(b, "c2")?.state === "done");
    expect(entry(b, "c1")).toBeUndefined();
    b.close();
  });
});

describe("U3 ⑮(b) — `reconcile` reads through the account's lists (I3-4)", () => {
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });

  it("U3 ⑮(b) a read of the list started before `reconcile`'s, answered after it: the newer list stays — the file it shows sent never comes back unsent, and no chip for it", async () => {
    const { b } = uploads(fakeServer({ piece: PIECE32 }));
    vi.spyOn(files, "extract").mockResolvedValue({ status: "ok", code: null } as unknown as FileExtract);
    shown = "B";
    undecided = undefined;
    const f = stored("f-r", "u-r");
    await reread(b, [f]);
    await open(b);
    expect(now.items.map((a) => a.file?.id)).toEqual(["f-r"]);
    // Another read of it on its way from before (the page's, say).
    const old = gate<UploadedFile[]>();
    const before = b.lists.read("B", undefined, () => old.p);
    // Sent from another tab meanwhile; a send refused for its files reconciles with the list as it is now.
    vi.spyOn(files, "list").mockResolvedValue([{ ...f, messageId: "m-r" }]);
    await now.reconcile();
    old.open([f]);
    await before;
    await settle();
    const r = [b.lists.latest("B")?.map((x) => x.messageId), now.items];
    b.close();
    expect(r).toEqual([["m-r"], []]);
  });
});

// #376 U3 review (r10): the reviewer's reproductions — what a conversation holds is the account's list's, from any
// composer (they failed on 605ccfb).
describe("U3 review — the account's list decides stored, removed, cancelled and sent", () => {
  beforeEach(() => {
    listed = [];
    shown = "B";
    undecided = undefined;
    vi.spyOn(files, "extract").mockResolvedValue({
      status: "ok",
      code: null,
    } as never);
  });
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });
  it("U3r P2-2 a zip's entry removed alone in another composer before the zip's answer: the answer brings it back neither to the list nor as a chip", async () => {
    const { b } = uploads(fakeServer());
    const gate1 = gate<void>();
    vi.spyOn(files, "remove").mockResolvedValue(undefined);
    vi.spyOn(files, "uploadZip").mockImplementation(async (_c, _f, u) => {
      await gate1.p;
      return {
        files: [stored("z1", u + ":1"), stored("z2", u + ":2")],
        skipped: [],
      } as never;
    });
    const client = new QueryClient();
    page = stage(() =>
      h(QueryClientProvider, { client }, h(BigUploadsContext.Provider, { value: b }, h(Composer), h(Other))),
    );
    await settle();
    now.add([zipFile()]);
    await settle();
    const u = now.items[0]!.uploadId!;
    listed = [stored("z1", u + ":1"), stored("z2", u + ":2")];
    await b.lists.read("B", undefined, async () => listed!);
    await settle();
    other.remove(other.items[0]!.key);
    await settle();
    expect(b.lists.latest("B")?.map((f) => f.id)).toEqual(["z2"]);
    listed = listed.slice(1);
    gate1.open();
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    const result = [b.lists.latest("B")?.map((f) => f.id), now.items.map((x) => x.file?.id)];
    b.close();
    expect(result).toEqual([["z2"], ["z2"]]);
  });
  it("U3r P2-3 a finish asked again answers 200 with its message after the list had it unsent: the list has it sent", async () => {
    const s = fakeServer({ piece: PIECE32 });
    const { b } = uploads(s);
    const f = s.api.finishBig;
    s.api.finishBig = async (...args) => {
      const old = await f(...args);
      await b.lists.read("B", undefined, async () => [old]);
      return { ...old, messageId: "sent" };
    };
    b.add({
      uploadId: "repeated",
      file: audio(1),
      conversation: B,
      fromNewChat: true,
    });
    await until(() => entry(b, "repeated")?.state === "done");
    const r = [entry(b, "repeated")?.file?.messageId, b.lists.latest("B")?.[0]?.messageId];
    b.close();
    expect(r).toEqual(["sent", "sent"]);
  });
  it("U3r P2-4 ✕ on a text, its cancel refused, then its upload's answer: it is stored — counted, the next one on 19 is refused", async () => {
    const { b } = uploads(fakeServer());
    const z = gate<void>();
    vi.spyOn(files, "cancelUpload").mockRejectedValue(new ApiError(409, "file_attached"));
    const up = vi.spyOn(files, "upload").mockImplementation(async (_c, _f, u) => (await z.p, stored("s", u)));
    listed = many(19);
    await b.lists.read("B", undefined, async () => listed!);
    await open(b);
    now.add([txt()]);
    await settle();
    now.remove(now.items[0]!.key);
    await settle();
    z.open();
    await new Promise((r) => setTimeout(r, 20));
    await settle();
    now.add([txt()]);
    await settle();
    b.close();
    expect(up).toHaveBeenCalledTimes(1);
  });

  it("U3r P1-8 a text picked while its known conversation's list is read, then a big file: the text keeps the last place (picked first) — the big file is refused, no start", async () => {
    const s = fakeServer({ piece: PIECE32 });
    s.listed.set("B", many(19));
    const { b } = uploads(s);
    listed = undefined;
    shown = "B";
    undecided = undefined;
    const read = gate<UploadedFile[]>();
    vi.spyOn(files, "list").mockImplementation(() => read.p);
    vi.spyOn(files, "upload").mockImplementation(() => new Promise(() => {}));
    const start = vi.spyOn(s.api, "startBig").mockImplementation(() => new Promise(() => {}));
    try {
      await open(b);
      now.add([txt()]);
      await settle();
      now.add([audio(BIG)]);
      await settle();
      read.open(many(19));
      await settle();
      await new Promise((r) => setTimeout(r, 20));
      expect([start.mock.calls.length, vi.mocked(files.upload).mock.calls.length]).toEqual([0, 1]);
    } finally {
      b.close();
      page?.unmount();
      page = undefined;
      vi.restoreAllMocks();
    }
  });
});
describe("U3 review 2 — a mixed pick counted in the order picked", () => {
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });
  for (const first of ["big", "text"])
    it(`U3r2 P2-1 a big file and a text picked together on 19 while the list is read, ${first} first: the one picked first takes the last place`, async () => {
      const s = fakeServer({ piece: PIECE32 });
      s.listed.set("B", many(19));
      const { b } = uploads(s);
      listed = undefined;
      shown = "B";
      undecided = undefined;
      const read = gate<UploadedFile[]>();
      vi.spyOn(files, "list").mockImplementation(() => read.p);
      const up = vi.spyOn(files, "upload").mockImplementation(() => new Promise(() => {}));
      const start = vi.spyOn(s.api, "startBig").mockImplementation(() => new Promise(() => {}));
      try {
        await open(b);
        now.add(first === "big" ? [audio(BIG), txt()] : [txt(), audio(BIG)]);
        await settle();
        read.open(many(19));
        await settle();
        await new Promise((r) => setTimeout(r, 30));
        expect([start.mock.calls.length, up.mock.calls.length]).toEqual(first === "big" ? [1, 0] : [0, 1]);
      } finally {
        b.close();
      }
    });
});
describe("U3 review 2 — a send carries files of the composer's conversation only", () => {
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });
  it("U3r2 P2-4 chips handed back with a file of another conversation (beside one of its own): a send carries its own only", async () => {
    const s = fakeServer({ piece: PIECE32 });
    const { b } = uploads(s);
    listed = [];
    shown = "B";
    try {
      await open(b);
      const mine = stored("f-b", "u-b");
      const other = { ...stored("f-c", "u-c"), conversationId: "C" };
      now.restore(
        [mine, other].map((file, i): Attachment => ({
          key: `back${i}`,
          name: file.name,
          bytes: 1,
          status: "done",
          file,
        })),
      );
      await settle();
      expect([now.items.length, now.ready]).toEqual([2, ["f-b"]]);
    } finally {
      b.close();
    }
  });
});

describe("U3r4–r6 — one name rule for a file, whichever name comes first (#376 U3 reviews 4–6)", () => {
  // Plain made-up names: the server's mask `[숨김]` stands where a secret was.
  const raw = "보고서-원래.m4a";
  const masked = "보고서-[숨김].m4a";
  const f = (name: string) => row({ uploadId: "u1", id: "F1", conversationId: "C", name });
  const lists = () => new FileLists({ read: async () => [] });

  it("an answer of a time not known, named otherwise than the list that named the file: its kind until a list read after it (#376 U3 review 6)", async () => {
    const l = lists();
    await l.read("C", undefined, async () => [f(raw)]);
    l.saved([f(masked)]);
    // Not by what it masks (review 6): which is newer is not known — none, the list and a message alike.
    expect([l.nameOf("F1"), l.latest("C")!.map((x) => x.name), l.nameWith("F1", raw)]).toEqual([
      undefined,
      ["M4A 파일"],
      undefined,
    ]);
    // A list read started after that answer came is the server's word then — even one named less masked (a registered
    // value taken out since).
    await l.read("C", undefined, async () => [f(raw)]);
    expect([l.nameOf("F1"), l.nameWith("F1", masked)]).toEqual([raw, raw]);
    // Numbered (a finish asked again, started after that list came): its name, at once.
    l.saved([f(masked)], l.tick());
    expect([l.nameOf("F1"), l.nameWith("F1", raw)]).toEqual([masked, masked]);
  });

  it("two names as masked, not the same, from an answer and a list: none shown until a list read after both", async () => {
    const l = lists();
    await l.read("C", undefined, async () => [f("가-[숨김]-1.m4a")]);
    l.saved([f("가-[숨김]-2.m4a")]);
    expect([l.nameOf("F1"), l.nameWith("F1", "가-[숨김]-1.m4a"), l.latest("C")!.map((x) => x.name)]).toEqual([
      undefined,
      undefined,
      ["M4A 파일"],
    ]);
    await l.read("C", undefined, async () => [f("가-[숨김]-2.m4a")]);
    expect(l.nameOf("F1")).toBe("가-[숨김]-2.m4a");
  });

  it("a message's file the account never had: the message's own name", () => {
    expect(lists().nameWith("F9", raw)).toBe(raw);
  });
});

describe("U3r6 — a file's name by time alone; another name whose time proves nothing: its kind, the list read again (#376 U3 review 6)", () => {
  // Made-up names as the server writes them: A, B, C were three values side by side; `[숨김]` where it masked. The
  // server may name a file more masked or less (a chain of masks, a value taken out): no name says which is newer.
  const R = "[숨김]";
  const chain = ["ABC.m4a", `${R}B${R}.m4a`, `${R}.m4a`];
  const onePlus = ["AB.m4a", `${R}B.m4a`, `Kc${R}.m4a`];
  const at = (name: string, from: number, to: number) => ({ name, from, to });
  const f = (name: string) => row({ uploadId: "u1", id: "F1", conversationId: "C", name });
  const settle = (name: string, from = 1, to = 2) => hearName(undefined, at(name, from, to)).state;
  /** The lists of conversation C: a list read again answers once `now` gives the server's name (never before). */
  const account = () => {
    const asked: string[] = [];
    let now!: (name: string) => void;
    const answer = new Promise<string>((r) => (now = r));
    const l = new FileLists({
      read: async (c) => {
        asked.push(c);
        return [f(await answer)];
      },
    });
    return { l, asked, now };
  };
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it("a first name: settled and shown, whatever its time (a message's too)", () => {
    expect([shownName(settle(chain[1]!)), shownName(settle(chain[1]!, 0, 3)), shownName(undefined)]).toEqual([
      chain[1],
      chain[1],
      undefined,
    ]);
  });

  // Every ordered pair of two names of each set, every time the second may have: the same rule whatever they say.
  const pairs = [
    [0, 1],
    [1, 0],
    [1, 2],
    [2, 1],
    [0, 2],
    [2, 0],
  ] as const;
  const times = [
    // Started after the first name came: the server's newest word — it settles.
    { when: "started after the first came", from: 3, to: 4, shown: "b", recheck: false },
    // Started before the first came (after its request started): which is newer is not known.
    { when: "overlapping the first", from: 2, to: 4, shown: undefined, recheck: true },
    // Started before the request of the first: a name never heard — not known either (it may have reached the server last).
    { when: "started before the first's request", from: 1, to: 4, shown: undefined, recheck: true },
    // A message's name, an answer numbered nowhere.
    { when: "of a time not known", from: 0, to: 4, shown: undefined, recheck: true },
  ] as const;
  for (const names of [chain, onePlus])
    for (const [i, j] of pairs)
      for (const t of times)
        it(`hearName: ${names[i]} settled, then ${names[j]} ${t.when}`, () => {
          const first = settle(names[i]!, 1.5, 2.5);
          const { state, recheck } = hearName(first, at(names[j]!, t.from, t.to));
          expect([shownName(state), recheck, state.unsure]).toEqual([
            t.shown === "b" ? names[j] : undefined,
            t.recheck,
            t.recheck,
          ]);
          // Settled: the first is old (never reopens it); not sure: both kept, the first still the one settled.
          if (t.shown === "b") expect([state.old.has(names[i]!), state.at]).toEqual([true, t.from]);
          else expect([state.name, state.at, state.old.size]).toEqual([names[i], 1.5, 0]);
        });

  it("hearName: an old request, a name settled against or the settled one — dropped; the same name overlapping — taken in", () => {
    // A settled, then B by a list started after it: A is old.
    const s = hearName(settle(chain[0]!, 1, 2), at(chain[1]!, 5, 6)).state;
    for (const h of [at(chain[0]!, 3, 7), at(chain[1]!, 3, 7), at(chain[0]!, 0, 7), at(chain[1]!, 0, 7)])
      expect(hearName(s, h)).toEqual({ state: s, recheck: false });
    // The settled name from a request overlapping its own: still settled, its time taken in (a later list must start
    // after it to settle another name).
    const same = hearName(s, at(chain[1]!, 5.5, 8));
    expect([shownName(same.state), same.recheck, same.state.last]).toEqual([chain[1], false, 8]);
    expect(shownName(hearName(same.state, at(chain[2]!, 7, 9)).state)).toBeUndefined();
    expect(shownName(hearName(same.state, at(chain[2]!, 9, 10)).state)).toBe(chain[2]);
  });

  it("hearName: not sure until a request started after every name came; then the names before are old", () => {
    const unsure = hearName(settle(chain[0]!, 1, 2), at(chain[1]!, 0, 3)).state;
    // The same message's name heard again while not sure: dropped — its time not taken in, no list read again.
    expect(hearName(unsure, at(chain[1]!, 0, 3.5))).toEqual({ state: unsure, recheck: false });
    // While not sure: the settled name again overlapping, or a third name — still not sure, the list asked for again.
    for (const h of [at(chain[0]!, 2.5, 4), at(chain[2]!, 2.5, 4)])
      expect([shownName(hearName(unsure, h).state), hearName(unsure, h).recheck]).toEqual([undefined, true]);
    // A request started before the message's name came does not settle it; one started after does.
    expect(shownName(hearName(unsure, at(chain[1]!, 2.5, 4)).state)).toBeUndefined();
    const settled = hearName(unsure, at(chain[0]!, 4, 5)).state;
    expect([shownName(settled), [...settled.old], settled.unsure]).toEqual([chain[0], [chain[1]], false]);
    // The message's name heard again (the same message drawn again): dropped.
    expect(hearName(settled, at(chain[1]!, 0, 6))).toEqual({ state: settled, recheck: false });
  });

  // Every order in which three list reads started together come back: none of their names shown (their times overlap),
  // the list read again — its name, the server's now, settles it.
  const perms = <T>(xs: readonly T[]): T[][] =>
    xs.length <= 1
      ? [[...xs]]
      : xs.flatMap((x, i) => perms(xs.filter((_, k) => k !== i)).map((p) => [x, ...p]));
  for (const names of [chain, onePlus])
    for (const arrival of perms([0, 1, 2]))
      it(`three reads started together, names ${names.join(" ")} come back in the order ${arrival.join("")}`, async () => {
        const { l, asked, now } = account();
        const gates = names.map(() => {
          let open!: () => void;
          const p = new Promise<void>((r) => (open = r));
          return { open, p };
        });
        const reads = names.map((n, k) =>
          l.read("C", undefined, async () => {
            await gates[k]!.p;
            return [f(n)];
          }),
        );
        gates[arrival[0]!]!.open();
        await reads[arrival[0]!];
        expect(l.nameOf("F1")).toBe(names[arrival[0]!]);
        for (const k of arrival.slice(1)) {
          gates[k]!.open();
          await reads[k];
        }
        expect([l.nameOf("F1"), l.latest("C")!.map((x) => x.name)]).toEqual([undefined, ["M4A 파일"]]);
        expect(names.map((n) => l.nameWith("F1", n))).toEqual([undefined, undefined, undefined]);
        // The list read again (asked once at least, for C): the server's name now — any of the three — settles it.
        now(names[arrival[0]!]!);
        await flush();
        expect([asked.length > 0, asked.every((c) => c === "C"), l.nameOf("F1")]).toEqual([
          true,
          true,
          names[arrival[0]!],
        ]);
        expect(names.map((n) => l.nameWith("F1", n))).toEqual([
          names[arrival[0]!],
          names[arrival[0]!],
          names[arrival[0]!],
        ]);
      });

  // A list, an answer (its start not known) and a message's name, every order, two names of each set: neither shown
  // wherever it is shown, the list read again — its name settles it. The list read was started before anything came.
  const sources = ["list", "answer", "message"] as const;
  for (const names of [chain, onePlus])
    for (const [p, q] of sources.flatMap((a) => sources.filter((b) => b !== a).map((b) => [a, b] as const)))
      for (const first of [names[1]!, names[2]!])
        it(`${p} named ${first}, then ${q} the other (${names[0]})`, async () => {
          const { l, asked, now } = account();
          const second = first === names[1] ? names[2]! : names[1]!;
          let open!: (name: string) => void;
          const gate = new Promise<string>((r) => (open = r));
          const read =
            p === "list" || q === "list" ? l.read("C", undefined, async () => [f(await gate)]) : undefined;
          for (const [s, name] of [
            [p, first],
            [q, second],
          ] as const) {
            if (s === "list") {
              open(name);
              await read;
            } else if (s === "answer") l.saved([f(name)]);
            else l.heardIn("F1", name, "C");
          }
          expect([l.nameOf("F1"), l.nameWith("F1", first), l.nameWith("F1", second)]).toEqual([
            undefined,
            undefined,
            undefined,
          ]);
          now(second);
          await flush();
          expect([
            asked.includes("C"),
            l.nameOf("F1"),
            l.nameWith("F1", first),
            l.nameWith("F1", second),
          ]).toEqual([true, second, second, second]);
        });

  it("a message's name the account never settled against: none, everywhere, and the list read again — its name", async () => {
    const { l, asked, now } = account();
    await l.read("C", undefined, async () => [f(`가-${R}-1.m4a`)]);
    expect(l.nameWith("F1", `가-${R}-2.m4a`)).toBeUndefined();
    let heard = 0;
    l.subscribe(() => heard++);
    // Its conversation not given: the one it was listed in.
    l.heardIn("F1", `가-${R}-2.m4a`);
    // Taken in: the chips and the list too (by its kind), and heard of.
    expect([l.nameOf("F1"), l.latest("C")!.map((x) => x.name), heard > 0]).toEqual([
      undefined,
      ["M4A 파일"],
      true,
    ]);
    now(`가-${R}-1.m4a`);
    await flush();
    // The server still names it as the account had it: that name, and the message's — settled against — never again.
    expect([
      asked,
      l.nameOf("F1"),
      l.nameWith("F1", `가-${R}-2.m4a`),
      l.nameWith("F1", `가-${R}-1.m4a`),
    ]).toEqual([["C"], `가-${R}-1.m4a`, `가-${R}-1.m4a`, `가-${R}-1.m4a`]);
    l.heardIn("F1", `가-${R}-2.m4a`);
    await flush();
    expect([asked.length, l.nameOf("F1")]).toEqual([1, `가-${R}-1.m4a`]);
  });

  it("a list read started before a conflict came does not settle it", async () => {
    const { l } = account();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const early = l.read("C", undefined, async () => {
      await gate;
      return [f(`가-${R}-1.m4a`)];
    });
    await l.read("C", undefined, async () => [f(`가-${R}-1.m4a`)]);
    l.saved([f(`가-${R}-2.m4a`)]);
    open();
    await early;
    expect(l.nameOf("F1")).toBeUndefined();
  });

  // The review's P2: a conflict settled by a list started after it; an older list (started before that one) that comes
  // back last with a name settled against never reopens it.
  it("an old list with a name settled against, back after the list that settled: the settled name stays", async () => {
    const { l, now } = account();
    await l.read("C", undefined, async () => [f(chain[0]!)]);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const old = l.read("C", undefined, async () => (await gate, [f(chain[1]!)]));
    l.heardIn("F1", chain[1]!, "C");
    expect(l.nameOf("F1")).toBeUndefined();
    await l.read("C", undefined, async () => [f(chain[2]!)]);
    expect(l.nameOf("F1")).toBe(chain[2]);
    // The list read again (started before that one) answers too — the server's name the same.
    now(chain[2]!);
    await flush();
    open();
    await old;
    expect([l.nameOf("F1"), l.latest("C")!.map((x) => x.name)]).toEqual([chain[2], [chain[2]]]);
  });

  it("an answer numbered by the start of the request that answered (a big file's finish): later than a list that came before", async () => {
    const numbered = new FileLists({ read: async () => [] });
    const unnumbered = new FileLists({ read: async () => [] });
    for (const l of [numbered, unnumbered]) await l.read("C", undefined, async () => [f(`가-${R}-1.m4a`)]);
    numbered.saved([f(`가-${R}-2.m4a`)], numbered.tick());
    unnumbered.saved([f(`가-${R}-2.m4a`)]);
    expect([numbered.nameOf("F1"), unnumbered.nameOf("F1")]).toEqual([`가-${R}-2.m4a`, undefined]);
  });
});

// ---- a refusal whose status came and whose body did not (integration review of PR #389, P1) ----

describe("a refusal whose body is lost on the way — read by the real api.ts (#376 integration review)", () => {
  afterEach(() => vi.unstubAllGlobals());

  const answer = (status: number, body: BodyInit, type = "application/json; charset=utf-8") =>
    new Response(body, { status, headers: { "content-type": type } });
  const told = (status: number, body: unknown) => () => answer(status, JSON.stringify(body));
  /** The status and the content type arrive; reading the body fails. */
  const lost = (status: number) => () =>
    answer(status, new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }));

  /** The page's own requests over a scripted `fetch`: what `what` gets, in turn (the last one again after that). */
  function wired(what: "uploads" | "pieces" | "finish", answers: (() => Response)[]) {
    const asked: string[] = [];
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/files")) return told(200, { items: [] })();
      const kind = url.endsWith("/uploads") ? "uploads" : url.includes("/pieces/") ? "pieces" : "finish";
      if (kind === what) {
        asked.push(url);
        return (answers.length > 1 ? answers.shift()! : answers[0]!)();
      }
      return kind === "uploads"
        ? told(201, { pieceBytes: 100, pieces: 1, received: 0, boot: "boot-1" })()
        : told(200, { received: 25 })();
    });
    const { b } = uploads({ api: files });
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    return { b, asked, reload, failed: () => until(() => entry(b, "u1")?.state === "failed") };
  }

  it.each([
    ["a piece past its time", "pieces", 410, "upload_expired"],
    ["a start without room", "uploads", 507, "upload_disk_full"],
    ["a piece without room", "pieces", 507, "upload_disk_full"],
  ] as const)("%s (%s, %i): its status says it all — final at once", async (_n, what, status, code) => {
    const t = wired(what, [lost(status)]);
    await t.failed();
    expect(entry(t.b, "u1")?.error).toBe(errorText(new ApiError(status, code)));
    expect(t.asked).toHaveLength(1);
  });

  it.each([
    ["too_many_uploads", lost(429)],
    ["too_many_recent_uploads", lost(429)],
    ["too_many_uploads", () => answer(429, '{"error":"too_ma')],
    ["too_many_uploads", () => answer(429, "")],
  ] as const)("a start refused with %s: asked again, then its own words", async (code, first) => {
    const t = wired("uploads", [first, told(429, { error: code })]);
    await t.failed();
    expect(entry(t.b, "u1")?.error).toBe(errorText(new ApiError(429, code)));
    expect(t.asked).toHaveLength(2);
  });

  it.each([
    ["the same server", "boot-1", BIG_EXPIRED_TEXT],
    ["another server", "boot-2", BIG_RESTARTED_TEXT],
  ])("an unknown upload (404), %s: asked again for its `boot`", async (_n, boot, words) => {
    const t = wired("finish", [lost(404), told(404, { error: "upload_not_found", boot })]);
    await t.failed();
    expect(entry(t.b, "u1")?.error).toBe(words);
    expect(t.asked).toHaveLength(2);
  });

  it("lost every time: waiting, and over after two hours", async () => {
    const t = wired("pieces", [lost(429)]);
    await until(() => entry(t.b, "u1")?.waiting === true && t.asked.length > 2);
    clock.t += BIG_TIMING.keepMs * 2 + 1;
    await t.failed();
    expect(entry(t.b, "u1")?.error).toBe(BIG_EXPIRED_TEXT);
  });

  it("✕ while it is asked again: nothing more of it is sent", async () => {
    const t = wired("pieces", [lost(429)]);
    await until(() => entry(t.b, "u1")?.waiting === true);
    t.b.cancel("u1");
    const asked = t.asked.length;
    await new Promise((r) => setTimeout(r, QUICK.retryMs * 4));
    expect([t.b.list(), t.asked.length]).toEqual([[], asked]);
  });

  // Controls: unchanged by the fix.
  it.each([401, 403, 404, 410, 429])(
    "a %i page that is not JSON: final at once, as before",
    async (status) => {
      const t = wired("pieces", [() => answer(status, "<html>", "text/html")]);
      await t.failed();
      expect(entry(t.b, "u1")?.error).toBe(errorText(new ApiError(status, "unknown")));
      expect(t.asked).toHaveLength(1);
    },
  );

  it("any other request keeps its error: the status, `unknown`, an empty body", async () => {
    vi.stubGlobal("fetch", async () => lost(410)());
    await expect(files.extract("F1")).rejects.toMatchObject({ status: 410, code: "unknown", body: {} });
  });
});

/**
 * What a big upload makes of each answer when something happens on its way (integration review 2 of PR #389): request ×
 * answer × moment × event, over the real api.ts. The table is in the pull request; the rules are `outcome` below.
 */
describe("an answer and what happens on its way, as a table (#376 integration review 2)", () => {
  afterEach(() => vi.unstubAllGlobals());

  type Kind = "files" | "uploads" | "pieces" | "finish"; // the list, the start, a piece, the finish
  type When = "before the headers" | "while the body is read";
  type What = "offline" | "lost" | "deadline" | "✕" | "account closed" | "the hour over";
  const DONE = {
    files: { items: [] },
    uploads: { pieceBytes: 100, pieces: 1, received: 0, boot: "boot-1" },
    pieces: { received: 25 },
    finish: {
      id: "F1",
      conversationId: "B",
      messageId: null,
      uploadId: "u1",
      name: "녹음.m4a",
      kind: "m4a",
      mediaType: "audio/mp4",
      bytes: 25,
      createdAt: 1,
    },
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** The page over a scripted `fetch`: `reply` answers the `n`th request (from 1) of each kind; all else succeeds. */
  function page(
    reply: (kind: Kind, n: number, signal: AbortSignal) => Promise<Response> | undefined,
    timing: Partial<typeof BIG_TIMING> = {},
  ) {
    const asked = { files: 0, uploads: 0, pieces: 0, finish: 0 };
    vi.stubGlobal("window", { location: { reload: vi.fn() } });
    vi.stubGlobal("fetch", async (url: string, init: { signal: AbortSignal }) => {
      // (Any other path: the look for the outer login after a failed request.)
      const kind = /\/(files|uploads|pieces|finish)(\/\d+)?$/.exec(url)?.[1] as Kind | undefined;
      if (!kind) return json(200, {});
      return (await reply(kind, ++asked[kind], init.signal)) ?? json(200, DONE[kind]);
    });
    const { b, win } = uploads({ api: files }, { timing: { ...BIG_TIMING, retryMs: 1, ...timing } });
    const add = (uploadId = "u1") =>
      b.add({ uploadId, file: audio(25), conversation: B, fromNewChat: false });
    const over = () => until(() => ["done", "failed"].includes(entry(b, "u1")?.state ?? ""));
    return { b, win, asked, add, over };
  }

  const EXPIRED: [number, Record<string, unknown>] = [410, { error: "upload_expired" }];
  /** What the answer is, and — another one — what the server says to the same request after the hour. */
  type Answers = [string, number, Record<string, unknown>, ...([] | typeof EXPIRED)];
  const ANSWERS: Answers[] = [
    ["410", 410, { error: "upload_expired" }],
    ["507", 507, { error: "upload_disk_full" }],
    ["429 three at a time", 429, { error: "too_many_uploads" }],
    ["429 too many lately", 429, { error: "too_many_recent_uploads" }],
    ["404 the same server", 404, { error: "upload_not_found", boot: "boot-1" }],
    ["404 another server", 404, { error: "upload_not_found", boot: "boot-2" }],
    ["409", 409, { error: "too_many_files" }],
    ["500", 500, { error: "upload_failed" }],
    // It took nothing: gone after the hour (against the real server: apps/server/test/big-upload-page.test.ts).
    ["503 stopping", 503, { error: "shutting_down" }, ...EXPIRED],
    // Taken, only its answer lost: a finish's file is stored for good, a piece is kept an hour from when it was taken —
    // not from the last answer the page has.
    ["success", 200, {}],
    // The same request lost on its way there, or a piece taken over an hour ago (`afterHour`).
    ["success, gone after the hour", 200, {}, ...EXPIRED],
  ];
  const KINDS: Kind[] = ["files", "uploads", "pieces", "finish"];
  const WHENS: When[] = ["before the headers", "while the body is read"];
  const EVENTS: What[] = ["offline", "lost", "deadline", "✕", "account closed", "the hour over"];

  /**
   * The server's other answer to the same request after the hour, if it has one: not once a finish's success has come
   * (its headers are here) — the file is stored for good, and the finish asked again is 200.
   */
  const afterHour = (kind: Kind, [, status, , ...later]: Answers, when: When): [] | typeof EXPIRED =>
    kind === "finish" && status === 200 && when === "while the body is read" ? [] : later;

  /** The chip's words for the answer read whole (undefined: the file is stored). */
  const wordsOf = (kind: Kind, status: number, body: Record<string, unknown>) =>
    status === 200 || status === 503
      ? undefined
      : body.error === "upload_not_found"
        ? // (Another `boot` than its start's: only once the start has said it.)
          body.boot === "boot-2" && (kind === "pieces" || kind === "finish")
          ? BIG_RESTARTED_TEXT
          : BIG_EXPIRED_TEXT
        : errorText(new ApiError(status, body.error as string));

  const outcome = (kind: Kind, row: Answers, when: When, what: What) => {
    const [, status, body] = row;
    if (what === "✕" || what === "account closed") return { asked: 1, gone: true };
    // C5(a)·C6: these two are said by the status, which has come (the list never gets them from the server).
    const settled =
      kind !== "files" && when === "while the body is read" && (status === 410 || status === 507);
    if (settled) return { asked: 1, words: wordsOf(kind, status, body) };
    if (what === "the hour over") {
      // C5(a): before the start is taken, not sent again after the hour.
      if (kind === "files" || kind === "uploads") return { asked: 1, words: BIG_EXPIRED_TEXT };
      // C3(b)(d): after it, the server says whether it has the piece or the file.
      if (afterHour(kind, row, when).length) return { asked: 2, words: BIG_EXPIRED_TEXT };
    }
    // C3: a break — the same request again, answered as it was.
    return { asked: 2, words: wordsOf(kind, status, body) };
  };

  const cells = KINDS.flatMap((kind) =>
    WHENS.flatMap((when) => EVENTS.map((what) => [kind, when, what] as const)),
  );
  it.each(cells)("%s, %s: %s — every answer", async (kind, when, what) => {
    for (const row of ANSWERS) {
      const [name, status, body] = row;
      const later = afterHour(kind, row, when);
      const again = () =>
        what === "the hour over" && later.length
          ? json(...later)
          : status === 200 || status === 503
            ? json(200, DONE[kind])
            : json(status, body);
      const event = (lose: (e: Error) => void) => {
        if (what === "offline") t.win.dispatchEvent(new Event("offline"));
        else if (what === "✕") t.b.cancel("u1");
        else if (what === "account closed") t.b.close();
        else if (what === "lost") lose(new TypeError("terminated"));
        else if (what === "the hour over") {
          clock.t += BIG_TIMING.keepMs + 1;
          lose(new TypeError("terminated"));
        }
      };
      const first = (signal: AbortSignal) => {
        if (when === "before the headers")
          return new Promise<Response>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason as Error));
            setTimeout(() => event(reject));
          });
        // The status is here; the event comes once the body is being read (or was let go).
        let c!: ReadableStreamDefaultController;
        const lose = (e: unknown) => {
          try {
            c.error(e);
          } catch {
            // let go already
          }
        };
        signal.addEventListener("abort", () => lose(signal.reason));
        const read = () => void setTimeout(() => event(lose));
        const stream = new ReadableStream(
          { start: (x) => void (c = x), pull: () => (read(), new Promise(() => {})), cancel: read },
          { highWaterMark: 0 },
        );
        return Promise.resolve(
          new Response(stream, { status, headers: { "content-type": "application/json" } }),
        );
      };
      const t = page(
        (k, n, signal) => (k !== kind ? undefined : n === 1 ? first(signal) : Promise.resolve(again())),
        what === "deadline" ? { callMs: 40, pieceMs: 40 } : {},
      );
      t.add();
      const want = outcome(kind, row, when, what);
      if ("gone" in want) {
        await until(() => t.asked[kind] === 1 && t.b.list().length === 0);
        await new Promise((r) => setTimeout(r, 10));
        expect.soft([name, t.asked[kind], t.b.list()]).toEqual([name, want.asked, []]);
      } else {
        await t.over();
        await new Promise((r) => setTimeout(r, 5));
        const e = entry(t.b, "u1");
        expect
          .soft([name, t.asked[kind], e?.state, e?.error])
          .toEqual([name, want.asked, want.words === undefined ? "done" : "failed", want.words]);
      }
      t.b.close();
    }
  });

  it.each([
    ["a start without room", "uploads", 507],
    ["a piece without room", "pieces", 507],
    ["a piece past its time", "pieces", 410],
  ] as const)(
    "%s, offline while its body is read and offline ever after: its own words",
    async (_n, kind, status) => {
      const [, , body] = ANSWERS.find((a) => a[1] === status)!;
      const offline = () => Promise.reject(new TypeError("Failed to fetch"));
      const t = page((k, n) => {
        if (k !== kind) return undefined;
        if (n > 1) return offline();
        setTimeout(() => t.win.dispatchEvent(new Event("offline")), 5);
        const open = new ReadableStream({});
        return Promise.resolve(
          new Response(open, { status, headers: { "content-type": "application/json" } }),
        );
      });
      t.add();
      await until(() => entry(t.b, "u1")?.state === "failed" || t.asked[kind] > 2);
      clock.t += BIG_TIMING.keepMs * 2 + 1;
      await t.over();
      expect([entry(t.b, "u1")?.error, t.asked[kind]]).toEqual([wordsOf(kind, status, body), 1]);
    },
  );

  // The memory's bound (429) with its body lost, and room again just before or just after the hour.
  it.each([
    ["just before the hour: stored, once", 3_597_000, 3_598_000, undefined, 3],
    ["just after it: over, not sent again", 3_599_000, 3_604_000, BIG_EXPIRED_TEXT, 2],
  ] as const)("room in the server's memory again %s", async (_n, asked, at, words, starts) => {
    const from = clock.t;
    const t = page(
      (k, n) => {
        if (k !== "uploads" || clock.t - from >= at) return undefined;
        if (n === 2) {
          clock.t = from + asked;
          setTimeout(() => (clock.t = from + at), 5); // while it waits to ask again
        }
        return Promise.resolve(
          new Response("", { status: 429, headers: { "content-type": "application/json" } }),
        );
      },
      { retryMs: 50 },
    );
    t.add();
    await t.over();
    expect([entry(t.b, "u1")?.error, t.asked]).toMatchObject([
      words,
      { uploads: starts, pieces: words ? 0 : 1, finish: words ? 0 : 1 },
    ]);
  });

  it.each(KINDS)(
    "online again after the hour (%s): asked again only once the start was taken",
    async (kind) => {
      const t = page(
        (k, n) => (k === kind && n === 1 ? Promise.reject(new TypeError("Failed to fetch")) : undefined),
        { retryMs: 60_000 },
      );
      t.add();
      await until(() => entry(t.b, "u1")?.waiting === true);
      clock.t += BIG_TIMING.keepMs + 1;
      t.win.dispatchEvent(new Event("online"));
      await t.over();
      expect([entry(t.b, "u1")?.error, t.asked[kind]]).toEqual(
        kind === "pieces" || kind === "finish" ? [undefined, 2] : [BIG_EXPIRED_TEXT, 1],
      );
    },
  );

  // Asleep for longer than the server can keep a piece: only a stored file is still there.
  it.each(["pieces", "finish"] as const)(
    "online again after two hours (%s): a finish only, once",
    async (kind) => {
      const t = page(
        (k, n) => (k === kind && n === 1 ? Promise.reject(new TypeError("Failed to fetch")) : undefined),
        { retryMs: 60_000 },
      );
      t.add();
      await until(() => entry(t.b, "u1")?.waiting === true);
      clock.t += BIG_TIMING.keepMs * 2 + 1;
      t.win.dispatchEvent(new Event("online"));
      await t.over();
      expect([entry(t.b, "u1")?.error, t.asked[kind]]).toEqual(
        kind === "finish" ? [undefined, 2] : [BIG_EXPIRED_TEXT, 1],
      );
    },
  );

  it.each(KINDS)("✕ during a request (%s): the next file starts at once, not after the 5 s", async (kind) => {
    let held = false;
    const t = page(
      (k, _n, signal: AbortSignal | undefined) => {
        // (A list read without a signal is the look at the places as a file is picked, not `u1`'s own.)
        if (k !== kind || held || !signal) return undefined;
        held = true;
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true }),
        );
      },
      { retryMs: 60_000 }, // far over the test's time: a wait would show
    );
    t.add("u1");
    t.add("u2");
    await until(() => held);
    t.b.cancel("u1");
    await until(() => entry(t.b, "u2")?.state === "done");
    expect(entry(t.b, "u1")).toBeUndefined();
  });

  it("a finish that breaks again after two hours: over", async () => {
    const t = page((k) => (k === "finish" ? Promise.reject(new TypeError("Failed to fetch")) : undefined), {
      retryMs: 20,
    });
    t.add();
    await until(() => t.asked.finish > 0 && entry(t.b, "u1")?.waiting === true);
    clock.t += BIG_TIMING.keepMs * 2 + 1;
    const asked = t.asked.finish;
    await t.over();
    expect([entry(t.b, "u1")?.error, t.asked.finish - asked]).toEqual([BIG_EXPIRED_TEXT, 1]);
  });

  it("a file that waited its turn for more than an hour: its hour starts with its turn", async () => {
    let go!: (r: Response) => void;
    const t = page((k, n) =>
      k === "finish" && n === 1
        ? new Promise((r) => (go = r))
        : k === "uploads" && n === 2
          ? Promise.reject(new TypeError("Failed to fetch"))
          : undefined,
    );
    t.add("u0");
    t.add("u1");
    await until(() => t.asked.finish === 1);
    clock.t += BIG_TIMING.keepMs + 1;
    go(json(200, { ...DONE.finish, id: "F0", uploadId: "u0" }));
    await t.over();
    expect([entry(t.b, "u1")?.state, t.asked.uploads]).toEqual(["done", 3]);
  });
});
